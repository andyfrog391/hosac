/* HOSAC Rail panel (right half of the Transport screen)
 *   - live departure board for a nearby station: times, delays, platforms, cancellations,
 *     number of coaches and how busy the train is (where the operator reports it)
 *   - nearest stations to the current GPS / locked location, plus a station search
 *   - railway map (OpenRailwayMap over OpenStreetMap) with the stations marked
 *   - button out to the Signalbox live train map
 * Departures come from National Rail (Darwin, via the Rail Data Marketplace) through HOSAC's
 * own Cloudflare worker, which holds the API key.
 */
(function () {
  "use strict";

  const RAIL_WORKER_URL = "https://hosac-rail.andrew-froggatt01.workers.dev";
  const STATION_KEY = "hosac_rail_station_v1";     // { crs, lat, lon } chosen station + where you were
  const REFRESH_MS = 60 * 1000;
  const NEAREST_COUNT = 4;
  const KEEP_CHOICE_KM = 60;                         // a chosen station is kept while you stay within this
  const ROWS = 12;

  const STATIONS = Array.isArray(window.HOSAC_RAIL_STATIONS) ? window.HOSAC_RAIL_STATIONS : []; // [name, lat, lon, crs]
  const byCrs = new Map(STATIONS.map((s) => [s[3], s]));

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const BTN = "background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:4px 10px;font-size:12px;font-weight:600;cursor:pointer;text-decoration:none;white-space:nowrap;";
  const BTN_ON = "background:#7c2d12;border-color:#fb923c;color:#fff7ed;";

  let root = null, map = null, markers = null, timer = null, lastBoard = null, lastError = null, loading = false, expanded = null;

  function here() {
    const loc = window.currentLocation || {};
    const lat = Number(loc.lat), lon = Number(loc.lon);
    return loc.lat != null && Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : { lat: 51.725, lon: -2.533 };
  }

  function km(aLat, aLon, bLat, bLon) {
    const R = 6371, d = Math.PI / 180;
    const x = Math.sin(((bLat - aLat) * d) / 2) ** 2 + Math.cos(aLat * d) * Math.cos(bLat * d) * Math.sin(((bLon - aLon) * d) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }

  function nearest(n) {
    const { lat, lon } = here();
    return STATIONS.map((s) => ({ s, d: km(lat, lon, s[1], s[2]) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, n);
  }

  function chosenCrs() {
    const { lat, lon } = here();
    try {
      const saved = JSON.parse(localStorage.getItem(STATION_KEY));
      if (saved && byCrs.has(saved.crs) && km(lat, lon, saved.lat, saved.lon) < KEEP_CHOICE_KM) return saved.crs;
    } catch (_) {}
    const n = nearest(1)[0];
    return n ? n.s[3] : "LYD";
  }

  function choose(crs) {
    if (!byCrs.has(crs)) return;
    const { lat, lon } = here();
    try { localStorage.setItem(STATION_KEY, JSON.stringify({ crs, lat, lon })); } catch (_) {}
    lastBoard = null;
    lastError = null;
    expanded = null;
    render(root);
  }

  // ---------- departure board ----------
  const toMin = (hhmm) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };

  const trainKey = (s) => s.serviceId || `${s.std}|${s.destination}`;

  function statusOf(svc) {
    if (svc.cancelled || /cancel/i.test(svc.etd || "")) return { text: "Cancelled", color: "#f87171", late: null };
    const etd = String(svc.etd || "").trim();
    if (/^on time$/i.test(etd)) return { text: "On time", color: "#4ade80", late: 0 };
    if (/^delayed$/i.test(etd)) return { text: "Delayed", color: "#fbbf24", late: null };
    const a = toMin(svc.std), b = toMin(etd);
    if (a != null && b != null) {
      let late = b - a;
      if (late < -720) late += 1440; // past midnight
      if (late <= 0) return { text: "On time", color: "#4ade80", late: 0 };
      return { text: `${etd} (+${late})`, color: late >= 5 ? "#fbbf24" : "#fde68a", late };
    }
    return { text: etd || "—", color: "#cbd5e1", late: null };
  }

  function busyText(pct) {
    if (pct == null) return null;
    if (pct < 30) return { t: "Quiet", c: "#4ade80" };
    if (pct < 70) return { t: "Busy", c: "#fbbf24" };
    return { t: "Very busy", c: "#f87171" };
  }

  function boardHtml() {
    if (lastError) {
      const notSetUp = lastError === "not-configured" || lastError === "unreachable";
      const crs = chosenCrs();
      return `<div style="padding:12px;border:1px dashed #475569;border-radius:8px;color:#cbd5e1;font-size:12px;line-height:1.5;">
        ${notSetUp
          ? `<b style="color:#fbbf24;">Live departures aren't switched on yet.</b><br>They need HOSAC's rail worker (hosac-rail) with a Realtime Trains token or a National Rail data key. Until then, use the National Rail board:`
          : lastError === "bad-key"
            ? `<b style="color:#f87171;">The train data service refused HOSAC's key.</b><br>Check the RTT_TOKEN / RDM_LDB_KEY secret on the hosac-rail worker. Meanwhile:`
            : lastError === "rate-limited"
            ? `<b style="color:#fbbf24;">Too many requests to the train data service this hour.</b> HOSAC will try again shortly. Meanwhile:`
            : `<b style="color:#f87171;">Couldn't get live departures just now.</b> HOSAC will try again in a minute. Meanwhile:`}
        <div style="margin-top:8px;"><a href="https://www.nationalrail.co.uk/live-trains/departures/${esc(crs.toLowerCase())}/" target="_blank" rel="noopener" style="${BTN}">National Rail departures ↗</a></div>
      </div>`;
    }
    if (!lastBoard) return `<div style="padding:12px;color:#94a3b8;font-size:12px;">Loading departures…</div>`;
    const b = lastBoard;
    const msgs = (b.messages || []).slice(0, 2).map((m) =>
      `<div style="padding:6px 8px;border-radius:6px;background:#422006;border:1px solid #b45309;color:#fde68a;font-size:11px;margin-bottom:6px;">⚠ ${esc(m.length > 260 ? m.slice(0, 257) + "…" : m)}</div>`).join("");
    if (!b.services || !b.services.length) {
      return `${msgs}<div style="padding:12px;color:#94a3b8;font-size:12px;">No departures from ${esc(b.station)} in the next couple of hours.</div>`;
    }
    const rows = b.services.map((s, i) => {
      const st = statusOf(s);
      const busy = busyText(s.loading);
      const open = expanded === i;
      const reason = s.cancelled ? s.cancelReason : s.delayReason;
      const calling = (s.callingAt || []).map((c) =>
        `${esc(c.name)} <span style="color:#94a3b8;">${esc(c.st || "")}${c.et && c.et !== "On time" && c.et !== c.st ? ` <span style="color:${/cancel/i.test(c.et) ? "#f87171" : "#fbbf24"};">${esc(c.et)}</span>` : ""}</span>`).join(" · ");
      return `<tr data-rail-row="${i}" style="cursor:pointer;border-top:1px solid #1e293b;${s.cancelled ? "opacity:0.75;" : ""}">
          <td style="padding:6px 6px;font-weight:800;font-variant-numeric:tabular-nums;color:#f8fafc;${s.cancelled ? "text-decoration:line-through;" : ""}">${esc(s.std || "")}</td>
          <td style="padding:6px 6px;">
            <div style="font-weight:700;color:#f8fafc;">${s.bus ? "🚌 " : ""}${esc(s.destination || "—")}${s.via ? ` <span style="font-weight:500;color:#94a3b8;">${esc(s.via)}</span>` : ""}</div>
            <div style="font-size:10px;color:#64748b;">${esc(s.operator || "")}</div>
          </td>
          <td style="padding:6px 6px;text-align:center;font-weight:700;color:#e2e8f0;">${esc(s.platform || "–")}</td>
          <td style="padding:6px 6px;font-weight:700;color:${st.color};white-space:nowrap;">${esc(st.text)}${s.liveStatus && !s.cancelled ? `<div style="font-size:10px;font-weight:600;color:#7dd3fc;">${esc(s.liveStatus)}</div>` : ""}</td>
          <td style="padding:6px 6px;white-space:nowrap;color:#cbd5e1;" title="${s.coaches ? `${s.coaches} coaches` : "Coach count not reported"}">${s.coaches ? `${s.coaches} 🚃` : "–"}${busy ? `<div style="font-size:10px;color:${busy.c};">${busy.t}</div>` : ""}</td>
        </tr>
        ${open ? `<tr><td></td><td colspan="4" style="padding:2px 6px 8px;font-size:11px;color:#cbd5e1;line-height:1.5;">
          ${reason ? `<div style="color:${s.cancelled ? "#fca5a5" : "#fde68a"};margin-bottom:3px;">${esc(reason)}</div>` : ""}
          ${s.origin ? `<div style="color:#94a3b8;">From ${esc(s.origin)}</div>` : ""}
          ${calling ? `<div><span style="color:#94a3b8;">Calling at:</span> ${calling}</div>`
            : s.callingState === "loading" ? `<div style="color:#94a3b8;">Loading calling points…</div>`
            : s.callingState === "failed" ? `<div style="color:#94a3b8;">Calling points aren't available right now.</div>` : ""}
          ${s.bus ? `<div style="color:#fbbf24;">Replacement bus, not a train.</div>` : ""}
          ${s.coaches ? `<div style="color:#94a3b8;">${s.coaches} coaches${s.loading != null ? ` · about ${s.loading}% full` : ""}</div>` : ""}
        </td></tr>` : ""}`;
    }).join("");
    const updated = b.generatedAt ? new Date(b.generatedAt) : null;
    return `${msgs}
      <table style="width:100%;border-collapse:collapse;font-size:12px;">
        <thead><tr style="color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:0.05em;text-align:left;">
          <th style="padding:4px 6px;">Due</th><th style="padding:4px 6px;">To</th><th style="padding:4px 6px;text-align:center;">Plat</th><th style="padding:4px 6px;">Expected</th><th style="padding:4px 6px;">Coaches</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div style="font-size:10px;color:#64748b;margin-top:4px;">Tap a train for calling points and reasons for delays. Data: ${b.source === "rtt" ? "Realtime Trains" : "National Rail Enquiries"}.${updated && !isNaN(updated) ? ` Updated ${updated.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.` : ""}</div>`;
  }

  function paintBoard() {
    const el = root && root.querySelector("#v2-rail-board");
    if (!el) return;
    const scroll = el.scrollTop;
    el.innerHTML = boardHtml();
    el.scrollTop = scroll;
    el.querySelectorAll("[data-rail-row]").forEach((tr) => tr.addEventListener("click", () => {
      const i = Number(tr.getAttribute("data-rail-row"));
      expanded = expanded === i ? null : i;
      paintBoard();
      if (expanded === i) loadCalling(lastBoard && lastBoard.services ? lastBoard.services[i] : null);
    }));
  }

  // Realtime Trains boards don't include calling points; fetch them for a train when it's tapped.
  async function loadCalling(svc) {
    if (!svc || !svc.serviceId || (svc.callingAt && svc.callingAt.length) || svc.callingState) return;
    svc.callingState = "loading";
    paintBoard();
    try {
      const crs = lastBoard.crs || chosenCrs();
      const res = await fetch(`${RAIL_WORKER_URL}/?crs=${encodeURIComponent(crs)}&service=${encodeURIComponent(svc.serviceId)}`, { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) {
        svc.callingAt = data.callingAt || [];
        svc.callingState = svc.callingAt.length ? "done" : "failed";
      } else {
        svc.callingState = "failed";
      }
    } catch (_) {
      svc.callingState = "failed";
    }
    paintBoard();
  }

  async function loadBoard() {
    if (!root || !document.body.contains(root)) return stop();
    if (loading) return;
    loading = true;
    const crs = chosenCrs();
    try {
      const res = await fetch(`${RAIL_WORKER_URL}/?crs=${encodeURIComponent(crs)}&rows=${ROWS}`, { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (crs !== chosenCrs()) return; // station changed while loading
      if (res.ok && data && data.ok) {
        // Keep an opened train open (and its calling points) across the minute-by-minute refresh.
        const prev = new Map(((lastBoard && lastBoard.services) || []).map((s) => [trainKey(s), s]));
        const openKey = expanded != null && lastBoard && lastBoard.services && lastBoard.services[expanded] ? trainKey(lastBoard.services[expanded]) : null;
        for (const s of data.services || []) {
          const old = prev.get(trainKey(s));
          if (old && (!s.callingAt || !s.callingAt.length) && old.callingAt && old.callingAt.length) {
            s.callingAt = old.callingAt;
            s.callingState = old.callingState;
          }
        }
        const idx = openKey ? (data.services || []).findIndex((s) => trainKey(s) === openKey) : -1;
        expanded = idx >= 0 ? idx : null;
        lastBoard = data;
        lastError = null;
      } else {
        lastError = (data && data.error) || `http-${res.status}`;
      }
    } catch (_) {
      // Worker not deployed yet (or offline): fetch fails outright.
      if (!lastBoard) lastError = "unreachable";
    } finally {
      loading = false;
    }
    paintBoard();
  }

  // ---------- map ----------
  function buildMap() {
    const el = root && root.querySelector("#v2-rail-map");
    if (!el || typeof L === "undefined") return;
    if (map) { try { map.remove(); } catch (_) {} map = null; }
    const crs = chosenCrs();
    const st = byCrs.get(crs);
    const { lat, lon } = here();
    map = L.map(el, { zoomControl: true, attributionControl: true }).setView(st ? [st[1], st[2]] : [lat, lon], 11);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 18, className: "v2-rail-base",
      attribution: "© OpenStreetMap contributors"
    }).addTo(map);
    L.tileLayer("https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png", {
      maxZoom: 18, subdomains: "abc", opacity: 0.9,
      attribution: 'Rail map: <a href="https://www.openrailwaymap.org/" target="_blank" rel="noopener">OpenRailwayMap</a> (CC-BY-SA)'
    }).addTo(map);
    L.circleMarker([lat, lon], { radius: 5, color: "#0f172a", weight: 2, fillColor: "#38bdf8", fillOpacity: 1, interactive: false }).addTo(map);
    markers = L.layerGroup().addTo(map);
    const drawStations = () => {
      markers.clearLayers();
      const b = map.getBounds().pad(0.2);
      for (const s of STATIONS) {
        if (!b.contains([s[1], s[2]])) continue;
        const isSel = s[3] === chosenCrs();
        L.circleMarker([s[1], s[2]], {
          radius: isSel ? 8 : 5, color: isSel ? "#fb923c" : "#e2e8f0", weight: 2,
          fillColor: isSel ? "#f97316" : "#334155", fillOpacity: 1
        }).bindTooltip(`${s[0]} (${s[3]})`, { direction: "top" })
          .on("click", () => choose(s[3]))
          .addTo(markers);
      }
    };
    map.on("moveend", drawStations);
    drawStations();
    setTimeout(() => { try { map.invalidateSize(); } catch (_) {} }, 150);
  }

  // ---------- panel ----------
  function render(container) {
    if (!container) return;
    root = container;
    const crs = chosenCrs();
    const st = byCrs.get(crs);
    const near = nearest(NEAREST_COUNT);
    lastNearKey = near.map(({ s }) => s[3]).join(",") + "|" + crs;
    const { lat, lon } = here();
    const chips = near.map(({ s, d }) => {
      const on = s[3] === crs;
      return `<button type="button" data-rail-crs="${esc(s[3])}" style="${BTN}${on ? BTN_ON : ""}" aria-pressed="${on}">${esc(s[0])} <span style="opacity:0.7;font-weight:500;">${(d * 0.621371).toFixed(1)} mi</span></button>`;
    });
    if (st && !near.some(({ s }) => s[3] === crs)) {
      chips.unshift(`<button type="button" data-rail-crs="${esc(crs)}" style="${BTN}${BTN_ON}" aria-pressed="true">${esc(st[0])} <span style="opacity:0.7;font-weight:500;">${(km(lat, lon, st[1], st[2]) * 0.621371).toFixed(0)} mi</span></button>`);
    }

    container.innerHTML = `
      <div class="v2-rail" style="display:flex;flex-direction:column;gap:8px;height:100%;min-height:0;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <span style="font-size:13px;font-weight:800;color:#fdba74;">🚆 ${esc(st ? st[0] : crs)} departures</span>
          <span style="flex:1 1 auto;"></span>
          <button type="button" id="v2-rail-live" style="${BTN}" title="Signalbox live train map, centred on you (opens in its own window)">🛰 Live train map ↗</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          ${chips.join("")}
          <input id="v2-rail-search" list="v2-rail-stations" placeholder="Other station…" autocomplete="off"
            style="width:150px;padding:4px 8px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:12px;">
          <datalist id="v2-rail-stations"></datalist>
        </div>
        <div id="v2-rail-board" style="flex:1 1 55%;min-height:180px;overflow-y:auto;border:1px solid #334155;border-radius:8px;padding:6px;background:#020617;">${boardHtml()}</div>
        <div id="v2-rail-map" style="flex:1 1 45%;min-height:180px;border:1px solid #334155;border-radius:8px;overflow:hidden;background:#020617;"></div>
        <p style="margin:0;font-size:10px;color:#64748b;">Departures: Realtime Trains or National Rail Enquiries. Stations: uk-railway-stations (ODbL) by David Wheatley &amp; Trainline EU. Track map: OpenRailwayMap.</p>
      </div>`;

    container.querySelectorAll("[data-rail-crs]").forEach((b) => b.addEventListener("click", () => choose(b.getAttribute("data-rail-crs"))));
    container.querySelector("#v2-rail-live").addEventListener("click", () => {
      if (typeof window.openTrainMap === "function") window.openTrainMap();
    });

    // Station search: fill the suggestions lazily (2,600 stations) and pick on an exact match.
    const search = container.querySelector("#v2-rail-search");
    const list = container.querySelector("#v2-rail-stations");
    search.addEventListener("focus", () => {
      if (list.childElementCount) return;
      list.innerHTML = STATIONS.map((s) => `<option value="${esc(s[0])} (${s[3]})"></option>`).join("");
    }, { once: true });
    const pickFromSearch = () => {
      const v = search.value.trim();
      const m = /\(([A-Za-z]{3})\)\s*$/.exec(v);
      let code = m ? m[1].toUpperCase() : null;
      if (!code && /^[A-Za-z]{3}$/.test(v)) code = v.toUpperCase();
      if (!code) {
        const hit = STATIONS.find((s) => s[0].toLowerCase() === v.toLowerCase());
        if (hit) code = hit[3];
      }
      if (code && byCrs.has(code)) choose(code);
    };
    search.addEventListener("change", pickFromSearch);
    search.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); pickFromSearch(); } });

    buildMap();
    paintBoard();
    if (!lastBoard || lastBoard.crs !== crs) loadBoard();
    clearInterval(timer);
    timer = setInterval(loadBoard, REFRESH_MS);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    if (map) { try { map.remove(); } catch (_) {} map = null; }
    root = null;
  }

  // Moving somewhere new: the nearest stations change, so redraw if the panel is open.
  // GPS updates arrive often, so only redraw when the list of nearest stations actually changes.
  let lastNearKey = "";
  window.addEventListener("hosac:location-updated", () => {
    if (!root || !document.body.contains(root)) return;
    const key = nearest(NEAREST_COUNT).map(({ s }) => s[3]).join(",") + "|" + chosenCrs();
    if (key === lastNearKey) return;
    lastNearKey = key;
    render(root);
  });

  window.HOSACRail = { render, stop };
})();
