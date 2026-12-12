// HOSAC rail departures worker (hosac-rail) v1.4
// Returns a small, tidy JSON departure board for one station: times, delays, platforms,
// cancellations, number of coaches and calling points. Two possible sources, either or both:
//   - National Rail live departure boards (Darwin, via the Rail Data Marketplace): preferred
//   - Realtime Trains API (api-portal.rtt.io, free for personal use): used when there's no
//     National Rail key, or as a fallback if National Rail fails
//
// Cloudflare settings (Workers & Pages → this worker → Settings → Variables and Secrets):
//   RTT_TOKEN        (Secret)  your Realtime Trains API token (access or refresh token, as issued)
//   RDM_LDB_KEY      (Secret)  the API key from your Rail Data Marketplace "Live Departure Board"
//                              subscription (Specification tab). Never put it in this file.
//   RDM_LDB_URL      (Text)    the "GetDepBoardWithDetails" endpoint from the same page, e.g.
//                              https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/GetDepBoardWithDetails
//                              (anything after it, like /{crs}, is ignored)
//   ALLOWED_ORIGINS  (Text)    e.g. https://andyfrog391.github.io,null
//
// Requests: GET /?crs=LYD[&rows=10]   one train's calling points (Realtime Trains): GET /?crs=LYD&service=L01525:2025-10-26
//           Health check: GET /health

const DEFAULT_LDB_URL =
	"https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/GetDepBoardWithDetails";
const CACHE_TTL_MS = 30 * 1000; // boards change minute by minute; 30 s is plenty
const STALE_TTL_MS = 10 * 60 * 1000; // serve an older copy if National Rail blips
const UPSTREAM_TIMEOUT_MS = 8000;
const VERSION = "1.4";

// In-memory cache per station (the Cache API does nothing on *.workers.dev addresses).
const mem = new Map(); // key -> { body, savedAt }
const inflight = new Map(); // key -> { p, at }

// A fetch shared between simultaneous requests. Workers ties a promise to the request that
// started it: if that request is cancelled (the tablet closes the connection), the promise can
// never finish, and anyone else waiting on it gets an exception. So: never wait on a shared
// fetch older than SHARED_MAX_MS, and if the shared one died with its request, fetch afresh.
const SHARED_MAX_MS = 20000;
function isCrossRequestError(err) {
	const m = String((err && err.message) || err || "");
	return /since ended|never settle|different request/i.test(m);
}
async function runShared(map, key, loader) {
	let entry = map.get(key);
	if (entry && Date.now() - entry.at > SHARED_MAX_MS) {
		map.delete(key);
		entry = null;
	}
	if (!entry) {
		const p = Promise.resolve().then(loader);
		entry = { p, at: Date.now() };
		const mine = entry;
		const clear = () => { if (map.get(key) === mine) map.delete(key); };
		p.then(clear, clear);
		return p;
	}
	try {
		return await entry.p;
	} catch (err) {
		if (!isCrossRequestError(err)) throw err;
		if (map.get(key) === entry) map.delete(key);
		return loader();
	}
}

function allowedOrigin(request, env) {
	const list = (env.ALLOWED_ORIGINS || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (list.length === 0) return { ok: true, value: "*" };
	const origin = request.headers.get("Origin");
	// No Origin means a request from outside a web page (curl, a script). Refuse it, so nobody
	// else can use up the National Rail / Realtime Trains allowance; /health is still open (below).
	if (!origin) return { ok: false, value: list[0] };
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

// ---- Realtime Trains (api-portal.rtt.io) ----
// Used when there's no National Rail key (or National Rail fails). The token is either a long-life
// access token or a refresh token; a refresh token is swapped for a short-life access token here.
const RTT_BASE = "https://data.rtt.io";
const RTT_BOARD_TTL_MS = 2 * 60 * 1000;
const RTT_SERVICE_TTL_MS = 5 * 60 * 1000;
let rttAccess = null; // { token, until }
let rttDirect = false; // the configured token works as an access token itself

const londonTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false });
// Realtime Trains sends most times without a zone, meaning UK local time: read those as written
// (parsing them would treat them as UTC and be an hour out in summer). Zoned times are converted.
const hasZone = (iso) => /(Z|[+-]\d{2}:?\d{2})$/.test(String(iso));
const hhmm = (iso) => {
	if (!iso) return null;
	const s = String(iso);
	if (!hasZone(s)) {
		const m = /T(\d{2}):(\d{2})/.exec(s);
		return m ? `${m[1]}:${m[2]}` : null;
	}
	const d = new Date(s);
	return isNaN(d) ? null : londonTime.format(d);
};
// Both times come in the same form, so treating both as UTC gives the right difference.
const asUtc = (iso) => new Date(hasZone(iso) ? iso : `${iso}Z`);
const minutesBetween = (a, b) => Math.round((asUtc(b) - asUtc(a)) / 60000);

