// Horizon roads worker (hosac-roads) v0.9
// Unplanned road and lane closures (accidents, breakdowns, emergencies) near you, from the
// National Highways Road and Lane Closures data service (DATEX II v3.4), free under the Open
// Government Licence. Covers England's strategic road network: motorways and major A-roads.
//
// Cloudflare settings (Workers & Pages → hosac-roads → Settings → Variables and Secrets):
//   NH_API_KEY  (Secret)  your National Highways subscription key — never put it in this file
//
// GET /?lat=51.72&lon=-2.53&r=60  →  unplanned closures within r km, nearest first
//      &planned=1                 →  also planned closures (roadworks) in the next 24 hours
// GET /bridges                    →  Severn crossings status (M48 Severn Bridge, M4 Prince of Wales Bridge)
// GET /health                     →  version, whether the key is set, cache age
// GET /health?probe=1             →  a live test call (shape of the reply), at most every 2 min
//
// National Highways allow 10 calls a minute per key. Reading their (large) DATEX II reply takes more
// processing than Cloudflare's free plan allows a normal request, so it's done only by
// POST /refresh, which the round-the-clock watch (hosac-watch) calls every 2 minutes. The result
// is kept small in KV (binding ROADS_KV) and every other request just reads that. Roadworks are
// re-read hourly, and an unchanged list isn't written again (saves processing and KV writes).
// v0.9: the watch fetches one National Highways page per request (step=page), then hands the
// pages back to be stored (step=store), so no single request parses the whole national list.

const VERSION = "0.9";
const API = "https://api.data.nationalhighways.co.uk/roads/v2.0/closures";
const UA = "HOSAC road incidents display (personal, non-commercial; https://andyfrog391.github.io/hosac/)";
const TTL_MS = 3 * 60 * 1000;
const STALE_MAX_MS = 20 * 60 * 1000;
const TIMEOUT_MS = 12000;
const MAX_PAGES = 5;
const MAX_RADIUS_KM = 200;
const PROBE_MIN_MS = 2 * 60 * 1000;
const PLANNED_TTL_MS = 60 * 60 * 1000;  // roadworks are planned days ahead: hourly is plenty
const PLANNED_MAX_PAGES = 6;
const PLANNED_AHEAD_MS = 24 * 3600e3;

// The two Severn crossings (both run by National Highways): road number plus a box around each span.
const BRIDGES = {
  m48: { name: "M48 Severn Bridge", road: "M48", box: [51.595, -2.685, 51.630, -2.620] },
  m4: { name: "M4 Prince of Wales Bridge", road: "M4", box: [51.555, -2.735, 51.600, -2.660] }
};

const ALLOWED_ORIGINS = new Set(["https://andyfrog391.github.io"]);
const ALLOW_LOCAL_TESTING = false; // true only while testing from this computer

let national = null;      // { at, records, pages, more }  (unplanned)
let plannedCache = null;  // same shape, planned in the next 24 h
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
  // Fast path: National Highways' layout is { D2Payload: { situation: [ { situationRecord: [...] } ] } }.
  const sits = data && data.D2Payload && data.D2Payload.situation;
  if (Array.isArray(sits) && sits.length && sits[0] && sits[0].situationRecord) {
    const out = [];
    for (const o of sits) {
      const v = o && o.situationRecord;
      if (!v) continue;
      for (const r of Array.isArray(v) ? v : [v]) if (r && typeof r === "object") out.push({ r, sitId: o.idG || o.id || null, situation: o });
    }
    return out;
  }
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

// One pass over a record, collecting everything normalise() needs (cheap on CPU).
const WANT = new Set(["causeType", "detailedCauseType", "roadOrCarriagewayOrLaneManagementType", "laneStatus", "generalPublicComment", "locationDescription",
  "roadName", "roadNumber", "directionOnLinearSection", "directionBoundOnLinearSection", "carriageway", "directionRelativeOnLinearSection", "direction",
  "overallStartTime", "overallEndTime", "validityStatus", "situationRecordCreationTime", "situationRecordVersionTime", "severity"]);
