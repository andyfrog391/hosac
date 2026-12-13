// Horizon AI notes (Gemini, through hosac-watch → hosac-ai). Used sparingly:
//   - "🔎 What's going on?" on aircraft, ships, road closures and Severn crossings (checks recent news)
//   - "🔎 Anything reported since?" on replays and the 24-hour log (news published since the event)
//   - "🔎 About this…" on aircraft and ships (a short note, kept 30 days)
//   - a morning briefing card, 07:00–11:00, written once a day from Horizon's own data
// Answers are kept on the Worker, so asking again, or from another screen, costs nothing.
// Needs the Horizon passphrase (Settings); without it the buttons say so.
(function () {
  "use strict";
  const WATCH = "https://hosac-watch.andrew-froggatt01.workers.dev";
  const KEY_STORE = "hosac_horizon_key_v1";
  const BRIEF_DISMISS = "hz_brief_dismissed_v1";
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const passphrase = () => { try { return localStorage.getItem(KEY_STORE) || ""; } catch (_) { return ""; } };
  const headers = () => ({ "Content-Type": "application/json", "X-Horizon-Key": passphrase() });

  async function call(path, body) {
    try {
      const res = await fetch(`${WATCH}${path}`, body ? { method: "POST", headers: headers(), body: JSON.stringify(body) } : { headers: headers(), cache: "no-store" });
      return await res.json();
    } catch (err) { return { ok: false, error: "unreachable", detail: String((err && err.message) || err) }; }
  }
  function problemText(j) {
    if (!j) return "No answer.";
    if (j.error === "passphrase" || j.error === "no-passphrase-set") return "Enter the Horizon passphrase in Settings first.";
    if (j.error === "no-key") return "Gemini isn't set up yet (GEMINI_API_KEY on hosac-ai).";
    if (j.error === "unreachable") return "Couldn't reach Horizon's server.";
    if (j.error === "gemini") return "Gemini couldn't answer just now. Try again in a while (the weekly check will flag it if it keeps happening).";
    return j.detail || j.error || "Something went wrong.";
  }

  // ---- Buttons ----------------------------------------------------------------------------
  // spec: { mode: "event"|"about"|"after", kind: "aircraft"|"ship"|"road"|"bridge"|"uav"|"weather", id, title, facts: {},
  //         window: { start, end } (ms; "after" only) }
  const LABEL = { event: "🔎 What's going on?", after: "🔎 Anything reported since?", about: { aircraft: "🔎 About this aircraft", ship: "🔎 About this ship" } };
  function label(spec) { return spec.mode === "about" ? LABEL.about[spec.kind] || "🔎 About this" : spec.mode === "after" ? LABEL.after : LABEL.event; }
  function attr(spec) { return esc(JSON.stringify(spec)); }
  function buttonHtml(spec, style) {
    return `<button type="button" class="hz-ai-btn" data-hz-ai="${attr(spec)}" style="${style || ""}">${esc(label(spec))}</button>`;
  }
  function linkHtml(spec) {
    return `<a href="#" class="hz-ai-link" data-hz-ai="${attr(spec)}">${esc(label(spec))}</a>`;
  }
  // Keep one button inside `container` up to date (for cards that are refilled in place).
  function attach(container, spec, className) {
    if (!container) return;
    let b = container.querySelector(".hz-ai-btn");
    if (!spec) { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement("button");
      b.type = "button";
      b.className = `hz-ai-btn ${className || ""}`.trim();
      container.appendChild(b);
    }
    b.setAttribute("data-hz-ai", JSON.stringify(spec));
    b.textContent = label(spec);
  }

  // ---- Answer panel -----------------------------------------------------------------------
  let panel = null;
  function closePanel() { if (panel) { panel.remove(); panel = null; } }
  function openPanel(spec) {
    closePanel();
    panel = document.createElement("div");
    panel.className = "hz-ai-panel";
    panel.setAttribute("role", "dialog");
    panel.innerHTML = `
      <div class="hz-ai-card">
        <div class="hz-ai-head"><strong>${esc(label(spec).replace(/^🔎\s*/, ""))}</strong><span>${esc(spec.title || "")}</span>
          <button type="button" class="hz-ai-x" aria-label="Close">✕</button></div>
        <div class="hz-ai-body">Asking Gemini…</div>
        <div class="hz-ai-foot"></div>
      </div>`;
    panel.addEventListener("click", (e) => { if (e.target === panel || e.target.closest(".hz-ai-x")) closePanel(); });
    document.body.appendChild(panel);
    return panel;
  }
  function ago(t) {
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
  }
  async function ask(spec) {
    const p = openPanel(spec);
    const j = await call("/ai/explain", { mode: spec.mode, kind: spec.kind, id: spec.id, facts: spec.facts || {}, ...(spec.window ? { window: spec.window } : {}) });
    if (panel !== p) return; // closed meanwhile
    const body = p.querySelector(".hz-ai-body"), foot = p.querySelector(".hz-ai-foot");
    if (!j.ok) { body.textContent = problemText(j); body.classList.add("is-problem"); return; }
    body.textContent = j.text;
    const src = (j.sources || []).map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}</a>`).join(" · ");
    foot.innerHTML = `${src ? `<div>Sources: ${src}</div>` : ""}<div>Gemini · can be wrong · ${j.cached ? `from ${esc(ago(j.at))}` : "just now"}${j.usage ? ` · ${j.usage.today}/${j.usage.dayCap} today` : ""}</div>`;
  }

  // Capture phase, so it also works inside map popups (which stop clicks bubbling).
  document.addEventListener("click", (e) => {
    const el = e.target && e.target.closest && e.target.closest("[data-hz-ai]");
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    let spec = null;
    try { spec = JSON.parse(el.getAttribute("data-hz-ai")); } catch (_) {}
    if (spec && spec.kind && spec.id) ask(spec);
  }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePanel(); });

  // ---- Morning briefing --------------------------------------------------------------------
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const inWindow = () => { const d = new Date(); const m = d.getHours() * 60 + d.getMinutes(); return m >= 7 * 60 && m < 11 * 60; };
  let briefCard = null, briefFor = null, briefBusy = false;

  async function railSummary() {
    let crs = "LYD";
    try { const s = JSON.parse(localStorage.getItem("hosac_rail_station_v1")); if (s && /^[A-Z]{3}$/.test(s.crs)) crs = s.crs; } catch (_) {}
    try {
      const res = await fetch(`https://hosac-rail.andrew-froggatt01.workers.dev/?crs=${crs}&rows=10`, { cache: "no-store" });
      const b = await res.json();
      if (!b || !b.ok) return null;
      const svcs = (b.services || []).slice(0, 10);
      return {
        station: b.station || crs,
        next: svcs.slice(0, 4).map((s) => `${s.std} to ${s.destination} (${s.cancelled ? "cancelled" : s.etd})`),
        problems: svcs.filter((s) => s.cancelled || (s.etd && !/on time/i.test(s.etd))).map((s) => `${s.std} ${s.destination}: ${s.cancelled ? `cancelled${s.cancelReason ? ` (${s.cancelReason})` : ""}` : `${s.etd}${s.delayReason ? ` (${s.delayReason})` : ""}`}`).slice(0, 4),
        notices: (b.messages || []).slice(0, 2).map((m) => String(m).slice(0, 200))
      };
    } catch (_) { return null; }
  }
  async function gather() {
    const w = window.latestWeatherData || {};
    const cur = w.current || {}, daily = w.daily || {}, hourly = w.hourly || {};
    const today = todayStr();
    let rainChance = null, windMax = null;
    (hourly.time || []).forEach((t, i) => {
      if (String(t).slice(0, 10) !== today) return;
      const h = Number(String(t).slice(11, 13));
      if (h < 7 || h > 21) return;
      rainChance = Math.max(rainChance || 0, Number(hourly.precipitation_probability && hourly.precipitation_probability[i]) || 0);
      windMax = Math.max(windMax || 0, Number(hourly.wind_speed_10m && hourly.wind_speed_10m[i]) || 0);
    });
    const met = (window.latestMetOfficeAlerts || []).map((a) => ({ level: a.level || a.severity, type: a.weatherType || a.title, coversHome: Boolean(a.inside), until: a.expires }));
    const flood = (window.latestFloodAlerts || []).slice(0, 4).map((f) => f.title || f.description || f.area || "Flood alert");
    let bridges = null;
    try {
      const b = window.HOSACTraffic && window.HOSACTraffic.bridges();
      if (b) bridges = Object.fromEntries(Object.entries(b).map(([k, v]) => [v.name || k, { status: v.status, directions: v.directions, why: (v.now || []).map((x) => [x.cause, x.end ? `until ${x.end}` : ""].filter(Boolean).join(" ")).slice(0, 2) }]));
    } catch (_) {}
    let overnight = [];
    try {
      const log = (window.HOSACEmergency && window.HOSACEmergency.log && window.HOSACEmergency.log()) || [];
      const since = Date.now() - 12 * 3600e3;
      overnight = log.filter((e) => (e.last || e.start) >= since).slice(0, 8).map((e) => `${e.kind}: ${e.name} · ${e.label}${e.ended ? " (ended)" : " (still active)"}`);
    } catch (_) {}
    return {
      place: (window.currentLocation && window.currentLocation.name) || "Lydney",
      weatherNow: { tempC: cur.temperature_2m, windMph: cur.wind_speed_10m, gustMph: cur.wind_gusts_10m, cloudPct: cur.cloud_cover, code: cur.weather_code },
      today: { maxC: daily.temperature_2m_max && daily.temperature_2m_max[0], minC: daily.temperature_2m_min && daily.temperature_2m_min[0], rainChancePct: rainChance, windMaxMph: windMax, sunset: daily.sunset && String(daily.sunset[0]).slice(11, 16) },
      metOfficeWarnings: met, floodAlerts: flood, severnCrossings: bridges, trains: await railSummary(), overnight
    };
  }
  function showBrief(j) {
    if (!briefCard) {
      briefCard = document.createElement("div");
      briefCard.className = "hz-brief";
      document.body.appendChild(briefCard);
      briefCard.addEventListener("click", (e) => {
        if (e.target.closest(".hz-brief-x")) {
          try { localStorage.setItem(BRIEF_DISMISS, todayStr()); } catch (_) {}
          briefCard.remove(); briefCard = null;
        }
      });
    }
    const lines = String(j.text || "").split(/\n+/).map((l) => l.trim()).filter(Boolean).slice(0, 6);
    briefCard.innerHTML = `<div class="hz-brief-head"><strong>☀ Morning briefing</strong><button type="button" class="hz-brief-x" aria-label="Dismiss">✕</button></div>
      ${lines.map((l) => `<div class="hz-brief-line">${esc(l)}</div>`).join("")}
      <div class="hz-brief-foot">Gemini, from Horizon's data · ${esc(new Date(j.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</div>`;
  }
  async function checkBriefing() {
    const today = todayStr();
    let dismissed = null;
    try { dismissed = localStorage.getItem(BRIEF_DISMISS); } catch (_) {}
    if (!inWindow() || dismissed === today || !passphrase()) { if (briefCard && !inWindow()) { briefCard.remove(); briefCard = null; } return; }
    if (briefFor === today && briefCard) return;
    if (briefBusy) return;
    briefBusy = true;
    try {
      // Another screen may already have had it written: look first, then write it if needed.
      let j = await call("/ai/briefing", { peek: true });
      if (!j.ok && j.error === "none-yet") {
        // Give the feeds a moment after waking so the briefing has fresh data.
        if (!window.latestWeatherData) return;
        j = await call("/ai/briefing", { data: await gather() });
      }
      if (j.ok) { briefFor = today; showBrief(j); }
    } finally { briefBusy = false; }
  }
  setTimeout(checkBriefing, 20000);
  setInterval(checkBriefing, 5 * 60 * 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) setTimeout(checkBriefing, 15000); });

  // "Anything reported since?" for something that happened earlier (replays, the 24-hour log).
  function afterSpec(o) {
    const start = Number(o.start), end = Number(o.end) || Number(o.start);
    if (!Number.isFinite(start) || !o.kind) return null;
    const fmt = (t) => new Date(t).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    return { mode: "after", kind: o.kind, id: `${String(o.id || o.title || "x").slice(0, 50)}:${Math.round(start / 60000)}`, title: o.title || "",
      window: { start, end }, facts: { ...(o.facts || {}), seen: `${fmt(start)} to ${fmt(end)}` } };
  }

  window.HorizonAI = { buttonHtml, linkHtml, attach, ask, afterSpec, checkBriefing, usage: () => call("/ai/usage") };
})();
