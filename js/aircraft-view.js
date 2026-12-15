/* HOSAC — "view from the aircraft" for the full-screen aircraft card (Avioframe).
 *
 * A 3D satellite view placed where the aircraft is: its position, height and direction of travel.
 * Four looks: Forward (cockpit window), Left / Right (side windows) and Down (belly camera).
 * Drag on the view to look around; it drifts back to the chosen direction a few seconds later.
 *
 *  - Imagery: Esri World Imagery (satellite / aerial photos). Terrain heights: AWS open terrain tiles.
 *  - Engine: MapLibre GL JS, loaded the first time the card is opened (vendor/maplibre).
 *  - ADS-B gives position, height, track and speed, not pitch or bank. Between fixes (every few
 *    seconds) the aircraft is moved along its track at its ground speed, and the bank in turns is
 *    estimated from how fast the track is changing, so the view moves smoothly and leans in turns.
 *  - The imagery is daytime photography; after sunset the view is dimmed to suit the time of day.
 *
 * Aircraft: the plain view (the cockpit frames were taken off at Andrew's request, Dec 2026; the
 * drawings are still in aircraft-cockpit.js, unused for aircraft).
 * In turns, the side views tip down or up with the bank, as they would from a real side window.
 *
 * Ships (ships.js "Bridge view"): pass an object with _vessel: { cat, len, nav, ... } and the view
 * sits on the bridge instead: eye height from the ship's size, pointing along the bow (heading) while
 * moving along its course over the ground, Forward / Left / Right / Aft, a gentle roll and pitch
 * that grows with the wind and shrinks with the ship's size, and the bridge's own frame.
 * Below-sea-level terrain (the sea bed) is flattened to sea level, so the sea is a flat surface.
 *
 * Used by aircraft.js:  HOSAC_AircraftView.open(container, ac) · .update(ac, signalLost) · .close()
 */
