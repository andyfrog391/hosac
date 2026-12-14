// Horizon round-the-clock watch (Worker "hosac-watch") v0.10
// Runs every 2 minutes on a Cloudflare schedule, whatever the tablet is doing:
//   - aircraft emergencies (7700/7600/7500/7400) and emergency-service aircraft (air ambulance,
//     police, SAR by callsign or UK squawk) inside the same aircraft range as the screen
//     (Settings: weekdays / weekends by day, night), so anything announced is also on the map
//   - distress beacons and rescue / patrol boats under way (Open Waters AIS via hosac-ships)
//   - road closures and accidents nearby, and the Severn crossings (National Highways via hosac-roads)
//   - Met Office Amber and Red weather warnings that cover home (via hosac-metoffice-warnings)
// Keeps a 48-hour activity log with tracks (D1 database), and sends Alexa announcements through
// hosac-notify (which handles quiet hours). hosac-notify has no public address: screens reach
// Alexa through this Worker.
//
// Bindings (set by the deploy): DB (D1 "hosac-watch"), AIRCRAFT, SHIPS, ROADS, NOTIFY, METOFFICE, AI (service bindings).
// Secret: HORIZON_KEY, the passphrase. Every endpoint except /health needs it in the
// X-Horizon-Key header (screens keep it in Settings). Without the secret set, they all refuse.
// GET  /activity   →  last 24 h of activity
// GET  /home       →  { home, alexaMode }
// POST /home       →  { alexaMode, acRange } (Announce on Alexa: all / alarms / off; the screen's
//                     aircraft range: { auto, weekdayMi, weekendMi, nightMi, fixedKm, sky }), and
//                     { setHome: true, lat, lon } only from the "Set watch home" button
// POST /notify     →  passed on to hosac-notify (a screen's own alert)
// POST /test       →  Alexa test, via hosac-notify
// POST /ai/explain, /ai/briefing, GET /ai/usage  →  passed on to hosac-ai (Gemini notes)
// POST /clear      →  delete finished entries
// POST /run        →  run a check now
// GET  /health     →  last run and what it saw (no passphrase needed; no locations in it)

const VERSION = "0.10";
const ORIGIN = "https://andyfrog391.github.io";
const DEFAULT_HOME = { lat: 51.7344, lon: -2.5307 };
const AIR_MAX_NM = 200;
// The screen's aircraft range (sent by the tablet; these are the defaults until it does).
const DEFAULT_AC_RANGE = { auto: true, weekdayMi: 25, weekendMi: 50, nightMi: 100, fixedKm: 96.6, sky: "auto" };
const MI_KM = 1.609344;
// Sun altitude in degrees (good to a fraction of a degree), for day / night like the screen's Auto mode.
function sunAltitude(ms, lat, lon) {
  const r = Math.PI / 180, d = ms / 86400000 - 10957.5;
  const g = (357.529 + 0.98560028 * d) * r, q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * r, e = (23.439 - 0.00000036 * d) * r;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)), dec = Math.asin(Math.sin(e) * Math.sin(L));
  const ha = (((18.697374558 + 24.06570982441908 * d) % 24) * 15 + lon) * r - ra;
  return Math.asin(Math.sin(lat * r) * Math.sin(dec) + Math.cos(lat * r) * Math.cos(dec) * Math.cos(ha)) / r;
}
function aircraftRangeKm(range, home, ms) {
  const g = { ...DEFAULT_AC_RANGE, ...(range || {}) };
  if (!g.auto) return Math.min(600, Math.max(10, Number(g.fixedKm) || DEFAULT_AC_RANGE.fixedKm));
  const night = g.sky === "night" ? true : g.sky === "day" ? false : sunAltitude(ms, home.lat, home.lon) < -0.833;
  const wd = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short" }).format(new Date(ms));
  const mi = night ? g.nightMi : (wd === "Sat" || wd === "Sun") ? g.weekendMi : g.weekdayMi;
  return Math.max(5, Math.min(370, Number(mi) || 25)) * MI_KM;
}
const SHIP_RADIUS_KM = 60;
const SAR_ALERT_KM = 30;
const ACTIVE_KN = 3;
const ROAD_RADIUS_KM = 30;
const ROAD_ALERT_KM = 25;
const ACCIDENT_ALERT_KM = 12;
const LOG_END_AFTER_MS = 10 * 60 * 1000;
const LOG_KEEP_MS = 48 * 3600 * 1000;
const POINT_MIN_MS = 60 * 1000;
const MAX_POINTS = 400;
const BRIDGE_PINS = { m48: [51.612, -2.645], m4: [51.575, -2.70] };
const EMERGENCY_SQUAWKS = { "7700": "General emergency", "7600": "Radio failure", "7500": "Unlawful interference", "7400": "Drone lost link" };

