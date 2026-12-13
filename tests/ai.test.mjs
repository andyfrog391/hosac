// hosac-ai: answers kept, unknown model falls back, daily cap. Run: node tests/ai.test.mjs
import assert from "node:assert/strict";
import { loadWorker } from "./load.mjs";
const store = new Map();
const KV = { get: async (k, t) => store.has(k) ? (t === "json" ? JSON.parse(store.get(k)) : store.get(k)) : null, put: async (k, v) => store.set(k, v) };
let calls = [];
globalThis.fetch = async (u, init) => { if (!String(u).includes("generativelanguage")) return new Response("<rss></rss>"); const b = JSON.parse(init.body); calls.push([String(u).split("/models/")[1], Boolean(b.tools)]);
  if (String(u).includes("gemini-3.8-flash")) return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Gloucestershire Police helicopter is searching for a missing walker near Lydney." }] }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://vertexaisearch.cloud.google.com/x", title: "gloucestershire.police.uk" } }] } }] })); };
const w = await loadWorker("ai-worker.js");
const env = { AI_KV: KV, GEMINI_API_KEY: "k" };
const post = async (p, b) => (await w.fetch(new Request("https://i" + p, { method: "POST", body: JSON.stringify(b) }), env)).json();
let r = await post("/explain", { mode: "event", kind: "aircraft", id: "40621D", facts: { callsign: "NPAS41", type: "EC135", service: "POLICE", distance: "3 mi" } });
assert.equal(r.ok, true); assert.equal(r.model, "gemini-3.5-flash-lite");
assert.equal((await post("/explain", { mode: "event", kind: "aircraft", id: "40621D", facts: {} })).cached, true);
r = await post("/briefing", { data: { weather: "rain" } });
assert.equal(r.model, "gemini-3.5-flash-lite", "falls back when a model name is unknown");
for (let i = 0; i < 25; i++) await post("/explain", { mode: "about", kind: "ship", id: "IMO" + i, facts: { name: "X" } });
assert.equal((await post("/explain", { mode: "about", kind: "ship", id: "IMO99", facts: {} })).error, "cap");
console.log("ai: all passed");

// "Anything reported since?" (mode: after): only news published since the event, own cache key.
{
  const store2 = new Map();
  const KV2 = { get: async (k, t) => store2.has(k) ? (t === "json" ? JSON.parse(store2.get(k)) : store2.get(k)) : null, put: async (k, v) => store2.set(k, v) };
  const start = Date.now() - 20 * 3600e3, end = start + 40 * 60e3;
  const rss = `<rss><channel>
    <item><title>Air ambulance lands in Lydney park after crash on A48</title><link>https://news.example/new</link><pubDate>${new Date(start + 2 * 3600e3).toUTCString()}</pubDate></item>
    <item><title>Old story from last week</title><link>https://news.example/old</link><pubDate>${new Date(start - 5 * 86400e3).toUTCString()}</pubDate></item>
  </channel></rss>`;
  let prompt = "";
  globalThis.fetch = async (u, init) => {
    if (!String(u).includes("generativelanguage")) return new Response(rss);
    prompt = JSON.parse(init.body).contents[0].parts[0].text;
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "The air ambulance attended a crash on the A48 at Lydney.\nSOURCES: 1" }] } }] }));
  };
  const env2 = { AI_KV: KV2, GEMINI_API_KEY: "k" };
  const post2 = async (b) => (await w.fetch(new Request("https://i/explain", { method: "POST", body: JSON.stringify(b) }), env2)).json();
  const spec = { mode: "after", kind: "aircraft", id: "g-ehaa:123", facts: { what: "Air ambulance" }, window: { start, end } };
  let a = await post2(spec);
  assert.equal(a.ok, true);
  assert.ok(prompt.includes("Air ambulance lands in Lydney"), "news since the event is offered");
  assert.ok(!prompt.includes("Old story"), "older news is left out");
  assert.ok(/reported about it since/.test(prompt));
  assert.equal(a.sources.length, 1); assert.equal(a.sources[0].url, "https://news.example/new");
  assert.ok([...store2.keys()].includes("af:aircraft:g-ehaa:123"), "kept under its own key");
  assert.equal((await post2(spec)).cached, true);
  assert.equal((await post2({ ...spec, id: "x", window: {} })).error, "window", "needs the event's time");
  assert.equal((await post2({ ...spec, kind: "uav", id: "drone1" })).ok, true, "drones accepted");
  console.log("ai after-event: all passed");
}
