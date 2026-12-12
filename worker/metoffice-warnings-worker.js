// HOSAC Met Office warnings worker (hosac-metoffice-warnings)
// Fetches the Met Office NSWWS Atom feed, follows it to the issued-warnings GeoJSON,
// and caches it for HOSAC.
//
// Cloudflare settings (Workers & Pages → this worker → Settings → Variables and Secrets):
//   METOFFICE_API_KEY  (Secret)  your Met Office DataHub key — never put it in this file
//   ALLOWED_ORIGINS    (Text)    e.g. https://andyfrog391.github.io,null
//                                (",null" allows index.html opened from disk for testing)
//   METOFFICE_ATOM_URL (Text, optional) override for the feed address

const DEFAULT_ATOM_FEED_URL =
	"https://data.hub.api.metoffice.gov.uk/nswws/v1.1/objects/feed";
const CACHE_TTL_SECONDS = 180; // 3 minutes
const STALE_TTL_SECONDS = 900; // 15 minutes fallback if upstream blips
const UPSTREAM_TIMEOUT_MS = 6000;

// In-memory copies. The Cache API does nothing on *.workers.dev addresses,
// so without these every poll (the page asks every 60 s, and again on each
// GPS update) would cost two Met Office API calls.
let memGood = null; // { text, savedAt, atomUrl, kind }
const inflight = new Map(); // shared fetches so simultaneous requests make one upstream call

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
	// Optional lock-down: set ALLOWED_ORIGINS (comma separated) as a Worker
	// variable, e.g. https://andyfrog391.github.io. If unset, any site may call.
	const list = (env.ALLOWED_ORIGINS || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (list.length === 0) return { ok: true, value: "*" };

	const origin = request.headers.get("Origin");
	// No Origin means a request from outside a web page (curl, a script): refuse it, so nobody
	// else can use up your Met Office API allowance.
	if (!origin) return { ok: false, value: list[0] };
	if (list.includes(origin)) return { ok: true, value: origin };
	return { ok: false, value: list[0] };
}

