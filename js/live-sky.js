/* HOSAC Live Sky
 * A real-time sky view drawn by HOSAC itself (no iframe), so it can:
 *   - follow the tablet's motion sensors ("point at the sky" mode), or be dragged ("chart" mode)
 *   - stay in sync with the real time continuously
 *   - show HOSAC's own aircraft at their true position in the sky
 * Positions: astronomy-engine (Sun, Moon, planets, Earth rotation) + d3-celestial star catalogue.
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
  const POINT_FOV_DEFAULT = 65;
  const CHART_FOV_DEFAULT = 100;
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
  const dsoList = (DATA.dsos || []).map((d) => ({ eq: eqj(d[0], d[1]), ra: d[0], dec: d[1], mag: d[2], id: d[3], name: d[4], type: d[5], ngc: d[6], size: d[7] }));
  const DSO_TYPES = {
    s: "Spiral galaxy", e: "Elliptical galaxy", i: "Irregular galaxy", gc: "Globular star cluster",
    oc: "Open star cluster", pn: "Planetary nebula", sfr: "Star-forming nebula", rn: "Reflection nebula",
    snr: "Supernova remnant", pos: "Star group / asterism"
  };
  const starName = (i) => (DATA.names[i] ? DATA.names[i][0] : null);

  // What the eye can realistically see from a UK garden vs. through a small telescope.
  const VIS = {
    eye: { starLimit: 4.5, dsoLimit: 4.6, label: "👁 Naked eye" },
    scope: { starLimit: 6.0, dsoLimit: 99, label: "🔭 Telescope" }
  };
  const SCOPE_ONLY_BODIES = { Uranus: true, Neptune: true };

  // ---------- state ----------
  const prefs = Object.assign(
    { mode: "point", vis: "eye", lines: true, labels: true, aircraft: true, red: true, chartAz: 180, chartAlt: 35, chartFov: CHART_FOV_DEFAULT, pointFov: POINT_FOV_DEFAULT },
    (() => { try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch (_) { return {}; } })()
  );
  const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (_) {} };

  let host = null, canvas = null, ctx = null, hud = null, infoEl = null, msgEl = null;
  let cssW = 0, cssH = 0, dpr = 1;
  let running = false, rafId = null, lastFrame = 0, dirty = true;
  let resizeObs = null;

  const sky = { at: 0, starEnu: new Float64Array(starCount * 3), lineEnu: [], consEnu: [], dsoEnu: [], bodies: [], sunAlt: -90, observer: null, lat: 0, lon: 0, m: null };
  let aircraftAt = 0, aircraftList = [];
  let hitTargets = [];
  let selected = null; // { kind, key }

  // Camera basis (ENU): r = screen right, u = screen up, f = forward
  const cam = { r: [1, 0, 0], u: [0, 0, 1], f: [0, 1, 0] };
  const sensor = { listening: false, got: false, f: null, u: null, timer: null, failed: false, offset: null };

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
      aircraftList.push({
        v, ac, id, distKm: dist / 1000, altFt,
        callsign: String(ac.flight || ac.r || ac.hex || "").trim(),
        color: typeof window.HOSAC_aircraftColour === "function" ? window.HOSAC_aircraftColour(ac) : "#38bdf8"
      });
    }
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

  // Device orientation → camera. W3C: R = Rz(alpha)·Rx(beta)·Ry(gamma) maps device axes into
  // the Earth frame (x East, y North, z Up). The back camera looks along −Z of the device.
  function onOrientation(e) {
    let alpha = e.alpha;
    if (Number.isFinite(e.webkitCompassHeading)) {
      // iOS: alpha isn't north-referenced; webkitCompassHeading is. Derive a fixed offset.
      const absAlpha = 360 - e.webkitCompassHeading;
      if (Number.isFinite(alpha)) {
        if (sensor.offset == null || Math.abs(e.beta) < 60) sensor.offset = absAlpha - alpha;
        alpha = alpha + sensor.offset;
      } else {
        alpha = absAlpha;
      }
    } else if (!e.absolute && e.type !== "deviceorientationabsolute") {
      return; // relative-only readings can't tell where north is
    }
    if (!Number.isFinite(alpha) || !Number.isFinite(e.beta) || !Number.isFinite(e.gamma)) return;

    const a = alpha * DEG, b = e.beta * DEG, g = e.gamma * DEG;
    const cA = Math.cos(a), sA = Math.sin(a), cB = Math.cos(b), sB = Math.sin(b), cG = Math.cos(g), sG = Math.sin(g);
    const X = [cA * cG - sA * sB * sG, sA * cG + cA * sB * sG, -cB * sG]; // device right
    const Y = [-sA * cB, cA * cB, sB];                                     // device top
    const Z = [cA * sG + sA * sB * cG, sA * sG - cA * sB * cG, cB * cG];   // out of the screen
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
      setMessage("");
    }
    dirty = true;
  }

  function startSensors() {
    if (sensor.listening || sensor.failed) return;
    if (!window.isSecureContext || typeof window.DeviceOrientationEvent === "undefined") {
      sensorUnavailable("Motion sensors need HOSAC opened over https://");
      return;
    }
    const needsPermission = typeof window.DeviceOrientationEvent.requestPermission === "function";
    if (needsPermission && !sensor.permissionAsked) {
      setMessage("Tap here to allow motion sensors", () => {
        sensor.permissionAsked = true;
        window.DeviceOrientationEvent.requestPermission().then((r) => {
          if (r === "granted") { setMessage(""); startSensors(); } else sensorUnavailable("Motion sensor permission was refused");
        }).catch(() => sensorUnavailable("Motion sensor permission was refused"));
      });
      return;
    }
    sensor.listening = true;
    const evt = "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
    window.addEventListener(evt, onOrientation);
    clearTimeout(sensor.timer);
    sensor.timer = setTimeout(() => {
      if (!sensor.got) sensorUnavailable("No motion sensors on this device. Drag to look around.");
    }, SENSOR_TIMEOUT_MS);
  }

  function stopSensors() {
    window.removeEventListener("deviceorientationabsolute", onOrientation);
    window.removeEventListener("deviceorientation", onOrientation);
    sensor.listening = false;
    clearTimeout(sensor.timer);
  }

  function sensorUnavailable(text) {
    stopSensors();
    sensor.failed = true;
    prefs.mode = "chart";
    savePrefs();
    syncHud();
    setMessage(text);
    setTimeout(() => setMessage(""), 6000);
    dirty = true;
  }

  function updateCamera() {
    if (prefs.mode === "point" && sensor.got && sensor.f && sensor.u) {
      const f = sensor.f;
      const r = norm(cross(f, sensor.u));
      cam.f = f;
      cam.r = r;
      cam.u = cross(r, f);
    } else {
      setCameraFromAzAlt(prefs.chartAz, prefs.chartAlt);
    }
  }

  function currentFov() {
    return prefs.mode === "point" ? prefs.pointFov : prefs.chartFov;
  }

  // ---------- projection (gnomonic: great circles are straight lines) ----------
  let K = 1, CX = 0, CY = 0;
  function project(v) {
    const z = dot(v, cam.f);
    if (z <= 0.02) return null;
    return [CX + (K * dot(v, cam.r)) / z, CY - (K * dot(v, cam.u)) / z];
  }

  function unprojectDir(sx, sy) {
    const x = (sx - CX) / K, y = -(sy - CY) / K;
    return norm([cam.f[0] + x * cam.r[0] + y * cam.u[0], cam.f[1] + x * cam.r[1] + y * cam.u[1], cam.f[2] + x * cam.r[2] + y * cam.u[2]]);
  }

  // ---------- drawing ----------
  function skyColour() {
    const s = sky.sunAlt;
    if (prefs.red) return s > -6 ? "#0a0505" : "#020101"; // stay near-black for night vision
    if (s > 0) return "#1d3557";
    if (s > -6) return "#132440";
    if (s > -12) return "#0a1730";
    if (s > -18) return "#060d1f";
    return "#02050d";
  }

  // Ground = screen half-plane where the view ray points below the horizon.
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
    if (poly.length < 3) return;
    ctx.beginPath();
    ctx.moveTo(poly[0][0], poly[0][1]);
    for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0], poly[i][1]);
    ctx.closePath();
    ctx.fillStyle = prefs.red ? "rgba(14, 10, 10, 0.96)" : "rgba(12, 20, 14, 0.94)";
    ctx.fill();

    // Horizon line
    ctx.strokeStyle = "rgba(134, 239, 172, 0.55)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    let started = false;
    for (let az = 0; az <= 360; az += 2) {
      const p = project(enuFromAzAlt(az, 0));
      if (!p) { started = false; continue; }
      if (!started) { ctx.moveTo(p[0], p[1]); started = true; } else ctx.lineTo(p[0], p[1]);
    }
    ctx.stroke();

    // Cardinal points
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let i = 0; i < 8; i++) {
      const p = project(enuFromAzAlt(i * 45, 0));
      if (!p || p[0] < -20 || p[0] > cssW + 20 || p[1] < -20 || p[1] > cssH + 20) continue;
      const main = i % 2 === 0;
      ctx.font = `${main ? 700 : 600} ${main ? 15 : 12}px system-ui, sans-serif`;
      ctx.fillStyle = i === 0 ? "#f87171" : "rgba(187, 247, 208, 0.9)";
      ctx.fillText(CARDINALS[i], p[0], p[1] + 5);
    }
  }

  function drawAltitudeRings() {
    ctx.strokeStyle = "rgba(148, 163, 184, 0.13)";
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
      ctx.strokeStyle = sel ? "rgba(125, 160, 220, 0.22)" : "rgba(125, 160, 220, 0.4)";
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

  function drawStars(fov) {
    const zoom = Math.sqrt(POINT_FOV_DEFAULT / fov);
    // Telescope mode shows fainter stars as you zoom in; naked eye stays at the eye's limit.
    const visLimit = VIS[prefs.vis].starLimit;
    const limit = prefs.vis === "eye" ? visLimit : (fov > 95 ? 5.0 : fov > 60 ? 5.5 : visLimit);
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let i = 0; i < starCount; i++) {
      const mag = starMag[i];
      if (mag > limit) break; // catalogue is sorted brightest first
      const v = [sky.starEnu[i * 3], sky.starEnu[i * 3 + 1], sky.starEnu[i * 3 + 2]];
      if (v[2] < -0.01) continue;
      const p = project(v);
      if (!p || p[0] < -5 || p[0] > cssW + 5 || p[1] < -5 || p[1] > cssH + 5) continue;
      const r = Math.max(0.55, (4.2 - 0.62 * mag) * 0.62 * zoom);
      ctx.fillStyle = starColor[i];
      ctx.globalAlpha = Math.min(1, Math.max(0.35, 1.25 - mag * 0.16));
      ctx.beginPath();
      ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      const name = starName(i);
      if (name || mag < 3.5) hitTargets.push({ x: p[0], y: p[1], r: Math.max(10, r + 6), prio: 1, kind: "star", key: i });
      if (name && prefs.labels && (mag <= 1.6 || (fov < 55 && mag <= 3.0) || (fov < 30 && mag <= 4.0))) {
        ctx.font = "500 11px system-ui, sans-serif";
        ctx.fillStyle = "rgba(226, 232, 240, 0.75)";
        ctx.fillText(name, p[0] + r + 4, p[1]);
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
    ctx.save();
    ctx.translate(p[0], p[1]);
    ctx.rotate(angle);
    ctx.fillStyle = "#2b2f36";
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#f1f5f9";
    ctx.beginPath();
    ctx.arc(0, 0, radius, -Math.PI / 2, Math.PI / 2, false);
    ctx.ellipse(0, 0, Math.max(0.01, radius * Math.abs(1 - 2 * f)), radius, 0, Math.PI / 2, -Math.PI / 2, f < 0.5);
    ctx.fill();
    ctx.restore();
  }

  function drawBodies(fov) {
    const zoom = Math.sqrt(POINT_FOV_DEFAULT / fov);
    for (const b of sky.bodies) {
      if (prefs.vis === "eye" && SCOPE_ONLY_BODIES[b.id]) continue; // too faint to see unaided
      const p = project(b.v);
      if (!p || p[0] < -30 || p[0] > cssW + 30 || p[1] < -30 || p[1] > cssH + 30) continue;
      const belowHorizon = b.alt < 0;
      ctx.globalAlpha = belowHorizon ? 0.35 : 1;
      let r = b.size * zoom;
      if (b.id === "Moon" || b.id === "Sun") {
        r = Math.max(r, K * Math.tan(0.26 * DEG)); // true size when zoomed in
        if (b.id === "Moon") drawMoon(b, p, r);
        else {
          ctx.fillStyle = b.color;
          ctx.beginPath();
          ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        ctx.fillStyle = b.color;
        ctx.beginPath();
        ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
        ctx.fill();
        if (b.id === "Saturn") {
          ctx.strokeStyle = b.color;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.ellipse(p[0], p[1], r * 2, r * 0.7, -0.35, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.font = "700 12px system-ui, sans-serif";
      ctx.fillStyle = b.color;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(belowHorizon ? `${b.label} (below horizon)` : b.label, p[0] + r + 5, p[1]);
      ctx.globalAlpha = 1;
      hitTargets.push({ x: p[0], y: p[1], r: Math.max(16, r + 8), prio: 3, kind: "body", key: b.id, body: b });
    }
  }

  function drawAircraft() {
    if (!prefs.aircraft) return;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (const a of aircraftList) {
      const p = project(a.v);
      if (!p || p[0] < -20 || p[0] > cssW + 20 || p[1] < -20 || p[1] > cssH + 20) continue;
      const isSel = selected && selected.kind === "aircraft" && selected.key === a.id;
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
      if (isSel) {
        ctx.strokeStyle = a.color;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(p[0], p[1], 12, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (prefs.labels || isSel) {
        ctx.font = "600 11px system-ui, sans-serif";
        ctx.fillStyle = a.color;
        const alt = a.altFt >= 1000 ? `${Math.round(a.altFt / 100) / 10}k ft` : `${Math.round(a.altFt)} ft`;
        ctx.fillText(`${a.callsign || "?"} · ${alt}`, p[0] + 9, p[1]);
      }
      hitTargets.push({ x: p[0], y: p[1], r: 18, prio: 4, kind: "aircraft", key: a.id, aircraft: a });
    }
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

  function render(now) {
    if (!ctx || cssW < 10 || cssH < 10) return;
    if (now - sky.at > SKY_RECALC_MS) recomputeSky(now);
    if (now - aircraftAt > AIRCRAFT_RECALC_MS) recomputeAircraft(now);
    updateCamera();

    const fov = currentFov();
    CX = cssW / 2;
    CY = cssH / 2;
    K = (Math.max(cssW, cssH) / 2) / Math.tan((fov / 2) * DEG);
    hitTargets = [];

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = skyColour();
    ctx.fillRect(0, 0, cssW, cssH);

    drawAltitudeRings();
    drawConstellationLines();
    drawDsos(fov);
    drawStars(fov);
    drawConstellationLabels(fov);
    drawGround();
    drawBodies(fov);
    drawAircraft();
    drawSelectionRing();
    drawReticle();
    updateReadout();
    if (selected) refreshInfo();
  }

  function loop(ts) {
    rafId = null;
    if (!running) return;
    const now = Date.now();
    // Sensor mode redraws at ~30 fps; chart mode only when something changed, plus once a second.
    const interval = prefs.mode === "point" && sensor.got ? 33 : (dirty ? 16 : 1000);
    if (ts - lastFrame >= interval) {
      lastFrame = ts;
      dirty = false;
      render(now);
    }
    rafId = requestAnimationFrame(loop);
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
        <span style="width:6px;"></span>
        <button type="button" data-ls="eye" style="${BTN}pointer-events:auto;" title="Show what you can see unaided from a typical UK garden">👁 Naked eye</button>
        <button type="button" data-ls="scope" style="${BTN}pointer-events:auto;" title="Add fainter stars, Uranus, Neptune and galaxies, nebulae and clusters">🔭 Telescope</button>
        <span style="width:6px;"></span>
        <button type="button" data-ls="zoomout" style="${BTN}pointer-events:auto;" aria-label="Zoom out">−</button>
        <button type="button" data-ls="zoomin" style="${BTN}pointer-events:auto;" aria-label="Zoom in">+</button>
        <span style="width:6px;"></span>
        <button type="button" data-ls="lines" style="${BTN}pointer-events:auto;">Lines</button>
        <button type="button" data-ls="labels" style="${BTN}pointer-events:auto;">Labels</button>
        <button type="button" data-ls="aircraft" style="${BTN}pointer-events:auto;">✈ Aircraft</button>
        <button type="button" data-ls="red" style="${BTN}pointer-events:auto;">🔴 Red light</button>
      </div>
      <div id="livesky-msg" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;display:none;position:absolute;top:46px;left:50%;transform:translateX(-50%);padding:6px 12px;border-radius:8px;background:rgba(10,4,4,0.9);border:1px solid #b91c1c;color:#fecaca;font-size:12px;font-weight:600;cursor:default;max-width:90%;text-align:center;"></div>
      <div id="livesky-readout" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;position:absolute;left:10px;bottom:10px;padding:5px 9px;border-radius:8px;background:rgba(10,4,4,0.75);color:#fca5a5;font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;pointer-events:none;"></div>
      <div id="livesky-info" style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;display:none;position:absolute;right:10px;bottom:10px;width:min(340px, calc(100% - 20px));max-height:calc(100% - 70px);overflow-y:auto;padding:10px 12px;border-radius:10px;background:rgba(10,4,4,0.9);border:1px solid rgba(248,113,113,0.45);color:#fecaca;font-size:12px;line-height:1.45;"></div>
    `;
    canvas = target.querySelector("#livesky-canvas");
    ctx = canvas.getContext("2d");
    hud = target.querySelector("#livesky-hud");
    msgEl = target.querySelector("#livesky-msg");
    infoEl = target.querySelector("#livesky-info");

    hud.querySelectorAll("[data-ls]").forEach((btn) => btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      onHudButton(btn.getAttribute("data-ls"));
    }));
    bindPointer();
    syncHud();

    resizeObs = new ResizeObserver(() => { resize(); dirty = true; });
    resizeObs.observe(target);
    resize();
  }

  function onHudButton(action) {
    if (action === "point") {
      prefs.mode = "point";
      sensor.failed = false;
      startSensors();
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
    } else if (action === "lines" || action === "labels" || action === "aircraft" || action === "red") {
      prefs[action] = !prefs[action];
    }
    savePrefs();
    syncHud();
    dirty = true;
  }

  function zoomBy(factor) {
    const key = prefs.mode === "point" ? "pointFov" : "chartFov";
    prefs[key] = Math.max(FOV_MIN, Math.min(FOV_MAX, prefs[key] * factor));
    savePrefs();
    dirty = true;
  }

  function syncHud() {
    if (!hud) return;
    const on = { point: prefs.mode === "point", chart: prefs.mode === "chart", eye: prefs.vis === "eye", scope: prefs.vis === "scope", lines: prefs.lines, labels: prefs.labels, aircraft: prefs.aircraft, red: prefs.red };
    hud.querySelectorAll("[data-ls]").forEach((btn) => {
      const k = btn.getAttribute("data-ls");
      if (k in on) {
        btn.style.cssText = BTN + "pointer-events:auto;" + (on[k] ? BTN_ON : "");
        btn.setAttribute("aria-pressed", on[k] ? "true" : "false");
      }
    });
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
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const mode = prefs.mode === "point" ? (sensor.got ? "📱" : "📱…") : "🗺";
    el.textContent = `${mode} Facing ${Math.round(d.az) % 360}° ${cardinal16(d.az)} · up ${Math.round(d.alt)}° · ${time}`;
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
    return `${w.thumb ? `<img src="${esc(w.thumb)}" alt="" style="float:right;width:96px;height:96px;object-fit:cover;border-radius:8px;margin:2px 0 6px 8px;border:1px solid rgba(248,113,113,0.35);${imgFilter}">` : ""}
      <div style="margin:4px 0 6px;">${esc(short)}</div>
      <a href="${esc(w.url)}" target="_blank" rel="noopener" style="color:#fca5a5;font-size:11px;">Read more on Wikipedia ↗</a>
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
    return `<div style="font-size:15px;font-weight:800;color:#fff1f2;padding-right:18px;">${text}</div>${sub ? `<div style="color:#fca5a5;font-weight:600;margin-bottom:2px;">${sub}</div>` : ""}`;
  }

  function refreshInfo() {
    if (!infoEl || !selected) return;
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
      const desig = n && n[1] && consByAbbr[con] ? `${n[1]} ${consByAbbr[con].gen}` : null;
      const name = n ? n[0] : "Star";
      html = titleHtml(esc(name), desig ? esc(desig) : (n ? null : "Unnamed star"))
        + (n ? wikiBlock([`${name} (star)`, name], null) : "")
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
    } else if (selected.kind === "aircraft") {
      const a = aircraftList.find((x) => x.id === selected.key);
      if (!a) {
        html = `<div style="font-weight:700;">Aircraft out of view or no longer received.</div>`;
      } else {
        const d = azAltFromEnu(a.v);
        const ac = a.ac;
        const typ = [ac.t, ac.desc].filter(Boolean).join(" · ");
        html = titleHtml(`✈ ${esc(a.callsign || ac.hex || "Aircraft")}`, typ ? esc(typ) : "Aircraft")
          + `<button type="button" data-ls-track="${esc(a.id)}" style="${BTN}margin:6px 0;">🎯 Track on main map</button>`;
        dyn = factRow("Where now", dirText(d.az, d.alt))
          + factRow("Altitude", `${Math.round(a.altFt).toLocaleString()} ft`)
          + factRow("Distance", `${(a.distKm * 0.621371).toFixed(1)} mi`)
          + factRow("Registration", ac.r ? esc(ac.r) : null);
      }
    }
    html += `<button type="button" data-ls-close style="position:absolute;top:4px;right:6px;background:none;border:0;color:#f87171;font-size:13px;cursor:pointer;" aria-label="Close">✕</button>`;

    // Static part (title, photo, description) is rebuilt only when it changes, so the photo
    // doesn't flicker and scrolling isn't reset; the live facts are updated every second.
    let statEl = infoEl.querySelector("[data-info-static]");
    let dynEl = infoEl.querySelector("[data-info-dyn]");
    if (!statEl || !dynEl) {
      infoEl.innerHTML = `<div data-info-static></div><div data-info-dyn style="margin-top:6px;border-top:1px solid rgba(248,113,113,0.25);padding-top:6px;"></div>`;
      statEl = infoEl.querySelector("[data-info-static]");
      dynEl = infoEl.querySelector("[data-info-dyn]");
    }
    if (statEl._html !== html) {
      const wasNewObject = statEl._key !== `${selected.kind}:${selected.key}`;
      statEl._html = html;
      statEl._key = `${selected.kind}:${selected.key}`;
      statEl.innerHTML = html;
      if (wasNewObject) infoEl.scrollTop = 0;
      const close = statEl.querySelector("[data-ls-close]");
      if (close) close.onclick = (e) => { e.stopPropagation(); clearSelection(); };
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

  function clearSelection() {
    selected = null;
    if (infoEl) { infoEl.style.display = "none"; infoEl.innerHTML = ""; }
    dirty = true;
  }

  function selectAt(x, y) {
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
        const key = prefs.mode === "point" ? "pointFov" : "chartFov";
        prefs[key] = Math.max(FOV_MIN, Math.min(FOV_MAX, pinchStart.fov * (pinchStart.d / Math.max(10, d))));
        dirty = true;
        return;
      }
      if (pts.size === 1 && prefs.mode === "chart") {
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
      resize();
      dirty = true;
      lastFrame = 0;
      rafId = requestAnimationFrame(loop);
    }
    return api;
  }

  function stop() {
    running = false;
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
    refresh: () => { sky.at = 0; dirty = true; },
    // Open the details card for an object, e.g. select("body", "Saturn"), select("con", "Ori").
    select: (kind, key) => { selected = { kind, key }; dirty = true; refreshInfo(); }
  };
  window.HOSACLiveSky = api;
})();
