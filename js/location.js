(function () {
  "use strict";

  const LOCATION_CACHE_KEY = "hosac_last_location_v1";
  const LOCATION_LOCK_KEY = "hosac_location_lock_v1";
  // A fix with an error radius bigger than this is a network/Wi-Fi guess (typical on tablets with no GNSS chip).
  const MAX_TRUSTED_ACCURACY_M = 3000;
  const FALLBACK_LOCATION = {
    lat: 51.725,
    lon: -2.533,
    name: "Lydney"
  };

  let currentLat = FALLBACK_LOCATION.lat;
  let currentLon = FALLBACK_LOCATION.lon;
  let currentLocationName = FALLBACK_LOCATION.name;
  let currentAccuracyM = null;

  function loadLock() {
    try {
      const raw = localStorage.getItem(LOCATION_LOCK_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw);
      if (Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon))) {
        return { lat: Number(p.lat), lon: Number(p.lon), name: String(p.name || "Locked location") };
      }
    } catch (_) {}
    return null;
  }

  function publishLocationState() {
    window.currentLat = currentLat;
    window.currentLon = currentLon;
    window.currentLocationName = currentLocationName;
    window.currentLocationAccuracyM = currentAccuracyM;
    window.currentLocationLocked = Boolean(loadLock());
    window.currentLocation = {
      lat: currentLat,
      lon: currentLon,
      name: currentLocationName
    };
  }

  function setLocationLabel(label) {
    const hdrName = document.getElementById("hdr-location-name");
    if (hdrName && label) {
      hdrName.textContent = label;
    }
    const legacyGps = document.getElementById("gpsStatus");
    if (legacyGps && label) {
      legacyGps.textContent = label;
    }
  }

  function reportGpsHealth(status, detail) {
    if (window.HOSAC_V2 && typeof window.HOSAC_V2.updateFeedHealth === "function") {
      window.HOSAC_V2.updateFeedHealth("gps", status, detail);
    }
  }

  function saveCachedLocation(loc) {
    try {
      localStorage.setItem(LOCATION_CACHE_KEY, JSON.stringify({
        lat: loc.lat,
        lon: loc.lon,
        name: loc.name,
        savedAt: Date.now()
      }));
    } catch (_) {}
  }

  function loadCachedLocation() {
    try {
      const raw = localStorage.getItem(LOCATION_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (typeof parsed.lat === "number" && typeof parsed.lon === "number") {
        return {
          lat: parsed.lat,
          lon: parsed.lon,
          name: parsed.name || "Cached Location"
        };
      }
    } catch (_) {}
    return null;
  }

  async function reverseGeocode(lat, lon) {
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&zoom=12`;
      const res = await fetch(url, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const addr = data.address || {};
      return addr.town || addr.city || addr.village || addr.suburb || addr.county || data.name || `${lat.toFixed(3)}, ${lon.toFixed(3)}`;
    } catch (_) {
      return `${lat.toFixed(3)}, ${lon.toFixed(3)}`;
    }
  }

  function notifyLocationUpdated() {
    publishLocationState();
    window.dispatchEvent(new CustomEvent("hosac:location-updated", {
      detail: { lat: currentLat, lon: currentLon, name: currentLocationName }
    }));
  }

  function applyLock(lock) {
    currentLat = lock.lat;
    currentLon = lock.lon;
    currentLocationName = lock.name;
    currentAccuracyM = null;
    setLocationLabel(currentLocationName);
    reportGpsHealth("live", `Locked to ${lock.name} (GPS ignored)`);
    notifyLocationUpdated();
  }

  function requestLocation(forceRefresh) {
    const lock = loadLock();
    if (lock) {
      applyLock(lock);
      return;
    }

    const cached = loadCachedLocation();
    if (!forceRefresh && cached) {
      currentLat = cached.lat;
      currentLon = cached.lon;
      currentLocationName = cached.name;
      setLocationLabel(currentLocationName);
      reportGpsHealth("cached", "Cached coordinates loaded");
      notifyLocationUpdated();
    }

    if (!navigator.geolocation) {
      currentLat = cached ? cached.lat : FALLBACK_LOCATION.lat;
      currentLon = cached ? cached.lon : FALLBACK_LOCATION.lon;
      currentLocationName = cached ? cached.name : FALLBACK_LOCATION.name;
      setLocationLabel(currentLocationName);
      reportGpsHealth("offline", "Geolocation unsupported — fallback active");
      notifyLocationUpdated();
      return;
    }

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const acc = Math.round(pos.coords.accuracy || 0);
        // A coarse (network-based) fix can be tens of km out. Keep the remembered position unless the
        // user explicitly pressed Refresh GPS, or there is nothing remembered to fall back on.
        if (acc > MAX_TRUSTED_ACCURACY_M && cached && !forceRefresh) {
          currentAccuracyM = acc;
          reportGpsHealth("cached", `Low-accuracy fix ignored (±${(acc / 1000).toFixed(1)} km) — keeping ${cached.name}`);
          notifyLocationUpdated();
          return;
        }
        currentLat = pos.coords.latitude;
        currentLon = pos.coords.longitude;
        currentAccuracyM = acc;
        const resolvedName = await reverseGeocode(currentLat, currentLon);
        currentLocationName = resolvedName;
        saveCachedLocation({ lat: currentLat, lon: currentLon, name: currentLocationName });
        setLocationLabel(currentLocationName);
        reportGpsHealth(
          acc > MAX_TRUSTED_ACCURACY_M ? "cached" : "live",
          acc > MAX_TRUSTED_ACCURACY_M ? `Coarse network fix (±${(acc / 1000).toFixed(1)} km)` : `GPS fix (±${acc}m)`
        );
        notifyLocationUpdated();
      },
      () => {
        if (cached) {
          currentLat = cached.lat;
          currentLon = cached.lon;
          currentLocationName = cached.name;
          setLocationLabel(currentLocationName);
          reportGpsHealth("cached", "GPS denied/timed out — using cached location");
        } else {
          currentLat = FALLBACK_LOCATION.lat;
          currentLon = FALLBACK_LOCATION.lon;
          currentLocationName = FALLBACK_LOCATION.name;
          setLocationLabel(currentLocationName);
          reportGpsHealth("offline", "GPS unavailable — fallback location active");
        }
        notifyLocationUpdated();
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: forceRefresh ? 0 : 60000
      }
    );
  }

  // Keeps everything locked to the real GPS position: re-checks every few minutes and only
  // announces a new location when the device has actually moved, so feeds aren't re-polled needlessly.
  const MOVE_THRESHOLD_KM = 0.5;
  const REFRESH_MS = 5 * 60 * 1000;

  function distanceKm(lat1, lon1, lat2, lon2) {
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function refreshLocationQuietly() {
    if (!navigator.geolocation || loadLock()) return;
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        const acc = Math.round(pos.coords.accuracy || 0);
        const detail = `GPS fix (±${acc}m)`;
        currentAccuracyM = acc;
        window.currentLocationAccuracyM = acc;
        // Never let a coarse network guess (or noise within the error circle) move the whole dashboard.
        if (acc > MAX_TRUSTED_ACCURACY_M) {
          reportGpsHealth("cached", `Coarse fix ignored (±${(acc / 1000).toFixed(1)} km) — position held`);
          return;
        }
        if (distanceKm(currentLat, currentLon, lat, lon) < Math.max(MOVE_THRESHOLD_KM, (acc * 2) / 1000)) {
          reportGpsHealth("live", detail);
          return;
        }
        currentLat = lat;
        currentLon = lon;
        currentLocationName = await reverseGeocode(lat, lon);
        saveCachedLocation({ lat: currentLat, lon: currentLon, name: currentLocationName });
        setLocationLabel(currentLocationName);
        reportGpsHealth("live", detail);
        notifyLocationUpdated();
      },
      () => {},
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 }
    );
  }

  // Lock the dashboard to a fixed place (ideal for a wall-mounted tablet with no real GPS).
  function lockLocation(lat, lon, name) {
    const la = Number(lat);
    const lo = Number(lon);
    if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) return false;
    const lock = { lat: la, lon: lo, name: String(name || "").trim() || `${la.toFixed(3)}, ${lo.toFixed(3)}` };
    try { localStorage.setItem(LOCATION_LOCK_KEY, JSON.stringify(lock)); } catch (_) {}
    applyLock(lock);
    return true;
  }

  function unlockLocation() {
    try { localStorage.removeItem(LOCATION_LOCK_KEY); } catch (_) {}
    publishLocationState();
    requestLocation(true);
  }

  publishLocationState();
  window.requestLocation = requestLocation;
  window.lockLocation = lockLocation;
  window.unlockLocation = unlockLocation;
  window.isLocationLocked = () => Boolean(loadLock());
  setInterval(refreshLocationQuietly, REFRESH_MS);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => requestLocation(false));
  } else {
    requestLocation(false);
  }
})();