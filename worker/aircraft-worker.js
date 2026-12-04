// HOSAC aircraft worker — v1.4 (origin-locked to HOSAC, near-live cache)
// Routes:
//   /lat/{lat}/lon/{lon}/dist/{nm}   aircraft within a circle (max 250 nm)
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
// The main map polls every 3.5 s and animates between fixes, so the circle route must
// hand out near-live data: a 10-15 s old copy makes every aircraft jump back, then forward.
const CIRCLE_FRESH_MS = 2500;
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

// airplanes.live refuses unregistered users with HTTP 403 and asks you to email
// them about your project. Leave this off until they have approved you.
const AIRPLANES_LIVE_ENABLED = false;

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

async function fetchJsonWithTimeout(feedName, feedUrl, cfOptions = undefined, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  if (isInCooldown(feedName)) {
    const blocked = feedBlockedReason.get(feedName);
    return { ok: false, status: 429, error: blocked ? `blocked (${blocked}), retrying later` : "HTTP 429 (cooldown active)" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init = {
      headers: UPSTREAM_HEADERS,
      signal: controller.signal
    };
    if (cfOptions) init.cf = cfOptions;

    const res = await fetch(feedUrl, init);
    const text = await res.text();

    if (res.status === 429) {
      setCooldown(feedName, feedName === "adsb.lol" ? 25000 : 20000);
    }

    if (res.status === 403) {
      feedBlockedReason.set(feedName, "HTTP 403");
      setCooldown(feedName, BLOCKED_COOLDOWN_MS);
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
function raceAndEnrichFeeds(feeds, cfOptions, timeoutMs = UPSTREAM_TIMEOUT_MS) {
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
      const hedge = setTimeout(() => launch(i + 1), HEDGE_DELAY_MS);

      fetchJsonWithTimeout(feed.name, feed.url, cfOptions, timeoutMs).then((res) => {
        clearTimeout(hedge);
        settledCount++;

        if (res.ok) {
          successes.push({ feed, res });
          if (firstWinTime === null) {
            firstWinTime = Date.now();
            // If primary returned 0 aircraft, try launching next feed right away
            if (res.ac.length === 0 && i + 1 < feeds.length) {
              launch(i + 1);
            }
            graceTimer = setTimeout(finish, MERGE_GRACE_MS);
          }
          if (settledCount >= feeds.length) {
            finish();
          }
          return;
        }

        errors.push({ feed: feed.name, error: res.error });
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
const ALLOW_LOCAL_TESTING = true;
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
        version: "1.4",
        cachedKeys: memoryCache.size,
        airplanesLiveEnabled: AIRPLANES_LIVE_ENABLED,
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

      const dist = Math.min(250, Math.max(1, Math.round(rawDist)));
      const latStr = lat.toFixed(2);
      const lonStr = lon.toFixed(2);
      const memKey = `${latStr}/${lonStr}/${dist}`;
      const timeoutMs = dist >= LARGE_RADIUS_NM ? UPSTREAM_TIMEOUT_LARGE_MS : UPSTREAM_TIMEOUT_MS;

      const feeds = [
        { name: "adsb.lol", url: `https://api.adsb.lol/v2/point/${latStr}/${lonStr}/${dist}` },
        { name: "adsb.fi", url: `https://opendata.adsb.fi/api/v3/lat/${latStr}/lon/${lonStr}/dist/${dist}` }
      ];
      if (AIRPLANES_LIVE_ENABLED) {
        feeds.push({ name: "airplanes.live", url: `https://api.airplanes.live/v2/point/${latStr}/${lonStr}/${dist}` });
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

      const raced = await raceAndEnrichFeeds(feeds, { cacheTtl: 2, cacheEverything: true }, timeoutMs);
      const errors = raced.errors;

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

      return jsonResponse({ success: false, source: "worker", ac: [], errors }, 502);
    }

    const hexMatch = url.pathname.match(/^\/hex\/(~?[0-9a-fA-F]{6})$/);
    if (hexMatch) {
      const hex = hexMatch[1].toLowerCase();
      const feeds = [
        { name: "adsb.lol", url: `https://api.adsb.lol/v2/hex/${hex}` },
        { name: "adsb.fi", url: `https://opendata.adsb.fi/api/v2/hex/${hex}` }
      ];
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
