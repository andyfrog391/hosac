// aircraft: OpenSky is started early when the community feeds are slow, adsb.fi rests after a 403.
// Run: node tests/aircraft.test.mjs
import assert from "node:assert/strict";
import { loadWorker, ORIGIN } from "./load.mjs";

let mode = "lolSlow";
const hits = { lol: 0, fi: 0, os: 0 };
const ac = (hex) => ({ hex, lat: 51.8, lon: -2.5, flight: "TEST1" });
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(Object.assign(new Error("aborted"), { name: "AbortError" })); });
});
globalThis.caches = undefined;
globalThis.fetch = async (u, init = {}) => {
  const url = String(u);
  if (url.includes("adsb.lol")) {
    hits.lol++;
    if (mode === "lolOk") return new Response(JSON.stringify({ now: Date.now(), ac: [ac("aaa111")] }));
    await sleep(10000, init.signal); // never answers in time
  }
  if (url.includes("adsb.fi")) { hits.fi++; return new Response("<!DOCTYPE html><html>blocked</html>", { status: 403 }); }
  if (url.includes("opensky-network.org/api/states")) {
    hits.os++;
    await sleep(800, init.signal);
    return new Response(JSON.stringify({ time: Math.floor(Date.now() / 1000), states: [["bbb222", "OSKY1 ", "UK", 0, 0, -2.5, 51.8, 3000, false, 120, 90, 0, null, 3100, "1234"]] }));
  }
  throw new Error("unexpected " + url);
};

const w = await loadWorker("aircraft-worker.js");
const get = (path) => w.fetch(new Request(`https://a${path}`, { headers: { Origin: ORIGIN } }), {}, { waitUntil() {} });

// adsb.lol hangs and adsb.fi refuses: OpenSky, started early, still answers inside the time budget.
let t = performance.now();
let r = await get("/lat/51.73/lon/-2.53/dist/44");
let j = await r.json();
const took = performance.now() - t;
assert.equal(r.status, 200, "no 502 when OpenSky can answer");
assert.equal(j.source, "opensky");
assert.equal(j.ac[0].hex, "bbb222");
assert.ok(took < 5200, `answered within the budget (${Math.round(took)} ms)`);
assert.equal(hits.fi, 1);

// adsb.fi is now resting (2 h): the next request doesn't ask it again.
mode = "lolOk";
r = await get("/lat/51.73/lon/-2.53/dist/25");
j = await r.json();
assert.equal(j.source, "adsb.lol");
assert.equal(hits.fi, 1, "adsb.fi left alone after its 403");
assert.equal(hits.os, 1, "OpenSky not used when adsb.lol answers quickly");

// Other sites are still refused.
const bad = await w.fetch(new Request("https://a/lat/51.73/lon/-2.53/dist/25", { headers: { Origin: "https://example.com" } }), {}, {});
assert.equal(bad.status, 403);
console.log("aircraft: all passed");

// Patient mode (the watch): a feed that takes 5 s still counts; the screen's normal request doesn't wait for it.
mode = "lolLate";
const realFetch = globalThis.fetch;
let tokenCalls = 0;
globalThis.fetch = async (u, init = {}) => {
  const url = String(u);
  if (url.includes("adsb.lol")) { hits.lol++; await sleep(5000, init.signal); return new Response(JSON.stringify({ now: Date.now(), ac: [ac("ccc333")] })); }
  if (url.includes("auth.opensky")) { tokenCalls++; await sleep(60000, init.signal); } // sign-in hangs
  return realFetch(u, init);
};
const env2 = { OPENSKY_CLIENT_ID: "id", OPENSKY_CLIENT_SECRET: "secret" };
const get2 = (path) => w.fetch(new Request(`https://a${path}`, { headers: { Origin: ORIGIN } }), env2, { waitUntil() {} });
t = performance.now();
r = await get2("/lat/51.73/lon/-2.53/dist/61?patient=1");
j = await r.json();
assert.equal(j.source, "adsb.lol", "patient request waits for the slow feed");
assert.ok(performance.now() - t < 14500, "within the patient budget");
t = performance.now();
r = await get2("/lat/51.73/lon/-2.53/dist/62");
const quick = performance.now() - t;
assert.ok(quick < 5600, `screen request still answers within its budget even with OpenSky's sign-in hanging (${Math.round(quick)} ms)`);
assert.ok(tokenCalls <= 1, "a failed sign-in isn't retried straight away");
console.log("aircraft patient mode: all passed");

// FlyItalyADSB as the second source: adsb.lol hangs, FlyItalyADSB answers (with the key sent).
let fiaHits = 0, fiaKey = null, fiaUsed = 1000;
globalThis.fetch = async (u, init = {}) => {
  const url = String(u);
  if (url.includes("adsb.lol")) { await sleep(10000, init.signal); }
  if (url.startsWith("https://api.flyitalyadsb.com/v2/lat/")) {
    fiaHits++; fiaKey = init.headers && init.headers["X-Api-Key"];
    return new Response(JSON.stringify({ now: Date.now(), count: 1, ac: [ac("ddd444")] }), { headers: { "X-FIA-Used-Month": String(fiaUsed), "X-FIA-Quota-Month": "300000" } });
  }
  return realFetch(u, init);
};
const env3 = { ...env2, FLYITALY_KEY: "test-key" };
const get3 = (path) => w.fetch(new Request(`https://a${path}`, { headers: { Origin: ORIGIN } }), env3, { waitUntil() {} });
r = await get3("/lat/51.73/lon/-2.53/dist/63");
j = await r.json();
assert.equal(j.source, "flyitaly", "FlyItalyADSB answers when adsb.lol doesn't");
assert.equal(fiaKey, "test-key", "the key is sent");
assert.equal(fiaHits, 1);
// Nearly used up for the month: the screen leaves it alone, the watch still uses it.
fiaUsed = 299500;
r = await get3("/lat/51.73/lon/-2.53/dist/64"); await r.json();   // learns the usage
const before = fiaHits;
r = await get3("/lat/51.73/lon/-2.53/dist/65"); await r.json();
assert.equal(fiaHits, before, "screen requests skip FlyItalyADSB when the month's allowance is nearly gone");
r = await get3("/lat/51.73/lon/-2.53/dist/66?patient=1"); j = await r.json();
assert.equal(fiaHits, before + 1, "the watch still uses it");
assert.equal(j.source, "flyitaly");
console.log("aircraft FlyItalyADSB: all passed");

// The watch combines both: FlyItalyADSB answers at once, adsb.lol 2 s later; both lists are merged.
fiaUsed = 1000;
globalThis.fetch = async (u, init = {}) => {
  const url = String(u);
  if (url.includes("adsb.lol")) { await sleep(2000, init.signal); return new Response(JSON.stringify({ now: Date.now(), ac: [ac("aaa111"), ac("eee555")] })); }
  if (url.startsWith("https://api.flyitalyadsb.com/v2/lat/")) return new Response(JSON.stringify({ now: Date.now(), ac: [ac("aaa111"), ac("fff666")] }), { headers: { "X-FIA-Used-Month": "1000", "X-FIA-Quota-Month": "300000" } });
  return realFetch(u, init);
};
r = await get3("/lat/51.73/lon/-2.53/dist/67?patient=1"); j = await r.json();
assert.deepEqual(j.ac.map((a) => a.hex).sort(), ["aaa111", "eee555", "fff666"], "the watch gets both networks' aircraft");
assert.match(j.source, /flyitaly/); assert.match(j.source, /adsb\.lol/);
console.log("aircraft watch merge: all passed");
process.exit(0);
