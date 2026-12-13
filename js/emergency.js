/* HOSAC emergency activity: one view of what the emergency services are doing near you.
   - In the air: air ambulances, police and search-and-rescue aircraft (callsign or UK squawk
     0020 / 0023 / 0032 / 0041-0061, from aircraft.js) and any aircraft squawking 7500/7600/7700.
   - On the water: rescue vessels, law enforcement and distress beacons (from ships.js).
   - On the roads: unplanned closures and incidents on England's motorways and major A-roads
     (National Highways, via the hosac-roads Worker).
   Drives the "Emergency" slot in the alerts strip, a Health card for roads and road alerts. */
(() => {
  "use strict";

  const ROADS_URL = "https://hosac-roads.andrew-froggatt01.workers.dev";
  const ROADS_RADIUS_KM = 60;
  const ROADS_POLL_MS = 2 * 60 * 1000;
  const ROAD_ALERT_KM = 25;      // full closures this close raise an alert
  const ACCIDENT_ALERT_KM = 12;  // any accident this close raises an alert
  const VIEW_REFRESH_MS = 10 * 1000;
  const ACTIVE_KN = 3;
  // Activity log: everything that counted as active, with tracks, kept for 24 hours.
  const LOG_KEY = "hosac_emergency_activity_v1";
  const LOG_KEEP_MS = 24 * 3600 * 1000;
  const LOG_END_AFTER_MS = 10 * 60 * 1000;   // not seen for 10 min = finished
  const LOG_POINT_MS = 20 * 1000;            // at most one track point every 20 s
  const LOG_MAX_POINTS = 360;
  const BRIDGE_PINS = { m48: [51.612, -2.645], m4: [51.575, -2.70] };
  // Round-the-clock watch (hosac-watch Worker): checks every 2 minutes on Cloudflare's schedule and
  // keeps the log even when this screen is off. Its log is shown when it's reachable; this screen's
  // own log is the fallback.
  const WATCH_URL = "https://hosac-watch.andrew-froggatt01.workers.dev";
  // The watch needs the Horizon passphrase (Settings → Round-the-clock watch), kept on this screen only.
  const HORIZON_KEY_STORE = "hosac_horizon_key_v1";
  function watchHeaders() {
    let k = "";
    try { k = localStorage.getItem(HORIZON_KEY_STORE) || ""; } catch (_) {}
    return { "Content-Type": "application/json", "X-Horizon-Key": k };
  }
  let watchAuthError = null; // "passphrase" / "no-passphrase-set" when the watch refused us
  let serverLog = null, serverLogAt = 0, watchLastRun = 0, watchError = null;

  let roads = [];
  let roadsAt = 0;
  let roadsError = null;
  let roadsTimer = null;
  let attribution = "Contains National Highways information licensed under the Open Government Licence v3.0";

  let root = null, map = null, layer = null, viewTimer = null, fitted = false;
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function home() {
    const l = window.currentLocation || {};
    const lat = Number(l.lat), lon = Number(l.lon);
    return Number.isFinite(lat) && Number.isFinite(lon) && l.lat != null ? { lat, lon } : { lat: 51.7344, lon: -2.5307 };
  }
  function kmBetween(a, b, c, d) {
    const R = 6371, r = Math.PI / 180;
    const x = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  const CARD16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  function dirTo(lat, lon) {
    const h = home(), r = Math.PI / 180;
    const y = Math.sin((lon - h.lon) * r) * Math.cos(lat * r);
    const x = Math.cos(h.lat * r) * Math.sin(lat * r) - Math.sin(h.lat * r) * Math.cos(lat * r) * Math.cos((lon - h.lon) * r);
    return CARD16[Math.round(((Math.atan2(y, x) / r + 360) % 360) / 22.5) % 16];
  }
  const kmText = (km) => `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;
  function ago(ms) {
    if (!ms) return "";
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    return s < 90 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
  }
  function fh(st, d) {
    try { if (window.HOSAC_V2 && window.HOSAC_V2.updateFeedHealth) window.HOSAC_V2.updateFeedHealth("roads", st, d); } catch (_) {}
  }

  // ---------- roads ----------
  async function pollRoads() {
    clearTimeout(roadsTimer);
    const h = home();
    try {
      const res = await fetch(`${ROADS_URL}/?lat=${h.lat.toFixed(3)}&lon=${h.lon.toFixed(3)}&r=${ROADS_RADIUS_KM}`, { cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j || !j.ok) throw new Error((j && (j.error === "no-key" ? "no-key" : j.detail || j.error)) || `HTTP ${res.status}`);
      roads = j.incidents || [];
      roadsAt = Date.now();
      roadsError = null;
      if (j.attribution) attribution = j.attribution;
      const closures = roads.filter((r) => r.fullClosure).length;
      fh(j.warning ? "cached" : "live", `${roads.length} unplanned incident${roads.length === 1 ? "" : "s"} within ${ROADS_RADIUS_KM} km${closures ? ` · ${closures} full closure${closures === 1 ? "" : "s"}` : ""} · ${j.nationalCount} in England`);
    } catch (err) {
      roadsError = String((err && err.message) || err);
      fh(roads.length ? "cached" : "offline", roadsError === "no-key" ? "National Highways key not set on hosac-roads" : `Worker: ${roadsError}`);
    }
    roadsTimer = setTimeout(pollRoads, ROADS_POLL_MS);
    publish();
  }

  // ---------- gather everything ----------
  function airItems() {
    const list = Array.isArray(window.latestAircraftData) ? window.latestAircraftData : [];
    const svcOf = typeof window.HOSAC_emergencyService === "function" ? window.HOSAC_emergencyService : () => "";
    const h = home();
    const out = [];
    for (const ac of list) {
      const lat = Number(ac.lat), lon = Number(ac.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const sq = String(ac.squawk ?? "").trim();
      const emg = sq === "7700" ? "General emergency (7700)" : sq === "7600" ? "Radio failure (7600)" : sq === "7500" ? "Unlawful interference (7500)" : "";
      const svc = svcOf(ac);
      if (!svc && !emg) continue;
      const label = emg || (svc === "AIR AMB" ? "Air ambulance" : svc === "POLICE" ? "Police air support" : svc === "SAR" ? "Search & rescue" : svc);
      const alt = Number(ac.alt_baro ?? ac.alt_geom ?? ac.alt);
      out.push({
        kind: "air", id: String(ac.hex || ac.flight || `${lat},${lon}`).trim(), name: String(ac.flight || ac.r || ac.hex || "Aircraft").trim(),
        label, emg: Boolean(emg), svc, lat, lon, km: kmBetween(h.lat, h.lon, lat, lon),
        detail: [ac.t || ac.desc, Number.isFinite(alt) ? `${Math.round(alt)} ft` : (ac.alt_baro === "ground" ? "on the ground" : ""), sq ? `squawk ${sq}` : ""].filter(Boolean).join(" · "),
        hex: ac.hex || null
      });
    }
    return out.sort((a, b) => b.emg - a.emg || a.km - b.km);
  }
  function seaItems() {
    if (!window.HOSACShips || typeof window.HOSACShips.ships !== "function") return [];
    const cls = window.HOSACShips.classify;
    const h = home();
    const out = [];
    for (const s of window.HOSACShips.ships()) {
      const c = cls ? cls(s) : null;
      if (!c || !(c.cat === "sar" || c.cat === "beacon" || c.cat === "law")) continue;
      // 3 kn, the same as the rescue-vessel alert: a moored boat's GPS can wander at half a knot.
      const moving = s.sog != null && s.sog >= ACTIVE_KN;
      out.push({
        kind: "sea", id: s.mmsi, name: s.name || c.beacon || `MMSI ${s.mmsi}`, label: c.beacon || c.label, beacon: Boolean(c.beacon), moving,
        lat: s.lat, lon: s.lon, km: kmBetween(h.lat, h.lon, s.lat, s.lon),
        detail: [moving ? `${s.sog.toFixed(0)} kn` : "stopped", s.dest ? `to ${s.dest}` : "", s.seen ? `heard ${ago(s.seen)}` : ""].filter(Boolean).join(" · ")
      });
    }
    // Moving rescue boats first (a moored lifeboat is just at its station).
    return out.sort((a, b) => b.beacon - a.beacon || b.moving - a.moving || a.km - b.km);
  }
  function roadItems() {
    return roads.filter((r) => !r.planned).map((r) => ({
      kind: "road", id: r.id, name: [r.road, r.direction].filter(Boolean).join(" ") || "Road incident",
      label: r.fullClosure ? `Closed${r.cause ? ` · ${r.cause}` : ""}` : (r.cause || r.kind || "Incident"),
      closed: r.fullClosure, lat: r.lat, lon: r.lon, line: r.line, km: Number(r.km) || kmBetween(home().lat, home().lon, r.lat, r.lon),
      detail: [r.lanes && r.lanes.length ? r.lanes.slice(0, 3).join(", ") : "", r.start ? `since ${new Date(r.start).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""].filter(Boolean).join(" · "),
      comment: [r.where, r.comment].filter(Boolean).join(" · ") || null
    })).sort((a, b) => b.closed - a.closed || a.km - b.km);
  }
  // What counts as "active" for the strip: emergency aircraft, rescue boats on the move or beacons,
  // road closures / accidents within 30 km.
  function activeCount() {
    const air = airItems().length;
    const sea = seaItems().filter((s) => s.beacon || s.moving).length;
    const road = roadItems().filter((r) => r.km <= 30 && (r.closed || /accident/i.test(r.label))).length;
    return { air, sea, road, total: air + sea + road };
  }

  // ---------- activity log ----------
  function loadLog() { try { const v = JSON.parse(localStorage.getItem(LOG_KEY)); return Array.isArray(v) ? v : []; } catch (_) { return []; } }
  let activity = loadLog();
  function saveLog() { try { localStorage.setItem(LOG_KEY, JSON.stringify(activity)); } catch (_) {} }
  function bridgeItems() {
    const b = window.HOSACTraffic && typeof window.HOSACTraffic.bridges === "function" ? window.HOSACTraffic.bridges() : null;
    if (!b) return [];
    return ["m48", "m4"].filter((k) => b[k] && b[k].status !== "open").map((k) => {
      const d = b[k].directions || {};
      const dirs = ["eastbound", "westbound"].filter((x) => d[x] === b[k].status);
      return { kind: "bridge", id: `${k}:${b[k].status}`, name: b[k].name, label: `${b[k].status === "closed" ? "Closed" : "Restricted"}${dirs.length === 1 ? ` ${dirs[0]}` : ""}`,
        lat: BRIDGE_PINS[k][0], lon: BRIDGE_PINS[k][1], detail: (b[k].now[0] && b[k].now[0].cause) || "" };
    });
  }
  function activeItems() {
    return [
      ...airItems(),
      ...seaItems().filter((s) => s.beacon || s.moving),
      ...roadItems().filter((r) => r.km <= 30 && (r.closed || /accident/i.test(r.label))),
      ...bridgeItems()
    ];
  }
  function recordActivity() {
    const now = Date.now();
    let changed = false;
    for (const it of activeItems()) {
      const lid = `${it.kind}:${it.id}`;
      let e = activity.find((x) => x.lid === lid && !x.ended);
      if (!e) {
        e = { lid, kind: it.kind, name: it.name, label: it.label, detail: it.detail || "", start: now, last: now, track: [] };
        activity.unshift(e);
      }
      e.last = now;
      e.name = it.name || e.name;
      e.label = it.label || e.label;
      if (it.detail) e.detail = it.detail;
      if (Number.isFinite(it.lat) && Number.isFinite(it.lon)) {
        const p = e.track[e.track.length - 1];
        const moved = !p || kmBetween(p[0], p[1], it.lat, it.lon) > 0.05;
        if (!p || (now - p[2] >= LOG_POINT_MS && moved)) {
          e.track.push([+it.lat.toFixed(5), +it.lon.toFixed(5), now]);
          if (e.track.length > LOG_MAX_POINTS) e.track = e.track.filter((_, i) => i % 2 === 0 || i === e.track.length - 1);
        }
      }
      changed = true;
    }
    for (const e of activity) if (!e.ended && now - e.last > LOG_END_AFTER_MS) { e.ended = true; changed = true; }
    const before = activity.length;
    activity = activity.filter((e) => now - e.last < LOG_KEEP_MS).slice(0, 80);
    if (changed || activity.length !== before) saveLog();
  }

  function publish() {
    try { recordActivity(); } catch (_) {}
    const c = activeCount();
    const val = document.getElementById("alert-summary-local");
    if (val) val.textContent = c.total ? `${c.total} Active` : "Quiet";
    const btn = document.querySelector('[data-alert-cat="emergency"]');
    if (btn) {
      btn.title = `In the air ${c.air} · On the water ${c.sea} · On the roads ${c.road}`;
      btn.style.background = c.total ? "#7c2d12" : "";
      btn.style.borderColor = c.total ? "#f97316" : "";
    }
    try { window.dispatchEvent(new CustomEvent("hosac:emergency")); } catch (_) {}
    if (root) paint();
  }

  // ---------- alerts (read by alerts.js) ----------
  function alertEvents() {
    const day = new Date().toISOString().slice(0, 10);
    const out = [];
    for (const r of roadItems()) {
      const accident = /accident/i.test(r.label);
      if (!((r.closed && r.km <= ROAD_ALERT_KM) || (accident && r.km <= ACCIDENT_ALERT_KM))) continue;
      // The Severn crossings have their own bridge alert (traffic.js), so don't announce them twice.
      if (r.lat >= 51.555 && r.lat <= 51.63 && r.lon >= -2.735 && r.lon <= -2.62 && /^M48?\b|^M4\b/.test(r.name)) continue;
      out.push({
        key: `road:${r.id}:${day}`, kind: "road", category: "emergency", urgent: false, alarm: false,
        title: `🚧 ${r.name} — ${r.label}`,
        body: [`${kmText(r.km)} ${dirTo(r.lat, r.lon)}`, r.comment ? r.comment.slice(0, 140) : r.detail].filter(Boolean).join(" · ")
      });
    }
    return out;
  }

  // ---------- view ----------
  const BTN = "background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;";
  const COLOURS = { "AIR AMB": "#22c55e", POLICE: "#3b82f6", SAR: "#f59e0b", emg: "#ef4444", sar: "#facc15", beacon: "#ef4444", law: "#93c5fd", closed: "#ef4444", road: "#f97316" };

  function render(container) {
    if (root === container && map) { paint(); return; }
    stop();
    root = container;
    container.innerHTML = `
      <div class="hosac-emg" style="display:flex;gap:12px;height:100%;min-height:480px;">
        <div style="position:relative;flex:1 1 60%;min-width:0;min-height:360px;border-radius:8px;overflow:hidden;border:1px solid #334155;background:#020617;">
          <div id="emg-map" style="position:absolute;inset:0;"></div>
        </div>
        <div id="emg-list" style="flex:1 1 40%;min-width:260px;overflow-y:auto;font-size:13px;color:#e2e8f0;"></div>
      </div>`;
    container.addEventListener("click", onClick);
    const h = home();
    if (typeof L !== "undefined") {
      map = L.map(container.querySelector("#emg-map"), { zoomControl: true }).setView([h.lat, h.lon], 9);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap contributors" }).addTo(map);
      layer = L.layerGroup().addTo(map);
      L.circleMarker([h.lat, h.lon], { radius: 6, color: "#0f172a", weight: 2, fillColor: "#f97316", fillOpacity: 1 }).addTo(map).bindTooltip("You");
      setTimeout(() => map && map.invalidateSize(), 80);
    }
    fitted = false;
    paint();
    viewTimer = setInterval(paint, VIEW_REFRESH_MS);
    pollWatch();
    if (!roadsAt || Date.now() - roadsAt > ROADS_POLL_MS) pollRoads();
  }

  // ---------- 24-hour log in the view, with replay ----------
  const KIND_ICON = { air: "🚁", sea: "🛟", road: "🚧", bridge: "🌉", weather: "⚠️" };
  let shownLog = null, replayLayer = null, replayTimer = null;
  const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  function dur(ms) { const m = Math.round(ms / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; }
  function shownActivity() {
    return serverLog && Date.now() - serverLogAt < 10 * 60e3 ? serverLog : activity;
  }
  function watchHealthy() { return Boolean(watchLastRun && Date.now() - watchLastRun < 8 * 60e3); }
  async function pollWatch() {
    try {
      const res = await fetch(`${WATCH_URL}/activity`, { cache: "no-store", headers: watchHeaders() });
      const j = await res.json();
      watchAuthError = (j.error === "passphrase" || j.error === "no-passphrase-set") ? j.error : null;
      if (watchAuthError) {
        // The watch still runs and announces; this screen just can't see its log or settings.
        try { window.HOSAC_V2 && window.HOSAC_V2.updateFeedHealth && window.HOSAC_V2.updateFeedHealth("watch", "offline", watchAuthError === "passphrase" ? "Enter the Horizon passphrase in Settings to see the watch" : "Passphrase not set on hosac-watch yet (Cloudflare secret HORIZON_KEY)"); } catch (_) {}
        if (root) paint();
        return;
      }
      if (!j.ok) throw new Error(j.error || `HTTP ${res.status}`);
      serverLog = (j.activity || []).map((e) => ({ ...e, track: e.track || [] }));
      serverLogAt = Date.now();
      watchLastRun = j.lastRunAt || 0;
      watchError = null;
      const age = watchLastRun ? Math.round((Date.now() - watchLastRun) / 60000) : null;
      const errs = (j.lastRunErrors || []).length;
      const st = watchHealthy() ? (errs ? "cached" : "live") : "offline";
      try { window.HOSAC_V2 && window.HOSAC_V2.updateFeedHealth && window.HOSAC_V2.updateFeedHealth("watch", st, `${age == null ? "No run yet" : `Last check ${age} min ago`} · ${serverLog.length} logged in 24 h${errs ? ` · ${errs} feed problem${errs === 1 ? "" : "s"}: ${(j.lastRunErrors || []).join("; ").slice(0, 120)}` : ""}`); } catch (_) {}
    } catch (err) {
      watchError = String((err && err.message) || err);
      try { window.HOSAC_V2 && window.HOSAC_V2.updateFeedHealth && window.HOSAC_V2.updateFeedHealth("watch", "offline", `hosac-watch unreachable (${watchError})`); } catch (_) {}
    }
    if (root) paint();
  }
  // Tell the watch how Alexa should announce (Settings → Announce on Alexa) and the screen's
  // aircraft range (so Alexa only announces aircraft you can then see on the map). Where home is
  // only changes with the "Set watch home" button, so a phone opened elsewhere can't move it.
  let modeSent = null;
  function syncPrefs(force) {
    let body = { alexaMode: "all" };
    try {
      const p = window.HOSAC_V2 && window.HOSAC_V2.getAlertPrefs();
      if (p) body = { alexaMode: p.alexaMode || "all", acRange: p.acRange };
    } catch (_) {}
    const sig = JSON.stringify(body);
    if (!force && modeSent === sig) return;
    modeSent = sig;
    fetch(`${WATCH_URL}/home`, { method: "POST", headers: watchHeaders(), body: sig })
      .then((r) => r.json()).then((j) => { if (!j.ok) modeSent = null; }).catch(() => { modeSent = null; });
  }
  async function watchCall(method, body) {
    try {
      const res = await fetch(`${WATCH_URL}/home`, { method, headers: watchHeaders(), cache: "no-store", body: body ? JSON.stringify(body) : undefined });
      return await res.json();
    } catch (err) { return { ok: false, error: "unreachable", detail: String((err && err.message) || err) }; }
  }
  const getWatchHome = () => watchCall("GET");
  const setWatchHome = () => { const h = home(); return watchCall("POST", { setHome: true, lat: h.lat, lon: h.lon }); };
  function setPassphrase(k) {
    try { if (k) localStorage.setItem(HORIZON_KEY_STORE, String(k)); else localStorage.removeItem(HORIZON_KEY_STORE); } catch (_) {}
    modeSent = null;
    syncPrefs(true);
    pollWatch();
  }
  const hasPassphrase = () => { try { return Boolean(localStorage.getItem(HORIZON_KEY_STORE)); } catch (_) { return false; } };

  // "Anything reported since?": news published after this entry started (Gemini, via the watch).
  const AFTER_KIND = { air: "aircraft", sea: "ship", road: "road", bridge: "bridge", weather: "weather" };
  function afterButton(e) {
    if (!window.HorizonAI || !window.HorizonAI.afterSpec || !AFTER_KIND[e.kind]) return "";
    const spec = window.HorizonAI.afterSpec({
      kind: AFTER_KIND[e.kind], id: e.lid, start: e.start, end: e.last, title: `${e.name} · ${e.label}`,
      facts: { name: e.name, what: e.label, detail: e.detail, ...(e.kind === "road" ? { road: e.name } : {}), ended: e.ended ? "yes" : "still going" }
    });
    return spec ? window.HorizonAI.buttonHtml(spec, `${BTN}padding:4px 9px;`).replace("🔎 Anything reported since?", "🔎 Reported?") : "";
  }

  function logSectionHtml() {
    const list = shownActivity();
    const fromServer = list === serverLog;
    const rows = list.map((e, i) => {
      const live = !e.ended;
      return `<div style="display:flex;gap:8px;align-items:center;border-bottom:1px solid #1e293b;padding:7px 4px;${shownLog === e.lid ? "background:#1e293b;" : ""}">
        <span style="font-size:14px;">${KIND_ICON[e.kind] || "•"}</span>
        <button type="button" data-emg-log="${i}" style="flex:1 1 auto;min-width:0;text-align:left;background:none;border:0;color:inherit;font:inherit;cursor:pointer;padding:0;">
          <span style="display:block;font-weight:700;">${esc(e.name)} <span style="font-weight:600;color:#94a3b8;">· ${esc(e.label)}</span></span>
          <span style="display:block;color:#94a3b8;font-size:12px;">${hhmm(e.start)}–${live ? "now" : hhmm(e.last)} (${dur(e.last - e.start)})${live ? ` · <span style="color:#fb923c;">ongoing</span>` : ""}${e.track.length > 1 ? ` · ${e.track.length} track points` : ""}</span>
        </button>
        ${e.track.length > 1 ? `<button type="button" data-emg-replay="${i}" style="${BTN}padding:4px 9px;">▶ Replay</button>` : ""}
        ${afterButton(e)}
      </div>`;
    }).join("");
    return `<h3 style="margin:14px 0 4px;font-size:13px;letter-spacing:0.04em;color:#f8fafc;">📼 Last 24 hours <span style="color:#94a3b8;font-weight:600;">(${list.length})</span>
        ${list.length ? `<button type="button" data-emg-clearlog="1" style="${BTN}padding:2px 8px;font-size:11px;float:right;">Clear</button>` : ""}</h3>
      ${rows || `<p style="margin:2px 0 8px;color:#64748b;font-size:12px;">Nothing recorded yet. Everything that counts as active (emergency aircraft, rescue boats on the move, distress beacons, nearby closures and accidents, Severn bridge closures) is logged here with its track.</p>`}
      <p style="margin:2px 0 8px;color:#64748b;font-size:11px;">${fromServer ? `Recorded round the clock by the Horizon watch (checks every 2 minutes, even when this screen is off)${watchLastRun ? `, last check ${new Date(watchLastRun).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}.` : `Recorded by this screen only (the round-the-clock watch ${watchError ? "isn't reachable" : "hasn't answered yet"}).`} Tap an entry to show its track on the map.</p>`;
  }
  function showLog(i, replay) {
    const e = shownActivity()[i];
    if (!e || !map) return;
    clearInterval(replayTimer);
    replayTimer = null;
    shownLog = e.lid;
    if (!replayLayer) replayLayer = L.layerGroup().addTo(map);
    replayLayer.clearLayers();
    const pts = e.track.map((p) => [p[0], p[1]]);
    if (pts.length > 1) {
      L.polyline(pts, { color: "#fde68a", weight: 4, opacity: 0.9 }).addTo(replayLayer);
      L.circleMarker(pts[0], { radius: 6, color: "#0f172a", weight: 2, fillColor: "#22c55e", fillOpacity: 1 }).bindTooltip(`Start ${hhmm(e.track[0][2])}`).addTo(replayLayer);
      L.circleMarker(pts[pts.length - 1], { radius: 6, color: "#0f172a", weight: 2, fillColor: "#ef4444", fillOpacity: 1 }).bindTooltip(`${e.ended ? "End" : "Latest"} ${hhmm(e.track[e.track.length - 1][2])}`).addTo(replayLayer);
      map.fitBounds(pts, { padding: [40, 40], maxZoom: 13 });
    } else if (pts.length === 1) {
      L.circleMarker(pts[0], { radius: 8, color: "#0f172a", weight: 2, fillColor: "#fde68a", fillOpacity: 1 }).addTo(replayLayer);
      map.setView(pts[0], 12);
    }
    if (replay && pts.length > 1) {
      // Play the whole trip in about 20 seconds, with the clock time shown on the marker.
      const t0 = e.track[0][2], t1 = e.track[e.track.length - 1][2];
      const m = L.marker(pts[0], { icon: L.divIcon({ className: "hosac-emg-icon", html: `<div style="width:26px;height:26px;border-radius:50%;background:#fde68a;border:2px solid #0f172a;display:flex;align-items:center;justify-content:center;font-size:14px;">${KIND_ICON[e.kind] || "•"}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] }) })
        .bindTooltip("", { permanent: true, direction: "top", offset: [0, -14] }).addTo(replayLayer);
      const started = Date.now(), PLAY_MS = 20000;
      replayTimer = setInterval(() => {
        const f = Math.min(1, (Date.now() - started) / PLAY_MS);
        const t = t0 + f * (t1 - t0);
        let k = 0;
        while (k < e.track.length - 2 && e.track[k + 1][2] < t) k++;
        const a = e.track[k], b = e.track[k + 1];
        const g = b[2] > a[2] ? Math.min(1, Math.max(0, (t - a[2]) / (b[2] - a[2]))) : 1;
        m.setLatLng([a[0] + (b[0] - a[0]) * g, a[1] + (b[1] - a[1]) * g]);
        m.setTooltipContent(hhmm(t));
        if (f >= 1) { clearInterval(replayTimer); replayTimer = null; }
      }, 100);
    }
    paint();
  }

  function stop() {
    clearInterval(viewTimer);
    viewTimer = null;
    clearInterval(replayTimer);
    replayTimer = null;
    replayLayer = null;
    shownLog = null;
    if (root) root.removeEventListener("click", onClick);
    if (map) { try { map.remove(); } catch (_) {} }
    map = layer = null;
    root = null;
  }

  function dot(color, shape) {
    const r = shape === "sq" ? "2px" : "50%";
    return `<span style="display:inline-block;width:10px;height:10px;border-radius:${r};background:${color};flex:0 0 auto;margin-top:4px;"></span>`;
  }
  function colourOf(it) {
    if (it.kind === "air") return it.emg ? COLOURS.emg : COLOURS[it.svc] || COLOURS.emg;
    if (it.kind === "sea") return it.beacon ? COLOURS.beacon : /law/i.test(it.label) ? COLOURS.law : COLOURS.sar;
    return it.closed ? COLOURS.closed : COLOURS.road;
  }
  function rowHtml(it) {
    return `<button type="button" data-emg-go="${esc(it.kind)}:${esc(it.id)}" style="display:flex;gap:8px;width:100%;text-align:left;background:none;border:0;border-bottom:1px solid #1e293b;color:inherit;padding:8px 4px;cursor:pointer;font:inherit;">
        ${dot(colourOf(it), it.kind === "road" ? "sq" : "")}
        <span style="flex:1 1 auto;min-width:0;">
          <span style="display:block;font-weight:700;">${esc(it.name)} <span style="font-weight:600;color:${colourOf(it)};">· ${esc(it.label)}</span></span>
          <span style="display:block;color:#94a3b8;font-size:12px;">${esc(it.detail || "")}</span>
          ${it.comment ? `<span style="display:block;color:#cbd5e1;font-size:12px;margin-top:2px;">${esc(it.comment)}</span>` : ""}
        </span>
        <span style="white-space:nowrap;color:#cbd5e1;font-size:12px;">${kmText(it.km)} ${dirTo(it.lat, it.lon)}</span>
      </button>`;
  }
  function section(title, items, empty, note) {
    return `<h3 style="margin:10px 0 4px;font-size:13px;letter-spacing:0.04em;color:#f8fafc;">${title} <span style="color:#94a3b8;font-weight:600;">(${items.length})</span></h3>
      ${items.length ? items.map(rowHtml).join("") : `<p style="margin:2px 0 8px;color:#64748b;font-size:12px;">${empty}</p>`}
      ${note ? `<p style="margin:2px 0 8px;color:#64748b;font-size:11px;">${note}</p>` : ""}`;
  }

  let lastItems = [];
  function paint() {
    if (!root) return;
    const air = airItems(), sea = seaItems(), road = roadItems();
    lastItems = [...air, ...sea, ...road];
    const list = root.querySelector("#emg-list");
    if (list) {
      const roadsNote = roadsError === "no-key" ? "Road incidents aren't set up yet (National Highways key missing on the hosac-roads Worker)."
        : roadsError ? `Road data unavailable (${esc(roadsError)}).`
        : `England's motorways and major A-roads only (not Welsh or local roads). ${roadsAt ? `Updated ${ago(roadsAt)}.` : ""} ${esc(attribution)}.`;
      list.innerHTML =
        section("🚁 In the air", air, "No air ambulance, police or rescue aircraft in range.", "Air ambulance, police and search-and-rescue aircraft by callsign or UK squawk code, plus any aircraft emergency squawk.") +
        section("🛟 On the water", sea, "No rescue or patrol vessels showing.", `Rescue boats count as active when moving at ${ACTIVE_KN} knots or more; boats on their moorings are listed but don't count.`) +
        section("🚧 On the roads", road, roadsError ? "—" : `No unplanned incidents within ${ROADS_RADIUS_KM} km.`, roadsNote) +
        logSectionHtml();
    }
    if (map && layer) {
      layer.clearLayers();
      for (const it of lastItems) {
        const c = colourOf(it);
        if (it.kind === "road" && it.line && it.line.length > 1) L.polyline(it.line, { color: c, weight: 5, opacity: 0.85 }).addTo(layer);
        const icon = L.divIcon({
          className: "hosac-emg-icon",
          html: `<div style="width:26px;height:26px;border-radius:${it.kind === "road" ? "6px" : "50%"};background:${c};border:2px solid #0f172a;display:flex;align-items:center;justify-content:center;font-size:14px;box-shadow:0 0 6px rgba(0,0,0,0.6);">${it.kind === "air" ? (it.emg ? "✈" : "🚁") : it.kind === "sea" ? (it.beacon ? "🆘" : "🛟") : "🚧"}</div>`,
          iconSize: [26, 26], iconAnchor: [13, 13]
        });
        const m = L.marker([it.lat, it.lon], { icon, zIndexOffset: it.emg || it.beacon ? 1000 : 0 })
          .bindPopup(`<b>${esc(it.name)}</b><br>${esc(it.label)}<br><span style="color:#64748b">${esc(it.detail || "")}</span>${it.comment ? `<br>${esc(it.comment)}` : ""}${it.kind === "air" && it.hex ? `<br><a href="#" data-emg-ac="${esc(it.hex)}">Open aircraft card</a>` : ""}${window.HorizonAI ? `<br>${window.HorizonAI.linkHtml({ mode: "event", kind: it.kind === "air" ? "aircraft" : it.kind === "sea" ? "ship" : "road", id: String(it.id), title: it.name, facts: { name: it.name, what: it.label, detail: it.detail, comment: it.comment, distanceKm: it.km != null ? Number(it.km).toFixed(1) : "", position: `${Number(it.lat).toFixed(3)}, ${Number(it.lon).toFixed(3)}` } })}` : ""}`);
        m._emgKey = `${it.kind}:${it.id}`;
        m.addTo(layer);
      }
      if (!fitted && lastItems.length) {
        const h = home();
        const pts = [[h.lat, h.lon], ...lastItems.filter((i) => i.km <= 80).map((i) => [i.lat, i.lon])];
        if (pts.length > 1) { map.fitBounds(pts, { padding: [30, 30], maxZoom: 11 }); fitted = true; }
      }
    }
  }

  function onClick(e) {
    const lg = e.target.closest("[data-emg-log],[data-emg-replay],[data-emg-clearlog]");
    if (lg) {
      if (lg.hasAttribute("data-emg-clearlog")) {
        activity = activity.filter((x) => !x.ended);
        saveLog();
        if (serverLog) { serverLog = serverLog.filter((x) => !x.ended); fetch(`${WATCH_URL}/clear`, { method: "POST", headers: watchHeaders() }).catch(() => {}); }
        if (replayLayer) replayLayer.clearLayers();
        shownLog = null;
        paint();
        return;
      }
      showLog(Number(lg.getAttribute("data-emg-log") ?? lg.getAttribute("data-emg-replay")), lg.hasAttribute("data-emg-replay"));
      return;
    }
    const ac = e.target.closest("[data-emg-ac]");
    if (ac) {
      e.preventDefault();
      const hex = ac.getAttribute("data-emg-ac");
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.closeOverlay === "function") window.HOSAC_V2.closeOverlay();
      else document.getElementById("btn-close-overlay")?.click();
      setTimeout(() => { try { window.focusAircraftOnMap && window.focusAircraftOnMap(hex); window.openAvioframeForAircraft && window.openAvioframeForAircraft(String(hex).toUpperCase()); } catch (_) {} }, 150);
      return;
    }
    const go = e.target.closest("[data-emg-go]");
    if (!go || !map) return;
    const key = go.getAttribute("data-emg-go");
    const it = lastItems.find((x) => `${x.kind}:${x.id}` === key);
    if (!it) return;
    map.setView([it.lat, it.lon], Math.max(map.getZoom(), 11));
    layer.eachLayer((m) => { if (m._emgKey === key && m.openPopup) m.openPopup(); });
  }

  window.HOSACEmergency = { render, stop, alertEvents, activeCount, refreshRoads: pollRoads, roads: () => roads, activity: () => activity, watchHealthy, log: () => shownActivity(), syncPrefs: () => syncPrefs(true), getWatchHome, setWatchHome, setPassphrase, hasPassphrase, kmFromHere: (lat, lon) => { const h = home(); return kmBetween(h.lat, h.lon, lat, lon); } };
  setTimeout(() => { syncPrefs(); pollWatch(); }, 8000);
  // Range settings and Day / Night mode can change at any time; only sends when something changed.
  setInterval(() => syncPrefs(), 60 * 1000);
  window.addEventListener("hosac:sky-mode-changed", () => setTimeout(() => syncPrefs(), 2000));
  setInterval(pollWatch, 2 * 60 * 1000);
  window.addEventListener("hosac:ships", publish);
  window.addEventListener("hosac:traffic", publish);
  window.addEventListener("hosac:refresh-all", () => pollRoads());
  window.addEventListener("hosac:location-updated", () => setTimeout(pollRoads, 4000));
  setInterval(publish, 15 * 1000); // aircraft change all the time
  setTimeout(pollRoads, 6000);
})();