const ALLOWED_ORIGINS = new Set([ORIGIN]);
function originOk(o) { return Boolean(o) && ALLOWED_ORIGINS.has(o); }
function json(body, status, origin) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": origin || "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Horizon-Key", Vary: "Origin" } });
}
// Passphrase check (same time whatever the guess, so it can't be worked out letter by letter).
function keyOk(request, env) {
  const want = String(env.HORIZON_KEY || "");
  const got = String(request.headers.get("X-Horizon-Key") || "");
  if (!want) return false;
  let diff = want.length ^ got.length;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i % Math.max(got.length, 1));
  return diff === 0;
}

function kmBetween(a, b, c, d) {
  const R = 6371, r = Math.PI / 180;
  const x = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const CARD = ["north", "north-north-east", "north-east", "east-north-east", "east", "east-south-east", "south-east", "south-south-east", "south", "south-south-west", "south-west", "west-south-west", "west", "west-north-west", "north-west", "north-north-west"];
function dirTo(h, lat, lon) {
  const r = Math.PI / 180;
  const y = Math.sin((lon - h.lon) * r) * Math.cos(lat * r);
  const x = Math.cos(h.lat * r) * Math.sin(lat * r) - Math.sin(h.lat * r) * Math.cos(lat * r) * Math.cos((lon - h.lon) * r);
  return CARD[Math.round(((Math.atan2(y, x) / r + 360) % 360) / 22.5) % 16];
}
const kmSay = (km) => (km < 10 ? `${km.toFixed(1)} kilometres` : `${Math.round(km)} kilometres`);

// Quiet hours (same as hosac-notify): nothing is spoken 21:30–07:00 UK time.
function ukMinutes(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  return (Number(parts.find((p) => p.type === "hour").value) % 24) * 60 + Number(parts.find((p) => p.type === "minute").value);
}
function isQuiet(d = new Date()) { const m = ukMinutes(d); return m >= 21 * 60 + 30 || m < 7 * 60; }
const ukDate = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(d);

// Aircraft: ask in patient mode (the feeds get longer to answer) and try once more if it still fails,
// so a slow minute on the free feeds doesn't leave the watch blind to an emergency.
async function getAircraft(env, path) {
  try { return await getJson(env.AIRCRAFT, `${path}?patient=1`); }
  catch (_) {
    await new Promise((r) => setTimeout(r, 2000));
    return getJson(env.AIRCRAFT, `${path}?patient=1`);
  }
}

async function getJson(binding, path) {
  const res = await binding.fetch(new Request(`https://internal${path}`, { headers: { Origin: ORIGIN } }));
  const j = await res.json().catch(() => null);
  if (!res.ok || !j) throw new Error(`${path.split("?")[0]} HTTP ${res.status}`);
  return j;
}

function emergencyService(ac) {
  const cs = String(ac.flight || "").trim().toUpperCase();
  const op = String(ac.ownOp || "").toUpperCase();
  const desc = String(ac.desc || "").toUpperCase();
  const sq = String(ac.squawk ?? "").trim();
  if (sq === "0020") return "Air ambulance";
  if (sq === "0023") return "Search & rescue";
  if (sq === "0032" || (/^00[4-6]\d$/.test(sq) && Number(sq) >= 41 && Number(sq) <= 61)) return "Police air support";
  if (/^(HLE|LNX|HELIMED|AIRAMB)/.test(cs) || /HELI ?MED|AIR AMBULANCE|CHARITY/.test(op)) return "Air ambulance";
  if (/^(POLICE|NPAS)|^POL\d/.test(cs) || /POLICE|CONSTABULARY|NPAS/.test(op)) return "Police air support";
  if (/^(SRG|RESCUE)|^CG\d/.test(cs) || /COAST ?GUARD|SEARCH AND RESCUE/.test(op) || /\bSAR\b/.test(desc)) return "Search & rescue";
  return "";
}
// Met Office warnings: is home inside the warning polygon?
function pointInRing(lon, lat, ring) {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = +ring[i][0], yi = +ring[i][1], xj = +ring[j][0], yj = +ring[j][1];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi) inside = !inside;
  }
  return inside;
}
function containsPoint(geom, lat, lon) {
  if (!geom) return false;
  if (geom.type === "Polygon") return pointInRing(lon, lat, geom.coordinates[0]) && !geom.coordinates.slice(1).some((h) => pointInRing(lon, lat, h));
  if (geom.type === "MultiPolygon") return geom.coordinates.some((poly) => containsPoint({ type: "Polygon", coordinates: poly }, lat, lon));
  if (geom.type === "GeometryCollection") return (geom.geometries || []).some((g) => containsPoint(g, lat, lon));
  return false;
}

