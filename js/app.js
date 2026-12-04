(function () {
  "use strict";

  const CLOCK_INTERVAL_MS = 1000;
  const WATCHDOG_INTERVAL_MS = 30000;

  let wakeLockSentinel = null;
  let clockTimer = null;
  let watchdogTimer = null;
  let lastTickAt = Date.now();

  function updateClock() {
    lastTickAt = Date.now();
    const now = new Date();

    const timeStr = now.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });

    const dateStr = now.toLocaleDateString([], {
      weekday: "short",
      day: "2-digit",
      month: "short",
      year: "numeric"
    });

    const hdrClock = document.getElementById("hdr-clock");
    if (hdrClock) hdrClock.textContent = timeStr;

    const hdrDate = document.getElementById("hdr-date");
    if (hdrDate) hdrDate.textContent = dateStr;

    const legacyClock = document.getElementById("clock");
    if (legacyClock) legacyClock.textContent = `${dateStr} · ${timeStr}`;
  }

  async function requestWakeLock() {
    try {
      if ("wakeLock" in navigator && typeof navigator.wakeLock.request === "function") {
        wakeLockSentinel = await navigator.wakeLock.request("screen");
      }
    } catch (_) {
      wakeLockSentinel = null;
    }
  }

  function releaseWakeLock() {
    if (wakeLockSentinel && typeof wakeLockSentinel.release === "function") {
      wakeLockSentinel.release().catch(() => {});
      wakeLockSentinel = null;
    }
  }

  function runWatchdog() {
    const now = Date.now();
    const drift = now - lastTickAt;
    updateClock();

    if (drift > WATCHDOG_INTERVAL_MS * 2.5 && document.visibilityState === "visible") {
      if (typeof window.fetchWeatherAndRender === "function") {
        window.fetchWeatherAndRender();
      }
      if (typeof window.loadAircraft === "function") {
        window.loadAircraft();
      }
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.invalidateAllMaps === "function") {
        window.HOSAC_V2.invalidateAllMaps();
      }
    }
  }

  function bindLifecycleEvents() {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        updateClock();
        requestWakeLock();
        if (window.HOSAC_V2 && typeof window.HOSAC_V2.invalidateAllMaps === "function") {
          window.HOSAC_V2.invalidateAllMaps();
        }
      } else {
        releaseWakeLock();
      }
    });

    window.addEventListener("resize", () => {
      if (window.HOSAC_V2 && typeof window.HOSAC_V2.invalidateAllMaps === "function") {
        window.HOSAC_V2.invalidateAllMaps();
      }
    });

    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && window.HOSAC_V2 && typeof window.HOSAC_V2.closeOverlay === "function") {
        window.HOSAC_V2.closeOverlay();
      }
    });
  }

  function initApp() {
    updateClock();
    requestWakeLock();
    bindLifecycleEvents();

    if (clockTimer) clearInterval(clockTimer);
    clockTimer = setInterval(updateClock, CLOCK_INTERVAL_MS);

    if (watchdogTimer) clearInterval(watchdogTimer);
    watchdogTimer = setInterval(runWatchdog, WATCHDOG_INTERVAL_MS);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initApp);
  } else {
    initApp();
  }
})();