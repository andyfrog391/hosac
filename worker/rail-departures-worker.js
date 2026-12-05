// HOSAC rail departures worker (hosac-rail)
// Fetches National Rail live departure boards (Darwin, via the Rail Data Marketplace) for one
// station and returns a small, tidy JSON board for HOSAC: times, delays, platforms,
// cancellations, number of coaches and calling points.
//
// Cloudflare settings (Workers & Pages → this worker → Settings → Variables and Secrets):
//   RDM_LDB_KEY      (Secret)  the API key from your Rail Data Marketplace "Live Departure Board"
//                              subscription (Specification tab). Never put it in this file.
//   RDM_LDB_URL      (Text)    the "GetDepBoardWithDetails" endpoint from the same page, e.g.
//                              https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/GetDepBoardWithDetails
//                              (anything after it, like /{crs}, is ignored)
//   ALLOWED_ORIGINS  (Text)    e.g. https://andyfrog391.github.io,null
//
// Request:  GET /?crs=LYD[&rows=10]      Health check: GET /health

const DEFAULT_LDB_URL =
	"https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/GetDepBoardWithDetails";
const CACHE_TTL_MS = 30 * 1000; // boards change minute by minute; 30 s is plenty
const STALE_TTL_MS = 10 * 60 * 1000; // serve an older copy if National Rail blips
const UPSTREAM_TIMEOUT_MS = 8000;
const VERSION = "1.0";

// In-memory cache per station (the Cache API does nothing on *.workers.dev addresses).
const mem = new Map(); // key -> { body, savedAt }
const inflight = new Map(); // key -> promise

function allowedOrigin(request, env) {
	const list = (env.ALLOWED_ORIGINS || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (list.length === 0) return { ok: true, value: "*" };
	const origin = request.headers.get("Origin");
	if (!origin) return { ok: true, value: list[0] }; // direct visit / curl
	if (list.includes(origin)) return { ok: true, value: origin };
	return { ok: false, value: list[0] };
}

function corsHeaders(originValue, extra = {}) {
	return {
		"Access-Control-Allow-Origin": originValue,
		"Access-Control-Allow-Methods": "GET, OPTIONS",
		"Access-Control-Allow-Headers": "Content-Type",
		"Access-Control-Expose-Headers": "X-HOSAC-Cache",
		Vary: "Origin",
		...extra
	};
}

function json(body, status, headers) {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
	});
}