function makeCors(originValue) {
	return (extra = {}) => ({
		"Access-Control-Allow-Origin": originValue,
		"Access-Control-Allow-Methods": "GET, OPTIONS",
		"Access-Control-Allow-Headers": "Content-Type, Authorization",
		// lets the page read these headers
		"Access-Control-Expose-Headers": "X-HOSAC-Cache, X-HOSAC-Age",
		Vary: "Origin",
		...extra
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

function extractIssuedWarningsUrl(atomXml, baseUrl) {
	const feedHead = atomXml.split(/<entry[\s>]/i)[0] || atomXml;
	const linkTags = feedHead.match(/<link\b[^>]*>/gi) || [];

	for (const tag of linkTags) {
		const hrefMatch = tag.match(/\bhref=["']([^"']+)["']/i);
		if (!hrefMatch) continue;

		const relMatch = tag.match(/\brel=["']([^"']+)["']/i);
		const rel = relMatch ? relMatch[1].toLowerCase() : "";
		const href = hrefMatch[1].replace(/&amp;/g, "&");
		const resolved = new URL(href, baseUrl).toString();

		if (
			rel === "related" ||
			/\/objects\/issued(\/|\?|$)/i.test(resolved) ||
			/snapshot/i.test(resolved)
		) {
			return resolved;
		}
	}

	const fallbackMatch = atomXml.match(/https?:\/\/[^\s<"']+\/objects\/issued[^\s<"']*/i);
	if (fallbackMatch) {
		return fallbackMatch[0].replace(/&amp;/g, "&");
	}

	return null;
}

// Talks to the Met Office. Returns { ok: true, text, kind } or { ok: false, error, status }.
async function fetchWarningsUpstream(apiKey, atomUrl) {
	try {
		const atomRes = await fetchWithTimeout(atomUrl, {
			headers: {
				apikey: apiKey,
				"x-api-key": apiKey,
				Accept: "application/atom+xml, application/xml, text/xml"
			}
		});

		if (!atomRes.ok) {
			const errText = await atomRes.text();
			return {
				ok: false,
				status: atomRes.status,
				error: {
					error: "Atom feed request failed",
					status: atomRes.status,
					details: errText.slice(0, 300)
				}
			};
		}

		const atomXml = await atomRes.text();
		const issuedUrl = extractIssuedWarningsUrl(atomXml, atomUrl);

		if (!issuedUrl) {
			// A feed that lists warning entries but gives us no link to them means
			// the format has changed. Report an error rather than a false "all clear".
			if (/<entry[\s>]/i.test(atomXml)) {
				return {
					ok: false,
					status: 502,
					error: {
						error: "Atom feed has warnings but no issued-warnings link",
						details: "Feed format may have changed"
					}
				};
			}

			// Quiet weather: valid Atom feed with no entries
			return {
				ok: true,
				kind: "EMPTY",
				text: JSON.stringify({ type: "FeatureCollection", features: [] })
			};
		}

		const geoRes = await fetchWithTimeout(issuedUrl, {
			headers: {
				apikey: apiKey,
				"x-api-key": apiKey,
				Accept: "application/geo+json, application/vnd.geo+json, application/json"
			}
		});

		if (!geoRes.ok) {
			const errText = await geoRes.text();
			return {
				ok: false,
				status: geoRes.status,
				error: {
					error: "Issued warnings GeoJSON request failed",
					status: geoRes.status,
					details: errText.slice(0, 300)
				}
			};
		}

		const geoJsonText = await geoRes.text();
		JSON.parse(geoJsonText); // Validate JSON before caching
		return { ok: true, kind: "MISS", text: geoJsonText };
	} catch (err) {
		return {
			ok: false,
			status: 502,
			error: {
				error: "NSWWS Worker error",
				message: err instanceof Error ? err.message : String(err)
			}
		};
	}
}

export default {
	async fetch(request, env, ctx) {
		const origin = allowedOrigin(request, env);
		const corsHeaders = makeCors(origin.value);

		const jsonResponse = (bodyTextOrObj, status = 200, extraHeaders = {}) => {
			const body =
				typeof bodyTextOrObj === "string"
					? bodyTextOrObj
					: JSON.stringify(bodyTextOrObj);
			return new Response(body, {
				status,
				headers: corsHeaders({
					"Content-Type": "application/json; charset=utf-8",
					...extraHeaders
				})
			});
		};

		if (request.method === "OPTIONS") {
			return new Response(null, { status: 204, headers: corsHeaders() });
		}

		if (request.method !== "GET") {
			return jsonResponse({ error: "Method not allowed" }, 405);
		}

		if (!origin.ok) {
			return jsonResponse({ error: "Origin not allowed" }, 403);
		}

		const apiKey = env.METOFFICE_API_KEY;
		if (!apiKey) {
			return jsonResponse({ error: "Missing METOFFICE_API_KEY Worker secret" }, 500);
		}

		const atomUrl = env.METOFFICE_ATOM_URL || DEFAULT_ATOM_FEED_URL;

		const geoResponse = (text, cacheState, ageSeconds = 0) =>
			new Response(text, {
				status: 200,
				headers: corsHeaders({
					"Content-Type": "application/geo+json; charset=utf-8",
					"Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
					"X-HOSAC-Cache": cacheState,
					"X-HOSAC-Age": String(Math.round(ageSeconds))
				})
			});

		const memAgeSeconds = () =>
			memGood && memGood.atomUrl === atomUrl
				? (Date.now() - memGood.savedAt) / 1000
				: Infinity;

		// 1) Fresh copy in memory
		if (memAgeSeconds() < CACHE_TTL_SECONDS) {
			return geoResponse(memGood.text, "HIT-MEMORY", memAgeSeconds());
		}

		// 2) Cache API (only effective on a custom domain, harmless elsewhere)
		const cache = typeof caches !== "undefined" ? caches.default : null;
		const freshKey = new Request(
			`https://cache.hosac.local/nswws-v1-1-fresh?atom=${encodeURIComponent(atomUrl)}`,
			{ method: "GET" }
		);
		const staleKey = new Request(
			`https://cache.hosac.local/nswws-v1-1-stale?atom=${encodeURIComponent(atomUrl)}`,
			{ method: "GET" }
		);

		if (cache) {
			try {
				const cached = await cache.match(freshKey);
				if (cached) {
					const headers = new Headers(cached.headers);
					Object.entries(corsHeaders({ "X-HOSAC-Cache": "HIT" })).forEach(([k, v]) =>
						headers.set(k, v)
					);
					return new Response(cached.body, { status: cached.status, headers });
				}
			} catch (_) {}
		}

		// 3) Go to the Met Office, sharing one call between simultaneous requests
		let result;
		try {
			result = await runShared(inflight, atomUrl, () => fetchWarningsUpstream(apiKey, atomUrl));
		} catch (err) {
			console.error(JSON.stringify({ hosac: "metoffice-fetch-error", error: String((err && err.message) || err) }));
			result = { ok: false, status: 502, error: { error: "Met Office fetch failed" } };
		}

		if (result.ok) {
			memGood = { text: result.text, savedAt: Date.now(), atomUrl, kind: result.kind };

			if (cache && ctx && ctx.waitUntil) {
				const mk = (ttl) =>
					new Response(result.text, {
						status: 200,
						headers: {
							"Content-Type": "application/geo+json; charset=utf-8",
							"Cache-Control": `public, max-age=${ttl}`
						}
					});
				ctx.waitUntil(
					Promise.all([
						cache.put(freshKey, mk(CACHE_TTL_SECONDS)),
						cache.put(staleKey, mk(STALE_TTL_SECONDS))
					]).catch(() => {})
				);
			}

			return geoResponse(result.text, result.kind, 0);
		}

		// 4) Met Office failed: serve the last good data for up to 15 minutes
		if (memAgeSeconds() < STALE_TTL_SECONDS) {
			return geoResponse(memGood.text, "STALE-MEMORY", memAgeSeconds());
		}

		if (cache) {
			try {
				const stale = await cache.match(staleKey);
				if (stale) {
					const headers = new Headers(stale.headers);
					Object.entries(corsHeaders({ "X-HOSAC-Cache": "STALE" })).forEach(([k, v]) =>
						headers.set(k, v)
					);
					return new Response(stale.body, { status: 200, headers });
				}
			} catch (_) {}
		}

		return jsonResponse(result.error, result.status || 502);
	}
};
