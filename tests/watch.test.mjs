// hosac-watch: passphrase, home pinning, Alexa proxy, Met Office alarms, overnight round-up.
// Run: node tests/watch.test.mjs
import assert from "node:assert/strict";
import { loadWorker, clock, RealDate, fakeD1, service, ORIGIN } from "./load.mjs";

const quiet = () => { const d = new RealDate(clock.t); const m = d.getUTCHours() * 60 + d.getUTCMinutes(); return m >= 1290 || m < 420; }; // winter: UK = UTC
let squawk = "7700", amber = true;
const spoken = [];
const env = {
  DB: fakeD1(),
  AIRCRAFT: service(() => ({ ac: [{ hex: "400001", flight: "BAW123", lat: 51.9, lon: -2.0, alt_baro: 30000, squawk, t: "A320" }] })),
  SHIPS: service(() => ({ ok: true, ships: [] })),
  ROADS: service((u) => (u.pathname === "/bridges" ? { ok: true, bridges: {} } : { ok: true, incidents: [] })),
  METOFFICE: service(() => ({ features: amber ? [{ geometry: { type: "Polygon", coordinates: [[[-3.2, 51.4], [-2.0, 51.4], [-2.0, 52.0], [-3.2, 52.0], [-3.2, 51.4]]] }, properties: { warningId: "W1", warningLevel: "AMBER", weatherType: ["RAIN"], validToDate: new RealDate(clock.t + 20 * 3600e3).toISOString() } }] : [] })),
  NOTIFY: service(async (u, req) => { const b = await req.json(); if (quiet()) return { ok: true, skipped: "quiet hours" }; spoken.push(b); return { ok: true, via: "Voice Monkey" }; })
};
const w = await loadWorker("watch-worker.js");
const call = async (path, opt = {}, key) => {
  const r = await w.fetch(new Request(`https://w${path}`, { ...opt, headers: { Origin: ORIGIN, "Content-Type": "application/json", ...(key != null ? { "X-Horizon-Key": key } : {}) } }), env);
  return [r.status, await r.json()];
};

// Passphrase
assert.equal((await call("/activity", {}, "x"))[1].error, "no-passphrase-set");
env.HORIZON_KEY = "correct horse";
assert.equal((await call("/activity"))[0], 401);
assert.equal((await call("/activity", {}, "correct hors"))[1].error, "passphrase");
assert.equal((await call("/activity", {}, "correct horse"))[1].ok, true);
assert.equal((await call("/notify", { method: "POST", body: "{}" }))[0], 401);
const bad = await w.fetch(new Request("https://w/activity", { headers: { Origin: "null", "X-Horizon-Key": "correct horse" } }), env);
assert.equal(bad.status, 403, "only the real site may call");

// Home moves only with setHome
let [, h] = await call("/home", { method: "POST", body: JSON.stringify({ lat: 55, lon: -4, alexaMode: "all" }) }, "correct horse");
assert.deepEqual(h.home, { lat: 51.7344, lon: -2.5307 });
[, h] = await call("/home", { method: "POST", body: JSON.stringify({ setHome: true, lat: 51.73, lon: -2.53 }) }, "correct horse");
assert.deepEqual(h.home, { lat: 51.73, lon: -2.53 });

// Health shows no alert text
const health = await (await w.fetch(new Request("https://w/health"), env)).json();
assert.ok(!("alerts" in (health.lastRun || {})));

// Overnight: alarms skipped in quiet hours; 07:00 round-up of what's still active only
const run = async () => (await call("/run", { method: "POST" }, "correct horse"))[1].summary;
clock.t = Date.parse("2026-12-13T23:00:00Z");
let s = await run();
assert.deepEqual(s.alerts.sort(), ["ac:400001:7700: quiet hours", "wxsevere:W1:amber: quiet hours"]);
clock.t += 3600e3; squawk = "1234"; await run();
clock.t = Date.parse("2026-12-14T06:58:00Z"); await run();
assert.equal(spoken.length, 0, "nothing spoken overnight");
clock.t = Date.parse("2026-12-14T07:00:00Z"); await run();
assert.equal(spoken.length, 1);
assert.match(spoken[0].speech, /^Good morning\. Still active from overnight: Met Office amber weather warning for rain/);
assert.doesNotMatch(spoken[0].speech, /Aircraft/, "the cleared emergency isn't mentioned");
clock.t += 120000; await run();
assert.equal(spoken.length, 1, "round-up only once");

// Amber upgraded to Red re-alerts
env.METOFFICE = service(() => ({ features: [{ geometry: { type: "Polygon", coordinates: [[[-3.2, 51.4], [-2.0, 51.4], [-2.0, 52.0], [-3.2, 52.0], [-3.2, 51.4]]] }, properties: { warningId: "W1", warningLevel: "RED", weatherType: ["RAIN"] } }] }));
clock.t += 120000; await run();
assert.match(spoken.at(-1).speech, /red weather warning/);

console.log("watch: all passed");
