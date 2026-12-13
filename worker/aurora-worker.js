// HOSAC aurora worker (hosac-aurora) v1.0
// One small JSON answer for HOSAC about the aurora, combining:
//   - AuroraWatch UK (Lancaster University): the UK alert level (green / yellow / amber / red) from
//     magnetometers, and the last 24 hours of activity. Their terms: non-commercial use, say that the
//     alert status comes from AuroraWatch UK (with a link), and no more than one request a minute
//     from a server. Cached here for 3 minutes.
//   - NOAA SWPC OVATION: the chance of visible aurora on a 1° grid for the next ~30 minutes. We read
//     the values at the observer and in the band to the north (aurora overhead up to ~800 km away
//     can be seen low on the northern horizon). Cached for 5 minutes.
//   - NOAA planetary Kp: the latest value and the forecast for the next 12 hours. Cached 10 minutes.
//
// GET /?lat=51.72&lon=-2.53     →  { aurorawatch, ovation, kp, updated }
// GET /health                   →  cache status
//
// Only HOSAC (andyfrog391.github.io, or local testing) may call it.

const VERSION = "1.0";
const AW_STATUS_URLS = [
  "https://aurorawatch-api.lancs.ac.uk/0.2/status/current-status.xml",
  "http://aurorawatch-api.lancs.ac.uk/0.2/status/current-status.xml"
];
const AW_ACTIVITY_URLS = [
  "https://aurorawatch-api.lancs.ac.uk/0.2/status/alerting-site-activity.xml",
  "http://aurorawatch-api.lancs.ac.uk/0.2/status/alerting-site-activity.xml"
];
const OVATION_URL = "https://services.swpc.noaa.gov/json/ovation_aurora_latest.json";
const KP_NOW_URL = "https://services.swpc.noaa.gov/json/planetary_k_index_1m.json";
const KP_FORECAST_URL = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json";

const AW_TTL_MS = 3 * 60 * 1000;
const OVATION_TTL_MS = 5 * 60 * 1000;
const KP_TTL_MS = 10 * 60 * 1000;
const STALE_MAX_MS = 60 * 60 * 1000; // serve older data for up to an hour if a source is down
const TIMEOUT_MS = 8000;
const UA = "HOSAC aurora display (personal, non-commercial; https://andyfrog391.github.io/hosac/)";

const ALLOWED_ORIGINS = new Set(["https://andyfrog391.github.io"]);
const ALLOW_LOCAL_TESTING = false; // true only while testing from this computer

const cache = new Map(); // key -> { at, value }
const inflight = new Map();

// A fetch shared between simultaneous requests. Workers ties a promise to the request that
// started it: if that request is cancelled (the tablet closes the connection), the promise can
// never finish, and anyone else waiting on it gets an exception. So: never wait on a shared
// fetch older than SHARED_MAX_MS, and if the shared one died with its request, fetch afresh.
const SHARED_MAX_MS = 20000;
function isCrossRequestError(err) {
  const m = String((err && err.message) || err || "");
  return /since ended|never settle|different request/i.test(m);
}
async function runShared(map, key, loader) {
  let entry = map.get(key);
  if (entry && Date.now() - entry.at > SHARED_MAX_MS) {
    map.delete(key);
    entry = null;
  }
  if (!entry) {
    const p = Promise.resolve().then(loader);
    entry = { p, at: Date.now() };
    const mine = entry;
    const clear = () => { if (map.get(key) === mine) map.delete(key); };
    p.then(clear, clear);
    return p;
  }
  try {
    return await entry.p;
  } catch (err) {
    if (!isCrossRequestError(err)) throw err;
    if (map.get(key) === entry) map.delete(key);
    return loader();
  }
}

function originOk(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (ALLOW_LOCAL_TESTING && (origin === "null" || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) return true;
  return false;
}

function json(body, status, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": origin || "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      Vary: "Origin",
      ...extra
    }
  });
}

async function fetchText(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "*/*" }, signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

async function fetchFirst(urls) {
  let last;
  for (const u of urls) {
    try { return await fetchText(u); } catch (e) { last = e; }
  }
  throw last || new Error("no source");
}

// Cached loader: fresh for ttl; on failure, the last good value for up to STALE_MAX_MS.
async function cached(key, ttl, loader) {
  const now = Date.now();
  const c = cache.get(key);
  if (c && now - c.at < ttl) return { value: c.value, age: now - c.at };
  try {
    const value = await runShared(inflight, key, async () => {
      const v = await loader();
      cache.set(key, { at: Date.now(), value: v });
      return v;
    });
    return { value, age: 0 };
  } catch (err) {
    console.warn(JSON.stringify({ hosac: "aurora-source-failed", source: key, error: String(err && err.message || err) }));
    if (c && now - c.at < STALE_MAX_MS) return { value: c.value, age: now - c.at, stale: true };
    return { value: null, error: String(err && err.message || err) };
  }
}

