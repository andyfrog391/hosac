// Horizon notify worker (hosac-notify) v0.3
// Sends HOSAC alerts to Alexa:
//   - Voice Monkey (https://voicemonkey.io): Echo speaks the alert aloud.
//   - Notify Me by Thomptronics (optional): silent notification (yellow ring) during quiet hours;
//     "Alexa, what are my notifications?" reads it out.
//
// Cloudflare settings (Workers & Pages → hosac-notify → Settings → Variables and Secrets), all Secrets:
//   VM_TOKEN       your Voice Monkey API token
//   VM_DEVICES     (optional) Speaker device ID(s), comma-separated; if not set, every Speaker on
//                  your Voice Monkey account is used (looked up with the token)
//   NOTIFYME_CODE  (optional) your Notify Me access code
//
// POST /notify  { key, level: "alarm"|"soft", title, body, speech }   (from HOSAC only)
// POST /test                                                          (from HOSAC only)
// GET  /health  →  which secrets are set, last result
//
// Every HOSAC screen (tablet, TV, phone) sends its own copy of an alert; this worker passes each
// alert on once (same key within the repeat window is skipped), and caps the rate.

const VERSION = "0.3";
const VM_URL = "https://api-v3.voicemonkey.io/announce";
const NOTIFYME_URL = "https://api.notifymyecho.com/v1/NotifyMe";
const TIMEOUT_MS = 8000;
const REPEAT_MS = { alarm: 30 * 60 * 1000, soft: 6 * 3600 * 1000 };
const MAX_PER_HOUR = 20;
const QUIET_FROM_MIN = 21 * 60 + 30; // 21:30 UK time
const QUIET_TO_MIN = 7 * 60;          // 07:00 UK time

const ALLOWED_ORIGINS = new Set(["https://andyfrog391.github.io"]);
const ALLOW_LOCAL_TESTING = false; // true only while testing from this computer

const sent = new Map(); // key -> time passed on
let hourLog = [];
let last = null;        // { at, ok, via, detail }

function originOk(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (ALLOW_LOCAL_TESTING && (origin === "null" || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) return true;
  return false;
}
function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": origin || "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", Vary: "Origin" }
  });
}

function ukMinutes(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  const h = Number(parts.find((p) => p.type === "hour").value) % 24;
  const m = Number(parts.find((p) => p.type === "minute").value);
  return h * 60 + m;
}
function isQuiet(d = new Date()) {
  const m = ukMinutes(d);
  return m >= QUIET_FROM_MIN || m < QUIET_TO_MIN;
}

// Make alert text pleasant to hear: no emoji or symbols, units spelled out.
function speakable(s) {
  return String(s || "")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "")
    .replace(/\s*[·|]\s*/g, ". ")
    .replace(/—|–/g, ", ")
    .replace(/\bkm\b/g, "kilometres").replace(/\bmi\b/g, "miles").replace(/\bkn\b/g, "knots").replace(/\bft\b/g, "feet")
    .replace(/\bEB\b/g, "eastbound").replace(/\bWB\b/g, "westbound")
    .replace(/\s+/g, " ").replace(/(\. )+/g, ". ").trim()
    .slice(0, 400);
}

async function post(url, body) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
    return text.slice(0, 200);
  } finally { clearTimeout(t); }
}

// Speakers on the account, looked up with the token (cached 10 min) when VM_DEVICES isn't set.
let speakerCache = null;
async function speakers(env) {
  const set = String(env.VM_DEVICES || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (set.length) return set;
  if (speakerCache && Date.now() - speakerCache.at < 10 * 60 * 1000) return speakerCache.ids;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch("https://api-v3.voicemonkey.io/devices", { headers: { Authorization: `Bearer ${env.VM_TOKEN}` }, signal: ctl.signal });
    const j = await res.json().catch(() => null);
    if (!res.ok || !j) throw new Error(`Voice Monkey devices: HTTP ${res.status}`);
    const ids = (j.data || []).filter((d) => d && d.capability === "speakers" && d.id).map((d) => d.id).slice(0, 10);
    speakerCache = { at: Date.now(), ids };
    return ids;
  } finally { clearTimeout(t); }
}