async function fetchWithTimeout(url, init = {}) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
	try {
		return await fetch(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

// ---- tidy the Darwin board into what HOSAC shows ----
const arr = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const pick = (o, ...keys) => {
	for (const k of keys) if (o && o[k] != null && o[k] !== "") return o[k];
	return null;
};
const text = (v) => {
	if (v == null) return null;
	if (typeof v === "string") return v;
	if (typeof v === "object") return pick(v, "Value", "value", "reason", "text");
	return String(v);
};
const stripHtml = (s) =>
	String(s || "")
		.replace(/<[^>]*>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();

function placeNames(list) {
	const items = arr(list);
	const names = items.map((l) => pick(l, "locationName", "LocationName")).filter(Boolean);
	const via = items.map((l) => pick(l, "via", "Via")).filter(Boolean)[0] || null;
	return { name: names.join(" & ") || null, via };
}

function tidyService(s) {
	const dest = placeNames(pick(s, "destination", "Destination"));
	const orig = placeNames(pick(s, "origin", "Origin"));
	const formation = pick(s, "formation", "Formation");
	const coachList = formation ? arr(pick(formation, "coaches", "Coaches")) : [];
	const lengthRaw = Number(pick(s, "length", "Length"));
	const coaches = Number.isFinite(lengthRaw) && lengthRaw > 0 ? lengthRaw : coachList.length || null;
	const loads = coachList
		.map((c) => Number(pick(c, "loading", "Loading")))
		.filter((n) => Number.isFinite(n) && n >= 0);
	const loading = loads.length ? Math.round(loads.reduce((a, b) => a + b, 0) / loads.length) : null;

	const calling = [];
	for (const group of arr(pick(s, "subsequentCallingPoints", "SubsequentCallingPoints"))) {
		for (const cp of arr(pick(group, "callingPoint", "CallingPoint"))) {
			calling.push({
				name: pick(cp, "locationName", "LocationName"),
				crs: pick(cp, "crs", "Crs"),
				st: pick(cp, "st", "St"),
				et: pick(cp, "et", "Et", "at", "At"),
				cancelled: Boolean(pick(cp, "isCancelled", "IsCancelled"))
			});
		}
	}

	return {
		std: pick(s, "std", "Std"),
		etd: pick(s, "etd", "Etd"),
		platform: pick(s, "platform", "Platform"),
		operator: pick(s, "operator", "Operator"),
		cancelled: Boolean(pick(s, "isCancelled", "IsCancelled")),
		cancelReason: text(pick(s, "cancelReason", "CancelReason")),
		delayReason: text(pick(s, "delayReason", "DelayReason")),
		coaches,
		loading, // average % full from the train's own sensors, where the operator provides it
		destination: dest.name,
		via: dest.via,
		origin: orig.name,
		callingAt: calling.slice(0, 30)
	};
}

function tidyBoard(raw, crs) {
	const services = arr(pick(raw, "trainServices", "TrainServices")).map(tidyService);
	const messages = arr(pick(raw, "nrccMessages", "NrccMessages"))
		.map((m) => stripHtml(text(m)))
		.filter(Boolean);
	return {
		ok: true,
		station: pick(raw, "locationName", "LocationName") || crs,
		crs: pick(raw, "crs", "Crs") || crs,
		generatedAt: pick(raw, "generatedAt", "GeneratedAt"),
		platformsAvailable: pick(raw, "platformAvailable", "PlatformAvailable") !== false,
		messages,
		services
	};
}

async function loadBoard(crs, rows, env) {
	const base = String(env.RDM_LDB_URL || DEFAULT_LDB_URL)
		.trim()
		.replace(/\/\{?crs\}?.*$/i, "")
		.replace(/\/+$/, "");
	const url = `${base}/${encodeURIComponent(crs)}?numRows=${rows}`;
	const res = await fetchWithTimeout(url, {
		headers: { "x-apikey": env.RDM_LDB_KEY, Accept: "application/json", "User-Agent": "HOSAC rail board" }
	});
	if (!res.ok) {
		const detail = (await res.text().catch(() => "")).slice(0, 200);
		const err = new Error(`National Rail returned HTTP ${res.status}`);
		err.status = res.status;
		err.detail = detail;
		throw err;
	}
	return tidyBoard(await res.json(), crs);
}

export default {
	async fetch(request, env) {
		const origin = allowedOrigin(request, env);
		const cors = (extra) => corsHeaders(origin.value, extra);
		if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });

		const url = new URL(request.url);
		if (url.pathname === "/health") {
			return json({ ok: true, version: VERSION, keySet: Boolean(env.RDM_LDB_KEY), urlSet: Boolean(env.RDM_LDB_URL) }, 200, cors());
		}
		if (!origin.ok) return json({ ok: false, error: "Origin not allowed" }, 403, cors());
		if (request.method !== "GET") return json({ ok: false, error: "GET only" }, 405, cors());
		if (!env.RDM_LDB_KEY) return json({ ok: false, error: "not-configured", message: "RDM_LDB_KEY secret is not set" }, 503, cors());

		const crs = String(url.searchParams.get("crs") || "").toUpperCase();
		if (!/^[A-Z]{3}$/.test(crs)) return json({ ok: false, error: "Give a 3-letter station code, e.g. ?crs=LYD" }, 400, cors());
		const rows = Math.max(1, Math.min(20, Number(url.searchParams.get("rows")) || 10));
		const key = `${crs}:${rows}`;

		const now = Date.now();
		const cached = mem.get(key);
		if (cached && now - cached.savedAt < CACHE_TTL_MS) {
			return json(cached.body, 200, cors({ "X-HOSAC-Cache": "HIT" }));
		}

		try {
			let p = inflight.get(key);
			if (!p) {
				p = loadBoard(crs, rows, env).finally(() => inflight.delete(key));
				inflight.set(key, p);
			}
			const board = await p;
			const body = JSON.stringify(board);
			mem.set(key, { body, savedAt: Date.now() });
			return json(body, 200, cors({ "X-HOSAC-Cache": "MISS" }));
		} catch (err) {
			if (cached && now - cached.savedAt < STALE_TTL_MS) {
				return json(cached.body, 200, cors({ "X-HOSAC-Cache": "STALE" }));
			}
			const status = err && err.status === 401 ? 401 : 502;
			return json(
				{ ok: false, error: status === 401 ? "bad-key" : "upstream", message: String((err && err.message) || err), detail: err && err.detail },
				status,
				cors()
			);
		}
	}
};
