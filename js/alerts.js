(function () {
  "use strict";

  const MET_OFFICE_WORKER_URL = "https://hosac-metoffice-warnings.andrew-froggatt01.workers.dev";
  const ALERT_HISTORY_KEY = "hosac_alert_history_v1";
  const UAV_LOG_KEY = "hosac_uav_sightings_v1";
  const EMERGENCY_INCIDENTS_KEY = "hosac_emergency_incidents_v1";
  const LAST_COORDS_KEY = "hosac_last_known_coords_v1";
  const MET_HISTORY_PURGED_KEY = "hosac_met_history_purged_v1";
  const ALERT_POLL_MS = 60 * 1000;

  // Default radii in km around active GPS location (overridden dynamically by HOSAC_V2 settings)
  const DEFAULT_FLOOD_RADIUS_KM = 12;
  const DEFAULT_CIRCLE_RADIUS_KM = 80;
  const DEFAULT_WEATHER_WARNING_RADIUS_KM = 30;

  const EMERGENCY_SQUAWKS = {
    "7700": "General Emergency (7700)",
    "7600": "Radio / Comms Failure (7600)",
    "7500": "Unlawful Interference (7500)",
    "7400": "Unmanned Aircraft Lost Link (7400)"
  };

  let floodAlerts = [];
  let metOfficeAlerts = [];
  let aircraftAlerts = [];
  let uavAlerts = [];
  let alertPollTimer = null;
  let lastAlertSig = "";

  function setText(id, val) {
    const el = document.getElementById(id);
    if (el && val != null) {
      el.textContent = String(val);
    }
  }

  function saveLastKnownCoords(lat, lon, name) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    try {
      localStorage.setItem(
        LAST_COORDS_KEY,
        JSON.stringify({ lat, lon, name: name || "", updatedAt: Date.now() })
      );
    } catch (_) {}
  }

  function loadLastKnownCoords() {
    try {
      const raw = localStorage.getItem(LAST_COORDS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (Number.isFinite(Number(parsed?.lat)) && Number.isFinite(Number(parsed?.lon))) {
        return {
          lat: Number(parsed.lat),
          lon: Number(parsed.lon),
          name: String(parsed.name || "")
        };
      }
    } catch (_) {}
    return null;
  }

  function getFloodRadiusKm() {
    const candidates = [
      window.HOSAC_V2 && window.HOSAC_V2.floodRadiusKm,
      window.floodRadiusKm
    ];
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return DEFAULT_FLOOD_RADIUS_KM;
  }

  // The emergency circle follows the aircraft tracking range, so alerts and the aircraft cards agree.
  function getCircleRadiusKm() {
    const candidates = [
      window.HOSAC_V2 && window.HOSAC_V2.aircraftTrackingRadiusKm,
      window.aircraftTrackingRadiusKm,
      window.HOSAC_V2 && window.HOSAC_V2.circleRadiusKm,
      window.aircraftRangeKm,
      window.radarRangeKm
    ];
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return DEFAULT_CIRCLE_RADIUS_KM;
  }

  function getWeatherWarningRadiusKm() {
    const candidates = [
      window.HOSAC_V2 && window.HOSAC_V2.weatherWarningRadiusKm,
      window.weatherWarningRadiusKm
    ];
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return DEFAULT_WEATHER_WARNING_RADIUS_KM;
  }

  function getActiveCoords() {
    if (
      window.currentLocation &&
      Number.isFinite(Number(window.currentLocation.lat)) &&
      Number.isFinite(Number(window.currentLocation.lon))
    ) {
      const lat = Number(window.currentLocation.lat);
      const lon = Number(window.currentLocation.lon);
      saveLastKnownCoords(lat, lon, window.currentLocation.name || "");
      return { lat, lon, hasLiveFix: true };
    }

    let lat = typeof window.currentLat !== "undefined" ? Number(window.currentLat) : NaN;
    let lon = typeof window.currentLon !== "undefined" ? Number(window.currentLon) : NaN;

    try {
      if (!Number.isFinite(lat) && typeof currentLat !== "undefined") lat = Number(currentLat);
      if (!Number.isFinite(lon) && typeof currentLon !== "undefined") lon = Number(currentLon);
    } catch (_) {}

    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      saveLastKnownCoords(lat, lon, "");
      return { lat, lon, hasLiveFix: true };
    }

    const cached = loadLastKnownCoords();
    if (cached) {
      return { lat: cached.lat, lon: cached.lon, hasLiveFix: false };
    }

    return { lat: 51.725, lon: -2.533, hasLiveFix: false };
  }

  function getLocationLabel() {
    const locObj = window.currentLocation && typeof window.currentLocation === "object"
      ? window.currentLocation
      : null;

    const cached = loadLastKnownCoords();
    const candidates = [
      locObj && locObj.name,
      locObj && locObj.label,
      locObj && locObj.town,
      locObj && locObj.locality,
      window.currentLocationName,
      document.getElementById("hdr-location-name")?.textContent,
      cached && cached.name
    ];

    for (const c of candidates) {
      const cleaned = String(c || "").trim();
      if (cleaned && !/^(unknown|loading|locating|gps)/i.test(cleaned)) {
        return cleaned;
      }
    }

    const { lat, lon } = getActiveCoords();
    return `${lat.toFixed(2)}, ${lon.toFixed(2)}`;
  }

  function buildIncidentSummary(headline, furtherDetails, whatToExpect) {
    const h = String(headline || "").trim();
    if (h) return h;

    const details = String(furtherDetails || "").trim();
    if (details) {
      const firstSentence = details.split(/(?<=[.!?])\s+/)[0];
      return firstSentence.length > 180 ? `${firstSentence.slice(0, 177).trim()}…` : firstSentence;
    }

    if (Array.isArray(whatToExpect) && whatToExpect.length) {
      const firstExpect = String(whatToExpect[0] || "").trim();
      return firstExpect.length > 180 ? `${firstExpect.slice(0, 177).trim()}…` : firstExpect;
    }

    return "";
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function formatRange(lat1, lon1, lat2, lon2) {
    const nLat = Number(lat2);
    const nLon = Number(lon2);
    if (!Number.isFinite(nLat) || !Number.isFinite(nLon)) {
      return { km: null, text: "Range N/A" };
    }
    const km = haversineKm(lat1, lon1, nLat, nLon);
    const mi = km * 0.621371;
    return { km, text: `${km.toFixed(1)} km (${mi.toFixed(1)} mi)` };
  }

  function loadAlertHistoryRaw() {
    try {
      const raw = localStorage.getItem(ALERT_HISTORY_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function saveAlertHistoryRaw(list) {
    try {
      localStorage.setItem(ALERT_HISTORY_KEY, JSON.stringify(list.slice(0, 150)));
    } catch (_) {}
  }

  function purgeInitialMetHistoryOnce() {
    try {
      if (localStorage.getItem(MET_HISTORY_PURGED_KEY) === "1") return;
      const current = loadAlertHistoryRaw();
      const filtered = current.filter((item) => {
        const cat = String(item.category || "").toLowerCase();
        return !cat.includes("met") && !cat.includes("weather");
      });
      saveAlertHistoryRaw(filtered);
      localStorage.setItem(MET_HISTORY_PURGED_KEY, "1");
    } catch (_) {}
  }

  function getAlertHistory() {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    return loadAlertHistoryRaw().filter((item) => {
      const ts = new Date(item.timestamp || 0).getTime();
      return !Number.isFinite(ts) || ts >= cutoff;
    });
  }

  function syncAlertHistory(newItems) {
    const existing = getAlertHistory();
    const seen = new Set(existing.map((x) => x.id));
    const merged = existing.slice();

    for (const item of newItems || []) {
      const id = item.id || `${item.category}-${item.title}`;
      if (!seen.has(id)) {
        seen.add(id);
        merged.unshift({
          id,
          category: item.category || "Alert",
          title: item.title || "Alert",
          summary: item.summary || "",
          timestamp: item.timestamp || new Date().toISOString()
        });
      }
    }

    saveAlertHistoryRaw(merged);
    window.alertHistory = merged;
    return merged;
  }

  // History entries for alerts that are still live are kept out after a clear, until they end;
  // otherwise they'd be re-added on the next update and the clear would seem not to work.
  const historySuppressed = new Set();
  function historyCatMatches(cat, hCatRaw) {
    const hCat = String(hCatRaw || "").toLowerCase();
    if (cat === "all") return true;
    if (cat === "flood") return hCat.includes("flood");
    if (cat === "weather") return hCat.includes("met") || hCat.includes("weather");
    if (cat === "aircraft") return hCat.includes("aircraft");
    if (cat === "uav") return hCat.includes("uav");
    return false;
  }

  function clearAlertHistory(category) {
    const cat = String(category || "all").toLowerCase();
    const current = loadAlertHistoryRaw();

    buildHistoryCandidates().forEach((c) => { if (historyCatMatches(cat, c.category)) historySuppressed.add(c.id); });
    const remaining = current.filter((h) => !historyCatMatches(cat, h.category));

    saveAlertHistoryRaw(remaining);
    window.alertHistory = remaining;

    if (cat === "aircraft" || cat === "all") {
      markAllEmergencyIncidentsReviewed();
    }

    renderAllAlerts();
    if (window.HOSAC_V2 && typeof window.HOSAC_V2.rerenderActiveOverlay === "function") {
      window.HOSAC_V2.rerenderActiveOverlay();
    }
  }

  function loadEmergencyIncidents() {
    try {
      const raw = localStorage.getItem(EMERGENCY_INCIDENTS_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function saveEmergencyIncidents(list) {
    try {
      localStorage.setItem(EMERGENCY_INCIDENTS_KEY, JSON.stringify(list.slice(0, EMERGENCY_MAX_INCIDENTS)));
    } catch (_) {}
    window.emergencyIncidentsLog = list;
  }

  // Emergency incidents keep a track: a point every 10 s (sooner if the squawk changes), up to
  // 3 hours, so the whole incident can be replayed. Each new incident is followed by its ICAO hex
  // until it is over (see followEmergencyAircraft).
  const EMERGENCY_SAMPLE_MS = 10 * 1000;
  const EMERGENCY_MAX_POINTS = 1080;
  const EMERGENCY_MAX_INCIDENTS = 20;

  function makeTrackPoint(src, nowMs) {
    const lat = Number(src.lat), lon = Number(src.lon);
    const alt = src.alt ?? src.alt_baro ?? src.alt_geom ?? null;
    return {
      timestamp: new Date(nowMs).toISOString(),
      lat: Number.isFinite(lat) ? Math.round(lat * 1e5) / 1e5 : null,
      lon: Number.isFinite(lon) ? Math.round(lon * 1e5) / 1e5 : null,
      alt: alt === "ground" ? 0 : (alt != null && Number.isFinite(Number(alt)) ? Math.round(Number(alt)) : null),
      speed: Number.isFinite(Number(src.gs ?? src.speed)) ? Math.round(Number(src.gs ?? src.speed)) : null,
      heading: Number.isFinite(Number(src.track ?? src.heading)) ? Math.round(Number(src.track ?? src.heading)) : null,
      squawk: String(src.squawk ?? "").trim() || null
    };
  }

  function appendTrackPoint(points, point, nowMs) {
    const out = Array.isArray(points) ? points.slice() : [];
    const last = out[out.length - 1];
    const lastT = last ? Date.parse(last.timestamp) : 0;
    if (!last || !Number.isFinite(lastT) || nowMs - lastT >= EMERGENCY_SAMPLE_MS || (last.squawk || null) !== point.squawk) out.push(point);
    return out.slice(-EMERGENCY_MAX_POINTS);
  }

  function recordEmergencyPoint(entry, statusOverride) {
    const list = loadEmergencyIncidents();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const normCallsign = String(entry.callsign || "").trim().toUpperCase();
    const normHex = String(entry.hex || "").trim().toUpperCase();
    const incidentId = `${normCallsign || normHex || "AC"}-${entry.squawk || "EMG"}`;

    let idx = list.findIndex((item) => item.id === incidentId);
    if (idx < 0 && normCallsign) {
      idx = list.findIndex((item) => String(item.callsign || "").toUpperCase() === normCallsign && item.squawk === entry.squawk);
    }

    const point = makeTrackPoint(entry, nowMs);

    if (idx >= 0) {
      const existing = list[idx];
      // Squawking an emergency again after its incident had finished: follow it again.
      const reopen = !existing.following && existing.trackState && existing.trackState !== "tracking" && normHex;
      list[idx] = Object.assign({}, existing, {
        callsign: entry.callsign || existing.callsign,
        hex: entry.hex || existing.hex,
        squawk: entry.squawk || existing.squawk,
        squawkLabel: entry.squawkLabel || existing.squawkLabel,
        lastSeen: nowIso,
        trackLastSeen: nowIso,
        lastRange: entry.range || existing.lastRange,
        lastAlt: entry.alt != null ? entry.alt : existing.lastAlt,
        status: statusOverride || existing.status || "active",
        squawkEndedAt: null,
        reviewed: existing.status === statusOverride ? existing.reviewed : false,
        points: appendTrackPoint(existing.points, point, nowMs)
      }, reopen ? { following: true, trackState: "tracking", endReason: null, endedAt: null } : {});
      const updated = list.splice(idx, 1)[0];
      list.unshift(updated);
    } else {
      // A new squawk from an aircraft already being followed replaces the older incident's tracking.
      if (normHex) {
        list.forEach((item, i) => {
          if (item.following && String(item.hex || "").toUpperCase() === normHex) {
            list[i] = Object.assign({}, item, { following: false, trackState: "ended", endReason: `Changed to squawk ${entry.squawk}`, endedAt: nowIso });
          }
        });
      }
      list.unshift({
        id: incidentId,
        callsign: entry.callsign || incidentId,
        hex: entry.hex || "",
        squawk: entry.squawk || "7700",
        squawkLabel: entry.squawkLabel || EMERGENCY_SQUAWKS[entry.squawk] || "Aircraft Emergency",
        firstSeen: nowIso,
        lastSeen: nowIso,
        trackLastSeen: nowIso,
        lastRange: entry.range || "Range N/A",
        lastAlt: entry.alt != null ? entry.alt : null,
        status: statusOverride || "active",
        reviewed: false,
        following: Boolean(normHex),
        trackState: normHex ? "tracking" : null,
        points: [point]
      });
    }

    saveEmergencyIncidents(list);
  }

  /* Follow each emergency aircraft until the incident is over, wherever it goes: from the normal
     feed while it's nearby, otherwise by asking the aircraft worker for that one aircraft (every
     15 s). Finishes when it lands, when it's been out of coverage for 10 minutes, 2 hours after its
     squawk went back to normal, or after 6 hours at most. */
  const AIRCRAFT_WORKER_URL = "https://aircraft.andrew-froggatt01.workers.dev";
  const FOLLOW_POLL_MS = 15 * 1000;
  const FOLLOW_LOST_MS = 10 * 60 * 1000;
  const FOLLOW_AFTER_SQUAWK_MS = 2 * 3600 * 1000;
  const FOLLOW_MAX_MS = 6 * 3600 * 1000;
  const followPolledAt = new Map(); // hex -> last worker request (ms)

  function isOnGround(ac) {
    if (ac.alt_baro === "ground" || ac.ground === true) return true;
    const alt = Number(ac.alt_baro ?? ac.alt_geom);
    const gs = Number(ac.gs);
    return Number.isFinite(alt) && alt < 400 && Number.isFinite(gs) && gs < 30;
  }

  function updateIncident(id, fn) {
    const list = loadEmergencyIncidents();
    const idx = list.findIndex((x) => x.id === id);
    if (idx < 0 || !list[idx].following) return;
    const next = fn(Object.assign({}, list[idx]));
    if (!next) return;
    list[idx] = next;
    saveEmergencyIncidents(list);
  }

  function finishFollow(inc, state, reason) {
    return Object.assign(inc, { following: false, trackState: state, endReason: reason, endedAt: new Date().toISOString() });
  }

  function followUpdate(id, ac, nowMs) {
    updateIncident(id, (inc) => {
      const sq = String(ac.squawk ?? "").trim();
      const emergencyNow = Object.prototype.hasOwnProperty.call(EMERGENCY_SQUAWKS, sq);
      const nowIso = new Date(nowMs).toISOString();
      const { lat, lon } = getActiveCoords();
      inc.points = appendTrackPoint(inc.points, makeTrackPoint(ac, nowMs), nowMs);
      inc.trackLastSeen = nowIso;
      inc.lastSeen = nowIso;
      inc.lastRange = formatRange(lat, lon, ac.lat, ac.lon).text;
      const alt = ac.alt_baro ?? ac.alt_geom;
      if (alt != null) inc.lastAlt = alt;
      inc.currentSquawk = sq || null;
      if (emergencyNow) inc.squawkEndedAt = null;
      else if (!inc.squawkEndedAt) inc.squawkEndedAt = nowIso;
      if (isOnGround(ac)) return finishFollow(inc, "landed", "Landed");
      if (inc.squawkEndedAt && nowMs - Date.parse(inc.squawkEndedAt) > FOLLOW_AFTER_SQUAWK_MS) return finishFollow(inc, "ended", "Squawk back to normal for 2 hours");
      if (nowMs - Date.parse(inc.firstSeen) > FOLLOW_MAX_MS) return finishFollow(inc, "ended", "Followed for 6 hours");
      return inc;
    });
  }

  function followMissing(id, nowMs) {
    updateIncident(id, (inc) => {
      const last = Date.parse(inc.trackLastSeen || inc.lastSeen);
      if (Number.isFinite(last) && nowMs - last > FOLLOW_LOST_MS) {
        const pts = inc.points || [];
        const lastPt = pts[pts.length - 1];
        const low = lastPt && Number.isFinite(Number(lastPt.alt)) && Number(lastPt.alt) < 1500;
        return finishFollow(inc, "lost", low ? "Lost from coverage at low level (probably landed)" : "Lost from coverage");
      }
      return null;
    });
  }

  function followEmergencyAircraft(list) {
    const tracking = loadEmergencyIncidents().filter((i) => i.following && i.hex);
    if (!tracking.length) return;
    const byHex = new Map();
    list.forEach((a) => { if (a && a.hex) byHex.set(String(a.hex).toLowerCase(), a); });
    const now = Date.now();
    tracking.forEach((inc) => {
      const hex = String(inc.hex).toLowerCase();
      const ac = byHex.get(hex);
      if (ac && Number.isFinite(Number(ac.lat)) && Number.isFinite(Number(ac.lon))) {
        followUpdate(inc.id, ac, now);
        return;
      }
      if (now - (followPolledAt.get(hex) || 0) < FOLLOW_POLL_MS) { followMissing(inc.id, now); return; }
      followPolledAt.set(hex, now);
      fetch(`${AIRCRAFT_WORKER_URL}/hex/${encodeURIComponent(hex)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          const a = j && Array.isArray(j.ac) ? j.ac[0] : null;
          if (a && Number.isFinite(Number(a.lat)) && Number.isFinite(Number(a.lon))) followUpdate(inc.id, a, Date.now());
          else followMissing(inc.id, Date.now());
        })
        .catch(() => followMissing(inc.id, Date.now()));
    });
  }

  function markEmergencyIncidentReviewed(incidentId) {
    const list = loadEmergencyIncidents().map((item) =>
      item.id === incidentId ? Object.assign({}, item, { reviewed: true }) : item
    );
    saveEmergencyIncidents(list);
    renderAllAlerts();
    if (window.HOSAC_V2 && typeof window.HOSAC_V2.rerenderActiveOverlay === "function") {
      window.HOSAC_V2.rerenderActiveOverlay();
    }
  }

  function markAllEmergencyIncidentsReviewed() {
    const list = loadEmergencyIncidents().map((item) => Object.assign({}, item, { reviewed: true }));
    saveEmergencyIncidents(list);
  }

  function clearEmergencyIncidentLog() {
    saveEmergencyIncidents([]);
    renderAllAlerts();
    if (window.HOSAC_V2 && typeof window.HOSAC_V2.rerenderActiveOverlay === "function") {
      window.HOSAC_V2.rerenderActiveOverlay();
    }
  }

  function loadUavLog() {
    try {
      const raw = localStorage.getItem(UAV_LOG_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  // UAV log: one record per UAV with when it was seen, how close and how high it came, and its
  // track (sampled every 15 s or 50 m) so it can be replayed on a map.
  const UAV_NEW_VISIT_MS = 10 * 60 * 1000;   // away longer than this = a new visit
  const UAV_MAX_POINTS = 400;
  const UAV_MAX_RECORDS = 30;
  const uavLogSuppressed = new Set();        // cleared while still in range: don't re-log until it goes
  const uavIdOf = (u) => String(u.hex || u.callsign || "UAV").trim().toUpperCase();

  function recordUavSightings(entries) {
    if (!Array.isArray(entries) || !entries.length) return loadUavLog();
    const current = loadUavLog();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const home = getActiveCoords();

    for (const u of entries) {
      const id = uavIdOf(u);
      if (uavLogSuppressed.has(id)) continue;
      const idx = current.findIndex((item) => String(item.id).toUpperCase() === id);
      const prev = idx >= 0 ? current[idx] : null;
      const legacy = prev && !prev.firstSeen; // older records counted every update as a "sighting"
      const prevLast = prev ? new Date(prev.lastSeen).getTime() : 0;
      const newVisit = !prev || !Number.isFinite(prevLast) || now - prevLast > UAV_NEW_VISIT_MS;
      const points = prev && Array.isArray(prev.points) ? prev.points.slice() : [];
      const lat = Number(u.lat), lon = Number(u.lon);
      const altFt = Number.isFinite(Number(u.alt)) ? Math.round(Number(u.alt)) : null;
      let km = null;
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        const last = points[points.length - 1];
        if (!last || now - last[0] > 15000 || haversineKm(last[1], last[2], lat, lon) > 0.05) {
          points.push([now, Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5, altFt,
            Number.isFinite(Number(u.gs)) ? Math.round(Number(u.gs)) : null,
            Number.isFinite(Number(u.track)) ? Math.round(Number(u.track)) : null]);
        }
        if (Number.isFinite(home.lat) && Number.isFinite(home.lon)) km = haversineKm(home.lat, home.lon, lat, lon);
      }
      const record = {
        id,
        callsign: u.callsign || id,
        hex: u.hex || "",
        type: u.desc || (prev && prev.type) || "",
        range: u.range || "Range N/A",
        alt: altFt != null ? `${altFt} ft` : "Alt N/A",
        firstSeen: (prev && !legacy && prev.firstSeen) || (prev && prev.lastSeen) || nowIso,
        lastSeen: nowIso,
        sightings: legacy ? 1 : newVisit ? ((prev && prev.sightings) || 0) + 1 : prev.sightings || 1,
        closestKm: km == null ? (prev && !legacy ? prev.closestKm : null) : Math.min(km, prev && prev.closestKm != null ? prev.closestKm : Infinity),
        maxAltFt: altFt == null ? (prev && !legacy ? prev.maxAltFt : null) : Math.max(altFt, prev && prev.maxAltFt != null ? prev.maxAltFt : -Infinity),
        home: (prev && prev.home) || (Number.isFinite(home.lat) ? { lat: home.lat, lon: home.lon } : null),
        points: points.slice(-UAV_MAX_POINTS)
      };
      if (idx >= 0) current.splice(idx, 1);
      current.unshift(record);
    }

    const trimmed = current.slice(0, UAV_MAX_RECORDS);
    try {
      localStorage.setItem(UAV_LOG_KEY, JSON.stringify(trimmed));
    } catch (_) {}
    window.uavSightingsLog = trimmed;
    return trimmed;
  }

  // Clear the UAV log (and its 24-hour history). A UAV still in range stays out of the log until
  // it has gone, otherwise it would reappear the moment the log was cleared.
  function clearUavLog() {
    uavAlerts.forEach((u) => uavLogSuppressed.add(uavIdOf(u)));
    try { localStorage.removeItem(UAV_LOG_KEY); } catch (_) {}
    window.uavSightingsLog = [];
    clearAlertHistory("uav");
  }

  function pointInRing(lon, lat, ring) {
    if (!Array.isArray(ring) || ring.length < 3) return false;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = Number(ring[i][0]);
      const yi = Number(ring[i][1]);
      const xj = Number(ring[j][0]);
      const yj = Number(ring[j][1]);
      if (![xi, yi, xj, yj].every(Number.isFinite)) continue;
      const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  // Shortest distance (km) from a point to the edges of a Polygon / MultiPolygon.
  function pointSegmentDistKm(lat, lon, lat1, lon1, lat2, lon2) {
    const kx = 111.32 * Math.cos((lat * Math.PI) / 180);
    const ky = 110.574;
    const ax = (lon1 - lon) * kx;
    const ay = (lat1 - lat) * ky;
    const bx = (lon2 - lon) * kx;
    const by = (lat2 - lat) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? (-ax * dx - ay * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    return Math.sqrt(cx * cx + cy * cy);
  }

  function geometryDistanceKm(geom, lat, lon) {
    if (!geom || typeof geom !== "object") return null;
    const rings = [];
    if (geom.type === "Polygon" && Array.isArray(geom.coordinates)) {
      geom.coordinates.forEach((r) => rings.push(r));
    } else if (geom.type === "MultiPolygon" && Array.isArray(geom.coordinates)) {
      geom.coordinates.forEach((poly) => Array.isArray(poly) && poly.forEach((r) => rings.push(r)));
    } else {
      return null;
    }
    let best = Infinity;
    rings.forEach((ring) => {
      if (!Array.isArray(ring)) return;
      for (let i = 1; i < ring.length; i++) {
        const lon1 = Number(ring[i - 1][0]);
        const lat1 = Number(ring[i - 1][1]);
        const lon2 = Number(ring[i][0]);
        const lat2 = Number(ring[i][1]);
        if (![lon1, lat1, lon2, lat2].every(Number.isFinite)) continue;
        const d = pointSegmentDistKm(lat, lon, lat1, lon1, lat2, lon2);
        if (d < best) best = d;
      }
    });
    return Number.isFinite(best) ? best : null;
  }

  function geometryContainsPoint(geom, lat, lon) {
    if (!geom || typeof geom !== "object") return null;
    if (geom.type === "Polygon" && Array.isArray(geom.coordinates) && geom.coordinates.length) {
      const inOuter = pointInRing(lon, lat, geom.coordinates[0]);
      if (!inOuter) return false;
      for (let h = 1; h < geom.coordinates.length; h++) {
        if (pointInRing(lon, lat, geom.coordinates[h])) return false;
      }
      return true;
    }
    if (geom.type === "MultiPolygon" && Array.isArray(geom.coordinates)) {
      return geom.coordinates.some((poly) =>
        geometryContainsPoint({ type: "Polygon", coordinates: poly }, lat, lon)
      );
    }
    return null;
  }

  function extractAreaNames(val) {
    if (!val) return "";
    if (typeof val === "string") return val;
    if (Array.isArray(val)) {
      return val
        .map((item) => {
          if (typeof item === "string") return item;
          if (item && typeof item === "object") {
            return item.name || item.title || item.areaName || item.region || item.label || item.adminArea || "";
          }
          return "";
        })
        .filter(Boolean)
        .join(", ");
    }
    if (typeof val === "object") {
      return val.name || val.title || val.areaName || val.region || "";
    }
    return "";
  }

  function normalizeMetWarning(raw, useLat, useLon) {
    const base = raw && typeof raw === "object" ? raw : {};
    const p1 = base.properties && typeof base.properties === "object" ? base.properties : base;
    const p = p1.properties && typeof p1.properties === "object" ? p1.properties : p1;
    const geom = base.geometry || p1.geometry || p.geometry || null;

    const typesList = Array.isArray(p.weatherType)
      ? p.weatherType
      : (p.weatherType ? [p.weatherType] : []);
    const typeLabel = typesList.map((t) => String(t).trim()).filter(Boolean).join(", ");

    const headline = String(p.warningHeadline || p.headline || p.title || "").trim();
    const candidateTitle =
      headline ||
      typeLabel ||
      p.event ||
      p.warningType ||
      p.phenomenon ||
      p.what ||
      p.type ||
      "";

    const levelStr = String(p.warningLevel || p.severity || p.level || "").trim();
    const likelihoodStr = p.warningLikelihood != null ? `Likelihood ${p.warningLikelihood}` : "";
    const severity = [levelStr, likelihoodStr].filter(Boolean).join(" · ");

    const areas =
      extractAreaNames(p.affectedAreas) ||
      extractAreaNames(p.areas) ||
      extractAreaNames(p.area) ||
      extractAreaNames(p.areaDesc) ||
      extractAreaNames(p.regions) ||
      extractAreaNames(p.region) ||
      extractAreaNames(p.affectedRegions) ||
      "";

    const validFrom = p.validFromDate || p.onset || p.from || p.validFrom || p.startTime || "";
    const expires = p.validToDate || p.expires || p.to || p.validTo || p.endTime || "";

    const whatToExpect = Array.isArray(p.whatToExpect)
      ? p.whatToExpect.map((x) => String(x).trim()).filter(Boolean)
      : [];
    const whatShouldIDo = String(p.whatShouldIDo || "").trim();
    const furtherDetails = String(p.warningFurtherDetails || p.description || p.summary || p.details || "").trim();

    const summary = buildIncidentSummary(headline, furtherDetails, whatToExpect);

    const expectList = whatToExpect.map((x) => `• ${x}`).join("\n");
    const descriptionParts = [
      furtherDetails,
      expectList ? `What should I expect?\n${expectList}` : "",
      whatShouldIDo ? `What should I do?\n${whatShouldIDo}` : ""
    ].filter(Boolean);

    const description = descriptionParts.join("\n\n");

    const rawLat = p.lat ?? p1.lat ?? base.lat;
    const rawLon = p.lon ?? p.lng ?? p1.lon ?? p1.lng ?? base.lon ?? base.lng;
    const rawRad = p.radiusKm ?? p1.radiusKm ?? base.radiusKm;

    let lat = Number.isFinite(Number(rawLat)) ? Number(rawLat) : null;
    let lon = Number.isFinite(Number(rawLon)) ? Number(rawLon) : null;

    if ((lat == null || lon == null) && geom && geom.type === "Point" && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
      lon = Number(geom.coordinates[0]);
      lat = Number(geom.coordinates[1]);
    }

    let relevance = "Unmapped (no GPS geometry in feature)";
    let matchesGps = true;

    const weatherRadiusKm = getWeatherWarningRadiusKm();
    const polyHit = geometryContainsPoint(geom, useLat, useLon);
    if (polyHit === true) {
      matchesGps = true;
      relevance = "Inside warning area";
    } else if (polyHit === false) {
      const edgeKm = geometryDistanceKm(geom, useLat, useLon);
      if (edgeKm != null && edgeKm <= weatherRadiusKm) {
        matchesGps = true;
        relevance = `${edgeKm.toFixed(0)} km from warning area (within ${weatherRadiusKm} km radius)`;
      } else {
        matchesGps = false;
        relevance = edgeKm != null
          ? `${edgeKm.toFixed(0)} km from warning area (outside ${weatherRadiusKm} km radius)`
          : "Outside warning area";
      }
    } else if (lat != null && lon != null && Number.isFinite(lat) && Number.isFinite(lon)) {
      const distKm = haversineKm(useLat, useLon, lat, lon);
      const warnRadius = Number.isFinite(Number(rawRad)) ? Number(rawRad) : 0;
      matchesGps = distKm <= warnRadius + weatherRadiusKm;
      relevance = `${distKm.toFixed(0)} km from location (${matchesGps ? "in range" : "out of range"})`;
    }

    const title = String(candidateTitle || "").trim() || (levelStr ? `${levelStr} Weather Warning` : "Met Office Weather Warning");

    return {
      id: p.warningId || base.id || `${title}-${validFrom}-${expires}`,
      title,
      headline,
      summary,
      weatherType: typeLabel,
      severity,
      areas: String(areas || ""),
      validFrom: String(validFrom || ""),
      expires: String(expires || ""),
      whatToExpect,
      whatShouldIDo,
      furtherDetails,
      description,
      relevance,
      matchesGps,
      inside: polyHit === true,
      level: /red/i.test(levelStr) ? "red" : /amber/i.test(levelStr) ? "amber" : /yellow/i.test(levelStr) ? "yellow" : ""
    };
  }

  function updateCategoryButtonStyles(acCount, wxCount, floodCount, uavCount) {
    const incidents = loadEmergencyIncidents();
    const hasUnreviewedEmergency = incidents.some((inc) => !inc.reviewed);

    const applyAlertState = (selector, stateType) => {
      document.querySelectorAll(selector).forEach((btn) => {
        btn.classList.remove("is-alert-active", "is-alert-logged");
        if (stateType === "active") {
          btn.classList.add("is-alert-active");
          btn.style.backgroundColor = "#991b1b";
          btn.style.borderColor = "#ef4444";
          btn.style.color = "#ffffff";
          btn.style.boxShadow = "0 0 10px #ef4444";
        } else if (stateType === "logged") {
          btn.classList.add("is-alert-logged");
          btn.style.backgroundColor = "#b45309";
          btn.style.borderColor = "#f59e0b";
          btn.style.color = "#ffffff";
          btn.style.boxShadow = "0 0 8px #f59e0b";
        } else {
          btn.style.backgroundColor = "";
          btn.style.borderColor = "";
          btn.style.color = "";
          btn.style.boxShadow = "";
        }
      });
    };

    if (acCount > 0) {
      applyAlertState('[data-alert-cat="aircraft"]', "active");
    } else if (hasUnreviewedEmergency) {
      applyAlertState('[data-alert-cat="aircraft"]', "logged");
    } else {
      applyAlertState('[data-alert-cat="aircraft"]', "none");
    }

    const applySimple = (selector, isActive, bg, border) => {
      document.querySelectorAll(selector).forEach((btn) => {
        btn.classList.toggle("is-alert-active", isActive);
        if (isActive) {
          btn.style.backgroundColor = bg;
          btn.style.borderColor = border;
          btn.style.color = "#ffffff";
          btn.style.boxShadow = `0 0 10px ${border}`;
        } else {
          btn.style.backgroundColor = "";
          btn.style.borderColor = "";
          btn.style.color = "";
          btn.style.boxShadow = "";
        }
      });
    };

    applySimple('[data-alert-cat="weather"]', wxCount > 0, "#92400e", "#f59e0b");
    applySimple('[data-alert-cat="flood"]', floodCount > 0, "#1e40af", "#3b82f6");
    applySimple('[data-alert-cat="uav"]', uavCount > 0, "#5b21b6", "#8b5cf6");
    // The fifth slot is now "Emergency" (emergency.js colours and fills it).
  }

  /* ------------------------------------------------------------------
     Alert sound + desktop notifications for NEW alerts.
     Each alert is announced once. The "already announced" list is kept in
     localStorage so a page reload (e.g. a wall display) doesn't re-announce.
     Aircraft/UAV alerts can re-announce if they come back after 30 min away;
     flood / Met warnings only after 24 h.
     ------------------------------------------------------------------ */
  const ANNOUNCED_KEY = "hosac_alert_announced_v1";
  const REANNOUNCE_MS = { ac: 30 * 60 * 1000, uav: 30 * 60 * 1000, flood: 24 * 3600 * 1000, wx: 24 * 3600 * 1000, aurora: 6 * 3600 * 1000, ship: 6 * 3600 * 1000, shipsos: 30 * 60 * 1000, road: 12 * 3600 * 1000, bridge: 6 * 3600 * 1000, wxsevere: 12 * 3600 * 1000 };
  let audioCtx = null;

  function getAlertPrefs() {
    try {
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.getAlertPrefs === "function") return window.HOSAC_V2.getAlertPrefs();
    } catch (_) {}
    return { sound: true, notify: false };
  }

  function loadAnnounced() {
    try {
      const raw = localStorage.getItem(ANNOUNCED_KEY);
      const obj = raw ? JSON.parse(raw) : {};
      return obj && typeof obj === "object" ? obj : {};
    } catch (_) {
      return {};
    }
  }

  function saveAnnounced(obj) {
    try { localStorage.setItem(ANNOUNCED_KEY, JSON.stringify(obj)); } catch (_) {}
  }

  // Browsers keep audio locked until the page has had a click/tap/key press. A tone that was
  // due while locked is held and played as soon as the page is unlocked.
  let pendingTone = null; // null | "normal" | "urgent"
  let pendingToneAt = 0;
  const PENDING_TONE_MAX_MS = 10 * 60 * 1000; // a chime hours late would just confuse

  function unlockAudio() {
    try {
      if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        audioCtx = new Ctx();
      }
      const playPending = () => {
        if (pendingTone && Date.now() - pendingToneAt > PENDING_TONE_MAX_MS) pendingTone = null;
        if (pendingTone && audioCtx.state === "running") {
          const urgent = pendingTone === "urgent";
          pendingTone = null;
          playTone(urgent);
        }
      };
      if (audioCtx.state === "suspended") audioCtx.resume().then(playPending).catch(() => {});
      else playPending();
    } catch (_) {}
  }
  ["pointerdown", "keydown", "touchstart"].forEach((evt) => {
    document.addEventListener(evt, unlockAudio, { passive: true });
  });

  function playTone(urgent) {
    if (!audioCtx || audioCtx.state !== "running") {
      // Not unlocked yet: remember it (urgent wins) and play on the first click/tap.
      if (urgent || !pendingTone) { pendingTone = urgent ? "urgent" : "normal"; pendingToneAt = Date.now(); }
      unlockAudio();
      return false;
    }
    const start = audioCtx.currentTime + 0.02;
    // Urgent: three rising two-tone bursts. Normal: one soft two-note chime.
    const notes = urgent
      ? [[880, 0], [660, 0.16], [880, 0.45], [660, 0.61], [880, 0.9], [660, 1.06]]
      : [[660, 0], [880, 0.18]];
    notes.forEach(([freq, offset]) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = urgent ? "square" : "sine";
      osc.frequency.value = freq;
      const t0 = start + offset;
      const len = urgent ? 0.14 : 0.32;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(urgent ? 0.18 : 0.22, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + len);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t0);
      osc.stop(t0 + len + 0.02);
    });
    return true;
  }

  function showNotification(title, body, tag, category, urgent) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    try {
      const n = new Notification(title, { body, tag, requireInteraction: Boolean(urgent), silent: true });
      n.onclick = () => {
        try { window.focus(); } catch (_) {}
        if (window.HOSAC_V2 && typeof window.HOSAC_V2.openOverlay === "function") {
          window.HOSAC_V2.openOverlay("alerts", category);
        }
        n.close();
      };
    } catch (_) {}
  }

  // UAVs close enough to sound the alarm (Settings: "Sound the UAV alarm when one is within").
  // Others inside the aircraft circle are still listed and logged.
  function uavAlarmKm() {
    const km = Number(getAlertPrefs().uavAlarmKm);
    return Number.isFinite(km) && km > 0 ? km : 30 * 1.609344;
  }
  function nearUavs() {
    const lim = uavAlarmKm();
    return uavAlerts.filter((u) => u.km == null || u.km <= lim);
  }

  function currentAlertEvents() {
    return [
      ...aircraftAlerts.map((a) => ({
        hex: a.hex || "",
        key: `ac:${a.id}`, kind: "ac", category: "aircraft", urgent: true, alarm: true,
        speech: `Aircraft emergency. ${a.callsign || "Unknown aircraft"}, squawk ${a.squawk}`,
        title: `✈ Aircraft emergency — ${a.squawk}`,
        body: [a.callsign || a.hex || "Aircraft", a.squawkLabel, a.range, a.alt != null ? `${a.alt} ft` : ""].filter(Boolean).join(" · ")
      })),
      ...nearUavs().map((u) => ({
        hex: u.hex || "",
        key: `uav:${(u.hex || u.callsign || "").toUpperCase()}`, kind: "uav", category: "uav", urgent: false, alarm: true,
        speech: (() => { const m = /\(([\d.]+) mi\)/.exec(String(u.range || "")); return `Drone detected${m ? `, ${m[1]} miles away` : ""}.`; })(),
        title: "🛸 UAV detected",
        body: [u.callsign || u.hex || "UAV", u.range, u.alt != null ? `${u.alt} ft` : ""].filter(Boolean).join(" · ")
      })),
      ...floodAlerts.map((f) => ({
        key: `flood:${f.id}`, kind: "flood", category: "flood", urgent: false,
        title: `🌊 ${f.severity || "Flood alert"}`,
        body: [f.eaAreaName || f.riverOrSea || f.description || "Flood alert", f.range].filter(Boolean).join(" · ")
      })),
      // Amber and Red warnings covering where you are sound the full alarm and are spoken (and are
      // announced on Alexa by the round-the-clock watch); Yellow, or ones only nearby, are a soft heads-up.
      ...metOfficeAlerts.map((w) => {
        const severe = w.inside && (w.level === "amber" || w.level === "red");
        const until = w.expires ? new Date(w.expires) : null;
        const untilTxt = until && !isNaN(until) ? ` until ${until.toLocaleString([], { weekday: "long", hour: "numeric", minute: "2-digit" })}` : "";
        return severe ? {
          key: `wxsevere:${w.id}:${w.level}`, kind: "wxsevere", category: "weather", urgent: false, alarm: true,
          speech: `Met Office ${w.level} weather warning for ${String(w.weatherType || "severe weather").toLowerCase()}, covering your area${untilTxt}.`,
          title: `${w.level === "red" ? "🟥" : "🟧"} Met Office ${w.level.toUpperCase()} warning — ${w.weatherType || w.title}`,
          body: [w.inside ? "Covers your area" : w.relevance, untilTxt.trim(), w.areas].filter(Boolean).join(" · ")
        } : {
          key: `wx:${w.id}`, kind: "wx", category: "weather", urgent: false,
          title: `⛈ Met Office ${w.severity ? `${w.severity} ` : ""}warning`,
          body: [w.weatherType || w.title, w.inside ? "covers your area" : w.relevance, w.areas].filter(Boolean).join(" · ") || "Weather warning for your area"
        };
      }),
      ...auroraEvents(),
      ...shipEvents(),
      ...emergencyEvents(),
      ...trafficEvents()
    ];
  }

  // Aurora (from aurora.js): only when it could actually be seen from here (dark, not overcast,
  // and AuroraWatch UK / NOAA activity strong enough). The key includes the strength, so going from
  // "possible" to "likely" announces again.
  function auroraEvents() {
    const a = window.HOSAC_aurora;
    if (!a || !a.alertWorthy) return [];
    const lvl = a.levelInfo ? `AuroraWatch UK ${a.levelInfo.label.toLowerCase()}` : "NOAA forecast";
    const bits = [
      a.state === "likely" ? "Likely visible from here" : "Possible, low in the north",
      a.lookText.replace(", away from lights", ""),
      a.ovNorth != null ? `NOAA chance to your north ${Math.round(a.ovNorth)}%` : "",
      a.cloud != null ? `cloud ${Math.round(a.cloud)}%` : ""
    ].filter(Boolean);
    const day = new Date().toISOString().slice(0, 10);
    return [{
      key: `aurora:${a.state}:${day}`, kind: "aurora", category: "weather", urgent: false, alarm: a.state === "likely",
      speech: a.state === "likely" ? "Aurora alert. The northern lights are likely to be visible. Look north." : "",
      title: `🌌 Aurora ${a.state === "likely" ? "alert" : "watch"} — ${lvl}`,
      body: bits.join(" · ")
    }];
  }
  window.addEventListener("hosac:aurora", () => { try { announceNewAlerts(); } catch (_) {} });

  // Ships (from ships.js): AIS distress beacons nearby (alarm), rescue vessels underway, a tracked ship close by.
  function shipEvents() {
    try { return window.HOSACShips ? window.HOSACShips.alertEvents() : []; } catch (_) { return []; }
  }
  window.addEventListener("hosac:ships", () => { try { announceNewAlerts(); } catch (_) {} });

  // Roads (from emergency.js): full closures and accidents near you on motorways and major A-roads.
  function emergencyEvents() {
    try { return window.HOSACEmergency ? window.HOSACEmergency.alertEvents() : []; } catch (_) { return []; }
  }
  window.addEventListener("hosac:emergency", () => { try { announceNewAlerts(); } catch (_) {} });

  // Severn crossings (from traffic.js): either bridge closed.
  function trafficEvents() {
    try { return window.HOSACTraffic ? window.HOSACTraffic.alertEvents() : []; } catch (_) { return []; }
  }
  window.addEventListener("hosac:traffic", () => { try { announceNewAlerts(); } catch (_) {} });

  // Quiet hours (21:30–07:00, tablet's local time): alerts still appear on screen and in the lists,
  // but silently: no tones, no spoken alerts, and the screen isn't woken.
  const QUIET_FROM_MIN = 21 * 60 + 30;
  const QUIET_TO_MIN = 7 * 60;
  function isQuietHours(d = new Date()) {
    const m = d.getHours() * 60 + d.getMinutes();
    return QUIET_FROM_MIN > QUIET_TO_MIN ? (m >= QUIET_FROM_MIN || m < QUIET_TO_MIN) : (m >= QUIET_FROM_MIN && m < QUIET_TO_MIN);
  }
  window.HOSAC_isQuietHours = isQuietHours;

  function announceNewAlerts() {
    const events = currentAlertEvents();
    const announced = loadAnnounced();
    const now = Date.now();
    const fresh = [];

    events.forEach((ev) => {
      const prev = announced[ev.key];
      const window_ = REANNOUNCE_MS[ev.kind] || REANNOUNCE_MS.wx;
      if (!prev || now - prev > window_) fresh.push(ev);
      announced[ev.key] = now; // "last seen active" — keeps a lingering alert from re-announcing
    });

    // Forget entries not seen for over a day.
    Object.keys(announced).forEach((k) => {
      if (now - announced[k] > 24 * 3600 * 1000) delete announced[k];
    });
    saveAnnounced(announced);

    if (!fresh.length) return;
    const prefs = getAlertPrefs();
    // Aircraft emergencies and UAVs sound the full alarm; floods and weather the soft chime.
    const alarm = fresh.some((ev) => ev.urgent || ev.alarm);
    const quiet = isQuietHours();
    if (prefs.sound && !quiet) playTone(alarm);
    if (!quiet) wakeAndSpeak(fresh, prefs);
    sendToAlexa(fresh, prefs);
    showAlertBanner(fresh);
    if (prefs.notify) {
      // One notification per new alert, capped so a burst of flood areas doesn't flood the desktop.
      fresh.slice(0, 3).forEach((ev) => showNotification(ev.title, ev.body, ev.key, ev.category, ev.urgent));
      if (fresh.length > 3) {
        showNotification(`+${fresh.length - 3} more new alerts`, "Open Horizon Alerts for details", "hosac-more", "all", false);
      }
    }
  }

  // Alexa (hosac-watch → hosac-notify → Voice Monkey; Notify Me during quiet hours). Each screen
  // sends its own copy; hosac-notify passes each alert on once. hosac-notify has no public address,
  // so screens go through the watch, which needs the Horizon passphrase (Settings).
  const NOTIFY_URL = "https://hosac-watch.andrew-froggatt01.workers.dev";
  const HORIZON_KEY_STORE = "hosac_horizon_key_v1";
  function horizonHeaders() {
    let k = "";
    try { k = localStorage.getItem(HORIZON_KEY_STORE) || ""; } catch (_) {}
    return { "Content-Type": "application/json", "X-Horizon-Key": k };
  }
  const passphraseProblem = (j) => j && (j.error === "passphrase" || j.error === "no-passphrase-set");
  const passphraseText = (j) => j.error === "no-passphrase-set" ? "Passphrase not set on hosac-watch yet (Cloudflare secret HORIZON_KEY)" : "Enter the Horizon passphrase in Settings";
  function alexaHealth(st, d) {
    try { if (window.HOSAC_V2 && window.HOSAC_V2.updateFeedHealth) window.HOSAC_V2.updateFeedHealth("alexa", st, d); } catch (_) {}
  }
  function sendToAlexa(fresh, prefs) {
    const mode = prefs.alexaMode || "all";
    if (mode === "off") return;
    // The round-the-clock watch (hosac-watch) announces these itself, even with every screen off,
    // so screens leave them to it while it's running (otherwise the Echo would hear them twice).
    const watched = /^(ac:|ship-beacon:|ship-sar:|road:|bridge:|wxsevere:)/;
    const watchOn = window.HOSACEmergency && typeof window.HOSACEmergency.watchHealthy === "function" && window.HOSACEmergency.watchHealthy();
    const list = fresh.filter((ev) => (mode === "all" || ev.urgent || ev.alarm) && !(watchOn && watched.test(ev.key))).slice(0, 3);
    for (const ev of list) {
      fetch(`${NOTIFY_URL}/notify`, {
        method: "POST", headers: horizonHeaders(),
        body: JSON.stringify({ key: ev.key, level: ev.urgent || ev.alarm ? "alarm" : "soft", title: ev.title, body: ev.body, speech: ev.speech || "" })
      }).then((r) => r.json()).then((j) => {
        if (j.ok && j.skipped) alexaHealth("live", `Last alert not sent (${j.skipped}) · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
        else if (j.ok) alexaHealth("live", `Last alert sent via ${j.via} · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
        else if (passphraseProblem(j)) alexaHealth("offline", passphraseText(j));
        else if (/not set|No Voice Monkey Speaker/i.test(j.error || "")) alexaHealth("idle", /Speaker/.test(j.error) ? "No Voice Monkey Speaker yet (app.voicemonkey.io/speakers)" : "Voice Monkey not set up yet (VM_TOKEN on hosac-notify)");
        else alexaHealth("offline", `Failed: ${j.error || "unknown"}`);
      }).catch((err) => alexaHealth("offline", `hosac-watch unreachable (${err && err.message || err})`));
    }
  }
  window.HOSAC_testAlexa = async function () {
    try {
      const r = await fetch(`${NOTIFY_URL}/test`, { method: "POST", headers: horizonHeaders(), body: "{}" });
      const j = await r.json();
      if (passphraseProblem(j)) { alexaHealth("offline", passphraseText(j)); return { ok: false, error: passphraseText(j) }; }
      if (j.ok) alexaHealth("live", `Test sent via ${j.via}`);
      else if (j.error !== "quiet-hours") alexaHealth("offline", `Test failed: ${j.error}`);
      return j;
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  };

  // Fully Kiosk (tablet): wake the screen and read alarms aloud. Needs "Enable JavaScript Interface"
  // in Fully's settings (Advanced Web Settings); does nothing in an ordinary browser.
  function wakeAndSpeak(fresh, prefs) {
    const f = window.fully;
    if (!f) return;
    try { if (typeof f.turnScreenOn === "function") f.turnScreenOn(); } catch (_) {}
    if (!prefs.sound) return;
    const say = fresh.filter((ev) => ev.alarm && ev.speech).slice(0, 2).map((ev) => ev.speech).join(" ");
    if (say) { try { if (typeof f.textToSpeech === "function") f.textToSpeech(say); } catch (_) {} }
  }

  /* On-screen alert banner: stays until dismissed, so an alert isn't missed when nobody was
     looking or the sound was blocked. Alarms (aircraft emergency, UAV) repeat their tone every
     minute while still active and not dismissed, up to 5 times. */
  const BANNER_REPEAT_MS = 60 * 1000;
  const BANNER_MAX_REPEATS = 5;
  const BANNER_COLOURS = {
    ac: ["#450a0a", "#ef4444"], uav: ["#2e1065", "#a855f7"], flood: ["#172554", "#3b82f6"], wx: ["#451a03", "#f59e0b"], aurora: ["#052e16", "#22c55e"], ship: ["#083344", "#22d3ee"], shipsos: ["#450a0a", "#ef4444"], road: ["#431407", "#f97316"], bridge: ["#431407", "#f59e0b"], wxsevere: ["#7c2d12", "#f97316"]
  };
  const escHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let bannerEl = null, bannerItems = [], bannerTimer = null, bannerRepeats = 0;

  function dismissAlertBanner() {
    clearInterval(bannerTimer);
    bannerTimer = null;
    if (bannerEl) bannerEl.remove();
    bannerEl = null;
    bannerItems = [];
  }

  function showAlertBanner(fresh) {
    const at = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    fresh.forEach((ev) => {
      bannerItems = bannerItems.filter((b) => b.key !== ev.key);
      bannerItems.unshift(Object.assign({ at }, ev));
    });
    bannerItems = bannerItems.slice(0, 4);
    const top = bannerItems[0];
    const [bg, edge] = BANNER_COLOURS[top.kind] || BANNER_COLOURS.wx;
    if (!bannerEl) {
      bannerEl = document.createElement("div");
      bannerEl.id = "hosac-alert-banner";
      bannerEl.setAttribute("role", "alert");
      document.body.appendChild(bannerEl);
    }
    bannerEl.style.cssText = `position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2900;width:min(560px, calc(100% - 20px));padding:10px 12px;border-radius:10px;background:${bg};border:2px solid ${edge};box-shadow:0 8px 30px rgba(0,0,0,0.6);color:#f8fafc;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;`;
    bannerEl.innerHTML = `
      ${bannerItems.map((b, i) => `
        <div data-banner-row="${i}" style="display:flex;gap:8px;align-items:baseline;cursor:pointer;${i ? "margin-top:4px;opacity:0.8;font-size:12px;" : "font-size:14px;"}" title="${b.hex ? "Show it on the aircraft map" : "Open the alert"}">
          <strong style="white-space:nowrap;">${escHtml(b.title)}</strong>
          <span style="flex:1 1 auto;min-width:0;color:#e2e8f0;">${escHtml(b.body)}</span>
          <small style="color:#cbd5e1;">${escHtml(b.at)}</small>
        </div>`).join("")}
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px;flex-wrap:wrap;">
        ${top.hex ? `<button type="button" data-banner="map" style="background:${edge};color:#fff;border:0;border-radius:6px;padding:6px 14px;font-size:13px;font-weight:700;cursor:pointer;">📍 Show on map</button>` : ""}
        <button type="button" data-banner="view" style="background:${top.hex ? "rgba(255,255,255,0.12)" : edge};color:#fff;border:${top.hex ? "1px solid rgba(255,255,255,0.35)" : "0"};border-radius:6px;padding:6px 14px;font-size:13px;font-weight:700;cursor:pointer;">Details</button>
        <button type="button" data-banner="dismiss" style="background:rgba(255,255,255,0.12);color:#fff;border:1px solid rgba(255,255,255,0.35);border-radius:6px;padding:6px 14px;font-size:13px;font-weight:700;cursor:pointer;">Dismiss</button>
      </div>`;
    // Tapping an alert line (or "Show on map") goes to that aircraft; other alerts open their list.
    const openItem = (b) => {
      dismissAlertBanner();
      if (b.hex && showAircraftOnMap(b.hex)) return;
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.openOverlay === "function") window.HOSAC_V2.openOverlay("alerts", b.category);
    };
    bannerEl.querySelectorAll("[data-banner-row]").forEach((row) => {
      row.addEventListener("click", () => openItem(bannerItems[Number(row.getAttribute("data-banner-row"))]));
    });
    bannerEl.querySelector('[data-banner="map"]')?.addEventListener("click", () => openItem(top));
    bannerEl.querySelector('[data-banner="view"]').addEventListener("click", () => {
      const cat = top.category;
      dismissAlertBanner();
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.openOverlay === "function") window.HOSAC_V2.openOverlay("alerts", cat);
    });
    bannerEl.querySelector('[data-banner="dismiss"]').addEventListener("click", dismissAlertBanner);

    clearInterval(bannerTimer);
    bannerTimer = null;
    bannerRepeats = 0;
    if (bannerItems.some((b) => b.alarm)) {
      bannerTimer = setInterval(() => {
        const live = new Set(currentAlertEvents().map((e) => e.key));
        const stillOn = bannerItems.some((b) => b.alarm && live.has(b.key));
        if (!stillOn || ++bannerRepeats > BANNER_MAX_REPEATS) { clearInterval(bannerTimer); bannerTimer = null; return; }
        if (getAlertPrefs().sound && !isQuietHours()) playTone(true);
      }, BANNER_REPEAT_MS);
    }
  }
  window.dismissAlertBanner = dismissAlertBanner;

  // Close whatever screen is open and follow this aircraft on the aircraft map.
  function showAircraftOnMap(hex) {
    if (typeof window.focusAircraftOnMap !== "function") return false;
    try {
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.closeOverlay === "function") window.HOSAC_V2.closeOverlay();
    } catch (_) {}
    try { if (window.HOSACReplay) window.HOSACReplay.close(); } catch (_) {}
    return Boolean(window.focusAircraftOnMap(hex));
  }
  window.showAircraftOnMap = showAircraftOnMap;

  // Settings → "Test Alert": plays the urgent tone and shows a sample notification.
  function testAlertSignal() {
    const prefs = getAlertPrefs();
    // The Test button click itself unlocks audio; playTone queues the tone until the resume completes.
    playTone(true);
    const test = { key: "test", kind: "uav", category: "uav", alarm: false, title: "🛸 Test alert", body: "This is how a UAV or aircraft emergency will appear", speech: "Test alert." };
    showAlertBanner([test]);
    wakeAndSpeak([Object.assign({}, test, { alarm: true })], prefs);
    if (prefs.notify) {
      showNotification("✈ Test alert — Horizon", "This is how a new aircraft emergency will be announced.", "hosac-test", "all", false);
    }
  }
  window.testAlertSignal = testAlertSignal;

  function renderAllAlerts() {
    const floodCount = floodAlerts.length;
    const wxCount = metOfficeAlerts.length;
    const acCount = aircraftAlerts.length;
    const uavCount = uavAlerts.length;
    const localCount = floodCount + wxCount;
    const nearUavCount = nearUavs().length;
    const totalCount = floodCount + wxCount + acCount + nearUavCount;

    const incidents = loadEmergencyIncidents();
    const unreviewedAcCount = incidents.filter((inc) => !inc.reviewed).length;

    window.latestFloodAlerts = floodAlerts;
    window.latestMetOfficeAlerts = metOfficeAlerts;
    window.latestAircraftAlerts = aircraftAlerts;
    window.latestUavAlerts = uavAlerts;
    window.uavSightingsLog = loadUavLog();
    window.emergencyIncidentsLog = incidents;

    setText("alert-summary-flood", floodCount > 0 ? `${floodCount} Flood Alert${floodCount === 1 ? "" : "s"}` : "Clear");
    setText("alert-summary-weather", wxCount > 0 ? `${wxCount} Met Warning${wxCount === 1 ? "" : "s"}` : "No Warnings");
    if (acCount > 0) {
      setText("alert-summary-aircraft", `${acCount} Active`);
    } else if (unreviewedAcCount > 0) {
      setText("alert-summary-aircraft", `${unreviewedAcCount} Logged`);
    } else {
      setText("alert-summary-aircraft", "0 Active");
    }
    setText("alert-summary-uav", nearUavCount > 0 ? `${nearUavCount} UAV${nearUavCount === 1 ? "" : "s"} near` : uavCount > 0 ? `${uavCount} far` : "0 Detected");
    setText("nav-alert-count", totalCount);

    // Header status pill: an aircraft emergency outranks everything; any other live alert shows as ALERT.
    if (window.HOSAC_V2 && typeof window.HOSAC_V2.setAlertStatus === "function") {
      let status = null;
      if (acCount > 0) {
        status = { level: "emergency", label: `● AC EMERGENCY${acCount > 1 ? ` (${acCount})` : ""}` };
      } else if (totalCount > 0) {
        status = { level: "alert", label: `● ALERT (${totalCount})` };
      }
      try { window.HOSAC_V2.setAlertStatus(status); } catch (_) {}
    }

    updateCategoryButtonStyles(acCount, wxCount, floodCount, nearUavCount);
    announceNewAlerts();

    // Refresh an open Alerts window when the set of alerts changes (not on every 3.5 s aircraft tick,
    // which would reset its scroll position and fight the buttons).
    const alertSig = [
      floodAlerts.map((f) => f.id).join(","),
      metOfficeAlerts.map((w) => w.id).join(","),
      aircraftAlerts.map((a) => a.id).join(","),
      uavAlerts.map((u) => u.hex || u.callsign).join(","),
      unreviewedAcCount,
      incidents.map((i) => `${i.id}:${i.trackState || ""}:${i.squawkEndedAt ? 1 : 0}`).join(",")
    ].join("|");
    if (alertSig !== lastAlertSig) {
      lastAlertSig = alertSig;
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.rerenderAlertsOverlayIfOpen === "function") {
        try { window.HOSAC_V2.rerenderAlertsOverlayIfOpen(); } catch (_) {}
      }
    }

    const allCandidates = buildHistoryCandidates();
    const liveIds = new Set(allCandidates.map((c) => c.id));
    historySuppressed.forEach((id) => { if (!liveIds.has(id)) historySuppressed.delete(id); });
    const historyCandidates = allCandidates.filter((c) => !historySuppressed.has(c.id));
    if (historyCandidates.length) {
      syncAlertHistory(historyCandidates);
    }
  }

  function buildHistoryCandidates() {
    return [
      ...floodAlerts.map((f) => ({
        id: `flood-${f.id || f.eaAreaName || f.description || ""}`,
        category: "Flood",
        title: `${f.eaAreaName || f.riverOrSea || "Flood Alert"} (${f.range || ""})`.trim(),
        summary: f.message || f.description || ""
      })),
      ...metOfficeAlerts.map((w) => ({
        id: `wx-${w.id}`,
        category: "Met Office",
        title: [w.weatherType || w.title, w.severity ? `[${w.severity}]` : "", w.areas ? `— ${w.areas}` : ""].filter(Boolean).join(" "),
        summary: w.summary || w.headline || w.description || w.relevance || ""
      })),
      ...aircraftAlerts.map((a) => ({
        id: `ac-${a.callsign || a.hex || a.squawk || ""}`,
        category: "Aircraft",
        title: `${a.callsign || a.hex || "Aircraft"} · ${a.squawkLabel || a.squawk || "EMG"}`,
        summary: `${a.range || "Range N/A"}${a.alt != null ? ` · ${a.alt} ft` : ""}`
      })),
      ...uavAlerts.map((u) => ({
        id: `uav-${u.hex || u.callsign || ""}`,
        category: "UAV",
        title: `${u.callsign || u.hex || "UAV"} (${u.range || "Range N/A"})`,
        summary: u.alt != null ? `Alt ${u.alt} ft` : "UAV Detected"
      }))
    ];
  }

  async function fetchFloodAlerts(lat, lon) {
    const fallback = getActiveCoords();
    const useLat = typeof lat === "number" && Number.isFinite(lat) ? lat : fallback.lat;
    const useLon = typeof lon === "number" && Number.isFinite(lon) ? lon : fallback.lon;
    const floodRadiusKm = getFloodRadiusKm();
    const placeLabel = getLocationLabel();
    const url = `https://environment.data.gov.uk/flood-monitoring/id/floods?lat=${encodeURIComponent(useLat)}&long=${encodeURIComponent(useLon)}&dist=${floodRadiusKm}`;

    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const items = Array.isArray(data.items) ? data.items : [];

      floodAlerts = items
        .map((item) => {
          const fLat = Number(item.floodArea?.lat);
          const fLon = Number(item.floodArea?.long);
          const distKm = Number.isFinite(fLat) && Number.isFinite(fLon)
            ? haversineKm(useLat, useLon, fLat, fLon)
            : null;

          return {
            id: item["@id"] || item.eaAreaName || item.description || "",
            eaAreaName: item.eaAreaName || "",
            riverOrSea: item.floodArea?.riverOrSea || "",
            severity: item.severity || "",
            severityLevel: item.severityLevel || "",
            description: item.description || "",
            message: item.message || "",
            distKm,
            range: distKm != null ? `${distKm.toFixed(1)} km (${(distKm * 0.621371).toFixed(1)} mi)` : `≤ ${floodRadiusKm} km`
          };
        })
        .filter((f) => f.distKm == null || f.distKm <= floodRadiusKm);

      window.latestFloodAlerts = floodAlerts;

      if (window.HOSAC_V2 && typeof window.HOSAC_V2.updateFeedHealth === "function") {
        window.HOSAC_V2.updateFeedHealth("flood", "live", `${floodAlerts.length} within ${floodRadiusKm}km of ${placeLabel}`);
      }
    } catch (err) {
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.updateFeedHealth === "function") {
        window.HOSAC_V2.updateFeedHealth("flood", "offline", err.message || "EA feed unavailable");
      }
    }

    renderAllAlerts();
  }

  async function fetchMetOfficeAlerts(lat, lon) {
    const fallback = getActiveCoords();
    const useLat = typeof lat === "number" && Number.isFinite(lat) ? lat : fallback.lat;
    const useLon = typeof lon === "number" && Number.isFinite(lon) ? lon : fallback.lon;
    const placeLabel = getLocationLabel();
    const url = `${MET_OFFICE_WORKER_URL}?lat=${encodeURIComponent(useLat)}&lon=${encodeURIComponent(useLon)}`;

    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      const rawWarnings = Array.isArray(payload)
        ? payload
        : (payload.warnings || payload.features || payload.items || payload.data || []);

      const now = Date.now();
      const allNormalized = rawWarnings.map((item) => normalizeMetWarning(item, useLat, useLon));

      metOfficeAlerts = allNormalized.filter((w) => {
        if (!w.matchesGps) return false;
        if (w.expires) {
          const exp = new Date(w.expires).getTime();
          if (Number.isFinite(exp) && exp < now) return false;
        }
        return true;
      });

      window.latestMetOfficeAlerts = metOfficeAlerts;
      window.allRegionalMetOfficeAlerts = allNormalized.filter((w) => {
        if (!w.expires) return true;
        const exp = new Date(w.expires).getTime();
        return !Number.isFinite(exp) || exp >= now;
      });

      if (window.HOSAC_V2 && typeof window.HOSAC_V2.updateFeedHealth === "function") {
        window.HOSAC_V2.updateFeedHealth("metOffice", "live", `${metOfficeAlerts.length} warning(s) for ${placeLabel}`);
      }
    } catch (err) {
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.updateFeedHealth === "function") {
        window.HOSAC_V2.updateFeedHealth("metOffice", "offline", `Worker: ${err.message || "feed error"}`);
      }
    }

    renderAllAlerts();
  }

  function evaluateAircraftAlerts(aircraftList, incidents) {
    const { lat, lon } = getActiveCoords();
    const circleRadiusKm = getCircleRadiusKm();
    const list = Array.isArray(aircraftList) ? aircraftList : [];
    const inc = Array.isArray(incidents) ? incidents : [];

    const activeByKey = new Map();
    const seenThisTick = new Set();

    const processEmergCandidate = (rawEntry) => {
      const squawk = String(rawEntry.squawk ?? "").trim();
      const code = squawk || "7700";
      const callsign = String(rawEntry.callsign || rawEntry.flight || rawEntry.hex || "Aircraft").trim();
      const hex = String(rawEntry.hex || "").trim();
      const normKey = `${(callsign || hex).toUpperCase()}-${code}`;
      const rangeInfo = formatRange(lat, lon, rawEntry.lat, rawEntry.lon);
      const hasValidPos = rangeInfo.km != null && Number.isFinite(rangeInfo.km);
      const inCircle = hasValidPos && rangeInfo.km <= circleRadiusKm;

      const entry = {
        id: normKey,
        callsign,
        hex,
        squawk: code,
        squawkLabel: EMERGENCY_SQUAWKS[code] || rawEntry.type || "Aircraft Emergency",
        type: EMERGENCY_SQUAWKS[code] || rawEntry.type || "Aircraft Emergency",
        alt: rawEntry.alt ?? null,
        lat: Number.isFinite(Number(rawEntry.lat)) ? Number(rawEntry.lat) : null,
        lon: Number.isFinite(Number(rawEntry.lon)) ? Number(rawEntry.lon) : null,
        gs: rawEntry.gs ?? null,
        track: rawEntry.track ?? null,
        range: rangeInfo.text,
        inCircle
      };

      if (inCircle) {
        seenThisTick.add(normKey);
        const existing = activeByKey.get(normKey);
        if (!existing) {
          activeByKey.set(normKey, entry);
        } else {
          if (existing.range === "Range N/A" && entry.range !== "Range N/A") existing.range = entry.range;
          if (existing.alt == null && entry.alt != null) existing.alt = entry.alt;
          if (existing.lat == null && entry.lat != null) {
            existing.lat = entry.lat;
            existing.lon = entry.lon;
          }
        }
        recordEmergencyPoint(entry, "active");
      } else if (hasValidPos && rangeInfo.km > circleRadiusKm) {
        recordEmergencyPoint(entry, "left-circle");
      }
    };

    for (const ac of list) {
      const squawk = String(ac.squawk ?? "").trim();
      if (Object.prototype.hasOwnProperty.call(EMERGENCY_SQUAWKS, squawk)) {
        processEmergCandidate({
          callsign: ac.flight || ac.callsign || ac.hex || "Aircraft",
          hex: ac.hex || "",
          squawk,
          alt: ac.alt_baro ?? ac.alt_geom ?? ac.altitude ?? null,
          lat: ac.lat,
          lon: ac.lon,
          gs: ac.gs,
          track: ac.track
        });
      }
    }

    for (const i of inc) {
      const typeLower = String(i.type || "").toLowerCase();
      const squawk = String(i.squawk ?? "").trim();
      if (typeLower.includes("emergency") || Object.prototype.hasOwnProperty.call(EMERGENCY_SQUAWKS, squawk)) {
        processEmergCandidate({
          callsign: i.callsign || i.flight || i.hex || "Aircraft",
          hex: i.hex || "",
          squawk: squawk || "7700",
          type: i.type,
          alt: i.alt ?? null,
          lat: i.lat,
          lon: i.lon,
          gs: i.gs,
          track: i.track
        });
      }
    }

    // Any previously active emergency incident that is no longer inside the circle or missing from live feed has exited/cleared
    const currentIncidents = loadEmergencyIncidents();
    let changedStatus = false;
    const updatedIncidents = currentIncidents.map((item) => {
      if (item.status === "active" && !seenThisTick.has(item.id)) {
        changedStatus = true;
        return Object.assign({}, item, {
          status: "cleared-left-circle",
          clearedAt: new Date().toISOString()
        });
      }
      return item;
    });
    if (changedStatus) {
      saveEmergencyIncidents(updatedIncidents);
    }

    followEmergencyAircraft(list);

    aircraftAlerts = Array.from(activeByKey.values());

    const foundUavs = [];
    const seenUav = new Set();
    const uavInRange = (a) => {
      const r = formatRange(lat, lon, a.lat, a.lon);
      return r.km != null && r.km <= circleRadiusKm;
    };

    for (const ac of list) {
      if (typeof window.isUAV === "function" && window.isUAV(ac) && uavInRange(ac)) {
        const callsign = String(ac.flight || ac.callsign || ac.hex || "UAV").trim();
        const key = (ac.hex || callsign).toUpperCase();
        if (!seenUav.has(key)) {
          seenUav.add(key);
          const rangeInfo = formatRange(lat, lon, ac.lat, ac.lon);
          foundUavs.push({
            callsign,
            hex: ac.hex || "",
            type: "UAV Detected",
            alt: ac.alt_baro ?? ac.alt_geom ?? ac.altitude ?? null,
            lat: ac.lat, lon: ac.lon, gs: ac.gs, track: ac.track, desc: ac.desc || ac.t || "",
            km: rangeInfo.km,
            range: rangeInfo.text
          });
        }
      }
    }

    for (const i of inc) {
      if (i.type && i.type.toLowerCase().includes("uav")) {
        const callsign = String(i.callsign || i.flight || i.hex || "UAV").trim();
        const key = (i.hex || callsign).toUpperCase();
        if (!seenUav.has(key)) {
          seenUav.add(key);
          const rangeInfo = formatRange(lat, lon, i.lat, i.lon);
          foundUavs.push({
            callsign,
            hex: i.hex || "",
            type: i.type || "UAV Detected",
            alt: i.alt ?? null,
            lat: i.lat, lon: i.lon, gs: i.gs, track: i.track,
            km: rangeInfo.km,
            range: rangeInfo.text
          });
        }
      }
    }

    uavAlerts = foundUavs;
    const uavIdsNow = new Set(uavAlerts.map(uavIdOf));
    uavLogSuppressed.forEach((id) => { if (!uavIdsNow.has(id)) uavLogSuppressed.delete(id); });
    if (uavAlerts.length) {
      recordUavSightings(uavAlerts);
    }

    renderAllAlerts();
  }

  function pollAllAlerts() {
    const { lat, lon } = getActiveCoords();
    fetchFloodAlerts(lat, lon);
    fetchMetOfficeAlerts(lat, lon);
  }

  window.getAlertHistory = getAlertHistory;
  window.syncAlertHistory = syncAlertHistory;
  window.clearAlertHistory = clearAlertHistory;
  window.getEmergencyIncidentsLog = loadEmergencyIncidents;
  window.markEmergencyIncidentReviewed = markEmergencyIncidentReviewed;
  window.clearEmergencyIncidentLog = clearEmergencyIncidentLog;
  window.getUavSightingsLog = loadUavLog;
  window.clearUavLog = clearUavLog;
  window.renderAllAlerts = renderAllAlerts;
  window.fetchFloodAlerts = fetchFloodAlerts;
  window.fetchMetOfficeAlerts = fetchMetOfficeAlerts;
  window.evaluateAircraftAlerts = evaluateAircraftAlerts;

  function initAlerts() {
    purgeInitialMetHistoryOnce();
    renderAllAlerts();
    const coords = getActiveCoords();
    if (coords.hasLiveFix) {
      pollAllAlerts();
    } else {
      setTimeout(pollAllAlerts, 1500);
    }
    window.addEventListener("hosac:location-updated", pollAllAlerts);
    window.addEventListener("hosac:tracking-radius-changed", () => {
      const { lat, lon } = getActiveCoords();
      fetchFloodAlerts(lat, lon);
      fetchMetOfficeAlerts(lat, lon);
      if (Array.isArray(window.latestAircraftData)) {
        evaluateAircraftAlerts(window.latestAircraftData, window.activeAircraftIncidents || []);
      } else {
        renderAllAlerts();
      }
    });
    if (alertPollTimer) clearInterval(alertPollTimer);
    alertPollTimer = setInterval(pollAllAlerts, ALERT_POLL_MS);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initAlerts);
  } else {
    initAlerts();
  }
})();