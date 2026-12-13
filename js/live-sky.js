/* HOSAC Live Sky
 * A real-time sky view drawn by HOSAC itself (no iframe), so it can:
 *   - follow the tablet's motion sensors ("point at the sky" mode), or be dragged ("chart" mode)
 *   - "window" mode: the tablet stands still facing one direction and shows that part of the sky
 *     live (stars rising and setting, satellites and aircraft crossing), with crossing alerts and time-lapse
 *   - stay in sync with the real time continuously
 *   - show HOSAC's own aircraft at their true position in the sky
 *   - show the ISS and the brightest satellites, with predicted visible passes
 * Positions: astronomy-engine (Sun, Moon, planets, Earth rotation) + d3-celestial star catalogue.
 * Satellites: CelesTrak orbit data (TLEs, "visual" group) propagated with satellite.js (SGP4).
 * Coordinate frame throughout: ENU unit vectors (x = East, y = North, z = Up).
 */
(function () {
  "use strict";

  const A = window.Astronomy;
  const DATA = window.HOSAC_SKY_DATA;
  if (!A || !DATA) {
    console.warn("Live Sky: astronomy-engine or sky data missing");
    return;
  }

  const DEG = Math.PI / 180;
  const PREFS_KEY = "hosac_livesky_prefs_v1";
  const SKY_RECALC_MS = 1000;          // sky positions (Earth turns 0.004°/s, so 1 s is plenty)
  const AIRCRAFT_RECALC_MS = 1000;
  const SENSOR_TIMEOUT_MS = 3000;       // no sensor reading by then → assume no sensors
  const STUCK_SENSOR_MS = 2500;         // readings that haven't changed by then → sensor not working
  const POINT_FOV_DEFAULT = 65;
  const CHART_FOV_DEFAULT = 100;
  const WINDOW_FOV_DEFAULT = 90;       // like a big window (SW to NW when facing W)
  const WINDOW_ALERT_MS = 60 * 60e3;   // look this far ahead for satellites crossing the window
  const HUD_HIDE_MS = 25000;           // window mode: hide the buttons after this long untouched
  const FOV_MIN = 15;
  const FOV_MAX = 120;
  const EARTH_R = 6371000;

  const BODIES = [
    { id: "Sun", label: "Sun", color: "#fde047", size: 9 },
    { id: "Moon", label: "Moon", color: "#e5e7eb", size: 8 },
    { id: "Mercury", label: "Mercury", color: "#d6d3d1", size: 3.5 },
    { id: "Venus", label: "Venus", color: "#fef9c3", size: 5.5 },
    { id: "Mars", label: "Mars", color: "#fb923c", size: 4.5 },
    { id: "Jupiter", label: "Jupiter", color: "#fde68a", size: 5.5 },
    { id: "Saturn", label: "Saturn", color: "#fcd34d", size: 5 },
    { id: "Uranus", label: "Uranus", color: "#a5f3fc", size: 3 },
    { id: "Neptune", label: "Neptune", color: "#93c5fd", size: 3 }
  ];
  const CARDINALS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const CARDINALS16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];

  // ---------- small vector helpers ----------
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const enuFromAzAlt = (azDeg, altDeg) => {
    const az = azDeg * DEG, alt = altDeg * DEG;
    return [Math.cos(alt) * Math.sin(az), Math.cos(alt) * Math.cos(az), Math.sin(alt)];
  };
  const azAltFromEnu = (v) => {
    let az = Math.atan2(v[0], v[1]) / DEG;
    if (az < 0) az += 360;
    return { az, alt: Math.asin(Math.max(-1, Math.min(1, v[2]))) / DEG };
  };
  const cardinal16 = (az) => CARDINALS16[Math.round((((az % 360) + 360) % 360) / 22.5) % 16];
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function bvColor(bv) {
    if (bv < -0.2) return "#9bb0ff";
    if (bv < 0) return "#aabfff";
    if (bv < 0.3) return "#cad7ff";
    if (bv < 0.6) return "#f8f7ff";
    if (bv < 0.8) return "#fff4ea";
    if (bv < 1.1) return "#ffe2b8";
    if (bv < 1.5) return "#ffcc6f";
    return "#ffb56c";
  }

  // ---------- catalogue, pre-converted to J2000 equatorial unit vectors ----------
  const eqj = (raDeg, decDeg) => {
    const ra = raDeg * DEG, dec = decDeg * DEG;
    return [Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec)];
  };
  const starCount = DATA.stars.length / 4;
  const starEqj = new Float64Array(starCount * 3);
  const starMag = new Float32Array(starCount);
  const starColor = new Array(starCount);
  for (let i = 0; i < starCount; i++) {
    const v = eqj(DATA.stars[i * 4], DATA.stars[i * 4 + 1]);
    starEqj.set(v, i * 3);
    starMag[i] = DATA.stars[i * 4 + 2];
    starColor[i] = bvColor(DATA.stars[i * 4 + 3]);
  }
  // lines: [conAbbr, [ra,dec,...]]
  const lineEqj = DATA.lines.map(([con, pts]) => {
    const out = [];
    for (let i = 0; i < pts.length; i += 2) out.push(eqj(pts[i], pts[i + 1]));
    return { con, pts: out };
  });
  // cons: [ra, dec, latin, abbr, genitive, english]
  const consEqj = DATA.cons.map((c) => ({ v: eqj(c[0], c[1]), name: c[2], abbr: c[3], gen: c[4], en: c[5] }));
  const consByAbbr = {};
  consEqj.forEach((c) => { consByAbbr[c.abbr] = c; });
  // dsos (Messier): [ra, dec, mag, "M31", common name, type, NGC, size]
  // Milky Way outline rings: { lvl 1..5, pts: [eqj unit vectors] }
  const mwRings = (DATA.mw || []).map(([lvl, pts]) => {
    const out = [];
    for (let i = 0; i < pts.length; i += 2) out.push(eqj(pts[i], pts[i + 1]));
    return { lvl, pts: out };
  });
  const dsoList = (DATA.dsos || []).map((d) => ({ eq: eqj(d[0], d[1]), ra: d[0], dec: d[1], mag: d[2], id: d[3], name: d[4], type: d[5], ngc: d[6], size: d[7] }));
  const DSO_TYPES = {
    s: "Spiral galaxy", e: "Elliptical galaxy", i: "Irregular galaxy", gc: "Globular star cluster",
    oc: "Open star cluster", pn: "Planetary nebula", sfr: "Star-forming nebula", rn: "Reflection nebula",
    snr: "Supernova remnant", pos: "Star group / asterism"
  };
  const starName = (i) => (DATA.names[i] ? DATA.names[i][0] : null);
  // Greek-letter / Flamsteed designation for stars with no proper name, e.g. "β Cas" or "61 Cyg".
  const DESIG = DATA.desig || {};
  const starDesig = (i) => (DESIG[i] ? `${DESIG[i][0]} ${DESIG[i][1]}` : null);
  const GREEK = { "α": "Alpha", "β": "Beta", "γ": "Gamma", "δ": "Delta", "ε": "Epsilon", "ζ": "Zeta", "η": "Eta", "θ": "Theta", "ι": "Iota", "κ": "Kappa", "λ": "Lambda", "μ": "Mu",
    "ν": "Nu", "ξ": "Xi", "ο": "Omicron", "π": "Pi", "ρ": "Rho", "σ": "Sigma", "τ": "Tau", "υ": "Upsilon", "φ": "Phi", "χ": "Chi", "ψ": "Psi", "ω": "Omega" };
  const greekWord = (g) => String(g).replace(/[α-ω]/g, (c) => GREEK[c] || c);

  // What the eye can realistically see from a UK garden vs. through a small telescope.
  const VIS = {
    eye: { starLimit: 4.5, dsoLimit: 4.6, label: "👁 Naked eye" },
    scope: { starLimit: 6.0, dsoLimit: 99, label: "🔭 Telescope" }
  };
  const SCOPE_ONLY_BODIES = { Uranus: true, Neptune: true };

  // ---------- state ----------
  const prefs = Object.assign(
    { mode: "point", vis: "eye", allStars: false, lines: true, labels: true, aircraft: true, sats: true, red: true, chartAz: 180, chartAlt: 35, chartFov: CHART_FOV_DEFAULT, pointFov: POINT_FOV_DEFAULT,
      windowAz: 180, windowAlt: 30, windowFov: WINDOW_FOV_DEFAULT, windowSet: false, satGroup: "none" },
    (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch (_) { return {}; } })()
  );
  const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (_) {} };
  // Window mode used to start at 100–110° wide; bring saved views back to 90° once.
  if (!prefs.windowFovV2) { if (prefs.windowFov > 95) prefs.windowFov = WINDOW_FOV_DEFAULT; prefs.windowFovV2 = true; savePrefs(); }

  // Sky clock: real time, or sped up for time-lapse (window mode). Aircraft always use real time.
  const clock = { speed: 1, realAt: 0, skyAt: 0 };
  const SPEEDS = [1, 60, 600];
  function skyNow() {
    return clock.speed === 1 ? Date.now() : clock.skyAt + (Date.now() - clock.realAt) * clock.speed;
  }
  function setSpeed(speed) {
    const cur = skyNow();
    clock.speed = speed;
    clock.realAt = Date.now();
    clock.skyAt = speed === 1 ? Date.now() : cur;
    sky.at = 0;
    satAt = 0;
    dirty = true;
  }

  // Window mode state
  let windowSetupOpen = false;   // setup panel showing: dragging the sky turns the window
  let windowAlert = null;        // { sat, enterAt, side, mag } next satellite crossing the window
  let windowAlertAt = 0;
  let hudTouchedAt = Date.now();
  let driftAt = 0;

  let host = null, canvas = null, ctx = null, hud = null, infoEl = null, msgEl = null;
  let cssW = 0, cssH = 0, dpr = 1;
  let running = false, rafId = null, lastFrame = 0, dirty = true;
  let resizeObs = null;

  const sky = { at: 0, starEnu: new Float64Array(starCount * 3), lineEnu: [], consEnu: [], dsoEnu: [], mwEnu: [], bodies: [], sunAlt: -90, observer: null, lat: 0, lon: 0, m: null };
  let aircraftAt = 0, aircraftList = [];
  let hitTargets = [];
  let selected = null; // { kind, key }

  // Camera basis (ENU): r = screen right, u = screen up, f = forward
  const cam = { r: [1, 0, 0], u: [0, 0, 1], f: [0, 1, 0] };
  const sensor = { listening: false, got: false, f: null, u: null, timer: null, failed: false, offset: null, seen: {}, src: null, yawDeg: 0, aos: null, startAt: 0, changes: 0, firstAt: 0, lastRaw: null };

  // ---------- observer / sky computation ----------
  function getObserverCoords() {
    const loc = window.currentLocation || {};
    const lat = Number(loc.lat), lon = Number(loc.lon);
    return {
      lat: Number.isFinite(lat) && loc.lat != null ? lat : 51.725,
      lon: Number.isFinite(lon) && loc.lon != null ? lon : -2.533
    };
  }

  function recomputeSky(now) {
    const { lat, lon } = getObserverCoords();
    const date = new Date(now);
    const observer = new A.Observer(lat, lon, 0);
    sky.observer = observer;
    sky.lat = lat;
    sky.lon = lon;

    // J2000 equatorial → horizontal (x north, y west, z zenith), incl. precession & nutation.
    const m = A.Rotation_EQJ_HOR(date, observer).rot;
    const toEnu = (v) => {
      const x = m[0][0] * v[0] + m[1][0] * v[1] + m[2][0] * v[2]; // north
      const y = m[0][1] * v[0] + m[1][1] * v[1] + m[2][1] * v[2]; // west
      const z = m[0][2] * v[0] + m[1][2] * v[1] + m[2][2] * v[2]; // up
      return [-y, x, z];
    };
    for (let i = 0; i < starCount; i++) {
      const e = toEnu([starEqj[i * 3], starEqj[i * 3 + 1], starEqj[i * 3 + 2]]);
      sky.starEnu[i * 3] = e[0];
      sky.starEnu[i * 3 + 1] = e[1];
      sky.starEnu[i * 3 + 2] = e[2];
    }
    sky.m = m;
    sky.lineEnu = lineEqj.map((l) => ({ con: l.con, pts: l.pts.map(toEnu) }));
    sky.consEnu = consEqj.map((c) => Object.assign({}, c, { v: toEnu(c.v) }));
    sky.dsoEnu = dsoList.map((d) => Object.assign({}, d, { v: toEnu(d.eq) }));
    sky.mwEnu = mwRings.map((r) => ({ lvl: r.lvl, pts: r.pts.map(toEnu) }));

    sky.bodies = BODIES.map((b) => {
      try {
        const eq = A.Equator(b.id, date, observer, true, true);
        const hor = A.Horizon(date, observer, eq.ra, eq.dec, "normal");
        let mag = null, phase = null;
        try {
          const ill = A.Illumination(b.id, date);
          mag = ill.mag;
          phase = ill.phase_fraction;
        } catch (_) {}
        return Object.assign({}, b, { v: enuFromAzAlt(hor.azimuth, hor.altitude), az: hor.azimuth, alt: hor.altitude, mag, phase });
      } catch (_) {
        return null;
      }
    }).filter(Boolean);
    const sun = sky.bodies.find((b) => b.id === "Sun");
    sky.sunAlt = sun ? sun.alt : -90;
    sky.at = now;
  }

  // Aircraft from HOSAC's own ADS-B feed, as directions from the observer.
  function recomputeAircraft(now) {
    aircraftAt = now;
    const list = Array.isArray(window.latestAircraftData) ? window.latestAircraftData : [];
    const { lat, lon } = sky.observer ? { lat: sky.lat, lon: sky.lon } : getObserverCoords();
    const cosLat = Math.cos(lat * DEG);
    aircraftList = [];
    for (const ac of list) {
      const aLat = Number(ac && ac.lat), aLon = Number(ac && ac.lon);
      const altFt = Number(ac && ac.alt_baro);
      if (!Number.isFinite(aLat) || !Number.isFinite(aLon) || !Number.isFinite(altFt)) continue; // skips "ground"
      const dN = (aLat - lat) * 111320;
      const dE = (aLon - lon) * 111320 * cosLat;
      const horiz = Math.hypot(dN, dE);
      const drop = (horiz * horiz) / (2 * EARTH_R * 1.17); // Earth curvature, with typical refraction
      const up = altFt * 0.3048 - drop;
      const dist = Math.hypot(horiz, up);
      if (dist < 1) continue;
      const v = [dE / dist, dN / dist, up / dist];
      if (v[2] < -0.02) continue; // below the horizon
      const id = typeof window.HOSAC_aircraftId === "function" ? window.HOSAC_aircraftId(ac) : String(ac.hex || "").toUpperCase();
      // A point 1 km further along its track, so the symbol can point the way it's flying.
      const trk = Number(ac.track != null ? ac.track : ac.true_heading);
      let vAhead = null;
      if (Number.isFinite(trk)) {
        const e2 = dE + Math.sin(trk * DEG) * 1000, n2 = dN + Math.cos(trk * DEG) * 1000;
        const d2 = Math.hypot(e2, n2, up);
        vAhead = [e2 / d2, n2 / d2, up / d2];
      }
      aircraftList.push({
        v, vAhead, ac, id, distKm: dist / 1000, altFt,
        callsign: String(ac.flight || ac.r || ac.hex || "").trim(),
        color: typeof window.HOSAC_aircraftColour === "function" ? window.HOSAC_aircraftColour(ac) : "#38bdf8"
      });
    }
  }

  // ---------- satellites: CelesTrak orbit data (TLEs) + SGP4 (satellite.js) ----------
  // A satellite can only be seen when it is lit by the Sun while the observer's sky is dark,
  // so for each one we also work out whether it is in Earth's shadow.
  const S = window.satellite;
  const TLE_URL = "https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=tle"; // ~150 brightest satellites
  const TLE_KEY = "hosac_livesky_tle_v1";
  const TLE_MAX_AGE_MS = 8 * 3600e3;    // CelesTrak asks for no more than one download every 2 h
  const SAT_RECALC_MS = 1000;
  const SAT_DARK_SUN_ALT = -4;          // sky dark enough to see a sunlit satellite
  const SAT_MIN_VISIBLE_EL = 10;        // lower than this, haze and buildings usually hide it
  const PASS_HOURS = 72;
  const PASS_STEP_MS = 30000;
  const PASS_STALE_MS = 30 * 60e3;
  const EARTH_KM = 6371;
  const ISS_ID = 25544;
  const SAT_INFO = {
    25544: { label: "ISS", sub: "International Space Station · crewed", wiki: ["International Space Station"], std: -1.8, color: "#fde68a" },
    48274: { label: "Tiangong", sub: "Chinese space station · crewed", wiki: ["Tiangong space station"], std: -0.5, color: "#fde68a" },
    20580: { label: "Hubble", sub: "Hubble Space Telescope", wiki: ["Hubble Space Telescope"], std: 2.0, color: "#e0f2fe" }
  };
  const SAT_STD_DEFAULT = 3.5;          // typical brightness of the "visual" group, for estimates

  let sats = [];                        // { id, name, rec, info, epochMs, group } — bright list + chosen group
  let baseSats = [];                    // the "visual" group: ~150 brightest (always loaded)
  let groupSats = [];                   // the extra group picked in the satellite panel (optional)
  // Extra CelesTrak groups (Starlink deliberately left out: ~7,000 satellites is too heavy for the tablet).
  const SAT_GROUPS = {
    none: { label: "Bright only" },
    stations: { label: "Space stations", celestrak: "stations", color: "#fde68a", sub: "Space station or visiting spacecraft" },
    gnss: { label: "Navigation (GPS, Galileo…)", celestrak: "gnss", color: "#86efac", sub: "Navigation satellite (GPS, Galileo, GLONASS or BeiDou)" },
    weather: { label: "Weather", celestrak: "weather", color: "#7dd3fc", sub: "Weather satellite" },
    amateur: { label: "Amateur radio", celestrak: "amateur", color: "#f9a8d4", sub: "Amateur radio satellite" },
    science: { label: "Science", celestrak: "science", color: "#c4b5fd", sub: "Science satellite" }
  };
  const groupTried = {};
  let satAt = 0, satList = [], satSunEci = null, satSunAt = 0, satsMoving = false;
  let tleLoading = false, tleLoadedAt = 0, tleTriedAt = 0;
  const passesById = new Map();         // id -> { at, lat, lon, list, busy }

  function parseTles(text) {
    const lines = String(text || "").split(/\r?\n/).map((l) => l.trimEnd());
    const out = [];
    for (let i = 0; i + 2 < lines.length; i++) {
      if (!lines[i + 1] || !lines[i + 2] || !lines[i + 1].startsWith("1 ") || !lines[i + 2].startsWith("2 ")) continue;
      try {
        const rec = S.twoline2satrec(lines[i + 1], lines[i + 2]);
        const id = parseInt(lines[i + 1].substring(2, 7), 10);
        if (!rec || rec.error || !Number.isFinite(id)) continue;
        const yy = rec.epochyr < 57 ? 2000 + rec.epochyr : 1900 + rec.epochyr;
        const epochMs = Date.UTC(yy, 0, 1) + (rec.epochdays - 1) * 86400e3;
        out.push({ id, name: lines[i].trim() || `#${id}`, rec, info: SAT_INFO[id] || null, epochMs });
        i += 2;
      } catch (_) { /* skip a bad entry */ }
    }
    return out;
  }

  function satHealth(st, d) {
    try { if (window.HOSAC_V2 && window.HOSAC_V2.updateFeedHealth) window.HOSAC_V2.updateFeedHealth("satellites", st, d); } catch (_) {}
  }
  async function loadTles(force) {
    if (!S || tleLoading) return;
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(TLE_KEY) || "null"); } catch (_) {}
    if (!baseSats.length && cached && cached.text) { baseSats = parseTles(cached.text); mergeSats(); tleLoadedAt = cached.at || 0; satAt = 0; dirty = true; }
    if (!force && cached && cached.text && Date.now() - cached.at < TLE_MAX_AGE_MS) {
      satHealth("live", `${baseSats.length} satellites, data ${Math.round((Date.now() - cached.at) / 3600e3)} h old (refreshes every ${Math.round(TLE_MAX_AGE_MS / 3600e3)} h)`);
      return;
    }
    if (!force && Date.now() - tleTriedAt < 30 * 60e3) return; // failed recently: don't hammer CelesTrak
    tleTriedAt = Date.now();
    tleLoading = true;
    try {
      const res = await fetch(TLE_URL, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const parsed = parseTles(text);
      if (parsed.length < 5) throw new Error("no TLEs in reply");
      baseSats = parsed;
      mergeSats();
      tleLoadedAt = Date.now();
      try { localStorage.setItem(TLE_KEY, JSON.stringify({ at: tleLoadedAt, text })); } catch (_) {}
      passesById.clear();
      satAt = 0;
      dirty = true;
      satHealth("live", `${parsed.length} satellites, downloaded just now`);
    } catch (err) {
      console.warn("Live Sky: satellite data download failed, using saved copy", err);
      satHealth(baseSats.length ? "cached" : "offline", `Download failed (${err && err.message || err})${baseSats.length ? ` · using saved copy from ${Math.round((Date.now() - tleLoadedAt) / 3600e3)} h ago` : ""}`);
    } finally {
      tleLoading = false;
    }
  }

  // Bright list plus the chosen group's satellites (each satellite once).
  function mergeSats() {
    const g = SAT_GROUPS[prefs.satGroup] && prefs.satGroup !== "none" ? prefs.satGroup : null;
    const byId = new Map();
    for (const x of baseSats) byId.set(x.id, Object.assign(x, { group: null }));
    if (g) for (const x of groupSats) byId.set(x.id, Object.assign(byId.get(x.id) || x, { group: g }));
    sats = [...byId.values()];
    satAt = 0;
    tonight.at = 0;
    dirty = true;
  }

  // Load a CelesTrak group (cached for 8 h; CelesTrak asks for at most one download every 2 h).
  async function loadGroup(g) {
    groupSats = [];
    const def = SAT_GROUPS[g];
    if (!S || !def || !def.celestrak) { mergeSats(); return; }
    const key = `${TLE_KEY}_${def.celestrak}`;
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(key) || "null"); } catch (_) {}
    if (cached && cached.text) { groupSats = parseTles(cached.text); mergeSats(); }
    if (cached && cached.text && Date.now() - cached.at < TLE_MAX_AGE_MS) return;
    if (Date.now() - (groupTried[g] || 0) < 30 * 60e3) return;
    groupTried[g] = Date.now();
    try {
      const res = await fetch(`https://celestrak.org/NORAD/elements/gp.php?GROUP=${encodeURIComponent(def.celestrak)}&FORMAT=tle`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const parsed = parseTles(text);
      if (!parsed.length) throw new Error("no TLEs in reply");
      try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), text })); } catch (_) {}
      if (prefs.satGroup === g) { groupSats = parsed; mergeSats(); }
    } catch (err) {
      console.warn(`Live Sky: ${def.label} satellites didn't download`, err);
    }
  }

  function observerEcf() {
    const { lat, lon } = sky.observer ? { lat: sky.lat, lon: sky.lon } : getObserverCoords();
    const p = S.geodeticToEcf({ latitude: lat * DEG, longitude: lon * DEG, height: 0.05 });
    const sp = Math.sin(lat * DEG), cp = Math.cos(lat * DEG), sl = Math.sin(lon * DEG), cl = Math.cos(lon * DEG);
    return { x: p.x, y: p.y, z: p.z, sp, cp, sl, cl, lat, lon };
  }

  function sunUnitEci(ms) {
    try {
      const v = A.GeoVector("Sun", new Date(ms), true);
      const l = Math.hypot(v.x, v.y, v.z);
      return { x: v.x / l, y: v.y / l, z: v.z / l };
    } catch (_) { return null; }
  }

  // Position of one satellite as seen from the observer at time ms.
  function satState(rec, ms, obs, sunEci) {
    const date = new Date(ms);
    let pv;
    try { pv = S.propagate(rec, date); } catch (_) { return null; }
    if (!pv || !pv.position || typeof pv.position !== "object") return null;
    const g = S.gstime(date);
    const p = S.eciToEcf(pv.position, g);
    const dx = p.x - obs.x, dy = p.y - obs.y, dz = p.z - obs.z;
    const e = -obs.sl * dx + obs.cl * dy;
    const n = -obs.sp * obs.cl * dx - obs.sp * obs.sl * dy + obs.cp * dz;
    const u = obs.cp * obs.cl * dx + obs.cp * obs.sl * dy + obs.sp * dz;
    const range = Math.hypot(dx, dy, dz);
    const v = [e / range, n / range, u / range];
    const d = azAltFromEnu(v);
    let lit = true, sunAlt = -90, beta = Math.PI / 2;
    if (sunEci) {
      const s = S.eciToEcf(sunEci, g);
      const pr = p.x * s.x + p.y * s.y + p.z * s.z;
      if (pr < 0) lit = Math.hypot(p.x - pr * s.x, p.y - pr * s.y, p.z - pr * s.z) > EARTH_KM; // Earth's shadow
      sunAlt = Math.asin(Math.max(-1, Math.min(1, obs.cp * obs.cl * s.x + obs.cp * obs.sl * s.y + obs.sp * s.z))) / DEG;
      beta = Math.acos(Math.max(-1, Math.min(1, -(dx * s.x + dy * s.y + dz * s.z) / range))); // Sun–satellite–observer
    }
    const vel = pv.velocity && typeof pv.velocity === "object" ? Math.hypot(pv.velocity.x, pv.velocity.y, pv.velocity.z) : null;
    return { v, az: d.az, el: d.alt, range, lit, sunAlt, beta, height: Math.hypot(p.x, p.y, p.z) - EARTH_KM, speed: vel };
  }

  // Rough brightness from the satellite's standard magnitude (1000 km away, half lit).
  function satMag(sat, st) {
    if (!st || !st.lit) return null;
    const std = sat.info ? sat.info.std : SAT_STD_DEFAULT;
    const b = st.beta;
    const F = (Math.sin(b) + (Math.PI - b) * Math.cos(b)) / Math.PI;
    if (!(F > 1e-4)) return null;
    return std + 5 * Math.log10(st.range / 1000) - 2.5 * Math.log10(F * Math.PI); // = std at 1000 km, half lit
  }

  function recomputeSats(now) {
    satAt = now;
    satList = [];
    if (S && !tleLoading && Date.now() - tleLoadedAt > TLE_MAX_AGE_MS) loadTles(false); // HOSAC runs for days on the tablet
    if (!S || !sats.length) return;
    const obs = observerEcf();
    if (!satSunEci || Math.abs(now - satSunAt) > 60000) { satSunEci = sunUnitEci(now); satSunAt = now; }
    for (const sat of sats) {
      const st = satState(sat.rec, now, obs, satSunEci);
      if (!st || st.el < -2) continue;
      const st1 = satState(sat.rec, now + 1000, obs, satSunEci); // for smooth motion between updates
      satList.push({ sat, st, v1: st1 ? st1.v : st.v, t0: now, mag: satMag(sat, st) });
    }
  }

  // Passes over the next few days, sampled every 30 s. A pass is "visible" while the
  // satellite is sunlit, at least 10° up, and the observer's sky is dark.
  async function computePasses(sat, fromMs, hours) {
    const obs = observerEcf();
    const end = fromMs + (hours || PASS_HOURS) * 3600e3;
    const list = [];
    let cur = null, sunEci = null, sunAt = -Infinity, n = 0;
    for (let t = fromMs; t <= end; t += PASS_STEP_MS) {
      if (t - sunAt > 3600e3) { sunEci = sunUnitEci(t); sunAt = t; }
      const st = satState(sat.rec, t, obs, sunEci);
      if (st && st.el > 0) {
        if (!cur) cur = { start: t, end: t, riseAz: st.az, maxEl: -1, path: [], visible: false, mag: null };
        const vis = st.lit && st.sunAlt < SAT_DARK_SUN_ALT && st.el >= SAT_MIN_VISIBLE_EL;
        cur.path.push([st.az, st.el, t, vis]);
        cur.end = t;
        cur.setAz = st.az;
        if (st.el > cur.maxEl) { cur.maxEl = st.el; cur.maxAz = st.az; cur.maxAt = t; }
        if (vis) {
          if (!cur.visible) { cur.visible = true; cur.visStart = t; cur.visStartAz = st.az; cur.visMaxEl = -1; }
          cur.visEnd = t;
          cur.visEndAz = st.az;
          if (st.el > cur.visMaxEl) { cur.visMaxEl = st.el; cur.visMaxAz = st.az; }
          const m = satMag(sat, st);
          if (m != null && (cur.mag == null || m < cur.mag)) cur.mag = m;
        }
      } else if (cur) {
        list.push(cur);
        cur = null;
      }
      if (++n % 300 === 0) await new Promise((r) => setTimeout(r, 0)); // stay responsive
    }
    if (cur) list.push(cur);
    return list;
  }

  // Cached passes for a satellite; recomputed in the background when stale or the location moved.
  function getPasses(id) {
    const sat = sats.find((s) => s.id === id);
    if (!sat || !S) return null;
    const now = Date.now();
    const { lat, lon } = getObserverCoords();
    let entry = passesById.get(id);
    const stale = !entry || now - entry.at > PASS_STALE_MS || Math.abs(entry.lat - lat) > 0.2 || Math.abs(entry.lon - lon) > 0.2;
    if (stale && !(entry && entry.busy)) {
      const prev = entry;
      entry = { at: now, lat, lon, list: prev ? prev.list : null, busy: true };
      passesById.set(id, entry);
      computePasses(sat, now - 15 * 60e3).then((list) => {
        entry.list = list;
        entry.busy = false;
        dirty = true;
      }).catch(() => { entry.busy = false; });
    }
    return entry.list ? entry.list.filter((p) => p.end > now) : null;
  }

  const satLabel = (sat) => (sat.info ? sat.info.label : sat.name);

  // Tonight's visible passes for every loaded satellite, worked out in the background (the next
  // 12 hours, refreshed every 30 minutes). Only passes a person could see: sunlit, dark sky,
  // at least 15° up and bright enough for the current Naked eye / Telescope setting.
  const TONIGHT_HOURS = 12;
  const tonight = { at: 0, busy: false, list: null, done: 0, total: 0, lat: null, lon: null };
  function getTonight() {
    const now = Date.now();
    const { lat, lon } = getObserverCoords();
    const stale = now - tonight.at > 30 * 60e3 || tonight.lat == null || Math.abs(tonight.lat - lat) > 0.2 || Math.abs(tonight.lon - lon) > 0.2;
    if (stale && !tonight.busy && S && sats.length) {
      tonight.busy = true;
      tonight.at = now;
      tonight.lat = lat;
      tonight.lon = lon;
      const list = [];
      const todo = sats.slice();
      tonight.done = 0;
      tonight.total = todo.length;
      (async () => {
        for (const sat of todo) {
          try {
            const passes = await computePasses(sat, now, TONIGHT_HOURS);
            for (const p of passes) {
              if (p.visible && p.visMaxEl >= 15) list.push({ sat, pass: p });
            }
            // Keep the ISS / named satellites' 3-day pass cache in step for free.
          } catch (_) {}
          tonight.done++;
          await new Promise((r) => setTimeout(r, 0));
        }
        list.sort((a, b) => a.pass.visStart - b.pass.visStart);
        tonight.list = list;
        tonight.busy = false;
        dirty = true;
      })();
    }
    return tonight.list ? tonight.list.filter((x) => x.pass.visEnd > now) : null;
  }
  function satKindText(sat) {
    if (sat.info) return sat.info.sub;
    if (sat.group && SAT_GROUPS[sat.group] && SAT_GROUPS[sat.group].sub && !/\b(R\/B|DEB)\b/.test(sat.name)) return SAT_GROUPS[sat.group].sub;
    if (/\bR\/B\b/.test(sat.name)) return "Spent rocket stage";
    if (/\bDEB\b/.test(sat.name)) return "Space debris";
    return "Satellite";
  }
  function satBlurb(sat) {
    if (/\bR\/B\b/.test(sat.name)) return "A spent rocket upper stage, left in orbit after launching a satellite. These big tumbling cylinders often flicker or flash as they cross the sky.";
    if (/\bDEB\b/.test(sat.name)) return "A piece of debris left in orbit.";
    return "A satellite in low Earth orbit. You only see satellites when they are lit by the Sun while your sky is dark, so they show up for an hour or two after sunset and before dawn, then fade as they enter Earth's shadow.";
  }

  const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  function dayLabel(ms) {
    const d = new Date(ms), today = new Date();
    const dayDiff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400e3);
    if (dayDiff === 0) return d.getHours() >= 17 ? "Tonight" : "Today";
    if (dayDiff === 1) return d.getHours() < 12 ? "Tomorrow morning" : "Tomorrow";
    return d.toLocaleDateString([], { weekday: "short" });
  }
  function fmtCountdown(ms) {
    const min = Math.max(0, Math.round(ms / 60000));
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60), m = min % 60;
    return h < 24 ? `${h} h ${m} min` : `${Math.floor(h / 24)} d ${h % 24} h`;
  }
  function passLine(p) {
    const dur = Math.max(1, Math.round((p.visEnd - p.visStart) / 60000) + 1);
    return `${dayLabel(p.visStart)} ${hhmm(p.visStart)} · ${dur} min · up to ${Math.round(p.visMaxEl)}° · ${cardinal16(p.visStartAz)} → ${cardinal16(p.visEndAz)}${p.mag != null ? ` · mag ${p.mag.toFixed(1)}` : ""}`;
  }

  // ---------- camera ----------
  function setCameraFromAzAlt(az, alt) {
    const a = Math.max(-89.5, Math.min(89.5, alt));
    const f = enuFromAzAlt(az, a);
    const r = norm(cross(f, [0, 0, 1]));
    cam.f = f;
    cam.r = r;
    cam.u = cross(r, f);
  }

  function screenAngle() {
    if (screen.orientation && Number.isFinite(screen.orientation.angle)) return screen.orientation.angle;
    return Number.isFinite(window.orientation) ? window.orientation : 0;
  }

  // ---------- motion sensors ----------
  // Readings come from whichever source the browser offers, best first:
  //   aos  AbsoluteOrientationSensor (Generic Sensor API): Android's own compass + gyro fusion
  //   abs  'deviceorientationabsolute' events (or 'deviceorientation' flagged absolute)
  //   ios  iPhone/iPad 'webkitCompassHeading'
  //   rel  plain 'deviceorientation' (gyro only, no north): followed smoothly, and lined up with
  //        the sky by dragging sideways once.
  // W3C: R = Rz(alpha)·Rx(beta)·Ry(gamma) maps device axes into the Earth frame (x East, y North,
  // z Up). The back camera looks along −Z of the device.
  const SRC_RANK = { aos: 3, abs: 2, ios: 2, rel: 1 };
  const REL_WAIT_MS = 1500; // give a compass source this long to speak up before using gyro-only

  function axesFromEuler(alphaDeg, betaDeg, gammaDeg) {
    const a = alphaDeg * DEG, b = betaDeg * DEG, g = gammaDeg * DEG;
    const cA = Math.cos(a), sA = Math.sin(a), cB = Math.cos(b), sB = Math.sin(b), cG = Math.cos(g), sG = Math.sin(g);
    return [
      [cA * cG - sA * sB * sG, sA * cG + cA * sB * sG, -cB * sG], // device right
      [-sA * cB, cA * cB, sB],                                     // device top
      [cA * sG + sA * sB * cG, sA * sG - cA * sB * cG, cB * cG]    // out of the screen
    ];
  }
  // Quaternion (device → Earth) to the device axes in the Earth frame (columns of its matrix).
  function axesFromQuat(q) {
    const [x, y, z, w] = q;
    return [
      [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)],
      [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)],
      [2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)]
    ];
  }
  const headingOfAxes = (Z) => azAltFromEnu([-Z[0], -Z[1], -Z[2]]);

  function applyAxes(axes, src, rawKey) {
    const now = Date.now();
    sensor.seen[src] = now;
    // Use the best source heard from in the last 2 s; gyro-only only once nothing better turned up.
    let best = null;
    for (const k in sensor.seen) if (now - sensor.seen[k] < 2000 && (!best || SRC_RANK[k] > SRC_RANK[best])) best = k;
    if (src !== best) return;
    if (src === "rel" && now - sensor.startAt < REL_WAIT_MS) return;
    if (sensor.src !== src) {
      sensor.src = src;
      sensor.changes = 0;
      sensor.firstAt = now;
      sensor.lastRaw = null;
      if (src === "rel") {
        setMessage("This browser gives the tablet's movement but not compass north: drag sideways to line the view up with the sky (use a known star or the Moon).");
        setTimeout(() => { if (sensor.src === "rel") setMessage(""); }, 12000);
      }
    }

    // Real sensors always jitter a little. Readings that never change (often all zeros) mean there
    // is no working sensor behind them, so the view would be stuck: spot that and fall back.
    if (rawKey !== sensor.lastRaw) {
      sensor.lastRaw = rawKey;
      sensor.changes++;
    }
    if (sensor.changes < 3 && now - sensor.firstAt > STUCK_SENSOR_MS) {
      sensorUnavailable("The motion sensor readings aren't changing, so Horizon can't follow the tablet. Showing the chart (drag to look around). Tap here for a sensor check.", 20000, true);
      return;
    }
    if (sensor.changes < 3) return; // wait until the readings show they are live

    let [X, Y, Z] = axes;
    if (src === "rel" && sensor.yawDeg) {
      // Turn the whole frame about the vertical by the user's alignment.
      const t = -sensor.yawDeg * DEG, c0 = Math.cos(t), s0 = Math.sin(t);
      const rot = (v) => [v[0] * c0 - v[1] * s0, v[0] * s0 + v[1] * c0, v[2]];
      X = rot(X); Y = rot(Y); Z = rot(Z);
    }
    const th = screenAngle() * DEG;
    const c = Math.cos(th), s = Math.sin(th);
    const f = [-Z[0], -Z[1], -Z[2]];
    const u = [-s * X[0] + c * Y[0], -s * X[1] + c * Y[1], -s * X[2] + c * Y[2]];

    // Smooth the jitter (vectors, so there's no wrap-around at north).
    const k = sensor.f ? 0.22 : 1;
    sensor.f = sensor.f ? norm([sensor.f[0] + (f[0] - sensor.f[0]) * k, sensor.f[1] + (f[1] - sensor.f[1]) * k, sensor.f[2] + (f[2] - sensor.f[2]) * k]) : f;
    sensor.u = sensor.u ? norm([sensor.u[0] + (u[0] - sensor.u[0]) * k, sensor.u[1] + (u[1] - sensor.u[1]) * k, sensor.u[2] + (u[2] - sensor.u[2]) * k]) : u;

    if (!sensor.got) {
      sensor.got = true;
      if (src !== "rel") setMessage("");
    }
    dirty = true;
  }

  function onOrientation(e) {
    if (!Number.isFinite(e.beta) || !Number.isFinite(e.gamma)) return;
    let alpha = e.alpha, src;
    if (Number.isFinite(e.webkitCompassHeading)) {
      // iOS: alpha isn't north-referenced; webkitCompassHeading is. Derive a fixed offset.
      const absAlpha = 360 - e.webkitCompassHeading;
      if (Number.isFinite(alpha)) {
        if (sensor.offset == null || Math.abs(e.beta) < 60) sensor.offset = absAlpha - alpha;
        alpha = alpha + sensor.offset;
      } else {
        alpha = absAlpha;
      }
      src = "ios";
    } else if (e.absolute || e.type === "deviceorientationabsolute") {
      src = "abs";
    } else {
      src = "rel";
    }
    if (!Number.isFinite(alpha)) return;
    applyAxes(axesFromEuler(alpha, e.beta, e.gamma), src, `${alpha},${e.beta},${e.gamma}`);
  }

  function startOrientationSensor() {
    if (typeof window.AbsoluteOrientationSensor !== "function") return;
    try {
      const s = new window.AbsoluteOrientationSensor({ frequency: 30, referenceFrame: "device" });
      s.addEventListener("reading", () => {
        const q = s.quaternion;
        if (q && q.length === 4) applyAxes(axesFromQuat(q), "aos", q.map((v) => v.toFixed(5)).join(","));
      });
      s.addEventListener("error", () => { try { s.stop(); } catch (_) {} if (sensor.aos === s) sensor.aos = null; });
      s.start();
      sensor.aos = s;
    } catch (_) {
      sensor.aos = null;
    }
  }

  function startSensors() {
    if (sensor.listening || sensor.failed) return;
    const hasEvents = typeof window.DeviceOrientationEvent !== "undefined";
    const hasSensor = typeof window.AbsoluteOrientationSensor === "function";
    if (!window.isSecureContext || (!hasEvents && !hasSensor)) {
      sensorUnavailable("Motion sensors need Horizon opened over https://");
      return;
    }
    // Listen straight away: Android browsers send readings without asking. iPhone/iPad Safari (and
    // some newer browsers) only do so after a tap to allow it, so that is offered if nothing arrives.
    const needsPermission = hasEvents && typeof window.DeviceOrientationEvent.requestPermission === "function";
    sensor.listening = true;
    sensor.lastRaw = null;
    sensor.changes = 0;
    sensor.firstAt = 0;
    sensor.startAt = Date.now();
    sensor.seen = {};
    sensor.src = null;
    if (hasEvents) {
      window.addEventListener("deviceorientationabsolute", onOrientation);
      window.addEventListener("deviceorientation", onOrientation);
    }
    startOrientationSensor();
    const giveUp = (text) => { if (!sensor.got) sensorUnavailable(text, 20000, true); };
    clearTimeout(sensor.timer);
    sensor.timer = setTimeout(() => {
      if (sensor.got) return;
      if (needsPermission && !sensor.permissionAsked) {
        setMessage("Tap here to allow motion sensors", () => {
          sensor.permissionAsked = true;
          clearTimeout(sensor.timer);
          window.DeviceOrientationEvent.requestPermission().then((r) => {
            if (r !== "granted") return sensorUnavailable("Motion sensor permission was refused");
            setMessage("");
            sensor.timer = setTimeout(() => giveUp("No motion sensor readings reached Horizon. Showing the chart. Tap here for a sensor check."), SENSOR_TIMEOUT_MS);
          }).catch(() => sensorUnavailable("Motion sensor permission was refused"));
        });
        // Don't sit waiting for a tap forever.
        sensor.timer = setTimeout(() => giveUp("No motion sensor readings reached Horizon. Showing the chart. Tap here for a sensor check."), 15000);
        return;
      }
      giveUp("No motion sensor readings reached Horizon. Showing the chart (drag to look around). Tap here for a sensor check.");
    }, SENSOR_TIMEOUT_MS);
  }

  function stopSensors() {
    window.removeEventListener("deviceorientationabsolute", onOrientation);
    window.removeEventListener("deviceorientation", onOrientation);
    if (sensor.aos) { try { sensor.aos.stop(); } catch (_) {} sensor.aos = null; }
    sensor.listening = false;
    clearTimeout(sensor.timer);
  }

  function sensorUnavailable(text, showMs, offerCheck) {
    stopSensors();
    sensor.failed = true;
    sensor.got = false;
    sensor.src = null;
    sensor.f = sensor.u = null;
    if (prefs.mode !== "window") prefs.mode = "chart";
    savePrefs();
    syncHud();
    setMessage(text, offerCheck ? () => { setMessage(""); runSensorCheck(); } : undefined);
    setTimeout(() => setMessage(""), showMs || 6000);
    dirty = true;
  }

  // Sensor check: listens to every kind of motion reading for 10 s and shows what arrived, so a
  // tablet that won't follow the sky can be diagnosed on the spot. Doesn't touch the live view.
  function runSensorCheck() {
    if (!infoEl) return;
    selected = null;
    const r = {
      absEv: { n: 0, h: null }, ori: { n: 0, nAbs: 0, h: null }, motion: { n: 0 },
      aos: { state: typeof window.AbsoluteOrientationSensor === "function" ? "starting" : "not offered by this browser", n: 0, h: null },
      perms: {}
    };
    const fmtH = (axes) => { const d = headingOfAxes(axes[2]); return `facing ${Math.round(d.az)}° ${cardinal16(d.az)}, ${Math.round(d.alt)}° up`; };
    const onAbs = (e) => { r.absEv.n++; if (Number.isFinite(e.alpha)) r.absEv.h = fmtH(axesFromEuler(e.alpha, e.beta, e.gamma)); };
    const onOri = (e) => { r.ori.n++; if (e.absolute) r.ori.nAbs++; if (Number.isFinite(e.alpha)) r.ori.h = `alpha ${Math.round(e.alpha)}°, beta ${Math.round(e.beta)}°, gamma ${Math.round(e.gamma)}°`; };
    const onMotion = () => { r.motion.n++; };
    window.addEventListener("deviceorientationabsolute", onAbs);
    window.addEventListener("deviceorientation", onOri);
    window.addEventListener("devicemotion", onMotion);
    let aos = null;
    if (typeof window.AbsoluteOrientationSensor === "function") {
      try {
        aos = new window.AbsoluteOrientationSensor({ frequency: 10, referenceFrame: "device" });
        aos.addEventListener("reading", () => { r.aos.n++; r.aos.state = "working"; if (aos.quaternion) r.aos.h = fmtH(axesFromQuat(aos.quaternion)); });
        aos.addEventListener("error", (ev) => { r.aos.state = `error: ${(ev.error && (ev.error.name + " " + ev.error.message)) || "unknown"}`; });
        aos.start();
      } catch (err) {
        r.aos.state = `couldn't start: ${err && err.name}`;
      }
    }
    if (navigator.permissions && navigator.permissions.query) {
      ["accelerometer", "gyroscope", "magnetometer"].forEach((name) => {
        navigator.permissions.query({ name }).then((p) => { r.perms[name] = p.state; }).catch(() => { r.perms[name] = "n/a"; });
      });
    }
    const started = Date.now();
    const DURATION = 10000;
    const yes = (b) => (b ? "✅" : "❌");
    const ua = navigator.userAgent;
    const chromeV = (/Chrome\/(\d+)/.exec(ua) || [])[1];
    const render = () => {
      const left = Math.max(0, Math.ceil((DURATION - (Date.now() - started)) / 1000));
      const verdict = r.aos.n > 0 || r.absEv.n > 0 || r.ori.nAbs > 0
        ? "✅ Compass readings are getting through: Point at sky should work."
        : r.ori.n > 0
          ? "⚠ Only tilt/turn readings (no compass north). Point at sky works, lined up by dragging sideways."
          : "❌ No orientation readings at all reached the page.";
      infoEl.innerHTML = `
        <button type="button" data-ls-close style="position:absolute;top:4px;right:6px;background:none;border:0;color:#f87171;font-size:13px;cursor:pointer;" aria-label="Close">✕</button>
        <div style="font-weight:800;font-size:13px;margin-bottom:4px;">🧭 Motion sensor check</div>
        <div style="color:#fca5a5;margin-bottom:6px;">${left ? `Move the tablet around… ${left}s` : "Done. Screenshot this if anything's ❌."}</div>
        <div>${yes(r.aos.n)} Orientation sensor (compass+gyro): ${r.aos.state}${r.aos.n ? ` · ${r.aos.n} readings · ${r.aos.h}` : ""}</div>
        <div>${yes(r.absEv.n)} Compass orientation events: ${r.absEv.n} readings${r.absEv.h ? ` · ${r.absEv.h}` : ""}</div>
        <div>${yes(r.ori.n)} Orientation events: ${r.ori.n} readings (${r.ori.nAbs} with north)${r.ori.h ? ` · ${r.ori.h}` : ""}</div>
        <div>${yes(r.motion.n)} Motion (accelerometer): ${r.motion.n} readings</div>
        <div>Permissions: ${Object.keys(r.perms).length ? Object.entries(r.perms).map(([k, v]) => `${k} ${v}`).join(", ") : "n/a"}</div>
        <div>Secure page: ${yes(window.isSecureContext)} · Fully Kiosk: ${window.fully ? "yes" : "no"} · ${/; wv\)/.test(ua) ? "Android WebView" : "browser"}${chromeV ? ` (Chrome ${chromeV})` : ""}</div>
        <div style="margin-top:6px;font-weight:700;">${verdict}</div>`;
      infoEl.style.display = "block";
      const close = infoEl.querySelector("[data-ls-close]");
      if (close) close.onclick = (e) => { e.stopPropagation(); finish(); clearSelection(); };
    };
    const timer = setInterval(() => { render(); if (Date.now() - started >= DURATION) finish(); }, 500);
    function finish() {
      clearInterval(timer);
      window.removeEventListener("deviceorientationabsolute", onAbs);
      window.removeEventListener("deviceorientation", onOri);
      window.removeEventListener("devicemotion", onMotion);
      if (aos) { try { aos.stop(); } catch (_) {} aos = null; }
    }
    render();
  }

  function updateCamera() {
    if (prefs.mode === "window") {
      setCameraFromAzAlt(prefs.windowAz, prefs.windowAlt);
    } else if (prefs.mode === "point" && sensor.got && sensor.f && sensor.u) {
      const f = sensor.f;
      const r = norm(cross(f, sensor.u));
      cam.f = f;
      cam.r = r;
      cam.u = cross(r, f);
    } else {
      setCameraFromAzAlt(prefs.chartAz, prefs.chartAlt);
    }
  }

  function fovKey() {
    return prefs.mode === "point" ? "pointFov" : prefs.mode === "window" ? "windowFov" : "chartFov";
  }
  function currentFov() {
    return prefs[fovKey()];
  }

  // ---------- projection ----------
  // Narrow views: gnomonic (like a camera; straight lines stay straight).
  // Wide views (over STEREO_FOV): stereographic, as planetarium software uses. A flat camera-style
  // picture stretches badly towards the edges past ~90°; stereographic keeps shapes true everywhere
  // (constellations at the sides look as they do in the middle) and altitude circles gently curved.
  const STEREO_FOV = 70;
  let K = 1, CX = 0, CY = 0, STEREO = false;
  function projXY(v, z) {
    if (STEREO) {
      const k = (2 * K) / (1 + z);
      return [CX + k * dot(v, cam.r), CY - k * dot(v, cam.u)];
    }
    return [CX + (K * dot(v, cam.r)) / z, CY - (K * dot(v, cam.u)) / z];
  }
  function project(v) {
    const z = dot(v, cam.f);
    if (z <= (STEREO ? -0.3 : 0.02)) return null;
    return projXY(v, z);
  }

  function unprojectDir(sx, sy) {
    const x = (sx - CX) / K, y = -(sy - CY) / K;
    if (STEREO) {
      const rho = Math.hypot(x, y);
      if (rho < 1e-9) return cam.f.slice();
      const c = 2 * Math.atan(rho / 2), sc = Math.sin(c) / rho, cc = Math.cos(c);
      return norm([cam.f[0] * cc + (x * cam.r[0] + y * cam.u[0]) * sc, cam.f[1] * cc + (x * cam.r[1] + y * cam.u[1]) * sc, cam.f[2] * cc + (x * cam.r[2] + y * cam.u[2]) * sc]);
    }
    return norm([cam.f[0] + x * cam.r[0] + y * cam.u[0], cam.f[1] + x * cam.r[1] + y * cam.u[1], cam.f[2] + x * cam.r[2] + y * cam.u[2]]);
  }

  // ---------- drawing ----------
  const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  function skyColour() {
    const s = sky.sunAlt;
    if (prefs.red) return s > -6 ? "#0a0505" : "#020101"; // stay near-black for night vision
    if (s > 0) return "#1d3557";
    if (s > -6) return "#132440";
    if (s > -12) return "#0a1730";
    if (s > -18) return "#060d1f";
    return "#02050d";
  }

  // How much the sky is lit: 0 = dark night, 1 = full daylight (from the Sun's altitude).
  function twilightLevel() {
    return clamp01((sky.sunAlt + 18) / 18) ** 2.2;
  }
  function moonLight() {
    const m = sky.bodies.find((b) => b.id === "Moon");
    if (!m || m.alt <= 0) return 0;
    return (Number.isFinite(m.phase) ? m.phase : 0.5) ** 1.5 * Math.sqrt(Math.sin(m.alt * DEG));
  }

  // Realistic sky: shaded per direction at low resolution, then smoothly scaled up.
  // Dark zenith, glow toward the horizon (haze + light pollution), twilight glow toward
  // the Sun, and moonlight brightening the whole sky with a halo round the Moon.
  let bgCan = null, bgCtx = null, bgImg = null;
  function drawSkyBackground() {
    const bw = 96, bh = Math.max(8, Math.round((bw * cssH) / Math.max(1, cssW)));
    if (!bgCan || bgCan.width !== bw || bgCan.height !== bh) {
      bgCan = document.createElement("canvas");
      bgCan.width = bw;
      bgCan.height = bh;
      bgCtx = bgCan.getContext("2d");
      bgImg = bgCtx.createImageData(bw, bh);
    }
    const sun = sky.bodies.find((b) => b.id === "Sun");
    const moon = sky.bodies.find((b) => b.id === "Moon");
    const S = sky.sunAlt;
    const day = twilightLevel();
    const glowAmt = clamp01((S + 13) / 13) * (S < 8 ? 1 : clamp01(1 - (S - 8) / 20));
    const mAmt = moonLight();
    const data = bgImg.data;
    const sx = cssW / bw, sy = cssH / bh;
    for (let j = 0; j < bh; j++) {
      for (let i = 0; i < bw; i++) {
        const v = unprojectDir((i + 0.5) * sx, (j + 0.5) * sy);
        const h = Math.max(0, v[2]);                      // sin(altitude)
        const hor = Math.exp(-h * 6);                      // 1 at the horizon, ~0.2 at 15°
        // Night: near-black zenith, faint grey-brown glow low down (haze + town lights).
        let r = 2 + 11 * hor, g = 4 + 13 * hor, b = 12 + 21 * hor;
        // Day / twilight blue, paler toward the horizon.
        if (day > 0) {
          r += day * (55 + 115 * hor);
          g += day * (105 + 90 * hor);
          b += day * (185 + 40 * hor);
        }
        // Orange glow on the Sun's side of the sky around sunset / sunrise.
        if (sun && glowAmt > 0) {
          const c = dot(v, sun.v);
          const near = Math.exp((c - 1) * 2.2) * Math.exp(-h * 4);
          r += glowAmt * near * 150;
          g += glowAmt * near * 70;
          b += glowAmt * near * 25;
        }
        // Moonlight: a blue-grey wash over the whole sky plus a halo round the Moon.
        if (mAmt > 0 && moon) {
          const halo = Math.exp((dot(v, moon.v) - 1) * 25);
          r += mAmt * (14 + 45 * halo);
          g += mAmt * (20 + 48 * halo);
          b += mAmt * (36 + 55 * halo);
        }
        const k = (j * bw + i) * 4;
        data[k] = r > 255 ? 255 : r;
        data[k + 1] = g > 255 ? 255 : g;
        data[k + 2] = b > 255 ? 255 : b;
        data[k + 3] = 255;
      }
    }
    bgCtx.putImageData(bgImg, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bgCan, 0, 0, cssW, cssH);
  }

  // Milky Way: the five outline levels stacked as faint fills, drawn small then blurred and
  // scaled up so the edges are soft. Fades out in twilight and moonlight, as it does for real.
  let mwCan = null, mwCtx = null, mwBlur = null, mwBlurCtx = null;
  function drawMilkyWay() {
    if (!sky.mwEnu.length) return;
    const vis = clamp01((-sky.sunAlt - 11) / 6) * (1 - 0.85 * clamp01(moonLight() * 1.4));
    if (vis <= 0.02) return;
    const scale = 0.2;
    const w = Math.max(8, Math.round(cssW * scale)), h = Math.max(8, Math.round(cssH * scale));
    if (!mwCan || mwCan.width !== w || mwCan.height !== h) {
      mwCan = document.createElement("canvas"); mwCan.width = w; mwCan.height = h; mwCtx = mwCan.getContext("2d");
      mwBlur = document.createElement("canvas"); mwBlur.width = w; mwBlur.height = h; mwBlurCtx = mwBlur.getContext("2d");
    }
    mwCtx.setTransform(1, 0, 0, 1, 0, 0);
    mwCtx.clearRect(0, 0, w, h);
    mwCtx.setTransform(scale, 0, 0, scale, 0, 0);
    const NEAR = 0.05;
    for (let lvl = 1; lvl <= 5; lvl++) {
      mwCtx.beginPath();
      for (const ring of sky.mwEnu) {
        if (ring.lvl !== lvl) continue;
        // Clip the ring against the plane just in front of the viewer, then project.
        const pts = ring.pts;
        const n = pts.length;
        let started = false, prev = pts[n - 1];
        let pz = dot(prev, cam.f);
        const emit = (v, z) => {
          const [x, y] = projXY(v, z);
          if (!started) { mwCtx.moveTo(x, y); started = true; } else mwCtx.lineTo(x, y);
        };
        for (let i = 0; i < n; i++) {
          const cur = pts[i];
          const cz = dot(cur, cam.f);
          if ((cz >= NEAR) !== (pz >= NEAR)) {
            const t = (NEAR - pz) / (cz - pz);
            emit([prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t, prev[2] + (cur[2] - prev[2]) * t], NEAR);
          }
          if (cz >= NEAR) emit(cur, cz);
          prev = cur;
          pz = cz;
        }
        if (started) mwCtx.closePath();
      }
      mwCtx.fillStyle = `rgba(200, 210, 240, ${0.06 + lvl * 0.017})`;
      mwCtx.fill("evenodd");
    }
    mwBlurCtx.clearRect(0, 0, w, h);
    mwBlurCtx.filter = "blur(3.5px)";
    mwBlurCtx.drawImage(mwCan, 0, 0);
    mwBlurCtx.filter = "none";
    ctx.save();
    ctx.globalAlpha = vis * (prefs.vis === "scope" ? 1 : 0.85) * (prefs.red ? 0.5 : 1);
    ctx.globalCompositeOperation = "lighter";
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(mwBlur, 0, 0, cssW, cssH);
    ctx.restore();
  }

  // Fixed landscape: low hills and clumps of trees along the horizon, same every night.
  const hash01 = (n) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
  const TREELINE = (() => {
    const out = new Float32Array(721); // every 0.5° of azimuth
    for (let k = 0; k <= 720; k++) {
      const az = k / 2;
      let hgt = 0.7 + 0.45 * Math.sin((az * 2 + 30) * DEG) + 0.3 * Math.sin((az * 5 + 110) * DEG) + 0.18 * Math.sin((az * 13 + 7) * DEG);
      const clump = hash01(Math.floor(az / 6));         // some stretches wooded, some open
      if (clump > 0.35) hgt += (0.5 + 1.3 * hash01(k)) * (0.6 + 0.4 * Math.sin(k * 1.7)) * clump;
      out[k] = Math.max(0.15, hgt);
    }
    out[720] = out[0];
    return out;
  })();

  function groundColour() {
    if (prefs.red) return "rgb(8, 6, 6)";
    const lift = twilightLevel() * 40 + moonLight() * 8;
    return `rgb(${Math.round(5 + lift * 0.55)}, ${Math.round(7 + lift * 0.7)}, ${Math.round(7 + lift * 0.6)})`;
  }

  // Ground = screen half-plane where the view ray points below the horizon, topped by the treeline.
  function drawGround() {
    const ux = cam.r[2], uy = cam.u[2], uz = cam.f[2];
    const below = (sx, sy) => ((sx - CX) / K) * ux + (-(sy - CY) / K) * uy + uz < 0;
    const corners = [[0, 0], [cssW, 0], [cssW, cssH], [0, cssH]];
    const poly = [];
    for (let i = 0; i < 4; i++) {
      const p = corners[i], q = corners[(i + 1) % 4];
      const pb = below(p[0], p[1]), qb = below(q[0], q[1]);
      if (pb) poly.push(p);
      if (pb !== qb) {
        // Edge crosses the horizon line: solve linear equation along the edge.
        const fp = ((p[0] - CX) / K) * ux + (-(p[1] - CY) / K) * uy + uz;
        const fq = ((q[0] - CX) / K) * ux + (-(q[1] - CY) / K) * uy + uz;
        const t = fp / (fp - fq);
        poly.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
      }
    }
    const fill = groundColour();
    ctx.fillStyle = fill;
    if (poly.length >= 3) {
      ctx.beginPath();
      ctx.moveTo(poly[0][0], poly[0][1]);
      for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0], poly[i][1]);
      ctx.closePath();
      ctx.fill();
    }

    // Treeline silhouette: a strip from the horizon up to the tree/hill height, in short runs
    // so parts behind the viewer are skipped cleanly.
    {
      const step = currentFov() < 40 ? 1 : 2; // in 0.5° units
      let run = [];
      const flush = () => {
        if (run.length >= 2) {
          ctx.beginPath();
          ctx.moveTo(run[0].top[0], run[0].top[1]);
          for (let i = 1; i < run.length; i++) ctx.lineTo(run[i].top[0], run[i].top[1]);
          for (let i = run.length - 1; i >= 0; i--) ctx.lineTo(run[i].base[0], run[i].base[1]);
          ctx.closePath();
          ctx.fill();
        }
        run = [];
      };
      for (let k = 0; k <= 720; k += step) {
        const az = k / 2;
        const top = project(enuFromAzAlt(az, TREELINE[k]));
        const base = project(enuFromAzAlt(az, -0.5));
        if (!top || !base) { flush(); continue; }
        run.push({ top, base });
      }
      flush();
    }

    // Cardinal points, standing just above the treeline with a short marker down to the horizon,
    // so the chart can be lined up with the real view.
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.lineJoin = "round";
    for (let i = 0; i < 8; i++) {
      const az = i * 45;
      const top = TREELINE[Math.round(az * 2) % 720];
      const p = project(enuFromAzAlt(az, top + 0.4));
      const h = project(enuFromAzAlt(az, 0));
      if (!p || p[0] < -20 || p[0] > cssW + 20 || p[1] < -40 || p[1] > cssH + 20) continue;
      const main = i % 2 === 0;
      const colour = i === 0 ? "#f87171" : prefs.red ? "rgba(252, 165, 165, 0.9)" : "rgba(220, 252, 231, 0.92)";
      if (h) {
        ctx.strokeStyle = colour;
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(h[0], h[1]);
        ctx.lineTo(p[0], p[1] - 1);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      ctx.font = `${main ? 800 : 700} ${main ? 17 : 13}px system-ui, sans-serif`;
      ctx.strokeStyle = "rgba(0, 0, 0, 0.85)";
      ctx.lineWidth = 3;
      ctx.strokeText(CARDINALS[i], p[0], p[1] - 2);
      ctx.fillStyle = colour;
      ctx.fillText(CARDINALS[i], p[0], p[1] - 2);
    }
  }

  function drawAltitudeRings() {
    ctx.strokeStyle = "rgba(148, 163, 184, 0.09)";
    ctx.lineWidth = 1;
    [30, 60].forEach((alt) => {
      ctx.beginPath();
      let started = false;
      for (let az = 0; az <= 360; az += 3) {
        const p = project(enuFromAzAlt(az, alt));
        if (!p) { started = false; continue; }
        if (!started) { ctx.moveTo(p[0], p[1]); started = true; } else ctx.lineTo(p[0], p[1]);
      }
      ctx.stroke();
    });
  }

  function selectedCon() {
    return selected && selected.kind === "con" ? selected.key : null;
  }

  function strokeConLines(filterCon) {
    ctx.beginPath();
    for (const l of sky.lineEnu) {
      if (filterCon && l.con !== filterCon) continue;
      const pts = l.pts;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        if (a[2] < -0.05 && b[2] < -0.05) continue;
        const pa = project(a), pb = project(b);
        if (!pa || !pb) continue;
        ctx.moveTo(pa[0], pa[1]);
        ctx.lineTo(pb[0], pb[1]);
      }
    }
    ctx.stroke();
  }

  function drawConstellationLines() {
    const sel = selectedCon();
    if (prefs.lines) {
      ctx.strokeStyle = sel ? "rgba(125, 160, 220, 0.2)" : "rgba(125, 160, 220, 0.32)";
      ctx.lineWidth = 1;
      strokeConLines(null);
    }
    if (sel) {
      // Tapped constellation: highlighted even when lines are switched off.
      ctx.strokeStyle = "rgba(186, 214, 255, 0.95)";
      ctx.lineWidth = 2.2;
      strokeConLines(sel);
    }
  }

  function drawConstellationLabels(fov) {
    const sel = selectedCon();
    if (!prefs.labels && !sel) return;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const size = fov > 90 ? 12 : fov > 50 ? 13 : 15;
    for (const c of sky.consEnu) {
      const isSel = c.abbr === sel;
      if (!isSel && (!prefs.labels || c.v[2] < 0.02)) continue;
      const p = project(c.v);
      if (!p || p[0] < 0 || p[0] > cssW || p[1] < 0 || p[1] > cssH) continue;
      ctx.font = `${isSel ? 800 : 700} ${isSel ? size + 3 : size}px system-ui, sans-serif`;
      if ("letterSpacing" in ctx) ctx.letterSpacing = "1.5px";
      ctx.fillStyle = isSel ? "rgba(219, 234, 254, 1)" : "rgba(165, 196, 245, 0.78)";
      ctx.fillText(c.name.toUpperCase(), p[0], p[1]);
      // English meaning underneath when it adds something (e.g. "Ursa Major" → "Great Bear").
      if ((isSel || fov <= 70) && c.en && c.en !== c.name) {
        if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
        ctx.font = `600 ${size - 2}px system-ui, sans-serif`;
        ctx.fillStyle = isSel ? "rgba(191, 219, 254, 0.95)" : "rgba(147, 180, 230, 0.6)";
        ctx.fillText(c.en, p[0], p[1] + size + 1);
      }
      if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
    }
  }

  // Galaxies, nebulae and clusters (Messier catalogue), each with its own symbol.
  function drawDsos(fov) {
    const limit = VIS[prefs.vis].dsoLimit;
    const zoom = Math.sqrt(POINT_FOV_DEFAULT / fov);
    ctx.lineWidth = 1.2;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const d of sky.dsoEnu) {
      if (d.mag > limit || d.v[2] < 0) continue;
      const p = project(d.v);
      if (!p || p[0] < -10 || p[0] > cssW + 10 || p[1] < -10 || p[1] > cssH + 10) continue;
      const r = Math.max(4, 5.5 * zoom);
      const isSel = selected && selected.kind === "dso" && selected.key === d.id;
      ctx.strokeStyle = isSel ? "#fde68a" : "rgba(253, 186, 116, 0.8)";
      ctx.beginPath();
      if (d.type === "s" || d.type === "e" || d.type === "i") {
        ctx.ellipse(p[0], p[1], r * 1.5, r * 0.75, -0.5, 0, Math.PI * 2);   // galaxy
      } else if (d.type === "gc") {
        ctx.arc(p[0], p[1], r, 0, Math.PI * 2);                              // globular: circle + cross
        ctx.moveTo(p[0] - r, p[1]); ctx.lineTo(p[0] + r, p[1]);
        ctx.moveTo(p[0], p[1] - r); ctx.lineTo(p[0], p[1] + r);
      } else if (d.type === "oc" || d.type === "pos") {
        ctx.setLineDash([2, 2]);                                             // open cluster: dotted circle
        ctx.arc(p[0], p[1], r * 1.1, 0, Math.PI * 2);
      } else if (d.type === "pn") {
        ctx.arc(p[0], p[1], r * 0.7, 0, Math.PI * 2);                        // planetary nebula
        ctx.moveTo(p[0] + r * 1.3, p[1]); ctx.lineTo(p[0] + r * 0.7, p[1]);
        ctx.moveTo(p[0] - r * 1.3, p[1]); ctx.lineTo(p[0] - r * 0.7, p[1]);
      } else {
        ctx.rect(p[0] - r, p[1] - r, r * 2, r * 2);                          // nebula / remnant: square
      }
      ctx.stroke();
      ctx.setLineDash([]);
      if (prefs.labels && (fov < 75 || d.mag < 5 || isSel)) {
        ctx.font = "600 10px system-ui, sans-serif";
        ctx.fillStyle = "rgba(253, 186, 116, 0.85)";
        ctx.fillText(d.name && (fov < 45 || isSel || d.mag < 5) ? `${d.id} ${d.name}` : d.id, p[0] + r + 4, p[1]);
      }
      hitTargets.push({ x: p[0], y: p[1], r: Math.max(14, r + 6), prio: 2, kind: "dso", key: d.id });
    }
  }

  // Faintest magnitude lost to a bright sky: twilight and moonlight wash out the faint stars.
  function skyLimitPenalty() {
    const S = sky.sunAlt;
    let p = S > -6 ? 4.5 : S > -12 ? 1.3 + ((S + 12) / 6) * 3.2 : S > -18 ? ((S + 18) / 6) * 1.3 : 0;
    p += 1.4 * moonLight();
    return p;
  }
  // Atmospheric extinction: stars low down shine through more air and look fainter.
  function extinction(sinAlt) {
    const s = Math.max(0.0, sinAlt);
    const airmass = 1 / (s + 0.025 * Math.exp(-11 * s));
    return 0.25 * (airmass - 1);
  }

  // Soft glow sprites, one per star colour, so bright stars bloom like they do to the eye.
  const glowSprites = new Map();
  function glowSprite(color) {
    let c = glowSprites.get(color);
    if (c) return c;
    c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, color);
    grad.addColorStop(0.18, color + "99");
    grad.addColorStop(0.45, color + "22");
    grad.addColorStop(1, color + "00");
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
    glowSprites.set(color, c);
    return c;
  }

  // One point of light: a sharp core plus a glow that grows with brightness.
  function drawPointLight(x, y, mag, color, zoomS, fade) {
    const flux = Math.pow(10, -0.4 * mag);
    const core = Math.max(0.6, (0.7 + 1.9 * Math.pow(flux, 0.25)) * zoomS);
    ctx.globalAlpha = fade * Math.min(1, 0.45 + 0.6 * Math.pow(flux, 0.2));
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, core, 0, Math.PI * 2);
    ctx.fill();
    if (mag < 3) {
      const R = core * (5 + Math.min(6, Math.pow(flux, 0.35) * 2.5));
      ctx.globalAlpha = fade * Math.min(0.8, 0.16 + 0.24 * Math.pow(flux, 0.5));
      ctx.drawImage(glowSprite(color), x - R, y - R, R * 2, R * 2);
    }
    ctx.globalAlpha = 1;
    return core;
  }

  function drawStars(fov) {
    const zoomS = Math.pow(POINT_FOV_DEFAULT / fov, 0.3);
    // Telescope mode shows fainter stars as you zoom in; naked eye stays at the eye's limit.
    const visLimit = VIS[prefs.vis].starLimit;
    const baseLimit = prefs.vis === "eye" ? visLimit : (fov > 95 ? 5.0 : fov > 60 ? 5.5 : visLimit);
    // A bright sky hides faint stars (a telescope cuts through some of it).
    // "All stars" ignores the bright sky so the full chart shows at any time.
    const limit = prefs.allStars ? baseLimit : baseLimit - skyLimitPenalty() * (prefs.vis === "scope" ? 0.7 : 1);
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const labelLimit = fov > 95 ? 2.6 : fov > 75 ? 3.1 : fov > 55 ? 3.6 : fov > 30 ? 4.3 : 5.2;
    const desigLimit = fov > 75 ? 2.4 : labelLimit; // Greek-letter names only for the brighter ones when wide
    const labelBoxes = [];
    for (let i = 0; i < starCount; i++) {
      const mag = starMag[i];
      if (mag > baseLimit) break; // catalogue is sorted brightest first
      const v = [sky.starEnu[i * 3], sky.starEnu[i * 3 + 1], sky.starEnu[i * 3 + 2]];
      if (v[2] < -0.01) continue;
      const p = project(v);
      if (!p || p[0] < -5 || p[0] > cssW + 5 || p[1] < -5 || p[1] > cssH + 5) continue;
      const name = starName(i);
      const label = name || starDesig(i);
      const eff = mag + extinction(v[2]);
      const fade = clamp01((limit - eff) / 1.0 + 0.15);
      if (fade <= 0) {
        // Washed out: still tappable if it's a named star, but not drawn.
        if (label) hitTargets.push({ x: p[0], y: p[1], r: 10, prio: 1, kind: "star", key: i });
        continue;
      }
      const r = drawPointLight(p[0], p[1], eff, starColor[i], zoomS, fade);
      if (label || mag < 3.5) hitTargets.push({ x: p[0], y: p[1], r: Math.max(10, r + 6), prio: 1, kind: "star", key: i });
      // Labels: more as you zoom in. Brightest first (catalogue order), skipping any that would
      // overlap a label already drawn, so a wide view doesn't turn into a wall of text.
      if (label && prefs.labels && fade > 0.35 && mag <= labelLimit && (name || mag <= desigLimit)) {
        ctx.font = name ? "500 11px system-ui, sans-serif" : "400 10px system-ui, sans-serif";
        const w = ctx.measureText(label).width;
        const box = [p[0] + r + 3, p[1] - 7, p[0] + r + 5 + w, p[1] + 7];
        if (!labelBoxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) {
          labelBoxes.push(box);
          ctx.fillStyle = name ? "rgba(226, 232, 240, 0.72)" : "rgba(203, 213, 225, 0.5)";
          ctx.fillText(label, p[0] + r + 4, p[1]);
        }
      }
    }
  }

  function drawMoon(b, p, radius) {
    // Bright limb points at the Sun: find the Sun's direction on screen along the sky.
    const sun = sky.bodies.find((x) => x.id === "Sun");
    let angle = 0;
    if (sun) {
      const d = dot(sun.v, b.v);
      const t = norm([sun.v[0] - b.v[0] * d, sun.v[1] - b.v[1] * d, sun.v[2] - b.v[2] * d]);
      const p2 = project(norm([b.v[0] + t[0] * 0.01, b.v[1] + t[1] * 0.01, b.v[2] + t[2] * 0.01]));
      if (p2) angle = Math.atan2(p2[1] - p[1], p2[0] - p[0]);
    }
    const f = Number.isFinite(b.phase) ? b.phase : 0.5;
    // Glow round the Moon, stronger the fuller it is.
    const baseAlpha = ctx.globalAlpha;
    ctx.globalAlpha = baseAlpha * (0.25 + 0.6 * f);
    const R = radius * (4 + 5 * f);
    ctx.drawImage(glowSprite("#e8e6df"), p[0] - R, p[1] - R, R * 2, R * 2);
    ctx.globalAlpha = baseAlpha;
    ctx.save();
    ctx.translate(p[0], p[1]);
    ctx.rotate(angle);
    ctx.fillStyle = "rgba(70, 76, 90, 0.35)"; // faint earthshine on the dark side
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ebe8df";
    ctx.beginPath();
    ctx.arc(0, 0, radius, -Math.PI / 2, Math.PI / 2, false);
    ctx.ellipse(0, 0, Math.max(0.01, radius * Math.abs(1 - 2 * f)), radius, 0, Math.PI / 2, -Math.PI / 2, f < 0.5);
    ctx.fill();
    ctx.restore();
  }

  function drawBodies(fov) {
    const zoom = Math.sqrt(POINT_FOV_DEFAULT / fov);
    const zoomS = Math.pow(POINT_FOV_DEFAULT / fov, 0.3);
    for (const b of sky.bodies) {
      if (prefs.vis === "eye" && SCOPE_ONLY_BODIES[b.id]) continue; // too faint to see unaided
      const p = project(b.v);
      if (!p || p[0] < -30 || p[0] > cssW + 30 || p[1] < -30 || p[1] > cssH + 30) continue;
      const belowHorizon = b.alt < 0;
      const fade = belowHorizon ? 0.35 : 1;
      let r;
      if (b.id === "Moon" || b.id === "Sun") {
        r = Math.max(b.size * zoom, K * Math.tan(0.26 * DEG)); // true size when zoomed in
        ctx.globalAlpha = fade;
        if (b.id === "Moon") drawMoon(b, p, r);
        else {
          const R = r * 6;
          ctx.drawImage(glowSprite("#fde047"), p[0] - R, p[1] - R, R * 2, R * 2);
          ctx.fillStyle = "#fff7d6";
          ctx.beginPath();
          ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      } else {
        // Planets look like bright, steady stars to the eye.
        const mag = (Number.isFinite(b.mag) ? b.mag : 1) + (belowHorizon ? 0 : extinction(b.v[2]));
        r = drawPointLight(p[0], p[1], mag, b.color, zoomS * 1.1, fade);
        if (b.id === "Saturn" && fov <= 20) {
          ctx.globalAlpha = fade;
          ctx.strokeStyle = b.color;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.ellipse(p[0], p[1], r * 2.2, r * 0.8, -0.35, 0, Math.PI * 2);
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
      ctx.globalAlpha = fade;
      ctx.font = "700 12px system-ui, sans-serif";
      ctx.fillStyle = b.color;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(belowHorizon ? `${b.label} (below horizon)` : b.label, p[0] + r + 6, p[1]);
      ctx.globalAlpha = 1;
      hitTargets.push({ x: p[0], y: p[1], r: Math.max(16, r + 8), prio: 3, kind: "body", key: b.id, body: b });
    }
  }

  // Aircraft silhouettes, made once per shape + colour from the map's own icons.
  const spriteCache = new Map();
  function aircraftSprite(a) {
    if (typeof window.HOSAC_aircraftIcon !== "function") return null;
    let info;
    try { info = window.HOSAC_aircraftIcon(a.ac); } catch (_) { return null; }
    if (!info) return null;
    const key = `${info.shape}|${a.color}`;
    let sp = spriteCache.get(key);
    if (!sp) {
      const img = new Image();
      img.onload = () => { dirty = true; };
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(info.svg(a.color, "#0b0303"));
      sp = { img };
      spriteCache.set(key, sp);
      if (spriteCache.size > 120) spriteCache.delete(spriteCache.keys().next().value);
    }
    return { img: sp.img, size: info.size };
  }

  function drawAircraft() {
    if (!prefs.aircraft) return;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const a of aircraftList) {
      const p = project(a.v);
      if (!p || p[0] < -20 || p[0] > cssW + 20 || p[1] < -20 || p[1] > cssH + 20) continue;
      const isSel = selected && selected.kind === "aircraft" && selected.key === a.id;
      const icon = aircraftSprite(a);
      let size = 16;
      if (icon && icon.img.complete && icon.img.naturalWidth) {
        // Same silhouette and weight class as the map (light aircraft small, heavies big), a little smaller.
        size = Math.round(icon.size * 0.8);
        let ang = 0;
        const q = a.vAhead ? project(a.vAhead) : null;
        if (q) ang = Math.atan2(q[0] - p[0], -(q[1] - p[1])); // screen angle of travel, 0 = up the screen
        ctx.save();
        ctx.translate(p[0], p[1]);
        ctx.rotate(ang);
        ctx.drawImage(icon.img, -size / 2, -size / 2, size, size);
        ctx.restore();
      } else {
        // Icon still loading (or no map icons): the old diamond.
        ctx.fillStyle = a.color;
        ctx.strokeStyle = "rgba(0,0,0,0.6)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(p[0], p[1] - 6);
        ctx.lineTo(p[0] + 5, p[1]);
        ctx.lineTo(p[0], p[1] + 6);
        ctx.lineTo(p[0] - 5, p[1]);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
      if (isSel) {
        ctx.strokeStyle = a.color;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(p[0], p[1], size / 2 + 6, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (prefs.labels || isSel) {
        ctx.font = "600 11px system-ui, sans-serif";
        ctx.fillStyle = a.color;
        const alt = a.altFt >= 1000 ? `${Math.round(a.altFt / 100) / 10}k ft` : `${Math.round(a.altFt)} ft`;
        const type = a.ac && a.ac.t ? ` · ${String(a.ac.t).trim()}` : "";
        ctx.fillText(`${a.callsign || "?"}${type} · ${alt}`, p[0] + size / 2 + 5, p[1]);
      }
      hitTargets.push({ x: p[0], y: p[1], r: 18, prio: 4, kind: "aircraft", key: a.id, aircraft: a });
    }
  }

  // The track of a pass across the sky: solid where it can be seen, dashed where it can't.
  function drawPassPath(pass, color) {
    if (!pass || !pass.path || pass.path.length < 2) return;
    ctx.save();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = color;
    let prev = null;
    for (const pt of pass.path) {
      const p = project(enuFromAzAlt(pt[0], pt[1]));
      if (p && prev && prev.p) {
        ctx.globalAlpha = pt[3] ? 0.85 : 0.35;
        ctx.setLineDash(pt[3] ? [] : [4, 5]);
        ctx.beginPath();
        ctx.moveTo(prev.p[0], prev.p[1]);
        ctx.lineTo(p[0], p[1]);
        ctx.stroke();
      }
      prev = { p };
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = color;
    ctx.font = "600 11px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    // One-minute ticks along the visible part, with start and end times.
    for (const pt of pass.path) {
      if (!pt[3] || Math.round((pt[2] - pass.path[0][2]) / 1000) % 60 !== 0) continue;
      const p = project(enuFromAzAlt(pt[0], pt[1]));
      if (!p) continue;
      ctx.beginPath();
      ctx.arc(p[0], p[1], 2, 0, Math.PI * 2);
      ctx.fill();
    }
    if (pass.visible) {
      const a = project(enuFromAzAlt(pass.visStartAz, pass.path.find((pt) => pt[2] === pass.visStart)[1]));
      const b = project(enuFromAzAlt(pass.visEndAz, pass.path.find((pt) => pt[2] === pass.visEnd)[1]));
      ctx.textAlign = "left";
      if (a) ctx.fillText(`appears ${hhmm(pass.visStart)}`, a[0] + 7, a[1] - 9);
      if (b) ctx.fillText(`fades ${hhmm(pass.visEnd)}`, b[0] + 7, b[1] - 9);
    }
    ctx.restore();
  }

  function drawSatellites(now, fov) {
    satsMoving = false;
    if (!prefs.sats || !S) return;
    const darkSky = sky.sunAlt < SAT_DARK_SUN_ALT;

    // ISS (or the selected satellite): show the path of a pass in progress or due within 20 min.
    const pathIds = [ISS_ID];
    if (selected && selected.kind === "sat" && selected.key !== ISS_ID) pathIds.push(selected.key);
    if (prefs.mode === "window" && windowAlert && !pathIds.includes(windowAlert.sat.id)) pathIds.push(windowAlert.sat.id);
    for (const id of pathIds) {
      const list = getPasses(id);
      const isSelId = selected && selected.kind === "sat" && selected.key === id;
      // The ISS: a pass in progress or due within 20 min. A chosen satellite: its next visible pass.
      const p = list && (list.find((x) => x.start - now < 20 * 60e3 && x.end > now) || (isSelId ? list.find((x) => x.visible && x.end > now) : null));
      if (p) drawPassPath(p, id === ISS_ID ? "#fde68a" : "#bae6fd");
    }

    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const s of satList) {
      const { sat, st } = s;
      if (st.el < 0) continue;
      const isSel = selected && selected.kind === "sat" && selected.key === sat.id;
      const visibleNow = st.lit && darkSky;
      if (!isSel && !sat.info && !sat.group) {
        if (!visibleNow) continue;                                                       // can't be seen: skip
        if (prefs.vis === "eye" && (s.mag == null || s.mag > VIS.eye.starLimit)) continue; // too faint unaided
      }
      const f = Math.max(0, Math.min(2, (now - s.t0) / 1000));
      const v = norm([st.v[0] + (s.v1[0] - st.v[0]) * f, st.v[1] + (s.v1[1] - st.v[1]) * f, st.v[2] + (s.v1[2] - st.v[2]) * f]);
      const p = project(v);
      if (!p || p[0] < -20 || p[0] > cssW + 20 || p[1] < -20 || p[1] > cssH + 20) continue;
      satsMoving = true;
      const color = sat.info ? sat.info.color : sat.group && SAT_GROUPS[sat.group].color ? SAT_GROUPS[sat.group].color : "#f1f5f9";
      if (visibleNow) {
        const r = s.mag != null ? Math.max(1.6, Math.min(5, 3.2 - s.mag * 0.55)) : 2;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.5;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(p[0], p[1], r + 4, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      } else {
        // In Earth's shadow (or a bright sky): invisible to the eye, so a hollow marker.
        ctx.strokeStyle = "#94a3b8";
        ctx.globalAlpha = 0.7;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(p[0], p[1], 3.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      if (isSel || (prefs.labels && (sat.info || visibleNow || (sat.group && satList.length < 60)))) {
        ctx.font = sat.info ? "700 12px system-ui, sans-serif" : "600 10px system-ui, sans-serif";
        ctx.fillStyle = visibleNow ? color : "#94a3b8";
        const note = !st.lit ? " (in Earth's shadow)" : (!darkSky && sat.info ? " (sky too bright)" : "");
        ctx.fillText(`🛰 ${satLabel(sat)}${sat.info ? note : ""}`, p[0] + 9, p[1]);
      }
      hitTargets.push({ x: p[0], y: p[1], r: 16, prio: 4, kind: "sat", key: sat.id });
    }
  }

  // Banner: next visible ISS pass, with a countdown; "now" while it's crossing.
  function updatePassBanner(now) {
    const el = host && host.querySelector("#livesky-pass");
    if (!el) return;
    const list = prefs.sats && sats.length ? getPasses(ISS_ID) : null;
    let text = "", hot = false, target = null;
    const winText = prefs.mode === "window" ? windowBannerText(now) : null;
    if (winText) {
      text = winText.text;
      hot = winText.hot;
    } else if (prefs.mode === "window" && clock.speed !== 1) {
      text = `⏩ Time-lapse ×${clock.speed}: aircraft hidden. Tap ⏩ until ▶ Live to return to now.`;
    } else if (list) {
      const live = satList.find((s) => s.sat.id === ISS_ID);
      const nowVis = live && live.st.el >= 0 && live.st.lit && sky.sunAlt < SAT_DARK_SUN_ALT;
      const next = list.find((p) => p.visible && p.visEnd > now && p.visMaxEl >= 15) || list.find((p) => p.visible && p.visEnd > now);
      if (nowVis) {
        text = `🛰 ISS over you now · look ${cardinal16(live.st.az)}, ${Math.round(live.st.el)}° up${live.mag != null ? ` · mag ${live.mag.toFixed(1)}` : ""}`;
        hot = true;
        target = { az: live.st.az, alt: live.st.el };
      } else if (next) {
        const until = next.visStart - now;
        hot = until < 10 * 60e3;
        text = until <= 0
          ? `🛰 ISS crossing now · look ${cardinal16(next.visMaxAz)}, up to ${Math.round(next.visMaxEl)}°`
          : `🛰 Next ISS pass: ${dayLabel(next.visStart)} ${hhmm(next.visStart)} · from ${cardinal16(next.visStartAz)} · up to ${Math.round(next.visMaxEl)}°${next.mag != null ? ` · mag ${next.mag.toFixed(1)}` : ""} · in ${fmtCountdown(until)}`;
        target = { az: next.visMaxAz, alt: next.visMaxEl };
      } else {
        text = `🛰 No good ISS passes in the next ${PASS_HOURS / 24} days`;
      }
    }
    if (el._text !== text || el._hot !== hot) {
      el._text = text;
      el._hot = hot;
      el.textContent = text;
      el.style.display = text ? "block" : "none";
      el.style.background = hot ? "rgba(127,29,29,0.92)" : "rgba(10,4,4,0.8)";
      el.style.color = hot ? "#fff1f2" : "#fca5a5";
      el.style.borderColor = hot ? "#f87171" : "rgba(248,113,113,0.35)";
    }
    el._target = target;
  }

  function drawSelectionRing() {
    if (!selected || selected.kind === "aircraft") return;
    const t = hitTargets.find((h) => h.kind === selected.kind && h.key === selected.key);
    if (!t) return;
    ctx.strokeStyle = "rgba(252, 165, 165, 0.9)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(t.x, t.y, Math.max(12, t.r - 2), 0, Math.PI * 2);
    ctx.stroke();
  }

  // Aurora (aurora.js says it could be seen from here): a green glow along the low northern sky,
  // and if that part of the sky is off screen, an arrow at the edge saying where to look.
  function drawAurora() {
    const a = window.HOSAC_aurora;
    if (!a || !a.alertWorthy || clock.speed !== 1) return;
    const strong = a.state === "likely";
    const c0 = a.lookAz;
    ctx.save();
    let anyOnScreen = false;
    const step = 3;
    for (let d = -70; d < 70; d += step) {
      const az1 = c0 + d, az2 = c0 + d + step;
      const fade = Math.cos((d + step / 2) / 70 * Math.PI / 2); // strongest straight north
      const top = strong ? 28 : 18;
      const p1 = project(enuFromAzAlt(az1, 0)), p2 = project(enuFromAzAlt(az2, 0));
      const q1 = project(enuFromAzAlt(az1, top)), q2 = project(enuFromAzAlt(az2, top));
      if (!p1 || !p2 || !q1 || !q2) continue;
      const on = [p1, p2, q1, q2].some((p) => p[0] >= 0 && p[0] <= cssW && p[1] >= 0 && p[1] <= cssH);
      if (!on) continue;
      anyOnScreen = true;
      const g = ctx.createLinearGradient((p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2, (q1[0] + q2[0]) / 2, (q1[1] + q2[1]) / 2);
      g.addColorStop(0, `rgba(34,197,94,${(strong ? 0.42 : 0.26) * fade})`);
      g.addColorStop(0.6, `rgba(74,222,128,${(strong ? 0.18 : 0.1) * fade})`);
      g.addColorStop(1, "rgba(168,85,247,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(p1[0], p1[1]); ctx.lineTo(p2[0], p2[1]); ctx.lineTo(q2[0], q2[1]); ctx.lineTo(q1[0], q1[1]);
      ctx.closePath();
      ctx.fill();
    }
    const label = `🌌 Aurora ${strong ? "likely" : "possible"} — look ${cardinal16(c0)}, low`;
    ctx.font = "800 13px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const lp = project(enuFromAzAlt(c0, strong ? 14 : 9));
    if (anyOnScreen && lp && lp[0] > 40 && lp[0] < cssW - 40 && lp[1] > 90 && lp[1] < cssH - 60) {
      ctx.fillStyle = "rgba(5,46,22,0.85)";
      const w = ctx.measureText(label).width + 18;
      ctx.fillRect(lp[0] - w / 2, lp[1] - 12, w, 24);
      ctx.fillStyle = "#86efac";
      ctx.fillText(label, lp[0], lp[1]);
    } else if (!anyOnScreen) {
      // North is off screen: small banner at the side towards it.
      const v = enuFromAzAlt(c0, 10);
      let x = dot(v, cam.r);
      const rel = ((c0 - azAltFromEnu(cam.f).az + 540) % 360) - 180;
      if (dot(v, cam.f) <= 0.05) x = rel < 0 ? -1 : 1;
      const left = x < 0;
      const w = ctx.measureText(label).width + 34;
      const bx = left ? 10 : cssW - w - 10, by = cssH - 120;
      ctx.fillStyle = "rgba(5,46,22,0.9)";
      ctx.strokeStyle = "#22c55e";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(bx, by, w, 26, 13); else ctx.rect(bx, by, w, 26);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#86efac";
      ctx.textAlign = left ? "left" : "right";
      ctx.fillText(`${left ? "◀ " : ""}${label}${left ? "" : " ▶"}`, left ? bx + 9 : bx + w - 9, by + 13.5);
    }
    ctx.restore();
  }

  // Edge arrow for the selected satellite / planet / aircraft when it's up but outside the view:
  // points the way to turn, with its name, direction and height. Tap it to turn there (Chart mode).
  let pointerHit = null;
  function selectedDirection(now) {
    if (!selected) return null;
    if (selected.kind === "sat") {
      const s = satList.find((x) => x.sat.id === selected.key);
      if (!s || s.st.el < 0) return null;
      const f = Math.max(0, Math.min(2, (now - s.t0) / 1000));
      const st = s.st;
      return { v: norm([st.v[0] + (s.v1[0] - st.v[0]) * f, st.v[1] + (s.v1[1] - st.v[1]) * f, st.v[2] + (s.v1[2] - st.v[2]) * f]), name: satLabel(s.sat), color: s.sat.info ? s.sat.info.color : "#fde68a" };
    }
    if (selected.kind === "aircraft") {
      const a = aircraftList.find((x) => x.id === selected.key);
      return a ? { v: a.v, name: a.callsign || "Aircraft", color: a.color } : null;
    }
    if (selected.kind === "body") {
      const b = sky.bodies.find((x) => x.id === selected.key);
      return b && b.alt > -1 ? { v: b.v, name: b.label, color: b.color } : null;
    }
    return null;
  }

  function drawSelectedPointer(now) {
    pointerHit = null;
    const d = selectedDirection(now);
    if (!d) return;
    const p = project(d.v);
    if (p && p[0] >= 0 && p[0] <= cssW && p[1] >= 0 && p[1] <= cssH) return; // in view: the ring shows it
    // Which way to turn: its position in the camera's right/up plane (works behind you too).
    let x = dot(d.v, cam.r), y = dot(d.v, cam.u);
    const hz0 = azAltFromEnu(d.v), fwd = azAltFromEnu(cam.f);
    if (dot(d.v, cam.f) <= 0.05) {
      // Behind you: point left or right (the shorter way round), tilted a little up or down.
      const rel = ((hz0.az - fwd.az + 540) % 360) - 180;
      x = rel < 0 ? -1 : 1;
      y = Math.max(-0.6, Math.min(0.6, (hz0.alt - fwd.alt) / 90));
    }
    if (Math.hypot(x, y) < 1e-3) { x = 0; y = -1; }
    const ang = Math.atan2(x, y); // 0 = up the screen, clockwise positive
    const dx = Math.sin(ang), dy = -Math.cos(ang);
    // Keep clear of the buttons at the top and the readout / banner at the bottom.
    const top = 92, bottom = cssH - 84, left = 70, right = cssW - 70;
    const cx = cssW / 2, cy = (top + bottom) / 2;
    const kx = dx > 0 ? (right - cx) / dx : dx < 0 ? (left - cx) / dx : Infinity;
    const ky = dy > 0 ? (bottom - cy) / dy : dy < 0 ? (top - cy) / dy : Infinity;
    const k = Math.max(0, Math.min(kx, ky));
    const ax = cx + dx * k, ay = cy + dy * k;
    const hz = azAltFromEnu(d.v);
    const text = `${d.name} · ${cardinal16(hz.az)} · ${Math.round(hz.alt)}° up`;

    ctx.save();
    ctx.font = "800 13px system-ui, sans-serif";
    const tw = ctx.measureText(text).width;
    // Label box sits beside the arrow, nudged inwards so it stays on screen.
    const bw = tw + 18, bh = 24;
    let bx = ax - bw / 2 - dx * (bw / 2 + 4), by = ay - bh / 2 - dy * 26;
    bx = Math.max(6, Math.min(cssW - bw - 6, bx));
    by = Math.max(top - 30, Math.min(cssH - bh - 60, by));
    const pulse = 0.65 + 0.35 * Math.sin(Date.now() / 300);
    // Arrow
    ctx.translate(ax, ay);
    ctx.rotate(ang);
    ctx.fillStyle = d.color;
    ctx.globalAlpha = pulse;
    ctx.beginPath();
    ctx.moveTo(0, -16);
    ctx.lineTo(13, 8);
    ctx.lineTo(0, 2);
    ctx.lineTo(-13, 8);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#0b0303";
    ctx.stroke();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Label
    ctx.fillStyle = "rgba(10,4,4,0.9)";
    ctx.strokeStyle = d.color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 12); else ctx.rect(bx, by, bw, bh);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = d.color;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(text, bx + 9, by + bh / 2 + 0.5);
    ctx.restore();
    pointerHit = { x: ax, y: ay, bx, by, bw, bh, az: hz.az, alt: hz.alt };
    satsMoving = true; // keep redrawing so the arrow follows (and pulses)
  }

  // Victorian brass compass, bottom right. The card turns so the direction you're facing is at the
  // top under the lubber mark; its fleur-de-lis always points to true north. The card and bezel are
  // drawn once into small offscreen canvases (per size and colour scheme) and only rotated per frame.
  let compassCache = null;
  function compassPalette(red) {
    return red ? {
      face0: "#2a0c0b", face1: "#160505", ink: "#b45353", inkSoft: "rgba(180, 83, 83, 0.7)", north: "#f87171",
      cardD: "#3b0f0e", cardL: "#7f2a24", interD: "#4c1513", interL: "#8f3a2e", minorD: "#330d0c", minorL: "#5e1d19",
      edge: "#120404", brass: ["#2b0a09", "#6b1f1a", "#3a0d0c", "#1a0505"], boss0: "#8f3a2e", boss1: "#2b0a09", glint: 0.05
    } : {
      face0: "#f6ecd2", face1: "#d8c497", ink: "#2b2117", inkSoft: "rgba(43, 33, 23, 0.65)", north: "#9b1c1c",
      cardD: "#231b13", cardL: "#efe3c2", interD: "#7a5a22", interL: "#e3c77f", minorD: "#5b4a35", minorL: "#d2bf98",
      edge: "#3b2d1c", brass: ["#5c4318", "#f1d688", "#a37b2f", "#4a3410"], boss0: "#f5dd95", boss1: "#7a5a22", glint: 0.18
    };
  }
  function buildCompass(R, red) {
    const P = compassPalette(red);
    const size = Math.ceil((R * 2 + 6) * dpr);
    const mk = () => { const c = document.createElement("canvas"); c.width = c.height = size; const g = c.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.translate(R + 3, R + 3); return [c, g]; };
    const Rc = R * 0.8; // card radius, inside the brass bezel

    // Bezel: brass ring with bevelled edges.
    const [bez, b] = mk();
    const lg = b.createLinearGradient(-R, -R, R, R);
    lg.addColorStop(0, P.brass[1]); lg.addColorStop(0.35, P.brass[2]); lg.addColorStop(0.6, P.brass[1]); lg.addColorStop(1, P.brass[0]);
    b.shadowColor = "rgba(0,0,0,0.6)"; b.shadowBlur = 6; b.shadowOffsetY = 2;
    b.beginPath(); b.arc(0, 0, R, 0, Math.PI * 2); b.fillStyle = lg; b.fill();
    b.shadowColor = "transparent";
    b.lineWidth = 1.2; b.strokeStyle = P.brass[3]; b.stroke();
    b.beginPath(); b.arc(0, 0, R - 3, 0, Math.PI * 2); b.strokeStyle = "rgba(255,240,200,0.35)"; b.lineWidth = 1; b.stroke();
    const ig = b.createLinearGradient(R, R, -R, -R);
    ig.addColorStop(0, P.brass[1]); ig.addColorStop(1, P.brass[0]);
    b.beginPath(); b.arc(0, 0, Rc + 2.5, 0, Math.PI * 2); b.lineWidth = 3; b.strokeStyle = ig; b.stroke();
    // little screw heads round the bezel
    for (let i = 0; i < 4; i++) {
      const a = (i * 90 + 45) * DEG, x = Math.cos(a) * (R * 0.9), y = Math.sin(a) * (R * 0.9);
      b.beginPath(); b.arc(x, y, 1.8, 0, Math.PI * 2); b.fillStyle = P.brass[3]; b.fill();
      b.beginPath(); b.moveTo(x - 1.3, y - 1.3); b.lineTo(x + 1.3, y + 1.3); b.strokeStyle = P.brass[1]; b.lineWidth = 0.6; b.stroke();
    }

    // Card: parchment face, degree ring, letters, rose, fleur-de-lis.
    const [card, g] = mk();
    const fg = g.createRadialGradient(-Rc * 0.25, -Rc * 0.3, Rc * 0.1, 0, 0, Rc);
    fg.addColorStop(0, P.face0); fg.addColorStop(1, P.face1);
    g.beginPath(); g.arc(0, 0, Rc, 0, Math.PI * 2); g.fillStyle = fg; g.fill();
    g.strokeStyle = P.ink; g.lineWidth = 0.8;
    for (const f of [0.97, 0.84, 0.62]) { g.beginPath(); g.arc(0, 0, Rc * f, 0, Math.PI * 2); g.stroke(); }
    for (let d = 0; d < 360; d += 5) {
      const a = d * DEG, len = d % 30 === 0 ? 0.11 : d % 10 === 0 ? 0.08 : 0.05;
      g.beginPath();
      g.moveTo(Math.sin(a) * Rc * 0.97, -Math.cos(a) * Rc * 0.97);
      g.lineTo(Math.sin(a) * Rc * (0.97 - len), -Math.cos(a) * Rc * (0.97 - len));
      g.lineWidth = d % 30 === 0 ? 1 : 0.6; g.strokeStyle = P.ink; g.stroke();
    }
    // Rose points: each a kite split into a dark and a light half.
    const point = (deg, len, w, dark, light) => {
      g.save(); g.rotate(deg * DEG);
      g.beginPath(); g.moveTo(0, 0); g.lineTo(0, -len); g.lineTo(-w, -w); g.closePath(); g.fillStyle = dark; g.fill();
      g.beginPath(); g.moveTo(0, 0); g.lineTo(0, -len); g.lineTo(w, -w); g.closePath(); g.fillStyle = light; g.fill();
      g.beginPath(); g.moveTo(-w, -w); g.lineTo(0, -len); g.lineTo(w, -w); g.lineWidth = 0.6; g.strokeStyle = P.edge; g.stroke();
      g.restore();
    };
    for (let i = 0; i < 16; i++) if (i % 2) point(i * 22.5, Rc * 0.4, Rc * 0.05, P.minorD, P.minorL);
    for (let i = 0; i < 4; i++) point(45 + i * 90, Rc * 0.5, Rc * 0.085, P.interD, P.interL);
    for (let i = 0; i < 4; i++) point(i * 90, Rc * 0.62, Rc * 0.12, P.cardD, P.cardL);
    g.beginPath(); g.arc(0, 0, Rc * 0.2, 0, Math.PI * 2); g.lineWidth = 0.7; g.strokeStyle = P.inkSoft; g.stroke();
    // Letters E, S, W in the ring; north gets a fleur-de-lis.
    g.fillStyle = P.ink; g.textAlign = "center"; g.textBaseline = "middle";
    g.font = `700 ${Math.round(Rc * 0.19)}px Georgia, "Times New Roman", serif`;
    for (const [lbl, deg] of [["E", 90], ["S", 180], ["W", 270]]) {
      g.save(); g.rotate(deg * DEG); g.fillText(lbl, 0, -Rc * 0.73); g.restore();
    }
    g.save(); g.translate(0, -Rc * 0.73); g.scale(Rc / 60, Rc / 60); g.fillStyle = P.north;
    g.beginPath(); // centre petal
    g.moveTo(0, -11); g.bezierCurveTo(5, -6, 5, -1, 1.6, 3); g.lineTo(-1.6, 3); g.bezierCurveTo(-5, -1, -5, -6, 0, -11); g.fill();
    for (const s of [-1, 1]) { // side curls
      g.beginPath();
      g.moveTo(s * 1.5, 2.5); g.bezierCurveTo(s * 4, -4, s * 11, -5, s * 9.5, 1); g.bezierCurveTo(s * 9, 3.5, s * 6, 3, s * 6.5, 1);
      g.bezierCurveTo(s * 7, -1, s * 4, 0, s * 2.5, 4.5); g.closePath(); g.fill();
    }
    g.fillRect(-5, 3.2, 10, 2.2); // band
    g.beginPath(); g.moveTo(-1.6, 5.4); g.lineTo(1.6, 5.4); g.lineTo(0, 9); g.closePath(); g.fill();
    g.restore();
    // Brass boss at the pivot.
    const bg = g.createRadialGradient(-1, -1, 0.5, 0, 0, Rc * 0.08);
    bg.addColorStop(0, P.boss0); bg.addColorStop(1, P.boss1);
    g.beginPath(); g.arc(0, 0, Rc * 0.08, 0, Math.PI * 2); g.fillStyle = bg; g.fill();
    g.lineWidth = 0.6; g.strokeStyle = P.edge; g.stroke();

    return { key: `${R}|${red}|${dpr}`, bez, card, size, R, Rc, P };
  }

  function drawCompass() {
    const R = Math.round(Math.max(44, Math.min(70, Math.min(cssW, cssH) * 0.11)));
    if (cssW < R * 5) return;
    if (!compassCache || compassCache.key !== `${R}|${prefs.red}|${dpr}`) compassCache = buildCompass(R, prefs.red);
    const C = compassCache, P = C.P;
    const cx = cssW - R - 14, cy = cssH - R - 14;
    const head = azAltFromEnu(cam.f).az;
    const half = C.size / dpr / 2;
    ctx.save();
    ctx.drawImage(C.bez, cx - half, cy - half, C.size / dpr, C.size / dpr);
    ctx.translate(cx, cy);
    ctx.rotate(-head * DEG);
    ctx.drawImage(C.card, -half, -half, C.size / dpr, C.size / dpr);
    ctx.restore();
    // Lubber mark: the direction you're facing.
    ctx.save();
    ctx.translate(cx, cy);
    ctx.fillStyle = P.north;
    ctx.strokeStyle = P.edge;
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(-5, -R + 1); ctx.lineTo(5, -R + 1); ctx.lineTo(0, -C.Rc + 3); ctx.closePath();
    ctx.fill(); ctx.stroke();
    // Glass: a soft highlight across the top left.
    ctx.globalAlpha = P.glint;
    const gl = ctx.createLinearGradient(-C.Rc, -C.Rc, 0, 0);
    gl.addColorStop(0, "#ffffff"); gl.addColorStop(1, "rgba(255,255,255,0)");
    ctx.beginPath(); ctx.arc(0, 0, C.Rc - 1, Math.PI * 1.05, Math.PI * 1.75); ctx.arc(0, 0, C.Rc * 0.55, Math.PI * 1.75, Math.PI * 1.05, true); ctx.closePath();
    ctx.fillStyle = gl; ctx.fill();
    ctx.restore();
  }

  function drawReticle() {
    if (prefs.mode !== "point") return;
    ctx.strokeStyle = "rgba(248, 113, 113, 0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(CX, CY, 14, 0, Math.PI * 2);
    ctx.moveTo(CX - 22, CY); ctx.lineTo(CX - 8, CY);
    ctx.moveTo(CX + 8, CY); ctx.lineTo(CX + 22, CY);
    ctx.moveTo(CX, CY - 22); ctx.lineTo(CX, CY - 8);
    ctx.moveTo(CX, CY + 8); ctx.lineTo(CX, CY + 22);
    ctx.stroke();
  }

  // The sky layer (background, Milky Way, stars, lines, labels, ground, planets) only changes when
  // the view moves or the sky is recomputed (once a second), so in chart mode it is drawn once into
  // an offscreen canvas and reused; only satellites, aircraft and the selection are redrawn on top.
  // This keeps a wall-mounted tablet cool when it shows the sky all night.
  let baseCan = null, baseCtx = null, baseKey = "", baseHits = [];
  function drawSkyLayer(fov) {
    if (prefs.red) {
      ctx.fillStyle = skyColour(); // near-black: protects night vision
      ctx.fillRect(0, 0, cssW, cssH);
    } else {
      drawSkyBackground();
    }
    drawMilkyWay();
    drawAltitudeRings();
    drawConstellationLines();
    drawDsos(fov);
    drawStars(fov);
    drawConstellationLabels(fov);
    drawGround();
    drawBodies(fov);
  }

  function render(now) {
    if (!ctx || cssW < 10 || cssH < 10) return;
    if (now - sky.at > SKY_RECALC_MS) recomputeSky(now);
    const realNow = Date.now();
    if (realNow - aircraftAt > AIRCRAFT_RECALC_MS) recomputeAircraft(realNow);
    if (now - satAt > SAT_RECALC_MS) recomputeSats(now);
    updateCamera();

    const fov = currentFov();
    CX = cssW / 2;
    CY = cssH / 2;
    STEREO = fov > STEREO_FOV;
    K = STEREO
      ? (Math.max(cssW, cssH) / 2) / (2 * Math.tan((fov / 4) * DEG))
      : (Math.max(cssW, cssH) / 2) / Math.tan((fov / 2) * DEG);
    hitTargets = [];
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (prefs.mode === "point" && sensor.got) {
      drawSkyLayer(fov); // the view moves every frame anyway
    } else {
      const key = [cssW, cssH, dpr, fov, cam.f.join(), cam.u.join(), sky.at, prefs.vis, prefs.allStars, prefs.lines, prefs.labels, prefs.red,
        selected ? `${selected.kind}:${selected.key}` : ""].join("|");
      if (!baseCan || baseCan.width !== canvas.width || baseCan.height !== canvas.height) {
        baseCan = document.createElement("canvas");
        baseCan.width = canvas.width;
        baseCan.height = canvas.height;
        baseCtx = baseCan.getContext("2d");
        baseKey = "";
      }
      if (key !== baseKey) {
        const mainCtx = ctx;
        ctx = baseCtx;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawSkyLayer(fov);
        ctx = mainCtx;
        baseKey = key;
        baseHits = hitTargets.slice();
      } else {
        hitTargets = baseHits.slice();
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(baseCan, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    drawAurora();
    drawSatellites(now, fov);
    if (clock.speed === 1) drawAircraft(); // aircraft are live data: hidden while the sky is sped up
    if (prefs.mode === "window") windowTick(now);
    if (listOpen && Date.now() - listAt > 2000) renderSatList(false);
    drawSelectionRing();
    drawSelectedPointer(now);
    drawReticle();
    // (The brass compass was removed: Window mode's setup panel now does the lining up.)
    updateReadout();
    updatePassBanner(now);
    if (selected) refreshInfo();
  }

  function loop(ts) {
    rafId = null;
    if (!running) return;
    const now = skyNow();
    // Sensor mode redraws at ~30 fps; chart mode when something changed, 4 fps while satellites
    // cross the view (they move ~0.5°/s, so that is smooth enough), otherwise once a second.
    const interval = prefs.mode === "point" && sensor.got ? 33 : (dirty ? 16 : (clock.speed !== 1 ? 100 : (satsMoving ? 250 : 1000)));
    if (ts - lastFrame >= interval) {
      lastFrame = ts;
      dirty = false;
      render(now);
    }
    rafId = requestAnimationFrame(loop);
  }

  // ---------- Satellite panel: tonight's passes, up now, groups ----------
  let listOpen = false, listTab = "tonight", listAt = 0;

  function lookAt(az, alt) {
    // Chart mode turns to it; Point mode is wherever the tablet points; Window mode stays put.
    if (prefs.mode === "chart") {
      prefs.chartAz = az;
      prefs.chartAlt = Math.max(5, Math.min(80, alt));
      savePrefs();
    }
  }

  function chooseSat(id, az, alt) {
    selected = { kind: "sat", key: id };
    if (Number.isFinite(az) && Number.isFinite(alt)) lookAt(az, alt);
    dirty = true;
    refreshInfo();
  }

  function renderSatList(force) {
    const el = host && host.querySelector("#livesky-list");
    if (!el) return;
    listAt = Date.now();
    if (!listOpen) { el.style.display = "none"; syncHud(); return; }
    const now = Date.now();
    const darkSky = sky.sunAlt < SAT_DARK_SUN_ALT;
    const tab = (k, label) => `<button type="button" data-lst-tab="${k}" style="${BTN}${listTab === k ? BTN_ON : ""}margin:0 4px 0 0;padding:6px 10px;">${label}</button>`;
    const groupOpts = Object.entries(SAT_GROUPS).map(([k, g]) => `<option value="${k}"${prefs.satGroup === k ? " selected" : ""}>${esc(g.label)}</option>`).join("");
    let rows = "";
    const eyeLimit = prefs.vis === "eye" ? 4.5 : 7;
    if (listTab === "tonight") {
      const list = getTonight();
      if (!list) {
        rows = `<div style="padding:10px;color:#f87171;">Working out tonight's passes… ${tonight.total ? `${tonight.done} of ${tonight.total} satellites` : ""}</div>`;
      } else {
        const shown = list.filter((x) => x.pass.mag == null || x.pass.mag <= eyeLimit).slice(0, 80);
        rows = shown.length ? shown.map(({ sat, pass: p }) => {
          const until = p.visStart - now;
          const when = until <= 0 ? "<b style='color:#fca5a5;'>NOW</b>" : `${hhmm(p.visStart)} <span style="opacity:.7">in ${fmtCountdown(until)}</span>`;
          const name = esc(satLabel(sat));
          const dur = Math.max(1, Math.round((p.visEnd - p.visStart) / 60000));
          return `<div data-lst-sat="${sat.id}" data-az="${p.visMaxAz}" data-alt="${p.visMaxEl}" style="padding:7px 10px;border-bottom:1px solid rgba(248,113,113,0.15);cursor:pointer;">
            <div style="font-weight:800;color:#fff1f2;">${name}</div>
            <div>${when} · ${dur} min · ${cardinal16(p.visStartAz)} → ${cardinal16(p.visEndAz)} · up to ${Math.round(p.visMaxEl)}°${p.mag != null ? ` · mag ${p.mag.toFixed(1)}` : ""}</div></div>`;
        }).join("") : `<div style="padding:10px;">No passes bright enough to see in the next ${TONIGHT_HOURS} hours${prefs.vis === "eye" ? " (Telescope setting shows fainter ones)" : ""}.</div>`;
        rows += `<div style="padding:8px 10px;font-size:11px;color:#f87171;">Times are when each one is sunlit, at least 15° up and your sky is dark. Lower mag = brighter.</div>`;
      }
    } else {
      const up = satList.filter((x) => x.st.el > 0).map((x) => ({ x, vis: x.st.lit && darkSky }))
        .sort((a, b) => (b.vis - a.vis) || ((a.x.mag == null ? 99 : a.x.mag) - (b.x.mag == null ? 99 : b.x.mag)) || (b.x.st.el - a.x.st.el));
      rows = up.length ? up.slice(0, 120).map(({ x, vis }) => {
        const st = x.st;
        const state = vis ? (x.mag != null ? `visible · mag ${x.mag.toFixed(1)}` : "visible") : (!st.lit ? "in Earth's shadow" : "sky too bright");
        return `<div data-lst-sat="${x.sat.id}" data-az="${st.az}" data-alt="${st.el}" style="padding:7px 10px;border-bottom:1px solid rgba(248,113,113,0.15);cursor:pointer;${vis ? "" : "opacity:.65;"}">
          <div style="font-weight:800;color:#fff1f2;">${esc(satLabel(x.sat))}</div>
          <div>${cardinal16(st.az)} · ${Math.round(st.el)}° up · ${Math.round(st.range).toLocaleString()} km · ${state}</div></div>`;
      }).join("") : `<div style="padding:10px;">${sats.length ? "No satellites from this list are above your horizon right now." : "Satellite data is still loading…"}</div>`;
    }
    const html = `
      <div style="padding:8px 10px;border-bottom:1px solid rgba(248,113,113,0.3);">
        <div style="display:flex;align-items:center;margin-bottom:6px;">${tab("tonight", "🌙 Tonight")}${tab("up", `⬆ Up now (${satList.filter((x) => x.st.el > 0).length})`)}
          <button type="button" data-lst-close style="margin-left:auto;background:none;border:0;color:#f87171;font-size:15px;cursor:pointer;" aria-label="Close">✕</button></div>
        <label style="display:flex;align-items:center;gap:6px;">Also show
          <select data-lst-group style="flex:1;background:#1c0a0a;color:#fecaca;border:1px solid rgba(248,113,113,0.45);border-radius:6px;padding:5px;font:inherit;">${groupOpts}</select></label>
      </div>
      <div data-lst-rows style="overflow-y:auto;flex:1;">${rows}</div>`;
    if (el._html === html && !force) return;
    const scroller = el.querySelector("[data-lst-rows]");
    const keep = scroller ? scroller.scrollTop : 0;
    el._html = html;
    el.innerHTML = html;
    el.style.display = "flex";
    const sc = el.querySelector("[data-lst-rows]");
    if (sc && !force) sc.scrollTop = keep;
    el.querySelectorAll("[data-lst-tab]").forEach((b) => b.onclick = (e) => { e.stopPropagation(); listTab = b.getAttribute("data-lst-tab"); renderSatList(true); });
    el.querySelector("[data-lst-close]").onclick = (e) => { e.stopPropagation(); listOpen = false; renderSatList(true); };
    const sel = el.querySelector("[data-lst-group]");
    sel.onchange = () => { prefs.satGroup = sel.value; savePrefs(); loadGroup(sel.value); renderSatList(true); };
    sel.onclick = (e) => e.stopPropagation();
    el.querySelectorAll("[data-lst-sat]").forEach((r) => r.onclick = (e) => {
      e.stopPropagation();
      chooseSat(Number(r.getAttribute("data-lst-sat")), Number(r.getAttribute("data-az")), Number(r.getAttribute("data-alt")));
    });
    el.onpointerdown = (e) => e.stopPropagation();
    syncHud();
  }

  // ---------- ground track map (in the satellite card) ----------
  let gtMap = null, gtEl = null, gtKey = "", gtLayers = null, gtTrackAt = 0;
  function subPoint(rec, ms) {
    try {
      const d = new Date(ms);
      const pv = S.propagate(rec, d);
      if (!pv || !pv.position || typeof pv.position !== "object") return null;
      const g = S.eciToGeodetic(pv.position, S.gstime(d));
      return [S.degreesLat(g.latitude), S.degreesLong(g.longitude)];
    } catch (_) { return null; }
  }
  // Split a track where it crosses the date line, so the map doesn't draw a line across the world.
  function splitTrack(pts) {
    const out = [[]];
    for (let i = 0; i < pts.length; i++) {
      if (i && Math.abs(pts[i][1] - pts[i - 1][1]) > 180) out.push([]);
      out[out.length - 1].push(pts[i]);
    }
    return out.filter((s) => s.length > 1);
  }
  function updateGroundTrack(sat, holder) {
    if (!window.L || !holder) return;
    if (!gtEl || !holder.contains(gtEl)) {
      if (gtMap) { try { gtMap.remove(); } catch (_) {} }
      gtMap = null;
      holder.innerHTML = `<div style="margin-top:8px;color:#f87171;font-weight:700;">Where it is over Earth</div><div data-gt style="height:150px;border-radius:8px;overflow:hidden;margin-top:4px;border:1px solid rgba(248,113,113,0.35);"></div><div style="font-size:11px;color:#f87171;margin-top:3px;">Orange: last 45 min · white: next 90 min · ● you</div>`;
      gtEl = holder.querySelector("[data-gt]");
      gtKey = "";
    }
    if (!gtMap) {
      gtMap = L.map(gtEl, { zoomControl: false, attributionControl: false, worldCopyJump: true, minZoom: 0, maxZoom: 6 }).setView([20, 0], 0);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 6, className: "livesky-gt-tiles" }).addTo(gtMap);
      const st = document.createElement("style");
      st.textContent = ".livesky-gt-tiles{filter:invert(1) hue-rotate(180deg) brightness(.75) saturate(.6);}";
      gtEl.appendChild(st);
      gtLayers = L.layerGroup().addTo(gtMap);
      setTimeout(() => gtMap && gtMap.invalidateSize(), 50);
    }
    const now = Date.now();
    const here = subPoint(sat.rec, now);
    if (!here) return;
    const key = String(sat.id);
    if (key !== gtKey || now - gtTrackAt > 60000) {
      gtKey = key;
      gtTrackAt = now;
      gtLayers.clearLayers();
      const past = [], next = [];
      for (let t = -45; t <= 0; t++) { const p = subPoint(sat.rec, now + t * 60e3); if (p) past.push(p); }
      for (let t = 0; t <= 90; t++) { const p = subPoint(sat.rec, now + t * 60e3); if (p) next.push(p); }
      splitTrack(past).forEach((seg) => L.polyline(seg, { color: "#fb923c", weight: 2, opacity: 0.9 }).addTo(gtLayers));
      splitTrack(next).forEach((seg) => L.polyline(seg, { color: "#f8fafc", weight: 1.5, opacity: 0.8, dashArray: "4 4" }).addTo(gtLayers));
      const o = getObserverCoords();
      L.circleMarker([o.lat, o.lon], { radius: 4, color: "#22d3ee", fillColor: "#22d3ee", fillOpacity: 1, weight: 1 }).addTo(gtLayers);
      gtLayers._sat = L.circleMarker(here, { radius: 6, color: "#fff", weight: 2, fillColor: "#ef4444", fillOpacity: 1 }).addTo(gtLayers);
      // Show both the satellite and you where they fit; otherwise centre on the satellite.
      const b = L.latLngBounds([here, [o.lat, o.lon]]);
      if (Math.abs(here[1] - o.lon) < 120) gtMap.fitBounds(b.pad(0.4), { animate: false, maxZoom: 3 });
      else gtMap.setView(here, 1, { animate: false });
    } else if (gtLayers._sat) {
      gtLayers._sat.setLatLng(here);
    }
  }

  // ---------- Window mode ----------
  // Is a direction inside the window (on screen, in front)?
  function inView(v, margin) {
    const p = project(v);
    const m = margin || 0;
    return p && p[0] >= -m && p[0] <= cssW + m && p[1] >= -m && p[1] <= cssH + m ? p : null;
  }

  // Every 15 s: which named satellite crosses the window next (sunlit, dark sky, in the frame)?
  function findWindowAlert(now) {
    let best = null;
    for (const id of Object.keys(SAT_INFO).map(Number)) {
      const list = getPasses(id);
      if (!list) continue;
      const sat = sats.find((x) => x.id === id);
      for (const pass of list) {
        if (!pass.visible || pass.visEnd < now || pass.visStart > now + WINDOW_ALERT_MS) continue;
        let prevP = null, enter = null, exit = null;
        for (const pt of pass.path) {
          if (!pt[3]) { prevP = null; continue; }
          const v = enuFromAzAlt(pt[0], pt[1]);
          const p = inView(v, 0);
          if (p && !enter) {
            // Which edge it comes in from: where the point just before was (or the nearest edge).
            const q = prevP || p;
            const dx = q[0] < 0 ? -1 : q[0] > cssW ? 1 : 0, dy = q[1] < 0 ? -1 : q[1] > cssH ? 1 : 0;
            let side;
            if (dx || dy) side = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? "the left" : "the right") : (dy < 0 ? "the top" : "the bottom");
            else {
              const dl = p[0], dr = cssW - p[0], dt = p[1], db = cssH - p[1];
              const mn = Math.min(dl, dr, dt, db);
              side = mn === dl ? "the left" : mn === dr ? "the right" : mn === dt ? "the top" : "the bottom";
            }
            enter = { at: pt[2], side };
          }
          if (p) exit = pt[2];
          prevP = project(v);
        }
        if (enter && exit >= now && (!best || enter.at < best.enterAt)) {
          best = { sat, enterAt: enter.at, exitAt: exit, side: enter.side, mag: pass.mag };
        }
      }
    }
    return best;
  }

  function windowTick(now) {
    const realNow = Date.now();
    if (clock.speed === 1 && realNow - windowAlertAt > 15000) {
      windowAlertAt = realNow;
      windowAlert = prefs.sats && sats.length ? findWindowAlert(now) : null;
    }
    if (clock.speed !== 1) windowAlert = null;
    // Hide the buttons on a display that's left alone; a tap brings them back.
    if (hud) {
      const hide = !windowSetupOpen && realNow - hudTouchedAt > HUD_HIDE_MS;
      hud.style.opacity = hide ? "0" : "1";
      hud.style.transition = "opacity 0.8s";
    }
    // Screen care: move the picture a few pixels every 10 minutes.
    if (canvas && realNow - driftAt > 10 * 60e3) {
      driftAt = realNow;
      const dx = Math.round(Math.random() * 6 - 3), dy = Math.round(Math.random() * 6 - 3);
      canvas.style.transform = `translate(${dx}px, ${dy}px)`;
    }
  }

  function windowBannerText(now) {
    if (!windowAlert || clock.speed !== 1) return null;
    const a = windowAlert, name = satLabel(a.sat);
    const mag = a.mag != null ? ` · mag ${a.mag.toFixed(1)}` : "";
    if (a.enterAt <= now) return { text: `🛰 ${name} crossing your window now${mag}`, hot: true };
    const until = a.enterAt - now;
    return { text: `🛰 ${name} enters your window in ${fmtCountdown(until)}, from ${a.side}${mag}`, hot: until < 10 * 60e3 };
  }

  function showHud() {
    hudTouchedAt = Date.now();
    if (hud) hud.style.opacity = "1";
  }

  function openWindowPanel() {
    const PANEL_BTN = BTN + "padding:8px 11px;font-size:13px;margin:3px;min-width:44px;min-height:38px;";
    const el = host && host.querySelector("#livesky-window");
    if (!el) return;
    windowSetupOpen = true;
    showHud();
    el.innerHTML = `
      <div style="font-size:15px;font-weight:800;color:#fff1f2;margin-bottom:4px;">🪟 Window view</div>
      <div style="color:#fca5a5;margin-bottom:8px;">Stand the tablet where it will stay. The screen shows the sky in the direction its back faces.</div>
      <div id="lsw-facing" style="font-size:20px;font-weight:800;color:#fff1f2;margin:6px 0;"></div>
      <div><button type="button" data-lsw="compass" style="${PANEL_BTN}">🧭 Use the tablet's compass</button></div>
      <div id="lsw-status" style="min-height:18px;color:#fca5a5;font-size:12px;"></div>
      <div style="margin-top:4px;">${["N", "NE", "E", "SE", "S", "SW", "W", "NW"].map((d, i) => `<button type="button" data-lsw="dir" data-az="${i * 45}" style="${PANEL_BTN}">${d}</button>`).join("")}</div>
      <div style="margin-top:4px;">Turn:
        <button type="button" data-lsw="turn" data-d="-5" style="${PANEL_BTN}">◀ 5°</button><button type="button" data-lsw="turn" data-d="-1" style="${PANEL_BTN}">◀ 1°</button><button type="button" data-lsw="turn" data-d="1" style="${PANEL_BTN}">1° ▶</button><button type="button" data-lsw="turn" data-d="5" style="${PANEL_BTN}">5° ▶</button>
      </div>
      <div style="margin-top:4px;">Height:
        <button type="button" data-lsw="tilt" data-d="-5" style="${PANEL_BTN}">▼ Lower</button><button type="button" data-lsw="tilt" data-d="5" style="${PANEL_BTN}">▲ Higher</button>
      </div>
      <div style="margin-top:8px;font-size:12px;color:#fca5a5;">Tip: tablet compasses are often 10–30° out indoors. For a precise line-up, check the direction on a map or a phone compass and use the turn buttons, or drag the sky sideways while this panel is open. Pinch to zoom.</div>
      <div style="margin-top:10px;text-align:right;"><button type="button" data-lsw="done" style="${PANEL_BTN}${BTN_ON}">✓ Done</button></div>`;
    el.style.display = "block";
    el.querySelectorAll("[data-lsw]").forEach((b) => b.addEventListener("click", (e) => {
      e.stopPropagation();
      const k = b.getAttribute("data-lsw");
      if (k === "compass") readWindowCompass();
      else if (k === "dir") prefs.windowAz = Number(b.getAttribute("data-az"));
      else if (k === "turn") prefs.windowAz = (((prefs.windowAz + Number(b.getAttribute("data-d"))) % 360) + 360) % 360;
      else if (k === "tilt") prefs.windowAlt = Math.max(0, Math.min(85, prefs.windowAlt + Number(b.getAttribute("data-d"))));
      else if (k === "done") { prefs.windowSet = true; closeWindowPanel(); }
      savePrefs();
      syncWindowPanel();
      windowAlertAt = 0;
      dirty = true;
    }));
    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    syncWindowPanel();
  }

  function closeWindowPanel() {
    windowSetupOpen = false;
    const el = host && host.querySelector("#livesky-window");
    if (el) el.style.display = "none";
    savePrefs();
    windowAlertAt = 0;
    showHud();
  }

  function syncWindowPanel() {
    const f = host && host.querySelector("#lsw-facing");
    if (f) f.textContent = `Facing ${Math.round(prefs.windowAz) % 360}° ${cardinal16(prefs.windowAz)} · centre ${Math.round(prefs.windowAlt)}° up`;
  }

  // Read the compass for ~2 s with the tablet in its stand and average it.
  function readWindowCompass() {
    const status = host && host.querySelector("#lsw-status");
    const say = (t) => { if (status) status.textContent = t; };
    say("Reading the compass… keep the tablet still in its stand.");
    sensor.failed = false;
    sensor.got = false;
    sensor.f = sensor.u = null;
    startSensors();
    let sx = 0, sy = 0, n = 0;
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (sensor.got && sensor.f && sensor.src && sensor.src !== "rel") {
        const h = Math.hypot(sensor.f[0], sensor.f[1]);
        if (h > 0.3) { sx += sensor.f[0] / h; sy += sensor.f[1] / h; n++; }
      }
      if (n >= 14 || Date.now() - t0 > 7000) {
        clearInterval(iv);
        const src = sensor.src;
        stopSensors();
        sensor.got = false;
        if (n >= 3) {
          let az = Math.atan2(sx, sy) / DEG;
          if (az < 0) az += 360;
          prefs.windowAz = Math.round(az);
          savePrefs();
          syncWindowPanel();
          dirty = true;
          say(`Compass says ${Math.round(az)}° ${cardinal16(az)}. Fine-tune with the turn buttons if you know it's out.`);
        } else {
          say(src === "rel"
            ? "This browser gives the tablet's movement but not compass north, so pick the direction with the buttons."
            : "No compass reading came through. Pick the direction with the buttons instead.");
        }
      }
    }, 150);
  }

  // ---------- HUD ----------
  const BTN = "background:rgba(10,4,4,0.82);border:1px solid rgba(248,113,113,0.4);color:#fecaca;border-radius:8px;padding:5px 9px;font-size:12px;font-weight:700;cursor:pointer;line-height:1;";
  const BTN_ON = "background:rgba(127,29,29,0.85);border-color:#f87171;color:#fff1f2;";

  function buildDom(target) {
    target.innerHTML = `
      <canvas id="livesky-canvas" style="position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;"></canvas>
      <div id="livesky-hud" style="position:absolute;top:8px;left:8px;right:8px;display:flex;flex-wrap:wrap;gap:5px;align-items:center;pointer-events:none;">
        <button type="button" data-ls="point" style="${BTN}pointer-events:auto;">📱 Point at sky</button>
        <button type="button" data-ls="chart" style="${BTN}pointer-events:auto;">🗺 Chart</button>
        <button type="button" data-ls="window" style="${BTN}pointer-events:auto;" title="Tablet stays still on a stand: shows the sky in one direction, live">🪟 Window</button>
        <button type="button" data-ls="windowsetup" style="${BTN}pointer-events:auto;display:none;" title="Set which way the window faces">⚙ Set up</button>
        <button type="button" data-ls="speed" style="${BTN}pointer-events:auto;display:none;" title="Speed the sky up to watch it turn">▶ Live</button>
        <span style="width:6px;"></span>
        <button type="button" data-ls="eye" style="${BTN}pointer-events:auto;" title="Show what you can see unaided from a typical UK garden">👁 Naked eye</button>
        <button type="button" data-ls="scope" style="${BTN}pointer-events:auto;" title="Add fainter stars, Uranus, Neptune and galaxies, nebulae and clusters">🔭 Telescope</button>
        <button type="button" data-ls="allStars" style="${BTN}pointer-events:auto;" title="Show every star in the chart, even in twilight or moonlight (not just what you can see now)">✨ All stars</button>
        <span style="width:6px;"></span>
        <button type="button" data-ls="zoomout" style="${BTN}pointer-events:auto;" aria-label="Zoom out">−</button>
        <button type="button" data-ls="zoomin" style="${BTN}pointer-events:auto;" aria-label="Zoom in">+</button>
        <span style="width:6px;"></span>
        <button type="button" data-ls="lines" style="${BTN}pointer-events:auto;">Lines</button>
        <button type="button" data-ls="labels" style="${BTN}pointer-events:auto;">Labels</button>
        <button type="button" data-ls="aircraft" style="${BTN}pointer-events:auto;">✈ Aircraft</button>
        <button type="button" data-ls="sats" style="${BTN}pointer-events:auto;" title="ISS and the brightest satellites, with pass times">🛰 Satellites</button>
        <button type="button" data-ls="satlist" style="${BTN}pointer-events:auto;" title="Tonight's passes, satellites up now, and satellite groups">📋 Passes</button>
        <button type="button" data-ls="red" style="${BTN}pointer-events:auto;">🔴 Red light</button>
        <button type="button" data-ls="sensorcheck" style="${BTN}pointer-events:auto;" title="Check which motion sensor readings this tablet sends (for Point at sky)">🧭 Check</button>
      </div>
      <div id="livesky-msg" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;display:none;position:absolute;top:46px;left:50%;transform:translateX(-50%);padding:6px 12px;border-radius:8px;background:rgba(10,4,4,0.9);border:1px solid #b91c1c;color:#fecaca;font-size:12px;font-weight:600;cursor:default;max-width:90%;text-align:center;"></div>
      <div id="livesky-readout" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;position:absolute;left:10px;bottom:10px;padding:5px 9px;border-radius:8px;background:rgba(10,4,4,0.75);color:#fca5a5;font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;pointer-events:none;"></div>
      <div id="livesky-cloud" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;display:none;position:absolute;right:10px;bottom:10px;padding:5px 11px;border-radius:8px;background:rgba(10,4,4,0.85);border:1px solid rgba(248,113,113,0.45);color:#fecaca;font-size:12px;font-weight:700;pointer-events:none;white-space:nowrap;max-width:calc(100% - 20px);overflow:hidden;text-overflow:ellipsis;"></div>
      <div id="livesky-pass" role="button" title="Show the ISS" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;display:none;position:absolute;left:10px;bottom:42px;max-width:calc(100% - 380px);min-width:min(260px, calc(100% - 20px));padding:6px 10px;border-radius:8px;border:1px solid rgba(248,113,113,0.35);font-size:12px;font-weight:700;cursor:pointer;"></div>
      <div id="livesky-list" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;display:none;position:absolute;left:10px;top:80px;bottom:76px;width:min(340px, calc(100% - 20px));overflow:hidden;flex-direction:column;border-radius:10px;background:rgba(10,4,4,0.93);border:1px solid rgba(248,113,113,0.45);color:#fecaca;font-size:12px;line-height:1.4;z-index:4;"></div>
      <div id="livesky-window" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;display:none;position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(420px, calc(100% - 24px));max-height:calc(100% - 24px);overflow-y:auto;padding:14px 16px;border-radius:12px;background:rgba(10,4,4,0.94);border:1px solid #f87171;color:#fecaca;font-size:13px;line-height:1.45;z-index:5;"></div>
      <div id="livesky-info" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;display:none;position:absolute;right:10px;bottom:10px;width:min(340px, calc(100% - 20px));max-height:calc(100% - 70px);overflow-y:auto;padding:10px 12px;border-radius:10px;background:rgba(10,4,4,0.9);border:1px solid rgba(248,113,113,0.45);color:#fecaca;font-size:12px;line-height:1.45;"></div>
    `;
    canvas = target.querySelector("#livesky-canvas");
    ctx = canvas.getContext("2d");
    hud = target.querySelector("#livesky-hud");
    msgEl = target.querySelector("#livesky-msg");
    infoEl = target.querySelector("#livesky-info");
    // Tap the ISS banner: open the ISS card and (in chart mode) turn to where to look.
    target.querySelector("#livesky-pass").addEventListener("click", (e) => {
      e.stopPropagation();
      const t = e.currentTarget._target;
      if (t && prefs.mode === "chart") {
        prefs.chartAz = t.az;
        prefs.chartAlt = Math.max(5, Math.min(80, t.alt));
        savePrefs();
      }
      selected = { kind: "sat", key: ISS_ID };
      dirty = true;
      refreshInfo();
    });

    hud.querySelectorAll("[data-ls]").forEach((btn) => btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      // Buttons hidden on an untouched window display: the first tap only brings them back.
      if (hud.style.opacity === "0") { showHud(); return; }
      showHud();
      onHudButton(btn.getAttribute("data-ls"));
    }));
    bindPointer();
    syncHud();

    resizeObs = new ResizeObserver(() => { resize(); dirty = true; });
    resizeObs.observe(target);
    resize();
  }

  function onHudButton(action) {
    if ((action === "point" || action === "chart") && prefs.mode === "window") {
      closeWindowPanel();
      if (clock.speed !== 1) setSpeed(1);
      if (action === "chart") { prefs.chartAz = prefs.windowAz; prefs.chartAlt = prefs.windowAlt; }
    }
    if (action === "point") {
      prefs.mode = "point";
      sensor.failed = false;
      startSensors();
    } else if (action === "window") {
      if (prefs.mode !== "window") {
        prefs.mode = "window";
        stopSensors();
        if (!prefs.windowSet) openWindowPanel();
      } else {
        openWindowPanel();
      }
    } else if (action === "satlist") {
      listOpen = !listOpen;
      if (listOpen && !prefs.sats) prefs.sats = true;
      renderSatList(true);
    } else if (action === "windowsetup") {
      openWindowPanel();
    } else if (action === "speed") {
      const i = SPEEDS.indexOf(clock.speed);
      setSpeed(SPEEDS[(i + 1) % SPEEDS.length]);
    } else if (action === "chart") {
      // Carry on looking where the sensors were pointing.
      if (prefs.mode === "point" && sensor.got) {
        const d = azAltFromEnu(cam.f);
        prefs.chartAz = d.az;
        prefs.chartAlt = d.alt;
      }
      prefs.mode = "chart";
      stopSensors();
    } else if (action === "eye" || action === "scope") {
      prefs.vis = action;
    } else if (action === "zoomin" || action === "zoomout") {
      zoomBy(action === "zoomin" ? 1 / 1.25 : 1.25);
    } else if (action === "sensorcheck") {
      runSensorCheck();
    } else if (action === "allStars" || action === "lines" || action === "labels" || action === "aircraft" || action === "sats" || action === "red") {
      prefs[action] = !prefs[action];
    }
    savePrefs();
    syncHud();
    dirty = true;
  }

  function zoomBy(factor) {
    const key = fovKey();
    prefs[key] = Math.max(FOV_MIN, Math.min(FOV_MAX, prefs[key] * factor));
    savePrefs();
    dirty = true;
  }

  function syncHud() {
    if (!hud) return;
    const on = { point: prefs.mode === "point", chart: prefs.mode === "chart", window: prefs.mode === "window", speed: clock.speed !== 1, satlist: listOpen, eye: prefs.vis === "eye", scope: prefs.vis === "scope", allStars: !!prefs.allStars, lines: prefs.lines, labels: prefs.labels, aircraft: prefs.aircraft, sats: prefs.sats, red: prefs.red };
    hud.querySelectorAll("[data-ls]").forEach((btn) => {
      const k = btn.getAttribute("data-ls");
      if (k in on) {
        btn.style.cssText = BTN + "pointer-events:auto;" + (on[k] ? BTN_ON : "");
        btn.setAttribute("aria-pressed", on[k] ? "true" : "false");
      }
    });
    const winOnly = prefs.mode === "window";
    hud.querySelectorAll('[data-ls="windowsetup"],[data-ls="speed"]').forEach((b) => { b.style.display = winOnly ? "" : "none"; });
    const sp = hud.querySelector('[data-ls="speed"]');
    if (sp) sp.textContent = clock.speed === 1 ? "▶ Live" : `⏩ ×${clock.speed}`;
    hud.querySelectorAll('[data-ls="sensorcheck"]').forEach((b) => { b.style.display = winOnly ? "none" : ""; });
    // Red light: tint everything red to protect night vision.
    if (canvas) canvas.style.filter = prefs.red ? "grayscale(1) sepia(1) saturate(7) hue-rotate(-38deg) brightness(0.85)" : "none";
  }

  function setMessage(text, onClick) {
    if (!msgEl) return;
    msgEl.textContent = text || "";
    msgEl.style.display = text ? "block" : "none";
    msgEl.style.cursor = onClick ? "pointer" : "default";
    msgEl.onclick = onClick || null;
  }

  function updateReadout() {
    const el = host && host.querySelector("#livesky-readout");
    if (!el) return;
    const d = azAltFromEnu(cam.f);
    const t = new Date(skyNow());
    const time = clock.speed === 1
      ? t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : `⏩ ×${clock.speed} · sky time ${t.toLocaleDateString([], { weekday: "short" })} ${t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    const mode = prefs.mode === "point" ? (sensor.got ? "📱" : "📱…") : prefs.mode === "window" ? "🪟" : "🗺";
    el.textContent = `${mode} Facing ${Math.round(d.az) % 360}° ${cardinal16(d.az)} · up ${Math.round(d.alt)}° · ${time}`;
    updateCloudNote();
  }

  // Live Sky draws a clear sky, so say when the real one is clouded over (from the weather card).
  function cloudNoteText() {
    if (clock.speed !== 1) return ""; // sky time isn't now, so today's weather doesn't apply
    const w = window.hosacWeatherSummary;
    if (!w || Date.now() - (w.updatedAt || 0) > 3 * 3600e3) return "";
    const cc = typeof w.cloudCover === "number" ? Math.round(w.cloudCover) : null;
    if (w.rainState === "ACTIVE") return `🌧 Raining${cc != null ? ` · ${cc}% cloud` : ""}: you won't see these right now`;
    if (cc == null) return "";
    if (cc >= 80) return `☁ ${cc}% cloud: you won't see these right now`;
    if (cc >= 50) return `⛅ ${cc}% cloud: you may catch some through gaps`;
    return "";
  }
  let cloudNoteShown = null;
  function updateCloudNote() {
    const el = host && host.querySelector("#livesky-cloud");
    if (!el) return;
    const text = cloudNoteText();
    if (text === cloudNoteShown) return;
    cloudNoteShown = text;
    el.textContent = text;
    el.style.display = text ? "block" : "none";
  }

  // ---------- info card ----------
  function fmtTime(t) {
    return t && t.date ? t.date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—";
  }

  // ---- Wikipedia summaries (photo + plain-English description), cached ----
  const wikiCache = new Map(); // title list key -> { title, extract, thumb, url } | null | Promise
  const WIKI_TITLES = {
    Sun: ["Sun"], Moon: ["Moon"], Mercury: ["Mercury (planet)"], Venus: ["Venus"], Mars: ["Mars"],
    Jupiter: ["Jupiter"], Saturn: ["Saturn"], Uranus: ["Uranus"], Neptune: ["Neptune"]
  };
  // Offline fallback, so a planet still gets a description without internet.
  const BODY_BLURB = {
    Sun: "Our star: a ball of hot plasma 109 times wider than Earth, 150 million km away.",
    Moon: "Earth's only natural satellite, about a quarter of Earth's width and 384,000 km away.",
    Mercury: "The smallest planet and the closest to the Sun. Always low in twilight, so it's hard to spot.",
    Venus: "The brightest planet, shrouded in thick cloud. Often called the morning or evening star.",
    Mars: "The red planet: a cold desert world about half Earth's size, with the tallest volcano known.",
    Jupiter: "The largest planet, a gas giant. Binoculars show up to four of its moons as tiny dots beside it.",
    Saturn: "The ringed gas giant. Even a small telescope shows the rings.",
    Uranus: "An ice giant tipped on its side. Just at the limit of naked-eye visibility; binoculars help.",
    Neptune: "The most distant planet, an ice giant. Needs binoculars or a telescope."
  };

  function fetchWiki(titles) {
    const key = titles.join("|");
    if (wikiCache.has(key)) return wikiCache.get(key);
    const p = (async () => {
      for (const t of titles) {
        try {
          const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(t.replace(/ /g, "_"))}?redirect=true`);
          if (!res.ok) continue;
          const j = await res.json();
          if (!j || j.type === "disambiguation" || !j.extract) continue;
          return {
            title: j.title,
            extract: j.extract,
            thumb: j.thumbnail && j.thumbnail.source,
            // A bigger picture for the side panel: the original if it's a sensible size, otherwise
            // an 800 px version of it (Wikimedia makes thumbnails at any width up to the original).
            big: j.originalimage && j.originalimage.source && j.originalimage.width <= 1600
              ? j.originalimage.source
              : (j.thumbnail && j.thumbnail.source && j.originalimage && j.originalimage.width > 800
                ? j.thumbnail.source.replace(/\/(\d+)px-/, "/800px-")
                : j.thumbnail && j.thumbnail.source),
            url: (j.content_urls && j.content_urls.desktop && j.content_urls.desktop.page) || `https://en.wikipedia.org/wiki/${encodeURIComponent(t)}`
          };
        } catch (_) { /* offline or blocked: try the next title */ }
      }
      return null;
    })().then((r) => { wikiCache.set(key, r); dirty = true; return r; });
    wikiCache.set(key, p);
    return p;
  }

  function wikiBlock(titles, fallbackText) {
    const key = titles.join("|");
    const w = wikiCache.has(key) ? wikiCache.get(key) : fetchWiki(titles);
    const imgFilter = prefs.red ? "filter:grayscale(1) sepia(1) saturate(7) hue-rotate(-38deg) brightness(0.8);" : "";
    if (w && typeof w.then === "function") {
      return `<div style="margin:6px 0;color:#f87171;font-style:italic;">${fallbackText ? esc(fallbackText) : "Loading description…"}</div>`;
    }
    if (!w) return fallbackText ? `<div style="margin:6px 0;">${esc(fallbackText)}</div>` : "";
    // Keep it to roughly three sentences on the tablet.
    const sentences = w.extract.split(/(?<=[.!?])\s+(?=[A-Z“"(])/);
    const short = sentences.slice(0, 3).join(" ").trim();
    const link = `<a href="${esc(w.url)}" target="_blank" rel="noopener" style="color:#fca5a5;font-size:11px;">Read more on Wikipedia ↗</a>`;
    if (infoEl && infoEl.dataset.side) {
      // Side panel: description first, then a big picture using the width of the panel.
      const src = w.big || w.thumb;
      return `<div style="margin:4px 0 6px;">${esc(short)}</div>${link}
        ${src ? `<img src="${esc(src)}" alt="" style="display:block;width:100%;height:auto;max-height:42vh;object-fit:contain;background:#000;border-radius:10px;margin:10px 0 4px;border:1px solid rgba(248,113,113,0.35);${imgFilter}">` : ""}`;
    }
    return `${w.thumb ? `<img src="${esc(w.thumb)}" alt="" style="float:right;width:96px;height:96px;object-fit:cover;border-radius:8px;margin:2px 0 6px 8px;border:1px solid rgba(248,113,113,0.35);${imgFilter}">` : ""}
      <div style="margin:4px 0 6px;">${esc(short)}</div>
      ${link}
      <div style="clear:both;"></div>`;
  }

  const factRow = (label, value) => value == null || value === "" ? "" :
    `<div style="display:flex;gap:8px;"><span style="color:#f87171;min-width:84px;">${esc(label)}</span><span style="color:#fee2e2;">${value}</span></div>`;
  const dirText = (az, alt) => `${Math.round(az) % 360}° ${cardinal16(az)} · ${alt >= 0 ? `${Math.round(alt)}° up` : "below the horizon"}`;
  const raHours = (raDeg) => (((raDeg % 360) + 360) % 360) / 15;
  const conName = (abbr) => (consByAbbr[abbr] ? consByAbbr[abbr].name : abbr);
  function constellationAt(raDeg, decDeg) {
    try { return A.Constellation(raHours(raDeg), decDeg).symbol; } catch (_) { return null; }
  }

  function starColourText(bv) {
    if (bv < 0) return "Blue-white (very hot, over 10,000 °C)";
    if (bv < 0.3) return "White (about 7,500–10,000 °C)";
    if (bv < 0.6) return "Yellow-white (about 6,000–7,500 °C)";
    if (bv < 0.8) return "Yellow, like the Sun (about 5,500 °C)";
    if (bv < 1.4) return "Orange (about 4,000–5,000 °C)";
    return "Red-orange (cool, under 4,000 °C)";
  }

  function moonPhaseName(angle) {
    const a = ((angle % 360) + 360) % 360;
    if (a < 8 || a > 352) return "New Moon";
    if (a < 82) return "Waxing crescent";
    if (a < 98) return "First quarter";
    if (a < 172) return "Waxing gibbous";
    if (a < 188) return "Full Moon";
    if (a < 262) return "Waning gibbous";
    if (a < 278) return "Last quarter";
    return "Waning crescent";
  }

  function visibilityHint(mag) {
    if (mag <= 4.5) return "Visible to the naked eye";
    if (mag <= 6) return "Naked eye from a dark site; easy in binoculars";
    if (mag <= 9) return "Binoculars or a small telescope";
    return "Needs a telescope";
  }

  function titleHtml(text, sub) {
    const pad = infoEl && infoEl.dataset.side ? 130 : 18; // room for the close button
    return `<div style="font-size:15px;font-weight:800;color:#fff1f2;padding-right:${pad}px;">${text}</div>${sub ? `<div style="color:#fca5a5;font-weight:600;margin-bottom:2px;">${sub}</div>` : ""}`;
  }

  // Where the details card goes: over the aircraft panel on the right (so it doesn't cover the sky),
  // or, when Live Sky is expanded / the right panel isn't showing, back inside the sky view.
  let infoHomeCss = null;
  function placeInfo() {
    if (!infoEl || !host) return;
    if (infoHomeCss == null) infoHomeCss = infoEl.style.cssText;
    const right = document.getElementById("stage-right");
    const expanded = host.classList.contains("is-expanded");
    const useSide = !expanded && right && right.offsetWidth > 240 && right.offsetHeight > 200;
    const target = useSide ? right : host;
    if (infoEl.parentNode !== target) {
      const disp = infoEl.style.display;
      if (useSide) {
        if (getComputedStyle(right).position === "static") right.style.position = "relative";
        infoEl.style.cssText = "font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;position:absolute;top:0;left:0;right:0;bottom:0;overflow-y:auto;padding:14px 16px 16px;border-radius:inherit;background:#0a0404;border:1px solid rgba(248,113,113,0.45);color:#fecaca;font-size:13px;line-height:1.5;z-index:1200;";
      } else {
        infoEl.style.cssText = infoHomeCss;
      }
      infoEl.style.display = disp;
      infoEl.dataset.side = useSide ? "1" : "";
      target.appendChild(infoEl);
      if (gtMap) setTimeout(() => gtMap && gtMap.invalidateSize(), 60);
    }
  }

  function refreshInfo() {
    if (!infoEl || !selected) return;
    placeInfo();
    let html = "", dyn = "";
    if (selected.kind === "body") {
      const b = sky.bodies.find((x) => x.id === selected.key);
      if (!b) return clearSelection();
      const now = new Date();
      if (!selected.riseSet || Date.now() - selected.riseSetAt > 60000) {
        try {
          selected.riseSet = {
            rise: A.SearchRiseSet(b.id, sky.observer, +1, now, 1.5),
            set: A.SearchRiseSet(b.id, sky.observer, -1, now, 1.5)
          };
          const eqJ = A.Equator(b.id, now, sky.observer, false, true);
          selected.con = A.Constellation(eqJ.ra, eqJ.dec).symbol;
          selected.distKm = b.id === "Moon"
            ? A.GeoMoon(now).Length() * 149597870.7
            : A.GeoVector(b.id, now, true).Length() * 149597870.7;
        } catch (_) { selected.riseSet = selected.riseSet || {}; }
        selected.riseSetAt = Date.now();
      }
      const rs = selected.riseSet || {};
      let distText = null;
      if (Number.isFinite(selected.distKm)) {
        const lightMin = selected.distKm / 299792.458 / 60;
        distText = selected.distKm < 2e6
          ? `${Math.round(selected.distKm).toLocaleString()} km (light takes ${(lightMin * 60).toFixed(1)} s)`
          : `${(selected.distKm / 1e6).toFixed(selected.distKm < 1e9 ? 1 : 0)} million km (light takes ${lightMin < 90 ? `${lightMin.toFixed(1)} min` : `${(lightMin / 60).toFixed(1)} hours`})`;
      }
      const kind = b.id === "Sun" ? "Star" : b.id === "Moon" ? "Moon" : "Planet";
      let phaseText = null;
      if (b.id === "Moon") {
        try { phaseText = `${moonPhaseName(A.MoonPhase(now))} · ${Math.round(b.phase * 100)}% lit`; } catch (_) {}
      } else if ((b.id === "Venus" || b.id === "Mercury") && Number.isFinite(b.phase)) {
        phaseText = `${Math.round(b.phase * 100)}% lit (shows phases like the Moon)`;
      }
      html = titleHtml(esc(b.label), kind)
        + wikiBlock(WIKI_TITLES[b.id] || [b.id], BODY_BLURB[b.id])
        ; dyn = factRow("Where now", dirText(b.az, b.alt))
        + factRow("Rises / sets", `${fmtTime(rs.rise)} / ${fmtTime(rs.set)}`)
        + factRow("Phase", phaseText ? esc(phaseText) : null)
        + factRow("Brightness", b.mag != null ? `mag ${b.mag.toFixed(1)}` : null)
        + factRow("Distance", distText ? esc(distText) : null)
        + factRow("In", selected.con ? esc(conName(selected.con)) : null);
    } else if (selected.kind === "star") {
      const i = selected.key;
      const v = [sky.starEnu[i * 3], sky.starEnu[i * 3 + 1], sky.starEnu[i * 3 + 2]];
      const d = azAltFromEnu(v);
      const n = DATA.names[i];
      const ra = DATA.stars[i * 4], dec = DATA.stars[i * 4 + 1];
      const con = (n && n[2]) || constellationAt(ra, dec);
      const dz = !n && DESIG[i] ? DESIG[i] : null;
      const gen = consByAbbr[dz ? dz[1] : con] ? consByAbbr[dz ? dz[1] : con].gen : null;
      const desig = n && n[1] && consByAbbr[con] ? `${n[1]} ${consByAbbr[con].gen}` : null;
      const name = n ? n[0] : dz && gen ? `${dz[0]} ${gen}` : "Star";
      html = titleHtml(esc(name), desig ? esc(desig) : (n ? null : dz ? "No proper name: its letter or number in the constellation" : "Unnamed star"))
        + (n ? wikiBlock([`${name} (star)`, name], null) : dz && gen ? wikiBlock([`${greekWord(dz[0])} ${gen}`], null) : "")
        ; dyn = factRow("Where now", dirText(d.az, d.alt))
        + factRow("Brightness", `mag ${starMag[i].toFixed(1)}${starMag[i] < 1.5 ? " (one of the brightest)" : ""}`)
        + factRow("Colour", esc(starColourText(DATA.stars[i * 4 + 3])))
        + factRow("In", con ? esc(conName(con)) : null);
    } else if (selected.kind === "dso") {
      const dObj = sky.dsoEnu.find((x) => x.id === selected.key);
      if (!dObj) return clearSelection();
      const d = azAltFromEnu(dObj.v);
      const con = constellationAt(dObj.ra, dObj.dec);
      const num = dObj.id.replace(/^M/, "");
      html = titleHtml(esc(dObj.name ? `${dObj.name}` : dObj.id), esc(`${dObj.id}${dObj.ngc ? ` · ${dObj.ngc}` : ""} · ${DSO_TYPES[dObj.type] || "Deep-sky object"}`))
        + wikiBlock([`Messier ${num}`], null)
        ; dyn = factRow("Where now", dirText(d.az, d.alt))
        + factRow("Brightness", `mag ${dObj.mag.toFixed(1)}`)
        + factRow("To see it", esc(visibilityHint(dObj.mag)))
        + factRow("Size", dObj.size ? esc(`${dObj.size} arcmin (full Moon ≈ 30)`) : null)
        + factRow("In", con ? esc(conName(con)) : null);
    } else if (selected.kind === "con") {
      const c = sky.consEnu.find((x) => x.abbr === selected.key);
      if (!c) return clearSelection();
      const d = azAltFromEnu(c.v);
      let brightest = null;
      for (let i = 0; i < starCount; i++) { const n = DATA.names[i]; if (n && n[2] === c.abbr) { brightest = `${n[0]} (${n[1] ? `${n[1]} ${c.gen}, ` : ""}mag ${starMag[i].toFixed(1)})`; break; } }
      const titles = [`${c.name} (constellation)`, c.name];
      html = titleHtml(esc(c.name), c.en && c.en !== c.name ? `“${esc(c.en)}” · constellation` : "Constellation")
        + wikiBlock(titles, null)
        ; dyn = factRow("Where now", dirText(d.az, d.alt))
        + factRow("Brightest star", brightest ? esc(brightest) : null);
    } else if (selected.kind === "sat") {
      const sat = sats.find((x) => x.id === selected.key);
      if (!sat) {
        html = titleHtml("🛰 Satellite", null) + `<div style="margin:6px 0;">Satellite data is still loading…</div>`;
      } else {
        const now = Date.now();
        const live = satList.find((x) => x.sat.id === sat.id);
        const st = live ? live.st : satState(sat.rec, now, observerEcf(), satSunEci || sunUnitEci(now));
        const darkSky = sky.sunAlt < SAT_DARK_SUN_ALT;
        let status;
        if (!st || st.el < 0) status = "No · below your horizon";
        else if (!st.lit) status = "No · in Earth's shadow (no sunlight on it)";
        else if (!darkSky) status = "Not yet · it's sunlit but your sky is too bright";
        else if (st.el < SAT_MIN_VISIBLE_EL) status = "Maybe · sunlit, but very low";
        else status = "Yes · sunlit against a dark sky";
        const passes = getPasses(sat.id);
        const vis = passes ? passes.filter((p) => p.visible).slice(0, 4) : null;
        let passHtml;
        if (!passes) passHtml = `<div style="color:#f87171;font-style:italic;">Working out pass times…</div>`;
        else if (!vis.length) passHtml = `<div>None in the next ${PASS_HOURS / 24} days. When it's overhead it's either in Earth's shadow or your sky is light.</div>`;
        else passHtml = vis.map((p) => `<div style="margin:2px 0;">• ${esc(passLine(p))}</div>`).join("");
        const periodMin = sat.rec.no > 0 ? (2 * Math.PI) / sat.rec.no : null;
        const ageDays = (now - sat.epochMs) / 86400e3;
        html = titleHtml(`🛰 ${esc(sat.info ? sat.info.label : sat.name)}`, esc(satKindText(sat)))
          + (sat.info ? wikiBlock(sat.info.wiki, null) : `<div style="margin:6px 0;">${esc(satBlurb(sat))}</div>`)
          + `<div style="margin-top:6px;color:#f87171;font-weight:700;">Next visible passes</div>${passHtml}`
          + `<div style="margin-top:4px;color:#f87171;font-size:11px;">Times are when it's sunlit, at least ${SAT_MIN_VISIBLE_EL}° up and your sky is dark. Brightness: lower numbers are brighter; the brightest stars are about mag 0.</div>`;
        dyn = (st ? factRow("Where now", dirText(st.az, st.el)) : "")
          + factRow("Can I see it?", esc(status))
          + factRow("Brightness", live && live.mag != null && st.el >= 0 ? `about mag ${live.mag.toFixed(1)}` : null)
          + factRow("Height", st ? `${Math.round(st.height).toLocaleString()} km above Earth` : null)
          + factRow("Distance", st && st.el >= 0 ? `${Math.round(st.range).toLocaleString()} km from you` : null)
          + factRow("Speed", st && st.speed ? esc(`${st.speed.toFixed(1)} km/s (${Math.round(st.speed * 3600).toLocaleString()} km/h)${periodMin ? ` · round Earth every ${Math.round(periodMin)} min` : ""}`) : null)
          + factRow("Orbit data", esc(`CelesTrak, ${ageDays < 1 ? `${Math.max(1, Math.round(ageDays * 24))} h` : `${ageDays.toFixed(1)} days`} old`));
      }
    } else if (selected.kind === "aircraft") {
      const a = aircraftList.find((x) => x.id === selected.key);
      if (!a) {
        html = `<div style="font-weight:700;">Aircraft out of view or no longer received.</div>`;
      } else {
        const d = azAltFromEnu(a.v);
        const ac = a.ac;
        const typ = [ac.t, ac.desc].filter(Boolean).join(" · ");
        html = titleHtml(`✈ ${esc(a.callsign || ac.hex || "Aircraft")}`, typ ? esc(typ) : "Aircraft")
          + `<button type="button" data-ls-card="${esc(a.id)}" style="${BTN}margin:6px 6px 6px 0;">✈ Aircraft card</button>`
          + `<button type="button" data-ls-track="${esc(a.id)}" style="${BTN}margin:6px 0;">🎯 Track on main map</button>`;
        dyn = factRow("Where now", dirText(d.az, d.alt))
          + factRow("Altitude", `${Math.round(a.altFt).toLocaleString()} ft`)
          + factRow("Distance", `${(a.distKm * 0.621371).toFixed(1)} mi`)
          + factRow("Registration", ac.r ? esc(ac.r) : null);
      }
    }
    html += infoEl.dataset.side
      ? `<button type="button" data-ls-close style="position:absolute;top:8px;right:10px;min-height:38px;padding:6px 12px;border-radius:8px;background:rgba(127,29,29,0.85);border:1px solid #f87171;color:#fff1f2;font-weight:700;font-size:13px;cursor:pointer;" aria-label="Close and show the aircraft map">✕ Aircraft map</button>`
      : `<button type="button" data-ls-close style="position:absolute;top:4px;right:6px;background:none;border:0;color:#f87171;font-size:13px;cursor:pointer;" aria-label="Close">✕</button>`;

    // Static part (title, photo, description) is rebuilt only when it changes, so the photo
    // doesn't flicker and scrolling isn't reset; the live facts are updated every second.
    let statEl = infoEl.querySelector("[data-info-static]");
    let dynEl = infoEl.querySelector("[data-info-dyn]");
    if (!statEl || !dynEl) {
      infoEl.innerHTML = `<div data-info-static></div><div data-info-dyn style="margin-top:6px;border-top:1px solid rgba(248,113,113,0.25);padding-top:6px;"></div><div data-info-map></div>`;
      statEl = infoEl.querySelector("[data-info-static]");
      dynEl = infoEl.querySelector("[data-info-dyn]");
    }
    const mapHolder = infoEl.querySelector("[data-info-map]");
    if (mapHolder) {
      const satSel = selected.kind === "sat" ? sats.find((x) => x.id === selected.key) : null;
      mapHolder.style.display = satSel ? "block" : "none";
      if (satSel) updateGroundTrack(satSel, mapHolder);
    }
    if (statEl._html !== html) {
      const wasNewObject = statEl._key !== `${selected.kind}:${selected.key}`;
      statEl._html = html;
      statEl._key = `${selected.kind}:${selected.key}`;
      statEl.innerHTML = html;
      if (wasNewObject) infoEl.scrollTop = 0;
      const close = statEl.querySelector("[data-ls-close]");
      if (close) close.onclick = (e) => { e.stopPropagation(); clearSelection(); };
      const card = statEl.querySelector("[data-ls-card]");
      if (card) card.onclick = (e) => { e.stopPropagation(); openAircraftCard(card.getAttribute("data-ls-card")); };
      const track = statEl.querySelector("[data-ls-track]");
      if (track) track.onclick = (e) => {
        e.stopPropagation();
        if (typeof window.startAircraftTracking === "function") window.startAircraftTracking(track.getAttribute("data-ls-track"));
      };
    }
    if (dynEl._html !== dyn) {
      dynEl._html = dyn;
      dynEl.innerHTML = dyn;
      dynEl.style.display = dyn ? "block" : "none";
    }
    infoEl.style.display = "block";
  }

  function openAircraftCard(id) {
    if (id && typeof window.openAvioframeForAircraft === "function") window.openAvioframeForAircraft(id, false);
  }

  function clearSelection() {
    selected = null;
    if (infoEl) { infoEl.style.display = "none"; infoEl.innerHTML = ""; }
    dirty = true;
  }

  function selectAt(x, y) {
    // Tapped the edge arrow: turn to the selected object (Chart mode), keep it selected.
    if (pointerHit && (Math.hypot(x - pointerHit.x, y - pointerHit.y) < 30 ||
        (x >= pointerHit.bx && x <= pointerHit.bx + pointerHit.bw && y >= pointerHit.by && y <= pointerHit.by + pointerHit.bh))) {
      if (prefs.mode === "chart") lookAt(pointerHit.az, pointerHit.alt);
      dirty = true;
      return;
    }
    let best = null, bestScore = Infinity;
    for (const t of hitTargets) {
      const d = Math.hypot(t.x - x, t.y - y);
      if (d > t.r + 10) continue;
      const score = d - t.prio * 6; // prefer aircraft and planets over stars
      if (score < bestScore) { bestScore = score; best = t; }
    }
    if (!best) {
      // Nothing under the finger: select the constellation that patch of sky belongs to.
      const con = constellationAtScreen(x, y);
      if (!con) return clearSelection();
      if (selected && selected.kind === "con" && selected.key === con) return clearSelection(); // tap again to clear
      selected = { kind: "con", key: con };
    } else {
      selected = { kind: best.kind, key: best.key };
      // Tapping an aircraft opens its full aircraft card, as it does on the aircraft map.
      if (best.kind === "aircraft") openAircraftCard(best.key);
    }
    dirty = true;
    refreshInfo();
  }

  // Screen point → J2000 RA/Dec (inverse of the EQJ→horizontal rotation) → IAU constellation.
  function constellationAtScreen(x, y) {
    if (!sky.m) return null;
    const v = unprojectDir(x, y);
    if (v[2] < -0.05) return null; // tapped the ground
    const hor = [v[1], -v[0], v[2]]; // north, west, up
    const m = sky.m;
    const eq = [0, 1, 2].map((i) => m[i][0] * hor[0] + m[i][1] * hor[1] + m[i][2] * hor[2]);
    const ra = Math.atan2(eq[1], eq[0]) / DEG;
    const dec = Math.asin(Math.max(-1, Math.min(1, eq[2]))) / DEG;
    return constellationAt(ra, dec);
  }

  // ---------- pointer: drag to look (chart mode), pinch / wheel to zoom, tap to select ----------
  function bindPointer() {
    const pts = new Map();
    let downAt = null, moved = false, pinchStart = null;

    canvas.addEventListener("pointerdown", (e) => {
      showHud();
      canvas.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      downAt = { x: e.clientX, y: e.clientY };
      moved = false;
      if (pts.size === 2) {
        const [a, b] = [...pts.values()];
        pinchStart = { d: Math.hypot(a.x - b.x, a.y - b.y), fov: currentFov() };
      }
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      const prev = pts.get(e.pointerId);
      const cur = { x: e.clientX, y: e.clientY };
      pts.set(e.pointerId, cur);
      if (downAt && Math.hypot(cur.x - downAt.x, cur.y - downAt.y) > 6) moved = true;
      if (pts.size === 2 && pinchStart) {
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const key = fovKey();
        prefs[key] = Math.max(FOV_MIN, Math.min(FOV_MAX, pinchStart.fov * (pinchStart.d / Math.max(10, d))));
        dirty = true;
        return;
      }
      if (pts.size === 1 && prefs.mode === "point" && sensor.got && sensor.src === "rel") {
        // Gyro-only: dragging sideways turns the view to line it up with the real sky.
        const degPerPx = currentFov() / Math.max(cssW, cssH);
        sensor.yawDeg = (((sensor.yawDeg - (cur.x - prev.x) * degPerPx) % 360) + 360) % 360;
        dirty = true;
        return;
      }
      if (pts.size === 1 && prefs.mode === "window") {
        // The window stays put; it can only be turned while its setup panel is open.
        if (!windowSetupOpen) return;
        const degPerPx = currentFov() / Math.max(cssW, cssH);
        prefs.windowAz = (((prefs.windowAz - (cur.x - prev.x) * degPerPx) % 360) + 360) % 360;
        prefs.windowAlt = Math.max(0, Math.min(85, prefs.windowAlt + (cur.y - prev.y) * degPerPx));
        syncWindowPanel();
        dirty = true;
        return;
      }
      if (pts.size === 1 && (prefs.mode === "chart" || !sensor.got)) { // point mode can be dragged until the sensors take over
        const degPerPx = currentFov() / Math.max(cssW, cssH);
        prefs.chartAz = (((prefs.chartAz - (cur.x - prev.x) * degPerPx) % 360) + 360) % 360;
        prefs.chartAlt = Math.max(-30, Math.min(89, prefs.chartAlt + (cur.y - prev.y) * degPerPx));
        dirty = true;
      }
    });
    const end = (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (pts.size < 2) pinchStart = null;
      if (pts.size === 0) {
        if (!moved && downAt) {
          const rect = canvas.getBoundingClientRect();
          selectAt(e.clientX - rect.left, e.clientY - rect.top);
        }
        downAt = null;
        savePrefs();
      }
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      zoomBy(e.deltaY > 0 ? 1.12 : 1 / 1.12);
    }, { passive: false });
  }

  function resize() {
    if (!canvas || !host) return;
    const rect = host.getBoundingClientRect();
    cssW = Math.max(1, Math.round(rect.width));
    cssH = Math.max(1, Math.round(rect.height));
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  // ---------- public API ----------
  function mount(target) {
    if (!target) return api;
    if (host !== target) {
      if (resizeObs) resizeObs.disconnect();
      host = target;
      buildDom(target);
    }
    return api;
  }

  function start() {
    if (!host) return api;
    if (!running) {
      running = true;
      sky.at = 0;
      aircraftAt = 0;
      if (prefs.mode === "point") startSensors();
      satAt = 0;
      loadTles(false);
      if (prefs.satGroup && prefs.satGroup !== "none" && !groupSats.length) loadGroup(prefs.satGroup);
      resize();
      dirty = true;
      lastFrame = 0;
      rafId = requestAnimationFrame(loop);
    }
    return api;
  }

  function stop() {
    running = false;
    if (clock.speed !== 1) setSpeed(1);
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
    stopSensors();
    return api;
  }

  // Location changed: recompute on the next frame.
  window.addEventListener("hosac:location-updated", () => { sky.at = 0; dirty = true; });

  const api = {
    mount, start, stop,
    isRunning: () => running,
    // Diagnostics for the satellite layer (used by tests and the console).
    satStatus: () => ({ loaded: sats.length, aboveHorizon: satList.filter((s) => s.st.el > 0).length, sunlit: satList.filter((s) => s.st.el > 0 && s.st.lit).length, visible: satList.filter((s) => s.st.el > 0 && s.st.lit).map((s) => `${satLabel(s.sat)} el${Math.round(s.st.el)} mag${s.mag == null ? "?" : s.mag.toFixed(1)} ${Math.round(s.st.range)}km`), sunAlt: sky.sunAlt, dataAgeH: tleLoadedAt ? (Date.now() - tleLoadedAt) / 3600e3 : null }),
    refresh: () => { sky.at = 0; dirty = true; },
    // Window mode diagnostics (tests / console).
    windowStatus: () => ({ mode: prefs.mode, az: prefs.windowAz, alt: prefs.windowAlt, fov: prefs.windowFov, speed: clock.speed, setupOpen: windowSetupOpen,
      alert: windowAlert ? { name: satLabel(windowAlert.sat), inSec: Math.round((windowAlert.enterAt - skyNow()) / 1000), side: windowAlert.side } : null }),
    // Open the details card for an object, e.g. select("body", "Saturn"), select("con", "Ori").
    sensorCheck: () => runSensorCheck(),
    select: (kind, key) => { selected = { kind, key }; dirty = true; refreshInfo(); }
  };
  window.HOSACLiveSky = api;
})();
