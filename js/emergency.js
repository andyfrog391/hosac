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
      const moving = s.sog != null && s.sog >= 0.5;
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

  function publish() {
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
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap contributors" }).addTo(map);
      layer = L.layerGroup().addTo(map);
      L.circleMarker([h.lat, h.lon], { radius: 6, color: "#0f172a", weight: 2, fillColor: "#f97316", fillOpacity: 1 }).addTo(map).bindTooltip("You");
      setTimeout(() => map && map.invalidateSize(), 80);
    }
    fitted = false;
    paint();
    viewTimer = setInterval(paint, VIEW_REFRESH_MS);
    if (!roadsAt || Date.now() - roadsAt > ROADS_POLL_MS) pollRoads();
  }

  function stop() {
    clearInterval(viewTimer);
    viewTimer = null;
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
        section("🛟 On the water", sea, "No rescue or patrol vessels showing.", "Lifeboats moored at their station are listed but don't count as active.") +
        section("🚧 On the roads", road, roadsError ? "—" : `No unplanned incidents within ${ROADS_RADIUS_KM} km.`, roadsNote);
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
          .bindPopup(`<b>${esc(it.name)}</b><br>${esc(it.label)}<br><span style="color:#64748b">${esc(it.detail || "")}</span>${it.comment ? `<br>${esc(it.comment)}` : ""}${it.kind === "air" && it.hex ? `<br><a href="#" data-emg-ac="${esc(it.hex)}">Open aircraft card</a>` : ""}`);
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

  window.HOSACEmergency = { render, stop, alertEvents, activeCount, refreshRoads: pollRoads, roads: () => roads };
  window.addEventListener("hosac:ships", publish);
  window.addEventListener("hosac:refresh-all", () => pollRoads());
  window.addEventListener("hosac:location-updated", () => setTimeout(pollRoads, 4000));
  setInterval(publish, 15 * 1000); // aircraft change all the time
  setTimeout(pollRoads, 6000);
})();
