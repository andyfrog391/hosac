# Horizon tests

Quick checks to run before deploying a Worker or publishing the dashboard. None of them call the
real data services; they use fake replies.

| Command | Checks |
|---|---|
| `node tests/watch.test.mjs` | hosac-watch: passphrase, home only moves with "Set watch home", Alexa proxy, Met Office Amber/Red alarms (and Amber → Red re-alert), the 07:00 overnight round-up |
| `node tests/roads.test.mjs` | hosac-roads: refresh only when due, unchanged lists not rewritten, roadworks hourly, paged refresh (one National Highways page per request), origin lock |
| `node tests/aircraft.test.mjs` | aircraft: OpenSky started early when the community feeds are slow, adsb.fi left alone after a 403, origin lock, patient mode, FlyItalyADSB as second source (key sent, quota pacing) |
| `node tests/ai.test.mjs` | hosac-ai: answers kept (no repeat Gemini calls), unknown model falls back, daily cap, "Anything reported since?" uses only news since the event |
| `python3 tests/smoke.py` | Loads the dashboard with every feed cut off and reports any script errors (needs Playwright and `python3 -m http.server 8765` running in the repo folder) |

Node 22 or later (the watch test uses `node:sqlite` as a stand-in for D1).

`tests/mkpairs.py old.js new.js` prints the exact text replacements between two versions of a
Worker, which is how Workers are updated through the Cloudflare API.
