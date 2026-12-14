// HOSAC aircraft worker — v1.10 (origin-locked to HOSAC, near-live cache, time budget, failure logging, OpenSky started early when feeds are slow,
//   patient mode for the round-the-clock watch, OpenSky sign-in time limit, "feed-ok" logging, FlyItalyADSB as second source)
// Feeds, in order: adsb.lol, FlyItalyADSB (key in the FLYITALY_KEY secret), adsb.fi (all readsb /
// ADSBExchange-v2 format) and, only when all of those fail, OpenSky Network as a last resort.
// Routes:
//   /lat/{lat}/lon/{lon}/dist/{nm}   aircraft within a circle (max 250 nm)
//                                    ?patient=1: for hosac-watch, which runs in the background and can wait
//                                    longer for a slow feed (9 s instead of 3.8 s; 14 s in all)
//   /?lat=&lon=&dist=  or /aircraft?lat=&lon=&dist=   same, query-string form
//   /hex/{hex}                       one aircraft by ICAO hex (any distance)
//   /mil[?s=&n=&w=&e=]               all military aircraft, optionally cut to a lat/lon box
//   /health                          cache + feed cooldown / block status

const feedCooldownUntil = new Map();
const feedBlockedReason = new Map();

// In-memory copy of recent good results. The Cache API below does nothing on
// *.workers.dev addresses, so this lets us serve "last known good"
// data when every upstream feed is failing.
const memoryCache = new Map();
const MEMORY_FRESH_MS = 10 * 1000;
// The main map polls every 5 s and animates between fixes, so the circle route must
// hand out near-live data: a 10-15 s old copy makes every aircraft jump back, then forward.
// 4 s means a second request inside one poll (another tab, the tracking lookup) shares the answer.
const CIRCLE_FRESH_MS = 4000;
const MEMORY_STALE_MAX_MS = 10 * 60 * 1000;
const MEMORY_MAX_ENTRIES = 80;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*"
};

// Feed operators ask for a User-Agent that identifies the project and gives a
// way to contact you. Put a URL or email here if you want to add one.
const CONTACT = "";
const UPSTREAM_HEADERS = {
  "User-Agent": `HOSAC-aircraft-tracker/1.2 (personal, non-commercial${CONTACT ? `; +${CONTACT}` : ""})`,
  "Accept": "application/json"
};

// airplanes.live: now needs an API key, which is a paid plan ("Missing or invalid API key"). Off.
const AIRPLANES_LIVE_ENABLED = false;

// FlyItalyADSB: free key (Cloudflare secret FLYITALY_KEY), 30 requests a minute, 300,000 a month,
// radius up to 500 km, readsb format with squawks. Each answer says how much of the month is used
// (X-FIA-Used-Month / X-FIA-Quota-Month); if use runs ahead of the month's pace it moves to the back
// of the queue, and near the limit it's kept for the watch only. https://flyitalyadsb.com/data/api/
const FLYITALY_URL = "https://api.flyitalyadsb.com/v2";
const FLYITALY_MAX_KM = 500;
let flyItalyUsage = { used: null, quota: null };
function flyItalyState() {
  const u = flyItalyUsage;
  if (!u.quota || u.used == null) return "ok";
  if (u.used >= u.quota * 0.97) return "nearly-used-up";
  const d = new Date(), start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const pace = u.quota * Math.min(1, (Date.now() - start) / (end - start) + 0.03);
  return u.used > pace ? "ahead-of-pace" : "ok";
}

// ADSB One: another free community network with the same API. Off: like adsb.fi, it refuses
// requests from Cloudflare's servers (HTTP 403), so it can't help a Worker.
const ADSB_ONE_ENABLED = false;

// OpenSky Network: a separate receiver network, used only when every feed above has failed.
// Without an account it allows about 400 small-area requests a day per address, and Cloudflare's
// addresses are shared, so it may already be used up; it is still worth a try in an outage.
// For a dependable allowance (4,000 a day), make a free OpenSky account, create an API client, and
// add OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET as Secrets on this Worker.
// OpenSky has no aircraft type, registration or military flag, so those are blank in its data.
const OPENSKY_ENABLED = true;
const OPENSKY_MIN_GAP_MS = 20 * 1000; // never more than one OpenSky call per 20 s
const OPENSKY_TOKEN_URL = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token";
let openskyLastCall = 0;
let openskyCooldownUntil = 0;
let openskyToken = null; // { token, until }
let openskyLastError = null;