function beaconKind(s) {
  const p = String(s.mmsi).slice(0, 3);
  if (p === "970") return "AIS-SART distress beacon";
  if (p === "972") return "Man-overboard beacon";
  if (p === "974") return "EPIRB distress beacon";
  if (s.nav === 14 || /sart/i.test(String(s.nav))) return "AIS-SART active";
  return null;
}

async function kvGet(env, k) {
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
  if (!r) return null;
  try { return JSON.parse(r.v); } catch (_) { return null; }
}
const kvPut = (env, k, v) => env.DB.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, JSON.stringify(v));

async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS activity (lid TEXT NOT NULL, kind TEXT, name TEXT, label TEXT, detail TEXT, start INTEGER NOT NULL, last INTEGER, ended INTEGER DEFAULT 0, track TEXT, PRIMARY KEY (lid, start))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS alerted (key TEXT PRIMARY KEY, at INTEGER)")
  ]);
}

// ---------------- roads refresh, one National Highways page per request ----------------
// hosac-roads answers step=page with one page's records and the next page's cursor (header), and
// X-Due: 0 when its stored list is still fresh. The pages' text is passed back untouched to
// step=store, so this Worker never parses them.
const ROADS_PAGE_LIMIT = 8; // hosac-roads stops sooner (5 pages of incidents, 6 of roadworks)
async function refreshRoads(env, type) {
  const call = (q, body) => env.ROADS.fetch(new Request(`https://internal/refresh?type=${type}&${q}`, {
    method: "POST", headers: { Origin: ORIGIN, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body } : {})
  }));
  const parts = [];
  let cursor = "", more = false;
  for (let page = 1; page <= ROADS_PAGE_LIMIT; page++) {
    const r = await call(`step=page&page=${page}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    const text = await r.text();
    if (!r.ok) throw new Error(`page ${page}: HTTP ${r.status} ${text.slice(0, 80)}`);
    if (r.headers.get("X-Due") === "0") return "not due";
    parts.push(text);
    more = r.headers.get("X-More") === "1";
    cursor = r.headers.get("X-Next-Cursor") || "";
    if (!cursor) break;
  }
  const s = await call("step=store", `{"pages":${parts.length},"more":${more},"parts":[${parts.join(",")}]}`);
  const out = await s.text();
  if (!s.ok) throw new Error(`store: HTTP ${s.status} ${out.slice(0, 80)}`);
  return out;
}

// ---------------- one watch run ----------------
async function watch(env) {
  const now = Date.now();
  await ensureSchema(env);
  const home = (await kvGet(env, "home")) || DEFAULT_HOME;
  const airKm = aircraftRangeKm(await kvGet(env, "acRange"), home, now);
  const errors = [];
  const safe = (p, what) => p.catch((e) => { errors.push(`${what}: ${String(e.message || e).slice(0, 120)}`); return null; });
  // The roads worker reads National Highways' big reply only when asked to here, so screens never
  // have to; it stores the result for everyone. One request per page keeps each one light on CPU.
  await Promise.all(["unplanned", "planned"].map((type) =>
    refreshRoads(env, type).catch((e) => { errors.push(`roads-refresh ${type}: ${String(e.message || e).slice(0, 120)}`); })));
  const [air, sea, roads, bridges, metoffice] = await Promise.all([
    safe(getAircraft(env, `/lat/${home.lat.toFixed(4)}/lon/${home.lon.toFixed(4)}/dist/${Math.min(AIR_MAX_NM, Math.ceil(airKm / 1.852))}`), "aircraft"),
    safe(getJson(env.SHIPS, `/?lat=${home.lat.toFixed(3)}&lon=${home.lon.toFixed(3)}&r=${SHIP_RADIUS_KM}`), "ships"),
    safe(getJson(env.ROADS, `/?lat=${home.lat.toFixed(3)}&lon=${home.lon.toFixed(3)}&r=${ROAD_RADIUS_KM}`), "roads"),
    safe(getJson(env.ROADS, `/bridges`), "bridges"),
    env.METOFFICE ? safe(getJson(env.METOFFICE, `/?lat=${home.lat.toFixed(4)}&lon=${home.lon.toFixed(4)}`), "metoffice") : Promise.resolve(null)
  ]);

  const active = [];   // what goes in the activity log
  const alerts = [];   // what goes to Alexa
  const day = new Date(now).toISOString().slice(0, 10);

  for (const ac of (air && (air.ac || air.aircraft)) || []) {
    const lat = Number(ac.lat), lon = Number(ac.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const sq = String(ac.squawk ?? "").trim();
    const emg = EMERGENCY_SQUAWKS[sq] || "";
    const svc = emergencyService(ac);
    if (!emg && !svc) continue;
    const cs = String(ac.flight || ac.r || ac.hex || "Aircraft").trim();
    const km = kmBetween(home.lat, home.lon, lat, lon);
    if (km > airKm) continue; // outside the screen's circle
    const alt = Number(ac.alt_baro);
    active.push({ kind: "air", id: String(ac.hex || cs).toLowerCase(), name: cs, label: emg ? `${emg} (${sq})` : svc, lat, lon,
      detail: [ac.t, Number.isFinite(alt) ? `${Math.round(alt)} ft` : "", sq ? `squawk ${sq}` : ""].filter(Boolean).join(" · ") });
    if (emg) alerts.push({ key: `ac:${String(ac.hex || cs).toLowerCase()}:${sq}`, level: "alarm", windowMs: 30 * 60e3,
      title: `Aircraft emergency ${sq}`, speech: `Aircraft emergency. ${cs}, squawk ${sq.split("").join(" ")}, ${emg.toLowerCase()}, ${kmSay(km)} ${dirTo(home, lat, lon)}.` });
  }

  for (const s of (sea && sea.ships) || []) {
    const b = beaconKind(s);
    const t = Number(s.type);
    const rescue = t === 51, law = t === 55;
    if (!b && !rescue && !law) continue;
    const km = kmBetween(home.lat, home.lon, s.lat, s.lon);
    const moving = s.sog != null && s.sog >= ACTIVE_KN;
    if (!b && !moving) continue; // boats on their moorings don't count
    const name = s.name || b || `MMSI ${s.mmsi}`;
    active.push({ kind: "sea", id: String(s.mmsi), name, label: b || (rescue ? "Search & rescue" : "Law enforcement"), lat: s.lat, lon: s.lon,
      detail: [moving ? `${Math.round(s.sog)} kn` : "", s.dest ? `to ${s.dest}` : ""].filter(Boolean).join(" · ") });
    if (b && km <= SHIP_RADIUS_KM) alerts.push({ key: `ship-beacon:${s.mmsi}`, level: "alarm", windowMs: 30 * 60e3, title: b,
      speech: `Distress beacon at sea. ${b}, ${kmSay(km)} ${dirTo(home, s.lat, s.lon)}. If you think someone is in trouble, call 999 and ask for the Coastguard.` });
    else if (rescue && km <= SAR_ALERT_KM) alerts.push({ key: `ship-sar:${s.mmsi}:${day}`, level: "soft", windowMs: 20 * 3600e3, title: `Rescue vessel underway: ${name}`,
      speech: `Rescue vessel underway. ${name}, ${kmSay(km)} ${dirTo(home, s.lat, s.lon)}, ${Math.round(s.sog)} knots. It may be an exercise.` });
  }

  for (const r of (roads && roads.incidents) || []) {
    if (r.planned) continue;
    const accident = /accident/i.test(r.cause || "");
    const km = Number(r.km);
    if (!(r.fullClosure || accident)) continue;
    const name = [r.road, r.direction].filter(Boolean).join(" ") || "Road";
    const label = r.fullClosure ? `Closed${r.cause ? ` · ${r.cause}` : ""}` : (r.cause || "Incident");
    active.push({ kind: "road", id: String(r.id), name, label, lat: r.lat, lon: r.lon, detail: r.where || "", line: r.line });
    // The Severn crossings have their own bridge alert, so don't announce them twice.
    const onCrossing = r.lat >= 51.555 && r.lat <= 51.63 && r.lon >= -2.735 && r.lon <= -2.62 && /^M4?8?$|^M4$|^M48$/.test(String(r.road || "").replace(/\s/g, ""));
    if (!onCrossing && ((r.fullClosure && km <= ROAD_ALERT_KM) || (accident && km <= ACCIDENT_ALERT_KM))) alerts.push({ key: `road:${r.id}:${day}`, level: "soft", windowMs: 20 * 3600e3,
      title: `${name} ${label}`, speech: `${r.road || "Road"} ${r.fullClosure ? "closed" : "incident"}${r.where ? `, ${r.where}` : ""}${r.cause ? `. ${r.cause}` : ""}.` });
  }

  for (const k of ["m48", "m4"]) {
    const b = bridges && bridges.bridges && bridges.bridges[k];
    if (!b || b.status === "open") continue;
    const dirs = ["eastbound", "westbound"].filter((d) => b.directions[d] === b.status);
    const why = (b.now[0] && b.now[0].cause) || "";
    const label = `${b.status === "closed" ? "Closed" : "Restricted"}${dirs.length === 1 ? ` ${dirs[0]}` : ""}`;
    active.push({ kind: "bridge", id: `${k}:${b.status}`, name: b.name, label, lat: BRIDGE_PINS[k][0], lon: BRIDGE_PINS[k][1], detail: why });
    if (b.status === "closed") alerts.push({ key: `bridge:${k}:${dirs.join("+")}:${day}`, level: "soft", windowMs: 20 * 3600e3, title: `${b.name} ${label}`,
      speech: `${b.name} closed${dirs.length === 1 ? ` ${dirs[0]}` : ""}${why ? `. ${why}` : ""}.` });
  }

  const warnings = metoffice ? (Array.isArray(metoffice) ? metoffice : (metoffice.warnings || metoffice.features || metoffice.items || [])) : [];
  for (const f of warnings) {
    const p0 = (f && f.properties) || f || {};
    const p = (p0.properties && typeof p0.properties === "object") ? p0.properties : p0;
    const level = String(p.warningLevel || p.severity || p.level || "");
    const lv = /red/i.test(level) ? "red" : /amber/i.test(level) ? "amber" : "";
    if (!lv) continue;
    const geom = f.geometry || p0.geometry || p.geometry;
    if (!containsPoint(geom, home.lat, home.lon)) continue;
    const to = Date.parse(p.validToDate || p.validTo || p.expires || "");
    if (Number.isFinite(to) && to < now) continue;
    const from = Date.parse(p.validFromDate || p.validFrom || p.onset || "");
    const types = (Array.isArray(p.weatherType) ? p.weatherType : [p.weatherType]).filter(Boolean).join(" and ").toLowerCase() || "severe weather";
    const id = String(p.warningId || f.id || `${lv}-${types}-${p.validFromDate || ""}`);
    const whenTxt = (t) => new Date(t).toLocaleString("en-GB", { timeZone: "Europe/London", weekday: "long", hour: "numeric", minute: "2-digit" });
    // Log it while it's in force; announce it as soon as it's issued.
    if (!Number.isFinite(from) || from <= now) active.push({ kind: "weather", id, name: `Met Office ${lv} warning`, label: types, lat: home.lat, lon: home.lon, detail: Number.isFinite(to) ? `until ${whenTxt(to)}` : "" });
    alerts.push({ key: `wxsevere:${id}:${lv}`, level: "alarm", windowMs: 12 * 3600e3, title: `Met Office ${lv.toUpperCase()} warning: ${types}`,
      speech: `Met Office ${lv} weather warning for ${types}, covering your area${Number.isFinite(from) && from > now ? `, from ${whenTxt(from)}` : ""}${Number.isFinite(to) ? ` until ${whenTxt(to)}` : ""}.` });
  }

  // ---- activity log ----
  const open = (await env.DB.prepare("SELECT lid, start, last, track, name, label, detail FROM activity WHERE ended = 0").all()).results || [];
  const openBy = new Map(open.map((o) => [o.lid, o]));
  const stmts = [];
  for (const it of active) {
    const lid = `${it.kind}:${it.id}`;
    const o = openBy.get(lid);
    const pt = Number.isFinite(it.lat) && Number.isFinite(it.lon) ? [+Number(it.lat).toFixed(5), +Number(it.lon).toFixed(5), now] : null;
    if (!o) {
      const track = it.line && it.line.length > 1 ? it.line.map((p) => [p[0], p[1], now]) : (pt ? [pt] : []);
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO activity (lid, kind, name, label, detail, start, last, ended, track) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)")
        .bind(lid, it.kind, it.name, it.label, it.detail || "", now, now, JSON.stringify(track)));
    } else {
      let track = [];
      try { track = JSON.parse(o.track || "[]"); } catch (_) {}
      const p = track[track.length - 1];
      if (pt && it.kind !== "road" && it.kind !== "bridge" && it.kind !== "weather" && (!p || (now - p[2] >= POINT_MIN_MS && kmBetween(p[0], p[1], pt[0], pt[1]) > 0.05))) {
        track.push(pt);
        if (track.length > MAX_POINTS) track = track.filter((_, i) => i % 2 === 0 || i === track.length - 1);
      }
      stmts.push(env.DB.prepare("UPDATE activity SET last = ?, name = ?, label = ?, detail = ?, track = ? WHERE lid = ? AND start = ?")
        .bind(now, it.name || o.name, it.label || o.label, it.detail || o.detail || "", JSON.stringify(track), lid, o.start));
      openBy.delete(lid);
    }
  }
  // Anything open that we didn't see: finished once it's been gone for 10 minutes.
  // (If a feed failed this run, leave its entries alone.)
  const failed = new Set(errors.map((e) => e.split(":")[0]));
  const kindFeed = { air: "aircraft", sea: "ships", road: "roads", bridge: "bridges", weather: "metoffice" };
  for (const o of openBy.values()) {
    const kind = o.lid.split(":")[0];
    if (failed.has(kindFeed[kind])) continue;
    if (now - o.last > LOG_END_AFTER_MS) stmts.push(env.DB.prepare("UPDATE activity SET ended = 1 WHERE lid = ? AND start = ?").bind(o.lid, o.start));
  }
  stmts.push(env.DB.prepare("DELETE FROM activity WHERE last < ?").bind(now - LOG_KEEP_MS));
  stmts.push(env.DB.prepare("DELETE FROM alerted WHERE at < ?").bind(now - 48 * 3600e3));

  // ---- Alexa (Settings → Announce on Alexa: all / alarms / off) ----
  const mode = (await kvGet(env, "alexaMode")) || "all";
  const sent = [];
  // Alerts that came up during quiet hours, kept for a single 07:00 round-up of whatever is
  // still going on by then (anything that's over by morning isn't mentioned).
  let overnight = (await kvGet(env, "overnight")) || [];
  let overnightChanged = false;
  if (overnight.length && !isQuiet(new Date(now))) {
    const activeKeys = new Set(alerts.map((a) => a.key));
    const still = overnight.filter((o) => activeKeys.has(o.key) && !(mode === "off" || (mode === "alarms" && o.level !== "alarm")));
    let delivered = true;
    if (still.length) {
      const items = still.slice(0, 3).map((o) => String(o.speech || o.title || "").replace(/\.\s*$/, ""));
      const more = still.length > 3 ? ` And ${still.length - 3} more on the dashboard.` : "";
      const speech = `Good morning. Still active from overnight: ${items.join(". ")}.${more}`;
      try {
        const res = await env.NOTIFY.fetch(new Request("https://internal/notify", { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify({ key: `morning:${ukDate(new Date(now))}`, level: still.some((o) => o.level === "alarm") ? "alarm" : "soft", title: "Overnight round-up", speech }) }));
        const j = await res.json().catch(() => ({}));
        sent.push(`morning round-up (${still.length}): ${j.ok ? (j.skipped || j.via) : j.error}`);
        delivered = Boolean(j.ok);
      } catch (e) {
        delivered = false;
        errors.push(`notify: ${String(e.message || e).slice(0, 120)}`);
      }
    }
    if (delivered) { overnight = []; overnightChanged = true; }
  }
  for (const a of alerts) {
    if (mode === "off" || (mode === "alarms" && a.level !== "alarm")) continue;
    const prev = await env.DB.prepare("SELECT at FROM alerted WHERE key = ?").bind(a.key).first();
    if (prev && now - prev.at < a.windowMs) continue;
    try {
      const res = await env.NOTIFY.fetch(new Request("https://internal/notify", { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ key: a.key, level: a.level, title: a.title, speech: a.speech }) }));
      const j = await res.json().catch(() => ({}));
      sent.push(`${a.key}: ${j.ok ? (j.skipped || j.via) : j.error}`);
      if (j.ok && j.skipped === "quiet hours" && !overnight.some((o) => o.key === a.key)) {
        overnight.push({ key: a.key, level: a.level, title: a.title, speech: a.speech, at: now });
        overnight = overnight.slice(-20);
        overnightChanged = true;
      }
      if (j.ok) stmts.push(env.DB.prepare("INSERT INTO alerted (key, at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at").bind(a.key, now));
    } catch (e) {
      errors.push(`notify: ${String(e.message || e).slice(0, 120)}`);
    }
  }

  if (overnightChanged) stmts.push(kvPut(env, "overnight", overnight));
  const summary = { at: now, home, airRangeKm: Math.round(airKm * 10) / 10, active: active.length, byKind: active.reduce((m, a) => ((m[a.kind] = (m[a.kind] || 0) + 1), m), {}), alerts: sent, errors };
  stmts.push(kvPut(env, "lastRun", summary));
  await env.DB.batch(stmts);
  if (errors.length) console.warn(JSON.stringify({ hosac: "watch-partial", errors }));
  return summary;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(watch(env).catch((e) => console.error(JSON.stringify({ hosac: "watch-failed", error: String(e.message || e) }))));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": originOk(origin) ? origin : "", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Horizon-Key", Vary: "Origin" } });
    }
    if (url.pathname === "/health") {
      await ensureSchema(env);
      const last = await kvGet(env, "lastRun");
      return json({ ok: true, version: VERSION, lastRun: last ? { at: new Date(last.at).toISOString(), ageSec: Math.round((Date.now() - last.at) / 1000), active: last.active, airRangeKm: last.airRangeKm, byKind: last.byKind, alertsSent: (last.alerts || []).length, errors: last.errors } : null }, 200, null);
    }
    if (!originOk(origin)) return json({ ok: false, error: "Forbidden" }, 403, null);
    if (!env.HORIZON_KEY) return json({ ok: false, error: "no-passphrase-set", detail: "Add the HORIZON_KEY secret to hosac-watch" }, 401, origin);
    if (!keyOk(request, env)) return json({ ok: false, error: "passphrase", detail: "Wrong or missing Horizon passphrase (Settings)" }, 401, origin);
    await ensureSchema(env);

    // A screen's Alexa announcement or test, handed to hosac-notify (which has no public address).
    if ((url.pathname === "/notify" || url.pathname === "/test") && request.method === "POST") {
      const body = await request.text();
      const res = await env.NOTIFY.fetch(new Request(`https://internal${url.pathname}`, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" }, body: body.slice(0, 4000) }));
      return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": origin, Vary: "Origin" } });
    }
    // Gemini notes (hosac-ai, which has no public address).
    if (/^\/ai\/(explain|briefing|usage)$/.test(url.pathname) && env.AI) {
      const sub = url.pathname.slice(3);
      const init = request.method === "POST"
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: (await request.text()).slice(0, 12000) }
        : { method: "GET" };
      const res = await env.AI.fetch(new Request(`https://internal${sub}`, init));
      return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": origin, Vary: "Origin" } });
    }
    if (url.pathname === "/home" && request.method === "GET") {
      { const h = (await kvGet(env, "home")) || DEFAULT_HOME; const rg = await kvGet(env, "acRange"); return json({ ok: true, home: h, alexaMode: (await kvGet(env, "alexaMode")) || "all", aircraftRangeKm: Math.round(aircraftRangeKm(rg, h, Date.now()) * 10) / 10 }, 200, origin); }
    }

    if (url.pathname === "/activity" && request.method === "GET") {
      const since = Date.now() - 24 * 3600e3;
      const rows = (await env.DB.prepare("SELECT lid, kind, name, label, detail, start, last, ended, track FROM activity WHERE last >= ? ORDER BY start DESC LIMIT 100").bind(since).all()).results || [];
      const last = await kvGet(env, "lastRun");
      return json({ ok: true, lastRunAt: last ? last.at : null, lastRunErrors: last ? last.errors : [], activity: rows.map((r) => ({ ...r, ended: Boolean(r.ended), track: (() => { try { return JSON.parse(r.track || "[]"); } catch (_) { return []; } })() })) }, 200, origin);
    }
    if (url.pathname === "/home" && request.method === "POST") {
      const b = await request.json().catch(() => ({}));
      // Home only moves when asked outright (Settings → Set watch home), never because a screen
      // somewhere else (a phone away with work) opened Horizon.
      if (b.setHome === true) {
        const lat = Number(b.lat), lon = Number(b.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ ok: false, error: "bad lat/lon" }, 400, origin);
        await kvPut(env, "home", { lat: +lat.toFixed(4), lon: +lon.toFixed(4) }).run();
      }
      if (["all", "alarms", "off"].includes(b.alexaMode)) await kvPut(env, "alexaMode", b.alexaMode).run();
      if (b.acRange && typeof b.acRange === "object") {
        const n = (v, lo, hi, def) => { const x = Number(v); return Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : def; };
        const a = b.acRange;
        await kvPut(env, "acRange", { auto: a.auto !== false, weekdayMi: n(a.weekdayMi, 5, 370, 25), weekendMi: n(a.weekendMi, 5, 370, 50), nightMi: n(a.nightMi, 5, 370, 100), fixedKm: n(a.fixedKm, 10, 600, 96.6), sky: ["auto", "day", "night"].includes(a.sky) ? a.sky : "auto" }).run();
      }
      { const h = (await kvGet(env, "home")) || DEFAULT_HOME; const rg = await kvGet(env, "acRange"); return json({ ok: true, home: h, alexaMode: (await kvGet(env, "alexaMode")) || "all", aircraftRangeKm: Math.round(aircraftRangeKm(rg, h, Date.now()) * 10) / 10 }, 200, origin); }
    }
    if (url.pathname === "/clear" && request.method === "POST") {
      await env.DB.prepare("DELETE FROM activity WHERE ended = 1").run();
      return json({ ok: true }, 200, origin);
    }
    if (url.pathname === "/run" && request.method === "POST") {
      return json({ ok: true, summary: await watch(env) }, 200, origin);
    }
    return json({ ok: false, error: "not found" }, 404, origin);
  }
};
