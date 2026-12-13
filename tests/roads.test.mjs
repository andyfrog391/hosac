// hosac-roads: refresh only when due, unchanged lists aren't rewritten, finished closures dropped.
// Run: node tests/roads.test.mjs
import assert from "node:assert/strict";
import { loadWorker, clock, ORIGIN } from "./load.mjs";
const iso = (ms) => new Date(clock.t + ms).toISOString();
const rec = (id, posList, road, dir, where, mgmt, cause, start, end, status = "active") => ({ sitRoadOrCarriagewayOrLaneManagement: {
  idG: id, roadOrCarriagewayOrLaneManagementType: { value: mgmt }, validity: { validityStatus: status, validityTimeSpecification: { overallStartTime: start, overallEndTime: end } },
  cause: { causeType: { value: cause } }, locationReference: { locLinearLocation: { gmlLineString: { locGmlLineString: { srsDimension: "2", posList } },
    supplementaryPositionalDescription: { locationDescription: where }, locSingleRoadLinearLocation: { linearWithinLinearElement: { directionOnLinearSection: { value: dir }, linearElement: { locLinearElementByCode: { roadName: { value: road } } } } } } } } });
let calls = { unplanned: 0, planned: 0 };
globalThis.fetch = async (u) => {
  const planned = String(u).includes("closureType=planned"); calls[planned ? "planned" : "unplanned"]++;
  const recs = planned ? [
    rec("P1", "51.580 -2.700 51.570 -2.715", "M4", "westBound", "M4 westbound J21 to J23 Prince of Wales Bridge", "carriagewayClosures", "roadMaintenance", iso(3 * 3600e3), iso(11 * 3600e3)),
    rec("P2", "51.612 -2.650 51.613 -2.640", "M48", "westBound", "M48 westbound J1 to J2", "laneClosures", "roadMaintenance", iso(-20 * 86400e3), iso(20 * 86400e3))
  ] : [
    rec("U1", "51.610 -2.655 51.612 -2.640", "M48", "eastBound", "M48 eastbound J2 to J1 Severn Bridge", "carriagewayClosures", "poorEnvironment", iso(-3600e3), null),
    rec("U2", "51.85 -2.20 51.86 -2.19", "M5", "northBound", "M5 northbound J11 to J10", "laneClosures", "accident", iso(-600e3), null)
  ];
  return new Response(JSON.stringify({ D2Payload: { situation: recs.map((r, i) => ({ idG: "S" + i, situationRecord: [r] })) } }), { status: 200 });
};
const w = await loadWorker("roads-worker.js");
const store = new Map(); let puts = 0;
const env = { NH_API_KEY: "k", ROADS_KV: { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => { puts++; store.set(k, v); } } };
const refresh = async () => (await (await w.fetch(new Request("https://r/refresh", { method: "POST", headers: { Origin: ORIGIN } }), env)).json()).refresh;
const t0 = clock.t;
let r = await refresh();
assert.match(r.unplanned, /^refreshed/); assert.match(r.planned, /^refreshed/); assert.equal(puts, 2);
clock.t += 160e3; r = await refresh();
assert.match(r.unplanned, /^unchanged/); assert.match(r.planned, /^checked/); assert.equal(puts, 2, "unchanged list not written");
assert.deepEqual(calls, { unplanned: 2, planned: 1 });
clock.t = t0 + 61 * 60e3; r = await refresh();
assert.match(r.planned, /refreshed|unchanged/); assert.equal(calls.planned, 2, "roadworks re-read hourly");
const j = await (await w.fetch(new Request("https://r/?lat=51.73&lon=-2.53&r=60&planned=1", { headers: { Origin: ORIGIN } }), env)).json();
assert.ok(j.incidents.length >= 3);
const bad = await w.fetch(new Request("https://r/?lat=51.73&lon=-2.53", { headers: { Origin: "null" } }), env);
assert.equal(bad.status, 403, "only the real site may call");
console.log("roads: all passed");
