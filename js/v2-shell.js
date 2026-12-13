(function () {
  "use strict";

  const HEALTH_KEY = "hosac_v2_feed_health_v1";
  const SETTINGS_KEY = "hosac_v2_settings_v1";
  const KM_PER_MILE = 1.60934;

  const defaultSettings = {
    compactCards: false,
    autoInvalidateMaps: true,
    showStaleBadges: true,
    aircraftTrackingRadiusKm: 105,
    aircraftRadiusAuto: true,      // switch the aircraft range with day / night mode
    aircraftRadiusDayMi: 60,
    aircraftRadiusNightMi: 100,
    circleRadiusKm: 105,
    floodRadiusKm: 12,
    weatherWarningRadiusKm: 15,   // warnings this close to their edge give a soft heads-up
    alertSound: true,     // tone when a new alert appears
    uavAlarmMi: 30,       // UAVs nearer than this sound the alarm; all inside the circle are logged
    alertNotify: false,   // desktop notification (needs browser permission)
    alexaMode: "all"      // Alexa announcements via hosac-notify: "all" | "alarms" | "off"
  };

  const state = {
    activeOverlay: null,
    activeAlertCategory: "all",
    replayIncidentId: null,
    nightMode: false,
    alertStatus: null,    // { level: "emergency" | "alert", label } from alerts.js; overrides the header pill
    settings: loadSettings(),
    feeds: loadInitialHealth()
  };

  const ACTION_BTN_STYLE =
    "background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer;";
  const DANGER_BTN_STYLE =
    "background:#7f1d1d;color:#ffffff;border:1px solid #ef4444;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer;";

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      const merged = Object.assign({}, defaultSettings, parsed);
      if (parsed && parsed.circleRadiusKm == null && parsed.aircraftTrackingRadiusKm != null) {
        merged.circleRadiusKm = Number(parsed.aircraftTrackingRadiusKm) || defaultSettings.circleRadiusKm;
      }
      // One-time move from the old 30 km default to 15 km (a value you chose yourself is kept).
      if (parsed && !parsed.wxRadiusV2) {
        if (Number(parsed.weatherWarningRadiusKm) === 30) merged.weatherWarningRadiusKm = 15;
        merged.wxRadiusV2 = true;
      }
      return merged;
    } catch (_) {
      return Object.assign({}, defaultSettings);
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
    } catch (_) {}
  }

  function kmToMiles(km) {
    return Number(km) / KM_PER_MILE;
  }

  function formatRadiusSummary(km) {
    const numKm = Number(km) || defaultSettings.aircraftTrackingRadiusKm;
    const mi = kmToMiles(numKm);
    return `${Math.round(numKm)} km (${Math.round(mi)} mi)`;
  }

  function updateAircraftRadiusHeaderLabel(km) {
    const numKm = Number(km) || defaultSettings.aircraftTrackingRadiusKm;
    const mi = Math.round(kmToMiles(numKm));

    const hdrLabel = document.getElementById("ac-radius-label");
    if (hdrLabel) hdrLabel.textContent = `(${mi} mi)`;

    ["aircraft-radius-label", "card-ac-radius"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.textContent = `${mi} mi`;
    });
  }

  // Day / night aircraft range: a tighter circle by day, a wider one at night when the sky is quieter.
  function applyDayNightAircraftRadius(isNight) {
    if (!state.settings.aircraftRadiusAuto) return false;
    const mi = Number(isNight ? state.settings.aircraftRadiusNightMi : state.settings.aircraftRadiusDayMi);
    if (!Number.isFinite(mi) || mi <= 0) return false;
    const km = Math.round(mi * KM_PER_MILE * 10) / 10;
    if (Math.abs((Number(state.settings.aircraftTrackingRadiusKm) || 0) - km) < 0.05) return false;
    state.settings.aircraftTrackingRadiusKm = km;
    saveSettings();
    return true;
  }

  function syncTrackingRadiusGlobals() {
    const radiusKm = Number(state.settings.aircraftTrackingRadiusKm) || defaultSettings.aircraftTrackingRadiusKm;
    // The emergency circle always follows the aircraft tracking range, so counts and alerts line up.
    const circleKm = radiusKm;
    state.settings.circleRadiusKm = circleKm;
    const floodKm = Number(state.settings.floodRadiusKm) || defaultSettings.floodRadiusKm;
    const wxRaw = Number(state.settings.weatherWarningRadiusKm);
    const weatherKm = Number.isFinite(wxRaw) && wxRaw >= 0 ? wxRaw : defaultSettings.weatherWarningRadiusKm;

    window.aircraftTrackingRadiusKm = radiusKm;
    window.currentAircraftRadiusKm = radiusKm;
    window.weatherWarningRadiusKm = weatherKm;
    window.HOSAC_V2 = Object.assign({}, window.HOSAC_V2 || {}, {
      aircraftTrackingRadiusKm: radiusKm,
      aircraftTrackingRadiusMiles: kmToMiles(radiusKm),
      circleRadiusKm: circleKm,
      floodRadiusKm: floodKm,
      weatherWarningRadiusKm: weatherKm
    });

    updateAircraftRadiusHeaderLabel(radiusKm);

    window.dispatchEvent(
      new CustomEvent("hosac:tracking-radius-changed", {
        detail: {
          aircraftTrackingRadiusKm: radiusKm,
          aircraftTrackingRadiusMiles: kmToMiles(radiusKm),
          circleRadiusKm: circleKm,
          floodRadiusKm: floodKm,
          weatherWarningRadiusKm: weatherKm
        }
      })
    );
  }

  function loadInitialHealth() {
    const base = {
      gps: { status: "cached", detail: "Awaiting GPS fix", updatedAt: null },
      flood: { status: "cached", detail: "Awaiting EA feed", updatedAt: null },
      metOffice: { status: "cached", detail: "Awaiting warnings", updatedAt: null },
      aircraft: { status: "cached", detail: "Awaiting ADS-B", updatedAt: null },
      weather: { status: "cached", detail: "Awaiting weather", updatedAt: null },
      radar: { status: "cached", detail: "Awaiting radar", updatedAt: null },
      aurora: { status: "cached", detail: "Awaiting aurora data", updatedAt: null },
      ships: { status: "cached", detail: "Awaiting ship data", updatedAt: null },
      roads: { status: "cached", detail: "Awaiting road data", updatedAt: null },
      alexa: { status: "idle", detail: "Waiting for the first alert", updatedAt: null },
      watch: { status: "cached", detail: "Awaiting the watch", updatedAt: null },
      satellites: { status: "idle", detail: "Loads with Live Sky", updatedAt: null },
      rail: { status: "idle", detail: "Loads when the Transport board is open", updatedAt: null }
    };
    try {
      const raw = localStorage.getItem(HEALTH_KEY);
      if (!raw) return base;
      const parsed = JSON.parse(raw);
      Object.keys(base).forEach((k) => {
        if (base[k].status === "idle") return; // only loads on demand: start fresh each time
        if (parsed[k]) base[k] = Object.assign({}, base[k], parsed[k]);
      });
    } catch (_) {}
    return base;
  }

  function persistHealth() {
    try {
      localStorage.setItem(HEALTH_KEY, JSON.stringify(state.feeds));
    } catch (_) {}
  }

  function updateFeedHealth(feedName, status, detail) {
    if (!feedName) return;
    if (!state.feeds[feedName]) {
      state.feeds[feedName] = { status: "cached", detail: "", updatedAt: null };
    }
    state.feeds[feedName] = {
      status: status || "cached",
      detail: detail != null ? String(detail) : state.feeds[feedName].detail,
      updatedAt: new Date().toISOString()
    };
    persistHealth();
    syncHealthUI();
    if (state.activeOverlay === "health") {
      renderOverlay("health");
    }
  }

  const HEALTH_LABELS = {
    gps: "GPS / Location",
    aircraft: "Aircraft Feed (ADS-B)",
    rail: "Rail Departures",
    ships: "Ships (Open Waters AIS)",
    roads: "Road incidents (National Highways)",
    alexa: "Alexa announcements (Voice Monkey)",
    watch: "Round-the-clock watch (Cloudflare)",
    aurora: "Aurora (AuroraWatch UK / NOAA)",
    satellites: "Satellite Data (CelesTrak)",
    radar: "Rain Radar",
    flood: "Flood Feed (EA)",
    metOffice: "Met Office Warnings",
    weather: "Weather Feed",
    rainViewer: "RainViewer Radar",
    openMeteo: "Open-Meteo"
  };

  function prettyFeedName(key) {
    if (HEALTH_LABELS[key]) return HEALTH_LABELS[key];
    return String(key)
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[-_]/g, " ")
      .replace(/^./, (c) => c.toUpperCase());
  }

  function formatAge(iso) {
    if (!iso) return "—";
    const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (secs < 60) return `${secs}s ago`;
    if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
    if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
    return `${Math.floor(secs / 86400)}d ago`;
  }

  function normaliseStatus(s) {
    return s === "live" || s === "offline" || s === "idle" ? s : "cached";
  }

  function isHealthScreenVisible() {
    const el = document.getElementById("view-health");
    return Boolean(el && !el.classList.contains("hidden") && !el.hidden);
  }

  function renderHealthGrid() {
    const grid = document.getElementById("health-grid");
    if (!grid) return;
    grid.innerHTML = Object.entries(state.feeds).map(([key, info]) => {
      const st = normaliseStatus(info && info.status);
      const pill = st === "live" ? "live" : st === "offline" ? "err" : st === "idle" ? "idle" : "warn";
      const detail = (info && info.detail) || "";
      const when = info && info.updatedAt ? new Date(info.updatedAt).toLocaleTimeString() : "—";
      return `
        <article class="health-card health-card--${st}" data-feed="${escapeHtml(key)}">
          <div class="health-card__top">
            <span class="health-card__name">${escapeHtml(prettyFeedName(key))}</span>
            <span class="status-pill status-pill--${pill}">${st.toUpperCase()}</span>
          </div>
          <dl class="health-card__meta">
            <dt>Detail</dt><dd title="${escapeHtml(detail)}">${escapeHtml(detail || "—")}</dd>
            <dt>Last update</dt><dd>${escapeHtml(when)}</dd>
            <dt>Data age</dt><dd>${escapeHtml(formatAge(info && info.updatedAt))}</dd>
          </dl>
        </article>`;
    }).join("");
  }

  function syncHealthSummary() {
    let live = 0;
    let cached = 0;
    let offline = 0;
    Object.values(state.feeds).forEach((info) => {
      const st = normaliseStatus(info && info.status);
      if (st === "idle") return; // not in use right now: doesn't count either way
      if (st === "live") live += 1;
      else if (st === "offline") offline += 1;
      else cached += 1;
    });

    const setPill = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };
    setPill("health-summary-live", `✅ ${live} Live`);
    setPill("health-summary-cached", `⚠ ${cached} Cached`);
    setPill("health-summary-offline", `❌ ${offline} Offline`);

    const dot = document.getElementById("nav-health-dot");
    if (dot) {
      dot.classList.remove("health-dot--live", "health-dot--warn", "health-dot--err");
      dot.classList.add(offline ? "health-dot--err" : cached ? "health-dot--warn" : "health-dot--live");
    }
  }

  function syncHealthUI() {
    const map = {
      gps: "health-gps",
      flood: "health-flood",
      metOffice: "health-metoffice",
      aircraft: "health-aircraft",
      worker: "health-worker"
    };

    Object.keys(map).forEach((key) => {
      const el = document.getElementById(map[key]);
      if (!el) return;
      const info = state.feeds[key] || { status: "cached", detail: "" };
      el.dataset.status = info.status;
      el.textContent = info.detail ? `${info.status.toUpperCase()} — ${info.detail}` : info.status.toUpperCase();
    });

    syncOpStatusPill();
    syncHealthSummary();
    if (isHealthScreenVisible()) renderHealthGrid();
  }

  // Header status pill. Priority: live alerts > feed health. Alerts also override the
  // "NIGHT SKY" label, because an emergency matters more than the theme name.
  function syncOpStatusPill() {
    const opEl = document.getElementById("hdr-op-status");
    if (!opEl) return;
    const alert = state.alertStatus;
    if (alert && alert.level) {
      opEl.textContent = alert.label;
      opEl.className = `status-pill ${alert.level === "emergency" ? "status-pill--err hosac-pill-flash" : "status-pill--warn"}`;
      return;
    }
    const values = Object.values(state.feeds);
    const hasOffline = values.some((f) => f.status === "offline");
    const hasLive = values.some((f) => f.status === "live");
    const night = themeIsNight();
    if (hasOffline) {
      opEl.textContent = night ? "NIGHT SKY · DEGRADED" : "● DEGRADED FEED";
      opEl.className = "status-pill status-pill--err";
    } else if (hasLive) {
      opEl.textContent = night ? "NIGHT SKY" : "● OPERATIONAL";
      opEl.className = "status-pill status-pill--live";
    } else {
      if (night) opEl.textContent = "NIGHT SKY";
      opEl.className = "status-pill status-pill--warn";
    }
  }

  function setAlertStatus(status) {
    const next = status && status.level ? { level: status.level, label: String(status.label || "● ALERT") } : null;
    const same = (next && state.alertStatus && next.level === state.alertStatus.level && next.label === state.alertStatus.label) ||
      (!next && !state.alertStatus);
    state.alertStatus = next;
    if (!same) syncOpStatusPill();
  }

  function themeIsNight() {
    return document.documentElement.getAttribute("data-theme") === "night";
  }

  // night-mode.js owns the Auto / Day / Night cycle and the left-pane swap.
  // The shell only mirrors the result and re-sizes the maps (the stage split changes width at night).
  function setNightMode(isNight) {
    if (typeof window.setSkyMode === "function") {
      window.setSkyMode(isNight ? "night" : "day");
      return;
    }
    document.documentElement.setAttribute("data-theme", isNight ? "night" : "day");
    document.body.classList.toggle("night-mode", Boolean(isNight));
    state.nightMode = Boolean(isNight);
    invalidateAllMaps();
  }

  function invalidateAllMaps() {
    setTimeout(() => {
      try {
        if (typeof window.aircraftMap !== "undefined" && window.aircraftMap && typeof window.aircraftMap.invalidateSize === "function") {
          window.aircraftMap.invalidateSize();
        }
      } catch (_) {}
      try {
        if (window.avioMap && typeof window.avioMap.invalidateSize === "function") {
          window.avioMap.invalidateSize();
        }
      } catch (_) {}
      try {
        if (typeof window.rainRadarMap !== "undefined" && window.rainRadarMap && typeof window.rainRadarMap.invalidateSize === "function") {
          window.rainRadarMap.invalidateSize();
        }
      } catch (_) {}
      try {
        if (typeof window.buildOrResizeVirtualSky === "function") {
          window.buildOrResizeVirtualSky();
        }
      } catch (_) {}
    }, 120);
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function getActivePlaceLabel() {
    const locObj = window.currentLocation && typeof window.currentLocation === "object"
      ? window.currentLocation
      : null;

    const candidates = [
      locObj && locObj.name,
      locObj && locObj.label,
      locObj && locObj.town,
      locObj && locObj.locality,
      window.currentLocationName,
      document.getElementById("hdr-location-name")?.textContent
    ];

    for (const c of candidates) {
      const cleaned = String(c || "").trim();
      if (cleaned && !/^(unknown|loading|locating|gps)/i.test(cleaned)) {
        return cleaned;
      }
    }

    return "current location";
  }

  // Retained as a no-op so older callers (and the HOSAC_V2 export) keep working.
  // The V2 header deliberately keeps its Floods, Alerts and Location controls visible.
  function pruneTopHeaderButtons() {}

  function openAircraftBoard() {
    closeOverlay();
    switchView("dashboard");
    if (typeof window.openAircraftBoard === "function" && window.openAircraftBoard !== openAircraftBoard) {
      window.openAircraftBoard();
      return true;
    }
    if (typeof window.toggleAircraftBoard === "function") {
      window.toggleAircraftBoard();
      return true;
    }
    return false;
  }

  function renderFloodSectionHtml() {
    const items = Array.isArray(window.latestFloodAlerts) ? window.latestFloodAlerts : [];
    const h = state.feeds.flood;
    const placeLabel = getActivePlaceLabel();
    if (!items.length) {
      return `
        <div class="v2-overlay-section">
          <h3>Flood Alerts &amp; Warnings</h3>
          <p>Status: <strong>${escapeHtml(h.status.toUpperCase())}</strong> (${escapeHtml(h.detail || `No local flood alerts near ${placeLabel}`)})</p>
        </div>`;
    }

    const rows = items.map((f) => {
      const title = f.eaAreaName || f.riverOrSea || f.description || "Flood Alert";
      const sev = f.severity || f.severityLevel || "Alert";
      const msg = f.message || f.description || "";
      return `
        <div class="v2-list-card">
          <div><strong>${escapeHtml(title)}</strong> — <span>${escapeHtml(sev)}</span>${f.range ? ` <small>(${escapeHtml(f.range)})</small>` : ""}</div>
          <div>${escapeHtml(msg)}</div>
        </div>`;
    }).join("");

    return `
      <div class="v2-overlay-section">
        <h3>Flood Alerts &amp; Warnings (${items.length})</h3>
        <p>Feed state: <strong>${escapeHtml(h.status.toUpperCase())}</strong> — ${escapeHtml(h.detail || "")}</p>
        ${rows}
      </div>`;
  }

  function renderSingleMetWarningCard(w, isRegionalOnly) {
    const meta = [
      w.weatherType,
      w.severity,
      w.areas,
      isRegionalOnly ? "Outside current GPS polygon (regional feed)" : w.relevance
    ].filter(Boolean).join(" · ");

    const fromStr = w.validFrom ? new Date(w.validFrom).toLocaleString() : "";
    const toStr = w.expires ? new Date(w.expires).toLocaleString() : "";
    const windowText = fromStr || toStr ? `Valid: ${fromStr || "?"} → ${toStr || "?"}` : "";
    const headlineText = w.headline || w.title || "Met Office Warning";

    const expectHtml = Array.isArray(w.whatToExpect) && w.whatToExpect.length
      ? `<div style="margin-top:8px;"><strong>What should I expect?</strong><ul style="margin:4px 0 0 18px;">${w.whatToExpect.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul></div>`
      : "";

    const actionHtml = w.whatShouldIDo
      ? `<div style="margin-top:8px;"><strong>What should I do?</strong><div style="white-space:pre-line;margin-top:4px;">${escapeHtml(w.whatShouldIDo)}</div></div>`
      : "";

    const detailHtml = w.furtherDetails
      ? `<div style="margin-top:8px;"><strong>Further detail</strong><div style="white-space:pre-line;margin-top:4px;">${escapeHtml(w.furtherDetails)}</div></div>`
      : (!expectHtml && !actionHtml && w.description
          ? `<div style="white-space:pre-line;margin-top:6px;">${escapeHtml(w.description)}</div>`
          : "");

    return `
      <div class="v2-list-card">
        <div><strong>${escapeHtml(headlineText)}</strong></div>
        ${meta ? `<div><small>${escapeHtml(meta)}</small></div>` : ""}
        ${windowText ? `<div><small>${escapeHtml(windowText)}</small></div>` : ""}
        ${expectHtml}
        ${actionHtml}
        ${detailHtml}
      </div>`;
  }

  function renderWeatherSectionHtml() {
    const activeWx = Array.isArray(window.latestMetOfficeAlerts) ? window.latestMetOfficeAlerts : [];
    const regionalWx = Array.isArray(window.allRegionalMetOfficeAlerts) ? window.allRegionalMetOfficeAlerts : [];
    const h = state.feeds.metOffice;
    const placeLabel = getActivePlaceLabel();

    if (activeWx.length) {
      const rows = activeWx.map((w) => renderSingleMetWarningCard(w, false)).join("");
      return `
        <div class="v2-overlay-section">
          <h3>Met Office Weather Warnings (${activeWx.length})</h3>
          <p>Feed state: <strong>${escapeHtml(h.status.toUpperCase())}</strong> — ${escapeHtml(h.detail || `Monitoring ${placeLabel}`)}</p>
          ${rows}
        </div>`;
    }

    const regionalRows = regionalWx.length
      ? `<div style="margin-top:10px;"><small><strong>Other active warnings in feed (${regionalWx.length}):</strong></small>${regionalWx.map((w) => renderSingleMetWarningCard(w, true)).join("")}</div>`
      : "";

    return `
      <div class="v2-overlay-section">
        <h3>Met Office Weather Warnings (0)</h3>
        <p>Feed state: <strong>${escapeHtml(h.status.toUpperCase())}</strong> — ${escapeHtml(h.detail || `Monitoring ${placeLabel}`)}</p>
        <p>No active Met Office warnings covering <strong>${escapeHtml(placeLabel)}</strong> right now.</p>
        ${regionalRows}
      </div>`;
  }

  function renderEmergencyIncidentsHtml() {
    const incidents = typeof window.getEmergencyIncidentsLog === "function" ? window.getEmergencyIncidentsLog() : [];
    if (!incidents.length) return "";

    const cards = incidents.map((inc) => {
      const pts = Array.isArray(inc.points) ? inc.points : [];
      const isReplaying = state.replayIncidentId === inc.id;
      const hm = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
      let statusBadge;
      if (inc.trackState === "tracking") {
        statusBadge = `🔴 TRACKING LIVE${inc.status === "active" ? " · IN YOUR CIRCLE" : ""}${inc.squawkEndedAt ? ` · squawk normal since ${hm(inc.squawkEndedAt)}` : ""}`;
      } else if (inc.trackState === "landed") {
        statusBadge = `LANDED ${hm(inc.endedAt)}`;
      } else if (inc.trackState === "lost") {
        statusBadge = `TRACK ENDED ${hm(inc.endedAt)} · ${inc.endReason || "lost from coverage"}`;
      } else if (inc.trackState === "ended") {
        statusBadge = `FINISHED ${hm(inc.endedAt)}${inc.endReason ? ` · ${inc.endReason}` : ""}`;
      } else {
        statusBadge = inc.status === "active"
          ? "ACTIVE IN CIRCLE"
          : (inc.status === "left-circle" ? "OUTSIDE CIRCLE" : "CLEARED / LEFT CIRCLE");
      }
      const reviewLabel = inc.reviewed ? "Reviewed" : "Unreviewed";

      const replayPointsHtml = isReplaying
        ? `<div style="margin-top:8px;padding:8px;background:rgba(255,255,255,0.04);border-radius:6px;">
            <div><strong>Track &amp; Telemetry Replay (${pts.length} sample${pts.length === 1 ? "" : "s"})</strong></div>
            ${pts.length
              ? `<ul style="margin:6px 0 0 18px;">${pts.map((p) => {
                  const tStr = p.timestamp ? new Date(p.timestamp).toLocaleTimeString() : "";
                  const coordsStr = p.lat != null && p.lon != null ? `${Number(p.lat).toFixed(4)}, ${Number(p.lon).toFixed(4)}` : "No coords";
                  const altStr = p.alt != null ? `${p.alt} ft` : "Alt N/A";
                  const spdStr = p.speed != null ? `${p.speed} kt` : "";
                  const hdgStr = p.heading != null ? `HDG ${Math.round(Number(p.heading))}°` : "";
                  const extra = [coordsStr, altStr, p.range, spdStr, hdgStr].filter(Boolean).join(" · ");
                  return `<li><small><strong>${escapeHtml(tStr)}</strong> — ${escapeHtml(extra)}</small></li>`;
                }).join("")}</ul>`
              : `<div><small>No track samples recorded.</small></div>`}
          </div>`
        : "";

      return `
        <div class="v2-list-card" style="margin-bottom:8px;padding:8px 10px;border:1px solid ${inc.trackState === "tracking" ? "rgba(239, 68, 68, 0.7)" : "rgba(239, 68, 68, 0.3)"};border-radius:8px;background:rgba(239, 68, 68, 0.06);">
          <div><strong>${escapeHtml(inc.callsign)}</strong> — ${escapeHtml(inc.squawkLabel || inc.squawk)} <small>[${escapeHtml(statusBadge)} · ${escapeHtml(reviewLabel)}]</small></div>
          <div><small>First seen: ${escapeHtml(inc.firstSeen ? new Date(inc.firstSeen).toLocaleString() : "—")} · Last seen: ${escapeHtml(inc.lastSeen ? new Date(inc.lastSeen).toLocaleString() : "—")} · Last range: ${escapeHtml(inc.lastRange || "Range N/A")}</small></div>
          <div class="v2-overlay-actions" style="margin-top:6px;display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="v2-replay-incident-btn" style="${ACTION_BTN_STYLE}" data-incident-id="${escapeHtml(inc.id)}">${inc.trackState === "tracking" ? "▶ Replay track so far" : "▶ Replay track"} (${pts.filter((p) => p.lat != null).length} positions)</button>
            ${!inc.reviewed ? `<button type="button" class="v2-review-incident-btn" style="${ACTION_BTN_STYLE}" data-incident-id="${escapeHtml(inc.id)}">Mark Watched / Reset Button</button>` : ""}
          </div>
          ${replayPointsHtml}
        </div>`;
    }).join("");

    return `
      <div class="v2-overlay-section">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <h3 style="margin:0;">Logged Emergency Incidents &amp; Replay (${incidents.length})</h3>
          <button type="button" id="v2-clear-emergency-incidents-btn" style="${DANGER_BTN_STYLE}">Clear Logged Incidents</button>
        </div>
        ${cards}
      </div>`;
  }

  function renderAircraftSectionHtml() {
    const acList = Array.isArray(window.latestAircraftAlerts) ? window.latestAircraftAlerts : [];
    const rows = acList.length
      ? acList.map((a) => {
          const details = [a.range, a.alt != null ? `${a.alt} ft` : null].filter(Boolean).join(" · ");
          return `
            <div class="v2-list-card">
              <strong>${escapeHtml(a.callsign || a.hex || "Aircraft")}</strong> — ${escapeHtml(a.squawkLabel || a.type || "Emergency")}
              ${details ? ` <small>(${escapeHtml(details)})</small>` : ""}
              ${a.hex ? `<button type="button" class="v2-show-on-map-btn" data-hex="${escapeHtml(a.hex)}" style="${ACTION_BTN_STYLE}margin-left:8px;">📍 Show on map</button>` : ""}
            </div>`;
        }).join("")
      : `<p>No active aircraft emergency squawks within range (7700 / 7600 / 7500 / 7400).</p>`;

    return `
      <div class="v2-overlay-section">
        <h3>Aircraft Emergencies &amp; Squawks (${acList.length})</h3>
        <p><small>Monitoring transponder codes 7700 (General Emergency), 7600 (Comms Loss), 7500 (Unlawful Interference), and 7400 (UAV Lost Link). Alerts clear automatically once an aircraft leaves your tracking circle and are saved for replay.</small></p>
        ${rows}
      </div>` + renderEmergencyIncidentsHtml();
  }

  function renderUavSectionHtml() {
    const uavList = Array.isArray(window.latestUavAlerts) ? window.latestUavAlerts : [];
    const logList = typeof window.getUavSightingsLog === "function" ? window.getUavSightingsLog() : [];

    const activeHtml = uavList.length
      ? uavList.map((u) => {
          const details = [u.range, u.alt != null ? `${u.alt} ft` : null].filter(Boolean).join(" · ");
          const alarmKm = (window.HOSAC_V2 && window.HOSAC_V2.getAlertPrefs ? Number(window.HOSAC_V2.getAlertPrefs().uavAlarmKm) : 0) || 48.3;
          const far = Number.isFinite(u.km) && u.km > alarmKm;
          return `<div class="v2-list-card"><strong>${escapeHtml(u.callsign || u.hex || "UAV")}</strong> — Active now ${details ? `<small>(${escapeHtml(details)})</small>` : ""}${far ? ` <small style="opacity:0.7;">beyond the alarm distance</small>` : ""}${u.hex ? `<button type="button" class="v2-show-on-map-btn" data-hex="${escapeHtml(u.hex)}" style="${ACTION_BTN_STYLE}margin-left:8px;">📍 Show on map</button>` : ""}</div>`;
        }).join("")
      : `<p>No UAVs currently in range.</p>`;

    const when = (iso) => {
      if (!iso) return "—";
      const d = new Date(iso);
      if (isNaN(d)) return "—";
      const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${t}`;
    };
    const logHtml = logList.length
      ? logList.slice(0, 30).map((item) => {
          const pts = Array.isArray(item.points) ? item.points.length : 0;
          const visits = item.firstSeen ? Number(item.sightings) || 1 : 1;
          const facts = [
            item.firstSeen ? `First seen ${when(item.firstSeen)}` : null,
            `Last seen ${when(item.lastSeen)}`,
            visits > 1 ? `${visits} visits` : null,
            Number.isFinite(item.closestKm) ? `closest ${(item.closestKm * 0.621371).toFixed(1)} mi` : (item.range ? `range ${item.range}` : null),
            Number.isFinite(item.maxAltFt) ? `highest ${Math.round(item.maxAltFt).toLocaleString()} ft` : (item.alt && item.alt !== "Alt N/A" ? item.alt : null)
          ].filter(Boolean).join(" · ");
          return `
            <div class="v2-list-card v2-uav-log-card" data-uav-id="${escapeHtml(item.id)}" style="cursor:pointer;margin-bottom:8px;padding:8px 10px;border:1px solid rgba(168, 85, 247, 0.35);border-radius:8px;background:rgba(168, 85, 247, 0.06);" title="Tap to replay its track">
              <div><strong>🛸 ${escapeHtml(item.callsign || item.id)}</strong>${item.type ? ` <small>${escapeHtml(item.type)}</small>` : ""}${item.hex && item.hex.toUpperCase() !== String(item.callsign || "").toUpperCase() ? ` <small style="opacity:0.7;">${escapeHtml(item.hex.toUpperCase())}</small>` : ""}</div>
              <div><small>${escapeHtml(facts)}</small></div>
              <div style="margin-top:6px;">
                ${pts > 0
                  ? `<button type="button" class="v2-uav-replay-btn" style="${ACTION_BTN_STYLE}" data-uav-id="${escapeHtml(item.id)}">▶ Replay track</button> <small style="opacity:0.7;">${pts} position${pts === 1 ? "" : "s"}</small>`
                  : `<small style="opacity:0.7;">No track saved (logged before Horizon recorded tracks)</small>`}
              </div>
            </div>`;
        }).join("")
      : `<p>No logged UAV sightings yet.</p>`;

    return `
      <div class="v2-overlay-section">
        <h3>Active UAV Detections (${uavList.length})</h3>
        ${activeHtml}
      </div>
      <div class="v2-overlay-section">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <h3 style="margin:0;">UAV Sighting Log (${logList.length})</h3>
          ${logList.length ? `<button type="button" id="v2-clear-uav-log-btn" style="${DANGER_BTN_STYLE}">Clear UAV Log</button>` : ""}
        </div>
        <p><small>Every UAV seen inside your tracking circle, with its track. Tap one to replay where it went.</small></p>
        ${logHtml}
      </div>`;
  }

  function openUavReplay(id) {
    const list = typeof window.getUavSightingsLog === "function" ? window.getUavSightingsLog() : [];
    const item = list.find((x) => String(x.id) === String(id));
    if (!item || !window.HOSACReplay) return;
    const loc = window.currentLocation || {};
    window.HOSACReplay.open({
      title: `🛸 ${item.callsign || item.id}${item.type ? ` · ${item.type}` : ""}`,
      subtitle: [item.hex ? `Hex ${String(item.hex).toUpperCase()}` : null,
        item.firstSeen ? `first seen ${new Date(item.firstSeen).toLocaleString()}` : null,
        item.lastSeen ? `last seen ${new Date(item.lastSeen).toLocaleString()}` : null].filter(Boolean).join(" · "),
      colour: "#a855f7",
      points: (item.points || []).map((p) => ({ t: p[0], lat: p[1], lon: p[2], alt: p[3], gs: p[4], track: p[5] })),
      home: item.home || (Number.isFinite(Number(loc.lat)) ? { lat: Number(loc.lat), lon: Number(loc.lon) } : null),
      radiusKm: Number(window.aircraftTrackingRadiusKm || (window.HOSAC_V2 && window.HOSAC_V2.aircraftTrackingRadiusKm)) || null
    });
  }

  function openIncidentReplay(id) {
    const list = typeof window.getEmergencyIncidentsLog === "function" ? window.getEmergencyIncidentsLog() : [];
    const inc = list.find((x) => x.id === id);
    if (!inc || !window.HOSACReplay) return;
    const loc = window.currentLocation || {};
    window.HOSACReplay.open({
      title: `✈ ${inc.callsign || inc.hex || "Aircraft"} · ${inc.squawkLabel || inc.squawk || "Emergency"}`,
      subtitle: [inc.firstSeen ? `first seen ${new Date(inc.firstSeen).toLocaleString()}` : null,
        inc.lastSeen ? `last seen ${new Date(inc.lastSeen).toLocaleString()}` : null,
        inc.trackState === "tracking" ? "still being tracked" : (inc.endReason || null)].filter(Boolean).join(" · "),
      colour: "#ef4444",
      points: (inc.points || []).map((p) => ({ t: Date.parse(p.timestamp), lat: p.lat, lon: p.lon, alt: p.alt, gs: p.speed, track: p.heading, sq: p.squawk })),
      home: Number.isFinite(Number(loc.lat)) ? { lat: Number(loc.lat), lon: Number(loc.lon) } : null,
      radiusKm: Number(window.aircraftTrackingRadiusKm || (window.HOSAC_V2 && window.HOSAC_V2.aircraftTrackingRadiusKm)) || null
    });
  }

  // 24-hour history entry → the matching log record, if it has one to replay.
  function historyReplayTarget(h) {
    const id = String(h.id || "");
    if (id.startsWith("uav-")) {
      const key = id.slice(4).toUpperCase();
      const list = typeof window.getUavSightingsLog === "function" ? window.getUavSightingsLog() : [];
      const item = list.find((x) => String(x.id).toUpperCase() === key || String(x.hex || "").toUpperCase() === key || String(x.callsign || "").toUpperCase() === key);
      return item && Array.isArray(item.points) && item.points.length ? { kind: "uav", id: item.id } : null;
    }
    if (id.startsWith("ac-")) {
      const key = id.slice(3).trim().toUpperCase();
      const list = typeof window.getEmergencyIncidentsLog === "function" ? window.getEmergencyIncidentsLog() : [];
      const inc = list.find((x) => String(x.callsign || "").trim().toUpperCase() === key || String(x.hex || "").toUpperCase() === key);
      return inc && Array.isArray(inc.points) && inc.points.some((p) => p.lat != null) ? { kind: "incident", id: inc.id } : null;
    }
    return null;
  }

  function renderHistorySectionHtml(filterCategory) {
    if (!filterCategory || filterCategory === "all" || filterCategory === "local") {
      return "";
    }

    const allHistory = typeof window.getAlertHistory === "function" ? window.getAlertHistory() : [];
    const filtered = allHistory.filter((h) => {
      const cat = String(h.category || "").toLowerCase();
      if (filterCategory === "flood") return cat.includes("flood");
      if (filterCategory === "weather") return cat.includes("met") || cat.includes("weather");
      if (filterCategory === "aircraft") return cat.includes("aircraft") || cat.includes("ac");
      if (filterCategory === "uav") return cat.includes("uav");
      return true;
    });

    const histHtml = filtered.length
      ? filtered.slice(0, 25).map((h) => {
          const timeStr = h.timestamp ? new Date(h.timestamp).toLocaleString() : "";
          const showSummary = h.summary && h.summary !== h.title;
          const target = historyReplayTarget(h);
          return `
            <div class="v2-list-card"${target ? ` data-replay-kind="${escapeHtml(target.kind)}" data-replay-id="${escapeHtml(target.id)}" style="cursor:pointer;" title="Tap to replay its track"` : ""}>
              <div><strong>${escapeHtml(h.category || "Alert")}</strong>: ${escapeHtml(h.title || h.summary || "")} ${timeStr ? `<small>(${escapeHtml(timeStr)})</small>` : ""}${target ? ` <small style="color:#c4b5fd;">▶ Replay</small>` : ""}</div>
              ${showSummary ? `<div><small>${escapeHtml(h.summary)}</small></div>` : ""}
            </div>`;
        }).join("")
      : `<p>No recorded 24-hour history for this category.</p>`;

    return `
      <div class="v2-overlay-section">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <h3 style="margin:0;">24-Hour Alert History (${filtered.length})</h3>
          <button type="button" class="v2-clear-history-btn" style="${DANGER_BTN_STYLE}" data-clear-cat="${escapeHtml(filterCategory)}">Clear History</button>
        </div>
        <div>${histHtml}</div>
      </div>`;
  }

  function bindOverlayDynamicActions(container) {
    container.querySelectorAll(".v2-clear-history-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cat = btn.getAttribute("data-clear-cat") || "all";
        if (typeof window.clearAlertHistory === "function") {
          window.clearAlertHistory(cat);
        }
      });
    });

    container.querySelectorAll(".v2-replay-incident-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const incId = btn.getAttribute("data-incident-id");
        openIncidentReplay(incId);
        if (incId && typeof window.markEmergencyIncidentReviewed === "function") {
          window.markEmergencyIncidentReviewed(incId);
        }
      });
    });

    container.querySelectorAll(".v2-show-on-map-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (typeof window.showAircraftOnMap === "function" && !window.showAircraftOnMap(btn.getAttribute("data-hex"))) {
          btn.textContent = "Not in the live feed right now";
        }
      });
    });

    // UAV log: the replay button or anywhere on the card opens the track replay.
    container.querySelectorAll(".v2-uav-log-card, .v2-uav-replay-btn").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openUavReplay(el.getAttribute("data-uav-id"));
      });
    });

    // 24-hour history rows that have a recorded track.
    container.querySelectorAll("[data-replay-kind]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        const id = el.getAttribute("data-replay-id");
        if (el.getAttribute("data-replay-kind") === "uav") openUavReplay(id);
        else openIncidentReplay(id);
      });
    });

    container.querySelector("#v2-clear-uav-log-btn")?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!window.confirm("Clear the UAV sighting log and its tracks?")) return;
      if (typeof window.clearUavLog === "function") window.clearUavLog();
    });

    container.querySelectorAll(".v2-review-incident-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const incId = btn.getAttribute("data-incident-id");
        if (incId && typeof window.markEmergencyIncidentReviewed === "function") {
          window.markEmergencyIncidentReviewed(incId);
        }
      });
    });

    container.querySelector("#v2-clear-emergency-incidents-btn")?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      state.replayIncidentId = null;
      if (typeof window.clearEmergencyIncidentLog === "function") {
        window.clearEmergencyIncidentLog();
      }
    });
  }

  function renderFloodsOverlay(container) {
    container.innerHTML = renderFloodSectionHtml() + renderHistorySectionHtml("flood");
    bindOverlayDynamicActions(container);
  }

  function renderAlertsOverlay(container, category = "all") {
    const cat = String(category || "all").toLowerCase();

    if (cat === "flood") {
      container.innerHTML = renderFloodSectionHtml() + renderHistorySectionHtml("flood");
      bindOverlayDynamicActions(container);
      return;
    }

    if (cat === "weather") {
      container.innerHTML = renderWeatherSectionHtml() + renderHistorySectionHtml("weather");
      bindOverlayDynamicActions(container);
      return;
    }

    if (cat === "aircraft") {
      container.innerHTML = renderAircraftSectionHtml() + renderHistorySectionHtml("aircraft");
      bindOverlayDynamicActions(container);
      return;
    }

    if (cat === "uav") {
      container.innerHTML = renderUavSectionHtml(); // the sighting log is the UAV history (with tracks)
      bindOverlayDynamicActions(container);
      return;
    }

    if (cat === "emergency" && window.HOSACEmergency) {
      window.HOSACEmergency.render(container);
      return;
    }

    if (cat === "local") {
      container.innerHTML = renderFloodSectionHtml() + renderWeatherSectionHtml();
      bindOverlayDynamicActions(container);
      return;
    }

    container.innerHTML =
      renderFloodSectionHtml() +
      renderWeatherSectionHtml() +
      renderAircraftSectionHtml() +
      renderUavSectionHtml();
    bindOverlayDynamicActions(container);
  }

  // ---- Trains: Signalbox live train map. Its site only allows embedding on a few partner domains
  // (frame-ancestors), so it opens in its own window, centred on the current GPS / locked location.
  const TRAIN_MAP_ZOOM = 11; // roughly a 15-mile view around you
  let trainMapWindow = null;

  function buildTrainMapUrl() {
    const loc = window.currentLocation || {};
    const lat = loc.lat != null && Number.isFinite(Number(loc.lat)) ? Number(loc.lat) : 54.5;
    const lon = loc.lon != null && Number.isFinite(Number(loc.lon)) ? Number(loc.lon) : -3.0;
    const zoom = loc.lat != null ? TRAIN_MAP_ZOOM : 6;
    return `https://www.map.signalbox.io/?location=@${lat.toFixed(5)},${lon.toFixed(5)},${zoom.toFixed(3)}Z`;
  }

  function openTrainMap() {
    const url = buildTrainMapUrl();
    // Reuse the same window on repeat presses, re-centred on the latest location.
    if (trainMapWindow && !trainMapWindow.closed) {
      try {
        trainMapWindow.location.href = url;
        trainMapWindow.focus();
        return;
      } catch (_) { /* fall through and open fresh */ }
    }
    const w = Math.min(1400, Math.round(screen.availWidth * 0.9));
    const h = Math.min(950, Math.round(screen.availHeight * 0.9));
    const left = Math.max(0, Math.round((screen.availWidth - w) / 2));
    const top = Math.max(0, Math.round((screen.availHeight - h) / 2));
    trainMapWindow = window.open(url, "hosac-trains", `popup,width=${w},height=${h},left=${left},top=${top}`);
    // Pop-up blocked (or a kiosk browser without windows): open it in a new tab instead.
    if (!trainMapWindow) window.open(url, "_blank", "noopener");
  }

  window.openTrainMap = openTrainMap;

  // ---- Maritime: VesselFinder's official free embed map (iframe). MarineTraffic blocks embedding. ----
  const MARITIME_VIEW_KEY = "hosac_maritime_view_v1";
  const MARITIME_EVENING_KEY = "hosac_maritime_evening_v1";
  const MARITIME_VIEWS = {
    near:  { label: "📍 Near Me",   zoom: 9 },
    uk:    { label: "🇬🇧 UK Waters", zoom: 6, lat: 54.6, lon: -3.5 },
    world: { label: "🌍 World",     zoom: 3, lat: 25.0, lon: -12.0 }
  };

  function getMaritimeView() {
    const v = localStorage.getItem(MARITIME_VIEW_KEY);
    return MARITIME_VIEWS[v] ? v : "near";
  }

  // Evening mode is on unless the user has switched it off.
  function isMaritimeEvening() {
    return localStorage.getItem(MARITIME_EVENING_KEY) !== "0";
  }

  // ---- Single-ship tracking (VesselFinder embed: mmsi / imo + 24 h track line) ----
  const MARITIME_TRACK_KEY = "hosac_maritime_track_v1";   // { kind: "mmsi"|"imo", id, name }
  const MARITIME_SAVED_KEY = "hosac_maritime_saved_v1";   // [{ kind, id, name }]
  const MARITIME_SAVED_MAX = 30;

  function readMaritimeJson(key, fallback) {
    try {
      const v = JSON.parse(localStorage.getItem(key));
      return v == null ? fallback : v;
    } catch (_) {
      return fallback;
    }
  }

  // 9 digits = MMSI (what every AIS message carries), 7 digits = IMO (the hull number).
  function parseShipNumber(raw) {
    const digits = String(raw || "").replace(/\D/g, "");
    if (/^\d{9}$/.test(digits)) return { kind: "mmsi", id: digits };
    if (/^\d{7}$/.test(digits)) return { kind: "imo", id: digits };
    return null;
  }

  function isValidShip(s) {
    return s && (s.kind === "mmsi" || s.kind === "imo") && parseShipNumber(s.id) && parseShipNumber(s.id).kind === s.kind;
  }

  function getTrackedShip() {
    const s = readMaritimeJson(MARITIME_TRACK_KEY, null);
    return isValidShip(s) ? s : null;
  }

  function getSavedShips() {
    const list = readMaritimeJson(MARITIME_SAVED_KEY, []);
    return Array.isArray(list) ? list.filter(isValidShip).slice(0, MARITIME_SAVED_MAX) : [];
  }

  function shipLabel(s) {
    return s.name ? s.name : `${s.kind.toUpperCase()} ${s.id}`;
  }

  function buildVesselFinderUrl(viewKey, ship) {
    const view = MARITIME_VIEWS[viewKey] || MARITIME_VIEWS.near;
    let lat = view.lat, lon = view.lon;
    if (viewKey === "near") {
      const loc = window.currentLocation || {};
      lat = Number.isFinite(Number(loc.lat)) && loc.lat != null ? Number(loc.lat) : 54.6;
      lon = Number.isFinite(Number(loc.lon)) && loc.lon != null ? Number(loc.lon) : -3.5;
    }
    // Same parameters VesselFinder's own aismap.js widget sends. When following one ship it
    // sends the position fields as "undefined" and the map centres on the ship itself.
    const ref = /^file:/i.test(location.href) ? "testingonly" : location.href;
    const params = [
      ship ? "zoom=undefined" : `zoom=${view.zoom}`,
      ship ? "lat=undefined" : `lat=${lat.toFixed(4)}`,
      ship ? "lon=undefined" : `lon=${lon.toFixed(4)}`,
      "width=100%25",
      "height=600",
      "names=true",
      ...(ship ? [`${ship.kind}=${ship.id}`] : []),
      `track=${ship ? "true" : "false"}`,
      "fleet=false",
      "fleet_name=false",
      "fleet_hide_old_positions=false",
      "clicktoact=false",
      "store_pos=false",
      `ra=${encodeURIComponent(ref)}`
    ];
    return `https://www.vesselfinder.com/aismap?${params.join("&")}`;
  }

  function applyMaritimeEvening(frame, btn) {
    const on = isMaritimeEvening();
    // Invert + hue-rotate turns the light chart dark while keeping water blue and ship colours readable.
    if (frame) frame.style.filter = on ? "invert(0.92) hue-rotate(180deg) brightness(0.95) contrast(0.9)" : "none";
    if (btn) {
      btn.textContent = on ? "🌙 Evening: ON" : "☀️ Evening: OFF";
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    }
  }

  // Transport = ships (left) and trains (right), side by side; stacked on a narrow screen.
  function renderTransportSplit(container) {
    if (window.HOSACRail) window.HOSACRail.stop();
    container.innerHTML = `
      <div class="v2-transport-split">
        <section class="v2-transport-half" id="v2-transport-sea" aria-label="Ships"></section>
        <section class="v2-transport-half" id="v2-transport-rail" aria-label="Trains"></section>
      </div>`;
    renderSea(container.querySelector("#v2-transport-sea"));
    const rail = container.querySelector("#v2-transport-rail");
    if (window.HOSACRail) window.HOSACRail.render(rail);
    else rail.innerHTML = `<p style="color:#94a3b8;font-size:12px;">Rail panel failed to load.</p>`;
  }

  // Ships: HOSAC's own AIS ship map (ships.js); VesselFinder's world map on request.
  function renderSea(container) {
    if (window.HOSACShips) {
      window.HOSACShips.render(container, { onWorld: () => renderTransportOverlay(container) });
    } else {
      renderTransportOverlay(container);
    }
  }

  function renderTransportOverlay(container) {
    const viewKey = getMaritimeView();
    const tracked = getTrackedShip();
    const saved = getSavedShips();
    const isSaved = (s) => saved.some((x) => x.kind === s.kind && x.id === s.id);
    const inputStyle = "padding:4px 8px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:12px;";
    const chipBase = "display:inline-flex;align-items:center;gap:4px;border-radius:999px;font-size:11px;font-weight:600;padding:3px 4px 3px 10px;";

    const savedChip = (s, i) => {
      const active = tracked && tracked.kind === s.kind && tracked.id === s.id;
      return `<span style="${chipBase}${active
        ? "background:#164e63;border:1px solid #22d3ee;color:#ecfeff;"
        : "background:#0f172a;border:1px solid #475569;color:#cbd5e1;"}">
          <button type="button" data-ship-track="${i}" title="Track ${escapeHtml(s.kind.toUpperCase())} ${escapeHtml(s.id)}"
            style="background:none;border:0;color:inherit;font:inherit;cursor:pointer;padding:0;">🚢 ${escapeHtml(shipLabel(s))}</button>
          <button type="button" data-ship-remove="${i}" title="Remove from saved ships" aria-label="Remove ${escapeHtml(shipLabel(s))}"
            style="background:none;border:0;color:#64748b;cursor:pointer;padding:0 4px;font-size:12px;">✕</button>
        </span>`;
    };

    const trackBanner = tracked ? `
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding:6px 10px;border-radius:8px;background:#083344;border:1px solid #0e7490;">
          <span style="font-size:12px;font-weight:700;color:#a5f3fc;">🎯 TRACKING · ${escapeHtml(shipLabel(tracked))}</span>
          <span style="font-size:11px;color:#67e8f9;">${escapeHtml(tracked.kind.toUpperCase())} ${escapeHtml(tracked.id)} · last 24 h track</span>
          <span style="font-size:11px;color:#94a3b8;" title="VesselFinder falls back to a world view when it has no recent position for the number">Whole world showing? No recent position for this ship.</span>
          <span style="flex:1 1 auto;"></span>
          ${isSaved(tracked) ? "" : `<button type="button" id="v2-ship-save-current" style="${ACTION_BTN_STYLE}">☆ Save ship</button>`}
          <button type="button" id="v2-ship-stop" style="${ACTION_BTN_STYLE}">✕ Stop tracking</button>
        </div>` : "";

    const tabBtn = (key) => {
      const active = !tracked && key === viewKey;
      return `<button type="button" class="v2-maritime-tab" data-maritime-view="${key}"
        style="${ACTION_BTN_STYLE}${active ? "background:#0e7490;border-color:#22d3ee;color:#ecfeff;" : ""}"
        aria-pressed="${active}">${MARITIME_VIEWS[key].label}</button>`;
    };

    container.innerHTML = `
      <div class="v2-maritime" style="display:flex;flex-direction:column;gap:8px;height:100%;">
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          ${Object.keys(MARITIME_VIEWS).map(tabBtn).join("")}
          <span style="flex:1 1 auto;"></span>
          ${window.HOSACShips ? `<button type="button" id="v2-maritime-back" style="${ACTION_BTN_STYLE}background:#0e7490;border-color:#22d3ee;">← HOSAC ship map</button>` : ""}
          <button type="button" id="v2-maritime-evening" style="${ACTION_BTN_STYLE}"></button>
          <a href="https://www.vesselfinder.com" target="_blank" rel="noopener" style="${ACTION_BTN_STYLE}text-decoration:none;">Open VesselFinder ↗</a>
        </div>
        <form id="v2-ship-form" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:0;" autocomplete="off">
          <span style="font-size:11px;font-weight:700;color:#94a3b8;">TRACK A SHIP</span>
          <input id="v2-ship-number" type="text" inputmode="numeric" placeholder="MMSI (9 digits) or IMO (7)" style="width:190px;${inputStyle}">
          <input id="v2-ship-name" type="text" placeholder="Name (optional)" maxlength="40" style="width:150px;${inputStyle}">
          <button type="submit" style="${ACTION_BTN_STYLE}">🎯 Track</button>
          <button type="button" id="v2-ship-save" style="${ACTION_BTN_STYLE}">☆ Save</button>
          <span id="v2-ship-msg" style="font-size:11px;color:#fca5a5;"></span>
        </form>
        ${saved.length ? `
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <span style="font-size:11px;font-weight:700;color:#94a3b8;">SAVED</span>
          ${saved.map(savedChip).join("")}
        </div>` : ""}
        ${trackBanner}
        <div style="position:relative;flex:1 1 auto;min-height:380px;border-radius:8px;overflow:hidden;border:1px solid #334155;background:#020617;">
          <iframe id="v2-maritime-frame" title="Live AIS ship map (VesselFinder)"
            src="${escapeHtml(buildVesselFinderUrl(viewKey, tracked))}"
            allow="fullscreen"
            style="position:absolute;inset:0;width:100%;height:100%;border:0;display:block;background:#020617;"></iframe>
        </div>
        <p style="margin:0;font-size:11px;color:#94a3b8;">Live AIS map by VesselFinder. Click a ship to see its details, including its MMSI for tracking. Many warships switch AIS off, so naval vessels will often be missing.</p>
      </div>`;

    const frame = container.querySelector("#v2-maritime-frame");
    const eveningBtn = container.querySelector("#v2-maritime-evening");
    applyMaritimeEvening(frame, eveningBtn);

    const backBtn = container.querySelector("#v2-maritime-back");
    if (backBtn) backBtn.addEventListener("click", () => renderSea(container));

    eveningBtn.addEventListener("click", () => {
      localStorage.setItem(MARITIME_EVENING_KEY, isMaritimeEvening() ? "0" : "1");
      applyMaritimeEvening(frame, eveningBtn);
    });

    container.querySelectorAll("[data-maritime-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        localStorage.setItem(MARITIME_VIEW_KEY, btn.getAttribute("data-maritime-view"));
        localStorage.removeItem(MARITIME_TRACK_KEY); // picking an area view ends ship tracking
        renderTransportOverlay(container);
      });
    });

    const numberEl = container.querySelector("#v2-ship-number");
    const nameEl = container.querySelector("#v2-ship-name");
    const msgEl = container.querySelector("#v2-ship-msg");

    const readEntry = () => {
      const parsed = parseShipNumber(numberEl.value);
      if (!parsed) {
        msgEl.textContent = "Enter a 9-digit MMSI or a 7-digit IMO number.";
        numberEl.focus();
        return null;
      }
      const name = nameEl.value.trim().slice(0, 40);
      return name ? { ...parsed, name } : parsed;
    };

    const saveShip = (ship) => {
      const list = getSavedShips().filter((s) => !(s.kind === ship.kind && s.id === ship.id));
      list.unshift(ship);
      localStorage.setItem(MARITIME_SAVED_KEY, JSON.stringify(list.slice(0, MARITIME_SAVED_MAX)));
    };

    const trackShip = (ship) => {
      localStorage.setItem(MARITIME_TRACK_KEY, JSON.stringify(ship));
      renderTransportOverlay(container);
    };

    container.querySelector("#v2-ship-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const ship = readEntry();
      if (!ship) return;
      // Re-tracking a saved ship by number keeps its saved name.
      const known = getSavedShips().find((s) => s.kind === ship.kind && s.id === ship.id);
      trackShip(!ship.name && known && known.name ? { ...ship, name: known.name } : ship);
    });

    container.querySelector("#v2-ship-save").addEventListener("click", () => {
      const ship = readEntry();
      if (!ship) return;
      saveShip(ship);
      renderTransportOverlay(container);
    });

    container.querySelectorAll("[data-ship-track]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ship = saved[Number(btn.getAttribute("data-ship-track"))];
        if (ship) trackShip(ship);
      });
    });

    container.querySelectorAll("[data-ship-remove]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ship = saved[Number(btn.getAttribute("data-ship-remove"))];
        if (!ship) return;
        const list = getSavedShips().filter((s) => !(s.kind === ship.kind && s.id === ship.id));
        localStorage.setItem(MARITIME_SAVED_KEY, JSON.stringify(list));
        renderTransportOverlay(container);
      });
    });

    const stopBtn = container.querySelector("#v2-ship-stop");
    if (stopBtn) {
      stopBtn.addEventListener("click", () => {
        localStorage.removeItem(MARITIME_TRACK_KEY);
        renderTransportOverlay(container);
      });
    }

    const saveCurrentBtn = container.querySelector("#v2-ship-save-current");
    if (saveCurrentBtn && tracked) {
      saveCurrentBtn.addEventListener("click", () => {
        saveShip(tracked);
        renderTransportOverlay(container);
      });
    }
  }

  function renderLocationOverlay(container) {
    const loc = window.currentLocation || {};
    const gps = state.feeds.gps;
    const locked = typeof window.isLocationLocked === "function" && window.isLocationLocked();
    const accM = Number(window.currentLocationAccuracyM);
    const accText = Number.isFinite(accM) && accM > 0
      ? (accM >= 1000 ? `±${(accM / 1000).toFixed(1)} km` : `±${Math.round(accM)} m`)
      : "unknown";
    const inputStyle = "padding:4px 8px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;";
    const latVal = loc.lat != null ? Number(loc.lat).toFixed(5) : "";
    const lonVal = loc.lon != null ? Number(loc.lon).toFixed(5) : "";

    container.innerHTML = `
      <div class="v2-overlay-section">
        <h3>Location &amp; GPS</h3>
        <p><strong>Location:</strong> ${escapeHtml(loc.name || getActivePlaceLabel())}</p>
        <p><strong>Coordinates:</strong> ${loc.lat != null && loc.lon != null ? `${Number(loc.lat).toFixed(4)}, ${Number(loc.lon).toFixed(4)}` : "Unavailable"}</p>
        <p><strong>Source:</strong> ${locked ? "🔒 Locked (GPS ignored)" : "Device GPS / network location"} · <strong>Accuracy:</strong> ${escapeHtml(accText)}</p>
        <p><strong>GPS Health:</strong> ${escapeHtml(gps.status.toUpperCase())} (${escapeHtml(gps.detail || "")})</p>
        <div class="v2-overlay-actions" style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" id="v2-refresh-gps-btn" style="${ACTION_BTN_STYLE}">Refresh GPS</button>
          <button type="button" id="v2-clear-cached-loc-btn" style="${ACTION_BTN_STYLE}">Reset Cached Location</button>
          <button type="button" id="v2-recenter-map-btn" style="${ACTION_BTN_STYLE}">Recenter Map</button>
        </div>
      </div>
      <div class="v2-overlay-section">
        <h3>Lock Location</h3>
        <p style="font-size:12px;color:#94a3b8;">Tablets without a GPS chip can only guess from Wi-Fi, which can jump the whole dashboard to another town. Lock to fixed coordinates and every feed (weather, floods, aircraft, sky) stays put.</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-top:6px;">
          <label style="display:flex;flex-direction:column;gap:3px;font-size:12px;">Name
            <input id="v2-lock-name" type="text" value="${escapeHtml(loc.name || "")}" style="width:150px;${inputStyle}"></label>
          <label style="display:flex;flex-direction:column;gap:3px;font-size:12px;">Latitude
            <input id="v2-lock-lat" type="number" step="0.00001" value="${escapeHtml(latVal)}" style="width:110px;${inputStyle}"></label>
          <label style="display:flex;flex-direction:column;gap:3px;font-size:12px;">Longitude
            <input id="v2-lock-lon" type="number" step="0.00001" value="${escapeHtml(lonVal)}" style="width:110px;${inputStyle}"></label>
          <button type="button" id="v2-lock-loc-btn" style="${ACTION_BTN_STYLE}">🔒 Lock to these</button>
          <button type="button" id="v2-unlock-loc-btn" style="${ACTION_BTN_STYLE}" ${locked ? "" : "disabled"}>Unlock (use GPS)</button>
        </div>
        <p id="v2-lock-msg" style="font-size:12px;color:#fbbf24;margin-top:6px;"></p>
      </div>`;

    document.getElementById("v2-refresh-gps-btn")?.addEventListener("click", () => {
      if (typeof window.requestLocation === "function") window.requestLocation(true);
      setTimeout(() => { if (state.activeOverlay === "location") renderLocationOverlay(container); }, 1500);
    });
    document.getElementById("v2-clear-cached-loc-btn")?.addEventListener("click", () => {
      try {
        localStorage.removeItem("hosac_last_location_v1");
        localStorage.removeItem("hosac_last_known_coords_v1");
      } catch (_) {}
      if (typeof window.requestLocation === "function") window.requestLocation(true);
      renderLocationOverlay(container);
    });
    document.getElementById("v2-recenter-map-btn")?.addEventListener("click", () => {
      if (typeof window.recenterMap === "function") window.recenterMap();
      else if (typeof window.initAircraftMap === "function") window.initAircraftMap();
      invalidateAllMaps();
    });

    document.getElementById("v2-lock-loc-btn")?.addEventListener("click", () => {
      const lat = document.getElementById("v2-lock-lat")?.value;
      const lon = document.getElementById("v2-lock-lon")?.value;
      const name = document.getElementById("v2-lock-name")?.value;
      const ok = typeof window.lockLocation === "function" && window.lockLocation(lat, lon, name);
      if (ok) {
        renderLocationOverlay(container);
      } else {
        const msg = document.getElementById("v2-lock-msg");
        if (msg) msg.textContent = "Enter a valid latitude (-90 to 90) and longitude (-180 to 180).";
      }
    });
    document.getElementById("v2-unlock-loc-btn")?.addEventListener("click", () => {
      if (typeof window.unlockLocation === "function") window.unlockLocation();
      setTimeout(() => { if (state.activeOverlay === "location") renderLocationOverlay(container); }, 1500);
    });
  }

  function renderSettingsOverlay(container) {
    const acKm = Number(state.settings.aircraftTrackingRadiusKm) || defaultSettings.aircraftTrackingRadiusKm;
    const wxRawKm = Number(state.settings.weatherWarningRadiusKm);
    const wxKm = Number.isFinite(wxRawKm) && wxRawKm >= 0 ? wxRawKm : defaultSettings.weatherWarningRadiusKm;
    const floodKm = Number(state.settings.floodRadiusKm) || defaultSettings.floodRadiusKm;

    container.innerHTML = `
      <div class="v2-overlay-section">
        <h3>Display &amp; Map Behaviour</h3>
        <label class="v2-setting-row">
          <input type="checkbox" id="opt-compact-cards" ${state.settings.compactCards ? "checked" : ""}>
          <span>Compact telemetry stat cards</span>
        </label>
        <label class="v2-setting-row">
          <input type="checkbox" id="opt-auto-invalidate" ${state.settings.autoInvalidateMaps ? "checked" : ""}>
          <span>Auto-refresh map dimensions on view/theme switch</span>
        </label>
        <label class="v2-setting-row">
          <input type="checkbox" id="opt-stale-badges" ${state.settings.showStaleBadges ? "checked" : ""}>
          <span>Show cached/stale feed indicators</span>
        </label>
      </div>
      <div class="v2-overlay-section">
        <h3>Tracking &amp; Alert Radii</h3>
        <p style="margin:0 0 4px;font-size:12px;color:#94a3b8;">All radii are measured from the current GPS location. The aircraft range also sets the emergency circle.</p>
        <div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:6px;">
          <label style="display:flex;flex-direction:column;gap:4px;font-size:13px;">
            <span>Aircraft Tracking Radius (km)</span>
            <input type="number" id="opt-aircraft-tracking-radius" min="10" max="600" step="5" value="${acKm}" ${state.settings.aircraftRadiusAuto ? "disabled title=\"Set automatically by day / night mode\"" : ""} style="width:120px;padding:4px 8px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;${state.settings.aircraftRadiusAuto ? "opacity:0.55;" : ""}">
            <small id="opt-aircraft-tracking-radius-conv" style="color:#94a3b8;">≈ ${Math.round(kmToMiles(acKm))} mi${state.settings.aircraftRadiusAuto ? " (auto)" : ""}</small>
          </label>
          <div style="display:flex;flex-direction:column;gap:6px;font-size:13px;">
            <label style="display:flex;align-items:center;gap:6px;">
              <input type="checkbox" id="opt-aircraft-radius-auto" ${state.settings.aircraftRadiusAuto ? "checked" : ""}>
              <span>Change with day / night mode</span>
            </label>
            <div style="display:flex;gap:10px;align-items:center;">
              <label style="display:flex;align-items:center;gap:4px;">☀ Day
                <input type="number" id="opt-aircraft-radius-day" min="5" max="370" step="5" value="${state.settings.aircraftRadiusDayMi}" style="width:64px;padding:4px 6px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;"> mi
              </label>
              <label style="display:flex;align-items:center;gap:4px;">🌙 Night
                <input type="number" id="opt-aircraft-radius-night" min="5" max="370" step="5" value="${state.settings.aircraftRadiusNightMi}" style="width:64px;padding:4px 6px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;"> mi
              </label>
            </div>
          </div>
          <div style="display:flex;flex-direction:column;gap:4px;font-size:13px;max-width:190px;">
            <span>Emergency Circle</span>
            <strong style="padding:4px 0;">Follows aircraft range</strong>
            <small id="opt-circle-radius-conv" style="color:#94a3b8;">= ${Math.round(acKm)} km (${Math.round(kmToMiles(acKm))} mi)</small>
          </div>
          <label style="display:flex;flex-direction:column;gap:4px;font-size:13px;">
            <span>Flood Search Radius (km)</span>
            <input type="number" id="opt-flood-radius" min="2" max="100" step="1" value="${floodKm}" style="width:120px;padding:4px 8px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;">
            <small id="opt-flood-radius-conv" style="color:#94a3b8;">≈ ${kmToMiles(floodKm).toFixed(1)} mi</small>
          </label>
          <label style="display:flex;flex-direction:column;gap:4px;font-size:13px;">
            <span>Weather Warning Radius (km)</span>
            <input type="number" id="opt-weather-radius" min="0" max="300" step="5" value="${wxKm}" style="width:120px;padding:4px 8px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;">
            <small id="opt-weather-radius-conv" style="color:#94a3b8;">≈ ${Math.round(kmToMiles(wxKm))} mi around GPS</small>
          </label>
        </div>
      </div>
      <div class="v2-overlay-section">
        <h3>Alert Sound &amp; Notifications</h3>
        <p style="margin:0 0 4px;font-size:12px;color:#94a3b8;">Played once when a new alert appears (aircraft emergencies use an urgent tone). Browsers only allow sound after the page has been clicked or tapped once.</p>
        <label class="v2-setting-row">
          <input type="checkbox" id="opt-alert-sound" ${state.settings.alertSound !== false ? "checked" : ""}>
          <span>Play an alert tone for new alerts</span>
        </label>
        <label class="v2-setting-row">
          <span>Sound the UAV alarm when one is within</span>
          <input type="number" id="opt-uav-alarm-mi" min="1" max="370" step="1" value="${state.settings.uavAlarmMi ?? 30}" style="width:64px;padding:4px 6px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;"> <span>mi</span>
        </label>
        <p style="margin:0 0 4px;font-size:12px;color:#94a3b8;">UAVs further away (but inside the aircraft circle) are still logged with their tracks, without the alarm.</p>
        <label class="v2-setting-row">
          <input type="checkbox" id="opt-alert-notify" ${state.settings.alertNotify ? "checked" : ""}>
          <span>Show desktop notifications for new alerts</span>
        </label>
        <label class="v2-setting-row">
          <span>Announce on Alexa</span>
          <select id="opt-alexa-mode" style="padding:4px 6px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;">
            <option value="all" ${(state.settings.alexaMode || "all") === "all" ? "selected" : ""}>All alerts</option>
            <option value="alarms" ${state.settings.alexaMode === "alarms" ? "selected" : ""}>Serious only (alarms)</option>
            <option value="off" ${state.settings.alexaMode === "off" ? "selected" : ""}>Off</option>
          </select>
          <button type="button" id="v2-test-alexa-btn" style="${ACTION_BTN_STYLE}">Test Alexa</button>
        </label>
        <p style="margin:0 0 4px;font-size:12px;color:#94a3b8;">Through Voice Monkey (token set on the hosac-notify Worker; speaks on every Voice Monkey Speaker). Nothing is spoken 21:30–07:00; if Notify Me is set up, those alerts arrive as a silent Alexa notification instead. <span id="opt-alexa-note"></span></p>
        <div style="margin:8px 0;padding:8px 10px;border:1px solid #334155;border-radius:8px;">
          <div style="font-size:13px;font-weight:700;margin-bottom:4px;">🛰 Round-the-clock watch</div>
          <label style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:13px;">
            <span>Horizon passphrase</span>
            <input type="password" id="opt-horizon-key" autocomplete="off" placeholder="${window.HOSACEmergency && window.HOSACEmergency.hasPassphrase && window.HOSACEmergency.hasPassphrase() ? "•••••• (saved)" : "Not entered"}" style="padding:4px 8px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;width:170px;">
            <button type="button" id="opt-horizon-key-save" style="${ACTION_BTN_STYLE}">Save</button>
          </label>
          <p style="margin:4px 0;font-size:12px;color:#94a3b8;">The same passphrase as the HORIZON_KEY secret on hosac-watch in Cloudflare. Kept on this screen only. Without it this screen can't send Alexa alerts or see the watch's log; the watch itself keeps announcing either way. <span id="opt-horizon-key-note"></span></p>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:13px;margin-top:6px;">
            <span>Watch home: <strong id="opt-watch-home">checking…</strong></span>
            <button type="button" id="opt-watch-home-set" style="${ACTION_BTN_STYLE}">Set watch home to this location</button>
          </div>
          <p style="margin:4px 0 0;font-size:12px;color:#94a3b8;">The watch only moves home when you press this, so opening Horizon somewhere else doesn't change it. <span id="opt-watch-home-note"></span></p>
        </div>
        <div class="v2-overlay-actions" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px;">
          <button type="button" id="v2-test-alert-btn" style="${ACTION_BTN_STYLE}">Test Alert</button>
          <small id="opt-alert-notify-note" style="color:#94a3b8;"></small>
        </div>
      </div>
      <div class="v2-overlay-section">
        <h3>Actions &amp; Historic Data</h3>
        <div class="v2-overlay-actions" style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" id="v2-force-poll-btn" style="${ACTION_BTN_STYLE}">Force Poll Feeds Now</button>
          <button type="button" id="v2-reset-all-history-btn" style="${DANGER_BTN_STYLE}">Reset All Historic Alerts &amp; Logs</button>
        </div>
      </div>`;

    document.getElementById("opt-compact-cards")?.addEventListener("change", (e) => {
      state.settings.compactCards = Boolean(e.target.checked);
      document.body.classList.toggle("v2-compact-cards", state.settings.compactCards);
      saveSettings();
    });

    document.getElementById("opt-auto-invalidate")?.addEventListener("change", (e) => {
      state.settings.autoInvalidateMaps = Boolean(e.target.checked);
      saveSettings();
      if (state.settings.autoInvalidateMaps) invalidateAllMaps();
    });

    document.getElementById("opt-stale-badges")?.addEventListener("change", (e) => {
      state.settings.showStaleBadges = Boolean(e.target.checked);
      document.body.classList.toggle("v2-hide-stale", !state.settings.showStaleBadges);
      saveSettings();
    });

    document.getElementById("opt-aircraft-tracking-radius")?.addEventListener("input", (e) => {
      const raw = Number(e.target.value);
      const conv = document.getElementById("opt-aircraft-tracking-radius-conv");
      if (conv && Number.isFinite(raw) && raw > 0) {
        conv.textContent = `≈ ${Math.round(kmToMiles(raw))} mi`;
      }
    });

    document.getElementById("opt-aircraft-tracking-radius")?.addEventListener("change", (e) => {
      const val = Math.max(10, Math.min(600, Number(e.target.value) || defaultSettings.aircraftTrackingRadiusKm));
      e.target.value = String(val);
      state.settings.aircraftTrackingRadiusKm = val;
      const conv = document.getElementById("opt-aircraft-tracking-radius-conv");
      if (conv) conv.textContent = `≈ ${Math.round(kmToMiles(val))} mi`;
      saveSettings();
      syncTrackingRadiusGlobals();
    });

    // Day / night aircraft range
    document.getElementById("opt-aircraft-radius-auto")?.addEventListener("change", (e) => {
      state.settings.aircraftRadiusAuto = Boolean(e.target.checked);
      saveSettings();
      if (applyDayNightAircraftRadius(themeIsNight())) syncTrackingRadiusGlobals();
      renderSettingsOverlay(container);
    });
    [["opt-aircraft-radius-day", "aircraftRadiusDayMi"], ["opt-aircraft-radius-night", "aircraftRadiusNightMi"]].forEach(([id, key]) => {
      document.getElementById(id)?.addEventListener("change", (e) => {
        const val = Math.max(5, Math.min(370, Number(e.target.value) || defaultSettings[key]));
        e.target.value = String(val);
        state.settings[key] = val;
        saveSettings();
        if (applyDayNightAircraftRadius(themeIsNight())) {
          syncTrackingRadiusGlobals();
          renderSettingsOverlay(container);
        }
      });
    });

    document.getElementById("opt-weather-radius")?.addEventListener("input", (e) => {
      const raw = Number(e.target.value);
      const conv = document.getElementById("opt-weather-radius-conv");
      if (conv && Number.isFinite(raw) && raw >= 0) {
        conv.textContent = `≈ ${Math.round(kmToMiles(raw))} mi around GPS`;
      }
    });

    document.getElementById("opt-weather-radius")?.addEventListener("change", (e) => {
      const raw = Number(e.target.value);
      const val = Math.max(0, Math.min(300, Number.isFinite(raw) ? raw : defaultSettings.weatherWarningRadiusKm));
      e.target.value = String(val);
      state.settings.weatherWarningRadiusKm = val;
      const conv = document.getElementById("opt-weather-radius-conv");
      if (conv) conv.textContent = `≈ ${Math.round(kmToMiles(val))} mi around GPS`;
      saveSettings();
      syncTrackingRadiusGlobals();
    });

    document.getElementById("opt-flood-radius")?.addEventListener("input", (e) => {
      const raw = Number(e.target.value);
      const conv = document.getElementById("opt-flood-radius-conv");
      if (conv && Number.isFinite(raw) && raw > 0) {
        conv.textContent = `≈ ${kmToMiles(raw).toFixed(1)} mi`;
      }
    });

    document.getElementById("opt-flood-radius")?.addEventListener("change", (e) => {
      const val = Math.max(2, Math.min(100, Number(e.target.value) || defaultSettings.floodRadiusKm));
      e.target.value = String(val);
      state.settings.floodRadiusKm = val;
      const conv = document.getElementById("opt-flood-radius-conv");
      if (conv) conv.textContent = `≈ ${kmToMiles(val).toFixed(1)} mi`;
      saveSettings();
      syncTrackingRadiusGlobals();
    });

    const notifyNote = document.getElementById("opt-alert-notify-note");
    const describeNotifyPermission = () => {
      if (!notifyNote) return;
      if (!("Notification" in window)) notifyNote.textContent = "Desktop notifications aren't supported in this browser.";
      else if (Notification.permission === "denied") notifyNote.textContent = "Notifications are blocked for this site in the browser's settings.";
      else if (state.settings.alertNotify && Notification.permission === "granted") notifyNote.textContent = "Notifications on.";
      else notifyNote.textContent = "";
    };
    describeNotifyPermission();

    document.getElementById("opt-uav-alarm-mi")?.addEventListener("change", (e) => {
      const val = Math.max(1, Math.min(370, Math.round(Number(e.target.value)) || 30));
      e.target.value = String(val);
      state.settings.uavAlarmMi = val;
      saveSettings();
    });

    document.getElementById("opt-alert-sound")?.addEventListener("change", (e) => {
      state.settings.alertSound = Boolean(e.target.checked);
      saveSettings();
    });

    document.getElementById("opt-alert-notify")?.addEventListener("change", async (e) => {
      const box = e.target;
      if (!box.checked) {
        state.settings.alertNotify = false;
        saveSettings();
        describeNotifyPermission();
        return;
      }
      if (!("Notification" in window)) {
        box.checked = false;
        describeNotifyPermission();
        return;
      }
      let perm = Notification.permission;
      if (perm === "default") {
        try { perm = await Notification.requestPermission(); } catch (_) { perm = "denied"; }
      }
      state.settings.alertNotify = perm === "granted";
      box.checked = state.settings.alertNotify;
      saveSettings();
      describeNotifyPermission();
    });

    document.getElementById("opt-alexa-mode")?.addEventListener("change", (e) => {
      state.settings.alexaMode = ["all", "alarms", "off"].includes(e.target.value) ? e.target.value : "all";
      saveSettings();
      try { if (window.HOSACEmergency && window.HOSACEmergency.syncPrefs) window.HOSACEmergency.syncPrefs(); } catch (_) {}
    });
    // Round-the-clock watch: passphrase and home.
    const emg = window.HOSACEmergency;
    const homeEl = document.getElementById("opt-watch-home");
    const showWatchHome = async () => {
      if (!homeEl || !emg || !emg.getWatchHome) return;
      const j = await emg.getWatchHome();
      if (!document.body.contains(homeEl)) return;
      if (j.ok && j.home) {
        const km = emg.kmFromHere(j.home.lat, j.home.lon);
        homeEl.textContent = `${j.home.lat.toFixed(3)}, ${j.home.lon.toFixed(3)} · ${km < 1 ? "here" : `${km < 10 ? km.toFixed(1) : Math.round(km)} km from this screen`}`;
      } else {
        homeEl.textContent = j.error === "passphrase" ? "enter the passphrase first" : j.error === "no-passphrase-set" ? "passphrase not set in Cloudflare yet" : "couldn't reach the watch";
      }
    };
    showWatchHome();
    document.getElementById("opt-horizon-key-save")?.addEventListener("click", (e) => {
      e.preventDefault();
      const inp = document.getElementById("opt-horizon-key");
      const v = String(inp && inp.value || "").trim();
      const note = document.getElementById("opt-horizon-key-note");
      if (!v) { if (note) note.textContent = "Type the passphrase first."; return; }
      if (emg && emg.setPassphrase) emg.setPassphrase(v);
      if (inp) { inp.value = ""; inp.placeholder = "•••••• (saved)"; }
      if (note) note.textContent = "Saved. Checking…";
      setTimeout(async () => {
        await showWatchHome();
        const j = emg && emg.getWatchHome ? await emg.getWatchHome() : {};
        if (note) note.textContent = j.ok ? "✓ Saved and accepted by the watch." : j.error === "passphrase" ? "✗ The watch didn't accept it. Check it matches the Cloudflare secret." : j.error === "no-passphrase-set" ? "Saved. The watch has no passphrase set yet." : "Saved, but couldn't reach the watch.";
      }, 300);
    });
    let homeArmed = 0;
    document.getElementById("opt-watch-home-set")?.addEventListener("click", async (e) => {
      e.preventDefault();
      const btn = e.currentTarget;
      const note = document.getElementById("opt-watch-home-note");
      if (Date.now() - homeArmed > 5000) {
        homeArmed = Date.now();
        btn.textContent = "Tap again to confirm";
        setTimeout(() => { if (Date.now() - homeArmed >= 5000) btn.textContent = "Set watch home to this location"; }, 5100);
        return;
      }
      homeArmed = 0;
      btn.textContent = "Set watch home to this location";
      const j = emg && emg.setWatchHome ? await emg.setWatchHome() : { ok: false };
      if (note) note.textContent = j.ok ? "✓ Watch home updated." : `✗ ${j.error === "passphrase" ? "Enter the passphrase first." : j.detail || j.error || "Failed"}`;
      showWatchHome();
    });

    document.getElementById("v2-test-alexa-btn")?.addEventListener("click", async (e) => {
      e.preventDefault();
      const note = document.getElementById("opt-alexa-note");
      if (note) note.textContent = "Sending…";
      const r = typeof window.HOSAC_testAlexa === "function" ? await window.HOSAC_testAlexa() : { ok: false, error: "not loaded" };
      if (note) note.textContent = r.ok ? `✓ Sent via ${r.via}.` : `✗ ${r.detail || r.error || "Failed"}`;
    });

    document.getElementById("v2-test-alert-btn")?.addEventListener("click", () => {
      if (typeof window.testAlertSignal === "function") window.testAlertSignal();
    });

    document.getElementById("v2-force-poll-btn")?.addEventListener("click", () => {
      if (typeof window.fetchFloodAlerts === "function") window.fetchFloodAlerts();
      if (typeof window.fetchMetOfficeAlerts === "function") window.fetchMetOfficeAlerts();
    });

    document.getElementById("v2-reset-all-history-btn")?.addEventListener("click", () => {
      if (typeof window.clearAlertHistory === "function") window.clearAlertHistory("all");
      if (typeof window.clearEmergencyIncidentLog === "function") window.clearEmergencyIncidentLog();
      if (typeof window.clearUavLog === "function") window.clearUavLog();
      if (typeof window.renderAllAlerts === "function") window.renderAllAlerts();
    });
  }

  function renderHealthOverlay(container) {
    const diagRows = Object.entries(state.feeds).map(([name, info]) => {
      return `
        <tr>
          <td><strong>${escapeHtml(name)}</strong></td>
          <td>${escapeHtml((info.status || "cached").toUpperCase())}</td>
          <td>${escapeHtml(info.detail || "—")}</td>
          <td>${escapeHtml(info.updatedAt ? new Date(info.updatedAt).toLocaleTimeString() : "—")}</td>
        </tr>`;
    }).join("");

    const navInfo = {
      userAgent: navigator.userAgent,
      online: navigator.onLine ? "Online" : "Offline",
      viewport: `${window.innerWidth}×${window.innerHeight}`,
      theme: state.nightMode ? "night" : "day"
    };

    container.innerHTML = `
      <div class="v2-overlay-section">
        <h3>Read-Only System &amp; Feed Diagnostics</h3>
        <p><strong>Network:</strong> ${escapeHtml(navInfo.online)} · <strong>Viewport:</strong> ${escapeHtml(navInfo.viewport)} · <strong>Mode:</strong> ${escapeHtml(navInfo.theme)}</p>
        <table class="v2-diag-table">
          <thead>
            <tr><th>Feed</th><th>State</th><th>Status Detail</th><th>Last Update</th></tr>
          </thead>
          <tbody>${diagRows}</tbody>
        </table>
      </div>`;
  }

  function getOverlayTitle(overlayName, category) {
    if (overlayName === "alerts") {
      const cat = String(category || "all").toLowerCase();
      if (cat === "flood") return "Flood Alerts";
      if (cat === "weather") return "Met Office Weather Warnings";
      if (cat === "aircraft") return "Aircraft Emergencies (AC Emg)";
      if (cat === "uav") return "UAV Sightings & Log";
      if (cat === "local") return "Local Ops — Live Alerts";
      if (cat === "emergency") return "Emergency activity · Air, sea & roads";
      return "Alerts & Live Incidents";
    }

    const titles = {
      floods: "Flood Monitoring",
      alerts: "Alerts & Live Incidents",
      transport: "Transport · Ships & Trains",
      location: "Location & GPS",
      settings: "Settings",
      health: "Feed & System Health",
      traffic: "Traffic · Severn crossings & roads"
    };

    return titles[overlayName] || "Horizon";
  }

  function renderOverlay(overlayName, category) {
    const body = document.getElementById("overlay-body");
    const title = document.getElementById("overlay-title");
    if (!body) return;

    const useCategory = category != null ? category : state.activeAlertCategory;
    if (title) title.textContent = getOverlayTitle(overlayName, useCategory);

    // Transport (ships + trains) fills the screen and gets a Back button; the others stay pop-ups.
    const emergencyView = overlayName === "alerts" && String(useCategory || "").toLowerCase() === "emergency";
    const full = overlayName === "transport" || emergencyView || overlayName === "traffic";
    if (!emergencyView && window.HOSACEmergency) window.HOSACEmergency.stop();
    if (overlayName !== "traffic" && window.HOSACTraffic) window.HOSACTraffic.stop();
    const panel = document.getElementById("overlay-panel");
    if (panel) panel.classList.toggle("overlay-panel--map", full);
    document.getElementById("overlay-backdrop")?.classList.toggle("overlay-backdrop--full", full);
    document.getElementById("btn-overlay-back")?.classList.toggle("hidden", !full);
    document.getElementById("btn-close-overlay")?.classList.toggle("hidden", full);
    if (!full && window.HOSACRail) window.HOSACRail.stop();

    if (overlayName === "floods") renderFloodsOverlay(body);
    else if (overlayName === "alerts") renderAlertsOverlay(body, useCategory);
    else if (overlayName === "transport") renderTransportSplit(body);
    else if (overlayName === "location") renderLocationOverlay(body);
    else if (overlayName === "settings") renderSettingsOverlay(body);
    else if (overlayName === "health") renderHealthOverlay(body);
    else if (overlayName === "traffic" && window.HOSACTraffic) window.HOSACTraffic.render(body);
  }

  function rerenderActiveOverlay() {
    if (state.activeOverlay) {
      renderOverlay(state.activeOverlay, state.activeAlertCategory);
    }
  }

  // Called by alerts.js when the set of live alerts changes. Only touches the Alerts window,
  // so an open Settings / Location form is never wiped by a background alert update.
  function rerenderAlertsOverlayIfOpen() {
    if (state.activeOverlay === "alerts") {
      renderOverlay("alerts", state.activeAlertCategory);
    }
  }

  function openOverlay(overlayName, category) {
    state.activeOverlay = overlayName;
    if (category != null) {
      state.activeAlertCategory = String(category).toLowerCase();
    } else if (overlayName === "alerts") {
      state.activeAlertCategory = "all";
    }

    const backdrop = document.getElementById("overlay-backdrop");
    if (backdrop) {
      backdrop.classList.remove("hidden");
      backdrop.removeAttribute("hidden");
      backdrop.hidden = false;
      backdrop.classList.add("is-open");
      backdrop.style.display = "flex";
    }
    renderOverlay(overlayName, state.activeAlertCategory);
  }

  function closeOverlay() {
    // Leaving Transport: stop the departure board refreshing and unload the ship map.
    if (state.activeOverlay === "transport") {
      if (window.HOSACRail) window.HOSACRail.stop();
      if (window.HOSACShips) window.HOSACShips.stop();
      const body = document.getElementById("overlay-body");
      if (body) body.innerHTML = "";
    }
    if (window.HOSACEmergency) window.HOSACEmergency.stop();
    if (window.HOSACTraffic) window.HOSACTraffic.stop();
    state.activeOverlay = null;
    const backdrop = document.getElementById("overlay-backdrop");
    if (backdrop) {
      backdrop.classList.remove("is-open");
      backdrop.classList.add("hidden");
      backdrop.hidden = true;
      backdrop.style.display = "";
    }
  }

  function switchView(viewName) {
    const name = String(viewName || "dashboard").toLowerCase();
    const showHealth = name === "health";
    const dash = document.getElementById("view-dashboard");
    const health = document.getElementById("view-health");

    if (dash) {
      dash.hidden = false;
      dash.classList.toggle("hidden", showHealth);
      dash.classList.toggle("screen--active", !showHealth);
    }
    if (health) {
      health.hidden = false;
      health.classList.toggle("hidden", !showHealth);
      health.classList.toggle("screen--active", showHealth);
    }

    if (showHealth) {
      syncHealthSummary();
      renderHealthGrid();
    } else if (state.settings.autoInvalidateMaps) {
      invalidateAllMaps();
    }
  }

  function isBoardButton(el) {
    // Ignore controls inside the board itself (e.g. its Close button, id "acx-board-close-btn").
    if (!el || el.closest("#overlay-backdrop") || el.closest("#acx-overhead-board")) return false;
    const id = (el.id || "").toLowerCase();
    const action = (el.getAttribute("data-action") || el.getAttribute("data-view") || el.getAttribute("data-target") || "").toLowerCase();
    const label = (el.textContent || "").trim().toLowerCase();
    return id.includes("board") || action === "board" || label === "board";
  }

  function handleDelegatedClick(e) {
    const screenBtn = e.target.closest("[data-switch-screen]");
    if (screenBtn) {
      e.preventDefault();
      e.stopPropagation();
      closeOverlay();
      switchView(screenBtn.getAttribute("data-switch-screen"));
      return;
    }

    const clickedBtn = e.target.closest("button, a, [role='button']");
    if (clickedBtn && isBoardButton(clickedBtn)) {
      const handled = openAircraftBoard();
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
      return;
    }

    const alertCatBtn = e.target.closest("[data-alert-cat]");
    if (alertCatBtn) {
      e.preventDefault();
      e.stopPropagation();
      const cat = (alertCatBtn.getAttribute("data-alert-cat") || "all").toLowerCase();
      openOverlay("alerts", cat);
      return;
    }

    if (e.target.closest("[data-open-trains]")) {
      e.preventDefault();
      e.stopPropagation();
      openTrainMap();
      return;
    }

    const overlayTrigger = e.target.closest("[data-open-overlay], [data-overlay]");
    if (overlayTrigger) {
      e.preventDefault();
      e.stopPropagation();
      const target =
        overlayTrigger.getAttribute("data-open-overlay") ||
        overlayTrigger.getAttribute("data-overlay");
      if (target) {
        if (target === "settings") {
          openOverlay("settings");
        } else if (target === "health") {
          openOverlay("health");
        } else {
          openOverlay(target, target === "alerts" ? "all" : undefined);
        }
      }
    }
  }

  function refreshAllFeeds() {
    if (typeof window.requestLocation === "function") window.requestLocation(true);
    if (typeof window.loadAircraft === "function") window.loadAircraft();
    if (typeof window.fetchFloodAlerts === "function") window.fetchFloodAlerts();
    if (typeof window.fetchMetOfficeAlerts === "function") window.fetchMetOfficeAlerts();
    window.dispatchEvent(new CustomEvent("hosac:refresh-all"));
    setTimeout(() => {
      if (isHealthScreenVisible()) renderHealthGrid();
    }, 1200);
  }

  function bindShellEvents() {
    applyDayNightAircraftRadius(themeIsNight());
    syncTrackingRadiusGlobals();
    document.addEventListener("click", handleDelegatedClick, true);
    // night-mode.js writes "NIGHT SKY" into the header pill when the theme flips; put an active alert back.
    window.addEventListener("hosac:sky-mode-changed", () => setTimeout(syncOpStatusPill, 0));

    document.getElementById("btn-close-overlay")?.addEventListener("click", closeOverlay);
    document.getElementById("btn-overlay-back")?.addEventListener("click", closeOverlay);
    document.getElementById("overlay-backdrop")?.addEventListener("click", (e) => {
      if (e.target.id === "overlay-backdrop") closeOverlay();
    });
    document.getElementById("btn-health-refresh-all")?.addEventListener("click", refreshAllFeeds);

    state.nightMode = themeIsNight();
    window.addEventListener("hosac:sky-mode-changed", (e) => {
      state.nightMode = Boolean(e && e.detail ? e.detail.isNight : themeIsNight());
      if (applyDayNightAircraftRadius(state.nightMode)) {
        syncTrackingRadiusGlobals();
        if (state.activeOverlay === "settings") rerenderActiveOverlay();
      }
      invalidateAllMaps();
      syncHealthUI();
    });

    // alerts.js only writes the count into #nav-alert-count; the badge starts with the .hidden class,
    // so show it whenever the count is above zero.
    const alertBadge = document.getElementById("nav-alert-count");
    if (alertBadge) {
      const syncBadge = () => alertBadge.classList.toggle("hidden", !(Number(alertBadge.textContent) > 0));
      syncBadge();
      if (typeof MutationObserver !== "undefined") {
        new MutationObserver(syncBadge).observe(alertBadge, { childList: true, characterData: true, subtree: true });
      }
    }

    document.body.classList.toggle("v2-compact-cards", state.settings.compactCards);
    document.body.classList.toggle("v2-hide-stale", !state.settings.showStaleBadges);
    syncHealthUI();
  }

  window.HOSAC_V2 = Object.assign({}, window.HOSAC_V2 || {}, {
    updateFeedHealth,
    setNightMode,
    openOverlay,
    closeOverlay,
    rerenderActiveOverlay,
    rerenderAlertsOverlayIfOpen,
    setAlertStatus,
    getAlertPrefs: () => ({
      sound: state.settings.alertSound !== false,
      notify: Boolean(state.settings.alertNotify),
      uavAlarmKm: (Number(state.settings.uavAlarmMi) || 30) * 1.609344,
      alexaMode: state.settings.alexaMode || "all"
    }),
    switchView,
    invalidateAllMaps,
    pruneTopHeaderButtons,
    openAircraftBoard,
    renderHealthScreen: renderHealthGrid,
    refreshAllFeeds,
    aircraftTrackingRadiusKm: state.settings.aircraftTrackingRadiusKm,
    circleRadiusKm: state.settings.aircraftTrackingRadiusKm,
    floodRadiusKm: state.settings.floodRadiusKm,
    weatherWarningRadiusKm: state.settings.weatherWarningRadiusKm,
    formatRadiusSummary,
    getFeedHealth: () => Object.assign({}, state.feeds)
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindShellEvents);
  } else {
    bindShellEvents();
  }
})();