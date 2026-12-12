// HOSAC roads worker (hosac-roads) v0.5
// Unplanned road and lane closures (accidents, breakdowns, emergencies) near you, from the
// National Highways Road and Lane Closures data service (DATEX II v3.4), free under the Open
// Government Licence. Covers England's strategic road network: motorways and major A-roads.
//
// Cloudflare settings (Workers & Pages → hosac-roads → Settings → Variables and Secrets):
//   NH_API_KEY  (Secret)  your National Highways subscription key — never put it in this file
//
// GET /?lat=51.72&lon=-2.53&r=60  →  unplanned closures within r km, nearest first
// GET /health                     →  version, whether the key is set, cache age
// GET /health?probe=1             →  a live test call (shape of the reply), at most every 2 min
//
// National Highways allow 10 calls a minute per key; the national list is cached for 3 minutes
// and shared by every request, so HOSAC uses at most a handful of calls every 3 minutes.

const VERSION = "0.5";
const API = "https://api.data.nationalhighways.co.uk/roads/v2.0/closures";
const UA = "HOSAC road incidents display (personal, non-commercial; https://andyfrog391.github.io/hosac/)";
const TTL_MS = 3 * 60 * 1000;
const STALE_MAX_MS = 20 * 60 * 1000;
const TIMEOUT_MS = 12000;
const MAX_PAGES = 5;
const MAX_RADIUS_KM = 200;
const PROBE_MIN_MS = 2 * 60 * 1000;

const ALLOWED_ORIGINS = new Set(["https://andyfrog391.github.io"]);
const ALLOW_LOCAL_TESTING = true;

let national = null;      // { at, records, pages, more }
let inflight = new Map();
let lastProbe = null;
let lastFailLog = 0;

// A fetch shared between simultaneous requests (see the other HOSAC workers): never wait on a
// shared fetch older than 20 s, and if it died with a cancelled request, fetch afresh.
const SHARED_MAX_MS = 20000;
function isCrossRequestError(err) {
  return /since ended|never settle|different request/i.test(String((err && err.message) || err || ""));
}
async function runShared(map, key, loader) {
  let entry = map.get(key);
  if (entry && Date.now() - entry.at > SHARED_MAX_MS) { map.delete(key); entry = null; }
  if (!entry) {
    const p = Promise.resolve().then(loader);
    entry = { p, at: Date.now() };
    const mine = entry;
    const clear = () => { if (map.get(key) === mine) map.delete(key); };
    p.then(clear, clear);
    return p;
  }
  try { return await entry.p; } catch (err) {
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
function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": origin || "*", "Access-Control-Allow-Methods": "GET, OPTIONS", Vary: "Origin" }
  });
}
function logFailure(what, err) {
  if (Date.now() - lastFailLog < 60 * 1000) return;
  lastFailLog = Date.now();
  console.warn(JSON.stringify({ hosac: "roads-upstream-failed", what, error: String((err && err.message) || err) }));
}