async function rttToken(env, force) {
	if (rttDirect && !force) return env.RTT_TOKEN;
	if (!force && rttAccess && rttAccess.until - Date.now() > 60000) return rttAccess.token;
	try {
		const res = await fetchWithTimeout(`${RTT_BASE}/api/get_access_token`, {
			headers: { Authorization: `Bearer ${env.RTT_TOKEN}`, Accept: "application/json" }
		});
		if (res.ok) {
			const j = await res.json();
			if (j && j.token) {
				const until = j.validUntil ? new Date(j.validUntil).getTime() : Date.now() + 30 * 60000;
				rttAccess = { token: j.token, until };
				rttDirect = false;
				return j.token;
			}
		}
	} catch (_) {}
	rttDirect = true; // not a refresh token: use it as it is
	return env.RTT_TOKEN;
}

async function rttGet(path, env) {
	let token = await rttToken(env, false);
	let res = await fetchWithTimeout(`${RTT_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
	if (res.status === 401 || res.status === 403) {
		token = await rttToken(env, true); // access token expired: get a fresh one
		res = await fetchWithTimeout(`${RTT_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
	}
	if (res.status === 204) return null;
	if (!res.ok) {
		const err = new Error(`Realtime Trains returned HTTP ${res.status}`);
		err.status = res.status === 401 || res.status === 403 ? 401 : res.status;
		err.detail = (await res.text().catch(() => "")).slice(0, 200);
		throw err;
	}
	return res.json();
}

const rttReason = (reasons, type) => {
	const r = arr(reasons).find((x) => x && x.type === type) || arr(reasons)[0];
	return r ? r.longText || r.shortText || null : null;
};
const rttPlaces = (list) => arr(list).map((p) => p && p.location && p.location.description).filter(Boolean).join(" & ") || null;
const LIVE_STATUS = {
	APPROACHING: "Approaching",
	ARRIVING: "Arriving",
	AT_PLATFORM: "At platform",
	DEPART_PREPARING: "Preparing to leave",
	DEPART_READY: "Ready to leave",
	DEPARTING: "Departing"
};

function rttService(s, crs) {
	const t = s.temporalData || {};
	const dep = t.departure || {};
	const meta = s.locationMetadata || {};
	const sched = s.scheduleMetadata || {};
	const advertised = dep.scheduleAdvertised || dep.scheduleInternal;
	const cancelled = Boolean(dep.isCancelled) || t.displayAs === "CANCELLED";
	let etd = "On time";
	if (cancelled) etd = "Cancelled";
	else if (dep.realtimeForecast && advertised) {
		const late = minutesBetween(advertised, dep.realtimeForecast);
		etd = late > 0 ? hhmm(dep.realtimeForecast) : "On time";
	} else if (dep.realtimeNoReport && dep.realtimeEstimate) {
		etd = hhmm(dep.realtimeEstimate);
	}
	const platform = meta.platform ? meta.platform.actual || meta.platform.planned || null : null;
	const id = String(sched.uniqueIdentity || "").replace(/^gb-nr:/, "");
	return {
		std: hhmm(advertised),
		etd,
		platform,
		operator: sched.operator ? sched.operator.name : null,
		cancelled,
		cancelReason: cancelled ? rttReason(s.reasons, "CANCEL") : null,
		delayReason: !cancelled && etd !== "On time" ? rttReason(s.reasons, "DELAY") : null,
		coaches: Number(meta.numberOfVehicles) > 0 ? Number(meta.numberOfVehicles) : null,
		loading: null,
		destination: rttPlaces(s.destination),
		via: null,
		origin: rttPlaces(s.origin),
		liveStatus: LIVE_STATUS[t.status] || null,
		bus: sched.modeType === "REPLACEMENT_BUS" || sched.modeType === "SCHEDULED_BUS" || sched.modeType === "BUS",
		serviceId: id || null,
		callingAt: []
	};
}

async function loadRttBoard(crs, rows, env) {
	let data;
	try {
		data = await rttGet(`/gb-nr/location?code=${encodeURIComponent(crs)}&timeWindow=120`, env);
	} catch (err) {
		if (err.status !== 400) throw err;
		data = await rttGet(`/gb-nr/location?code=${encodeURIComponent(crs)}`, env); // window not allowed on this token
	}
	const services = [];
	for (const s of arr(data && data.services)) {
		const t = s.temporalData || {};
		const dep = t.departure;
		const sched = s.scheduleMetadata || {};
		if (!dep || (!dep.scheduleAdvertised && !dep.scheduleInternal)) continue; // arrivals that terminate here
		if (t.displayAs === "PASS" || t.displayAs == null || t.displayAs === "TERMINATES" || t.displayAs === "DIVERTED") continue;
		if (sched.inPassengerService === false) continue;
		if (t.scheduledCallType && !/^ADVERTISED/.test(t.scheduledCallType)) continue; // staff-only stops
		if (dep.realtimeActual) continue; // already gone
		services.push(rttService(s, crs));
		if (services.length >= rows) break;
	}
	const loc = data && data.query && data.query.location;
	const status = data && data.systemStatus;
	const messages = [];
	if (status && status.realtimeNetworkRail && status.realtimeNetworkRail !== "OK") {
		messages.push("Live running data is limited right now, so some times may be scheduled rather than live.");
	}
	return {
		ok: true,
		source: "rtt",
		station: (loc && loc.description) || crs,
		crs,
		generatedAt: new Date().toISOString(),
		platformsAvailable: true,
		messages,
		services
	};
}

// Calling points for one train after the given station (fetched when a train is tapped).
async function loadRttCalling(serviceId, crs, env) {
	const data = await rttGet(`/gb-nr/service?uniqueIdentity=${encodeURIComponent(serviceId)}`, env);
	const locs = arr(data && data.service && data.service.locations);
	const i = locs.findIndex((l) => l.location && arr(l.location.shortCodes).includes(crs));
	const after = i >= 0 ? locs.slice(i + 1) : locs;
	const calling = [];
	for (const l of after) {
		const t = l.temporalData || {};
		if (!t.scheduledCallType || !/^ADVERTISED/.test(t.scheduledCallType)) continue;
		const a = t.arrival || t.departure || {};
		const sched = a.scheduleAdvertised || a.scheduleInternal;
		const cancelled = Boolean(a.isCancelled) || t.displayAs === "CANCELLED";
		let et = null;
		if (cancelled) et = "Cancelled";
		else if (a.realtimeActual) et = hhmm(a.realtimeActual);
		else if (a.realtimeForecast) et = hhmm(a.realtimeForecast);
		calling.push({ name: l.location ? l.location.description : null, st: hhmm(sched), et: et && et !== hhmm(sched) ? et : "On time", cancelled });
	}
	return { ok: true, serviceId, callingAt: calling.slice(0, 30) };
}

// Board from whichever source is set up: National Rail first (it has coach loading and
// disruption messages), Realtime Trains otherwise, or as a fallback if National Rail fails.
async function loadAnyBoard(crs, rows, env) {
	if (env.RDM_LDB_KEY) {
		try {
			const board = { source: "nr", ...(await loadBoard(crs, rows, env)) };
			if (env.RTT_TOKEN) await fillCoachesFromRtt(board, crs, env);
			return board;
		} catch (err) {
			if (!env.RTT_TOKEN) throw err;
		}
	}
	return loadRttBoard(crs, rows, env);
}

// Some train companies don't send National Rail the number of coaches. Realtime Trains often has it,
// so for trains with no count we borrow Realtime Trains' figure, matched on departure time and
// destination. Its board is reused for 2 minutes (RTT_BOARD_TTL_MS), well inside the free allowance.
const placeWord = (s) => String(s || "").toLowerCase().replace(/[^a-z ]/g, " ").trim().split(/\s+/)[0] || "";
async function fillCoachesFromRtt(board, crs, env) {
	const missing = (board.services || []).filter((s) => !s.coaches && s.std);
	if (!missing.length) return;
	try {
		const r = await cachedJson(`rttfill:${crs}`, RTT_BOARD_TTL_MS, () => loadRttBoard(crs, 20, env));
		const rtt = JSON.parse(r.body);
		let filled = 0;
		for (const s of missing) {
			const want = placeWord(s.destination);
			const sameTime = (rtt.services || []).filter((t) => t.std === s.std && t.coaches);
			// Same time and destination; or, if only one train leaves at that minute, that one.
			const hit = sameTime.find((t) => want && placeWord(t.destination) === want) || (sameTime.length === 1 ? sameTime[0] : null);
			if (hit) {
				s.coaches = hit.coaches;
				s.coachesFrom = "rtt";
				filled++;
			}
		}
		if (filled) board.coachesFilledFromRtt = filled;
	} catch (_) {
		// Realtime Trains unavailable: show the National Rail board as it is.
	}
}

async function cachedJson(key, ttl, loader) {
	const now = Date.now();
	const cached = mem.get(key);
	if (cached && now - cached.savedAt < ttl) return { body: cached.body, cache: "HIT" };
	try {
		const body = JSON.stringify(await runShared(inflight, key, loader));
		mem.set(key, { body, savedAt: Date.now() });
		if (mem.size > 200) mem.delete(mem.keys().next().value); // keep memory small
		return { body, cache: "MISS" };
	} catch (err) {
		if (cached && now - cached.savedAt < STALE_TTL_MS) return { body: cached.body, cache: "STALE" };
		throw err;
	}
}

export default {
	async fetch(request, env) {
		const origin = allowedOrigin(request, env);
		const cors = (extra) => corsHeaders(origin.value, extra);
		if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });

		const url = new URL(request.url);
		if (url.pathname === "/health") {
			return json({
				ok: true,
				version: VERSION,
				nationalRail: { keySet: Boolean(env.RDM_LDB_KEY), urlSet: Boolean(env.RDM_LDB_URL) },
				realtimeTrains: { tokenSet: Boolean(env.RTT_TOKEN) }
			}, 200, cors());
		}
		if (!origin.ok) return json({ ok: false, error: "Origin not allowed" }, 403, cors());
		if (request.method !== "GET") return json({ ok: false, error: "GET only" }, 405, cors());
		if (!env.RDM_LDB_KEY && !env.RTT_TOKEN) {
			return json({ ok: false, error: "not-configured", message: "Set RDM_LDB_KEY or RTT_TOKEN as a secret" }, 503, cors());
		}

		const crs = String(url.searchParams.get("crs") || "").toUpperCase();
		if (!/^[A-Z]{3}$/.test(crs)) return json({ ok: false, error: "Give a 3-letter station code, e.g. ?crs=LYD" }, 400, cors());

		try {
			// Calling points for one Realtime Trains service: ?crs=LYD&service=L01525:2025-10-26
			const serviceId = url.searchParams.get("service");
			if (serviceId) {
				if (!env.RTT_TOKEN || !/^[A-Za-z0-9]+:\d{4}-\d{2}-\d{2}$/.test(serviceId)) {
					return json({ ok: false, error: "bad-service" }, 400, cors());
				}
				const r = await cachedJson(`svc:${serviceId}:${crs}`, RTT_SERVICE_TTL_MS, () => loadRttCalling(serviceId, crs, env));
				return json(r.body, 200, cors({ "X-HOSAC-Cache": r.cache }));
			}

			const rows = Math.max(1, Math.min(20, Number(url.searchParams.get("rows")) || 10));
			// Realtime Trains free tokens allow 10 requests a minute, 100 an hour and 1,000 a day, so its
			// boards are reused for 2 minutes (at most ~720 a day even if HOSAC sits on the screen all day).
			const ttl = env.RDM_LDB_KEY ? CACHE_TTL_MS : RTT_BOARD_TTL_MS;
			const r = await cachedJson(`board:${crs}:${rows}`, ttl, () => loadAnyBoard(crs, rows, env));
			return json(r.body, 200, cors({ "X-HOSAC-Cache": r.cache }));
		} catch (err) {
			const status = err && err.status === 401 ? 401 : err && err.status === 429 ? 429 : 502;
			const error = status === 401 ? "bad-key" : status === 429 ? "rate-limited" : "upstream";
			return json({ ok: false, error, message: String((err && err.message) || err), detail: err && err.detail }, status, cors());
		}
	}
};