const CLOSED_RE = /roadclosed|carriagewayclosures|carriagewayclosed|roadclosure/i;
function scan(node) {
  const got = {}, pts = [];
  let closed = false;
  const stack = [node];
  let guard = 0;
  while (stack.length && guard++ < 20000) {
    const o = stack.pop();
    if (!o || typeof o !== "object") continue;
    if (Array.isArray(o)) { for (let i = o.length - 1; i >= 0; i--) stack.push(o[i]); continue; }
    let la = null, lo = null;
    for (const k in o) {
      const v = o[k];
      const b = k.indexOf(":") >= 0 ? bare(k) : k;
      if (typeof v === "string") {
        if (b === "posList") {
          const dim = Number(textOf(o.srsDimension)) || 2;
          const n = v.trim().split(/[\s,]+/);
          for (let i = 0; i + 1 < n.length && pts.length < 400; i += dim) {
            const a = +n[i], c = +n[i + 1];
            if (a === a && c === c && Math.abs(a) <= 90 && Math.abs(c) <= 180) pts.push([a, c]);
          }
          continue;
        }
      }
      if (b === "latitude") la = Number(textOf(v));
      else if (b === "longitude") lo = Number(textOf(v));
      if (WANT.has(b)) (got[b] || (got[b] = [])).push(v);
      if (v && typeof v === "object") stack.push(v);
    }
    if (la != null && lo != null && la === la && lo === lo && pts.length < 400) pts.push([la, lo]);
  }
  return { got, pts, closed };
}
const one = (g, k) => (g[k] ? textOf(g[k][0]) : null);
const many = (g, k, n) => (g[k] || []).slice(0, n).map(textOf).filter(Boolean);

