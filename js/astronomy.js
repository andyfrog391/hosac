(function () {
  "use strict";

  const STELLARIUM_EMBED_URL = "https://stellarium.com/sky/"; // stellarium-web.org now redirects here
  const AZMTH_FULL_URL = "https://azmth.space/";
  const AZMTH_EMBED_URL = "https://azmth.space/embed";
  const AZMTH_GROUPS = ["starlink", "gps", "weather", "science", "comms", "station"];

  // Modes: "globe" (azmth 3D Satellite Globe) | "sky" (Stellarium) | "aurora"
  let activeAstroMode = "globe";
  let satTab = "overhead"; // "all" | "overhead" | "filter"
  let satGroupIndex = 0;
  let auroraAlertExpanded = true;
  let stageExpanded = false;
  let bodyObserver = null;

  function normalizeMode(mode) {
    const m = String(mode || "").trim().toLowerCase();
    if (
      m === "globe" ||
      m === "sat" ||
      m === "sats" ||
      m === "satellite" ||
      m === "satellites" ||
      m === "satellitetrack" ||
      m === "azmth"
    ) {
      return "globe";
    }
    if (m === "sky" || m === "starmap" || m === "chart" || m === "stellarium") {
      return "sky";
    }
    if (m === "live" || m === "livesky" || m === "live-sky") {
      return "live";
    }
    if (m === "aurora" || m === "northern-lights") {
      return "aurora";
    }
    return "globe";
  }

  function getActiveGroupName() {
    return AZMTH_GROUPS[satGroupIndex % AZMTH_GROUPS.length];
  }

  function getAzmthTargetUrl() {
    if (satTab === "filter") {
      return `${AZMTH_EMBED_URL}?filter=${encodeURIComponent(getActiveGroupName())}`;
    }
    // Load full azmth.space so the native "Passes Over You" / overhead button and UI controls are available
    return AZMTH_FULL_URL;
  }

  function getActiveFrameHostId() {
    if (activeAstroMode === "globe") return "astro-sattrack-host";
    if (activeAstroMode === "sky") return "astro-stellarium-host";
    if (activeAstroMode === "live") return "astro-livesky-host";
    return null;
  }

  function setText(id, val) {
    const el = document.getElementById(id);
    if (el && val != null) el.textContent = String(val);
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  function getDeviceCoords() {
    const latRaw = (window.currentLocation && Number.isFinite(Number(window.currentLocation.lat)))
      ? Number(window.currentLocation.lat)
      : Number(window.currentLat);
    const lonRaw = (window.currentLocation && Number.isFinite(Number(window.currentLocation.lon)))
      ? Number(window.currentLocation.lon)
      : Number(window.currentLon);

    const lat = Number.isFinite(latRaw) ? latRaw : 51.725;
    const lon = Number.isFinite(lonRaw) ? lonRaw : -2.533;
    const name = (window.currentLocation && window.currentLocation.name)
      || window.currentLocationName
      || `${lat.toFixed(2)}°, ${lon.toFixed(2)}°`;

    return { lat, lon, name };
  }

  // Green = visible/strong chance, Amber = possible/low horizon, Red = not visible/unlikely
  function getAuroraVisibility(now = new Date()) {
    const { lat, lon, name } = getDeviceCoords();
    const absLat = Math.abs(lat);
    const hour = now.getHours();
    const isNightHours = hour >= 17 || hour <= 6;
    const ws = window.hosacWeatherSummary || {};
    const cloudCover = typeof ws.cloudCover === "number" ? ws.cloudCover : null;
    const isRaining = ws.rainState === "ACTIVE";

    let score = 12;
    if (absLat >= 58) score = 78;
    else if (absLat >= 54.5) score = 56;
    else if (absLat >= 51.2) score = 38;
    else if (absLat >= 47.0) score = 20;
    else score = 8;

    if (!isNightHours) score = Math.max(4, Math.round(score * 0.25));
    if (isRaining) score = Math.max(4, Math.round(score * 0.2));
    else if (cloudCover !== null) {
      const clearFactor = Math.max(0.2, 1 - (cloudCover / 100) * 0.75);
      score = Math.round(score * clearFactor);
    }

    let state = "red";
    let label = "Not Visible Tonight";
    let color = "#ef4444";
    let bg = "rgba(239, 68, 68, 0.16)";
    let border = "rgba(239, 68, 68, 0.6)";

    if (score >= 52) {
      state = "green";
      label = "Visible Chance Tonight";
      color = "#22c55e";
      bg = "rgba(34, 197, 94, 0.16)";
      border = "rgba(34, 197, 94, 0.65)";
    } else if (score >= 28) {
      state = "amber";
      label = "Possible / Low Horizon";
      color = "#f59e0b";
      bg = "rgba(245, 158, 11, 0.16)";
      border = "rgba(245, 158, 11, 0.65)";
    }

    const direction = lat >= 0
      ? "Look North to North-North-West (345°–015°), low above horizon (5°–25°)."
      : "Look South to South-South-East (165°–195°), low above horizon (5°–25°).";
    const windowText = isNightHours
      ? "Night window active now (21:00–02:00 darkest)."
      : "Wait until full darkness after dusk.";
    const skyText = isRaining
      ? "Rain/cloud currently obstructing view."
      : cloudCover !== null
        ? `Cloud cover ~${Math.round(cloudCover)}%.`
        : "Find a dark spot away from streetlights with a clear northern horizon.";

    return { score, state, label, color, bg, border, direction, windowText, skyText, name, lat, lon };
  }

  function applyAuroraButtonTint() {
    const info = getAuroraVisibility(new Date());
    document.querySelectorAll('[data-astro-mode="aurora"]').forEach((btn) => {
      btn.style.borderColor = info.border;
      btn.style.color = info.color;
      btn.style.backgroundColor = info.bg;
    });
  }

  function removeUnwantedSwitches() {
    document
      .querySelectorAll('[data-astro-mode="planets"], [data-astro-mode="satellites"], [data-astro-mode="sats"]')
      .forEach((el) => el.remove());
  }

  function getMount() {
    return (
      document.getElementById("astronomy-canvas-host") ||
      document.getElementById("astronomy-stage-container") ||
      document.getElementById("left-night-pane")
    );
  }

  function ensureStageStructure(mount) {
    if (!mount) return null;
    if (!mount.querySelector(".astro-stage-wrap")) {
      mount.innerHTML = `
        <div class="astro-stage-wrap" style="position:relative;width:100%;height:100%;display:flex;flex-direction:column;background:#020617;overflow:hidden;">
          <div id="astro-sattrack-host" style="display:none;width:100%;height:100%;background:#020617;"></div>
          <div id="astro-stellarium-host" style="display:none;width:100%;height:100%;background:#020617;"></div>
          <div id="astro-livesky-host" style="display:none;position:relative;width:100%;height:100%;overflow:hidden;background:#02050d;"></div>
          <div id="astro-aurora-host" style="display:none;width:100%;height:100%;padding:14px;overflow-y:auto;background:#040814;"></div>
        </div>
      `;
    }
    return mount.querySelector(".astro-stage-wrap");
  }

  function applyHostExpandStyles(host, expanded) {
    if (!host) return;
    if (expanded) {
      host.classList.add("is-expanded");
      host.style.position = "fixed";
      host.style.inset = "8px";
      host.style.width = "calc(100vw - 16px)";
      host.style.height = "calc(100vh - 16px)"; // older TV browsers: no dvh
      host.style.height = "calc(100dvh - 16px)";
      host.style.zIndex = "2500";
      host.style.borderRadius = "10px";
      host.style.border = "1px solid rgba(148,163,184,0.45)";
      host.style.boxShadow = "0 20px 50px rgba(0,0,0,0.85)";
    } else {
      host.classList.remove("is-expanded");
      host.style.position = "relative"; // keeps the sky compass overlay anchored to the host
      host.style.inset = "";
      host.style.width = "100%";
      host.style.height = "100%";
      host.style.zIndex = "";
      host.style.borderRadius = "";
      host.style.border = "";
      host.style.boxShadow = "";
    }
  }

  function clearExpandedClasses() {
    ["astro-sattrack-host", "astro-stellarium-host", "astro-livesky-host"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) applyHostExpandStyles(el, false);
    });
    const exitBtn = document.getElementById("btn-exit-astro-expand");
    if (exitBtn) exitBtn.style.display = "none";
  }

  function setStageExpanded(expanded) {
    const activeHostId = getActiveFrameHostId();
    stageExpanded = Boolean(expanded && activeHostId);
    clearExpandedClasses();

    if (!stageExpanded || !activeHostId) {
      renderToolbarQuickActions();
      return;
    }

    const host = document.getElementById(activeHostId);
    if (!host) {
      stageExpanded = false;
      renderToolbarQuickActions();
      return;
    }

    host.style.display = "block";
    applyHostExpandStyles(host, true);

    let exitBtn = document.getElementById("btn-exit-astro-expand");
    if (!exitBtn) {
      exitBtn = document.createElement("button");
      exitBtn.type = "button";
      exitBtn.id = "btn-exit-astro-expand";
      exitBtn.textContent = "✕ Exit Full View";
      exitBtn.style.cssText = [
        "position:fixed",
        "top:18px",
        "right:18px",
        "z-index:2600",
        "padding:7px 12px",
        "border-radius:8px",
        "border:1px solid rgba(148,163,184,0.55)",
        "background:rgba(15,23,42,0.95)",
        "color:#f8fafc",
        "font-size:12px",
        "font-weight:700",
        "cursor:pointer"
      ].join(";");
      exitBtn.addEventListener("click", () => setStageExpanded(false));
      document.body.appendChild(exitBtn);
    }
    exitBtn.style.display = "inline-flex";

    renderToolbarQuickActions();
  }

  function renderToolbarQuickActions() {
    const nightPane = document.getElementById("left-night-pane");
    const toolbar = nightPane ? nightPane.querySelector(".pane-toolbar") : null;
    if (!toolbar) return;

    const { lat, lon } = getDeviceCoords();
    const coordStr = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;

    let quickWrap = toolbar.querySelector("#astro-toolbar-actions");
    if (!quickWrap) {
      quickWrap = document.createElement("div");
      quickWrap.id = "astro-toolbar-actions";
      quickWrap.style.cssText = "display:flex;align-items:center;gap:5px;margin-left:auto;";
      toolbar.appendChild(quickWrap);
    }

    const satBtn = activeAstroMode !== "globe"
      ? `<button type="button" data-astro-mode="globe" class="pill-btn">🛰 azmth</button>`
      : "";

    const satTabBtns = activeAstroMode === "globe"
      ? [
          `<button type="button" data-sat-tab="overhead" class="pill-btn ${satTab === "overhead" ? "active" : ""}" title="Full azmth view with Passes Over You button">Overhead</button>`,
          `<button type="button" data-sat-tab="filter" class="pill-btn ${satTab === "filter" ? "active" : ""}" title="Cycle azmth satellite group filter">Filter: ${esc(getActiveGroupName())}</button>`
        ].join("")
      : "";

    const copyCoordBtn = (activeAstroMode === "sky" || activeAstroMode === "globe")
      ? `<button type="button" id="btn-copy-astro-coords" class="pill-btn" title="Copy coordinates">📋 ${esc(lat.toFixed(2))}, ${esc(lon.toFixed(2))}</button>`
      : "";

    const hasExpandableFrame = activeAstroMode === "sky" || activeAstroMode === "globe" || activeAstroMode === "live";
    const expandBtn = hasExpandableFrame
      ? `<button type="button" id="btn-toggle-astro-expand" class="pill-btn">${stageExpanded ? "↙ Normal Size" : "⛶ Expand"}</button>`
      : "";

    const externalUrl = activeAstroMode === "globe" ? getAzmthTargetUrl() : buildStellariumUrl();
    const externalLabel = activeAstroMode === "globe" ? "Open azmth ↗" : "Open Stellarium ↗";
    const openExternalBtn = activeAstroMode === "live"
      ? ""
      : `<a href="${esc(externalUrl)}" target="_blank" rel="noopener noreferrer" class="pill-btn" style="text-decoration:none;display:inline-flex;align-items:center;">${esc(externalLabel)}</a>`;

    const nowBtn = activeAstroMode === "sky"
      ? `<button type="button" id="btn-astro-sky-now" class="pill-btn" title="Re-sync the sky chart to the current time and your location">⟳ Now</button>`
      : "";

    quickWrap.innerHTML = satBtn + satTabBtns + nowBtn + copyCoordBtn + expandBtn + openExternalBtn;

    const skyNowBtn = quickWrap.querySelector("#btn-astro-sky-now");
    if (skyNowBtn) {
      skyNowBtn.addEventListener("click", (e) => {
        e.preventDefault();
        renderStellariumStage(true);
      });
    }

    quickWrap.querySelectorAll("[data-astro-mode]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        setAstroMode(btn.getAttribute("data-astro-mode"));
      });
    });

    quickWrap.querySelectorAll("[data-sat-tab]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        const chosen = btn.getAttribute("data-sat-tab");
        if (chosen === "overhead") {
          satTab = "overhead";
        } else if (chosen === "filter") {
          if (satTab === "filter") {
            satGroupIndex = (satGroupIndex + 1) % AZMTH_GROUPS.length;
          } else {
            satTab = "filter";
          }
        }
        renderSatelliteTrackStage(true);
        updateReadouts();
      });
    });

    const copyBtn = quickWrap.querySelector("#btn-copy-astro-coords");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(coordStr).catch(() => {});
        }
        copyBtn.textContent = "✓ Copied";
        setTimeout(() => {
          if (copyBtn.isConnected) {
            copyBtn.textContent = `📋 ${lat.toFixed(2)}, ${lon.toFixed(2)}`;
          }
        }, 1200);
      });
    }

    const expandToggle = quickWrap.querySelector("#btn-toggle-astro-expand");
    if (expandToggle) {
      expandToggle.addEventListener("click", () => setStageExpanded(!stageExpanded));
    }

    const info = getAuroraVisibility(new Date());
    if (activeAstroMode === "live") {
      setText("astro-sky-readout", "● LIVE SKY");
    } else if (activeAstroMode === "sky") {
      setText("astro-sky-readout", "Stellarium");
      updateSkySyncBadge();
    } else if (activeAstroMode === "aurora") setText("astro-sky-readout", info.label);
    else if (satTab === "filter") setText("astro-sky-readout", `azmth · ${getActiveGroupName()}`);
    else setText("astro-sky-readout", "azmth · Overhead");
  }

  function updateReadouts() {
    renderToolbarQuickActions();
    applyAuroraButtonTint();
  }

  function renderSatelliteTrackStage(forceReload = false) {
    const host = document.getElementById("astro-sattrack-host");
    if (!host) return;

    const targetUrl = getAzmthTargetUrl();
    const existingIframe = host.querySelector("iframe");

    if (!existingIframe) {
      host.innerHTML = `
        <iframe
          id="azmth-iframe"
          src="${esc(targetUrl)}"
          title="azmth Live 3D Satellite Globe"
          allow="geolocation *; fullscreen"
          loading="lazy"
          style="width:100%;height:100%;border:0;display:block;background:#020617;"
        ></iframe>
      `;
    } else if (forceReload && existingIframe.getAttribute("src") !== targetUrl) {
      existingIframe.setAttribute("src", targetUrl);
    }
  }

  // ---- Stellarium clock sync -------------------------------------------------------------
  // Stellarium Web runs its clock in real time, but only from the moment it was started, and
  // with no date in its URL it starts at "the next time it's properly dark" instead of now.
  // HOSAC used to load it at start-up (often in daytime), so by night the chart could be hours
  // ahead of the real sky. Now it is loaded only while the Sky Chart is on screen, always with
  // the current time and location, and reloaded after the screen has been asleep.
  const STELLARIUM_WAKE_RESYNC_MS = 5 * 60 * 1000; // hidden longer than this → reload on return
  let stellariumLocKey = "";
  let stellariumLoadedAt = 0;
  let pageHiddenSince = 0;

  function buildStellariumUrl() {
    const { lat, lon } = getDeviceCoords();
    const params = [
      `date=${encodeURIComponent(new Date().toISOString())}`,
      `lat=${lat.toFixed(4)}`,
      `lng=${lon.toFixed(4)}`,
      "elev=0",
      "az=180", // face south, where the planets and Moon cross the UK sky
      "alt=25"
    ];
    return `${STELLARIUM_EMBED_URL}?${params.join("&")}`;
  }

  function stellariumLocationKey() {
    const { lat, lon } = getDeviceCoords();
    return `${lat.toFixed(2)},${lon.toFixed(2)}`; // ~1 km: ignore GPS jitter
  }

  function isNightSkyActive() {
    return Boolean(document.body && document.body.classList.contains("night-mode"));
  }

  function unloadStellarium() {
    const host = document.getElementById("astro-stellarium-host");
    const frame = host && host.querySelector("#stellarium-iframe");
    if (frame) frame.remove();
    stellariumLocKey = "";
    stellariumLoadedAt = 0;
  }

  function renderStellariumStage(forceFresh = false) {
    const host = document.getElementById("astro-stellarium-host");
    if (!host) return;

    // Daytime: don't run Stellarium hidden in the background.
    if (!isNightSkyActive()) {
      unloadStellarium();
      return;
    }

    const locKey = stellariumLocationKey();
    let frame = host.querySelector("#stellarium-iframe");

    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "stellarium-iframe";
      frame.title = "Stellarium Sky View";
      frame.setAttribute("allow", "geolocation *; fullscreen");
      frame.style.cssText = "width:100%;height:100%;border:0;display:block;background:#020617;";
      frame.src = buildStellariumUrl();
      host.insertBefore(frame, host.firstChild);
      stellariumLocKey = locKey;
      stellariumLoadedAt = Date.now();
    } else if (forceFresh || locKey !== stellariumLocKey) {
      frame.src = buildStellariumUrl();
      stellariumLocKey = locKey;
      stellariumLoadedAt = Date.now();
    }
    ensureSkyCompass(host);
    updateSkySyncBadge();
  }

  function updateSkySyncBadge() {
    const badge = document.getElementById("astro-sky-readout");
    if (!badge || activeAstroMode !== "sky" || !stellariumLoadedAt) return;
    const t = new Date(stellariumLoadedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    badge.textContent = `● LIVE SKY · synced ${t}`;
    badge.title = "Sky chart started at the real time and runs in real time from there. Press ⟳ Now to re-sync.";
  }

  // Tablet asleep (or Fully Kiosk screen off) for a while: re-sync when it wakes.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      pageHiddenSince = Date.now();
      return;
    }
    const wasAway = pageHiddenSince && Date.now() - pageHiddenSince > STELLARIUM_WAKE_RESYNC_MS;
    pageHiddenSince = 0;
    if (wasAway && activeAstroMode === "sky" && isNightSkyActive()) {
      renderStellariumStage(true);
    }
  });

  // ---- Sky Chart compass -------------------------------------------------------------
  // Stellarium runs in a cross-origin iframe, so the chart itself can't be rotated. This overlay
  // reads the tablet/phone compass and shows which way the device is facing, in the same
  // N / E / S / W terms the chart uses. Red-on-black keeps night vision.
  const COMPASS_COLLAPSED_KEY = "hosac_sky_compass_collapsed_v1";
  const COMPASS_NO_SENSOR_MS = 3000;
  const CARDINALS16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  let compassHeading = null;      // smoothed heading in degrees, 0 = north
  let compassListening = false;
  let compassGotReading = false;
  let compassNoSensorTimer = null;

  function compassCardinal(deg) {
    return CARDINALS16[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];
  }

  function screenAngle() {
    if (screen.orientation && Number.isFinite(screen.orientation.angle)) return screen.orientation.angle;
    return Number.isFinite(window.orientation) ? window.orientation : 0;
  }

  function onCompassOrientation(e) {
    let raw = null;
    if (Number.isFinite(e.webkitCompassHeading)) {
      // iOS: already a compass heading for the top of the device.
      raw = e.webkitCompassHeading + screenAngle();
    } else if (e.absolute && Number.isFinite(e.alpha)) {
      // Android / Chrome: alpha counts anticlockwise from north.
      raw = 360 - e.alpha + screenAngle();
    }
    if (raw == null) return;
    raw = ((raw % 360) + 360) % 360;

    compassGotReading = true;
    if (compassHeading == null) {
      compassHeading = raw;
    } else {
      // Smooth the jitter, taking the short way round through north.
      const diff = ((raw - compassHeading + 540) % 360) - 180;
      compassHeading = (compassHeading + diff * 0.2 + 360) % 360;
    }
    updateSkyCompass();
  }

  function startCompass() {
    if (compassListening) return;
    if (!window.isSecureContext) {
      setCompassStatus("Compass needs HOSAC opened over https://");
      return;
    }
    if (typeof window.DeviceOrientationEvent === "undefined") {
      setCompassStatus("No compass on this device");
      return;
    }
    compassListening = true;
    if ("ondeviceorientationabsolute" in window) {
      window.addEventListener("deviceorientationabsolute", onCompassOrientation);
    } else {
      window.addEventListener("deviceorientation", onCompassOrientation);
    }
    clearTimeout(compassNoSensorTimer);
    compassNoSensorTimer = setTimeout(() => {
      if (!compassGotReading) setCompassStatus("No compass on this device");
    }, COMPASS_NO_SENSOR_MS);
  }

  // iOS 13+ only allows the compass after the user taps a button.
  function needsCompassPermission() {
    return typeof window.DeviceOrientationEvent !== "undefined" &&
      typeof window.DeviceOrientationEvent.requestPermission === "function";
  }

  function requestCompassPermission() {
    window.DeviceOrientationEvent.requestPermission()
      .then((result) => {
        if (result === "granted") {
          setCompassStatus("");
          startCompass();
        } else {
          setCompassStatus("Compass permission was refused");
        }
      })
      .catch(() => setCompassStatus("Compass permission was refused"));
  }

  function setCompassStatus(text) {
    const el = document.getElementById("sky-compass-status");
    if (el) {
      el.textContent = text;
      el.style.display = text ? "block" : "none";
    }
    const enableBtn = document.getElementById("sky-compass-enable");
    if (enableBtn && text) enableBtn.style.display = "none";
    // Without a live heading, show the rose north-up as a reference with a Polaris tip.
    if (text && !compassGotReading) updateSkyCompass();
  }

  function ensureSkyCompass(host) {
    if (!host) return;
    if (!host.style.position) host.style.position = "relative";
    let wrap = host.querySelector("#sky-compass");
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.id = "sky-compass";
      wrap.style.cssText = [
        "position:absolute", "right:12px", "bottom:64px", "z-index:5",
        "width:132px", "padding:8px 8px 6px", "border-radius:12px",
        "background:rgba(10,4,4,0.82)", "border:1px solid rgba(248,113,113,0.35)",
        "color:#fca5a5", "font-family:inherit", "text-align:center",
        "box-shadow:0 6px 18px rgba(0,0,0,0.6)", "user-select:none"
      ].join(";");

      const ticks = Array.from({ length: 36 }, (_, i) => {
        const major = i % 9 === 0;
        return `<line x1="50" y1="${major ? 7 : 9}" x2="50" y2="${major ? 14 : 12}" stroke="${major ? "#f87171" : "#7f1d1d"}" stroke-width="${major ? 1.6 : 0.8}" transform="rotate(${i * 10} 50 50)"/>`;
      }).join("");
      const label = (txt, angle, colour, size) =>
        `<text x="50" y="24" text-anchor="middle" font-size="${size}" font-weight="800" fill="${colour}" transform="rotate(${angle} 50 50)">${txt}</text>`;

      wrap.innerHTML = `
        <button type="button" id="sky-compass-toggle" title="Hide / show compass"
          style="position:absolute;top:3px;right:5px;background:none;border:0;color:#f87171;font-size:12px;cursor:pointer;padding:2px 4px;">–</button>
        <div id="sky-compass-body">
          <svg viewBox="0 0 100 100" width="112" height="112" style="display:block;margin:0 auto;overflow:visible;">
            <circle cx="50" cy="50" r="45" fill="#0b0303" stroke="#7f1d1d" stroke-width="1.2"/>
            <g id="sky-compass-rose" style="transition:transform 0.15s linear;transform-origin:50px 50px;">
              ${ticks}
              ${label("N", 0, "#ef4444", 12)}
              ${label("E", 90, "#fca5a5", 10)}
              ${label("S", 180, "#fca5a5", 10)}
              ${label("W", 270, "#fca5a5", 10)}
              <polygon points="50,28 46,50 54,50" fill="#ef4444"/>
              <polygon points="50,72 46,50 54,50" fill="#450a0a" stroke="#7f1d1d" stroke-width="0.6"/>
            </g>
            <polygon points="50,0 45,8 55,8" fill="#fecaca"/>
            <circle cx="50" cy="50" r="2.4" fill="#fecaca"/>
          </svg>
          <div id="sky-compass-readout" style="font-size:13px;font-weight:800;letter-spacing:0.04em;margin-top:2px;">—</div>
          <div id="sky-compass-sub" style="font-size:10px;color:#f87171;opacity:0.8;line-height:1.3;">Point the top of the device</div>
          <button type="button" id="sky-compass-enable"
            style="display:none;margin-top:5px;padding:3px 8px;border-radius:6px;border:1px solid #b91c1c;background:#450a0a;color:#fecaca;font-size:11px;font-weight:700;cursor:pointer;">Enable compass</button>
          <div id="sky-compass-status" style="display:none;margin-top:4px;font-size:10px;color:#fca5a5;line-height:1.3;"></div>
        </div>
      `;
      host.appendChild(wrap);

      const body = wrap.querySelector("#sky-compass-body");
      const toggle = wrap.querySelector("#sky-compass-toggle");
      const applyCollapsed = (collapsed) => {
        body.style.display = collapsed ? "none" : "block";
        toggle.textContent = collapsed ? "🧭" : "–";
        toggle.style.position = collapsed ? "static" : "absolute";
        toggle.style.fontSize = collapsed ? "18px" : "12px";
        wrap.style.width = collapsed ? "auto" : "132px";
        wrap.style.padding = collapsed ? "4px" : "8px 8px 6px";
      };
      applyCollapsed(localStorage.getItem(COMPASS_COLLAPSED_KEY) === "1");
      toggle.addEventListener("click", () => {
        const collapsed = body.style.display !== "none";
        localStorage.setItem(COMPASS_COLLAPSED_KEY, collapsed ? "1" : "0");
        applyCollapsed(collapsed);
      });

      const enableBtn = wrap.querySelector("#sky-compass-enable");
      enableBtn.addEventListener("click", () => {
        enableBtn.style.display = "none";
        requestCompassPermission();
      });

      if (needsCompassPermission()) {
        enableBtn.style.display = "inline-block";
      } else {
        startCompass();
      }
    }
    updateSkyCompass();
  }

  function updateSkyCompass() {
    const rose = document.getElementById("sky-compass-rose");
    const readout = document.getElementById("sky-compass-readout");
    const sub = document.getElementById("sky-compass-sub");
    if (!rose || !readout || !sub) return;

    if (compassHeading == null) {
      // No live heading: north-up reference with the Pole Star as a way to find north by eye.
      rose.style.transform = "rotate(0deg)";
      const { lat } = getDeviceCoords();
      readout.textContent = "N ↑";
      sub.textContent = Number.isFinite(lat) && lat > 0
        ? `Find north: Polaris sits ${Math.round(lat)}° up, due N`
        : "Point the top of the device";
      return;
    }

    const h = compassHeading;
    // Spin the rose so its N points to real north; the fixed marker at the top is where the device faces.
    rose.style.transform = `rotate(${-h}deg)`;
    readout.textContent = `${Math.round(h) % 360}° ${compassCardinal(h)}`;
    sub.textContent = "Facing (top of device)";
  }

  function renderAuroraAlertStage() {
    const host = document.getElementById("astro-aurora-host");
    if (!host) return;

    const info = getAuroraVisibility(new Date());
    host.innerHTML = `
      <button
        type="button"
        id="astro-aurora-alert-btn"
        aria-expanded="${auroraAlertExpanded ? "true" : "false"}"
        style="width:100%;text-align:left;padding:14px 16px;border-radius:10px;background:${info.bg};border:1.5px solid ${info.border};color:#f8fafc;cursor:pointer;"
      >
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <div style="display:flex;align-items:center;gap:10px;">
            <span style="width:12px;height:12px;border-radius:999px;background:${info.color};display:inline-block;"></span>
            <span style="font-size:14px;font-weight:700;color:${info.color};">${esc(info.label)}</span>
          </div>
          <span style="font-size:12px;font-weight:700;color:#e2e8f0;">${auroraAlertExpanded ? "Hide directions ▲" : "Click for directions ▼"}</span>
        </div>
        ${auroraAlertExpanded ? `
          <div style="margin-top:10px;padding-top:10px;border-top:1px solid rgba(148,163,184,0.22);font-size:12px;color:#e2e8f0;line-height:1.5;">
            <div><strong>Direction:</strong> ${esc(info.direction)}</div>
            <div style="margin-top:4px;"><strong>Window:</strong> ${esc(info.windowText)}</div>
            <div style="margin-top:4px;color:#cbd5e1;"><strong>Conditions:</strong> ${esc(info.skyText)}</div>
          </div>
        ` : ""}
      </button>
    `;

    const btn = document.getElementById("astro-aurora-alert-btn");
    if (btn) {
      btn.addEventListener("click", () => {
        auroraAlertExpanded = !auroraAlertExpanded;
        renderAuroraAlertStage();
      });
    }
  }

  function syncStageVisibility() {
    const satHost = document.getElementById("astro-sattrack-host");
    const stellariumHost = document.getElementById("astro-stellarium-host");
    const auroraHost = document.getElementById("astro-aurora-host");
    const liveHost = document.getElementById("astro-livesky-host");
    if (!satHost || !stellariumHost || !auroraHost) return;

    // Live Sky runs only while its tab is showing in night mode.
    const liveSky = window.HOSACLiveSky;
    if (liveHost) liveHost.style.display = activeAstroMode === "live" ? "block" : "none";
    if (activeAstroMode === "live") {
      satHost.style.display = "none";
      auroraHost.style.display = "none";
      stellariumHost.style.display = "none";
      unloadStellarium();
      if (liveSky && liveHost) {
        liveSky.mount(liveHost);
        if (isNightSkyActive()) liveSky.start(); else liveSky.stop();
      } else if (liveHost && !liveHost.dataset.failedNote) {
        liveHost.dataset.failedNote = "1";
        liveHost.innerHTML = `<div style="padding:16px;color:#fca5a5;font-size:13px;">Live Sky couldn't load its star data. Try refreshing, or use the Stellarium tab.</div>`;
      }
      if (stageExpanded) setStageExpanded(true);
      return;
    }
    if (liveSky) liveSky.stop();

    if (activeAstroMode === "sky") {
      satHost.style.display = "none";
      auroraHost.style.display = "none";
      stellariumHost.style.display = "block";
      renderStellariumStage();
    } else if (activeAstroMode === "aurora") {
      satHost.style.display = "none";
      stellariumHost.style.display = "none";
      auroraHost.style.display = "block";
      renderAuroraAlertStage();
    } else {
      stellariumHost.style.display = "none";
      auroraHost.style.display = "none";
      satHost.style.display = "block";
      renderSatelliteTrackStage(false);
    }

    if (stageExpanded) {
      setStageExpanded(true);
    }
  }

  function drawAstroView() {
    const mount = getMount();
    if (!mount) return;
    ensureStageStructure(mount);
    syncStageVisibility();
  }

  function setAstroMode(mode) {
    activeAstroMode = normalizeMode(mode);
    window.activeAstroMode = activeAstroMode;

    document.querySelectorAll("[data-astro-mode]").forEach((btn) => {
      const btnMode = normalizeMode(btn.getAttribute("data-astro-mode"));
      const isMatch = btnMode === activeAstroMode;
      btn.classList.toggle("active", isMatch);
      btn.classList.toggle("is-active", isMatch);
    });

    if (activeAstroMode === "aurora" && stageExpanded) {
      setStageExpanded(false);
    }

    updateReadouts();
    drawAstroView();
  }

  function refreshForCurrentGeolocation() {
    updateReadouts();
    drawAstroView();
  }

  function bindControls() {
    removeUnwantedSwitches();
    applyAuroraButtonTint();

    document.querySelectorAll("[data-astro-mode]").forEach((btn) => {
      if (btn.dataset.astroBound === "1") return;
      btn.dataset.astroBound = "1";
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        setAstroMode(btn.getAttribute("data-astro-mode"));
      });
    });

    window.addEventListener("resize", () => {
      setTimeout(drawAstroView, 60);
    });

    window.addEventListener("hosac:sky-mode-changed", (e) => {
      // Leaving night mode on any tab: drop Stellarium so tonight's chart starts fresh.
      if (!(e && e.detail && e.detail.isNight)) {
        unloadStellarium();
        if (window.HOSACLiveSky) window.HOSACLiveSky.stop();
      }
      refreshForCurrentGeolocation();
      setTimeout(drawAstroView, 60);
    });

    window.addEventListener("hosac:location-updated", refreshForCurrentGeolocation);

    if (!bodyObserver && document.body) {
      bodyObserver = new MutationObserver(() => {
        if (document.body.classList.contains("night-mode")) {
          refreshForCurrentGeolocation();
          setTimeout(drawAstroView, 60);
        }
      });
      bodyObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
  }

  window.setAstroMode = setAstroMode;
  window.buildOrResizeVirtualSky = drawAstroView;
  window.refreshAstronomyForLocation = refreshForCurrentGeolocation;

  function initAstronomy() {
    bindControls();
    setAstroMode("live");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initAstronomy);
  } else {
    initAstronomy();
  }
})();