// Failures are written to the Worker's logs (Cloudflare → Workers → aircraft → Logs), at most one
// line per feed per LOG_GAP_MS so an outage doesn't flood them.
const LOG_GAP_MS = 60 * 1000;
const lastLogged = new Map();
function logFailure(kind, detail) {
  const key = `${kind}:${detail && detail.feed ? detail.feed : ""}`;
  const now = Date.now();
  if (now - (lastLogged.get(key) || 0) < LOG_GAP_MS) return;
  lastLogged.set(key, now);
  console.warn(JSON.stringify({ hosac: kind, ...detail }));
}
// Which feeds are actually answering: one line per feed every 10 minutes (per Worker copy), so the
// weekly check can see each source's share, not just its failures.
const OK_LOG_GAP_MS = 10 * 60 * 1000;
const lastOkLogged = new Map();
function logOk(feed, n) {
  const now = Date.now();
  if (now - (lastOkLogged.get(feed) || 0) < OK_LOG_GAP_MS) return;
  lastOkLogged.set(feed, now);
  console.log(JSON.stringify({ hosac: "feed-ok", feed, aircraft: n }));
}

const UPSTREAM_TIMEOUT_MS = 3800;
// Big circles (and the global /mil list) are large responses, so allow longer.
const UPSTREAM_TIMEOUT_LARGE_MS = 6500;
const LARGE_RADIUS_NM = 150;
// If a feed hasn't answered after this long, start the next one in
// parallel instead of waiting for the full timeout.
const HEDGE_DELAY_MS = 1100;
// Once the first good feed answers, wait a short grace window for any
// in-flight peer feed so we can merge/enrich without slowing normal loads.
const MERGE_GRACE_MS = 450;
// A feed that answers 403 is blocking us (adsb.fi blocks Cloudflare Worker IPs;
// airplanes.live needs registration). Don't keep asking it every few seconds.
const BLOCKED_COOLDOWN_MS = 15 * 60 * 1000;
// adsb.fi refuses Cloudflare's servers nearly every time (403 with an HTML page), so once it has
// refused, leave it alone for longer. (Each Worker copy keeps its own note, so it's still re-tried now and then.)
const BLOCKED_COOLDOWN_BY_FEED = { "adsb.fi": 2 * 60 * 60 * 1000 };
// HOSAC gives up on a request after 6.5 s, so answer within this budget with the best data we have.
const RESPONSE_BUDGET_MS = 5000;
// OpenSky is only tried if at least this much of the budget is left.
const OPENSKY_MIN_TIME_MS = 1200;
// If the community feeds haven't produced anything after this long, start OpenSky alongside them
// instead of waiting for their full timeout (which left OpenSky too little time and it timed out).
const OPENSKY_HEDGE_MS = 2000;
// The watch (?patient=1) isn't in a hurry: give slow feeds longer before giving up.
const PATIENT_TIMEOUT_MS = 9000;
const PATIENT_BUDGET_MS = 14000;
const PATIENT_MERGE_MS = 4000;  // the watch: after the first feed answers, wait this long for the others
// OpenSky's sign-in: answer within this, or carry on without it (and don't try again for a while).
const OPENSKY_AUTH_TIMEOUT_MS = 2500;
const OPENSKY_AUTH_RETRY_MS = 15 * 60 * 1000;
let openskyAuthCooldownUntil = 0;

function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      ...extraHeaders
    }
  });
}

function extractAircraftArray(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload.ac)) return payload.ac;
  if (Array.isArray(payload.aircraft)) return payload.aircraft;
  return null;
}

function isInCooldown(feedName) {
  const until = feedCooldownUntil.get(feedName) || 0;
  return Date.now() < until;
}

function setCooldown(feedName, ms = 25000) {
  feedCooldownUntil.set(feedName, Date.now() + ms);
}

async function fetchJsonWithTimeout(feedName, feedUrl, cfOptions = undefined, timeoutMs = UPSTREAM_TIMEOUT_MS, extraHeaders = null) {
  if (isInCooldown(feedName)) {
    const blocked = feedBlockedReason.get(feedName);
    return { ok: false, status: 429, error: blocked ? `blocked (${blocked}), retrying later` : "HTTP 429 (cooldown active)" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init = {
      headers: extraHeaders ? { ...UPSTREAM_HEADERS, ...extraHeaders } : UPSTREAM_HEADERS,
      signal: controller.signal
    };
    if (cfOptions) init.cf = cfOptions;

    const res = await fetch(feedUrl, init);
    const text = await res.text();
    if (feedName === "flyitaly") {
      const used = Number(res.headers.get("X-FIA-Used-Month")), quota = Number(res.headers.get("X-FIA-Quota-Month"));
      if (Number.isFinite(used) && Number.isFinite(quota) && quota > 0) flyItalyUsage = { used, quota };
    }

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("Retry-After"));
      const ms = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(5 * 60 * 1000, retryAfter * 1000)
        : (feedName === "adsb.lol" ? 25000 : 20000);
      setCooldown(feedName, ms);
    }

    if (res.status === 403 || res.status === 401) {
      feedBlockedReason.set(feedName, `HTTP ${res.status}`);
      setCooldown(feedName, BLOCKED_COOLDOWN_BY_FEED[feedName] || BLOCKED_COOLDOWN_MS);
    } else if (res.ok) {
      feedBlockedReason.delete(feedName);
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `HTTP ${res.status}: ${text.slice(0, 120).replace(/\s+/g, " ").trim()}`
      };
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return {
        ok: false,
        status: 502,
        error: `Invalid JSON: ${text.slice(0, 120).replace(/\s+/g, " ").trim()}`
      };
    }

    const acList = extractAircraftArray(data);
    if (!acList) {
      return { ok: false, status: 502, error: "Missing aircraft array" };
    }

    // adsb.fi v2 reports "now" in seconds; adsb.lol in milliseconds.
    let now = Number(data.now) || Date.now();
    if (now < 1e12) now *= 1000;

    return {
      ok: true,
      status: 200,
      now,
      ac: acList
    };
  } catch (err) {
    return {
      ok: false,
      status: 504,
      error: err?.name === "AbortError" ? "Upstream timeout" : String(err?.message || err)
    };
  } finally {
    clearTimeout(timer);
  }
}

