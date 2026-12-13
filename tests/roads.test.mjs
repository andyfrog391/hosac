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

// Paged refresh (v0.9): one National Highways page per request, then stored in one go.
{
  const w2 = w; // same module (and its memory) as above
  clock.t += 10 * 60e3; // the incidents list is due again
  const store2 = new Map(); let puts2 = 0;
  const env2 = { NH_API_KEY: "k", ROADS_KV: { get: async (k) => (store2.has(k) ? JSON.parse(store2.get(k)) : null), put: async (k, v) => { puts2++; store2.set(k, v); } } };
  const realFetch = globalThis.fetch;
  let pageCalls = 0;
  // Two pages: the first hands back a cursor in the x-next header.
  globalThis.fetch = async (u) => {
    pageCalls++;
    const second = String(u).includes("pageCursor=");
    const res = await realFetch(u);
    const body = JSON.parse(await res.text());
    if (!second) body.D2Payload.situation = body.D2Payload.situation.slice(0, 1);
    else body.D2Payload.situation = body.D2Payload.situation.slice(1);
    return new Response(JSON.stringify(body), { status: 200, headers: second ? {} : { "x-next": "abc" } });
  };
  const post = (q, body) => w2.fetch(new Request(`https://r/refresh?type=unplanned&${q}`, { method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" }, ...(body ? { body } : {}) }), env2);
  let p1 = await post("step=page&page=1");
  assert.equal(p1.headers.get("X-Due"), "1");
  assert.equal(p1.headers.get("X-Next-Cursor"), "abc");
  const t1 = await p1.text();
  assert.equal(JSON.parse(t1).length, 1);
  let p2 = await post("step=page&page=2&cursor=abc");
  assert.equal(p2.headers.get("X-Next-Cursor"), null, "last page");
  const t2 = await p2.text();
  assert.equal(puts2, 0, "pages alone store nothing");
  const s = await (await post("step=store", `{"pages":2,"more":false,"parts":[${t1},${t2}]}`)).json();
  assert.match(s.refresh.unplanned, /^refreshed: 2 records \(2 pages\)/);
  assert.equal(puts2, 1);
  assert.equal(JSON.parse(store2.get("nat:unplanned")).records.length, 2);
  // Straight after: nothing due.
  const p3 = await post("step=page&page=1");
  assert.equal(p3.headers.get("X-Due"), "0");
  assert.equal(pageCalls, 2, "no National Highways call when nothing is due");
  globalThis.fetch = realFetch;
  console.log("roads paged refresh: all passed");
}
