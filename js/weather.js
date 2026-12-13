(function () {
  "use strict";

  const WEATHER_REFRESH_MS = 10 * 60 * 1000;   // Open-Meteo telemetry + forecast panel
  const RADAR_REFRESH_MS = 5 * 60 * 1000;      // radar embed / RainViewer frame refresh
  // Live radar (Radar tab): RainViewer publishes a new frame every 10 min; poll every minute so a
  // new frame appears within ~60 s of being published. Only the newest frame is ever shown.
  const RADAR_LIVE_POLL_MS = 60 * 1000;
  const RADAR_STALE_MS = 25 * 60 * 1000;       // newest frame older than this = feed delayed
  const IFRAME_LOAD_TIMEOUT_MS = 15 * 1000;

  // Used only until the first location fix is published by location.js.
  const FALLBACK_LAT = 51.725;
  const FALLBACK_LON = -2.533;
  const FALLBACK_PLACE = "Current location";

  const DEFAULT_ZOOM = 6;
  const MIN_ZOOM = 3;
  const MAX_ZOOM = 11;
  const RAINVIEWER_MAX_NATIVE_ZOOM = 7; // free RainViewer tiles stop at zoom 7

  const LAYER_KEY = "hosac_wx_layer_v1";
  const PROVIDER_KEY = "hosac_wx_provider_v1";
  const ZOOM_KEY = "hosac_wx_zoom_v1";

  const VENTUSKY_LAYER_MAP = {
    radar: "radar",
    rain24: "rain-1h",
    windy: "gust",
    wind: "wind",
    temp: "temperature-2m"
  };

  function readStore(key) {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  }

  function writeStore(key, val) {
    try { localStorage.setItem(key, String(val)); } catch (_) {}
  }

  // "clouds" was the old name of the Forecast (Met Office) tab; keep accepting it.
  function normalizeLayer(layer) {
    const k = String(layer == null ? "" : layer).trim().toLowerCase();
    if (k === "clouds" || k === "cloud" || k === "forecast") return "forecast";
    return k || "radar";
  }

  function clampZoom(z) {
    if (z === null || z === undefined || z === "") return DEFAULT_ZOOM;
    const n = Math.round(Number(z));
    return Number.isFinite(n) ? Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, n)) : DEFAULT_ZOOM;
  }

  let rainRadarMap = null;
  let radarTileLayer = null;
  let radarHomeMarker = null;
  let currentRadarPath = null;
  let activeWeatherLayer = normalizeLayer(readStore(LAYER_KEY) || "radar");
  let currentEmbedZoom = clampZoom(readStore(ZOOM_KEY));
  let weatherTimer = null;
  let radarTimer = null;
  let latestRainViewerPath = null;
  let useLeafletFallback = readStore(PROVIDER_KEY) === "leaflet";
  let isForecastExpanded = false;
  let pendingFrame = null;
  let lastEmbedLocKey = "";
  let weatherReqId = 0;
  let lastWeatherOkAt = 0;
  let lastRadarAt = 0;
  let latestRainViewerTime = 0;   // unix seconds of the newest radar frame
  let radarLiveTimer = null;
  let radarBadgeTimer = null;
  let radarCenterKey = "";        // location the radar map was last centred on

  function isForecastLayer(layer) {
    return normalizeLayer(layer == null ? activeWeatherLayer : layer) === "forecast";
  }

  // The Radar tab is always the live RainViewer map (no Ventusky timeline, so no browsing the past).
  // Other tabs use Ventusky unless it failed / the user switched source.
  function usesLiveRadarMap() {
    if (isForecastLayer()) return false;
    return activeWeatherLayer === "radar" || useLeafletFallback;
  }

  function ensureRadarLiveBadge() {
    const host = getEmbedHost();
    if (!host) return null;
    let badge = document.getElementById("wx-radar-live-badge");
    if (!badge) {
      badge = document.createElement("div");
      badge.id = "wx-radar-live-badge";
      badge.setAttribute("aria-live", "polite");
      badge.style.cssText =
        "position:absolute;left:10px;bottom:22px;z-index:1001;display:none;align-items:center;gap:6px;" +
        "padding:4px 9px;border-radius:999px;background:rgba(15,23,42,0.88);border:1px solid rgba(148,163,184,0.35);" +
        "color:#f8fafc;font:700 11px/1.2 system-ui,-apple-system,sans-serif;letter-spacing:0.04em;pointer-events:none;";
      host.appendChild(badge);
    }
    return badge;
  }

  function updateRadarLiveBadge() {
    const badge = ensureRadarLiveBadge();
    if (!badge) return;
    const show = usesLiveRadarMap();
    badge.style.display = show ? "flex" : "none";
    if (!show) return;
    if (!latestRainViewerTime) {
      badge.innerHTML = `<span style="color:#94a3b8">●</span> LIVE RADAR · connecting…`;
      return;
    }
    const ageMs = Date.now() - latestRainViewerTime * 1000;
    const mins = Math.max(0, Math.round(ageMs / 60000));
    const clock = new Date(latestRainViewerTime * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const stale = ageMs > RADAR_STALE_MS;
    const dot = stale ? "#f59e0b" : "#22c55e";
    const label = stale ? "RADAR DELAYED" : "LIVE RADAR";
    badge.innerHTML = `<span style="color:${dot}">●</span> ${label} · ${clock} · ${mins < 1 ? "just now" : `${mins} min ago`}`;
  }

  // Checks for a newer radar frame and swaps it in. Cheap: one small JSON request.
  function pollLiveRadar(force) {
    if (!usesLiveRadarMap()) return;
    if (document.hidden && !force) return;
    // Skip while the radar isn't on screen (e.g. Night Sky has replaced the weather pane).
    const mapEl = document.getElementById("weather-map");
    if (!force && mapEl && rainRadarMap && mapEl.offsetParent === null) return;
    refreshRainViewerTimestamp().then(() => {
      if (usesLiveRadarMap()) updateRainRadar(activeWeatherLayer);
    });
  }

  function setText(id, value) {
    const el = document.getElementById(id);
    if (el && value != null) {
      el.textContent = String(value);
    }
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatLocalDateYmd(date = new Date()) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  // The Met Office forecast URL is keyed by a geohash of the place, so derive it from the live position.
  const GEOHASH_BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

  function encodeGeohash(lat, lon, precision) {
    const len = precision || 9;
    const latR = [-90, 90];
    const lonR = [-180, 180];
    let hash = "";
    let idx = 0;
    let bit = 0;
    let even = true;
    while (hash.length < len) {
      const range = even ? lonR : latR;
      const val = even ? lon : lat;
      const mid = (range[0] + range[1]) / 2;
      if (val >= mid) {
        idx = idx * 2 + 1;
        range[0] = mid;
      } else {
        idx = idx * 2;
        range[1] = mid;
      }
      even = !even;
      bit += 1;
      if (bit === 5) {
        hash += GEOHASH_BASE32[idx];
        bit = 0;
        idx = 0;
      }
    }
    return hash;
  }

  function buildMetOfficeForecastUrl() {
    const { lat, lon } = getCoords();
    return `https://weather.metoffice.gov.uk/forecast/${encodeGeohash(lat, lon, 9)}#?date=${formatLocalDateYmd(new Date())}`;
  }

  function reportWeatherHealth(status, detail) {
    try {
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.updateFeedHealth === "function") {
        window.HOSAC_V2.updateFeedHealth("weather", status, detail);
      }
    } catch (_) {}
  }

  function getCoords() {
    const loc = window.currentLocation && typeof window.currentLocation === "object" ? window.currentLocation : null;
    const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));

    let lat = num(window.currentLat);
    let lon = num(window.currentLon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      lat = num(loc && loc.lat);
      lon = num(loc && loc.lon);
    }

    const hasFix = Number.isFinite(lat) && Number.isFinite(lon);
    if (!hasFix) {
      lat = FALLBACK_LAT;
      lon = FALLBACK_LON;
    }

    const rawName = (typeof window.currentLocationName === "string" && window.currentLocationName.trim())
      ? window.currentLocationName.trim()
      : (loc && typeof loc.name === "string" && loc.name.trim())
        ? loc.name.trim()
        : FALLBACK_PLACE;
    const label = rawName.replace(/[;=]/g, "").slice(0, 32) || FALLBACK_PLACE;
    return { lat, lon, label, hasFix };
  }

  function locKey() {
    const { lat, lon, label } = getCoords();
    return `${lat.toFixed(3)},${lon.toFixed(3)},${label}`;
  }

  function buildVentuskyUrl(layerKey, zoom) {
    const { lat, lon, label } = getCoords();
    const layerCode = VENTUSKY_LAYER_MAP[layerKey] || "rain-1h";
    const z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(Number(zoom) || DEFAULT_ZOOM)));
    const latStr = lat.toFixed(3);
    const lonStr = lon.toFixed(3);

    const params = new URLSearchParams();
    params.set("p", `${latStr};${lonStr};${z}`);
    params.set("l", layerCode);
    params.set("pin", `${latStr};${lonStr};dot;${label}`);
    return `https://embed.ventusky.com/?${params.toString()}`;
  }

  function getEmbedHost() {
    return (
      document.getElementById("weather-map-container") ||
      document.getElementById("weather-map")?.parentElement ||
      null
    );
  }

  function ensureZoomButtons(host) {
    if (!host || document.getElementById("wx-embed-zoom-controls")) return;
    if (getComputedStyle(host).position === "static") {
      host.style.position = "relative";
    }

    const bar = document.createElement("div");
    bar.id = "wx-embed-zoom-controls";
    bar.style.cssText =
      "position:absolute;top:10px;right:10px;z-index:25;display:flex;gap:4px;background:rgba(15,23,42,0.88);border:1px solid rgba(148,163,184,0.35);border-radius:8px;padding:3px;";

    const btnStyle =
      "min-width:28px;height:26px;padding:0 7px;border:1px solid rgba(148,163,184,0.28);border-radius:6px;background:#1e293b;color:#f8fafc;font-size:12px;font-weight:700;cursor:pointer;";

    const mk = (text, title, extra) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = text;
      b.title = title;
      b.style.cssText = btnStyle + (extra || "");
      return b;
    };

    const outBtn = mk("−", "Zoom Out");
    const lblBtn = mk(`Z${currentEmbedZoom}`, `Reset Zoom (${DEFAULT_ZOOM})`, "font-size:11px;");
    lblBtn.id = "wx-embed-zoom-label";
    const inBtn = mk("+", "Zoom In");
    const srcBtn = mk("⇄", "Switch radar source (Ventusky / RainViewer)", "font-size:13px;");
    srcBtn.id = "wx-embed-source-btn";

    const wire = (btn, fn) => btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    });
    wire(outBtn, () => setWeatherEmbedZoom(currentEmbedZoom - 1));
    wire(lblBtn, () => setWeatherEmbedZoom(DEFAULT_ZOOM));
    wire(inBtn, () => setWeatherEmbedZoom(currentEmbedZoom + 1));
    wire(srcBtn, toggleRadarProvider);

    [outBtn, lblBtn, inBtn, srcBtn].forEach((b) => bar.appendChild(b));
    host.appendChild(bar);
  }

  function setWeatherEmbedZoom(nextZoom) {
    currentEmbedZoom = clampZoom(nextZoom);
    writeStore(ZOOM_KEY, currentEmbedZoom);
    setText("wx-embed-zoom-label", `Z${currentEmbedZoom}`);
    if (isForecastLayer()) return;
    if (useLeafletFallback && rainRadarMap) {
      rainRadarMap.setZoom(currentEmbedZoom);
    } else {
      syncWeatherEmbed(activeWeatherLayer, true);
    }
  }

  function applyForecastPanelFullscreenState(panel, expanded) {
    isForecastExpanded = Boolean(expanded);
    if (!panel) return;

    if (isForecastExpanded) {
      panel.style.position = "fixed";
      panel.style.inset = "0";
      panel.style.width = "100vw";
      panel.style.height = "100vh";
      panel.style.zIndex = "9999";
      panel.style.padding = "20px";
    } else {
      panel.style.position = "";
      panel.style.inset = "";
      panel.style.width = "100%";
      panel.style.height = "100%";
      panel.style.zIndex = "";
      panel.style.padding = "12px";
    }
  }

  async function toggleForecastPanelFullscreen() {
    const panel = document.getElementById("metoffice-forecast-fallback");
    const host = getEmbedHost();
    if (!panel) return;

    const nextState = !isForecastExpanded;
    applyForecastPanelFullscreenState(panel, nextState);

    try {
      if (nextState && !document.fullscreenElement && panel.requestFullscreen) {
        await panel.requestFullscreen();
      } else if (!nextState && document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch (_) {}

    if (host) {
      renderForecastFallbackView(host, buildMetOfficeForecastUrl());
    }
  }

  document.addEventListener("fullscreenchange", () => {
    const panel = document.getElementById("metoffice-forecast-fallback");
    if (!panel) return;
    if (!document.fullscreenElement && isForecastExpanded) {
      applyForecastPanelFullscreenState(panel, false);
      const host = getEmbedHost();
      if (host && isForecastLayer()) {
        renderForecastFallbackView(host, buildMetOfficeForecastUrl());
      }
    }
  });

  function renderForecastFallbackView(host, moUrl) {
    const data = window.latestWeatherData || {};
    const hourly = data.hourly || {};
    const daily = data.daily || {};
    const times = Array.isArray(hourly.time) ? hourly.time : [];
    const temps = Array.isArray(hourly.temperature_2m) ? hourly.temperature_2m : [];
    const rain = Array.isArray(hourly.precipitation) ? hourly.precipitation : [];
    const probs = Array.isArray(hourly.precipitation_probability) ? hourly.precipitation_probability : [];
    const winds = Array.isArray(hourly.wind_speed_10m) ? hourly.wind_speed_10m : [];

    const maxRows = isForecastExpanded ? 24 : 8;
    const nowMs = Date.now();
    const upcomingRows = [];
    for (let i = 0; i < times.length && upcomingRows.length < maxRows; i++) {
      const tMs = new Date(times[i]).getTime();
      if (Number.isFinite(tMs) && tMs >= nowMs - 30 * 60 * 1000) {
        const dt = new Date(times[i]);
        const dayPrefix = isForecastExpanded ? `${dt.toLocaleDateString([], { weekday: "short" })} ` : "";
        const hhmm = `${dayPrefix}${dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
        const tVal = temps[i] != null ? `${Math.round(temps[i])}°C` : "--";
        const rVal = rain[i] != null ? `${Number(rain[i]).toFixed(1)} mm` : "0.0 mm";
        const pVal = probs[i] != null ? `${Math.round(probs[i])}%` : "--";
        const wVal = winds[i] != null ? `${Math.round(winds[i])} mph` : "--";
        upcomingRows.push(`
          <div style="display:grid;grid-template-columns:${isForecastExpanded ? "96px" : "64px"} 62px 88px 56px 1fr;gap:8px;padding:6px 8px;background:rgba(15,23,42,0.85);border:1px solid rgba(148,163,184,0.2);border-radius:6px;font-size:12px;align-items:center;">
            <strong>${escapeHtml(hhmm)}</strong>
            <span>${escapeHtml(tVal)}</span>
            <span>🌧 ${escapeHtml(rVal)}</span>
            <span>${escapeHtml(pVal)}</span>
            <span>💨 ${escapeHtml(wVal)}</span>
          </div>`);
      }
    }

    const dailyMax = Array.isArray(daily.temperature_2m_max) && daily.temperature_2m_max[0] != null
      ? `${Math.round(daily.temperature_2m_max[0])}°C`
      : "--";
    const dailyMin = Array.isArray(daily.temperature_2m_min) && daily.temperature_2m_min[0] != null
      ? `${Math.round(daily.temperature_2m_min[0])}°C`
      : "--";

    let panel = document.getElementById("metoffice-forecast-fallback");
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "metoffice-forecast-fallback";
      panel.style.cssText =
        "width:100%;height:100%;overflow-y:auto;padding:12px;background:#070d19;color:#f1f5f9;display:flex;flex-direction:column;gap:8px;box-sizing:border-box;";
      host.appendChild(panel);
    }

    applyForecastPanelFullscreenState(panel, isForecastExpanded);

    const fsLabel = isForecastExpanded ? "✕ Exit Full Screen" : "⛶ Full Screen";

    panel.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div>
          <strong style="font-size:13px;">Forecast · ${escapeHtml(getCoords().label)} · ${escapeHtml(new Date().toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" }))}</strong>
          <div style="font-size:11px;color:#94a3b8;">Today High / Low: ${escapeHtml(dailyMax)} / ${escapeHtml(dailyMin)}</div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <button type="button" id="btn-mo-forecast-fullscreen" style="padding:5px 10px;border-radius:6px;background:#1e293b;color:#f8fafc;border:1px solid rgba(148,163,184,0.38);font-size:12px;font-weight:600;cursor:pointer;">${fsLabel}</button>
          <a href="${escapeHtml(moUrl)}" target="_blank" rel="noopener noreferrer" style="padding:5px 10px;border-radius:6px;background:#1e293b;color:#38bdf8;border:1px solid rgba(56,189,248,0.4);font-size:12px;font-weight:600;text-decoration:none;">Open Met Office ↗</a>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:5px;">
        ${upcomingRows.length ? upcomingRows.join("") : `<div style="font-size:12px;color:#94a3b8;">Awaiting hourly forecast data...</div>`}
      </div>`;
    panel.style.display = "flex";

    const fsBtn = document.getElementById("btn-mo-forecast-fullscreen");
    if (fsBtn) {
      fsBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleForecastPanelFullscreen();
      });
    }
  }

  function hideForecastFallbackView() {
    const panel = document.getElementById("metoffice-forecast-fallback");
    if (panel) {
      if (isForecastExpanded) {
        applyForecastPanelFullscreenState(panel, false);
        if (document.fullscreenElement && document.exitFullscreen) {
          document.exitFullscreen().catch(() => {});
        }
      }
      panel.style.display = "none";
    }
  }

  function syncMetOfficeForecastEmbed(host, mapEl, zoomBar) {
    if (mapEl) mapEl.style.display = "none";
    if (zoomBar) zoomBar.style.display = "none";

    const ventuskyFrame = document.getElementById("ventusky-weather-frame");
    if (ventuskyFrame) ventuskyFrame.style.display = "none";

    const moUrl = buildMetOfficeForecastUrl();
    renderForecastFallbackView(host, moUrl);
  }

  function hideMetOfficeForecastEmbed() {
    hideForecastFallbackView();
  }

  function reportRadarHealth(status, detail) {
    try {
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.updateFeedHealth === "function") {
        window.HOSAC_V2.updateFeedHealth("radar", status, detail);
      }
    } catch (_) {}
  }

  function applyProviderVisibility() {
    if (isForecastLayer()) return;
    hideMetOfficeForecastEmbed();
    const frame = document.getElementById("ventusky-weather-frame");
    const mapEl = document.getElementById("weather-map");
    if (usesLiveRadarMap()) {
      if (frame) frame.style.display = "none";
      if (pendingFrame && pendingFrame.parentNode) pendingFrame.parentNode.removeChild(pendingFrame);
      pendingFrame = null;
      if (mapEl) mapEl.style.display = "block";
      updateRainRadar(activeWeatherLayer);
    } else {
      syncWeatherEmbed(activeWeatherLayer, true);
    }
  }

  // Also bound to the iframe "error" event, so it may receive an Event instead of a reason string.
  function showLeafletFallback(reason) {
    useLeafletFallback = true;
    writeStore(PROVIDER_KEY, "leaflet");
    if (typeof reason === "string") reportRadarHealth("cached", reason);
    applyProviderVisibility();
  }

  function toggleRadarProvider() {
    useLeafletFallback = !useLeafletFallback;
    writeStore(PROVIDER_KEY, useLeafletFallback ? "leaflet" : "ventusky");
    reportRadarHealth("live", useLeafletFallback ? "RainViewer radar (manual choice)" : "Ventusky embed (manual choice)");
    applyProviderVisibility();
  }

  function makeVentuskyFrame(url) {
    const frame = document.createElement("iframe");
    frame.title = "Ventusky Weather Radar & Forecast Map";
    frame.referrerPolicy = "no-referrer-when-downgrade";
    frame.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border:0;display:block;background:#060b14;";
    frame.dataset.url = url;
    frame.src = url;
    return frame;
  }

  // Loads the embed. A refresh builds the new frame on top of the old one and only swaps once it has
  // loaded, so a wall display never flashes blank. If the very first frame never loads, fall back.
  function loadVentuskyFrame(host, url, force) {
    const old = document.getElementById("ventusky-weather-frame");
    if (old && !force && old.dataset.url === url) {
      old.style.display = "block";
      return;
    }
    if (pendingFrame && !force) return;
    if (pendingFrame && pendingFrame.parentNode) pendingFrame.parentNode.removeChild(pendingFrame);

    const next = makeVentuskyFrame(url);
    if (old) next.style.opacity = "0";
    else next.id = "ventusky-weather-frame";
    pendingFrame = next;

    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pendingFrame === next) pendingFrame = null;
      if (ok) {
        if (old && old.parentNode) old.parentNode.removeChild(old);
        next.id = "ventusky-weather-frame";
        next.style.opacity = "1";
        next.style.display = isForecastLayer() || usesLiveRadarMap() ? "none" : "block";
        reportRadarHealth(
          "live",
          `Ventusky ${activeWeatherLayer} · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
        );
      } else {
        if (next.parentNode) next.parentNode.removeChild(next);
        if (!old) {
          showLeafletFallback("Radar embed did not load — using RainViewer");
        } else {
          reportRadarHealth("cached", "Radar refresh failed — showing last frame");
        }
      }
    };
    timer = setTimeout(() => finish(false), IFRAME_LOAD_TIMEOUT_MS);
    next.addEventListener("load", () => finish(true));
    next.addEventListener("error", () => finish(false));
    host.appendChild(next);
  }

  function syncWeatherEmbed(layerKey, forceReload) {
    try {
      if (layerKey) activeWeatherLayer = normalizeLayer(layerKey);
      window.activeWeatherLayer = activeWeatherLayer;

      const host = getEmbedHost();
      const mapEl = document.getElementById("weather-map");
      if (!host) return;

      ensureZoomButtons(host);
      const zoomBar = document.getElementById("wx-embed-zoom-controls");
      // Source switch makes no sense on the Radar tab: it is always the live-only map.
      const srcBtn = document.getElementById("wx-embed-source-btn");
      if (srcBtn) srcBtn.style.display = activeWeatherLayer === "radar" ? "none" : "";

      if (isForecastLayer()) {
        updateRadarLiveBadge();
        syncMetOfficeForecastEmbed(host, mapEl, zoomBar);
        return;
      }

      hideMetOfficeForecastEmbed();
      if (zoomBar) zoomBar.style.display = "flex";
      lastEmbedLocKey = locKey();
      lastRadarAt = Date.now();
      updateRadarLiveBadge();

      if (usesLiveRadarMap()) {
        const frame = document.getElementById("ventusky-weather-frame");
        if (frame) frame.style.display = "none";
        if (mapEl) mapEl.style.display = "block";
        updateRainRadar(activeWeatherLayer);
        return;
      }

      loadVentuskyFrame(host, buildVentuskyUrl(activeWeatherLayer, currentEmbedZoom), Boolean(forceReload));
      const frameNow = document.getElementById("ventusky-weather-frame");
      if (frameNow) frameNow.style.display = "block";
      if (mapEl) mapEl.style.display = "none";
    } catch (_) {
      showLeafletFallback("Radar embed error — using RainViewer");
    }
  }

  // Keeps the radar "live" while the dashboard sits unattended.
  function refreshRadarNow(force) {
    if (document.hidden && !force) return;
    lastRadarAt = Date.now();
    if (isForecastLayer()) {
      const host = getEmbedHost();
      if (host) renderForecastFallbackView(host, buildMetOfficeForecastUrl());
      return;
    }
    if (usesLiveRadarMap()) {
      refreshRainViewerTimestamp().then(() => updateRainRadar(activeWeatherLayer));
    } else {
      syncWeatherEmbed(activeWeatherLayer, true);
    }
  }

  function getNext2HourRainMetrics(hourly) {
    if (!hourly || !Array.isArray(hourly.time) || !Array.isArray(hourly.precipitation)) {
      return { totalMm: 0, maxMm: 0, maxProb: 0, summary: "0.0 mm (2h)" };
    }
    const now = Date.now();
    const probs = Array.isArray(hourly.precipitation_probability) ? hourly.precipitation_probability : [];
    let totalMm = 0;
    let maxMm = 0;
    let maxProb = 0;
    let count = 0;

    for (let i = 0; i < hourly.time.length && count < 2; i++) {
      const t = new Date(hourly.time[i]).getTime();
      if (Number.isFinite(t) && t >= now - 30 * 60 * 1000) {
        const mm = Number(hourly.precipitation[i] || 0);
        const prob = Number(probs[i] || 0);
        totalMm += mm;
        if (mm > maxMm) maxMm = mm;
        if (prob > maxProb) maxProb = prob;
        count++;
      }
    }

    return {
      totalMm,
      maxMm,
      maxProb,
      summary: `${totalMm.toFixed(1)} mm (${Math.round(maxProb)}%)`
    };
  }

  function evaluateRainForecast(current, hourly) {
    const precipNow = Number(current?.precipitation ?? current?.rain ?? 0);
    const next2h = getNext2HourRainMetrics(hourly);

    if (precipNow >= 2.5 || next2h.maxMm >= 2.5) {
      return { state: "heavy", label: "Heavy Rain Risk", summary: `${precipNow.toFixed(1)} mm now · ${next2h.summary}` };
    }
    if (precipNow > 0 || next2h.totalMm > 0.2 || next2h.maxProb >= 50) {
      return { state: "showers", label: "Rain / Showers", summary: `${precipNow.toFixed(1)} mm now · ${next2h.summary}` };
    }
    return { state: "dry", label: "Dry Outlook", summary: `${precipNow.toFixed(1)} mm now · ${next2h.summary}` };
  }

  async function refreshRainViewerTimestamp() {
    try {
      const res = await fetch("https://api.rainviewer.com/public/weather-maps.json");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const host = data?.host || "https://tilecache.rainviewer.com";
      const past = data?.radar?.past;
      const latest = Array.isArray(past) && past.length ? past[past.length - 1] : null;
      if (latest && latest.path) {
        latestRainViewerPath = `${host}${latest.path}/256/{z}/{x}/{y}/2/1_1.png`;
        latestRainViewerTime = Number(latest.time) || 0;
        if (usesLiveRadarMap()) {
          const t = latest.time
            ? new Date(latest.time * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
            : "latest";
          const stale = latestRainViewerTime && Date.now() - latestRainViewerTime * 1000 > RADAR_STALE_MS;
          reportRadarHealth(stale ? "cached" : "live", `RainViewer live frame ${t}${stale ? " (delayed)" : ""}`);
        }
      }
    } catch (err) {
      if (usesLiveRadarMap()) {
        reportRadarHealth(latestRainViewerPath ? "cached" : "offline", `RainViewer: ${err.message || "unreachable"}`);
      }
    }
    updateRadarLiveBadge();
  }

  function updateRainRadar(layer) {
    if (layer) activeWeatherLayer = normalizeLayer(layer);
    const mapEl = document.getElementById("weather-map");
    if (!mapEl || typeof L === "undefined") return;

    const { lat, lon, label } = getCoords();
    if (!rainRadarMap) {
      rainRadarMap = L.map("weather-map", {
        zoomControl: true,
        attributionControl: true
      }).setView([lat, lon], currentEmbedZoom);
      if (rainRadarMap.attributionControl && typeof rainRadarMap.attributionControl.setPrefix === "function") {
        rainRadarMap.attributionControl.setPrefix(false);
      }
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 18,
        attribution: "&copy; OpenStreetMap contributors"
      }).addTo(rainRadarMap);
      rainRadarMap.on("zoomend", () => {
        const z = clampZoom(rainRadarMap.getZoom());
        if (z !== currentEmbedZoom) {
          currentEmbedZoom = z;
          writeStore(ZOOM_KEY, z);
          setText("wx-embed-zoom-label", `Z${z}`);
        }
      });
      window.rainRadarMap = rainRadarMap;
      radarCenterKey = locKey();
    } else if (radarCenterKey !== locKey()) {
      // Re-centre only when the location really changed, so the minute-by-minute live
      // refresh never throws away the user's own pan/zoom.
      rainRadarMap.setView([lat, lon], currentEmbedZoom);
      radarCenterKey = locKey();
    }

    // Pin follows the live location.
    if (!radarHomeMarker) {
      radarHomeMarker = L.circleMarker([lat, lon], {
        radius: 6,
        color: "#0f172a",
        weight: 2,
        fillColor: "#38bdf8",
        fillOpacity: 1
      }).addTo(rainRadarMap);
      if (typeof radarHomeMarker.bindTooltip === "function") radarHomeMarker.bindTooltip(label);
    } else {
      radarHomeMarker.setLatLng([lat, lon]);
      if (typeof radarHomeMarker.setTooltipContent === "function") radarHomeMarker.setTooltipContent(label);
    }

    // RainViewer's old nowcast URL no longer exists, so only add the overlay once a real frame path is known.
    if (latestRainViewerPath) {
      if (!radarTileLayer || currentRadarPath !== latestRainViewerPath) {
        // Swap to the newest frame without a blank flash: load the new frame invisibly on top,
        // then fade it in and drop the old one once its tiles are ready.
        const oldLayer = radarTileLayer;
        const nextLayer = L.tileLayer(latestRainViewerPath, {
          opacity: oldLayer ? 0 : 0.72,
          maxNativeZoom: RAINVIEWER_MAX_NATIVE_ZOOM,
          maxZoom: 18,
          attribution: 'Weather data by <a href="https://www.rainviewer.com/" target="_blank" rel="noopener">RainViewer</a>'
        });
        radarTileLayer = nextLayer;
        currentRadarPath = latestRainViewerPath;
        if (oldLayer) {
          let swapped = false;
          const swap = () => {
            if (swapped) return;
            swapped = true;
            nextLayer.setOpacity(0.72);
            if (rainRadarMap.hasLayer(oldLayer)) rainRadarMap.removeLayer(oldLayer);
          };
          nextLayer.once("load", swap);
          setTimeout(swap, 8000); // don't wait forever on a slow tile
        }
        nextLayer.addTo(rainRadarMap);
      }
    } else {
      refreshRainViewerTimestamp().then(() => {
        if (latestRainViewerPath && !radarTileLayer) updateRainRadar();
      });
    }

    setTimeout(() => {
      try { rainRadarMap.invalidateSize({ pan: false }); } catch (_) {}
    }, 150);
  }

  function renderWeatherFromData(data) {
    const current = data?.current || {};
    const hourly = data?.hourly || {};
    const daily = data?.daily || {};

    const temp = current.temperature_2m;
    const wind = current.wind_speed_10m;
    const gusts = current.wind_gusts_10m;
    const cloud = current.cloud_cover;

    const sunrise = Array.isArray(daily.sunrise) && daily.sunrise[0]
      ? new Date(daily.sunrise[0]).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "--:--";
    const sunset = Array.isArray(daily.sunset) && daily.sunset[0]
      ? new Date(daily.sunset[0]).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "--:--";

    const rainEval = evaluateRainForecast(current, hourly);
    const windSummary = wind != null
      ? `${Math.round(wind)} mph${gusts != null ? ` (gusts ${Math.round(gusts)})` : ""}`
      : "-- mph";

    // Shared with other parts of HOSAC (aurora visibility, Live Sky): cloud cover and whether it's raining now.
    window.hosacWeatherSummary = {
      cloudCover: typeof cloud === "number" ? cloud : null,
      rainState: (Number(current.precipitation) > 0.1 || Number(current.rain) > 0.1) ? "ACTIVE" : "DRY",
      updatedAt: Date.now()
    };

    setText("card-wx-temp", temp != null ? `${Math.round(temp)}°C` : "--°C");
    setText("card-wx-cloud", cloud != null ? `${Math.round(cloud)}%` : "--%");
    setText("card-wx-sun", `↑ ${sunrise} · ↓ ${sunset}`);
    setText("card-wx-forecast", `${rainEval.label} · ${windSummary}`);
    setText("wx-rain-intel-badge", `${rainEval.label} · ${rainEval.summary}`);
    reportWeatherHealth("live", `${temp != null ? Math.round(temp) + "°C" : "OK"} · ${rainEval.label}`);
  }

  let weatherRetries = 0, weatherRetryTimer = null;
  async function fetchWeatherAndRender() {
    const { lat, lon } = getCoords();
    const reqId = ++weatherReqId;
    const url =
      `https://api.open-meteo.com/v1/forecast` +
      `?latitude=${encodeURIComponent(lat)}` +
      `&longitude=${encodeURIComponent(lon)}` +
      `&current=temperature_2m,relative_humidity_2m,precipitation,rain,cloud_cover,surface_pressure,wind_speed_10m,wind_gusts_10m,weather_code` +
      `&hourly=temperature_2m,precipitation,precipitation_probability,wind_speed_10m,weather_code` +
      `&daily=temperature_2m_max,temperature_2m_min,sunrise,sunset` +
      `&wind_speed_unit=mph` +
      `&timezone=auto`;

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 15000) : null;

    try {
      const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (reqId !== weatherReqId) return; // a newer request (new location) superseded this one
      window.latestWeatherData = data;
      lastWeatherOkAt = Date.now();
      weatherRetries = 0;
      clearTimeout(weatherRetryTimer);
      renderWeatherFromData(data);
      if (isForecastLayer()) {
        const host = getEmbedHost();
        if (host) renderForecastFallbackView(host, buildMetOfficeForecastUrl());
      }
    } catch (err) {
      if (reqId !== weatherReqId) return;
      const reason = err && err.name === "AbortError" ? "timed out" : (err.message || "fetch failed");
      // Open-Meteo hiccups (503s, timeouts) are usually brief: try again in 1, 2, then 4 minutes
      // rather than waiting for the next 10-minute refresh.
      weatherRetries = Math.min(weatherRetries + 1, 3);
      clearTimeout(weatherRetryTimer);
      const retryMin = 2 ** (weatherRetries - 1);
      weatherRetryTimer = setTimeout(fetchWeatherAndRender, retryMin * 60 * 1000);
      if (window.latestWeatherData) {
        setText("wx-rain-intel-badge", "Cached");
        reportWeatherHealth("cached", `Open-Meteo ${reason} — showing last data, retrying in ${retryMin} min`);
      } else {
        const msg = `Weather error (${reason})`;
        setText("card-wx-forecast", msg);
        setText("wx-rain-intel-badge", "Offline");
        reportWeatherHealth("offline", msg);
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  function syncActiveLayerPill(layer) {
    const key = normalizeLayer(layer);
    document.querySelectorAll("[data-wx-layer]").forEach((btn) => {
      const isMatch = normalizeLayer(btn.getAttribute("data-wx-layer")) === key;
      btn.classList.toggle("active", isMatch);
      btn.classList.toggle("is-active", isMatch);
      btn.setAttribute("aria-pressed", isMatch ? "true" : "false");
    });
  }

  function setActiveLayer(layer) {
    activeWeatherLayer = normalizeLayer(layer);
    writeStore(LAYER_KEY, activeWeatherLayer);
    syncActiveLayerPill(activeWeatherLayer);
    syncWeatherEmbed(activeWeatherLayer, true);
  }

  function bindWeatherControls() {
    document.querySelectorAll("[data-wx-layer]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setActiveLayer(btn.getAttribute("data-wx-layer") || "radar");
      });
    });
  }

  window.getNext2HourRainMetrics = getNext2HourRainMetrics;
  window.evaluateRainForecast = evaluateRainForecast;
  window.updateRainRadar = updateRainRadar;
  window.fetchWeatherAndRender = fetchWeatherAndRender;
  window.setWeatherEmbedZoom = setWeatherEmbedZoom;
  window.toggleForecastPanelFullscreen = toggleForecastPanelFullscreen;
  window.useLeafletWeatherFallback = showLeafletFallback;
  window.setWeatherLayer = setActiveLayer;
  window.refreshWeatherRadar = () => refreshRadarNow(true);
  window.buildMetOfficeForecastUrl = buildMetOfficeForecastUrl;

  let locTimer = null;

  function onLocationUpdated() {
    clearTimeout(locTimer);
    locTimer = setTimeout(() => {
      fetchWeatherAndRender();
      // Re-centre the radar / pin / forecast link only when the place really changed.
      if (isForecastLayer() || locKey() !== lastEmbedLocKey) {
        syncWeatherEmbed(activeWeatherLayer, true);
      }
    }, 400);
  }

  function initWeather() {
    bindWeatherControls();
    syncActiveLayerPill(activeWeatherLayer);
    fetchWeatherAndRender();
    refreshRainViewerTimestamp().then(() => {
      if (usesLiveRadarMap()) updateRainRadar(activeWeatherLayer);
    });
    syncWeatherEmbed(activeWeatherLayer, true);

    // Live radar: look for a newer frame every minute; refresh the "x min ago" text every 30 s.
    if (radarLiveTimer) clearInterval(radarLiveTimer);
    radarLiveTimer = setInterval(() => pollLiveRadar(false), RADAR_LIVE_POLL_MS);
    if (radarBadgeTimer) clearInterval(radarBadgeTimer);
    radarBadgeTimer = setInterval(updateRadarLiveBadge, 30 * 1000);

    window.addEventListener("hosac:location-updated", onLocationUpdated);

    if (weatherTimer) clearInterval(weatherTimer);
    weatherTimer = setInterval(fetchWeatherAndRender, WEATHER_REFRESH_MS);

    if (radarTimer) clearInterval(radarTimer);
    radarTimer = setInterval(() => refreshRadarNow(false), RADAR_REFRESH_MS);

    // A tablet that slept in the background catches up as soon as the screen wakes.
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      if (Date.now() - lastWeatherOkAt > WEATHER_REFRESH_MS) fetchWeatherAndRender();
      if (usesLiveRadarMap()) pollLiveRadar(true);
      else if (Date.now() - lastRadarAt > RADAR_REFRESH_MS) refreshRadarNow(true);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initWeather);
  } else {
    initWeather();
  }
})();
