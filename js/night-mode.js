(function () {
  "use strict";

  const STORAGE_KEY = "hosacSkyMode";
  const MODES = ["auto", "day", "night"];
  const RAD = Math.PI / 180;
  const DEG = 180 / Math.PI;

  let currentMode = MODES.includes(localStorage.getItem(STORAGE_KEY))
    ? localStorage.getItem(STORAGE_KEY)
    : "auto";
  let isNightActive = false;

  function getCoords() {
    const lat = (typeof window.currentLat !== "undefined" && Number.isFinite(Number(window.currentLat)))
      ? Number(window.currentLat)
      : 51.725;
    const lon = (typeof window.currentLon !== "undefined" && Number.isFinite(Number(window.currentLon)))
      ? Number(window.currentLon)
      : -2.533;
    return { lat, lon };
  }

  function getDayOfYear(date) {
    const start = new Date(date.getFullYear(), 0, 0);
    const diff = (date - start) + ((start.getTimezoneOffset() - date.getTimezoneOffset()) * 60000);
    return Math.floor(diff / 86400000);
  }

  function calcSunEventHours(date, lat, lon, isSunrise) {
    const n = getDayOfYear(date);
    const lngHour = lon / 15;
    const t = n + ((isSunrise ? 6 : 18) - lngHour) / 24;

    const m = (0.9856 * t) - 3.289;
    let l = m + (1.916 * Math.sin(m * RAD)) + (0.020 * Math.sin(2 * m * RAD)) + 282.634;
    l = ((l % 360) + 360) % 360;

    let ra = Math.atan(0.91764 * Math.tan(l * RAD)) * DEG;
    ra = ((ra % 360) + 360) % 360;

    const lQuadrant = Math.floor(l / 90) * 90;
    const raQuadrant = Math.floor(ra / 90) * 90;
    ra = (ra + (lQuadrant - raQuadrant)) / 15;

    const sinDec = 0.39782 * Math.sin(l * RAD);
    const cosDec = Math.cos(Math.asin(sinDec));
    const cosH = (Math.cos(90.833 * RAD) - (sinDec * Math.sin(lat * RAD))) / (cosDec * Math.cos(lat * RAD));

    if (cosH > 1 || cosH < -1) return null;

    let h = isSunrise ? (360 - Math.acos(cosH) * DEG) : (Math.acos(cosH) * DEG);
    h /= 15;

    const localT = h + ra - (0.06571 * t) - 6.622;
    let ut = (localT - lngHour) % 24;
    if (ut < 0) ut += 24;

    const tzOffsetHours = -date.getTimezoneOffset() / 60;
    let localHour = (ut + tzOffsetHours) % 24;
    if (localHour < 0) localHour += 24;
    return localHour;
  }

  function getSunHoursFromWeatherOrCalc(now) {
    const wxDaily = window.latestWeatherData && window.latestWeatherData.daily;
    if (wxDaily && Array.isArray(wxDaily.sunrise) && Array.isArray(wxDaily.sunset)) {
      const srDate = wxDaily.sunrise[0] ? new Date(wxDaily.sunrise[0]) : null;
      const ssDate = wxDaily.sunset[0] ? new Date(wxDaily.sunset[0]) : null;
      if (srDate && ssDate && Number.isFinite(srDate.getTime()) && Number.isFinite(ssDate.getTime())) {
        return {
          sunriseHr: srDate.getHours() + srDate.getMinutes() / 60,
          sunsetHr: ssDate.getHours() + ssDate.getMinutes() / 60
        };
      }
    }
    const { lat, lon } = getCoords();
    return {
      sunriseHr: calcSunEventHours(now, lat, lon, true),
      sunsetHr: calcSunEventHours(now, lat, lon, false)
    };
  }

  function isCurrentlyNight(now = new Date()) {
    const { sunriseHr, sunsetHr } = getSunHoursFromWeatherOrCalc(now);
    if (sunriseHr === null || sunsetHr === null) {
      const month = now.getMonth();
      return month <= 1 || month >= 10;
    }
    const nowHr = now.getHours() + (now.getMinutes() / 60) + (now.getSeconds() / 3600);
    return nowHr < sunriseHr || nowHr >= sunsetHr;
  }

  function resolveNightState() {
    if (currentMode === "night") return true;
    if (currentMode === "day") return false;
    return isCurrentlyNight(new Date());
  }

  function findNightSkyButton() {
    return (
      document.getElementById("btn-night-mode") ||
      document.getElementById("btn-night-sky") ||
      document.getElementById("btn-open-night") ||
      document.getElementById("night-sky-btn") ||
      document.querySelector("[data-sky-toggle], [data-night-sky]")
    );
  }

  function updateButtonLabel(btn, nightOn) {
    if (!btn) return;
    const modeText = currentMode === "auto"
      ? `Auto (${nightOn ? "Night" : "Day"})`
      : currentMode === "night"
        ? "Night"
        : "Day";
    const icon = nightOn ? "🌙" : "☀️";

    btn.textContent = `${icon} ${modeText}`;
    btn.dataset.skyMode = currentMode;
    btn.setAttribute("aria-pressed", String(nightOn));
    btn.classList.toggle("is-active", nightOn || currentMode !== "auto");
    btn.title = "Cycle sky mode: Auto (Sunrise–Sunset) → Day → Night";
  }

  function swapLeftStagePanes(nightOn) {
    const weatherPane = document.getElementById("left-weather-pane");
    const nightPane = document.getElementById("left-night-pane");

    if (weatherPane) {
      weatherPane.hidden = nightOn;
      weatherPane.classList.toggle("hidden", nightOn);
      weatherPane.classList.toggle("pane-mode--active", !nightOn);
    }
    if (nightPane) {
      nightPane.hidden = !nightOn;
      nightPane.classList.toggle("hidden", !nightOn);
      nightPane.classList.toggle("pane-mode--active", nightOn);
    }

    if (nightOn) {
      if (typeof window.buildOrResizeVirtualSky === "function") {
        setTimeout(() => window.buildOrResizeVirtualSky(), 50);
      }
    } else if (window.rainRadarMap && typeof window.rainRadarMap.invalidateSize === "function") {
      setTimeout(() => window.rainRadarMap.invalidateSize({ pan: false }), 50);
    }
  }

  function applySkyMode() {
    isNightActive = resolveNightState();

    document.documentElement.setAttribute("data-theme", isNightActive ? "night" : "day");
    document.documentElement.dataset.skyMode = currentMode;

    if (document.body) {
      document.body.classList.toggle("night-mode", isNightActive);
      document.body.classList.toggle("night-sky-active", isNightActive);
      document.body.dataset.skyMode = currentMode;
    }

    const opEl = document.getElementById("hdr-op-status");
    if (opEl && isNightActive) {
      opEl.textContent = "NIGHT SKY";
    }

    swapLeftStagePanes(isNightActive);
    updateButtonLabel(findNightSkyButton(), isNightActive);

    window.dispatchEvent(new CustomEvent("hosac:sky-mode-changed", {
      detail: { mode: currentMode, isNight: isNightActive }
    }));
  }

  function setSkyMode(mode) {
    if (!MODES.includes(mode)) return;
    currentMode = mode;
    try {
      localStorage.setItem(STORAGE_KEY, currentMode);
    } catch (_) {}
    applySkyMode();
  }

  function setNightModeFromExternal(forceNight) {
    setSkyMode(forceNight ? "night" : "day");
  }

  function cycleSkyMode() {
    const nextIndex = (MODES.indexOf(currentMode) + 1) % MODES.length;
    setSkyMode(MODES[nextIndex]);
  }

  function bindButton() {
    const btn = findNightSkyButton();
    if (!btn) return;
    if (btn.dataset.skyBound !== "1") {
      btn.dataset.skyBound = "1";
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        cycleSkyMode();
      });
    }
    updateButtonLabel(btn, isNightActive);
  }

  function initNightSkyController() {
    window.HOSAC_V2 = Object.assign({}, window.HOSAC_V2 || {}, {
      setNightMode: setNightModeFromExternal
    });

    bindButton();
    applySkyMode();

    setInterval(() => {
      bindButton();
      if (currentMode === "auto") {
        applySkyMode();
      }
    }, 60000);

    window.addEventListener("hosac:location-updated", () => {
      if (currentMode === "auto") applySkyMode();
    });
  }

  window.setSkyMode = setSkyMode;
  window.cycleSkyMode = cycleSkyMode;
  window.getSkyModeState = () => ({ mode: currentMode, isNight: isNightActive });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initNightSkyController);
  } else {
    initNightSkyController();
  }
})();