// ---- DATEX II helpers: keys may carry a namespace prefix ("sit:situationRecord") ----
const bare = (k) => String(k).replace(/^.*:/, "");
function walk(node, fn, depth = 0, key = "") {
  if (depth > 40 || node == null) return;
  if (Array.isArray(node)) { for (const x of node) walk(x, fn, depth + 1, key); return; }
  if (typeof node !== "object") return;
  if (fn(node, key) === false) return;
  for (const [k, v] of Object.entries(node)) if (v && typeof v === "object") walk(v, fn, depth + 1, bare(k));
}
function findAll(node, name, max = 20) {
  const out = [];
  walk(node, (o) => {
    for (const [k, v] of Object.entries(o)) if (bare(k) === name && out.length < max) out.push(v);
  });
  return out;
}
function textOf(v) {
  if (v == null) return null;
  if (typeof v === "string" || typeof v === "number") return String(v);
  if (Array.isArray(v)) { for (const x of v) { const t = textOf(x); if (t) return t; } return null; }
  if (typeof v === "object") {
    for (const k of ["value", "#text", "text", "_"]) if (v[k] != null) return textOf(v[k]);
    for (const k of ["values", "value", "comment", "commentText"]) { const f = findAll(v, k, 1)[0]; if (f != null && f !== v) { const t = textOf(f); if (t) return t; } }
  }
  return null;
}
const first = (node, name) => { const v = findAll(node, name, 1)[0]; return v === undefined ? null : v; };
function points(node) {
  const pts = [];
  walk(node, (o) => {
    let la = null, lo = null;
    for (const [k, v] of Object.entries(o)) {
      const b = bare(k);
      if (b === "latitude") la = Number(textOf(v));
      if (b === "longitude") lo = Number(textOf(v));
    }
    if (Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && pts.length < 400) pts.push([la, lo]);
    // GML line strings (what National Highways sends): "posList" = "lat lon lat lon ..." in EPSG:4326.
    for (const [k, v] of Object.entries(o)) {
      if (bare(k) !== "posList") continue;
      const dim = Number(textOf(o.srsDimension)) || 2;
      const n = String(textOf(v) || "").trim().split(/[\s,]+/).map(Number);
      for (let i = 0; i + 1 < n.length && pts.length < 400; i += dim) {
        if (Number.isFinite(n[i]) && Number.isFinite(n[i + 1]) && Math.abs(n[i]) <= 90 && Math.abs(n[i + 1]) <= 180) pts.push([n[i], n[i + 1]]);
      }
    }
  });
  // GeoJSON-style coordinates, in case the service sends any
  for (const c of findAll(node, "coordinates", 5)) {
    const flat = (a) => (Array.isArray(a) && typeof a[0] === "number" ? [a] : Array.isArray(a) ? a.flatMap(flat) : []);
    for (const p of flat(c)) if (p.length >= 2 && Math.abs(p[1]) <= 90) pts.push([p[1], p[0]]);
  }
  return pts;
}

// Pull the situation records out of the reply, whatever its exact wrapping.
function extractRecords(data) {
  const recs = [];
  walk(data, (o, key) => {
    for (const [k, v] of Object.entries(o)) {
      if (bare(k) !== "situationRecord") continue;
      const list = Array.isArray(v) ? v : [v];
      const sitId = o.id || o["@id"] || null;
      for (const r of list) if (r && typeof r === "object") recs.push({ r, sitId, situation: o });
    }
  });
  return recs;
}

