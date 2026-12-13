/* HOSAC track replay
 * Full-screen map that plays back a recorded track: UAV sightings and aircraft emergencies.
 *   window.HOSACReplay.open({ title, subtitle, colour, points: [{ t, lat, lon, alt, gs, track }], home: { lat, lon }, radiusKm, ai })
 *   ai (optional): { kind, id, title, facts } → an "Anything reported since?" button (news since the first sighting)
 * Gaps longer than GAP_MS (the object left and came back) are drawn as separate pieces and
 * skipped quickly during playback.
 */
(function () {
  "use strict";

  const GAP_MS = 10 * 60 * 1000;      // a break this long = a separate visit
  const GAP_PLAY_MS = 3000;           // how long a gap takes during playback (in track time)
  const TARGET_PLAY_S = 30;           // default speed plays the whole track in about this long
  const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const BTN = "background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:6px 12px;font-size:13px;font-weight:700;cursor:pointer;white-space:nowrap;";

  let root = null, map = null, rafId = null, keyHandler = null;

  function kmBetween(aLat, aLon, bLat, bLon) {
    const R = 6371, dLat = ((bLat - aLat) * Math.PI) / 180, dLon = ((bLon - aLon) * Math.PI) / 180;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const dayClock = (ms) => {
    const d = new Date(ms);
    const today = new Date().toDateString() === d.toDateString();
    return today ? clock(ms) : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${clock(ms)}`;
  };
  const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

  function close() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
    if (map) { try { map.remove(); } catch (_) {} map = null; }
    if (root) root.remove();
    root = null;
    if (keyHandler) document.removeEventListener("keydown", keyHandler);
    keyHandler = null;
  }

  function afterHtml(o, pts) {
    if (!o.ai || !window.HorizonAI || !window.HorizonAI.afterSpec) return "";
    const start = num(o.ai.start) != null ? Number(o.ai.start) : pts.length ? pts[0].t : null;
    const end = num(o.ai.end) != null ? Number(o.ai.end) : pts.length ? pts[pts.length - 1].t : start;
    const spec = start != null ? window.HorizonAI.afterSpec({ ...o.ai, start, end }) : null;
    return spec ? `<div style="margin-left:auto;">${window.HorizonAI.buttonHtml(spec, BTN)}</div>` : "";
  }

  function open(opts) {
    close();
    if (typeof L === "undefined") return;
    const o = opts || {};
    const colour = o.colour || "#a855f7";
    const pts = (Array.isArray(o.points) ? o.points : [])
      .map((p) => ({ t: num(p.t), lat: num(p.lat), lon: num(p.lon), alt: num(p.alt), gs: num(p.gs), track: num(p.track), sq: p.sq ? String(p.sq) : null }))
      .filter((p) => p.t != null && p.lat != null && p.lon != null)
      .sort((a, b) => a.t - b.t);
    const home = o.home && num(o.home.lat) != null && num(o.home.lon) != null ? { lat: Number(o.home.lat), lon: Number(o.home.lon) } : null;

    root = document.createElement("div");
    root.id = "hosac-replay";
    root.style.cssText = "position:fixed;inset:0;z-index:3000;background:#020617;display:flex;flex-direction:column;color:#e2e8f0;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;";
    root.innerHTML = `
      <style>
        #hosac-replay .hosac-replay-tiles { filter: invert(0.92) hue-rotate(180deg) brightness(0.9) contrast(0.9); }
        #hosac-replay input[type=range] { accent-color: ${colour}; }
      </style>
      <div style="display:flex;align-items:center;gap:10px;padding:8px 12px;border-bottom:1px solid #1e293b;flex-wrap:wrap;">
        <button type="button" data-rp="close" style="${BTN}">← Back</button>
        <div style="min-width:0;">
          <div style="font-size:15px;font-weight:800;color:#f8fafc;">${esc(o.title || "Track replay")}</div>
          ${o.subtitle ? `<div style="font-size:12px;color:#94a3b8;">${esc(o.subtitle)}</div>` : ""}
        </div>
        ${afterHtml(o, pts)}
      </div>
      <div style="position:relative;flex:1 1 auto;min-height:0;">
        <div data-rp="map" style="position:absolute;inset:0;"></div>
        ${pts.length ? "" : `<div style="position:absolute;inset:auto 0 16px 0;margin:auto;width:fit-content;max-width:90%;z-index:500;padding:10px 14px;border-radius:8px;background:rgba(15,23,42,0.92);border:1px solid #475569;font-size:13px;">No positions were recorded for this one (it was logged before Horizon saved tracks).</div>`}
      </div>
      <div style="display:flex;align-items:center;gap:10px;padding:10px 12px;border-top:1px solid #1e293b;flex-wrap:wrap;">
        <button type="button" data-rp="play" style="${BTN}min-width:84px;" ${pts.length > 1 ? "" : "disabled"}>▶ Play</button>
        <select data-rp="speed" style="${BTN}padding:5px 8px;" ${pts.length > 1 ? "" : "disabled"}></select>
        <input data-rp="slider" type="range" min="0" max="1000" value="0" style="flex:1 1 220px;min-width:160px;" ${pts.length > 1 ? "" : "disabled"}>
        <div data-rp="readout" style="font-size:13px;font-weight:700;font-variant-numeric:tabular-nums;min-width:260px;"></div>
      </div>`;
    document.body.appendChild(root);
    const $ = (k) => root.querySelector(`[data-rp="${k}"]`);
    $("close").addEventListener("click", close);
    keyHandler = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", keyHandler);

    map = L.map($("map"), { zoomControl: true, attributionControl: true });
    L.tileLayer(TILE_URL, { maxZoom: 18, className: "hosac-replay-tiles", attribution: "&copy; OpenStreetMap contributors" }).addTo(map);

    const bounds = [];
    if (home) {
      L.circleMarker([home.lat, home.lon], { radius: 6, color: "#0f172a", weight: 2, fillColor: "#38bdf8", fillOpacity: 1 })
        .bindTooltip("You", { direction: "top" }).addTo(map);
      if (num(o.radiusKm)) {
        L.circle([home.lat, home.lon], { radius: Number(o.radiusKm) * 1000, color: "#38bdf8", weight: 1, opacity: 0.5, dashArray: "4 6", fill: false, interactive: false }).addTo(map);
      }
      bounds.push([home.lat, home.lon]);
    }

    // Track pieces (split where it left and came back).
    let piece = [];
    const pieces = [piece];
    pts.forEach((p, i) => {
      if (i > 0 && p.t - pts[i - 1].t > GAP_MS) { piece = []; pieces.push(piece); }
      piece.push([p.lat, p.lon]);
      bounds.push([p.lat, p.lon]);
    });
    pieces.forEach((pc) => {
      if (pc.length > 1) L.polyline(pc, { color: colour, weight: 3, opacity: 0.45 }).addTo(map);
    });
    if (pts.length) {
      const a = pts[0], z = pts[pts.length - 1];
      L.circleMarker([a.lat, a.lon], { radius: 5, color: "#052e16", weight: 2, fillColor: "#22c55e", fillOpacity: 1 })
        .bindTooltip(`First seen ${dayClock(a.t)}`, { direction: "top" }).addTo(map);
      L.circleMarker([z.lat, z.lon], { radius: 5, color: "#450a0a", weight: 2, fillColor: "#ef4444", fillOpacity: 1 })
        .bindTooltip(`Last seen ${dayClock(z.t)}`, { direction: "top" }).addTo(map);
    }
    const done = L.polyline([], { color: colour, weight: 4, opacity: 1 }).addTo(map);
    const dot = pts.length ? L.circleMarker([pts[0].lat, pts[0].lon], { radius: 8, color: "#ffffff", weight: 2, fillColor: colour, fillOpacity: 1 }).addTo(map) : null;

    if (bounds.length > 1) map.fitBounds(bounds, { padding: [40, 40], maxZoom: 15 });
    else if (bounds.length === 1) map.setView(bounds[0], 13);
    else map.setView([54, -2], 6);
    setTimeout(() => { try { map.invalidateSize(); } catch (_) {} }, 100);

    // Playback timeline: real time, but each long gap squeezed down to GAP_PLAY_MS.
    const tl = [0];
    for (let i = 1; i < pts.length; i++) {
      const dt = pts[i].t - pts[i - 1].t;
      tl.push(tl[i - 1] + (dt > GAP_MS ? GAP_PLAY_MS : Math.max(0, dt)));
    }
    const total = tl[tl.length - 1] || 0;
    const speeds = [1, 5, 10, 30, 60, 120, 300];
    const ideal = total / (TARGET_PLAY_S * 1000);
    let speed = speeds.reduce((best, s) => (Math.abs(Math.log(s / Math.max(1, ideal))) < Math.abs(Math.log(best / Math.max(1, ideal))) ? s : best), speeds[0]);
    $("speed").innerHTML = speeds.map((s) => `<option value="${s}" ${s === speed ? "selected" : ""}>${s}× speed</option>`).join("");
    $("speed").addEventListener("change", (e) => { speed = Number(e.target.value) || 1; });

    let pos = 0, playing = false, lastTs = 0;
    function stateAt(p) {
      if (!pts.length) return null;
      let i = 0;
      while (i < tl.length - 2 && tl[i + 1] <= p) i++;
      const a = pts[i], b = pts[Math.min(i + 1, pts.length - 1)];
      const span = tl[i + 1] - tl[i];
      const isGap = b.t - a.t > GAP_MS;
      const f = span > 0 && !isGap ? Math.min(1, Math.max(0, (p - tl[i]) / span)) : (p >= tl[i + 1] ? 1 : 0);
      const mix = (x, y) => (x == null ? y : y == null ? x : x + (y - x) * f);
      return {
        i, f,
        lat: isGap ? (f >= 1 ? b.lat : a.lat) : a.lat + (b.lat - a.lat) * f,
        lon: isGap ? (f >= 1 ? b.lon : a.lon) : a.lon + (b.lon - a.lon) * f,
        t: isGap ? (f >= 1 ? b.t : a.t) : a.t + (b.t - a.t) * f,
        alt: isGap ? (f >= 1 ? b.alt : a.alt) : mix(a.alt, b.alt),
        gs: f >= 0.5 ? b.gs : a.gs,
        track: f >= 0.5 ? b.track : a.track,
        sq: f >= 0.5 ? b.sq : a.sq,
        gap: isGap && f < 1 && p > tl[i]
      };
    }
    function show() {
      const s = stateAt(pos);
      const out = $("readout");
      if (!s) { out.textContent = ""; return; }
      dot.setLatLng([s.lat, s.lon]);
      const trail = pts.slice(0, s.i + 1).map((p) => [p.lat, p.lon]);
      if (!s.gap) trail.push([s.lat, s.lon]);
      done.setLatLngs(trail);
      const bits = [dayClock(s.t)];
      if (s.alt != null) bits.push(`${Math.round(s.alt).toLocaleString()} ft`);
      if (s.gs != null) bits.push(`${Math.round(s.gs)} kt`);
      if (s.track != null) bits.push(`hdg ${Math.round(s.track)}°`);
      if (s.sq) bits.push(`squawk ${s.sq}`);
      if (home) {
        const km = kmBetween(home.lat, home.lon, s.lat, s.lon);
        bits.push(`${(km * 0.621371).toFixed(1)} mi from you`);
      }
      out.textContent = (s.gap ? "⏭ left range · " : "") + bits.join(" · ");
      $("slider").value = total ? Math.round((pos / total) * 1000) : 0;
    }
    function setPlaying(on) {
      playing = on;
      $("play").textContent = on ? "⏸ Pause" : "▶ Play";
      if (on) {
        if (pos >= total) pos = 0;
        lastTs = 0;
        if (!rafId) rafId = requestAnimationFrame(tick);
      }
    }
    function tick(ts) {
      rafId = null;
      if (!root || !playing) return;
      if (lastTs) pos = Math.min(total, pos + (ts - lastTs) * speed);
      lastTs = ts;
      show();
      if (pos >= total) { setPlaying(false); return; }
      rafId = requestAnimationFrame(tick);
    }
    $("play").addEventListener("click", () => setPlaying(!playing));
    $("slider").addEventListener("input", (e) => {
      pos = (Number(e.target.value) / 1000) * total;
      lastTs = 0;
      show();
    });

    show();
    if (pts.length > 1) setPlaying(true);
  }

  window.HOSACReplay = { open, close };
})();
