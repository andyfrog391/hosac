/* HOSAC ships: live AIS ship positions from the hosac-ships Worker (Open Waters AIS).
   - Ship map with icons by type, pointing the way each ship is heading; names when zoomed in.
   - Tap a ship: card with destination, ETA, speed, size, flag; track it (map follows, trail drawn).
   - List of ships by distance, filters, radius.
   - Alerts: AIS distress beacons (AIS-SART / MOB / EPIRB) and rescue vessels underway nearby,
     and a tracked ship coming close. Health card "Ships (AIS)".
   - VesselFinder's world map stays available for ships far away.
   - "🧭 Bridge view": the 3D view from the ship's bridge (aircraft-view.js in ship mode). */
(() => {
  "use strict";

  const WORKER_URL = "https://hosac-ships.andrew-froggatt01.workers.dev";
  const PREFS_KEY = "hosac_ships_prefs_v1";
  const OPEN_POLL_MS = 20 * 1000;     // while the ship map is open
  const BACKGROUND_POLL_MS = 90 * 1000; // otherwise, just for alerts and Health
  const TRAIL_MAX_MS = 2 * 3600 * 1000;
  const RADII = [25, 60, 120];
  const SAR_ALERT_KM = 30;
  const TRACK_NEAR_KM = 10;

  const prefs = Object.assign({ r: 60, filter: "all", moving: false, tracked: null, saved: [], world: false },
    (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch (_) { return {}; } })());
  // Old VesselFinder saved/tracked ships (MMSI only) carry over.
  try {
    if (!prefs.saved.length) {
      const old = JSON.parse(localStorage.getItem("hosac_maritime_saved_v1") || "[]");
      prefs.saved = (Array.isArray(old) ? old : []).filter((s) => s && s.kind === "mmsi" && /^\d{9}$/.test(s.id)).map((s) => ({ mmsi: s.id, name: s.name || null }));
    }
  } catch (_) {}
  const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (_) {} };

  let ships = [];          // latest list
  let byMmsi = new Map();
  let fetchedAt = 0;
  let lastError = null;
  let attribution = "Open Waters AIS";
  const trails = new Map(); // mmsi -> [[lat, lon, t]]
  const details = new Map(); // mmsi -> { at, data }
  let trackedFar = null;   // tracked ship outside the area: { ship, at }
  let pollTimer = null;
  let loading = false;

  // UI state (only while the panel is open)
  let root = null, map = null, layer = null, trailLayer = null, homeMarker = null, radiusRect = null;
  let markers = new Map();
  let selected = null;     // mmsi
  let listOpen = false;
  let onWorld = null;
  let fitted = false;
  let bridge = null;       // the "Bridge view" overlay: { mmsi, el }

  // ---------- helpers ----------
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
  function bearing(a, b, c, d) {
    const r = Math.PI / 180;
    const y = Math.sin((d - b) * r) * Math.cos(c * r);
    const x = Math.cos(a * r) * Math.sin(c * r) - Math.sin(a * r) * Math.cos(c * r) * Math.cos((d - b) * r);
    return (Math.atan2(y, x) / r + 360) % 360;
  }
  const CARD16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  const card16 = (deg) => CARD16[Math.round(deg / 22.5) % 16];
  const kmMi = (km) => `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;
  function ago(ms) {
    if (!ms) return "—";
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
  }

  // AIS ship type code -> category
  const CATS = {
    cargo:     { label: "Cargo", color: "#4ade80", group: "commercial" },
    tanker:    { label: "Tanker", color: "#f87171", group: "commercial" },
    passenger: { label: "Passenger", color: "#60a5fa", group: "commercial" },
    hsc:       { label: "High-speed craft", color: "#fde047", group: "commercial" },
    fishing:   { label: "Fishing", color: "#fb923c", group: "work" },
    tug:       { label: "Tug / towing", color: "#22d3ee", group: "work" },
    pilot:     { label: "Pilot", color: "#67e8f9", group: "work" },
    work:      { label: "Work vessel", color: "#2dd4bf", group: "work" },
    service:   { label: "Port / service", color: "#5eead4", group: "work" },
    sar:       { label: "Search & rescue", color: "#facc15", group: "rescue" },
    law:       { label: "Law enforcement", color: "#93c5fd", group: "rescue" },
    military:  { label: "Military", color: "#a8a29e", group: "rescue" },
    leisure:   { label: "Sailing / pleasure", color: "#c084fc", group: "leisure" },
    beacon:    { label: "Distress beacon", color: "#ef4444", group: "rescue" },
    other:     { label: "Other", color: "#94a3b8", group: "work" },
    unknown:   { label: "Unknown type", color: "#94a3b8", group: "work" }
  };
  // AIS-SART (970), man overboard (972) and EPIRB-AIS (974) beacons have their own MMSI ranges.
  function beaconKind(s) {
    const p = String(s.mmsi).slice(0, 3);
    if (p === "970") return "AIS-SART distress beacon";
    if (p === "972") return "Man-overboard beacon";
    if (p === "974") return "EPIRB distress beacon";
    if (s.nav === 14 || String(s.nav).toLowerCase().includes("sart")) return "AIS-SART active";
    return null;
  }
  function catOf(s) {
    if (beaconKind(s)) return "beacon";
    const t = Number(s.type);
    if (!Number.isFinite(t) || t <= 0) return "unknown";
    if (t === 30) return "fishing";
    if (t === 31 || t === 32 || t === 52) return "tug";
    if (t === 33 || t === 34) return "work";
    if (t === 35) return "military";
    if (t === 36 || t === 37) return "leisure";
    if (t >= 40 && t <= 49) return "hsc";
    if (t === 50) return "pilot";
    if (t === 51) return "sar";
    if (t === 55) return "law";
    if (t >= 53 && t <= 59) return "service";
    if (t >= 60 && t <= 69) return "passenger";
    if (t >= 70 && t <= 79) return "cargo";
    if (t >= 80 && t <= 89) return "tanker";
    return "other";
  }
  const NAV = ["Under way (engine)", "At anchor", "Not under command", "Restricted manoeuvrability", "Constrained by draught",
    "Moored", "Aground", "Fishing", "Under way (sailing)", "", "", "Towing astern", "Pushing / towing alongside", "", "AIS-SART active", ""];
  function navText(s) {
    if (s.nav == null) return null;
    const n = Number(s.nav);
    if (Number.isFinite(n)) return NAV[n] || null;
    return String(s.nav).replace(/_/g, " ");
  }
  const moving = (s) => s.sog != null && s.sog >= 0.5;
  function course(s) {
    const h = s.hdg != null && s.hdg >= 0 && s.hdg < 360 ? s.hdg : null;
    const c = s.cog != null && s.cog >= 0 && s.cog < 360 ? s.cog : null;
    return moving(s) ? (c != null ? c : h) : (h != null ? h : c);
  }
  function title(s) {
    return s.name || (beaconKind(s) ? beaconKind(s) : `MMSI ${s.mmsi}`);
  }
  function flagEmoji(code) {
    const c = String(code || "").toUpperCase();
    if (!/^[A-Z]{2}$/.test(c)) return "";
    return String.fromCodePoint(...[...c].map((x) => 0x1f1e6 + x.charCodeAt(0) - 65));
  }
  function fmtEta(eta) {
    if (eta == null) return null;
    if (typeof eta === "object") {
      const { month, day, hour, minute } = eta;
      if (!month || !day) return null;
      return `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")} ${String(hour ?? 0).padStart(2, "0")}:${String(minute ?? 0).padStart(2, "0")}`;
    }
    const d = Date.parse(eta);
    if (Number.isFinite(d)) {
      const dt = new Date(d);
      return dt.toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    }
    return String(eta);
  }
  function filterOk(s) {
    if (prefs.moving && !moving(s) && catOf(s) !== "beacon") return false;
    if (prefs.filter === "all") return true;
    return CATS[catOf(s)].group === prefs.filter || catOf(s) === "beacon";
  }

  // ---------- data ----------
  function fh(st, d) {
    try { if (window.HOSAC_V2 && window.HOSAC_V2.updateFeedHealth) window.HOSAC_V2.updateFeedHealth("ships", st, d); } catch (_) {}
  }

  async function poll() {
    clearTimeout(pollTimer);
    if (loading) return schedule();
    loading = true;
    const h = home();
    try {
      const res = await fetch(`${WORKER_URL}/?lat=${h.lat.toFixed(3)}&lon=${h.lon.toFixed(3)}&r=${prefs.r}`, { cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j || !j.ok) throw new Error((j && (j.detail || j.error)) || `HTTP ${res.status}`);
      ships = j.ships || [];
      byMmsi = new Map(ships.map((s) => [s.mmsi, s]));
      attribution = (j.attribution && (j.attribution.text || j.attribution.name)) || (typeof j.attribution === "string" ? j.attribution : "Open Waters AIS");
      fetchedAt = Date.now();
      lastError = null;
      const now = Date.now();
      for (const s of ships) {
        let t = trails.get(s.mmsi);
        if (!t) trails.set(s.mmsi, (t = []));
        const last = t[t.length - 1];
        if (!last || last[0] !== s.lat || last[1] !== s.lon) t.push([s.lat, s.lon, s.seen || now]);
        while (t.length && now - t[0][2] > TRAIL_MAX_MS) t.shift();
      }
      for (const [k, t] of trails) if (!byMmsi.has(k) && (!t.length || now - t[t.length - 1][2] > TRAIL_MAX_MS)) trails.delete(k);
      const mv = ships.filter(moving).length;
      fh(j.warning ? "cached" : "live", `${ships.length} ships within ${prefs.r} km · ${mv} moving${j.warning ? " · Open Waters slow, showing last good list" : ""}`);
      if (prefs.tracked && !byMmsi.has(prefs.tracked.mmsi)) await lookupTrackedFar();
      else trackedFar = null;
      if (bridge && window.HOSAC_AircraftView) {
        const v = shipForView(bridge.mmsi);
        if (v) window.HOSAC_AircraftView.update(v, !byMmsi.has(bridge.mmsi));
      }
    } catch (err) {
      lastError = String((err && err.message) || err);
      fh(ships.length ? "cached" : "offline", `Worker: ${lastError === "no-token" ? "Open Waters token not set" : lastError}`);
    } finally {
      loading = false;
    }
    try { window.dispatchEvent(new CustomEvent("hosac:ships")); } catch (_) {}
    if (root) paint();
    schedule();
  }
  function schedule() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, root ? OPEN_POLL_MS : BACKGROUND_POLL_MS);
  }

  async function getDetails(mmsi) {
    const d = details.get(mmsi);
    if (d && Date.now() - d.at < 10 * 60e3) return d.data;
    try {
      const res = await fetch(`${WORKER_URL}/vessel?mmsi=${mmsi}`, { cache: "no-store" });
      const j = await res.json();
      if (!j.ok) throw new Error(j.error);
      details.set(mmsi, { at: Date.now(), data: j.data });
      return j.data;
    } catch (_) {
      details.set(mmsi, { at: Date.now() - 8 * 60e3, data: null }); // retry in 2 min
      return null;
    }
  }
  // Pull a position/ship out of whatever shape the details endpoint sends.
  function shipFromDetails(mmsi, data) {
    if (!data) return null;
    const f = data.type === "Feature" ? data : (Array.isArray(data.features) ? data.features[0] : null);
    const p = (f && f.properties) || data.properties || data;
    const c = (f && f.geometry && f.geometry.coordinates) || (data.geometry && data.geometry.coordinates) || null;
    const lat = c ? Number(c[1]) : Number(p.lat ?? p.latitude), lon = c ? Number(c[0]) : Number(p.lon ?? p.longitude);
    const part = p.particulars || {};
    return {
      mmsi, name: p.name || part.name || null, type: p.type ?? part.type ?? null,
      lat: Number.isFinite(lat) ? lat : null, lon: Number.isFinite(lon) ? lon : null,
      cog: p.cog ?? null, sog: p.sog ?? null, hdg: p.heading ?? null, nav: p.nav_status ?? null,
      seen: p.seen ? (Number.isFinite(Number(p.seen)) ? Number(p.seen) * (Number(p.seen) < 1e12 ? 1000 : 1) : Date.parse(p.seen)) : null,
      dest: p.destination || part.destination || null, eta: p.eta ?? part.eta ?? null,
      len: p.length ?? part.length ?? null, beam: p.beam ?? part.beam ?? null, draught: p.draught ?? part.draught ?? null,
      flag: p.flag || part.flag || null, callsign: p.callsign || part.callsign || null, imo: p.imo || part.imo || null
    };
  }
  async function lookupTrackedFar() {
    const t = prefs.tracked;
    if (!t) return;
    if (trackedFar && trackedFar.mmsi === t.mmsi && Date.now() - trackedFar.at < 60e3) return;
    details.delete(t.mmsi);
    const s = shipFromDetails(t.mmsi, await getDetails(t.mmsi));
    trackedFar = { mmsi: t.mmsi, at: Date.now(), ship: s && s.lat != null ? s : null };
  }
  async function loadTrackLine(mmsi) {
    try {
      const res = await fetch(`${WORKER_URL}/track?mmsi=${mmsi}`, { cache: "no-store" });
      const j = await res.json();
      if (!j.ok || !j.data) return null;
      const d = j.data;
      const pts = [];
      const add = (c) => { if (c && Number.isFinite(Number(c[1])) && Number.isFinite(Number(c[0]))) pts.push([Number(c[1]), Number(c[0])]); };
      if (d.type === "LineString") d.coordinates.forEach(add);
      else if (d.type === "Feature" && d.geometry) (d.geometry.type === "LineString" ? d.geometry.coordinates : [d.geometry.coordinates]).forEach(add);
      else if (Array.isArray(d.features)) d.features.forEach((f) => f.geometry && (f.geometry.type === "LineString" ? f.geometry.coordinates.forEach(add) : add(f.geometry.coordinates)));
      else if (Array.isArray(d.points || d.track)) (d.points || d.track).forEach((p) => add([p.lon ?? p[0], p.lat ?? p[1]]));
      return pts.length > 1 ? pts : null;
    } catch (_) { return null; }
  }

  // ---------- alerts (read by alerts.js) ----------
  function alertEvents() {
    const h = home();
    const out = [];
    const hour = new Date().toISOString().slice(0, 13);
    for (const s of ships) {
      const km = kmBetween(h.lat, h.lon, s.lat, s.lon);
      const b = beaconKind(s);
      if (b && km <= prefs.r) {
        out.push({ key: `ship-beacon:${s.mmsi}`, kind: "shipsos", category: "ships", urgent: true, alarm: true,
          speech: `Distress beacon at sea. ${b}, ${Math.round(km)} kilometres ${card16(bearing(h.lat, h.lon, s.lat, s.lon))}.`,
          title: `🆘 ${b}`, body: [s.name, `${kmMi(km)} ${card16(bearing(h.lat, h.lon, s.lat, s.lon))}`, `heard ${ago(s.seen)}`].filter(Boolean).join(" · "), mmsi: s.mmsi });
      } else if (catOf(s) === "sar" && km <= SAR_ALERT_KM && s.sog != null && s.sog >= 3) {
        out.push({ key: `ship-sar:${s.mmsi}:${hour.slice(0, 10)}`, kind: "ship", category: "ships", urgent: false, alarm: false,
          title: `🛟 Rescue vessel underway — ${title(s)}`,
          body: [`${kmMi(km)} ${card16(bearing(h.lat, h.lon, s.lat, s.lon))}`, `${s.sog.toFixed(0)} kn`, s.dest ? `to ${s.dest}` : "", "may be an exercise"].filter(Boolean).join(" · "), mmsi: s.mmsi });
      }
    }
    const t = prefs.tracked && byMmsi.get(prefs.tracked.mmsi);
    if (t) {
      const km = kmBetween(h.lat, h.lon, t.lat, t.lon);
      if (km <= TRACK_NEAR_KM) out.push({ key: `ship-near:${t.mmsi}:${hour.slice(0, 10)}`, kind: "ship", category: "ships", urgent: false, alarm: false,
        title: `🚢 ${title(t)} is nearby`, body: [`${kmMi(km)} ${card16(bearing(h.lat, h.lon, t.lat, t.lon))}`, moving(t) ? `${t.sog.toFixed(0)} kn` : navText(t)].filter(Boolean).join(" · "), mmsi: t.mmsi });
    }
    return out;
  }

  // ---------- map ----------
  function shipSvg(s, isSel, isTracked) {
    const cat = CATS[catOf(s)];
    const len = s.len || 0;
    const sz = len >= 150 ? 30 : len >= 60 ? 25 : len >= 20 ? 20 : 16;
    const ring = isTracked ? `<circle cx="16" cy="16" r="15" fill="none" stroke="#fde68a" stroke-width="2" stroke-dasharray="4 3"/>` : isSel ? `<circle cx="16" cy="16" r="15" fill="none" stroke="#fff" stroke-width="2"/>` : "";
    if (catOf(s) === "beacon") {
      return { sz: 30, html: `<svg width="30" height="30" viewBox="0 0 32 32"><circle cx="16" cy="16" r="13" fill="#ef4444" stroke="#fff" stroke-width="2"/><text x="16" y="21" font-size="13" font-weight="800" text-anchor="middle" fill="#fff">SOS</text>${ring}</svg>` };
    }
    if (!moving(s)) {
      return { sz: Math.round(sz * 0.7), html: `<svg width="${Math.round(sz * 0.7)}" height="${Math.round(sz * 0.7)}" viewBox="0 0 32 32"><circle cx="16" cy="16" r="8" fill="${cat.color}" fill-opacity="0.75" stroke="#0f172a" stroke-width="2.5"/>${ring}</svg>` };
    }
    const rot = course(s) || 0;
    return { sz, html: `<svg width="${sz}" height="${sz}" viewBox="0 0 32 32"><g transform="rotate(${rot.toFixed(0)} 16 16)"><path d="M16 2 L23 14 L22 28 Q16 31 10 28 L9 14 Z" fill="${cat.color}" stroke="#0f172a" stroke-width="2" stroke-linejoin="round"/></g>${ring}</svg>` };
  }

  function ensureMap() {
    const el = root && root.querySelector("#ships-map");
    if (!el || typeof L === "undefined") return false;
    if (map && map.getContainer() === el) return true;
    if (map) { try { map.remove(); } catch (_) {} }
    markers = new Map();
    fitted = false;
    const h = home();
    map = L.map(el, { zoomControl: true, attributionControl: true, preferCanvas: false }).setView([h.lat, h.lon], 10);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap contributors" }).addTo(map);
    map.attributionControl.addAttribution(`Ships: <a href="https://openwaters.io/" target="_blank" rel="noopener">${esc(attribution)}</a>`);
    trailLayer = L.layerGroup().addTo(map);
    layer = L.layerGroup().addTo(map);
    homeMarker = L.circleMarker([h.lat, h.lon], { radius: 6, color: "#0f172a", weight: 2, fillColor: "#f97316", fillOpacity: 1 }).addTo(map).bindTooltip("You");
    map.on("zoomend", () => paintMarkers());
    map.on("dragstart", () => { map._hosacUserMoved = true; }); // stop following while you look around
    map.on("click", () => { if (selected) { selected = null; paint(); } });
    setTimeout(() => map && map.invalidateSize(), 80);
    return true;
  }

  function fitRadius() {
    if (!map) return;
    const h = home();
    const dLat = prefs.r / 111, dLon = prefs.r / (111 * Math.cos((h.lat * Math.PI) / 180));
    map.fitBounds([[h.lat - dLat, h.lon - dLon], [h.lat + dLat, h.lon + dLon]], { padding: [10, 10] });
  }

  function visibleShips() {
    const list = ships.filter(filterOk);
    if (trackedFar && trackedFar.ship && !byMmsi.has(trackedFar.ship.mmsi)) list.push(trackedFar.ship);
    return list;
  }

  function paintMarkers() {
    if (!map || !layer) return;
    const zoom = map.getZoom();
    const list = visibleShips();
    const keep = new Set();
    for (const s of list) {
      if (s.lat == null) continue;
      keep.add(s.mmsi);
      const isSel = selected === s.mmsi, isTr = prefs.tracked && prefs.tracked.mmsi === s.mmsi;
      const icon = shipSvg(s, isSel, isTr);
      const showName = isSel || isTr || catOf(s) === "sar" || catOf(s) === "beacon" || zoom >= 12 || (zoom >= 10 && moving(s) && (s.len || 0) >= 60);
      const label = showName ? `<div style="position:absolute;left:${icon.sz + 2}px;top:${icon.sz / 2 - 8}px;white-space:nowrap;font:700 11px system-ui,sans-serif;color:#f8fafc;text-shadow:0 0 3px #000,0 0 3px #000;pointer-events:none;">${esc(title(s))}</div>` : "";
      const sig = `${icon.html}|${label}`;
      let m = markers.get(s.mmsi);
      const di = () => L.divIcon({ className: "hosac-ship-icon", html: `<div style="position:relative;width:${icon.sz}px;height:${icon.sz}px;">${icon.html}${label}</div>`, iconSize: [icon.sz, icon.sz], iconAnchor: [icon.sz / 2, icon.sz / 2] });
      if (!m) {
        m = L.marker([s.lat, s.lon], { icon: di(), zIndexOffset: isTr || isSel ? 1000 : catOf(s) === "beacon" ? 2000 : moving(s) ? 100 : 0 });
        m.on("click", (e) => { L.DomEvent.stopPropagation(e); select(m._mmsi); });
        m._mmsi = s.mmsi;
        m._sig = sig;
        m.addTo(layer);
        markers.set(s.mmsi, m);
      } else {
        m.setLatLng([s.lat, s.lon]);
        if (m._sig !== sig) { m.setIcon(di()); m._sig = sig; m.setZIndexOffset(isTr || isSel ? 1000 : catOf(s) === "beacon" ? 2000 : moving(s) ? 100 : 0); }
      }
    }
    for (const [k, m] of markers) if (!keep.has(k)) { layer.removeLayer(m); markers.delete(k); }
  }

  let trackLine = null, trackLineFor = null;
  function paintTrails() {
    if (!trailLayer) return;
    trailLayer.clearLayers();
    const focus = selected || (prefs.tracked && prefs.tracked.mmsi);
    for (const s of visibleShips()) {
      const t = trails.get(s.mmsi);
      if (!t || t.length < 2) continue;
      const isF = s.mmsi === focus;
      if (!isF && !moving(s)) continue;
      L.polyline(t.map((p) => [p[0], p[1]]), { color: isF ? "#fde68a" : CATS[catOf(s)].color, weight: isF ? 3 : 1.5, opacity: isF ? 0.95 : 0.45, interactive: false }).addTo(trailLayer);
    }
    if (trackLine && trackLineFor === focus) L.polyline(trackLine, { color: "#fde68a", weight: 2.5, opacity: 0.7, dashArray: "6 5", interactive: false }).addTo(trailLayer);
  }

  // ---------- ship photos (Wikimedia Commons, freely licensed, credited) ----------
  // Commons files ship photos under "IMO 1234567" categories (often in a sub-category named after the ship).
  const PHOTO_KEY = "hosac_ship_photos_v1";
  const PHOTO_TTL_MS = 7 * 24 * 3600e3;
  const photoMem = new Map(); // imo -> { at, photo|null } | Promise
  const COMMONS = "https://commons.wikimedia.org/w/api.php";
  function loadPhotoCache() { try { return JSON.parse(localStorage.getItem(PHOTO_KEY)) || {}; } catch (_) { return {}; } }
  function savePhotoCache(c) {
    try {
      const keys = Object.keys(c);
      if (keys.length > 300) keys.sort((a, b) => c[a].at - c[b].at).slice(0, keys.length - 300).forEach((k) => delete c[k]);
      localStorage.setItem(PHOTO_KEY, JSON.stringify(c));
    } catch (_) {}
  }
  const stripHtml = (h) => { const d = document.createElement("div"); d.innerHTML = String(h || ""); return (d.textContent || "").replace(/\s+/g, " ").trim(); };
  async function commons(params) {
    const q = new URLSearchParams(Object.assign({ format: "json", origin: "*", formatversion: "2" }, params));
    const res = await fetch(`${COMMONS}?${q}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  const IMG_PROPS = { prop: "imageinfo", iiprop: "url|extmetadata|size|mime", iiurlwidth: "960", iiextmetadatafilter: "Artist|LicenseShortName|DateTimeOriginal" };
  function pickPhoto(pages) {
    const list = (pages || []).filter((p) => p.imageinfo && p.imageinfo[0] && /image\/(jpeg|png|webp)/.test(p.imageinfo[0].mime || "image/jpeg"));
    if (!list.length) return null;
    // Prefer landscape photos (a ship side-on) over portrait close-ups.
    list.sort((a, b) => (b.imageinfo[0].width / b.imageinfo[0].height >= 1.2) - (a.imageinfo[0].width / a.imageinfo[0].height >= 1.2));
    const p = list[0], ii = p.imageinfo[0], md = ii.extmetadata || {};
    return {
      src: ii.thumburl || ii.url,
      page: ii.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(p.title)}`,
      artist: stripHtml(md.Artist && md.Artist.value).slice(0, 80) || "Unknown",
      licence: stripHtml(md.LicenseShortName && md.LicenseShortName.value) || "see Commons",
      date: stripHtml(md.DateTimeOriginal && md.DateTimeOriginal.value).slice(0, 10) || null
    };
  }
  async function findPhoto(imo) {
    const cat = `IMO ${imo}`;
    // 1) Files anywhere under the IMO category (including the ship-name sub-categories).
    try {
      const j = await commons(Object.assign({ action: "query", generator: "search", gsrsearch: `deepcat:"${cat}"`, gsrnamespace: "6", gsrlimit: "8" }, IMG_PROPS));
      const ph = pickPhoto(j.query && j.query.pages);
      if (ph) return ph;
    } catch (_) {}
    // 2) Walk the category by hand: files in it, or in its first sub-categories.
    const j = await commons(Object.assign({ action: "query", generator: "categorymembers", gcmtitle: `Category:${cat}`, gcmtype: "file|subcat", gcmlimit: "20" }, IMG_PROPS));
    const pages = (j.query && j.query.pages) || [];
    const direct = pickPhoto(pages.filter((p) => p.ns === 6));
    if (direct) return direct;
    for (const sub of pages.filter((p) => p.ns === 14).slice(0, 3)) {
      const k = await commons(Object.assign({ action: "query", generator: "categorymembers", gcmtitle: sub.title, gcmtype: "file", gcmlimit: "8" }, IMG_PROPS));
      const ph = pickPhoto(k.query && k.query.pages);
      if (ph) return ph;
    }
    return null;
  }
  // Returns { photo } | { photo: null } when known, or undefined while loading (and repaints when done).
  function shipPhoto(imo) {
    if (!imo) return { photo: null };
    const m = photoMem.get(imo);
    if (m && !(m instanceof Promise)) return m;
    if (m) return undefined;
    const cache = loadPhotoCache();
    if (cache[imo] && Date.now() - cache[imo].at < PHOTO_TTL_MS) { photoMem.set(imo, cache[imo]); return cache[imo]; }
    const p = findPhoto(imo).then((photo) => {
      const v = { at: Date.now(), photo };
      photoMem.set(imo, v);
      const c = loadPhotoCache(); c[imo] = v; savePhotoCache(c);
      if (root && selected) paintCard();
    }).catch(() => {
      photoMem.set(imo, { at: Date.now(), photo: null, failed: true }); // try again next session
      if (root && selected) paintCard();
    });
    photoMem.set(imo, p);
    return undefined;
  }
  function photoBlock(s, big) {
    if (!s.imo) return "";
    const r = shipPhoto(s.imo);
    if (r === undefined) return `<div style="margin:8px 0;height:${big ? 180 : 110}px;border-radius:8px;background:#0f172a;display:flex;align-items:center;justify-content:center;color:#64748b;font-size:12px;">Looking for a photo…</div>`;
    if (!r.photo) return big ? `<div style="margin:8px 0;padding:8px 10px;border-radius:8px;background:#0f172a;color:#64748b;font-size:12px;">No free photo of this ship on Wikimedia Commons yet. VesselFinder may have one (button below).</div>` : "";
    const ph = r.photo;
    return `<figure style="margin:8px 0;">
        <a href="${esc(ph.page)}" target="_blank" rel="noopener"><img src="${esc(ph.src)}" alt="Photo of ${esc(title(s))}" loading="lazy" referrerpolicy="no-referrer"
          style="display:block;width:100%;max-height:${big ? 250 : 150}px;object-fit:cover;border-radius:8px;background:#0f172a;" onerror="this.closest('figure').style.display='none'"></a>
        <figcaption style="margin-top:3px;font-size:10px;color:#94a3b8;">Photo: ${esc(ph.artist)} · ${esc(ph.licence)}${ph.date ? ` · ${esc(ph.date)}` : ""} · <a href="${esc(ph.page)}" target="_blank" rel="noopener" style="color:#7dd3fc;">Wikimedia Commons</a>. May show the ship under an earlier name.</figcaption>
      </figure>`;
  }

  // ---------- panel ----------
  const BTN = "background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;";
  const BTN_ON = "background:#0e7490;border-color:#22d3ee;color:#ecfeff;";

  function render(container, opts) {
    root = container;
    onWorld = opts && opts.onWorld;
    container.innerHTML = `
      <div class="v2-maritime hosac-ships" style="display:flex;flex-direction:column;gap:8px;height:100%;">
        <div id="ships-bar" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;"></div>
        <div id="ships-trackbar" style="display:none;"></div>
        <div style="position:relative;flex:1 1 auto;min-height:340px;border-radius:8px;overflow:hidden;border:1px solid #334155;background:#020617;">
          <div id="ships-map" style="position:absolute;inset:0;"></div>
          <div id="ships-list" style="display:none;position:absolute;top:8px;right:8px;bottom:8px;width:min(300px, calc(100% - 16px));overflow-y:auto;z-index:500;border-radius:10px;background:rgba(2,6,23,0.94);border:1px solid #334155;color:#e2e8f0;font-size:12px;"></div>
          <div id="ships-card" style="display:none;position:absolute;left:8px;bottom:8px;width:min(340px, calc(100% - 16px));max-height:calc(100% - 16px);overflow-y:auto;z-index:600;border-radius:10px;background:rgba(2,6,23,0.96);border:1px solid #475569;color:#e2e8f0;font-size:12px;line-height:1.45;padding:10px 12px;"></div>
          <div id="ships-status" style="position:absolute;left:50%;top:8px;transform:translateX(-50%);z-index:450;display:none;padding:5px 10px;border-radius:8px;background:rgba(2,6,23,0.9);border:1px solid #475569;color:#fecaca;font-size:12px;font-weight:600;"></div>
        </div>
        <p style="margin:0;font-size:11px;color:#94a3b8;">Live AIS from <a href="https://openwaters.io/" target="_blank" rel="noopener" style="color:#7dd3fc;">Open Waters AIS</a>. Tap a ship for details. Warships and some small boats switch AIS off, so they may be missing.</p>
      </div>`;
    container.addEventListener("click", onClick);
    ensureMap();
    paint();
    if (!fetchedAt || Date.now() - fetchedAt > OPEN_POLL_MS) poll();
    else schedule();
  }

  function stop() {
    if (root) root.removeEventListener("click", onClick);
    root = null;
    removeSideCard();
    if (map) { try { map.remove(); } catch (_) {} }
    map = layer = trailLayer = homeMarker = null;
    markers = new Map();
    selected = null;
    schedule();
  }

  function paintBar() {
    const bar = root.querySelector("#ships-bar");
    if (!bar) return;
    const chip = (attr, val, label, on) => `<button type="button" data-${attr}="${val}" style="${BTN}${on ? BTN_ON : ""}">${label}</button>`;
    const n = visibleShips().length;
    bar.innerHTML = [
      chip("sfilter", "all", "All", prefs.filter === "all"),
      chip("sfilter", "commercial", "🚢 Commercial", prefs.filter === "commercial"),
      chip("sfilter", "work", "⚓ Work", prefs.filter === "work"),
      chip("sfilter", "rescue", "🛟 Rescue / gov", prefs.filter === "rescue"),
      chip("sfilter", "leisure", "⛵ Leisure", prefs.filter === "leisure"),
      chip("smoving", "1", "Moving only", prefs.moving),
      `<span style="width:4px;"></span>`,
      ...RADII.map((r) => chip("sradius", r, `${r} km`, prefs.r === r)),
      `<span style="flex:1 1 auto;"></span>`,
      `<span style="font-size:11px;color:#94a3b8;">${n} ship${n === 1 ? "" : "s"}${fetchedAt ? ` · ${ago(fetchedAt)}` : ""}</span>`,
      chip("slist", "1", "📋 List", listOpen),
      `<button type="button" data-sworld="1" style="${BTN}" title="VesselFinder's world map, for ships far away">🌍 World</button>`
    ].join("");
    // Saved ships
    const tb = root.querySelector("#ships-trackbar");
    const tr = prefs.tracked;
    const savedChips = prefs.saved.map((s, i) => {
      const on = tr && tr.mmsi === s.mmsi;
      return `<span style="display:inline-flex;align-items:center;border-radius:999px;font-size:11px;font-weight:600;padding:2px 4px 2px 10px;${on ? "background:#164e63;border:1px solid #22d3ee;color:#ecfeff;" : "background:#0f172a;border:1px solid #475569;color:#cbd5e1;"}"><button type="button" data-strack="${esc(s.mmsi)}" style="background:none;border:0;color:inherit;font:inherit;cursor:pointer;padding:0;">🚢 ${esc(s.name || s.mmsi)}</button><button type="button" data-sunsave="${i}" aria-label="Remove" style="background:none;border:0;color:#64748b;cursor:pointer;padding:0 5px;">✕</button></span>`;
    }).join("");
    let trackInfo = "";
    if (tr) {
      const s = byMmsi.get(tr.mmsi) || (trackedFar && trackedFar.ship);
      const h = home();
      const where = s && s.lat != null ? `${kmMi(kmBetween(h.lat, h.lon, s.lat, s.lon))} ${card16(bearing(h.lat, h.lon, s.lat, s.lon))} · ${moving(s) ? `${s.sog.toFixed(1)} kn` : (navText(s) || "stopped")} · heard ${ago(s.seen)}` : "no recent position";
      trackInfo = `<span style="font-size:12px;font-weight:700;color:#a5f3fc;">🎯 TRACKING · ${esc(tr.name || tr.mmsi)}</span><span style="font-size:11px;color:#67e8f9;">${esc(where)}</span><span style="flex:1 1 auto;"></span><button type="button" data-sstop="1" style="${BTN}">✕ Stop tracking</button>`;
    }
    if (tr || prefs.saved.length) {
      tb.style.cssText = `display:flex;gap:6px;flex-wrap:wrap;align-items:center;${tr ? "padding:6px 10px;border-radius:8px;background:#083344;border:1px solid #0e7490;" : ""}`;
      tb.innerHTML = trackInfo + (prefs.saved.length ? `<span style="font-size:11px;font-weight:700;color:#94a3b8;${tr ? "flex-basis:100%;height:0;" : ""}"></span><span style="font-size:11px;font-weight:700;color:#94a3b8;">SAVED</span>${savedChips}` : "");
    } else {
      tb.style.display = "none";
      tb.innerHTML = "";
    }
  }

  function paintList() {
    const el = root.querySelector("#ships-list");
    if (!el) return;
    el.style.display = listOpen ? "block" : "none";
    if (!listOpen) return;
    const h = home();
    const rows = visibleShips().map((s) => ({ s, km: kmBetween(h.lat, h.lon, s.lat, s.lon) })).sort((a, b) =>
      (catOf(b.s) === "beacon") - (catOf(a.s) === "beacon") || (moving(b.s) - moving(a.s)) || a.km - b.km);
    el.innerHTML = `<div style="position:sticky;top:0;background:#020617;padding:8px 10px;border-bottom:1px solid #334155;font-weight:700;display:flex;align-items:center;">Ships by distance <span style="flex:1"></span><button type="button" data-slist="1" style="${BTN}padding:3px 8px;">✕</button></div>` +
      (rows.length ? rows.map(({ s, km }) => {
        const c = CATS[catOf(s)];
        return `<button type="button" data-sselect="${esc(s.mmsi)}" style="display:flex;gap:8px;align-items:center;width:100%;text-align:left;background:${selected === s.mmsi ? "#1e293b" : "none"};border:0;border-bottom:1px solid #1e293b;color:inherit;padding:7px 10px;cursor:pointer;font:inherit;">
          <span style="width:10px;height:10px;border-radius:${moving(s) ? "2px" : "50%"};background:${c.color};flex:0 0 auto;"></span>
          <span style="flex:1 1 auto;min-width:0;"><span style="display:block;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(title(s))}</span><span style="color:#94a3b8;font-size:11px;">${esc(c.label)}${moving(s) ? ` · ${s.sog.toFixed(1)} kn` : ` · ${esc(navText(s) || "stopped")}`}${s.dest ? ` · → ${esc(s.dest)}` : ""}</span></span>
          <span style="color:#cbd5e1;font-size:11px;white-space:nowrap;">${kmMi(km)}</span></button>`;
      }).join("") : `<p style="padding:10px;color:#94a3b8;">No ships match.</p>`);
  }

  function row(k, v) { return v == null || v === "" ? "" : `<div style="display:flex;gap:8px;"><span style="color:#94a3b8;min-width:92px;">${k}</span><span style="flex:1;">${v}</span></div>`; }

  // Side-by-side Transport layout: the ship card covers the train departures instead of the map.
  let sideCard = null;
  function sidePanel() {
    const rail = document.getElementById("v2-transport-rail");
    const split = rail && rail.parentElement;
    if (!rail || !split || getComputedStyle(split).flexDirection === "column" || rail.clientWidth < 280) return null;
    if (!sideCard || sideCard.parentElement !== rail) {
      if (sideCard) sideCard.remove();
      if (getComputedStyle(rail).position === "static") rail.style.position = "relative";
      sideCard = document.createElement("div");
      sideCard.id = "ships-card-side";
      sideCard.style.cssText = "display:none;position:absolute;inset:0;z-index:50;overflow-y:auto;background:#020617;border:1px solid #475569;border-radius:10px;padding:14px 16px;color:#e2e8f0;font-size:14px;line-height:1.55;";
      sideCard.addEventListener("click", onClick);
      rail.appendChild(sideCard);
    }
    return sideCard;
  }
  function removeSideCard() {
    if (sideCard) { sideCard.remove(); sideCard = null; }
  }

  // ---- Bridge view: the 3D view from the ship's bridge (aircraft-view.js in ship mode) ----
  function shipForView(mmsi) {
    const base = byMmsi.get(mmsi) || (trackedFar && trackedFar.ship && trackedFar.ship.mmsi === mmsi ? trackedFar.ship : null);
    if (!base || base.lat == null) return null;
    const d = details.get(mmsi);
    const extra = d && d.data ? shipFromDetails(mmsi, d.data) : null;
    const v = Object.assign({}, base);
    if (extra) for (const k of ["len", "beam", "type", "name", "draught"]) if (v[k] == null && extra[k] != null) v[k] = extra[k];
    return {
      hex: `ship${mmsi}`, lat: v.lat, lon: v.lon, sog: v.sog, cog: v.cog, hdg: v.hdg,
      seen_pos: v.seen ? Math.max(0, (Date.now() - v.seen) / 1000) : 0,
      _vessel: { cat: catOf(v), len: v.len, beam: v.beam, nav: v.nav, type: v.type, name: title(v) }
    };
  }
  function closeBridge() {
    if (!bridge) return;
    if (window.HOSAC_AircraftView) window.HOSAC_AircraftView.close();
    bridge.el.remove();
    document.removeEventListener("keydown", bridgeKey);
    bridge = null;
  }
  function bridgeKey(e) { if (e.key === "Escape") closeBridge(); }
  async function openBridge(mmsi) {
    closeBridge();
    if (!window.HOSAC_AircraftView) return;
    if (!details.has(mmsi)) { try { await getDetails(mmsi); } catch (_) {} } // length and type decide the bridge
    const v = shipForView(mmsi);
    if (!v) return;
    const s = byMmsi.get(mmsi) || {};
    const el = document.createElement("div");
    el.style.cssText = "position:fixed;inset:0;z-index:3000;background:#020617;display:flex;flex-direction:column;color:#e2e8f0;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;";
    el.innerHTML = `<div style="display:flex;align-items:center;gap:10px;padding:8px 12px;border-bottom:1px solid #1e293b;">
        <button type="button" data-bclose="1" style="${BTN}font-size:13px;padding:6px 12px;">← Back</button>
        <div style="min-width:0;"><div style="font-size:15px;font-weight:800;color:#f8fafc;">🧭 ${esc(title(s.mmsi ? s : { mmsi }))}</div>
        <div style="font-size:12px;color:#94a3b8;">${esc(CATS[catOf(s)].label)} · view from the bridge · positions from Open Waters AIS, moved on between reports</div></div>
      </div>
      <div data-bview="1" style="position:relative;flex:1 1 auto;min-height:0;"></div>`;
    document.body.appendChild(el);
    el.querySelector("[data-bclose]").addEventListener("click", closeBridge);
    document.addEventListener("keydown", bridgeKey);
    bridge = { mmsi, el };
    window.HOSAC_AircraftView.open(el.querySelector("[data-bview]"), v);
  }

  function paintCard() {
    const mapCard = root.querySelector("#ships-card");
    if (!mapCard) return;
    const side = sidePanel();
    const el = side || mapCard;
    if (side) mapCard.style.display = "none";
    const base = selected && (byMmsi.get(selected) || (trackedFar && trackedFar.ship && trackedFar.ship.mmsi === selected ? trackedFar.ship : null));
    if (!selected || !base) { el.style.display = "none"; return; }
    const d = details.get(selected);
    const extra = d && d.data ? shipFromDetails(selected, d.data) : null;
    const s = Object.assign({}, base);
    if (extra) for (const k of ["dest", "eta", "len", "beam", "draught", "flag", "callsign", "imo", "name", "type"]) if (s[k] == null && extra[k] != null) s[k] = extra[k];
    const c = CATS[catOf(s)];
    const h = home();
    const km = kmBetween(h.lat, h.lon, s.lat, s.lon);
    const isTr = prefs.tracked && prefs.tracked.mmsi === s.mmsi;
    const isSaved = prefs.saved.some((x) => x.mmsi === s.mmsi);
    const bk = beaconKind(s);
    el.style.display = "block";
    el.innerHTML = `
      <div style="display:flex;gap:8px;align-items:flex-start;">
        <div style="flex:1 1 auto;min-width:0;">
          <div style="font-size:${side ? 20 : 15}px;font-weight:800;color:#f8fafc;">${flagEmoji(s.flag)} ${esc(title(s))}</div>
          <div style="color:${c.color};font-weight:700;">${esc(c.label)}${bk ? ` · ${esc(bk)}` : ""}</div>
        </div>
        <button type="button" data-sclose="1" style="${BTN}min-width:44px;min-height:40px;font-size:14px;">${side ? "✕ Train departures" : "✕"}</button>
      </div>
      ${photoBlock(s, Boolean(side))}
      ${bk ? `<div style="margin:6px 0;padding:6px 8px;border-radius:6px;background:#450a0a;border:1px solid #ef4444;color:#fecaca;font-weight:700;">Distress beacons can also be tests. If you think someone is in trouble at sea, call 999 and ask for the Coastguard.</div>` : ""}
      <div style="margin-top:6px;display:grid;gap:2px;">
        ${row("Status", esc(moving(s) ? `${navText(s) && !/moored|anchor/i.test(navText(s)) ? navText(s) : "Under way"} · ${s.sog.toFixed(1)} kn` : (navText(s) || "Stopped")))}
        ${row("Heading", course(s) != null ? `${Math.round(course(s))}° ${card16(course(s))}` : null)}
        ${row("Destination", s.dest ? esc(s.dest) : null)}
        ${row("ETA", s.eta != null ? esc(fmtEta(s.eta)) : null)}
        ${row("From you", `${kmMi(km)} ${card16(bearing(h.lat, h.lon, s.lat, s.lon))}`)}
        ${row("Size", s.len ? `${Math.round(s.len)} m${s.beam ? ` × ${Math.round(s.beam)} m` : ""}` : null)}
        ${row("Draught", s.draught ? `${Number(s.draught).toFixed(1)} m` : null)}
        ${row("Flag", s.flag ? esc(String(s.flag).toUpperCase()) : null)}
        ${row("Call sign", s.callsign ? esc(s.callsign) : null)}
        ${row("IMO", s.imo ? esc(s.imo) : null)}
        ${row("MMSI", esc(s.mmsi))}
        ${row("Last heard", ago(s.seen))}
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
        ${isTr ? `<button type="button" data-sstop="1" style="${BTN}${BTN_ON}">🎯 Tracking</button>` : `<button type="button" data-strack="${esc(s.mmsi)}" style="${BTN}">🎯 Track</button>`}
        ${isSaved ? "" : `<button type="button" data-ssave="${esc(s.mmsi)}" style="${BTN}">☆ Save</button>`}
        ${!bk && window.HOSAC_AircraftView ? `<button type="button" data-sbridge="${esc(s.mmsi)}" style="${BTN}">🧭 Bridge view</button>` : ""}
        ${window.HorizonAI ? window.HorizonAI.buttonHtml((() => {
          const cat = catOf(s);
          const facts = { name: s.name, type: c.label, beacon: bk, flag: s.flag, status: moving(s) ? `under way ${s.sog.toFixed(1)} kn` : (navText(s) || "stopped"), destination: s.dest, sizeM: s.len ? `${Math.round(s.len)} x ${s.beam ? Math.round(s.beam) : "?"}` : "", imo: s.imo, mmsi: s.mmsi, callsign: s.callsign, distanceKm: km.toFixed(1), position: `${Number(s.lat).toFixed(3)}, ${Number(s.lon).toFixed(3)}` };
          return (cat === "sar" || cat === "beacon" || cat === "law")
            ? { mode: "event", kind: "ship", id: String(s.mmsi), title: title(s), facts }
            : { mode: "about", kind: "ship", id: String(s.imo || s.mmsi), title: title(s), facts };
        })(), BTN) : ""}
        <a href="https://www.vesselfinder.com/vessels/details/${esc(s.imo || s.mmsi)}" target="_blank" rel="noopener" style="${BTN}text-decoration:none;" title="Photos and voyage history">📷 VesselFinder ↗</a>
      </div>`;
    if (!d) getDetails(selected).then(() => { if (root) paintCard(); });
  }

  function paintStatus() {
    const el = root.querySelector("#ships-status");
    if (!el) return;
    let t = "";
    if (lastError === "no-token") t = "Ship data isn't set up yet (Open Waters token missing on the Worker).";
    else if (lastError && !ships.length) t = `Can't reach ship data (${lastError}). Retrying…`;
    else if (!fetchedAt) t = "Loading ships…";
    el.textContent = t;
    el.style.display = t ? "block" : "none";
  }

  function paint() {
    if (!root) return;
    if (!ensureMap()) return;
    if (!fitted && fetchedAt) { fitRadius(); fitted = true; }
    paintBar();
    paintMarkers();
    paintTrails();
    paintList();
    paintCard();
    paintStatus();
    // Follow the tracked ship.
    const tr = prefs.tracked && (byMmsi.get(prefs.tracked.mmsi) || (trackedFar && trackedFar.ship));
    if (tr && tr.lat != null && map && !map._hosacUserMoved) map.panTo([tr.lat, tr.lon], { animate: true });
  }

  function select(mmsi) {
    selected = mmsi;
    paint();
    if (mmsi && trackLineFor !== mmsi) {
      trackLineFor = mmsi;
      trackLine = null;
      loadTrackLine(mmsi).then((pts) => { if (trackLineFor === mmsi) { trackLine = pts; if (root) paintTrails(); } });
    }
  }

  function track(mmsi) {
    const s = byMmsi.get(mmsi) || (trackedFar && trackedFar.ship) || { mmsi };
    prefs.tracked = { mmsi, name: s.name || (prefs.saved.find((x) => x.mmsi === mmsi) || {}).name || null };
    savePrefs();
    if (map) map._hosacUserMoved = false;
    if (!byMmsi.has(mmsi)) { trackedFar = null; lookupTrackedFar().then(() => { if (root) { select(mmsi); const f = trackedFar && trackedFar.ship; if (f && map) map.setView([f.lat, f.lon], 10); } }); }
    select(mmsi);
    try { window.dispatchEvent(new CustomEvent("hosac:ships")); } catch (_) {}
  }

  function onClick(e) {
    const b = e.target.closest("button[data-sfilter],button[data-smoving],button[data-sradius],button[data-slist],button[data-sworld],button[data-sselect],button[data-sclose],button[data-strack],button[data-sstop],button[data-ssave],button[data-sunsave],button[data-sbridge]");
    if (!b) return;
    const d = b.dataset;
    if (d.sbridge) { openBridge(d.sbridge); return; }
    if (d.sfilter) prefs.filter = d.sfilter;
    else if (d.smoving) prefs.moving = !prefs.moving;
    else if (d.sradius) { prefs.r = Number(d.sradius); fitted = false; savePrefs(); poll(); }
    else if (d.slist) listOpen = !listOpen;
    else if (d.sworld) { if (onWorld) { stop(); onWorld(); } return; }
    else if (d.sselect) {
      // Narrow map (tablet half-screen): the list and the card would overlap, so close the list.
      const mapEl = root.querySelector("#ships-map");
      if (mapEl && mapEl.clientWidth < 760 && !sidePanel()) listOpen = false;
      select(d.sselect); const s = byMmsi.get(d.sselect); if (s && map) map.panTo([s.lat, s.lon]); return; }
    else if (d.sclose) selected = null;
    else if (d.strack) { track(d.strack); return; }
    else if (d.sstop) { prefs.tracked = null; trackedFar = null; }
    else if (d.ssave) {
      const s = byMmsi.get(d.ssave) || {};
      if (!prefs.saved.some((x) => x.mmsi === d.ssave)) prefs.saved.unshift({ mmsi: d.ssave, name: s.name || null });
      prefs.saved = prefs.saved.slice(0, 30);
    } else if (d.sunsave) prefs.saved.splice(Number(d.sunsave), 1);
    savePrefs();
    paint();
  }

  window.HOSACShips = { render, stop, refresh: poll, openBridge, closeBridge, alertEvents, ships: () => ships, classify: (s) => ({ cat: catOf(s), label: CATS[catOf(s)].label, beacon: beaconKind(s) }), status: () => ({ count: ships.length, fetchedAt, lastError }), WORKER_URL };
  window.addEventListener("hosac:refresh-all", () => poll());
  window.addEventListener("hosac:location-updated", () => setTimeout(poll, 3000));
  setTimeout(poll, 5000);
})();