const CAUSE_TEXT = {
  accident: "Accident", vehicleobstruction: "Vehicle obstruction", brokendownvehicle: "Broken-down vehicle",
  obstruction: "Obstruction", roadmaintenance: "Roadworks", constructionwork: "Construction work",
  authorityoperation: "Police / authority operation", emergencyservices: "Emergency services",
  poorenvironment: "Weather", environmentalobstruction: "Debris / flooding", infrastructuredamageobstruction: "Damaged road",
  animalpresenceobstruction: "Animals on the road", abnormaltraffic: "Heavy traffic", fire: "Fire", spillage: "Spillage",
  publicevent: "Event", equipmentorsystemfault: "Equipment fault", disturbanceactivity: "Incident"
};
const nice = (s) => String(s || "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());

function normalise({ r: rec, sitId, situation }) {
  // Records arrive wrapped by their type, e.g. { sitRoadOrCarriagewayOrLaneManagement: {...} }.
  let r = rec, typeKey = null;
  const ks = Object.keys(rec);
  if (ks.length === 1 && rec[ks[0]] && typeof rec[ks[0]] === "object" && !Array.isArray(rec[ks[0]])) { typeKey = ks[0]; r = rec[ks[0]]; }
  const pts = points(r);
  if (!pts.length) return null;
  const typeRaw = (typeKey && typeKey.replace(/^(sit|loc|com)(?=[A-Z])/, "")) || r["@xsi:type"] || r["xsi:type"] || r.type || r["@type"] || Object.keys(r).find((k) => /Management|Closure|Obstruction|Accident/.test(k)) || "";
  // causeType is often just the record type again; the detailed cause says more when present.
  const generic = (x) => !x || /^roadorcarriagewayorlanemanagement$|^other$|^unknown$/i.test(String(x).replace(/[^a-z]/gi, ""));
  const c1 = textOf(first(r, "causeType")), c2 = textOf(first(r, "detailedCauseType"));
  const causeRaw = (!generic(c2) && c2) || (!generic(c1) && c1) || "";
  const mgmt = findAll(r, "roadOrCarriagewayOrLaneManagementType", 3).map(textOf).filter(Boolean);
  const laneStatus = findAll(r, "laneStatus", 6).map(textOf).filter(Boolean);
  const allText = JSON.stringify(r).toLowerCase();
  const fullClosure = /roadclosed|carriagewayclosures|carriagewayclosed|roadclosure/.test(mgmt.join(" ").toLowerCase() + " " + allText.slice(0, 20000));
  const comments = findAll(r, "generalPublicComment", 4).map(textOf).filter(Boolean);
  const where = textOf(first(r, "locationDescription"));
  const roadName = textOf(first(r, "roadName")) || textOf(first(r, "roadNumber")) || textOf(first(situation, "roadName")) || textOf(first(situation, "roadNumber"));
  const direction = textOf(first(r, "directionOnLinearSection")) || textOf(first(r, "directionBoundOnLinearSection")) || textOf(first(r, "carriageway")) || textOf(first(r, "directionRelativeOnLinearSection")) || textOf(first(r, "direction"));
  const start = textOf(first(r, "overallStartTime"));
  const end = textOf(first(r, "overallEndTime"));
  const status = textOf(first(r, "validityStatus"));
  const created = textOf(first(r, "situationRecordCreationTime")) || textOf(first(r, "situationRecordVersionTime"));
  const severity = textOf(first(r, "severity"));
  const causeKey = causeRaw.replace(/[^a-z]/gi, "").toLowerCase();
  return {
    id: String(r.idG || r.id || r["@id"] || sitId || `${pts[0][0].toFixed(4)},${pts[0][1].toFixed(4)}`),
    road: roadName ? String(roadName).trim() : null,
    direction: direction ? nice(direction) : null,
    cause: CAUSE_TEXT[causeKey] || (causeRaw ? nice(causeRaw) : null),
    kind: nice(String(typeRaw).replace(/^.*:/, "")),
    management: mgmt.map(nice),
    lanes: laneStatus.slice(0, 6).map(nice),
    fullClosure,
    comment: comments.join(" ").replace(/\s+/g, " ").trim().slice(0, 400) || null,
    where: where ? String(where).replace(/\s+/g, " ").trim().slice(0, 200) : null,
    severity: severity || null,
    status: status || null,
    start: start || created || null,
    end: end || null,
    lat: pts[0][0], lon: pts[0][1],
    line: pts.length > 1 ? thin(pts, 40) : null
  };
}
function thin(pts, n) {
  if (pts.length <= n) return pts.map((p) => [+p[0].toFixed(5), +p[1].toFixed(5)]);
  const out = [];
  for (let i = 0; i < n; i++) { const p = pts[Math.round((i * (pts.length - 1)) / (n - 1))]; out.push([+p[0].toFixed(5), +p[1].toFixed(5)]); }
  return out;
}

function nextCursor(res, data) {
  for (const h of ["x-next", "pageCursor", "x-page-cursor", "x-next-page-cursor", "nextPageCursor"]) {
    const v = res.headers.get(h);
    if (!v) continue;
    const m = /[?&]pageCursor=([^&]+)/i.exec(v); // the header may hold the whole next-page address
    return m ? decodeURIComponent(m[1]) : v;
  }
  const link = res.headers.get("link");
  if (link) { const m = /[?&]pageCursor=([^&>]+)[^>]*>;\s*rel="?next/i.exec(link); if (m) return decodeURIComponent(m[1]); }
  for (const k of ["nextPageCursor", "pageCursor", "nextCursor"]) { const v = first(data, k); if (v && typeof v !== "object") return String(v); }
  return null;
}

async function nhGet(env, url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { "Ocp-Apim-Subscription-Key": env.NH_API_KEY, Accept: "application/json", "X-Response-MediaType": "application/json", "X-Data-Format": "DATEXII", "User-Agent": UA }, signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`), { status: res.status });
    let data;
    try { data = JSON.parse(text); } catch (_) { throw new Error(`National Highways sent something that isn't JSON (${text.slice(0, 60)})`); }
    return { res, data, bytes: text.length };
  } finally { clearTimeout(t); }
}

function windowParams() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString().slice(0, 19); // 'YYYY-MM-DDThh:mm:ss' (UTC), as the API requires
  return `closureType=unplanned&startDateTime=${encodeURIComponent(iso(now - 12 * 3600e3))}&endDateTime=${encodeURIComponent(iso(now + 3600e3))}`;
}

