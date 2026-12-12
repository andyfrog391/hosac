/* HOSAC aurora: real aurora conditions for your location.
 *
 * Every 5 minutes asks the hosac-aurora Worker for:
 *   - AuroraWatch UK's alert level (green / yellow / amber / red), from Lancaster University's
 *     magnetometers. This is the UK's own aurora alert service.
 *   - NOAA's OVATION forecast: chance of visible aurora at your location and in the band to your
 *     north for the next ~30 minutes.
 *   - The planetary Kp index now, and the highest forecast for the next 12 hours.
 * and combines them with darkness (Sun's height, from astronomy-engine) and HOSAC's cloud cover, so
 * the answer is "could you actually see it from here, now?".
 *
 * Publishes window.HOSAC_aurora (see summary()) and fires "hosac:aurora" when it changes.
 * Used by: alerts.js (aurora alert), live-sky.js (glow + "look north" arrow), astronomy.js (Aurora tab).
 */
(function () {
  "use strict";

  const WORKER_URL = "https://hosac-aurora.andrew-froggatt01.workers.dev";
  const POLL_MS = 5 * 60 * 1000;      // AuroraWatch asks each client to wait at least 3 minutes
  const RETRY_MS = 60 * 1000;
  const LEVELS = {
    green: { label: "Green", meaning: "No significant activity", color: "#22c55e", rank: 0 },
    yellow: { label: "Yellow", meaning: "Minor activity: aurora may be visible from Scotland, and on camera from northern England and Northern Ireland", color: "#facc15", rank: 1 },
    amber: { label: "Amber", meaning: "Possible aurora: likely visible from Scotland, northern England and Northern Ireland, possibly elsewhere in the UK, and on camera from anywhere in the UK", color: "#f59e0b", rank: 2 },
    red: { label: "Red", meaning: "Aurora likely: visible by eye and on camera from anywhere in the UK", color: "#ef4444", rank: 3 }
  };

  let data = null, fetchedAt = 0, lastError = null, timer = null;
  let current = null;

  function coords() {
    const loc = window.currentLocation || {};
    const lat = Number(loc.lat), lon = Number(loc.lon);
    return {
      lat: Number.isFinite(lat) && loc.lat != null ? lat : 51.725,
      lon: Number.isFinite(lon) && loc.lon != null ? lon : -2.533,
      name: String(loc.name || window.currentLocationName || "your location")
    };
  }

  function sunAltitude(lat, lon) {
    const A = window.Astronomy;
    if (!A) return null;
    try {
      const date = new Date();
      const obs = new A.Observer(lat, lon, 0);
      const eq = A.Equator("Sun", date, obs, true, true);
      return A.Horizon(date, obs, eq.ra, eq.dec, "normal").altitude;
    } catch (_) { return null; }
  }

  // "Could you see it from here now?" from activity + darkness + cloud.
  function summary() {
    const c = coords();
    const ws = window.hosacWeatherSummary || {};
    const cloud = typeof ws.cloudCover === "number" ? ws.cloudCover : null;
    const raining = ws.rainState === "ACTIVE";
    const sun = sunAltitude(c.lat, c.lon);
    const dark = sun != null ? sun < -12 : null;
    const twilight = sun != null && sun < -6 && sun >= -12;

    const aw = data && data.aurorawatch;
    const level = aw && LEVELS[aw.status] ? aw.status : null;
    const ov = data && data.ovation;
    const ovNorth = ov && Number.isFinite(ov.north) ? ov.north : null;
    const ovHere = ov && Number.isFinite(ov.here) ? ov.here : null;
    const kpNow = data && data.kp && data.kp.now ? data.kp.now.kp : null;
    const kpMax = data && data.kp && data.kp.forecast ? data.kp.forecast.maxNext12h : null;

    // Activity strong enough to reach this far south?
    // Red alert, or NOAA giving a real chance in the band to the north, means a display is likely to
    // be in reach; amber (or a smaller NOAA chance) means it's possible, low on the horizon or on a camera.
    const rank = level ? LEVELS[level].rank : -1;
    let activity = "none";
    if (rank >= 3 || (ovNorth != null && ovNorth >= 25) || (ovHere != null && ovHere >= 10)) activity = "strong";
    else if (rank >= 2 || (ovNorth != null && ovNorth >= 10) || (kpNow != null && kpNow >= 6)) activity = "moderate";
    else if (rank >= 1 || (ovNorth != null && ovNorth >= 4) || (kpNow != null && kpNow >= 5)) activity = "minor";

    const cloudy = raining || (cloud != null && cloud >= 80);
    let state, headline;
    if (!data) { state = "unknown"; headline = lastError ? "Aurora data unavailable" : "Checking aurora conditions…"; }
    else if (activity === "none") { state = "none"; headline = "No aurora expected"; }
    else if (dark === false && !twilight) { state = "daylight"; headline = activity === "minor" ? "Minor activity (daylight)" : "Aurora activity — wait for darkness"; }
    else if (cloudy) { state = "cloudy"; headline = activity === "minor" ? "Minor activity, but cloudy" : "Aurora activity — but your sky is cloudy"; }
    else if (activity === "strong") { state = "likely"; headline = "Aurora likely visible from here"; }
    else if (activity === "moderate") { state = "possible"; headline = "Aurora possible — low in the north"; }
    else { state = "minor"; headline = "Minor activity — unlikely this far south"; }

    const hemi = c.lat >= 0 ? "north" : "south";
    return {
      state, headline, activity, level, levelInfo: level ? LEVELS[level] : null,
      ovNorth, ovHere, kpNow, kpMax, cloud, raining, sunAlt: sun, dark, twilight,
      lookAz: c.lat >= 0 ? 0 : 180, lookText: `Look ${hemi}, low over the horizon (about 5–25° up), away from lights`,
      alertWorthy: state === "likely" || state === "possible",
      place: c.name, data, fetchedAt, error: lastError,
      activityHistory: aw && Array.isArray(aw.activity) ? aw.activity : [],
      thresholds: aw && aw.thresholds ? aw.thresholds : null
    };
  }

  function publish() {
    const s = summary();
    const key = [s.state, s.level, s.ovNorth, s.kpNow, s.cloud, s.dark].join("|");
    window.HOSAC_aurora = s;
    if (!current || current._key !== key) {
      s._key = key;
      current = s;
      try { window.dispatchEvent(new CustomEvent("hosac:aurora", { detail: s })); } catch (_) {}
    }
  }

  const fh = (k, st, d) => { try { if (window.HOSAC_V2 && window.HOSAC_V2.updateFeedHealth) window.HOSAC_V2.updateFeedHealth(k, st, d); } catch (_) {} };
  async function poll() {
    clearTimeout(timer);
    const c = coords();
    try {
      const res = await fetch(`${WORKER_URL}/?lat=${c.lat.toFixed(2)}&lon=${c.lon.toFixed(2)}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (!j || !j.ok) throw new Error(j && j.error ? j.error : "bad reply");
      data = j;
      fetchedAt = Date.now();
      lastError = null;
      const errs = j.errors || [];
      fh("aurora", errs.length >= 3 ? "cached" : "live", errs.length ? `${5 - errs.length}/5 sources answered (${errs.map((e) => e.split(":")[0]).join(", ")} failed)` : "All 5 sources answered");
      timer = setTimeout(poll, POLL_MS);
    } catch (err) {
      lastError = String(err && err.message || err);
      fh("aurora", data ? "cached" : "offline", `Worker: ${lastError}${data ? " · showing last good data" : ""}`);
      timer = setTimeout(poll, data ? POLL_MS : RETRY_MS);
    }
    publish();
  }

  window.HOSACAurora = { refresh: poll, summary, LEVELS, WORKER_URL };
  window.HOSAC_aurora = summary();
  // Darkness and cloud change between polls, so re-judge every minute.
  setInterval(publish, 60 * 1000);
  window.addEventListener("hosac:location-updated", () => setTimeout(poll, 2000));
  window.addEventListener("hosac:refresh-all", () => poll());
  setTimeout(poll, 3000);
})();