function normalise({ r: rec, sitId, situation }) {
  // Records arrive wrapped by their type, e.g. { sitRoadOrCarriagewayOrLaneManagement: {...} }.
  let r = rec, typeKey = null;
  const ks = Object.keys(rec);
  if (ks.length === 1 && rec[ks[0]] && typeof rec[ks[0]] === "object" && !Array.isArray(rec[ks[0]])) { typeKey = ks[0]; r = rec[ks[0]]; }
  const { got: g, pts, closed } = scan(r);
  if (!pts.length) return null;
  const typeRaw = (typeKey && typeKey.replace(/^(sit|loc|com)(?=[A-Z])/, "")) || r["@xsi:type"] || r["xsi:type"] || r.type || r["@type"] || Object.keys(r).find((k) => /Management|Closure|Obstruction|Accident/.test(k)) || "";
  // causeType is often just the record type again; the detailed cause says more when present.
  const generic = (x) => !x || /^roadorcarriagewayorlanemanagement$|^other$|^unknown$/i.test(String(x).replace(/[^a-z]/gi, ""));
  const c1 = one(g, "causeType"), c2 = one(g, "detailedCauseType");
  const causeRaw = (!generic(c2) && c2) || (!generic(c1) && c1) || "";
  const mgmt = many(g, "roadOrCarriagewayOrLaneManagementType", 3);
  const laneStatus = many(g, "laneStatus", 6);
  const fullClosure = closed || CLOSED_RE.test(mgmt.join(" "));
  const comments = many(g, "generalPublicComment", 4);
  const where = one(g, "locationDescription");
  const roadName = one(g, "roadName") || one(g, "roadNumber");
  const direction = one(g, "directionOnLinearSection") || one(g, "directionBoundOnLinearSection") || one(g, "carriageway") || one(g, "directionRelativeOnLinearSection") || one(g, "direction");
  const start = one(g, "overallStartTime");
  const end = one(g, "overallEndTime");
  const status = one(g, "validityStatus");
  const created = one(g, "situationRecordCreationTime") || one(g, "situationRecordVersionTime");
  const severity = one(g, "severity");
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

function windowParams(type = "unplanned") {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString().slice(0, 19); // 'YYYY-MM-DDThh:mm:ss' (UTC), as the API requires
  const from = type === "planned" ? now - 3600e3 : now - 12 * 3600e3;
  const to = type === "planned" ? now + PLANNED_AHEAD_MS : now + 3600e3;
  return `closureType=${type}&startDateTime=${encodeURIComponent(iso(from))}&endDateTime=${encodeURIComponent(iso(to))}`;
}

// One page of National Highways' reply, normalised (roadworks cut to the home region straight away).
async function loadPage(env, type, cursor) {
  const url = `${API}?${windowParams(type)}${cursor ? `&pageCursor=${encodeURIComponent(cursor)}` : ""}`;
  const { res, data } = await nhGet(env, url);
  const records = [];
  for (const x of extractRecords(data)) {
    const n = normalise(x);
    if (!n) continue;
    n.planned = type === "planned";
    if (!n.planned || inRegion(n)) records.push(n);
  }
  return { records, cursor: nextCursor(res, data) };
}
const maxPagesFor = (type) => (type === "planned" ? PLANNED_MAX_PAGES : MAX_PAGES);

async function loadNational(env, type = "unplanned") {
  const records = [];
  const maxPages = maxPagesFor(type);
  let cursor = null, pages = 0, more = false;
  do {
    const page = await loadPage(env, type, cursor);
    pages++;
    for (const r of page.records) records.push(r);
    cursor = page.cursor;
    if (cursor && pages >= maxPages) { more = true; break; }
  } while (cursor);
  return finalise(records, pages, more);
}
function finalise(records, pages, more) {
  // Drop records that have ended.
  const now = Date.now();
  const live = records.filter((r) => !(r.end && Date.parse(r.end) < now) && !/inactive|suspended/i.test(r.status || ""));
  // One entry per id (a closure can arrive as several records); keep the full closure if any.
  const byId = new Map();
  for (const r of live) { const o = byId.get(r.id); if (!o || (r.fullClosure && !o.fullClosure)) byId.set(r.id, r); }
  return { at: Date.now(), records: [...byId.values()], pages, more };
}

// Planned works are kept only for the region around home (the national list is large).
const REGION = [50.6, -4.8, 52.9, -0.6]; // south, west, north, east
const inRegion = (r) => (r.lat >= REGION[0] && r.lat <= REGION[2] && r.lon >= REGION[1] && r.lon <= REGION[3]) || (r.line && r.line.some((p) => p[0] >= REGION[0] && p[0] <= REGION[2] && p[1] >= REGION[1] && p[1] <= REGION[3]));
const UNPLANNED_REFRESH_MS = 150 * 1000;
const KV_KEY = { unplanned: "nat:unplanned", planned: "nat:planned" };

async function kvRead(env, type) {
  if (!env.ROADS_KV) return null;
  try { return await env.ROADS_KV.get(KV_KEY[type], "json"); } catch (_) { return null; }
}
// Read the stored list (memory first, then KV). Only loads from National Highways itself when
// nothing has ever been stored (first run), so ordinary requests stay light.
async function getStored(env, type) {
  const mem = type === "planned" ? plannedCache : national;
  const ttl = type === "planned" ? PLANNED_TTL_MS : TTL_MS;
  if (mem && Date.now() - mem.at < Math.min(ttl, 60 * 1000)) return { ...mem, cache: "HIT" };
  const kv = await kvRead(env, type);
  if (kv && kv.at) {
    if (type === "planned") plannedCache = kv; else national = kv;
    const age = Date.now() - kv.at;
    return { ...kv, cache: age < ttl * 2 ? "KV" : "STALE", ...(age > Math.max(STALE_MAX_MS * 3, ttl * 2) ? { warning: `road data ${Math.round(age / 60000)} min old` } : {}) };
  }
  if (mem) return { ...mem, cache: "STALE" };
  // Nothing stored yet: load directly this once.
  const fresh = await refreshType(env, type);
  return { ...fresh, cache: "MISS" };
}
// A short fingerprint of a list, so an unchanged one isn't stored again.
const listSig = (records) => records.map((r) => `${r.id}~${r.status || ""}~${r.end || ""}~${r.fullClosure ? 1 : 0}~${r.lanes || ""}`).sort().join("|");
const checkedAt = { unplanned: 0, planned: 0 }; // when this copy last checked (may be newer than the stored "at")
async function refreshType(env, type, stored, preloaded) {
  const loaded = preloaded || await runShared(inflight, type, () => loadNational(env, type));
  const value = type === "planned" ? { ...loaded, records: loaded.records.filter(inRegion) } : loaded;
  value.sig = listSig(value.records);
  checkedAt[type] = Date.now();
  // Unchanged: keep what's stored, unless it's getting old (then write anyway, so the "at" stays honest).
  if (stored && stored.sig === value.sig && Date.now() - stored.at < (type === "planned" ? 3 * PLANNED_TTL_MS : 15 * 60 * 1000)) {
    const keep = { ...stored, checkedAt: checkedAt[type] };
    if (type === "planned") plannedCache = keep; else national = keep;
    return { ...keep, unchanged: true };
  }
  if (type === "planned") plannedCache = value; else national = value;
  if (env.ROADS_KV) await env.ROADS_KV.put(KV_KEY[type], JSON.stringify(value));
  return value;
}
const REFRESH_EVERY = { unplanned: UNPLANNED_REFRESH_MS, planned: PLANNED_TTL_MS };
// Is a refresh of this list due? Returns { due: false, why } or { due: true, kv } (kv = what's stored).
async function dueCheck(env, type) {
  const every = REFRESH_EVERY[type];
  if (checkedAt[type] && Date.now() - checkedAt[type] < every) return { due: false, why: `checked ${Math.round((Date.now() - checkedAt[type]) / 1000)} s ago` };
  const kv = await kvRead(env, type);
  if (kv && kv.at && Date.now() - kv.at < every) return { due: false, why: `fresh (${Math.round((Date.now() - kv.at) / 1000)} s)` };
  return { due: true, kv };
}
async function refresh(env, only) {
  const out = {};
  for (const type of ["unplanned", "planned"]) {
    if (only && only !== type) continue;
    const d = await dueCheck(env, type);
    if (!d.due) { out[type] = d.why; continue; }
    const kv = d.kv;
    try {
      const v = await refreshType(env, type, kv);
      out[type] = `${v.unchanged ? "unchanged" : "refreshed"}: ${v.records.length} records`;
    } catch (err) {
      logFailure(type, err);
      out[type] = `failed: ${String((err && err.message) || err).slice(0, 120)}`;
    }
  }
  return out;
}

// Paged refresh (used by hosac-watch). Parsing several big National Highways pages in one request
// can use far more CPU than the free plan allows, so the watch asks for one page per request:
//   POST /refresh?type=T&step=page&page=N[&cursor=C]  one page's records (a JSON array).
//        Headers: X-Due: 0 when nothing is due (page 1 only), X-Next-Cursor when there's another
//        page to fetch, X-More: 1 when the page limit cut the list short.
//   POST /refresh?type=T&step=store  body {"pages":n,"more":bool,"parts":[[...],[...]]}: the pages
//        joined, finished closures dropped, and stored (unless unchanged).
async function refreshPage(env, type, url, origin) {
  const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
  const cursor = url.searchParams.get("cursor") || null;
  const headers = (extra) => ({ "Access-Control-Allow-Origin": origin, Vary: "Origin", "Content-Type": "application/json", "Cache-Control": "no-store", ...extra });
  if (page === 1) {
    const d = await dueCheck(env, type);
    if (!d.due) return new Response("[]", { status: 200, headers: headers({ "X-Due": "0", "X-Status": d.why }) });
  }
  try {
    const p = await loadPage(env, type, page === 1 ? null : cursor);
    const extra = { "X-Due": "1" };
    if (p.cursor && page < maxPagesFor(type)) extra["X-Next-Cursor"] = p.cursor;
    else if (p.cursor) extra["X-More"] = "1";
    return new Response(JSON.stringify(p.records), { status: 200, headers: headers(extra) });
  } catch (err) {
    logFailure(type, err);
    return json({ ok: false, error: String((err && err.message) || err).slice(0, 200) }, 502, origin);
  }
}
async function refreshStore(env, type, request, origin) {
  let body;
  try { body = await request.json(); } catch (_) { return json({ ok: false, error: "bad body" }, 400, origin); }
  const parts = Array.isArray(body && body.parts) ? body.parts : null;
  if (!parts || !parts.length) return json({ ok: false, error: "no pages" }, 400, origin);
  const records = [];
  for (const part of parts) if (Array.isArray(part)) for (const r of part) if (r && r.id && Number.isFinite(r.lat) && Number.isFinite(r.lon)) records.push(r);
  const loaded = finalise(records, parts.length, Boolean(body.more));
  const v = await refreshType(env, type, await kvRead(env, type), loaded);
  return json({ ok: true, version: VERSION, refresh: { [type]: `${v.unchanged ? "unchanged" : "refreshed"}: ${v.records.length} records (${parts.length} page${parts.length === 1 ? "" : "s"})` } }, 200, origin);
}

async function getPlanned(env) {
  try {
    return await getStored(env, "planned");
  } catch (err) {
    logFailure("planned", err);
    return { at: 0, records: [], error: String(err.message || err) };
  }
}

// Planned works often span weeks but only close the road at night; we can't read their nightly
// pattern reliably, so only works lasting a day or less count as "on now".
const DAY_MS = 24 * 3600e3;
function activeNow(r, now = Date.now()) {
  const s = r.start ? Date.parse(r.start) : NaN, e = r.end ? Date.parse(r.end) : NaN;
  if (/suspended|inactive/i.test(r.status || "")) return false;
  if (!r.planned) return !(Number.isFinite(e) && e < now);
  if (!Number.isFinite(s) || s > now) return false;
  if (Number.isFinite(e) && (e < now || e - s > DAY_MS)) return false;
  return true;
}

function onBridge(r, b) {
  const road = String(r.road || "").toUpperCase().replace(/\s+/g, "");
  if (road && road !== b.road) return false;
  const inBox = (p) => p[0] >= b.box[0] && p[0] <= b.box[2] && p[1] >= b.box[1] && p[1] <= b.box[3];
  if (inBox([r.lat, r.lon])) return true;
  if (r.line && r.line.some(inBox)) return true;
  return /severn bridge|prince of wales bridge|second severn/i.test(`${r.where || ""} ${r.comment || ""}`) && (!road || road === b.road);
}

function dirKey(r) {
  const t = `${r.direction || ""} ${r.where || ""}`.toLowerCase();
  if (/east/.test(t)) return "eastbound";
  if (/west/.test(t)) return "westbound";
  return "both";
}

async function bridgesStatus(env) {
  const [u, p] = await Promise.all([getNational(env), getPlanned(env)]);
  const now = Date.now();
  const all = [...u.records, ...p.records];
  const out = {};
  for (const [key, b] of Object.entries(BRIDGES)) {
    const items = all.filter((r) => onBridge(r, b));
    const now_ = items.filter((r) => activeNow(r, now));
    const dirs = { eastbound: "open", westbound: "open" };
    const rank = { open: 0, restricted: 1, closed: 2 };
    for (const r of now_) {
      const st = r.fullClosure ? "closed" : "restricted";
      const d = dirKey(r);
      for (const k of d === "both" ? ["eastbound", "westbound"] : [d]) if (rank[st] > rank[dirs[k]]) dirs[k] = st;
    }
    const overall = rank[dirs.eastbound] >= rank[dirs.westbound] ? dirs.eastbound : dirs.westbound;
    const upcoming = items.filter((r) => r.planned && r.start && Date.parse(r.start) > now && Date.parse(r.start) - now < PLANNED_AHEAD_MS)
      .sort((a, c) => Date.parse(a.start) - Date.parse(c.start)).slice(0, 4);
    const slim = (r) => ({ id: r.id, direction: dirKey(r), full: r.fullClosure, planned: r.planned, cause: r.cause, where: r.where, comment: r.comment, lanes: r.lanes, start: r.start, end: r.end });
    out[key] = { name: b.name, status: overall, directions: dirs, now: now_.map(slim), upcoming: upcoming.map(slim) };
  }
  return { bridges: out, unplannedAgeSec: Math.round((now - u.at) / 1000), plannedAgeSec: p.at ? Math.round((now - p.at) / 1000) : null, plannedError: p.error || undefined };
}

async function getNational(env) {
  try {
    return await getStored(env, "unplanned");
  } catch (err) {
    logFailure("closures", err);
    if (national) return { ...national, cache: "STALE", warning: String(err.message || err) };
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
    if (request.method !== "GET" && !(request.method === "POST" && url.pathname === "/refresh")) return json({ ok: false, error: "GET only" }, 405, origin);
    if (!env.NH_API_KEY) return json({ ok: false, error: "no-key", detail: "Add the NH_API_KEY secret to hosac-roads" }, 503, origin);

    if (url.pathname === "/refresh") {
      const only = ["unplanned", "planned"].includes(url.searchParams.get("type")) ? url.searchParams.get("type") : null;
      const step = url.searchParams.get("step");
      if (only && step === "page") return refreshPage(env, only, url, origin);
      if (only && step === "store") return refreshStore(env, only, request, origin);
      return json({ ok: true, version: VERSION, refresh: await refresh(env, only) }, 200, origin);
    }

    if (url.pathname === "/bridges") {
      try {
        return json({ ok: true, version: VERSION, ...(await bridgesStatus(env)), attribution: "Contains National Highways information licensed under the Open Government Licence v3.0" }, 200, origin);
      } catch (err) {
        return json({ ok: false, error: "upstream", detail: String((err && err.message) || err) }, 502, origin);
      }
    }

    const lat = Number(url.searchParams.get("lat"));
    const lon = Number(url.searchParams.get("lon"));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return json({ ok: false, error: "lat and lon required" }, 400, origin);
    const km = Math.max(5, Math.min(MAX_RADIUS_KM, Number(url.searchParams.get("r")) || 60));
    try {
      const n = await getNational(env);
      const wantPlanned = url.searchParams.get("planned") === "1";
      const p = wantPlanned ? await getPlanned(env) : null;
      const near = [];
      for (const r of [...n.records, ...(p ? p.records : [])]) {
        if (r.planned && /suspended|inactive/i.test(r.status || "")) continue;
        if (r.end && Date.parse(r.end) < Date.now()) continue; // finished since the list was stored
        let d = kmBetween(lat, lon, r.lat, r.lon);
        if (r.line) for (const p of r.line) d = Math.min(d, kmBetween(lat, lon, p[0], p[1]));
        if (d <= km) near.push({ ...r, km: Math.round(d * 10) / 10, now: activeNow(r) });
      }
      near.sort((a, b) => (a.planned - b.planned) || (b.fullClosure - a.fullClosure) || a.km - b.km);
      return json({
        ok: true, version: VERSION, radiusKm: km, count: near.length, nationalCount: n.records.length,
        incomplete: n.more || (p && p.more) || undefined, incidents: near.slice(0, 120), plannedError: p && p.error ? p.error : undefined, cache: n.cache, ageSec: Math.round((Date.now() - n.at) / 1000),
        ...(n.warning ? { warning: n.warning } : {}),
        attribution: "Contains National Highways information licensed under the Open Government Licence v3.0"
      }, 200, origin);
    } catch (err) {
      return json({ ok: false, error: "upstream", detail: String((err && err.message) || err) }, 502, origin);
    }
  }
};
