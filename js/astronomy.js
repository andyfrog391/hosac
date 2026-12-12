(function () {
  "use strict";

  const AZMTH_FULL_URL = "https://azmth.space/";
  const AZMTH_EMBED_URL = "https://azmth.space/embed";
  const AZMTH_GROUPS = ["starlink", "gps", "weather", "science", "comms", "station"];

  // Modes: "live" (HOSAC Live Sky) | "globe" (azmth 3D Satellite Globe) | "aurora"
  // (The Stellarium tab was removed; old saved choices for it open Live Sky.)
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
    if (m === "live" || m === "livesky" || m === "live-sky" || m === "sky" || m === "starmap" || m === "chart" || m === "stellarium") {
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
      host.style.position = "relative";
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
    ["astro-sattrack-host", "astro-livesky-host"].forEach((id) => {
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

    const copyCoordBtn = activeAstroMode === "globe"
      ? `<button type="button" id="btn-copy-astro-coords" class="pill-btn" title="Copy coordinates">📋 ${esc(lat.toFixed(2))}, ${esc(lon.toFixed(2))}</button>`
      : "";

    const hasExpandableFrame = activeAstroMode === "globe" || activeAstroMode === "live";
    const expandBtn = hasExpandableFrame
      ? `<button type="button" id="btn-toggle-astro-expand" class="pill-btn">${stageExpanded ? "↙ Normal Size" : "⛶ Expand"}</button>`
      : "";

    const openExternalBtn = activeAstroMode === "globe"
      ? `<a href="${esc(getAzmthTargetUrl())}" target="_blank" rel="noopener noreferrer" class="pill-btn" style="text-decoration:none;display:inline-flex;align-items:center;">Open azmth ↗</a>`
      : "";

    quickWrap.innerHTML = satBtn + satTabBtns + copyCoordBtn + expandBtn + openExternalBtn;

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

  function isNightSkyActive() {
    return Boolean(document.body && document.body.classList.contains("night-mode"));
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
    const auroraHost = document.getElementById("astro-aurora-host");
    const liveHost = document.getElementById("astro-livesky-host");
    if (!satHost || !auroraHost) return;

    // Live Sky runs only while its tab is showing in night mode.
    const liveSky = window.HOSACLiveSky;
    if (liveHost) liveHost.style.display = activeAstroMode === "live" ? "block" : "none";
    if (activeAstroMode === "live") {
      satHost.style.display = "none";
      auroraHost.style.display = "none";
      if (liveSky && liveHost) {
        liveSky.mount(liveHost);
        if (isNightSkyActive()) liveSky.start(); else liveSky.stop();
      } else if (liveHost && !liveHost.dataset.failedNote) {
        liveHost.dataset.failedNote = "1";
        liveHost.innerHTML = `<div style="padding:16px;color:#fca5a5;font-size:13px;">Live Sky couldn't load its star data. Try refreshing the page.</div>`;
      }
      if (stageExpanded) setStageExpanded(true);
      return;
    }
    if (liveSky) liveSky.stop();

    if (activeAstroMode === "aurora") {
      satHost.style.display = "none";
      auroraHost.style.display = "block";
      renderAuroraAlertStage();
    } else {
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
      // Leaving night mode on any tab: stop the sky view.
      if (!(e && e.detail && e.detail.isNight)) {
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