async function loadNational(env) {
  const records = [];
  let cursor = null, pages = 0, more = false;
  do {
    const url = `${API}?${windowParams()}${cursor ? `&pageCursor=${encodeURIComponent(cursor)}` : ""}`;
    const { res, data } = await nhGet(env, url);
    pages++;
    for (const x of extractRecords(data)) { const n = normalise(x); if (n) records.push(n); }
    cursor = nextCursor(res, data);
    if (cursor && pages >= MAX_PAGES) { more = true; break; }
  } while (cursor);
  // Drop records that have ended.
  const now = Date.now();
  const live = records.filter((r) => !(r.end && Date.parse(r.end) < now) && !/inactive|suspended/i.test(r.status || ""));
  // One entry per id (a closure can arrive as several records); keep the full closure if any.
  const byId = new Map();
  for (const r of live) { const o = byId.get(r.id); if (!o || (r.fullClosure && !o.fullClosure)) byId.set(r.id, r); }
  return { at: Date.now(), records: [...byId.values()], pages, more };
}

async function getNational(env) {
  if (national && Date.now() - national.at < TTL_MS) return { ...national, cache: "HIT" };
  try {
    national = await runShared(inflight, "national", () => loadNational(env));
    return { ...national, cache: "MISS" };
  } catch (err) {
    logFailure("closures", err);
    if (national && Date.now() - national.at < STALE_MAX_MS) return { ...national, cache: "STALE", warning: String(err.message || err) };
    throw err;
  }
}

function kmBetween(a, b, c, d) {
  const R = 6371, r = Math.PI / 180;
  const x = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

async function probe(env) {
  if (lastProbe && Date.now() - lastProbe.at < PROBE_MIN_MS) return { ...lastProbe.value, cachedSec: Math.round((Date.now() - lastProbe.at) / 1000) };
  let value;
  try {
    const { res, data, bytes } = await nhGet(env, `${API}?${windowParams()}`);
    const recs = extractRecords(data);
    const parsed = recs.map(normalise).filter(Boolean);
    value = {
      ok: true, bytes, records: recs.length, parsedWithLocation: parsed.length,
      headers: [...res.headers.keys()].filter((h) => !/cookie|set-cookie/i.test(h)),
      topLevelKeys: data && typeof data === "object" ? Object.keys(data).slice(0, 20) : typeof data,
      cursor: nextCursor(res, data) ? "yes" : "no",
      sampleParsed: parsed.slice(0, 3),
      sampleRaw: recs[0] ? JSON.stringify(recs[0].r).slice(0, 2500) : null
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
      const body = { ok: true, version: VERSION, keySet: Boolean(env.NH_API_KEY), cacheAgeSec: national ? Math.round((Date.now() - national.at) / 1000) : null, records: national ? national.records.length : null };
      if (url.searchParams.get("probe") === "1") body.probe = env.NH_API_KEY ? await probe(env) : { ok: false, error: "NH_API_KEY secret not set" };
      return json(body, 200, null);
    }
    if (!originOk(origin)) return json({ ok: false, error: "Forbidden: this worker only serves HOSAC" }, 403, null);
    if (request.method !== "GET") return json({ ok: false, error: "GET only" }, 405, origin);
    if (!env.NH_API_KEY) return json({ ok: false, error: "no-key", detail: "Add the NH_API_KEY secret to hosac-roads" }, 503, origin);

    const lat = Number(url.searchParams.get("lat"));
    const lon = Number(url.searchParams.get("lon"));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return json({ ok: false, error: "lat and lon required" }, 400, origin);
    const km = Math.max(5, Math.min(MAX_RADIUS_KM, Number(url.searchParams.get("r")) || 60));
    try {
      const n = await getNational(env);
      const near = [];
      for (const r of n.records) {
        let d = kmBetween(lat, lon, r.lat, r.lon);
        if (r.line) for (const p of r.line) d = Math.min(d, kmBetween(lat, lon, p[0], p[1]));
        if (d <= km) near.push({ ...r, km: Math.round(d * 10) / 10 });
      }
      near.sort((a, b) => (b.fullClosure - a.fullClosure) || a.km - b.km);
      return json({
        ok: true, version: VERSION, radiusKm: km, count: near.length, nationalCount: n.records.length,
        incomplete: n.more || undefined, incidents: near.slice(0, 60), cache: n.cache, ageSec: Math.round((Date.now() - n.at) / 1000),
        ...(n.warning ? { warning: n.warning } : {}),
        attribution: "Contains National Highways information licensed under the Open Government Licence v3.0"
      }, 200, origin);
    } catch (err) {
      return json({ ok: false, error: "upstream", detail: String((err && err.message) || err) }, 502, origin);
    }
  }
};