(function () {
  "use strict";

  const MAPLIBRE_JS = "vendor/maplibre/maplibre-gl.js";
  const MAPLIBRE_CSS = "vendor/maplibre/maplibre-gl.css";
  const IMAGERY_TILES = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
  const IMAGERY_CREDIT = "Imagery © Esri, Maxar, Earthstar Geographics";
  const TERRAIN_TILES = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
  const TERRAIN_CREDIT = "Terrain: Mapzen / AWS Open Data";

  const FT_TO_M = 0.3048;
  const KT_TO_MS = 0.514444;
  const LOOK_RETURN_MS = 4000;    // after dragging, drift back to the chosen direction after this long
  const BLEND_MS = 1500;          // a new fix is blended in over this long instead of jumping
  const MAX_EXTRAPOLATE_S = 60;   // stop moving the aircraft on if no fix for this long
  const MIN_CLEARANCE_M = 25;     // keep the camera at least this far above the ground
  // Level of detail. pixelRatio: screen sharpness, capped for the tablet, and stepped down by itself
  // if the view gets slow (see frame()). terrainMaxZoom: 15 is the finest the terrain tiles go.
  // lod: optional MapLibre [zoom levels on screen, tile-count ratio]; left at MapLibre's default because
  // with 3D terrain it made no measurable difference.
  // photoTileSize: the satellite photos are 256 px; telling MapLibre they're smaller makes it use the
  // next, sharper zoom level (more tiles to download and draw).
  // Measured: 192 fetches about 1.7× the tiles of 256, with the near ground from the next zoom level.
  const DETAIL = Object.assign({ lod: null, pixelRatio: 2, terrainMaxZoom: 15, photoTileSize: 192 }, window.HOSAC_VIEW_DETAIL || {});
  const SLOW_FRAME_MS = 55;       // slower than this on average (below ~18 frames a second): step the sharpness down
  const PIXEL_RATIO_STEPS = [2, 1.6, 1.3];
  // High up, the nearest ground in view is miles away, so the extra-sharp photos only add downloads.
  // Above HIGH_UP_FT the standard 256 px photos are used (about 40% fewer tiles, so the view fills in
  // faster); back to the sharper set below LOW_DOWN_FT. The gap stops it flicking back and forth.
  const HIGH_UP_FT = 16000, LOW_DOWN_FT = 13000;

  // Pitch is MapLibre's: 0 = straight down, 90 = level with the horizon.
  const VIEWS_AIR = {
    forward: { label: "Forward", yaw: 0, pitch: 80, fov: 62, bank: true },
    left: { label: "Left", yaw: -90, pitch: 74, fov: 55, bank: false },
    right: { label: "Right", yaw: 90, pitch: 74, fov: 55, bank: false },
    down: { label: "Down", yaw: 0, pitch: 0, fov: 60, bank: false }
  };
  const VIEWS_SHIP = {
    forward: { label: "Forward", yaw: 0, pitch: 87, fov: 55, bank: true },
    left: { label: "Left", yaw: -90, pitch: 87, fov: 52, bank: false },
    right: { label: "Right", yaw: 90, pitch: 87, fov: 52, bank: false },
    aft: { label: "Aft", yaw: 180, pitch: 87, fov: 55, bank: false }
  };
  let VIEWS = VIEWS_AIR;
  let vesselMode = false;
  const VIEW_KEY = "hosac_ac_view_v1";
  const SHIP_VIEW_KEY = "hosac_ship_view_v1";
  const COCKPIT_KEY = "hosac_ac_cockpit_v1";

  let libPromise = null;
  let map = null;
  let mapReady = false;
  let root = null;          // our element inside the card's pane
  let host = null;          // the card's pane
  let rafId = 0;
  let running = false;
  let viewName = "forward";
  try { viewName = VIEWS[localStorage.getItem(VIEW_KEY)] ? localStorage.getItem(VIEW_KEY) : "forward"; } catch (_) {}
  let cockpitOn = true;
  try { cockpitOn = localStorage.getItem(COCKPIT_KEY) !== "off"; } catch (_) {}
  let cockpit = null;       // { kind, label, name } for the aircraft on show
  let cockpitDrawn = "";    // what's drawn now (kind|view|w|h), so it's only redrawn when needed
  let resizeObs = null;

  // Aircraft state
  let currentHex = null;
  let fix = null;           // { lat, lon, altM, onGround, gsMs, track, t } latest fix
  let geoOffsetFt = null;   // GPS height minus pressure height for this aircraft (see readAc)
  let blendFrom = null;     // { lat, lon, altM, track, t } where the camera was when the fix arrived
  let lastTrackSample = null; // { track, t } for turn-rate
  let bankDeg = 0;
  let rotDeg = 0;           // ships: rate of turn, degrees a minute
  let signalLost = false;

  // Your location (from HOSAC's location / GPS), shown as a marker in the view
  let homeMarker = null, homeEl = null, homeKey = "";

  // Look-around offsets from dragging
  let lookYaw = 0, lookPitch = 0, lookReleasedAt = 0, dragging = false;

  // ---------- small helpers ----------
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const norm360 = (d) => ((d % 360) + 360) % 360;
  const angDiff = (a, b) => ((b - a + 540) % 360) - 180; // shortest signed a -> b

  // Height of the bridge (eye level) above the water, from the ship's type and length.
  function bridgeHeightM(v) {
    const len = Number(v && v.len) || 0, cat = v && v.cat;
    if (cat === "leisure") return len > 25 ? 4 : 2.2;
    if (cat === "sar") return 3.6;
    if (cat === "beacon") return 1.2;
    if (["tug", "pilot", "fishing", "work", "service", "law"].includes(cat)) return len ? clamp(2.5 + len * 0.12, 3.5, 12) : 5;
    if (cat === "hsc") return len ? clamp(len * 0.15, 5, 12) : 7;
    if (!len) return cat === "passenger" || cat === "cargo" || cat === "tanker" ? 18 : 8;
    return clamp(3 + len * (cat === "passenger" ? 0.16 : 0.13), 5, 45);
  }
  // Roll and pitch at sea: bigger for small boats, scaled by today's wind; tiny when moored.
  function seaMotion(now) {
    const v = fix && fix.vessel;
    if (!v) return { roll: 0, pitch: 0 };
    const len = Number(v.len) || (v.cat === "cargo" || v.cat === "tanker" ? 150 : 25);
    let amp = len < 15 ? 3.2 : len < 40 ? 2 : len < 120 ? 0.9 : len < 250 ? 0.45 : 0.25;
    const w = window.latestWeatherData && window.latestWeatherData.current;
    const wind = Number(w && w.wind_speed_10m);
    amp *= Number.isFinite(wind) ? clamp(wind / 15, 0.35, 1.6) : 0.8;
    if (Number(v.nav) === 5 || Number(v.nav) === 1) amp *= 0.3; // moored or at anchor
    const period = clamp(4 + Math.sqrt(len) * 0.9, 5, 18);       // seconds per roll
    const t = now / 1000;
    return {
      roll: amp * Math.sin(t * 2 * Math.PI / period) + amp * 0.25 * Math.sin(t * 2 * Math.PI / (period * 0.37) + 1.3),
      pitch: amp * 0.35 * Math.sin(t * 2 * Math.PI / (period * 0.71) + 0.6)
    };
  }
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function movePoint(lat, lon, bearingDeg, distM) {
    const R = 6371008.8;
    const br = bearingDeg * Math.PI / 180;
    const la1 = lat * Math.PI / 180, lo1 = lon * Math.PI / 180, d = distM / R;
    const la2 = Math.asin(Math.sin(la1) * Math.cos(d) + Math.cos(la1) * Math.sin(d) * Math.cos(br));
    const lo2 = lo1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(la1), Math.cos(d) - Math.sin(la1) * Math.sin(la2));
    return { lat: la2 * 180 / Math.PI, lon: ((lo2 * 180 / Math.PI + 540) % 360) - 180 };
  }

  function homeLocation() {
    const loc = window.currentLocation;
    const lat = Number(loc && loc.lat), lon = Number(loc && loc.lon);
    if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon, name: String((loc && loc.name) || window.currentLocationName || "") };
    const la = Number(window.currentLat), lo = Number(window.currentLon);
    return Number.isFinite(la) && Number.isFinite(lo) ? { lat: la, lon: lo, name: "" } : null;
  }

  function bearingAndMiles(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
    const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
    const a = Math.sin((lat2 - lat1) * r / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
    return { bearing: norm360(Math.atan2(y, x) / r), miles: 3958.8 * 2 * Math.asin(Math.min(1, Math.sqrt(a))) };
  }
  const milesText = (m) => (m < 0.2 ? `${Math.round(m * 1760)} yd` : m < 10 ? `${m.toFixed(1)} mi` : `${Math.round(m)} mi`);

  // Sun height above the horizon in degrees (simple formula; good to a degree or so).
  function sunElevation(lat, lon, date) {
    const rad = Math.PI / 180;
    const d = date.getTime() / 86400000 - 10957.5; // days since J2000
    const g = (357.529 + 0.98560028 * d) * rad;
    const q = 280.459 + 0.98564736 * d;
    const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * rad;
    const e = (23.439 - 0.00000036 * d) * rad;
    const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
    const dec = Math.asin(Math.sin(e) * Math.sin(L));
    const gmst = norm360(280.46061837 + 360.98564736629 * d);
    const ha = (gmst + lon) * rad - ra;
    return Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha)) / rad;
  }

  // ---------- loading MapLibre ----------
  function loadLib() {
    if (window.maplibregl) return Promise.resolve(window.maplibregl);
    if (libPromise) return libPromise;
    libPromise = new Promise((resolve, reject) => {
      if (!document.querySelector(`link[href="${MAPLIBRE_CSS}"]`)) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = MAPLIBRE_CSS;
        document.head.appendChild(link);
      }
      const s = document.createElement("script");
      s.src = MAPLIBRE_JS;
      s.onload = () => (window.maplibregl ? resolve(window.maplibregl) : reject(new Error("MapLibre did not load")));
      s.onerror = () => reject(new Error("MapLibre did not load"));
      document.head.appendChild(s);
    }).catch((err) => { libPromise = null; throw err; });
    return libPromise;
  }

  // ---------- UI ----------
  function ensureStyles() {
    if (document.getElementById("hosac-acview-styles")) return;
    const st = document.createElement("style");
    st.id = "hosac-acview-styles";
    st.textContent = `
      .acv-root { position:absolute; inset:0; background:#0b1220; overflow:hidden; touch-action:none; }
      .acv-root .acv-map { position:absolute; inset:0; width:100%; height:100%; } /* beats maplibre-gl.css position:relative */
      .acv-map .maplibregl-ctrl-attrib { font-size:9px; background:rgba(15,23,42,.55); color:#cbd5e1; }
      .acv-map .maplibregl-ctrl-attrib a { color:#cbd5e1; }
      .acv-dim { position:absolute; inset:0; z-index:1; pointer-events:none; background:#020617; opacity:0; transition:opacity 1s; }
      .acv-cockpit, .acv-cockpit-live, .acv-cockpit-front { position:absolute; inset:0; z-index:2; pointer-events:none; }
      .acv-cockpit, .acv-cockpit-front { contain:strict; will-change:transform; filter:brightness(calc(1 - .72 * var(--cp-night, 0))); }
      .acv-cockpit-live { contain:strict; }
      .acv-cockpit svg, .acv-cockpit-live svg, .acv-cockpit-front svg { display:block; width:100%; height:100%; }
      .acv-cockpit-live [data-cp-att], .acv-cockpit-live [data-cp-rose], .acv-cockpit-live [data-cp-needle], .acv-cockpit-live [data-cp-bank] { transition:transform 1.4s ease-out; }
      .acv-cockpit-live .cp-refl { opacity:calc(.05 + .32 * var(--cp-night, 0)); }
      .acv-root .maplibregl-marker { z-index:3; } /* your location stays in front of the cockpit */
      .acv-views { position:absolute; top:10px; left:50%; transform:translateX(-50%); display:flex; gap:6px; z-index:4; }
      .acv-views button { min-height:40px; min-width:72px; padding:6px 14px; border-radius:999px; border:2px solid rgba(248,250,252,.45);
        background:rgba(15,23,42,.72); color:#f8fafc; font:700 14px/1 system-ui,-apple-system,sans-serif; cursor:pointer; touch-action:manipulation; }
      .acv-views button.on { background:#ea580c; border-color:#fdba74; }
      .acv-views button.acv-cp { margin-left:8px; }
      .acv-views button.acv-cp.on { background:#0f766e; border-color:#5eead4; }
      .acv-hud { position:absolute; left:10px; bottom:26px; z-index:4; display:flex; gap:8px; pointer-events:none; }
      .acv-hud div { background:rgba(15,23,42,.72); color:#f8fafc; border-radius:8px; padding:5px 9px; font:700 13px/1.15 ui-monospace,Menlo,Consolas,monospace; }
      .acv-hud small { display:block; font:600 9px/1 system-ui,sans-serif; letter-spacing:.08em; color:#94a3b8; margin-bottom:2px; }
      .acv-msg { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; text-align:center; padding:20px;
        color:#cbd5e1; font:600 14px/1.4 system-ui,sans-serif; z-index:4; pointer-events:none; }
      .acv-lost { position:absolute; top:58px; left:50%; transform:translateX(-50%); z-index:4; background:rgba(127,29,29,.85); color:#fee2e2;
        border-radius:6px; padding:4px 10px; font:700 12px/1.2 system-ui,sans-serif; display:none; }
      .acv-reticle { position:absolute; left:50%; top:50%; width:22px; height:22px; margin:-11px 0 0 -11px; z-index:2; pointer-events:none;
        border:2px solid rgba(250,204,21,.85); border-radius:50%; display:none; }
      .acv-home { display:flex; flex-direction:column; align-items:center; pointer-events:none; filter:drop-shadow(0 2px 6px rgba(0,0,0,.6)); }
      .acv-home .lbl { margin-bottom:5px; background:#f97316; color:#fff; border:2px solid #fff; border-radius:8px; padding:4px 10px; font:800 16px/1.15 system-ui,sans-serif; white-space:nowrap; letter-spacing:.01em; }
      .acv-home .stem { width:4px; height:40px; background:linear-gradient(#fff, rgba(255,255,255,.15)); border-radius:2px; }
      .acv-home .pin { width:28px; height:28px; border-radius:50%; background:#f97316; border:4px solid #fff; animation:acvPulse 1.6s infinite; }
      @keyframes acvPulse { 0% { box-shadow:0 0 0 0 rgba(249,115,22,.85); } 70% { box-shadow:0 0 0 26px rgba(249,115,22,0); } 100% { box-shadow:0 0 0 0 rgba(249,115,22,0); } }
      .acv-edge { position:absolute; z-index:4; display:none; align-items:center; gap:8px; transform:translate(-50%,-50%); pointer-events:none;
        background:#f97316; color:#fff; border:2px solid #fff; border-radius:999px; padding:6px 14px 6px 8px; font:800 16px/1.15 system-ui,sans-serif; white-space:nowrap;
        box-shadow:0 3px 10px rgba(0,0,0,.55); animation:acvEdgePulse 1.6s infinite; }
      .acv-edge .arr { display:inline-block; width:0; height:0; border-left:11px solid transparent; border-right:11px solid transparent; border-bottom:18px solid #fff; }
      @keyframes acvEdgePulse { 0%,100% { box-shadow:0 3px 10px rgba(0,0,0,.55), 0 0 0 0 rgba(249,115,22,.7); } 60% { box-shadow:0 3px 10px rgba(0,0,0,.55), 0 0 0 12px rgba(249,115,22,0); } }
      .acv-reticle::after { content:""; position:absolute; left:50%; top:50%; width:4px; height:4px; margin:-2px 0 0 -2px; background:rgba(250,204,21,.95); border-radius:50%; }
    `;
    document.head.appendChild(st);
  }

  function buildUi(container) {
    ensureStyles();
    host = container;
    root = document.createElement("div");
    root.className = "acv-root";
    root.innerHTML = `
      <div class="acv-map"></div>
      <div class="acv-dim"></div>
      <div class="acv-cockpit"></div>
      <div class="acv-cockpit-live"></div>
      <div class="acv-cockpit-front"></div>
      <div class="acv-reticle"></div>
      <div class="acv-msg">${vesselMode ? "Loading the view from the bridge…" : "Loading view from the aircraft…"}</div>
      <div class="acv-views" role="group" aria-label="View direction">
        ${Object.entries(VIEWS).map(([k, v]) => `<button type="button" data-acv-view="${k}">${esc(v.label)}</button>`).join("")}
        ${vesselMode ? `<button type="button" class="acv-cp" data-acv-cockpit aria-pressed="true" title="Show the bridge">Bridge</button>` : ""}
      </div>
      <div class="acv-lost">SIGNAL LOST — position estimated</div>
      <div class="acv-edge"><span class="arr"></span><span class="txt">You</span></div>
      <div class="acv-hud">
        <div><small>${vesselMode ? "SPEED" : "ALT"}</small><span data-acv="alt">—</span></div>
        <div><small>${vesselMode ? "COURSE" : "GS"}</small><span data-acv="gs">—</span></div>
        <div><small>HDG</small><span data-acv="hdg">—</span></div>
        <div data-acv-typebox style="display:none"><small>TYPE</small><span data-acv="type">—</span></div>
      </div>`;
    container.appendChild(root);
    root.querySelectorAll("[data-acv-view]").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        setView(b.getAttribute("data-acv-view"));
      });
    });
    const cpBtn = root.querySelector("[data-acv-cockpit]");
    if (cpBtn) cpBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cockpitOn = !cockpitOn;
      try { localStorage.setItem(COCKPIT_KEY, cockpitOn ? "on" : "off"); } catch (_) {}
      syncViewButtons();
      drawCockpit();
    });
    syncViewButtons();
    bindLook();
    if (window.ResizeObserver) {
      resizeObs = new ResizeObserver(() => drawCockpit());
      resizeObs.observe(root);
    }
  }

  // ---------- cockpit frame ----------
  function drawCockpit() {
    if (!root) return;
    const box = root.querySelector(".acv-cockpit");
    if (!box) return;
    const w = root.clientWidth, h = root.clientHeight;
    const want = cockpitOn && cockpit && cockpit.kind && window.HOSAC_Cockpit && w > 50 && h > 50 ? `${cockpit.kind}|${cockpit.sub || ""}|${viewName}|${w}|${h}` : "";
    if (want === cockpitDrawn) return;
    cockpitDrawn = want;
    let out = { frame: "", live: "", front: "" };
    if (want) { try { out = window.HOSAC_Cockpit.svg(cockpit.kind, viewName, w, h, cockpit.sub); } catch (err) { console.warn("aircraft view: cockpit", err); } }
    box.innerHTML = out.frame || "";
    const lv = root.querySelector(".acv-cockpit-live");
    if (lv) lv.innerHTML = out.live || "";
    const fr = root.querySelector(".acv-cockpit-front");
    if (fr) fr.innerHTML = out.front || "";
    pushLive();
  }

  // Screens, needles and HUD follow the aircraft. Pitch is estimated from the climb rate.
  function pushLive() {
    const lv = root && root.querySelector(".acv-cockpit-live");
    if (!lv || !lv.firstChild || !fix || !window.HOSAC_Cockpit) return;
    let pitch = 0;
    if (!fix.onGround && fix.gsKt > 30) {
      pitch = Math.atan(((fix.vs || 0) * 0.00508) / (fix.gsKt * KT_TO_MS)) * 180 / Math.PI + 2;
      pitch = clamp(pitch, -15, 20);
    }
    try {
      window.HOSAC_Cockpit.live(lv, fix.vessel
        ? { gs: fix.gsKt, hdg: fix.track, cog: fix.course, rot: rotDeg, bank: 0, pitch: 0 }
        : { alt: fix.altFt, gs: fix.gsKt, hdg: fix.track, vs: fix.vs, bank: bankDeg, pitch, onGround: fix.onGround });
    } catch (err) { console.warn("aircraft view: cockpit instruments", err); }
  }

  function setCockpitType(ac) {
    if (!vesselMode) { cockpit = null; return; } // aircraft: no cockpit frame
    const next = window.HOSAC_Cockpit ? window.HOSAC_Cockpit.classify(ac) : null;
    if (!next) return;
    if (cockpit && cockpit.kind === next.kind && cockpit.sub === next.sub && cockpit.label === next.label) return;
    cockpit = next;
    const box = root && root.querySelector("[data-acv-typebox]");
    const t = root && root.querySelector('[data-acv="type"]');
    if (t) t.textContent = cockpit.label;
    if (box) { box.style.display = ""; box.title = cockpit.name || ""; }
    drawCockpit();
  }

  function syncViewButtons() {
    if (!root) return;
    root.querySelectorAll("[data-acv-view]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-acv-view") === viewName));
    const cp = root.querySelector("[data-acv-cockpit]");
    if (cp) { cp.classList.toggle("on", cockpitOn); cp.setAttribute("aria-pressed", String(cockpitOn)); }
    const ret = root.querySelector(".acv-reticle");
    if (ret) ret.style.display = viewName === "down" ? "block" : "none";
  }

  function setView(name) {
    if (!VIEWS[name]) return;
    viewName = name;
    lookYaw = 0; lookPitch = 0;
    try { localStorage.setItem(vesselMode ? SHIP_VIEW_KEY : VIEW_KEY, name); } catch (_) {}
    syncViewButtons();
    drawCockpit();
    if (map) map.setVerticalFieldOfView(VIEWS[name].fov);
  }

  function showMsg(text) {
    const m = root && root.querySelector(".acv-msg");
    if (!m) return;
    m.textContent = text || "";
    m.style.display = text ? "flex" : "none";
  }

  // Drag to look around (one finger / mouse). Drifts back after LOOK_RETURN_MS.
  function bindLook() {
    let last = null;
    root.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".acv-views")) return;
      dragging = true;
      last = { x: e.clientX, y: e.clientY };
      try { root.setPointerCapture(e.pointerId); } catch (_) {}
    });
    root.addEventListener("pointermove", (e) => {
      if (!dragging || !last) return;
      const w = Math.max(200, root.clientWidth);
      const degPerPx = (VIEWS[viewName].fov * (root.clientWidth / Math.max(1, root.clientHeight))) / w;
      lookYaw = clamp(lookYaw - (e.clientX - last.x) * degPerPx, -180, 180);
      lookPitch = clamp(lookPitch + (e.clientY - last.y) * degPerPx, -80, 60);
      last = { x: e.clientX, y: e.clientY };
    });
    const end = () => { if (dragging) { dragging = false; last = null; lookReleasedAt = performance.now(); } };
    root.addEventListener("pointerup", end);
    root.addEventListener("pointercancel", end);
  }

  // ---------- map ----------
  // The terrain tiles include the sea bed (below 0 m), which makes the sea dip away like a bowl when
  // seen from low down. This tile loader flattens anything below sea level to 0 m.
  let demProtocolOk = false;
  function registerSeaLevelDem(maplibregl) {
    if (demProtocolOk || !maplibregl.addProtocol || typeof createImageBitmap !== "function") return;
    try {
      maplibregl.addProtocol("hzsea", async (params, abortController) => {
        const res = await fetch(params.url.replace("hzsea://", "https://"), { signal: abortController.signal });
        if (!res.ok) throw new Error(`terrain tile ${res.status}`);
        const bmp = await createImageBitmap(await res.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
        const c = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(bmp.width, bmp.height) : Object.assign(document.createElement("canvas"), { width: bmp.width, height: bmp.height });
        const ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0);
        const img = ctx.getImageData(0, 0, bmp.width, bmp.height), d = img.data;
        // Terrarium: height = R * 256 + G + B / 256 - 32768. Below 32768 (R < 128) is below sea level.
        for (let i = 0; i < d.length; i += 4) if (d[i] < 128) { d[i] = 128; d[i + 1] = 0; d[i + 2] = 0; }
        ctx.putImageData(img, 0, 0);
        const blob = c.convertToBlob ? await c.convertToBlob({ type: "image/png" }) : await new Promise((r) => c.toBlob(r, "image/png"));
        return { data: await blob.arrayBuffer() };
      });
      demProtocolOk = true;
    } catch (err) { console.warn("aircraft view: sea-level terrain", err); }
  }

  async function ensureMap(lat, lon) {
    if (map) return map;
    const maplibregl = await loadLib();
    registerSeaLevelDem(maplibregl);
    const el = root.querySelector(".acv-map");
    map = new maplibregl.Map({
      container: el,
      interactive: false,
      attributionControl: { compact: true },
      maxPitch: 179,
      // The camera height is set every frame from the aircraft's own altitude. Without this, MapLibre
      // re-sets it from the ground height at the point the view looks at (tens of km ahead) every time
      // a terrain tile loads, which shifts the camera: that was the "wobble" while the view filled in.
      centerClampedToGround: false,
      minZoom: 0,
      maxZoom: 19,
      // Sharper than standard, a little below full screen resolution to keep the tablet smooth.
      pixelRatio: Math.min(window.devicePixelRatio || 1, DETAIL.pixelRatio),
      maxTileCacheSize: 600,
      fadeDuration: 0,
      center: [lon, lat],
      zoom: 11,
      style: {
        version: 8,
        sources: {
          imagery: { type: "raster", tiles: [IMAGERY_TILES], tileSize: DETAIL.photoTileSize, maxzoom: 19, attribution: IMAGERY_CREDIT },
          imageryHigh: { type: "raster", tiles: [IMAGERY_TILES], tileSize: 256, maxzoom: 19, attribution: IMAGERY_CREDIT },
          terrain: { type: "raster-dem", tiles: [demProtocolOk ? TERRAIN_TILES.replace("https://", "hzsea://") : TERRAIN_TILES], tileSize: 256, maxzoom: DETAIL.terrainMaxZoom, encoding: "terrarium", attribution: TERRAIN_CREDIT }
        },
        layers: [
          { id: "bg", type: "background", paint: { "background-color": "#1e293b" } },
          { id: "imagery", type: "raster", source: "imagery", paint: { "raster-fade-duration": 200, "raster-contrast": 0.08, "raster-saturation": 0.12 } },
          // A hidden layer's photos aren't downloaded, so only one set loads at a time.
          { id: "imageryHigh", type: "raster", source: "imageryHigh", layout: { visibility: "none" }, paint: { "raster-fade-duration": 200, "raster-contrast": 0.08, "raster-saturation": 0.12 } }
        ],
        terrain: { source: "terrain", exaggeration: 1 },
        sky: {
          "sky-color": "#5b9bd5",
          "horizon-color": "#dbe8f5",
          "fog-color": "#c9d9ea",
          "sky-horizon-blend": 0.6,
          "horizon-fog-blend": 0.7,
          "fog-ground-blend": 0.6, // haze starts a little nearer, softening the coarser tiles towards the horizon
          "atmosphere-blend": 0.8
        }
      }
    });
    map.setVerticalFieldOfView(VIEWS[viewName].fov);
    if (DETAIL.lod && map.setSourceTileLodParams) { try { map.setSourceTileLodParams(DETAIL.lod[0], DETAIL.lod[1]); } catch (_) {} }
    map.on("load", () => { mapReady = true; showMsg(""); });
    map.on("error", (e) => {
      // Missing tiles at the edge of coverage are normal; only report if nothing has loaded.
      if (!mapReady) showMsg("The satellite view couldn't load. Check the internet connection.");
      if (window.console && e && e.error) console.debug("aircraft view:", e.error.message || e.error);
    });
    return map;
  }

  // ---------- aircraft position ----------
  function readAc(ac) {
    const lat = Number(ac && ac.lat), lon = Number(ac && ac.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    if (ac._vessel) {
      const v = ac._vessel;
      const sog = Number(ac.sog), hdg = Number(ac.hdg), cog = Number(ac.cog);
      const okA = (a) => Number.isFinite(a) && a >= 0 && a < 360;
      const moving = Number.isFinite(sog) && sog >= 0.5;
      const seen = Number(ac.seen_pos);
      return {
        lat, lon, onGround: false, vessel: v,
        altM: bridgeHeightM(v), altFt: null, vs: 0,
        gsMs: moving ? sog * KT_TO_MS : 0, gsKt: Number.isFinite(sog) ? sog : null,
        // The camera points along the bow; the ship moves along its course over the ground.
        track: okA(hdg) ? hdg : okA(cog) ? cog : null,
        course: okA(cog) ? cog : okA(hdg) ? hdg : null,
        t: performance.now() - (Number.isFinite(seen) ? clamp(seen, 0, 120) * 1000 : 0)
      };
    }
    const onGround = ac.alt_baro === "ground";
    // The two feeds don't always both send GPS height (alt_geom). High up it can differ from pressure
    // height by several hundred feet, so switching between them made the view bob up and down.
    // Remember the difference when both arrive and use pressure height + that difference otherwise.
    const geomFt = Number(ac.alt_geom), baroFt = Number(ac.alt_baro);
    if (Number.isFinite(geomFt) && Number.isFinite(baroFt)) {
      geoOffsetFt = geoOffsetFt == null ? geomFt - baroFt : geoOffsetFt * 0.7 + (geomFt - baroFt) * 0.3;
    }
    let altFt = Number.isFinite(baroFt) ? baroFt + (geoOffsetFt || 0) : geomFt;
    const gs = Number(ac.gs);
    const track = Number.isFinite(Number(ac.track)) ? Number(ac.track) : (Number.isFinite(Number(ac.true_heading)) ? Number(ac.true_heading) : null);
    const seen = Number(ac.seen_pos);
    return {
      lat, lon, onGround,
      altM: onGround ? null : (Number.isFinite(altFt) ? altFt * FT_TO_M : null),
      altFt: onGround ? 0 : (Number.isFinite(Number(ac.alt_baro)) ? Number(ac.alt_baro) : (Number.isFinite(altFt) ? altFt : null)),
      gsMs: Number.isFinite(gs) ? gs * KT_TO_MS : 0,
      gsKt: Number.isFinite(gs) ? gs : null,
      vs: Number.isFinite(Number(ac.baro_rate)) ? Number(ac.baro_rate) : (Number.isFinite(Number(ac.geom_rate)) ? Number(ac.geom_rate) : 0),
      track,
      // When this position was actually measured (seen_pos = seconds ago at fetch time).
      t: performance.now() - (Number.isFinite(seen) ? clamp(seen, 0, 30) * 1000 : 0)
    };
  }

  // Where the aircraft is now, moved on from the last fix along its track.
  function predicted(now) {
    if (!fix) return null;
    const dt = clamp((now - fix.t) / 1000, 0, fix.vessel ? 180 : MAX_EXTRAPOLATE_S);
    const track = fix.track == null ? 0 : fix.track;
    const moveDir = fix.course != null ? fix.course : track;
    const p = fix.gsMs > (fix.vessel ? 0.2 : 1) ? movePoint(fix.lat, fix.lon, moveDir, fix.gsMs * dt) : { lat: fix.lat, lon: fix.lon };
    return { lat: p.lat, lon: p.lon, altM: fix.altM, track };
  }

  function cameraState(now) {
    const p = predicted(now);
    if (!p) return null;
    if (!blendFrom) return p;
    const k = clamp((now - blendFrom.t) / BLEND_MS, 0, 1);
    const e = k * k * (3 - 2 * k); // smooth step
    if (k >= 1) { blendFrom = null; return p; }
    return {
      lat: blendFrom.lat + (p.lat - blendFrom.lat) * e,
      lon: blendFrom.lon + (p.lon - blendFrom.lon) * e,
      altM: blendFrom.altM == null || p.altM == null ? p.altM : blendFrom.altM + (p.altM - blendFrom.altM) * e,
      track: norm360(blendFrom.track + angDiff(blendFrom.track, p.track) * e)
    };
  }

  // ---------- render loop ----------
  // If the tablet can't keep up, make the picture a little less sharp rather than jerky.
  let frameAvg = 1000 / 30, speedCheckAt = 0, prStep = 0;
  function watchSpeed(dt, now) {
    if (dt > 500) return; // a pause (tab hidden, card just opened), not slowness
    frameAvg = frameAvg * 0.95 + dt * 0.05;
    if (!speedCheckAt) speedCheckAt = now + 8000;
    if (now < speedCheckAt) return;
    speedCheckAt = now + 6000;
    const cap = Math.min(window.devicePixelRatio || 1, DETAIL.pixelRatio);
    if (frameAvg > SLOW_FRAME_MS && prStep < PIXEL_RATIO_STEPS.length - 1 && map && map.setPixelRatio) {
      prStep++;
      const pr = Math.min(cap, PIXEL_RATIO_STEPS[prStep]);
      try { map.setPixelRatio(pr); console.info(`aircraft view: running slowly (${Math.round(frameAvg)} ms a frame), sharpness ${pr}`); } catch (_) {}
    }
  }
  let highDetail = false; // true: the standard (high-altitude) photo set is showing
  function setDetailForAltitude(ft) {
    if (!map || !Number.isFinite(ft)) return;
    const want = highDetail ? ft > LOW_DOWN_FT : ft > HIGH_UP_FT;
    if (want === highDetail) return;
    highDetail = want;
    try {
      map.setLayoutProperty("imageryHigh", "visibility", want ? "visible" : "none");
      map.setLayoutProperty("imagery", "visibility", want ? "none" : "visible");
    } catch (_) {}
  }
  let lastDimCheck = 0;
  let lastDraw = 0;
  const FRAME_MS = 1000 / 30; // 30 frames a second is smooth enough and halves the work for the tablet
  function frame(now) {
    if (!running) return;
    rafId = requestAnimationFrame(frame);
    if (!map || !mapReady) return;
    if (now - lastDraw < FRAME_MS - 2) return;
    watchSpeed(now - lastDraw, now);
    lastDraw = now;
    const cam = cameraState(now);
    if (!cam) return;

    // Height: GPS height if known, else pressure height; never below the ground.
    const ground = map.queryTerrainElevation ? (map.queryTerrainElevation([cam.lon, cam.lat]) || 0) : 0;
    let alt = cam.altM == null ? ground + (fix && fix.onGround ? 3 : 300) : cam.altM;
    if (fix && fix.onGround && !fix.vessel) {
      // On the ground (often a rooftop helipad, which the terrain model doesn't have): look over the
      // terrain close by instead of from inside a slope, which shows as a wall of stretched streaks.
      let near = ground;
      for (const b of [0, 90, 180, 270]) {
        const q = movePoint(cam.lat, cam.lon, norm360((cam.track || 0) + b), 80);
        near = Math.max(near, map.queryTerrainElevation([q.lon, q.lat]) || 0);
      }
      alt = Math.max(ground + 8, near + 4);
    }
    setDetailForAltitude(fix && !fix.vessel && !fix.onGround ? fix.altFt : 0);
    // Ships: eye height above the sea (0 m); never inside a quay or a mudbank.
    if (fix && fix.vessel) alt = Math.max(alt, ground + 1.5);
    else alt = Math.max(alt, ground + (fix && fix.onGround ? 3 : MIN_CLEARANCE_M));

    // Let a drag drift back.
    if (!dragging && (lookYaw || lookPitch) && now - lookReleasedAt > LOOK_RETURN_MS) {
      lookYaw *= 0.92; lookPitch *= 0.92;
      if (Math.abs(lookYaw) < 0.2 && Math.abs(lookPitch) < 0.2) { lookYaw = 0; lookPitch = 0; }
    }

    const v = VIEWS[viewName];
    const bearing = norm360(cam.track + v.yaw + lookYaw);
    // Side windows tip with the bank: a left turn drops the left window towards the ground.
    const sideBank = viewName === "left" ? bankDeg : viewName === "right" ? -bankDeg : 0;
    let pitch = clamp(v.pitch + lookPitch + sideBank, 0, 100);
    let roll = v.bank ? -bankDeg : 0;
    if (fix && fix.vessel) {
      // Looking ahead you feel the roll as a tilt and the pitch as up/down; to the side, the other way round.
      const m = seaMotion(now);
      if (viewName === "forward") { roll += m.roll; pitch += m.pitch; }
      else if (viewName === "aft") { roll -= m.roll; pitch -= m.pitch; }
      else if (viewName === "left") { pitch += m.roll; roll -= m.pitch; }
      else { pitch -= m.roll; roll += m.pitch; }
      pitch = clamp(pitch, 0, 100);
    }
    try {
      const opts = map.calculateCameraOptionsFromCameraLngLatAltRotation([cam.lon, cam.lat], alt, bearing, pitch, roll);
      map.jumpTo(opts);
    } catch (_) { /* a camera position MapLibre can't make (e.g. far below sea level): skip this frame */ }

    try { updateHome(cam, bearing, pitch, now); } catch (err) {
      if (!updateHome.warned) { updateHome.warned = true; console.warn("aircraft view: location marker", err); }
    }

    if (now - lastDimCheck > 30000) {
      lastDimCheck = now;
      const el = root.querySelector(".acv-dim");
      const sun = sunElevation(cam.lat, cam.lon, new Date());
      // Full brightness above 6°, darkest (75%) once the sun is 12° below the horizon.
      const night = clamp((6 - sun) / 18, 0, 1);
      if (el) el.style.opacity = String(night * 0.75);
      root.style.setProperty("--cp-night", night.toFixed(2));
    }
  }

  // Marker on your location, plus an arrow at the edge of the view when you're out of shot.
  let lastHomeText = 0;
  function updateHome(cam, camBearing, camPitch, now) {
    const home = homeLocation();
    const edge = root.querySelector(".acv-edge");
    if (!home) {
      if (homeMarker) { homeMarker.remove(); homeMarker = null; }
      if (edge) edge.style.display = "none";
      return;
    }
    const key = `${home.lat.toFixed(5)},${home.lon.toFixed(5)}`;
    if (!homeMarker) {
      homeEl = document.createElement("div");
      homeEl.className = "acv-home";
      homeEl.innerHTML = '<span class="lbl">You</span><span class="stem"></span><span class="pin"></span>';
      // The marker sits on the ground (MapLibre places it on the terrain).
      // opacityWhenCovered: MapLibre normally fades a marker it thinks is behind a hill; at the low
      // angles of a view from an aircraft it often decides that wrongly, so keep it fully visible.
      homeMarker = new window.maplibregl.Marker({ element: homeEl, anchor: "bottom", pitchAlignment: "viewport", rotationAlignment: "viewport", opacity: "1", opacityWhenCovered: "1" })
        .setLngLat([home.lon, home.lat]).addTo(map);
      homeKey = key;
    } else if (key !== homeKey) {
      homeMarker.setLngLat([home.lon, home.lat]);
      homeKey = key;
    }

    const bm = bearingAndMiles(cam.lat, cam.lon, home.lat, home.lon);
    if (now - lastHomeText > 1000) {
      lastHomeText = now;
      const label = `You · ${milesText(bm.miles)}`;
      const lbl = homeEl.querySelector(".lbl");
      if (lbl && lbl.textContent !== label) lbl.textContent = label;
      const txt = edge && edge.querySelector(".txt");
      if (txt && txt.textContent !== label) txt.textContent = label;
    }

    // Is the spot in shot? Off to the side or behind the camera, show the edge arrow instead.
    const w = root.clientWidth, h = root.clientHeight;
    const rel = angDiff(camBearing, bm.bearing); // -180..180, 0 = straight ahead
    let inShot = false;
    try {
      const pt = map.project([home.lon, home.lat]);
      const hFov = VIEWS[viewName].fov * (w / Math.max(1, h));
      const ahead = camPitch < 30 || Math.abs(rel) < hFov / 2 + 5; // looking down: anything projected on screen counts
      inShot = ahead && pt.x >= 0 && pt.x <= w && pt.y >= 0 && pt.y <= h;
    } catch (_) {}
    homeEl.style.visibility = inShot ? "visible" : "hidden";
    if (!edge) return;
    if (inShot) { edge.style.display = "none"; return; }
    // Put the arrow on the edge of the view in the direction of your location.
    const a = rel * Math.PI / 180;
    const dx = Math.sin(a), dy = -Math.cos(a);
    // Keep clear of the view buttons at the top and the readouts at the bottom.
    const mx = w / 2 - 95, my = dy < 0 ? h / 2 - 84 : h / 2 - 80;
    const k = Math.min(mx / Math.max(1e-6, Math.abs(dx)), my / Math.max(1e-6, Math.abs(dy)));
    edge.style.left = `${w / 2 + dx * k}px`;
    edge.style.top = `${h / 2 + dy * k}px`;
    edge.querySelector(".arr").style.transform = `rotate(${rel}deg)`;
    edge.style.display = "flex";
  }

  function updateHud(f) {
    if (!root || !f) return;
    const set = (k, v) => { const el = root.querySelector(`[data-acv="${k}"]`); if (el) el.textContent = v; };
    if (f.vessel) {
      set("alt", f.gsKt != null ? `${f.gsKt.toFixed(1)} kn` : "—");
      set("gs", f.course != null ? `${String(Math.round(norm360(f.course))).padStart(3, "0")}°` : "—");
    } else {
      set("alt", f.onGround ? "GND" : (f.altFt != null ? `${Math.round(f.altFt).toLocaleString()} ft` : "—"));
      set("gs", f.gsKt != null ? `${Math.round(f.gsKt)} kt` : "—");
    }
    set("hdg", f.track != null ? `${String(Math.round(norm360(f.track))).padStart(3, "0")}°` : "—");
  }

  // ---------- public API ----------
  async function open(container, ac) {
    if (!container) return;
    const wantVessel = Boolean(ac && ac._vessel);
    const modeChanged = wantVessel !== vesselMode;
    if (modeChanged) {
      vesselMode = wantVessel;
      VIEWS = vesselMode ? VIEWS_SHIP : VIEWS_AIR;
      let saved = null;
      try { saved = localStorage.getItem(vesselMode ? SHIP_VIEW_KEY : VIEW_KEY); } catch (_) {}
      viewName = VIEWS[saved] ? saved : "forward";
    }
    if (!root || modeChanged || host !== container || !container.contains(root)) {
      if (root && root.parentNode) root.parentNode.removeChild(root);
      if (map) { try { map.remove(); } catch (_) {} map = null; mapReady = false; }
      homeMarker = null; homeEl = null; homeKey = "";
      if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
      cockpit = null; cockpitDrawn = "";
      buildUi(container);
    }
    const hex = String((ac && (ac.hex || ac.r || ac.flight)) || "").trim().toLowerCase();
    if (hex !== currentHex) {
      currentHex = hex;
      fix = null; blendFrom = null; lastTrackSample = null; bankDeg = 0; rotDeg = 0; geoOffsetFt = null;
      lookYaw = 0; lookPitch = 0;
    }
    update(ac, false);
    drawCockpit();
    if (!fix) { showMsg(vesselMode ? "No position for this ship yet." : "No position for this aircraft yet."); }
    running = true;
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(frame);
    try {
      await ensureMap(fix ? fix.lat : 51.7, fix ? fix.lon : -2.5);
      if (map) setTimeout(() => map && map.resize(), 80);
    } catch (err) {
      showMsg("The 3D view couldn't start on this device.");
    }
  }

  function update(ac, lost) {
    signalLost = Boolean(lost);
    const lostEl = root && root.querySelector(".acv-lost");
    if (lostEl) lostEl.style.display = signalLost ? "block" : "none";
    if (ac) setCockpitType(ac); // the type can arrive late (looked up after the card opens)
    const f = readAc(ac);
    if (!f) return;
    updateHud(f);
    // Same fix as before (the card is refreshed more often than new positions arrive).
    if (fix && f.lat === fix.lat && f.lon === fix.lon && f.altM === fix.altM && f.track === fix.track && f.course === fix.course) return;
    // Older than the position already in use (the other feed was slower): it would pull the view back.
    if (fix && !f.vessel && f.t < fix.t - 250) return;
    const now = performance.now();
    if (fix) {
      const cur = cameraState(now);
      if (cur) blendFrom = { lat: cur.lat, lon: cur.lon, altM: cur.altM, track: cur.track, t: now };
    }
    if (f.track == null) f.track = fix ? fix.track : 0;

    if (f.vessel) {
      // Ships: rate of turn (degrees a minute) for the bridge instruments; no banking.
      if (lastTrackSample && f.track != null) {
        const dt = (f.t - lastTrackSample.t) / 1000;
        if (dt > 1 && dt < 600) rotDeg = rotDeg * 0.5 + clamp(angDiff(lastTrackSample.track, f.track) / dt * 60, -60, 60) * 0.5;
      }
      bankDeg = 0;
    } else
    // Bank from turn rate: tan(bank) = v * turnRate / g. Smoothed, limited to ±35°.
    if (lastTrackSample && f.track != null && f.gsMs > 20) {
      const dt = (f.t - lastTrackSample.t) / 1000;
      if (dt > 0.5 && dt < 30) {
        const rate = angDiff(lastTrackSample.track, f.track) / dt * Math.PI / 180; // rad/s
        const target = clamp(Math.atan(f.gsMs * rate / 9.81) * 180 / Math.PI, -35, 35);
        bankDeg = bankDeg * 0.5 + target * 0.5;
      }
    } else if (f.gsMs <= 20) {
      bankDeg = 0;
    }
    lastTrackSample = { track: f.track, t: f.t };
    fix = f;
    pushLive();
    if (mapReady) showMsg("");
  }

  function close() {
    running = false;
    cancelAnimationFrame(rafId);
    dragging = false;
  }

  window.HOSAC_AircraftView = { open, update, close, setView, _map: () => map }; // _map: for checks only
})();