function aircraftMergeKey(ac) {
  const hex = String(ac?.hex || "").trim().toLowerCase();
  if (hex) return `hex:${hex}`;
  const flight = String(ac?.flight || "").trim().toUpperCase();
  if (flight) return `flt:${flight}`;
  return null;
}

function mergeAircraftLists(primaryList, secondaryList) {
  const merged = new Map();
  const order = [];

  const ingest = (list, preferFields) => {
    for (const raw of (Array.isArray(list) ? list : [])) {
      if (!raw || typeof raw !== "object") continue;
      const key = aircraftMergeKey(raw);
      if (!key) {
        order.push({ standalone: raw });
        continue;
      }
      if (!merged.has(key)) {
        merged.set(key, { ...raw });
        order.push(key);
      } else {
        const cur = merged.get(key);
        const combined = preferFields ? { ...cur, ...raw } : { ...raw, ...cur };
        // Keep best available metadata if missing in one feed
        if (!combined.r && (cur.r || raw.r)) combined.r = cur.r || raw.r;
        if (!combined.t && (cur.t || raw.t)) combined.t = cur.t || raw.t;
        if (!combined.desc && (cur.desc || raw.desc)) combined.desc = cur.desc || raw.desc;
        if (!combined.ownOp && (cur.ownOp || raw.ownOp)) combined.ownOp = cur.ownOp || raw.ownOp;
        if (combined.squawk == null && (cur.squawk != null || raw.squawk != null)) {
          combined.squawk = cur.squawk ?? raw.squawk;
        }
        // Military flag: keep it if either feed set it.
        if ((Number(cur.dbFlags) | Number(raw.dbFlags)) > 0) {
          combined.dbFlags = (Number(cur.dbFlags) || 0) | (Number(raw.dbFlags) || 0);
        }
        merged.set(key, combined);
      }
    }
  };

  ingest(primaryList, false);
  ingest(secondaryList, false);

  const out = [];
  for (const item of order) {
    if (item && typeof item === "object" && item.standalone) {
      out.push(item.standalone);
    } else if (merged.has(item)) {
      out.push(merged.get(item));
      merged.delete(item);
    }
  }
  return out;
}

// Hedged priority race: starts next feed on failure or HEDGE_DELAY_MS,
// resolves as soon as a good response arrives, and briefly collects any
// peer feed that finishes within MERGE_GRACE_MS to enrich coverage.
function raceAndEnrichFeeds(feeds, cfOptions, timeoutMs = UPSTREAM_TIMEOUT_MS, hedgeMs = HEDGE_DELAY_MS, graceMs = MERGE_GRACE_MS) {
  return new Promise((resolve) => {
    const errors = [];
    const successes = [];
    const launched = new Set();
    let settledCount = 0;
    let firstWinTime = null;
    let graceTimer = null;
    let resolved = false;

    const finish = () => {
      if (resolved) return;
      resolved = true;
      if (graceTimer) clearTimeout(graceTimer);

      if (successes.length > 0) {
        const primary = successes[0];
        let combinedAc = primary.res.ac;
        const usedSources = [primary.feed.name];

        for (let idx = 1; idx < successes.length; idx++) {
          const extra = successes[idx];
          combinedAc = mergeAircraftLists(combinedAc, extra.res.ac);
          usedSources.push(extra.feed.name);
        }

        resolve({
          feedNames: usedSources,
          primaryFeed: primary.feed,
          res: {
            ...primary.res,
            ac: combinedAc
          },
          errors
        });
        return;
      }

      resolve({ errors });
    };

    const launch = (i) => {
      if (resolved || i >= feeds.length || launched.has(i)) return;
      launched.add(i);
      const feed = feeds[i];
      const hedge = setTimeout(() => launch(i + 1), hedgeMs);

      fetchJsonWithTimeout(feed.name, feed.url, cfOptions, timeoutMs, feed.headers || null).then((res) => {
        clearTimeout(hedge);
        settledCount++;

        if (res.ok) {
          successes.push({ feed, res });
          logOk(feed.name, res.ac.length);
          if (firstWinTime === null) {
            firstWinTime = Date.now();
            // If primary returned 0 aircraft, try launching next feed right away
            if (res.ac.length === 0 && i + 1 < feeds.length) {
              launch(i + 1);
            }
            graceTimer = setTimeout(finish, graceMs);
          }
          if (settledCount >= feeds.length) {
            finish();
          }
          return;
        }

        errors.push({ feed: feed.name, error: res.error });
        if (res.status !== 429 || !/cooldown|retrying later/.test(res.error || "")) {
          logFailure("feed-error", { feed: feed.name, status: res.status, error: res.error });
        }
        launch(i + 1);

        if (settledCount >= feeds.length) {
          finish();
        }
      });
    };

    launch(0);
  });
}

