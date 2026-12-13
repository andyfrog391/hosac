// HOSAC ships worker (hosac-ships) v0.2
// Live ship positions (AIS) for HOSAC from Open Waters AIS (https://openwaters.io/api/ais/),
// which is free for personal, non-commercial use. Your personal token stays here as a secret.
//
// Cloudflare settings (Workers & Pages → hosac-ships → Settings → Variables and Secrets):
//   OPENWATERS_TOKEN  (Secret)  your Open Waters personal token — never put it in this file
//
// GET /?lat=51.72&lon=-2.53&r=60   →  ships within r km (square box), newest positions
// GET /vessel?mmsi=235000000       →  one ship's details (destination, ETA, size) when Open Waters has them
// GET /track?mmsi=235000000        →  one ship's recent track, if Open Waters provides it
// GET /health                      →  version, whether the token is set, cache ages
// GET /health?probe=1              →  a live test of the Severn / Bristol Channel (at most every 2 min)
//
// Only HOSAC (andyfrog391.github.io, or local testing) may call it, except /health.

const VERSION = "0.2";
const API = "https://ais.openwaters.io";
const UA = "HOSAC ship display (personal, non-commercial; https://andyfrog391.github.io/hosac/)";

const LIST_TTL_MS = 20 * 1000;          // ships move slowly; 20 s keeps well inside the free limits
const DETAIL_TTL_MS = 10 * 60 * 1000;
const TRACK_TTL_MS = 2 * 60 * 1000;
const STALE_MAX_MS = 10 * 60 * 1000;    // if Open Waters blips, serve the last good list for up to 10 min
const MAX_POSITION_AGE_MS = 60 * 60 * 1000; // drop ships not heard for an hour
const TIMEOUT_MS = 8000;
const MAX_RADIUS_KM = 150;
const PROBE_MIN_MS = 2 * 60 * 1000;
// Severn estuary and Bristol Channel, for the coverage test.
const PROBE_BBOX = "50.95,-5.40,51.95,-2.30";

const ALLOWED_ORIGINS = new Set(["https://andyfrog391.github.io"]);
const ALLOW_LOCAL_TESTING = false; // true only while testing from this computer

const cache = new Map(); // key -> { at, value }
const inflight = new Map();
let lastProbe = null;    // { at, value }
let lastFailLog = 0;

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

function logFailure(what, err) {
  if (Date.now() - lastFailLog < 60 * 1000) return; // at most one a minute
  lastFailLog = Date.now();
  console.warn(JSON.stringify({ hosac: "ships-upstream-failed", what, error: String((err && err.message) || err) }));
}

