/* HOSAC traffic: Severn crossings status plus incidents and roadworks on nearby motorways and
   major A-roads (National Highways, via the hosac-roads Worker).
   - "🌉 Severn" slot in the alerts strip: both bridges at a glance, coloured when restricted/closed.
   - Traffic view: bridge cards (by direction, with tonight's planned closures), map, and lists of
     what's happening now and roadworks in the next 24 hours.
   - Alert when either bridge closes. Health is reported by emergency.js ("roads"). */
(() => {
  "use strict";

  const URL_BASE = "https://hosac-roads.andrew-froggatt01.workers.dev";
  const RADIUS_KM = 60;
  const BRIDGES_POLL_MS = 3 * 60 * 1000;
  const LIST_POLL_MS = 5 * 60 * 1000;

  let bridges = null, bridgesAt = 0, bridgesError = null;
  let items = [], itemsAt = 0, itemsError = null, attribution = "Contains National Highways information licensed under the Open Government Licence v3.0";
  let bTimer = null, lTimer = null;
  let root = null, map = null, layer = null, fitted = false, viewTimer = null;

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function home() {
    const l = window.currentLocation || {};
    const lat = Number(l.lat), lon = Number(l.lon);
    return Number.isFinite(lat) && Number.isFinite(lon) && l.lat != null ? { lat, lon } : { lat: 51.7344, lon: -2.5307 };
  }
  const tm = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); };
  function when(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const today = new Date().toDateString() === d.toDateString();
    const tomorrow = new Date(Date.now() + 86400e3).toDateString() === d.toDateString();
    return `${today ? "" : tomorrow ? "tomorrow " : d.toLocaleDateString([], { weekday: "short" }) + " "}${tm(iso)}`;
  }
  function ago(ms) {
    if (!ms) return "";
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    return s < 90 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
  }

  // ---------- data ----------
  async function pollBridges() {
    clearTimeout(bTimer);
    try {
      const res = await fetch(`${URL_BASE}/bridges`, { cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j || !j.ok) throw new Error((j && (j.error === "no-key" ? "no-key" : j.detail || j.error)) || `HTTP ${res.status}`);
      bridges = j.bridges;
      bridgesAt = Date.now();
      bridgesError = null;
    } catch (err) {
      bridgesError = String((err && err.message) || err);
    }
    bTimer = setTimeout(pollBridges, BRIDGES_POLL_MS);
    publish();
  }
  async function pollList() {
    clearTimeout(lTimer);
    const h = home();
    try {
      const res = await fetch(`${URL_BASE}/?lat=${h.lat.toFixed(3)}&lon=${h.lon.toFixed(3)}&r=${RADIUS_KM}&planned=1`, { cache: "no-store" });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j || !j.ok) throw new Error((j && (j.error === "no-key" ? "no-key" : j.detail || j.error)) || `HTTP ${res.status}`);
      items = j.incidents || [];
      itemsAt = Date.now();
      itemsError = null;
      if (j.attribution) attribution = j.attribution;
    } catch (err) {
      itemsError = String((err && err.message) || err);
    }
    lTimer = setTimeout(pollList, root ? 3 * 60 * 1000 : LIST_POLL_MS);
    if (root) paint();
  }

  // ---------- strip slot ----------
  const ST = {
    open: { label: "Open", color: "#22c55e", bg: "", border: "" },
    restricted: { label: "Restricted", color: "#f59e0b", bg: "#78350f", border: "#f59e0b" },
    closed: { label: "Closed", color: "#ef4444", bg: "#7f1d1d", border: "#ef4444" }
  };
  const SHORT = { m48: "M48", m4: "M4" };
  const DIR = { eastbound: "EB", westbound: "WB" };
  function bridgeShort(key, b) {
    if (!b || b.status === "open") return null;
    const d = b.directions || {};
    const dirs = Object.keys(DIR).filter((k) => d[k] === b.status);
    return `${SHORT[key]} ${b.status === "closed" ? "closed" : "restricted"}${dirs.length === 1 ? ` ${DIR[dirs[0]]}` : ""}`;
  }
  function publish() {
    const val = document.getElementById("alert-summary-severn");
    const btn = document.getElementById("alert-slot-severn");
    if (val) {
      if (!bridges) val.textContent = bridgesError === "no-key" ? "Not set up" : bridgesError ? "No data" : "…";
      else {
        const bits = ["m48", "m4"].map((k) => bridgeShort(k, bridges[k])).filter(Boolean);
        val.textContent = bits.length ? bits.join(" · ") : "Both open";
      }
    }
    if (btn) {
      const worst = !bridges ? "open" : ["closed", "restricted"].find((s) => ["m48", "m4"].some((k) => bridges[k] && bridges[k].status === s)) || "open";
      btn.style.background = ST[worst].bg;
      btn.style.borderColor = ST[worst].border;
      btn.title = bridges ? ["m48", "m4"].map((k) => `${bridges[k].name}: ${ST[bridges[k].status].label}`).join(" · ") : "Severn crossings";
    }
    try { window.dispatchEvent(new CustomEvent("hosac:traffic")); } catch (_) {}
    if (root) paint();
  }

  // ---------- alerts (read by alerts.js) ----------
  function alertEvents() {
    if (!bridges) return [];
    const day = new Date().toISOString().slice(0, 10);
    const out = [];
    for (const k of ["m48", "m4"]) {
      const b = bridges[k];
      if (!b || b.status !== "closed") continue;
      const dirs = Object.keys(DIR).filter((d) => b.directions[d] === "closed");
      const why = (b.now.find((x) => x.full) || {}).cause;
      out.push({
        key: `bridge:${k}:${dirs.join("+")}:${day}`, kind: "bridge", category: "traffic", urgent: false, alarm: false,
        title: `🌉 ${b.name} closed${dirs.length === 1 ? ` ${dirs[0]}` : ""}`,
        body: [why, (b.now.find((x) => x.full) || {}).end ? `expected until ${when(b.now.find((x) => x.full).end)}` : ""].filter(Boolean).join(" · ") || "Check before you travel"
      });
    }
    return out;
  }

  // ---------- view ----------
  const BTN = "background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;";

  function render(container) {
    if (root === container && map) { paint(); return; }
    stop();
    root = container;
    container.innerHTML = `
      <div class="hosac-traffic" style="display:flex;flex-direction:column;gap:10px;height:100%;">
        <div id="trf-bridges" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;"></div>
        <div class="hosac-traffic-body" style="display:flex;gap:12px;flex:1 1 auto;min-height:0;">
          <div style="position:relative;flex:1 1 58%;min-width:0;min-height:300px;border-radius:8px;overflow:hidden;border:1px solid #334155;background:#020617;">
            <div id="trf-map" style="position:absolute;inset:0;"></div>
          </div>
          <div id="trf-list" style="flex:1 1 42%;min-width:260px;overflow-y:auto;font-size:13px;color:#e2e8f0;"></div>
        </div>
      </div>`;
    container.addEventListener("click", onClick);
    const h = home();
    if (typeof L !== "undefined") {
      map = L.map(container.querySelector("#trf-map"), { zoomControl: true }).setView([h.lat, h.lon], 9);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap contributors" }).addTo(map);
      layer = L.layerGroup().addTo(map);
      L.circleMarker([h.lat, h.lon], { radius: 6, color: "#0f172a", weight: 2, fillColor: "#f97316", fillOpacity: 1 }).addTo(map).bindTooltip("You");
      setTimeout(() => map && map.invalidateSize(), 80);
    }
    fitted = false;
    paint();
    viewTimer = setInterval(paint, 30 * 1000);
    if (!itemsAt || Date.now() - itemsAt > 60e3) pollList();
    if (!bridgesAt || Date.now() - bridgesAt > 60e3) pollBridges();
  }
  function stop() {
    clearInterval(viewTimer);
    viewTimer = null;
    if (root) root.removeEventListener("click", onClick);
    if (map) { try { map.remove(); } catch (_) {} }
    map = layer = null;
    root = null;
  }

  function bridgeCard(key) {
    const b = bridges && bridges[key];
    if (!b) {
      const msg = bridgesError === "no-key" ? "National Highways key not set" : bridgesError ? `No data (${esc(bridgesError)})` : "Loading…";
      return `<div style="padding:10px 12px;border-radius:10px;border:1px solid #334155;background:#0f172a;"><div style="font-weight:800;">${key === "m48" ? "M48 Severn Bridge" : "M4 Prince of Wales Bridge"}</div><div style="color:#94a3b8;font-size:12px;">${msg}</div></div>`;
    }
    const s = ST[b.status];
    const dirLine = (d) => {
      const st = ST[b.directions[d]];
      const why = b.now.filter((x) => x.direction === d || x.direction === "both").map((x) => [x.full ? "" : (x.lanes && x.lanes.length ? x.lanes.join(", ") : "Lanes closed"), x.cause, x.end ? `until ${when(x.end)}` : ""].filter(Boolean).join(" · "))[0];
      return `<div style="display:flex;gap:6px;align-items:baseline;"><span style="min-width:78px;color:#cbd5e1;">${d === "eastbound" ? "→ England" : "→ Wales"}</span><span style="font-weight:800;color:${st.color};">${st.label}</span>${why ? `<span style="color:#94a3b8;font-size:12px;">${esc(why)}</span>` : ""}</div>`;
    };
    const next = b.upcoming && b.upcoming[0];
    return `<div style="padding:10px 12px;border-radius:10px;border:1px solid ${b.status === "open" ? "#334155" : s.border};background:${b.status === "open" ? "#0f172a" : s.bg};">
        <div style="display:flex;align-items:center;gap:8px;"><span style="width:12px;height:12px;border-radius:50%;background:${s.color};box-shadow:0 0 8px ${s.color};"></span>
          <span style="font-weight:800;font-size:15px;">${esc(b.name)}</span><span style="margin-left:auto;font-weight:800;color:${s.color};">${s.label.toUpperCase()}</span></div>
        <div style="margin-top:6px;display:grid;gap:2px;font-size:13px;">${dirLine("eastbound")}${dirLine("westbound")}</div>
        ${b.status !== "open" && window.HorizonAI ? `<div style="margin-top:8px;">${window.HorizonAI.buttonHtml({ mode: "event", kind: "bridge", id: `${key}:${b.status}:${new Date().toISOString().slice(0, 10)}`, title: b.name, facts: { bridge: b.name, status: b.status, directions: b.directions, reasons: (b.now || []).map((x) => [x.cause, x.full ? "full closure" : (x.lanes || []).join(", "), x.end ? `until ${x.end}` : ""].filter(Boolean).join(", ")).join("; ") } }, "background:#1e293b;color:#f8fafc;border:1px solid #475569;border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;")}</div>` : ""}
        ${next ? `<div style="margin-top:6px;font-size:12px;color:#fde68a;">Planned: ${next.full ? "closed" : "lane closures"} ${next.direction !== "both" ? (next.direction === "eastbound" ? "→ England " : "→ Wales ") : ""}${when(next.start)}${next.end ? `–${tm(next.end)}` : ""}${next.cause ? ` · ${esc(next.cause)}` : ""}</div>` : ""}
      </div>`;
  }

  function rowHtml(it) {
    const c = it.planned ? "#f59e0b" : it.fullClosure ? "#ef4444" : "#f97316";
    const title = [it.road, it.direction].filter(Boolean).join(" ") || "Road";
    const what = it.fullClosure ? "Closed" : (it.lanes && it.lanes.length ? it.lanes.slice(0, 2).join(", ") : (it.management && it.management[0]) || "Lane closures");
    const time = it.planned ? `${when(it.start)}${it.end ? `–${when(it.end)}` : ""}` : it.start ? `since ${tm(it.start)}` : "";
    return `<button type="button" data-trf-go="${esc(it.id)}" style="display:flex;gap:8px;width:100%;text-align:left;background:none;border:0;border-bottom:1px solid #1e293b;color:inherit;padding:8px 4px;cursor:pointer;font:inherit;">
        <span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${c};flex:0 0 auto;margin-top:4px;"></span>
        <span style="flex:1 1 auto;min-width:0;">
          <span style="display:block;font-weight:700;">${esc(title)} <span style="font-weight:600;color:${c};">· ${esc(what)}${it.cause ? ` · ${esc(it.cause)}` : ""}</span></span>
          ${it.where ? `<span style="display:block;color:#cbd5e1;font-size:12px;">${esc(it.where)}</span>` : ""}
          <span style="display:block;color:#94a3b8;font-size:12px;">${esc(time)}${it.comment ? ` · ${esc(it.comment.slice(0, 160))}` : ""}</span>
        </span>
        <span style="white-space:nowrap;color:#cbd5e1;font-size:12px;">${it.km != null ? `${Math.round(it.km)} km` : ""}</span>
      </button>`;
  }

  function paint() {
    if (!root) return;
    const bEl = root.querySelector("#trf-bridges");
    if (bEl) bEl.innerHTML = bridgeCard("m48") + bridgeCard("m4");
    const now = items.filter((i) => !i.planned);
    const planned = items.filter((i) => i.planned);
    const list = root.querySelector("#trf-list");
    if (list) {
      const err = itemsError === "no-key" ? "National Highways key not set on hosac-roads." : itemsError ? `Road data unavailable (${esc(itemsError)}).` : "";
      list.innerHTML = `
        <h3 style="margin:2px 0 4px;font-size:13px;">🚧 Happening now <span style="color:#94a3b8;">(${now.length})</span></h3>
        ${now.length ? now.map(rowHtml).join("") : `<p style="margin:2px 0 8px;color:#64748b;font-size:12px;">${err || `No unplanned incidents within ${RADIUS_KM} km.`}</p>`}
        <h3 style="margin:12px 0 4px;font-size:13px;">🦺 Roadworks, next 24 hours <span style="color:#94a3b8;">(${planned.length})</span></h3>
        ${planned.length ? planned.map(rowHtml).join("") : `<p style="margin:2px 0 8px;color:#64748b;font-size:12px;">${err || "No planned closures listed."}</p>`}
        <p style="margin:10px 0 0;color:#64748b;font-size:11px;">England's motorways and major A-roads, and both Severn crossings. Welsh and local roads (e.g. the A48) aren't included. ${itemsAt ? `Updated ${ago(itemsAt)}.` : ""} ${esc(attribution)}.</p>`;
    }
    if (map && layer) {
      layer.clearLayers();
      for (const it of items) {
        const c = it.planned ? "#f59e0b" : it.fullClosure ? "#ef4444" : "#f97316";
        if (it.line && it.line.length > 1) L.polyline(it.line, { color: c, weight: it.planned ? 4 : 6, opacity: 0.85, dashArray: it.planned ? "6 6" : null }).addTo(layer);
        const m = L.marker([it.lat, it.lon], {
          icon: L.divIcon({ className: "hosac-emg-icon", html: `<div style="width:22px;height:22px;border-radius:5px;background:${c};border:2px solid #0f172a;display:flex;align-items:center;justify-content:center;font-size:12px;">${it.planned ? "🦺" : "🚧"}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] })
        }).bindPopup(`<b>${esc([it.road, it.direction].filter(Boolean).join(" "))}</b><br>${esc(it.where || "")}<br>${esc(it.fullClosure ? "Closed" : "Lane closures")}${it.cause ? ` · ${esc(it.cause)}` : ""}${it.planned ? `<br>${esc(when(it.start))}${it.end ? `–${esc(when(it.end))}` : ""}` : ""}${!it.planned && window.HorizonAI ? `<br>${window.HorizonAI.linkHtml({ mode: "event", kind: "road", id: String(it.id), title: [it.road, it.direction].filter(Boolean).join(" "), facts: { road: it.road, direction: it.direction, where: it.where, closure: it.fullClosure ? "full closure" : "lane closures", cause: it.cause, since: it.start, comment: it.comment } })}` : ""}`);
        m._trfId = it.id;
        m.addTo(layer);
      }
      if (!fitted && (itemsAt || itemsError)) {
        const h = home();
        // Frame home and both bridges by default; the Severn is what matters most here.
        map.fitBounds([[h.lat, h.lon], [51.612, -2.645], [51.575, -2.70], ...now.filter((i) => i.km <= 40).map((i) => [i.lat, i.lon])], { padding: [30, 30], maxZoom: 11 });
        fitted = true;
      }
    }
  }

  function onClick(e) {
    const go = e.target.closest("[data-trf-go]");
    if (!go || !map) return;
    const id = go.getAttribute("data-trf-go");
    const it = items.find((x) => String(x.id) === id);
    if (!it) return;
    map.setView([it.lat, it.lon], Math.max(map.getZoom(), 12));
    layer.eachLayer((m) => { if (m._trfId === it.id && m.openPopup) m.openPopup(); });
  }

  window.HOSACTraffic = { render, stop, alertEvents, bridges: () => bridges, refresh: () => { pollBridges(); pollList(); } };
  window.addEventListener("hosac:refresh-all", () => { pollBridges(); pollList(); });
  setTimeout(pollBridges, 7000);
  setTimeout(pollList, 20000);
})();