function rememberGood(key, payload) {
  memoryCache.delete(key); // re-insert so the newest entry is last (oldest-first eviction)
  memoryCache.set(key, { payload, savedAt: Date.now() });
  if (memoryCache.size > MEMORY_MAX_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    memoryCache.delete(oldest);
  }
}

function parsePointRequest(url) {
  const pointMatch = url.pathname.match(
    /^\/lat\/(-?\d+(?:\.\d+)?)\/lon\/(-?\d+(?:\.\d+)?)\/dist\/(\d+(?:\.\d+)?)$/
  );
  if (pointMatch) {
    return {
      lat: Number(pointMatch[1]),
      lon: Number(pointMatch[2]),
      rawDist: Number(pointMatch[3])
    };
  }

  // Also support ?lat=...&lon=...&dist=... on / or /aircraft
  if (url.pathname === "/" || url.pathname === "/aircraft") {
    const qLat = url.searchParams.get("lat");
    const qLon = url.searchParams.get("lon");
    const qDist = url.searchParams.get("dist") ?? url.searchParams.get("radius");
    if (qLat !== null && qLon !== null && qDist !== null) {
      return {
        lat: Number(qLat),
        lon: Number(qLon),
        rawDist: Number(qDist)
      };
    }
  }

  return null;
}

// Optional ?s=&n=&w=&e= box for /mil. Returns null when absent or invalid.
function parseBbox(url) {
  const p = ["s", "n", "w", "e"].map((k) => url.searchParams.get(k));
  if (p.some((v) => v === null)) return null;
  const [s, n, w, e] = p.map(Number);
  if (![s, n, w, e].every(Number.isFinite)) return null;
  if (s < -90 || n > 90 || s >= n || w < -180 || e > 180 || w >= e) return null;
  return { s, n, w, e };
}

// ---- Origin lock ---------------------------------------------------------------------
// Only HOSAC itself may use this worker. Browsers always send an Origin header on
// cross-site requests and pages can't fake it, so other websites are refused.
// (A script outside a browser can fake Origin; this stops casual reuse, not a determined attacker.)
const ALLOWED_ORIGINS = new Set([
  "https://andyfrog391.github.io"
]);
// Local testing: http://localhost:<any port>, http://127.0.0.1:<any port>, and index.html
// opened straight from disk (browsers send Origin "null" for file:// pages).
const ALLOW_LOCAL_TESTING = false; // true only while testing from this computer
// Paths anyone may open directly in a browser tab (no Origin header), for checking the worker.
const PUBLIC_PATHS = new Set(["/health"]);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (ALLOW_LOCAL_TESTING) {
    if (origin === "null") return true;
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  }
  return false;
}

function withCorsFor(response, origin) {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (isAllowedOrigin(origin)) {
      return withCorsFor(await handleRequest(request, env, ctx), origin);
    }
    if (!origin && PUBLIC_PATHS.has(url.pathname)) {
      return handleRequest(request, env, ctx);
    }
    return new Response(JSON.stringify({ success: false, error: "Forbidden: this worker only serves HOSAC" }), {
      status: 403,
      headers: { "Content-Type": "application/json", "Vary": "Origin" }
    });
  }
};