// ---- AuroraWatch UK ----
const attr = (tag, name) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m ? m[1] : null;
};
const textOf = (xml, tag) => {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? m[1].replace(/<[^>]+>/g, "").trim() : null;
};

function parseAwStatus(xml) {
  // <current_status ...><updated><datetime>…</datetime></updated><site_status ... status_id="green"/> …
  // plus <status id="green"><description>…</description><meaning>…</meaning><color>#33ff33</color></status> ...
  const sites = [...xml.matchAll(/<site_status\b[^>]*>/g)].map((m) => ({ site: attr(m[0], "site_id"), status: attr(m[0], "status_id") }));
  const rank = { green: 0, yellow: 1, amber: 2, red: 3 };
  // AuroraWatch's headline status is the alerting site's; take the highest reported.
  let status = null;
  for (const s of sites) if (s.status in rank && (status == null || rank[s.status] > rank[status])) status = s.status;
  const updated = textOf(xml, "datetime");
  return { status, sites, updated };
}

function parseAwActivity(xml) {
  // <site_activity ...><lower_threshold status_id="yellow">50</lower_threshold>…
  // <activity status_id="green"><datetime>2026-12-12T15:00:00+0000</datetime><value>12.3</value></activity> …
  const thresholds = {};
  for (const m of xml.matchAll(/<lower_threshold\b[^>]*status_id="(\w+)"[^>]*>([\d.]+)<\/lower_threshold>/g)) thresholds[m[1]] = Number(m[2]);
  const activity = [];
  for (const m of xml.matchAll(/<activity\b[^>]*status_id="(\w+)"[^>]*>([\s\S]*?)<\/activity>/g)) {
    const dt = textOf(m[2], "datetime");
    const v = Number(textOf(m[2], "value"));
    if (dt && Number.isFinite(v)) activity.push({ t: dt, nT: Math.round(v * 10) / 10, status: m[1] });
  }
  const site = (/<site_activity\b[^>]*>/.exec(xml) || [""])[0];
  return { site: attr(site, "site_id"), thresholds, activity: activity.slice(-24) };
}

// ---- NOAA OVATION ----
// The file is {"Observation Time":…, "Forecast Time":…, "coordinates": [[lon, lat, value], …]} with
// longitude 0..359 on the outside and latitude -90..90 inside. Rather than parse 900 KB, we find the
// few longitudes we need and read just those runs of numbers.
function ovationColumn(text, lon) {
  let i = text.indexOf(`[${lon}, -90, `);
  if (i < 0) i = text.indexOf(`[${lon},-90,`);
  if (i < 0) return null;
  const re = /\[\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]\s*,?\s*/y;
  re.lastIndex = i;
  const col = new Array(181).fill(0);
  for (let n = 0; n < 181; n++) {
    const m = re.exec(text);
    if (!m || Number(m[1]) !== lon) break;
    const lat = Number(m[2]);
    if (lat >= -90 && lat <= 90) col[lat + 90] = Number(m[3]);
  }
  return col;
}

function ovationAt(text, lat, lon) {
  const head = text.slice(0, 400);
  const obs = (/"Observation Time"\s*:\s*"([^"]+)"/.exec(head) || [])[1] || null;
  const fc = (/"Forecast Time"\s*:\s*"([^"]+)"/.exec(head) || [])[1] || null;
  const L = ((Math.round(lon) % 360) + 360) % 360;
  const latR = Math.round(lat);
  let here = null, north = 0, northAt = null;
  // Same longitude ±3°; "here" is the observer's square, "north" the best value up to 10° further
  // towards the pole (that's the stretch of sky low on the northern horizon).
  const dir = lat >= 0 ? 1 : -1;
  for (let d = -3; d <= 3; d++) {
    const col = ovationColumn(text, (L + d + 360) % 360);
    if (!col) continue;
    if (d === 0) here = col[latR + 90];
    for (let k = 0; k <= 10; k++) {
      const la = latR + dir * k;
      if (la < -90 || la > 90) continue;
      const v = col[la + 90];
      if (v > north) { north = v; northAt = la; }
    }
  }
  return { observed: obs, forecastFor: fc, here, north, northLat: northAt };
}