async function owGet(env, path) {
  const token = env.OPENWATERS_TOKEN;
  if (!token) throw Object.assign(new Error("OPENWATERS_TOKEN secret not set"), { code: "no-token" });
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(API + path, {
      headers: { Authorization: `Bearer ${token}`, "User-Agent": UA, Accept: "application/json" },
      signal: ctl.signal
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`), { status: res.status });
    try { return JSON.parse(text); } catch (_) { throw new Error("Open Waters sent something that isn't JSON"); }
  } finally {
    clearTimeout(t);
  }
}

// "seen" may arrive as ISO text, seconds or milliseconds.
function toMs(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  const n = Number(v);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const d = Date.parse(v);
  return Number.isFinite(d) ? d : null;
}
const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

// Ship size from the AIS antenna offsets when no length/beam is given.
function sumDims(a, b) {
  const x = num(a), y = num(b);
  return x != null && y != null && x + y > 0 ? x + y : null;
}

function normalise(feature) {
  const p = (feature && feature.properties) || {};
  const c = (feature && feature.geometry && feature.geometry.coordinates) || [];
  const lon = num(c[0]), lat = num(c[1]);
  if (lat == null || lon == null) return null;
  const mmsi = String(p.mmsi || feature.id || "").replace(/\D/g, "");
  if (!mmsi) return null;
  return {
    mmsi,
    name: p.name ? String(p.name).trim() : null,
    kind: p.kind || null,          // e.g. vessel / aton / base station
    cls: p.class || null,          // AIS class A or B
    type: p.type != null ? p.type : null, // ship type (code or text, as Open Waters sends it)
    lat, lon,
    cog: num(p.cog),
    sog: num(p.sog),
    hdg: num(p.heading),
    nav: p.nav_status != null ? p.nav_status : null,
    seen: toMs(p.seen),
    len: num(p.length) != null ? num(p.length) : sumDims(p.to_bow, p.to_stern),
    beam: num(p.beam) != null ? num(p.beam) : sumDims(p.to_port, p.to_starboard),
    draught: num(p.draught),
    dest: p.destination ? String(p.destination).trim() : null,
    eta: p.eta != null && p.eta !== "" ? p.eta : null,
    flag: p.flag || null,
    callsign: p.callsign ? String(p.callsign).trim() : null,
    imo: p.imo != null && /^\d{7}$/.test(String(p.imo)) ? String(p.imo) : null
  };
}

function bboxFor(lat, lon, km) {
  const dLat = km / 111.0;
  const dLon = km / (111.0 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  const f = (x) => x.toFixed(3);
  return `${f(lat - dLat)},${f(lon - dLon)},${f(lat + dLat)},${f(lon + dLon)}`;
}

async function loadList(env, bbox) {
  const data = await owGet(env, `/v1/vessels?bbox=${encodeURIComponent(bbox)}`);
  const feats = Array.isArray(data) ? data : (data.features || data.vessels || data.items || []);
  const now = Date.now();
  const ships = [];
  for (const f of feats) {
    const s = normalise(f);
    if (!s) continue;
    if (s.seen && now - s.seen > MAX_POSITION_AGE_MS) continue;
    ships.push(s);
  }
  return { ships, attribution: (data && data.attribution) || "Open Waters AIS", upstreamCount: feats.length };
}

async function cached(key, ttl, loader, allowStale = true) {
  const now = Date.now();
  const c = cache.get(key);
  if (c && now - c.at < ttl) return { value: c.value, age: now - c.at, cache: "HIT" };
  try {
    const value = await runShared(inflight, key, loader);
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 300) cache.delete(cache.keys().next().value); // keep memory small
    return { value, age: 0, cache: "MISS" };
  } catch (err) {
    if (err && err.code !== "no-token") logFailure(key.split(":")[0], err);
    if (allowStale && c && now - c.at < STALE_MAX_MS) return { value: c.value, age: now - c.at, cache: "STALE", error: String(err.message || err) };
    throw err;
  }
}

async function probe(env) {
  if (lastProbe && Date.now() - lastProbe.at < PROBE_MIN_MS) return { ...lastProbe.value, cachedSec: Math.round((Date.now() - lastProbe.at) / 1000) };
  let value;
  try {
    const raw = await owGet(env, `/v1/vessels?bbox=${encodeURIComponent(PROBE_BBOX)}`);
    const feats = Array.isArray(raw) ? raw : (raw.features || raw.vessels || raw.items || []);
    const ships = feats.map(normalise).filter(Boolean);
    const now = Date.now();
    const ages = ships.map((s) => (s.seen ? (now - s.seen) / 60000 : null)).filter((x) => x != null);
    const byType = {};
    for (const s of ships) byType[String(s.type)] = (byType[String(s.type)] || 0) + 1;
    value = {
      ok: true,
      area: "Severn estuary + Bristol Channel",
      total: ships.length,
      heardLast10Min: ages.filter((a) => a <= 10).length,
      heardLastHour: ages.filter((a) => a <= 60).length,
      moving: ships.filter((s) => s.sog != null && s.sog > 0.5).length,
      named: ships.filter((s) => s.name).length,
      byType,
      sample: ships.slice(0, 8).map((s) => ({ name: s.name, type: s.type, sog: s.sog, minAgo: s.seen ? Math.round((now - s.seen) / 60000) : null, lat: +s.lat.toFixed(3), lon: +s.lon.toFixed(3) })),
      fieldsSeen: feats[0] && feats[0].properties ? Object.keys(feats[0].properties) : [],
      topLevelKeys: raw && !Array.isArray(raw) ? Object.keys(raw) : ["(array)"]
    };
  } catch (err) {
    value = { ok: false, error: String((err && err.message) || err) };
  }
  lastProbe = { at: Date.now(), value };
  return value;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": originOk(origin) ? origin : "", "Access-Control-Allow-Methods": "GET, OPTIONS", Vary: "Origin" } });
    }

    if (url.pathname === "/health") {
      const ages = {};
      for (const [k, v] of cache) ages[k] = Math.round((Date.now() - v.at) / 1000);
      const body = { ok: true, version: VERSION, tokenSet: Boolean(env.OPENWATERS_TOKEN), cacheAgeSec: ages };
      if (url.searchParams.get("probe") === "1") body.probe = env.OPENWATERS_TOKEN ? await probe(env) : { ok: false, error: "OPENWATERS_TOKEN secret not set" };
      return json(body, 200, null);
    }
    if (!originOk(origin)) return json({ ok: false, error: "Forbidden: this worker only serves HOSAC" }, 403, null);
    if (request.method !== "GET") return json({ ok: false, error: "GET only" }, 405, origin);
    if (!env.OPENWATERS_TOKEN) return json({ ok: false, error: "no-token", detail: "Add the OPENWATERS_TOKEN secret to hosac-ships" }, 503, origin);

    const mmsiParam = String(url.searchParams.get("mmsi") || "").replace(/\D/g, "");

    try {
      if (url.pathname === "/vessel" || url.pathname === "/track") {
        if (!/^\d{9}$/.test(mmsiParam)) return json({ ok: false, error: "mmsi must be 9 digits" }, 400, origin);
        const isTrack = url.pathname === "/track";
        const r = await cached(`${isTrack ? "track" : "vessel"}:${mmsiParam}`, isTrack ? TRACK_TTL_MS : DETAIL_TTL_MS,
          () => owGet(env, `/v1/vessels/${mmsiParam}${isTrack ? "/track" : ""}`));
        return json({ ok: true, mmsi: mmsiParam, data: r.value, cache: r.cache, ageSec: Math.round(r.age / 1000) }, 200, origin);
      }

      const lat = Number(url.searchParams.get("lat"));
      const lon = Number(url.searchParams.get("lon"));
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return json({ ok: false, error: "lat and lon required" }, 400, origin);
      }
      const km = Math.max(5, Math.min(MAX_RADIUS_KM, Number(url.searchParams.get("r")) || 60));
      // Round the centre so nearby GPS jitter shares one cached answer.
      const cLat = Math.round(lat * 20) / 20, cLon = Math.round(lon * 20) / 20, cKm = Math.round(km / 5) * 5;
      const bbox = bboxFor(cLat, cLon, cKm);
      const r = await cached(`list:${bbox}`, LIST_TTL_MS, () => loadList(env, bbox));
      return json({
        ok: true, version: VERSION, centre: [cLat, cLon], radiusKm: cKm,
        count: r.value.ships.length, ships: r.value.ships,
        attribution: r.value.attribution, cache: r.cache, ageSec: Math.round(r.age / 1000),
        ...(r.error ? { warning: r.error } : {}), updated: new Date(Date.now() - r.age).toISOString()
      }, 200, origin);
    } catch (err) {
      return json({ ok: false, error: "upstream", detail: String((err && err.message) || err) }, (err && err.status === 404) ? 404 : 502, origin);
    }
  }
};