async function handleRequest(request, env, ctx) {
  {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== "GET") {
      return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
    }

    if (url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        version: "1.10",
        flyItaly: { key: Boolean(env && env.FLYITALY_KEY), usedThisMonth: flyItalyUsage.used, quota: flyItalyUsage.quota, state: flyItalyState() },
        cachedKeys: memoryCache.size,
        airplanesLiveEnabled: AIRPLANES_LIVE_ENABLED,
        adsbOneEnabled: ADSB_ONE_ENABLED,
        opensky: {
          enabled: OPENSKY_ENABLED,
          account: Boolean(env && env.OPENSKY_CLIENT_ID && env.OPENSKY_CLIENT_SECRET),
          cooldownSec: Math.max(0, Math.ceil((openskyCooldownUntil - Date.now()) / 1000)),
          lastError: openskyLastError
        },
        cooldowns: Object.fromEntries(
          Array.from(feedCooldownUntil.entries())
            .filter(([, until]) => until > Date.now())
            .map(([k, until]) => [k, Math.ceil((until - Date.now()) / 1000)])
        ),
        blocked: Object.fromEntries(feedBlockedReason.entries())
      });
    }

    // ---- All military aircraft (optionally cut to a box) ----
    if (url.pathname === "/mil") {
      const bbox = parseBbox(url);
      const memKey = "mil";
      let payload = null;
      let cacheTag = "MISS";

      const mem = memoryCache.get(memKey);
      if (mem && Date.now() - mem.savedAt < MEMORY_FRESH_MS) {
        payload = mem.payload;
        cacheTag = "MEMORY";
      } else {
        const feeds = [
          { name: "adsb.lol", url: "https://api.adsb.lol/v2/mil" },
          { name: "adsb.fi", url: "https://opendata.adsb.fi/api/v2/mil" }
        ];
        if (AIRPLANES_LIVE_ENABLED) feeds.push({ name: "airplanes.live", url: "https://api.airplanes.live/v2/mil" });

        const raced = await raceAndEnrichFeeds(feeds, { cacheTtl: 10, cacheEverything: true }, UPSTREAM_TIMEOUT_LARGE_MS);
        if (raced.res) {
          payload = {
            success: true,
            source: raced.feedNames.join("+"),
            now: raced.res.now,
            total: raced.res.ac.length,
            ac: raced.res.ac
          };
          rememberGood(memKey, payload);
        } else if (mem && Date.now() - mem.savedAt < MEMORY_STALE_MAX_MS) {
          payload = {
            ...mem.payload,
            stale: true,
            staleAgeSec: Math.round((Date.now() - mem.savedAt) / 1000),
            source: `${mem.payload.source || "cache"}-stale`,
            errors: raced.errors
          };
          cacheTag = "STALE-MEMORY";
        } else {
          logFailure("all-feeds-failed", { route: "/mil", errors: raced.errors });
          return jsonResponse({ success: false, source: "worker", ac: [], errors: raced.errors }, 502);
        }
      }

      const ac = bbox
        ? payload.ac.filter((a) => {
          const lat = Number(a?.lat);
          const lon = Number(a?.lon);
          return Number.isFinite(lat) && Number.isFinite(lon) &&
            lat >= bbox.s && lat <= bbox.n && lon >= bbox.w && lon <= bbox.e;
        })
        : payload.ac;

      return jsonResponse(
        { ...payload, total: ac.length, ac, ...(bbox ? { bbox } : {}) },
        200,
        { "Cache-Control": "public, max-age=10", "X-HOSAC-Cache": cacheTag }
      );
    }

    const pointReq = parsePointRequest(url);
    if (pointReq) {
      const { lat, lon, rawDist } = pointReq;

      if (
        !Number.isFinite(lat) || lat < -90 || lat > 90 ||
        !Number.isFinite(lon) || lon < -180 || lon > 180 ||
        !Number.isFinite(rawDist) || rawDist <= 0
      ) {
        return jsonResponse({ success: false, error: "Invalid coordinates or radius" }, 400);
      }

      const startedAt = Date.now();
      const patient = url.searchParams.get("patient") === "1";
      const budget = patient ? PATIENT_BUDGET_MS : RESPONSE_BUDGET_MS;
      const dist = Math.min(250, Math.max(1, Math.round(rawDist)));
      const latStr = lat.toFixed(2);
      const lonStr = lon.toFixed(2);
      const memKey = `${latStr}/${lonStr}/${dist}`;
      const timeoutMs = patient ? PATIENT_TIMEOUT_MS : Math.min(RESPONSE_BUDGET_MS - 800, dist >= LARGE_RADIUS_NM ? UPSTREAM_TIMEOUT_LARGE_MS : UPSTREAM_TIMEOUT_MS);

      const feeds = [
        { name: "adsb.lol", url: `https://api.adsb.lol/v2/point/${latStr}/${lonStr}/${dist}` },
        { name: "adsb.fi", url: `https://opendata.adsb.fi/api/v3/lat/${latStr}/lon/${lonStr}/dist/${dist}` }
      ];
      if (ADSB_ONE_ENABLED) {
        feeds.splice(1, 0, { name: "adsb.one", url: `https://api.adsb.one/v2/point/${latStr}/${lonStr}/${dist}` });
      }
      if (AIRPLANES_LIVE_ENABLED) {
        feeds.push({ name: "airplanes.live", url: `https://api.airplanes.live/v2/point/${latStr}/${lonStr}/${dist}` });
      }
      // FlyItalyADSB: second in line (the watch asks it alongside adsb.lol); behind the others if this
      // month's use is ahead of pace; left out for the screen when the month's allowance is nearly gone.
      if (env && env.FLYITALY_KEY) {
        const fia = { name: "flyitaly", url: `${FLYITALY_URL}/lat/${latStr}/lon/${lonStr}/dist/${Math.min(FLYITALY_MAX_KM, Math.round(dist * 1.852))}`, headers: { "X-Api-Key": env.FLYITALY_KEY } };
        const st = flyItalyState();
        if (patient || st === "ok") feeds.splice(1, 0, fia);
        else if (st === "ahead-of-pace") feeds.push(fia);
      }

      const mem = memoryCache.get(memKey);
      if (mem && Date.now() - mem.savedAt < CIRCLE_FRESH_MS) {
        return jsonResponse(mem.payload, 200, {
          "Cache-Control": "public, max-age=2",
          "X-HOSAC-Cache": "MEMORY"
        });
      }

      const cfCache = caches?.default;
      const freshCacheKey = new Request(
        `${url.origin}/cache/fresh/lat/${latStr}/lon/${lonStr}/dist/${dist}`,
        { method: "GET" }
      );
      const lastGoodKey = new Request(
        `${url.origin}/cache/lastgood/lat/${latStr}/lon/${lonStr}/dist/${dist}`,
        { method: "GET" }
      );

      if (cfCache) {
        try {
          const freshHit = await cfCache.match(freshCacheKey);
          if (freshHit) {
            const headers = new Headers(freshHit.headers);
            Object.entries(CORS_HEADERS).forEach(([k, v]) => headers.set(k, v));
            headers.set("X-HOSAC-Cache", "FRESH");
            return new Response(freshHit.body, { status: freshHit.status, headers });
          }
        } catch (_) {}
      }

      // OpenSky is the last resort. It starts early (OPENSKY_HEDGE_MS) if the community feeds are slow,
      // or straight away once they have all failed; its answer is used only if theirs never comes.
      let openskyPromise = null;
      const startOpenSky = () => {
        if (openskyPromise || !OPENSKY_ENABLED) return openskyPromise;
        const left = budget - (Date.now() - startedAt);
        if (left < OPENSKY_MIN_TIME_MS) return null;
        openskyPromise = fetchOpenSkyCircle(lat, lon, dist, env, left - 200);
        return openskyPromise;
      };
      const openskyHedge = setTimeout(startOpenSky, OPENSKY_HEDGE_MS);
      // The watch asks its first two feeds at once and, after the first answer, waits up to
      // PATIENT_MERGE_MS for the other, then combines both lists (each network sees aircraft the other
      // misses: FlyItalyADSB answers quickest but has had about a fifth fewer aircraft round here).
      let raced = await raceAndEnrichFeeds(feeds, { cacheTtl: 2, cacheEverything: true }, timeoutMs, patient ? 0 : HEDGE_DELAY_MS, patient ? PATIENT_MERGE_MS : MERGE_GRACE_MS);
      clearTimeout(openskyHedge);
      const errors = raced.errors;

      if (!raced.res) {
        const pending = startOpenSky();
        if (pending) {
          // Never wait past the time budget: then the last known positions are served instead.
          const left = Math.max(0, budget - (Date.now() - startedAt));
          const os = await Promise.race([pending, new Promise((res) => setTimeout(() => res({ ok: false, error: "too slow" }), left))]);
          if (os.ok) {
            raced = { feedNames: ["opensky"], res: { now: os.now, ac: os.ac }, errors };
          } else {
            errors.push({ feed: "opensky", error: os.error });
          }
        }
      }

      if (raced.res) {
        const payload = {
          success: true,
          source: raced.feedNames.join("+"),
          now: raced.res.now,
          total: raced.res.ac.length,
          ac: raced.res.ac
        };

        rememberGood(memKey, payload);

        const freshResp = jsonResponse(payload, 200, {
          "Cache-Control": "public, max-age=2",
          "X-HOSAC-Cache": "MISS"
        });

        if (cfCache && ctx?.waitUntil) {
          const lastGoodResp = jsonResponse(payload, 200, {
            "Cache-Control": "public, max-age=600"
          });
          ctx.waitUntil(
            Promise.all([
              cfCache.put(freshCacheKey, freshResp.clone()),
              cfCache.put(lastGoodKey, lastGoodResp)
            ]).catch(() => {})
          );
        }
        return freshResp;
      }

      // Every feed failed: serve last known good data
      if (cfCache) {
        try {
          const fallbackHit = await cfCache.match(lastGoodKey);
          if (fallbackHit) {
            const data = await fallbackHit.json();
            return jsonResponse(
              {
                ...data,
                success: true,
                stale: true,
                source: `${data.source || "cache"}-stale`,
                errors
              },
              200,
              {
                "Cache-Control": "public, max-age=10",
                "X-HOSAC-Cache": "STALE"
              }
            );
          }
        } catch (_) {}
      }

      const staleMem = memoryCache.get(memKey);
      if (staleMem && Date.now() - staleMem.savedAt < MEMORY_STALE_MAX_MS) {
        const ageSec = Math.round((Date.now() - staleMem.savedAt) / 1000);
        return jsonResponse(
          {
            ...staleMem.payload,
            success: true,
            stale: true,
            staleAgeSec: ageSec,
            source: `${staleMem.payload.source || "cache"}-stale`,
            errors
          },
          200,
          {
            "Cache-Control": "public, max-age=10",
            "X-HOSAC-Cache": "STALE-MEMORY"
          }
        );
      }

      // No copy of this exact circle: use a bigger remembered circle with the same centre, trimmed down.
      const wider = widerMemoryCircle(latStr, lonStr, dist, lat, lon);
      if (wider) {
        return jsonResponse(
          { ...wider, success: true, stale: true, source: `${wider.source || "cache"}-stale`, errors },
          200,
          { "Cache-Control": "public, max-age=10", "X-HOSAC-Cache": "STALE-WIDER" }
        );
      }

      logFailure("all-feeds-failed", { route: `/point ${latStr},${lonStr} ${dist}nm`, errors });
      return jsonResponse({ success: false, source: "worker", ac: [], errors }, 502);
    }

    const hexMatch = url.pathname.match(/^\/hex\/(~?[0-9a-fA-F]{6})$/);
    if (hexMatch) {
      const hex = hexMatch[1].toLowerCase();
      const feeds = [
        { name: "adsb.lol", url: `https://api.adsb.lol/v2/hex/${hex}` },
        { name: "adsb.fi", url: `https://opendata.adsb.fi/api/v2/hex/${hex}` }
      ];
      if (ADSB_ONE_ENABLED) feeds.push({ name: "adsb.one", url: `https://api.adsb.one/v2/hex/${hex}` });
      if (AIRPLANES_LIVE_ENABLED) feeds.push({ name: "airplanes.live", url: `https://api.airplanes.live/v2/hex/${hex}` });

      const results = await Promise.all(
        feeds.map(async (feed) => {
          const res = await fetchJsonWithTimeout(feed.name, feed.url);
          if (!res.ok) return { name: feed.name, error: res.error };
          const ac = (res.ac || []).find((a) => Number.isFinite(a?.lat) && Number.isFinite(a?.lon));
          if (!ac) return { name: feed.name, error: "no live position" };
          return { name: feed.name, ac };
        })
      );

      const good = results
        .filter((r) => r.ac)
        .sort((a, b) => (Number.isFinite(a.ac.seen_pos) ? a.ac.seen_pos : 999) - (Number.isFinite(b.ac.seen_pos) ? b.ac.seen_pos : 999));

      if (good.length > 0) {
        return jsonResponse(
          { success: true, source: good[0].name, ac: [good[0].ac] },
          200,
          { "Cache-Control": "public, max-age=5" }
        );
      }

      return jsonResponse({ success: true, source: null, ac: [], errors: results }, 200);
    }

    return jsonResponse({ success: false, error: "Not Found" }, 404);
  }
}