async function viaVoiceMonkey(env, speech) {
  if (!env.VM_TOKEN) throw new Error("Voice Monkey token not set");
  const devices = await speakers(env);
  if (!devices.length) throw new Error("No Voice Monkey Speaker found: add one at app.voicemonkey.io/speakers");
  await post(VM_URL, { token: env.VM_TOKEN, device: devices.length === 1 ? devices[0] : devices, speech });
  return `Voice Monkey (${devices.length} Echo${devices.length === 1 ? "" : "s"})`;
}
async function viaNotifyMe(env, text, title) {
  if (!env.NOTIFYME_CODE) throw new Error("Notify Me not set up");
  await post(NOTIFYME_URL, { accessCode: env.NOTIFYME_CODE, notification: text, title: title || "Horizon" });
  return "Notify Me (silent)";
}

async function deliver(env, { speech, title, quiet }) {
  try {
    const via = quiet ? await viaNotifyMe(env, speech, title) : await viaVoiceMonkey(env, speech);
    last = { at: Date.now(), ok: true, via };
    return { ok: true, via };
  } catch (err) {
    const detail = String((err && err.message) || err);
    last = { at: Date.now(), ok: false, via: quiet ? "Notify Me" : "Voice Monkey", detail };
    console.warn(JSON.stringify({ hosac: "notify-failed", via: last.via, error: detail }));
    return { ok: false, via: last.via, error: detail };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": originOk(origin) ? origin : "", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", Vary: "Origin" } });
    }
    if (url.pathname === "/health") {
      return json({
        ok: true, version: VERSION,
        voiceMonkey: Boolean(env.VM_TOKEN), speakers: speakerCache ? speakerCache.ids.length : (env.VM_DEVICES ? "set" : "not looked up yet"), notifyMe: Boolean(env.NOTIFYME_CODE),
        quietNow: isQuiet(), last: last ? { ...last, ageSec: Math.round((Date.now() - last.at) / 1000) } : null
      }, 200, null);
    }
    if (!originOk(origin)) return json({ ok: false, error: "Forbidden: this worker only serves HOSAC" }, 403, null);
    if (request.method !== "POST") return json({ ok: false, error: "POST only" }, 405, origin);

    if (url.pathname === "/test") {
      const quiet = isQuiet();
      if (quiet && !env.NOTIFYME_CODE) return json({ ok: false, error: "quiet-hours", detail: "Quiet hours (21:30–07:00): nothing is spoken, and Notify Me isn't set up" }, 200, origin);
      const r = await deliver(env, { speech: "This is a test. Horizon alerts will be announced on this Echo.", title: "Horizon test", quiet });
      return json({ ...r, quiet }, 200, origin);
    }

    if (url.pathname !== "/notify") return json({ ok: false, error: "not found" }, 404, origin);
    let body;
    try { body = await request.json(); } catch (_) { return json({ ok: false, error: "bad json" }, 400, origin); }
    const key = String(body.key || "").slice(0, 200);
    const level = body.level === "alarm" ? "alarm" : "soft";
    if (!key) return json({ ok: false, error: "key required" }, 400, origin);

    const now = Date.now();
    const prev = sent.get(key);
    if (prev && now - prev < REPEAT_MS[level]) return json({ ok: true, skipped: "already sent" }, 200, origin);
    hourLog = hourLog.filter((t) => now - t < 3600e3);
    if (hourLog.length >= MAX_PER_HOUR) return json({ ok: true, skipped: "hourly cap" }, 200, origin);

    const quiet = isQuiet();
    if (quiet && !env.NOTIFYME_CODE) { sent.set(key, now); return json({ ok: true, skipped: "quiet hours" }, 200, origin); }

    // Straight into the message, no name in front.
    const speech = speakable(body.speech || `${body.title || ""}. ${body.body || ""}`);
    const r = await deliver(env, { speech, title: speakable(body.title || "Horizon alert").slice(0, 80), quiet });
    if (r.ok) { sent.set(key, now); hourLog.push(now); }
    for (const [k, t] of sent) if (now - t > 24 * 3600e3) sent.delete(k);
    return json({ ...r, quiet }, 200, origin);
  }
};