// ---- NOAA Kp ----
function parseKpNow(text) {
  const arr = JSON.parse(text);
  const last = Array.isArray(arr) && arr.length ? arr[arr.length - 1] : null;
  if (!last) return null;
  const kp = Number(last.estimated_kp != null ? last.estimated_kp : last.kp_index);
  return { kp: Number.isFinite(kp) ? Math.round(kp * 100) / 100 : null, at: last.time_tag || null };
}
function parseKpForecast(text, nowMs) {
  const arr = JSON.parse(text);
  let rows = [];
  if (Array.isArray(arr) && arr.length && Array.isArray(arr[0])) {
    // older format: header row then [time_tag, kp, observed, noaa_scale]
    rows = arr.slice(1).map((r) => ({ time_tag: r[0], kp: Number(r[1]), observed: r[2] }));
  } else if (Array.isArray(arr)) {
    rows = arr.map((r) => ({ time_tag: r.time_tag, kp: Number(r.kp), observed: r.observed }));
  }
  const next = rows.filter((r) => {
    const t = Date.parse(String(r.time_tag).replace(" ", "T") + (/[zZ+]/.test(r.time_tag) ? "" : "Z"));
    return Number.isFinite(t) && t + 3 * 3600e3 > nowMs && t < nowMs + 12 * 3600e3;
  });
  const max = next.reduce((m, r) => (Number.isFinite(r.kp) && r.kp > m.kp ? r : m), { kp: -1 });
  return { maxNext12h: max.kp >= 0 ? max.kp : null, at: max.time_tag || null, periods: next.map((r) => ({ t: r.time_tag, kp: r.kp, kind: r.observed })) };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": originOk(origin) ? origin : "", "Access-Control-Allow-Methods": "GET, OPTIONS", Vary: "Origin" } });

    if (url.pathname === "/health") {
      const ages = {};
      for (const [k, v] of cache) ages[k] = Math.round((Date.now() - v.at) / 1000);
      return json({ ok: true, version: VERSION, cacheAgeSec: ages }, 200, null);
    }
    if (!originOk(origin)) return json({ ok: false, error: "Forbidden: this worker only serves HOSAC" }, 403, null);
    if (request.method !== "GET") return json({ ok: false, error: "GET only" }, 405, origin);

    const lat = Number(url.searchParams.get("lat"));
    const lon = Number(url.searchParams.get("lon"));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return json({ ok: false, error: "Give ?lat=&lon=" }, 400, origin);
    }

    const now = Date.now();
    const [st, act, ov, kpn, kpf] = await Promise.all([
      cached("aw-status", AW_TTL_MS, async () => parseAwStatus(await fetchFirst(AW_STATUS_URLS))),
      cached("aw-activity", AW_TTL_MS, async () => parseAwActivity(await fetchFirst(AW_ACTIVITY_URLS))),
      cached("ovation", OVATION_TTL_MS, () => fetchText(OVATION_URL)),
      cached("kp-now", KP_TTL_MS, async () => parseKpNow(await fetchText(KP_NOW_URL))),
      cached("kp-forecast", KP_TTL_MS, () => fetchText(KP_FORECAST_URL))
    ]);

    let ovation = null;
    if (ov.value) { try { ovation = ovationAt(ov.value, lat, lon); } catch (e) { ovation = null; } }
    let kpForecast = null;
    if (kpf.value) { try { kpForecast = parseKpForecast(kpf.value, now); } catch (e) { kpForecast = null; } }

    const body = {
      ok: true,
      version: VERSION,
      updated: new Date(now).toISOString(),
      aurorawatch: st.value || act.value ? {
        // AuroraWatch UK's headline status is that of its alerting site (the one the activity is for).
        status: st.value ? ((act.value && (st.value.sites.find((x) => x.site === act.value.site) || {}).status) || st.value.status) : null,
        updated: st.value ? st.value.updated : null,
        site: act.value ? act.value.site : null,
        thresholds: act.value ? act.value.thresholds : null,
        activity: act.value ? act.value.activity : [],
        stale: Boolean(st.stale),
        credit: "Alert status: AuroraWatch UK, Lancaster University (aurorawatch.lancs.ac.uk)"
      } : null,
      ovation: ovation ? { ...ovation, stale: Boolean(ov.stale), credit: "NOAA SWPC OVATION aurora forecast" } : null,
      kp: { now: kpn.value, forecast: kpForecast },
      errors: [st, act, ov, kpn, kpf].map((x, i) => x.error ? `${["aw-status", "aw-activity", "ovation", "kp-now", "kp-forecast"][i]}: ${x.error}` : null).filter(Boolean)
    };
    if (body.errors.length) console.warn(JSON.stringify({ hosac: "aurora-partial", errors: body.errors }));
    return json(body, 200, origin);
  }
};