// ---- Helpers added in v1.5 ------------------------------------------------------------

function distanceNm(lat1, lon1, lat2, lon2) {
  const R = 3440.065; // Earth radius in nautical miles
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// A remembered result for the same centre but a larger radius, cut down to the radius asked for.
function widerMemoryCircle(latStr, lonStr, dist, lat, lon) {
  let best = null;
  for (const [key, entry] of memoryCache) {
    const m = key.match(/^(-?[\d.]+)\/(-?[\d.]+)\/(\d+)$/);
    if (!m || m[1] !== latStr || m[2] !== lonStr || Number(m[3]) < dist) continue;
    if (Date.now() - entry.savedAt > MEMORY_STALE_MAX_MS) continue;
    if (!best || entry.savedAt > best.savedAt) best = entry;
  }
  if (!best) return null;
  const ac = (best.payload.ac || []).filter((a) => {
    const aLat = Number(a && a.lat);
    const aLon = Number(a && a.lon);
    return Number.isFinite(aLat) && Number.isFinite(aLon) && distanceNm(lat, lon, aLat, aLon) <= dist;
  });
  return { ...best.payload, ac, total: ac.length, staleAgeSec: Math.round((Date.now() - best.savedAt) / 1000) };
}

async function openskyAuthHeader(env) {
  if (!env || !env.OPENSKY_CLIENT_ID || !env.OPENSKY_CLIENT_SECRET) return {};
  if (openskyToken && openskyToken.until - Date.now() > 60 * 1000) {
    return { Authorization: `Bearer ${openskyToken.token}` };
  }
  if (Date.now() < openskyAuthCooldownUntil) return {}; // sign-in failing lately: go without it
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), OPENSKY_AUTH_TIMEOUT_MS);
  try {
    const res = await fetch(OPENSKY_TOKEN_URL, {
      method: "POST",
      signal: ctl.signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: env.OPENSKY_CLIENT_ID,
        client_secret: env.OPENSKY_CLIENT_SECRET
      })
    });
    if (!res.ok) throw new Error(`token HTTP ${res.status}`);
    const j = await res.json();
    openskyToken = { token: j.access_token, until: Date.now() + (Number(j.expires_in) || 1800) * 1000 };
    return { Authorization: `Bearer ${openskyToken.token}` };
  } catch (err) {
    openskyAuthCooldownUntil = Date.now() + OPENSKY_AUTH_RETRY_MS;
    logFailure("opensky-auth", { feed: "opensky", error: err && err.name === "AbortError" ? "sign-in timed out" : String(err && err.message || err) });
    return {}; // fall back to anonymous
  } finally {
    clearTimeout(timer);
  }
}

// OpenSky state vector -> the ADSBExchange-v2 fields HOSAC uses.
// [icao24, callsign, country, time_position, last_contact, lon, lat, baro_alt_m, on_ground,
//  velocity_ms, true_track, vertical_rate_ms, sensors, geo_alt_m, squawk, spi, position_source, category]
function openskyToReadsb(sv, nowSec) {
  if (!Array.isArray(sv)) return null;
  const lat = Number(sv[6]);
  const lon = Number(sv[5]);
  if (sv[6] == null || sv[5] == null || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const M_TO_FT = 3.28084;
  const out = {
    hex: String(sv[0] || "").trim().toLowerCase(),
    flight: sv[1] ? String(sv[1]) : undefined,
    lat,
    lon,
    alt_baro: sv[8] ? "ground" : (Number.isFinite(sv[7]) ? Math.round(sv[7] * M_TO_FT) : undefined),
    alt_geom: Number.isFinite(sv[13]) ? Math.round(sv[13] * M_TO_FT) : undefined,
    gs: Number.isFinite(sv[9]) ? Math.round(sv[9] * 1.943844 * 10) / 10 : undefined,
    track: Number.isFinite(sv[10]) ? sv[10] : undefined,
    baro_rate: Number.isFinite(sv[11]) ? Math.round(sv[11] * 196.8504) : undefined,
    squawk: sv[14] || undefined,
    seen_pos: Number.isFinite(sv[3]) ? Math.max(0, nowSec - sv[3]) : undefined,
    seen: Number.isFinite(sv[4]) ? Math.max(0, nowSec - sv[4]) : undefined,
    src: "opensky"
  };
  return out;
}

async function fetchOpenSkyCircle(lat, lon, distNm, env, timeoutMs = UPSTREAM_TIMEOUT_LARGE_MS) {
  const now = Date.now();
  if (now < openskyCooldownUntil) return { ok: false, error: openskyLastError || "cooldown" };
  if (now - openskyLastCall < OPENSKY_MIN_GAP_MS) return { ok: false, error: "waiting (OpenSky allowance)" };
  openskyLastCall = now;

  const dLat = distNm / 60;
  const dLon = distNm / (60 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
  const q = new URLSearchParams({
    lamin: (lat - dLat).toFixed(3), lamax: (lat + dLat).toFixed(3),
    lomin: (lon - dLon).toFixed(3), lomax: (lon + dLon).toFixed(3)
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs));
  try {
    const res = await fetch(`https://opensky-network.org/api/states/all?${q}`, {
      headers: { ...UPSTREAM_HEADERS, ...(await openskyAuthHeader(env)) },
      signal: controller.signal
    });
    if (res.status === 429) {
      const wait = Number(res.headers.get("X-Rate-Limit-Retry-After-Seconds"));
      openskyCooldownUntil = Date.now() + (Number.isFinite(wait) && wait > 0 ? Math.min(wait, 6 * 3600) * 1000 : 15 * 60 * 1000);
      openskyLastError = "HTTP 429 (daily allowance used up)";
      logFailure("feed-error", { feed: "opensky", status: 429, error: openskyLastError });
      return { ok: false, error: openskyLastError };
    }
    if (!res.ok) {
      openskyLastError = `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403) openskyCooldownUntil = Date.now() + BLOCKED_COOLDOWN_MS;
      logFailure("feed-error", { feed: "opensky", status: res.status, error: openskyLastError });
      return { ok: false, error: openskyLastError };
    }
    const data = await res.json();
    const nowSec = Number(data && data.time) || Math.floor(Date.now() / 1000);
    const ac = (Array.isArray(data && data.states) ? data.states : [])
      .map((sv) => openskyToReadsb(sv, nowSec))
      .filter((a) => a && distanceNm(lat, lon, a.lat, a.lon) <= distNm);
    openskyLastError = null;
    logOk("opensky", ac.length);
    return { ok: true, now: nowSec * 1000, ac };
  } catch (err) {
    openskyLastError = err && err.name === "AbortError" ? "timeout" : String(err && err.message || err);
    logFailure("feed-error", { feed: "opensky", error: openskyLastError });
    return { ok: false, error: openskyLastError };
  } finally {
    clearTimeout(timer);
  }
}
