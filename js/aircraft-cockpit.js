/* Horizon — cockpit frames for the "view from the aircraft" (Forward / Left / Right).  v2
 *
 * NOTE (Dec 2026): only the ships' bridge frames are in use. Andrew asked for the aircraft cockpit
 * frames to be taken off; aircraft-view.js no longer asks for them, but the drawings are kept here.
 *
 * The satellite view is the world; this draws the inside of the aircraft over it, with the glass
 * left clear so the world shows through. Picked from the aircraft's type:
 *   airbus · boeing · regional jet · bizjet · military transport · twin turboprop ·
 *   single turboprop · light aircraft (high wing / low wing) · helicopter · fast jet ·
 *   glider · balloon basket · drone (camera feed)
 * Forward is from the left-hand (captain's) seat; Left / Right are the side windows, with what
 * you'd see out of them for that type (a Cessna's strut, a Piper's wing, an ATR's propeller...).
 *
 * Two layers, both drawn for the pane's real width and height (height is always 1000 units):
 *   frame — the cockpit itself (detailed, drawn once; dimmed at night by aircraft-view.js)
 *   live  — screens, needles, HUD: moved by live() from the aircraft's speed, height, heading,
 *           climb rate and bank. Screens stay bright at night and reflect faintly in the glass.
 *   front — yokes and sticks, in front of the screens (dimmed at night like the frame)
 * Ships (classify on an object with _vessel): a ship's bridge (cargo with containers or hatches, tanker
 * with pipework, passenger, navy), a wheelhouse (tug, pilot, fishing, work boat, patrol), a lifeboat,
 * or a yacht / motorboat helm; screens: radar, chart, conning display and ceiling repeaters.
 * The drawings are generic, in the style of each kind of aircraft; no makers' marks.
 *
 * Used by aircraft-view.js:  HOSAC_Cockpit.classify(ac) → { kind, label, name }
 *                            HOSAC_Cockpit.svg(kind, view, w, h) → { frame, live, front } (SVG strings, or "")
 *                            HOSAC_Cockpit.live(rootEl, { alt, gs, hdg, vs, bank, pitch, onGround })
 */
(function () {
  "use strict";

  const H = 1000;

  // ---------- which cockpit ----------
  const HIGH_WING = /^(C1[2-9]\d|C2[0-1]\d|C20[5-8]|C177|C210|T206|T210|P210|PA18|PA22|J3|HUSK|GA8|BN2\w?|KODI|SAVG|CTSW|C42|CH7A|P68\w?|SC7|DHC2|DHC3|BEAV|AUS\d|PA20|C170|C180|C185|C195|ATR|AT4\d|AT7\d|DH8\w|DHC6|DHC7|L410|D328|SH36|SH33|F27|F50|AN2\d|AN3\d|C212|CN35|C295|ULAC|EV97X)$/;
  const SINGLE_TURBOPROP = /^(PC12|TBM\d|KODI|M600|PA46T|P46T|EPIC|C208|C20T|PC6T?|AT8T|AT5T|GA8T|TUCA|PC21|PC9|T6)$/;
  const MIL_TRANSPORT = /^(A400|C130|C30J|C17|C5M?|AN12|AN22|AN124|A124|IL76|KC390|C2|E3TF|E3CF|K35R|KC35|VOYG|A332M?|P8|E7|C27J|CN35|C295)$/;

  function classify(ac) {
    if (ac && ac._vessel) return classifyVessel(ac._vessel);
    const t = String((ac && ac.t) || "").trim().toUpperCase();
    const desc = String((ac && ac.desc) || "").trim();
    const shape = typeof window.HOSAC_aircraftShape === "function" ? window.HOSAC_aircraftShape(ac) : "airliner";
    const mil = Boolean(ac && typeof ac.dbFlags === "number" && (ac.dbFlags & 1) === 1);
    const out = (kind, family) => ({ kind, label: [t, family].filter(Boolean).join(" · ") || family, name: desc || t });

    if (shape === "uav") return out("uav", "drone camera");
    if (shape === "heli") return out("heli", "helicopter");
    if (shape === "balloon") return out("balloon", "balloon basket");
    if (shape === "glider") return out("glider", "glider");
    if (shape === "mil") return SINGLE_TURBOPROP.test(t) ? out("fighter", "trainer") : out("fighter", "fast jet");
    if ((mil || shape === "quad") && MIL_TRANSPORT.test(t)) return out("transport", "military transport");
    if (shape === "light") return HIGH_WING.test(t) ? out("lightHigh", "light aircraft") : out("lightLow", "light aircraft");
    if (shape === "turboprop") return SINGLE_TURBOPROP.test(t) ? out("turboSingle", "single turboprop") : out("turboTwin", "turboprop");
    if (shape === "bizjet") return out("bizjet", "business jet");
    if (/^(A3\d\w|A2\d\w|A3ST|BCS\d)$/.test(t)) return out("airbus", "Airbus-style flight deck");
    if (/^(B7\d\w|B3\dM|B37M|B38M|B39M|B3XM|BLCF|B52)$/.test(t)) return out("boeing", "Boeing-style flight deck");
    if (shape === "quad") return out("transport", "flight deck");
    if (/^(E1\d\d|E2\d\d|E7\d|E75\w|E90|E95|E19\d|E29\d|CRJ\d|CRJX|RJ\d\d|RJ1H|B46\d|F70|F100|SU95|AJ27|C919)$/.test(t)) return out("regional", "regional jet");
    return out("regional", "flight deck");
  }

  // ---------- small helpers ----------
  const f1 = (n) => Math.round(n * 10) / 10;
  const P = (pts) => "M" + pts.map((p) => `${f1(p[0])} ${f1(p[1])}`).join("L") + "Z";
  const mir = (W, pts) => pts.map((p) => [W - p[0], p[1]]);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  // Polygon with rounded corners (radius r, cut back along both edges).
  function RP(pts, r = 26) {
    const n = pts.length;
    let d = "";
    for (let i = 0; i < n; i++) {
      const p = pts[i], a = pts[(i + n - 1) % n], b = pts[(i + 1) % n];
      const la = Math.hypot(a[0] - p[0], a[1] - p[1]) || 1, lb = Math.hypot(b[0] - p[0], b[1] - p[1]) || 1;
      const ra = Math.min(r, la / 2.2), rb = Math.min(r, lb / 2.2);
      const s = [p[0] + (a[0] - p[0]) * ra / la, p[1] + (a[1] - p[1]) * ra / la];
      const e = [p[0] + (b[0] - p[0]) * rb / lb, p[1] + (b[1] - p[1]) * rb / lb];
      d += (i === 0 ? "M" : "L") + `${f1(s[0])} ${f1(s[1])}Q${f1(p[0])} ${f1(p[1])} ${f1(e[0])} ${f1(e[1])}`;
    }
    return d + "Z";
  }
  const T = (x, y, txt, size, fill, anchor = "middle", extra = "") =>
    `<text x="${f1(x)}" y="${f1(y)}" font-size="${size}" fill="${fill}" text-anchor="${anchor}" ${extra}>${txt}</text>`;

  // ---------- shared materials ----------
  function defs(pal) {
    return `<defs>
      <linearGradient id="cpFrame" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${pal.ceil}"/><stop offset=".5" stop-color="${pal.frame}"/><stop offset="1" stop-color="${pal.frameLow}"/></linearGradient>
      <linearGradient id="cpSheen" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#fff" stop-opacity=".09"/><stop offset=".3" stop-color="#fff" stop-opacity="0"/>
        <stop offset=".58" stop-color="#fff" stop-opacity=".045"/><stop offset=".66" stop-color="#fff" stop-opacity="0"/></linearGradient>
      <linearGradient id="cpGlare" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${pal.glare}"/><stop offset=".8" stop-color="${pal.glareLow}"/><stop offset="1" stop-color="#000"/></linearGradient>
      <linearGradient id="cpLip" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#fff" stop-opacity=".16"/><stop offset=".25" stop-color="${pal.lip}"/><stop offset="1" stop-color="#000"/></linearGradient>
      <linearGradient id="cpPanel" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${pal.panel}"/><stop offset="1" stop-color="${pal.panelLow}"/></linearGradient>
      <linearGradient id="cpPlate" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${pal.plate || pal.panel}"/><stop offset="1" stop-color="${pal.plateLow || pal.panelLow}"/></linearGradient>
      <linearGradient id="cpMetal" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#9aa0a6"/><stop offset=".45" stop-color="#4a4f55"/><stop offset="1" stop-color="#202326"/></linearGradient>
      <linearGradient id="cpBlack" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#3a3d41"/><stop offset=".35" stop-color="#1b1d20"/><stop offset="1" stop-color="#0c0d0f"/></linearGradient>
      <linearGradient id="cpWing" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#b8bec4"/><stop offset=".55" stop-color="#eef1f4"/><stop offset="1" stop-color="#d4d9de"/></linearGradient>
      <linearGradient id="cpWingUnder" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#9ca3aa"/><stop offset="1" stop-color="#d7dce1"/></linearGradient>
      <linearGradient id="cpStrut" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#8e959c"/><stop offset=".4" stop-color="#f2f4f6"/><stop offset="1" stop-color="#a7adb3"/></linearGradient>
      <linearGradient id="cpCowl" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${pal.cowl || "#f1f3f5"}"/><stop offset="1" stop-color="${pal.cowlLow || "#aab1b8"}"/></linearGradient>
      <linearGradient id="cpWood" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#5a3416"/><stop offset=".3" stop-color="#8a5526"/><stop offset=".55" stop-color="#6b3f1b"/><stop offset=".8" stop-color="#93602d"/><stop offset="1" stop-color="#5a3416"/></linearGradient>
      <radialGradient id="cpProp" cx=".5" cy=".5" r=".5">
        <stop offset="0" stop-color="#0b0d10" stop-opacity=".02"/><stop offset=".82" stop-color="#0b0d10" stop-opacity=".05"/>
        <stop offset=".95" stop-color="#0b0d10" stop-opacity=".13"/><stop offset="1" stop-color="#0b0d10" stop-opacity="0"/></radialGradient>
      <radialGradient id="cpVig" cx=".5" cy=".42" r=".78">
        <stop offset=".62" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".32"/></radialGradient>
      <radialGradient id="cpKnob" cx=".35" cy=".3" r=".75">
        <stop offset="0" stop-color="#6b7075"/><stop offset=".6" stop-color="#232528"/><stop offset="1" stop-color="#0b0c0d"/></radialGradient>
      <radialGradient id="cpBezel" cx=".4" cy=".3" r=".8">
        <stop offset="0" stop-color="#5b6066"/><stop offset=".7" stop-color="#1c1e21"/><stop offset="1" stop-color="#0a0b0c"/></radialGradient>
      <filter id="cpNoise" x="0" y="0" width="100%" height="100%">
        <feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="7" result="n"/>
        <feColorMatrix in="n" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  .9 0 0 0 -.36"/></filter>
      <filter id="cpBlur" x="-5%" y="-5%" width="110%" height="110%"><feGaussianBlur stdDeviation="14"/></filter>
      <filter id="cpBlurS" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="5"/></filter>
      <pattern id="cpPush" width="34" height="30" patternUnits="userSpaceOnUse">
        <rect x="5" y="5" width="22" height="18" rx="2.5" fill="#15171a"/><rect x="8" y="8" width="16" height="5" rx="1" fill="#e8edf2" fill-opacity=".55"/>
        <rect x="8" y="16" width="16" height="3" fill="#2a2d31"/></pattern>
      <pattern id="cpToggle" width="30" height="34" patternUnits="userSpaceOnUse">
        <circle cx="15" cy="17" r="6" fill="#1a1c1f"/><rect x="13" y="6" width="4" height="12" rx="2" fill="#c9ced3"/><rect x="6" y="27" width="18" height="2.5" fill="#e8edf2" fill-opacity=".35"/></pattern>
      <pattern id="cpWicker" width="34" height="18" patternUnits="userSpaceOnUse">
        <rect width="34" height="18" fill="#8a6537"/><path d="M0 9h34M8 0v18M25 0v18" stroke="#5e4222" stroke-width="2.4"/>
        <path d="M0 4h34M0 14h34" stroke="#a37c46" stroke-width="1.4"/></pattern>
    </defs>`;
  }

  // The cockpit surface with windows cut out of it: glass tint, darker glass edges, sheen,
  // a light bevel on the frame round each window and a rubber seal.
  function shell(W, wins, fill = "url(#cpFrame)", radius = 26) {
    const holes = wins.map((w) => RP(w, radius)).join("");
    return {
      holes,
      svg: `<mask id="cpSurf" maskUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#fff"/><path d="${holes}" fill="#000"/></mask>
        <clipPath id="cpGlass"><path d="${holes}"/></clipPath>
        <path d="M0 0H${W}V${H}H0Z${holes}" fill="${fill}" fill-rule="evenodd"/>
        <g clip-path="url(#cpGlass)">
          <path d="${holes}" fill="#7aa9a0" fill-opacity=".03"/>
          <path d="${holes}" fill="none" stroke="#0b1414" stroke-opacity=".32" stroke-width="34" filter="url(#cpBlur)"/>
          <path d="${holes}" fill="url(#cpSheen)"/>
        </g>
        <g mask="url(#cpSurf)">
          <path d="${holes}" fill="none" stroke="#000" stroke-opacity=".45" stroke-width="40" filter="url(#cpBlurS)" transform="translate(0 6)"/>
          <path d="${holes}" fill="none" stroke="#fff" stroke-opacity=".13" stroke-width="22"/>
        </g>
        <path d="${holes}" fill="none" stroke="#08090a" stroke-width="9" stroke-linejoin="round"/>`
    };
  }
  const finish = (W) => `<rect width="${W}" height="${H}" filter="url(#cpNoise)" mask="url(#cpSurf)" opacity=".55"/><rect width="${W}" height="${H}" fill="url(#cpVig)"/>`;

  // ---------- screens (live layer) ----------
  let uid = 0;
  function pfd(x, y, w, h) {
    const id = `cpP${uid++}`;
    const ax = x + w * .2, aw = w * .58, ay = y + h * .1, ah = h * .62, acx = ax + aw / 2, acy = ay + ah / 2;
    const k = ah / 34; // px per degree of pitch
    let ladder = "";
    for (let d = -30; d <= 30; d += 2.5) {
      if (!d) continue;
      const big = d % 10 === 0, mid = d % 5 === 0, ly = acy - d * k, lw = big ? aw * .34 : mid ? aw * .2 : aw * .1;
      ladder += `<path d="M${f1(acx - lw / 2)} ${f1(ly)}h${f1(lw)}" stroke="#fff" stroke-width="${big ? 2 : 1.5}"/>`;
      if (big) ladder += T(acx - lw / 2 - 6, ly + 5, Math.abs(d), 13, "#fff", "end") + T(acx + lw / 2 + 6, ly + 5, Math.abs(d), 13, "#fff", "start");
    }
    const spdK = ah / 110, altK = ah / 2600, hdgK = aw / 50;
    const tape = (key, step, kk, cx0, anchor, div = 1, pad = 0) => {
      let s = `<g data-cp-tape="${key}" data-step="${step}" data-k="${kk}" data-div="${div}" data-pad="${pad}">`;
      for (let i = -4; i <= 4; i++) {
        s += `<path d="M${f1(anchor === "end" ? cx0 + 4 : cx0 - 4)} ${f1(acy - i * step * kk)}h${anchor === "end" ? 10 : -10}" stroke="#fff" stroke-width="2"/>`;
        s += `<text data-i="${i}" x="${f1(cx0)}" y="${f1(acy - i * step * kk + 5)}" font-size="13" fill="#fff" text-anchor="${anchor}">—</text>`;
      }
      return s + "</g>";
    };
    let hdgT = `<g data-cp-tapeh="hdg" data-step="10" data-k="${f1(hdgK)}">`;
    for (let i = -3; i <= 3; i++) hdgT += `<path d="M${f1(acx + i * 10 * hdgK)} ${f1(y + h * .8)}v10M${f1(acx + (i + .5) * 10 * hdgK)} ${f1(y + h * .8)}v5" stroke="#fff" stroke-width="2"/><text data-i="${i}" x="${f1(acx + i * 10 * hdgK)}" y="${f1(y + h * .8 + 26)}" font-size="14" fill="#fff" text-anchor="middle">—</text>`;
    hdgT += "</g>";
    return `<clipPath id="${id}a"><rect x="${f1(ax)}" y="${f1(ay)}" width="${f1(aw)}" height="${f1(ah)}" rx="10"/></clipPath>
      <clipPath id="${id}s"><rect x="${f1(x + 2)}" y="${f1(ay)}" width="${f1(w * .16)}" height="${f1(ah)}"/></clipPath>
      <clipPath id="${id}t"><rect x="${f1(x + w * .82)}" y="${f1(ay)}" width="${f1(w * .16)}" height="${f1(ah)}"/></clipPath>
      <clipPath id="${id}h"><rect x="${f1(ax)}" y="${f1(y + h * .79)}" width="${f1(aw)}" height="${f1(h * .2)}"/></clipPath>
      <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" fill="#04060a"/>
      <g clip-path="url(#${id}a)"><g data-cp-att data-cx="${f1(acx)}" data-cy="${f1(acy)}" data-k="${f1(k)}">
        <rect x="${f1(acx - aw * 1.5)}" y="${f1(acy - ah * 2)}" width="${f1(aw * 3)}" height="${f1(ah * 2)}" fill="#2f7fd0"/>
        <rect x="${f1(acx - aw * 1.5)}" y="${f1(acy)}" width="${f1(aw * 3)}" height="${f1(ah * 2)}" fill="#8b5a2b"/>
        <path d="M${f1(acx - aw * 1.5)} ${f1(acy)}H${f1(acx + aw * 1.5)}" stroke="#fff" stroke-width="2.5"/>${ladder}
      </g></g>
      <path d="M${f1(acx - aw * .36)} ${f1(acy)}h${f1(aw * .22)}v12M${f1(acx + aw * .36)} ${f1(acy)}h${f1(-aw * .22)}v12" stroke="#000" stroke-width="9" fill="none"/>
      <path d="M${f1(acx - aw * .36)} ${f1(acy)}h${f1(aw * .22)}v12M${f1(acx + aw * .36)} ${f1(acy)}h${f1(-aw * .22)}v12" stroke="#f5c518" stroke-width="5" fill="none"/>
      <rect x="${f1(acx - 6)}" y="${f1(acy - 6)}" width="12" height="12" fill="#f5c518" stroke="#000" stroke-width="2"/>
      <path d="M${f1(acx - aw * .32)} ${f1(ay + 18)}A${f1(aw * .45)} ${f1(aw * .45)} 0 0 1 ${f1(acx + aw * .32)} ${f1(ay + 18)}" fill="none" stroke="#fff" stroke-width="2" stroke-dasharray="2 22"/>
      <path d="M${f1(acx - 8)} ${f1(ay + 4)}l8 12l8 -12z" fill="#f5c518"/>
      <rect x="${f1(x + 2)}" y="${f1(ay)}" width="${f1(w * .16)}" height="${f1(ah)}" fill="#3c434b"/>
      <rect x="${f1(x + w * .82)}" y="${f1(ay)}" width="${f1(w * .16)}" height="${f1(ah)}" fill="#3c434b"/>
      <g clip-path="url(#${id}s)">${tape("gs", 20, f1(spdK), x + w * .15, "end")}</g>
      <g clip-path="url(#${id}t)">${tape("alt", 500, altK.toFixed(4), x + w * .84, "start", 100, 3)}</g>
      <g clip-path="url(#${id}h)">${hdgT}</g>
      <path d="M${f1(acx)} ${f1(y + h * .79)}v14" stroke="#f5c518" stroke-width="3"/>
      <rect x="${f1(x + 2)}" y="${f1(acy - 16)}" width="${f1(w * .16)}" height="32" fill="#000" stroke="#f5c518" stroke-width="2"/>
      ${T(x + w * .155, acy + 7, "—", 19, "#fff", "end", 'data-cp-txt="gs" font-weight="700"')}
      <rect x="${f1(x + w * .82)}" y="${f1(acy - 16)}" width="${f1(w * .17)}" height="32" fill="#000" stroke="#f5c518" stroke-width="2"/>
      ${T(x + w * .83, acy + 7, "—", 17, "#3cff7a", "start", 'data-cp-txt="alt" font-weight="700"')}
      <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h * .085)}" fill="#000"/>
      ${T(x + w * .2, y + h * .065, "SPEED", 13, "#3cff7a")}${T(x + w * .5, y + h * .065, "ALT", 13, "#3cff7a")}${T(x + w * .8, y + h * .065, "NAV", 13, "#3cff7a")}`;
  }
  function nd(x, y, w, h) {
    const cx = x + w / 2, cy = y + h * .86, r = Math.min(w * .46, h * .72);
    let ticks = "", labels = "";
    for (let a = 0; a < 360; a += 5) {
      const big = a % 10 === 0, rad = a * Math.PI / 180, r1 = r - (big ? 16 : 9);
      ticks += `M${f1(cx + Math.sin(rad) * r)} ${f1(cy - Math.cos(rad) * r)}L${f1(cx + Math.sin(rad) * r1)} ${f1(cy - Math.cos(rad) * r1)}`;
      if (a % 30 === 0) labels += `<text x="${f1(cx)}" y="${f1(cy - r + 36)}" font-size="16" fill="#fff" text-anchor="middle" transform="rotate(${a} ${f1(cx)} ${f1(cy)})">${a / 10}</text>`;
    }
    const id = `cpN${uid++}`;
    return `<clipPath id="${id}"><rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}"/></clipPath>
      <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" fill="#020306"/>
      <g clip-path="url(#${id})">
        <g data-cp-rose data-cx="${f1(cx)}" data-cy="${f1(cy)}"><path d="${ticks}" stroke="#fff" stroke-width="2"/>${labels}</g>
        <path d="M${f1(cx - r * .5)} ${f1(cy)}A${f1(r * .5)} ${f1(r * .5)} 0 0 1 ${f1(cx + r * .5)} ${f1(cy)}" fill="none" stroke="#fff" stroke-opacity=".5" stroke-width="1.5" stroke-dasharray="8 10"/>
        <path d="M${f1(cx)} ${f1(cy - 8)}L${f1(cx + w * .07)} ${f1(cy - r * .55)}L${f1(cx + w * .03)} ${f1(y - 20)}" fill="none" stroke="#e040e0" stroke-width="3"/>
        <path d="M${f1(cx + w * .07 - 7)} ${f1(cy - r * .55)}l7 -7l7 7l-7 7z" fill="none" stroke="#e8edf2" stroke-width="2"/>
        <circle cx="${f1(cx - w * .24)}" cy="${f1(cy - r * .62)}" r="5" fill="none" stroke="#42e3ff" stroke-width="2"/>
        <path d="M${f1(cx + w * .3)} ${f1(cy - r * .35)}l6 -10l6 10z" fill="none" stroke="#42e3ff" stroke-width="2"/>
      </g>
      <path d="M${f1(cx)} ${f1(cy - r - 2)}v-16" stroke="#f5c518" stroke-width="3"/>
      <path d="M${f1(cx - 16)} ${f1(cy + 4)}h32M${f1(cx)} ${f1(cy - 14)}v30M${f1(cx - 7)} ${f1(cy + 14)}h14" stroke="#f5c518" stroke-width="4"/>
      <rect x="${f1(cx - 30)}" y="${f1(y + 6)}" width="60" height="26" fill="#000" stroke="#e8edf2" stroke-width="1.5"/>
      ${T(cx, y + 26, "—", 18, "#fff", "middle", 'data-cp-txt="hdg" font-weight="700"')}
      ${T(x + 10, y + 26, "GS", 13, "#fff", "start")}${T(x + 36, y + 26, "—", 15, "#3cff7a", "start", 'data-cp-txt="gs"')}`;
  }
  function eng(x, y, w, h) {
    const g = (gx, n) => {
      const r = Math.min(w * .17, h * .18), cy = y + h * .3, a0 = -200, a1 = 20;
      const pt = (a, rr) => [gx + Math.cos(a * Math.PI / 180) * rr, cy + Math.sin(a * Math.PI / 180) * rr];
      const s = pt(a0, r), e = pt(a1, r), v = pt(a0 + (a1 - a0) * n, r * .92);
      return `<path d="M${f1(s[0])} ${f1(s[1])}A${f1(r)} ${f1(r)} 0 1 1 ${f1(e[0])} ${f1(e[1])}" fill="none" stroke="#e8edf2" stroke-width="2.5"/>
        <path d="M${f1(gx)} ${f1(cy)}L${f1(v[0])} ${f1(v[1])}" stroke="#3cff7a" stroke-width="4"/>
        <rect x="${f1(gx - 4)}" y="${f1(cy + r * .3)}" width="${f1(r * 1.1)}" height="22" fill="#000" stroke="#777" stroke-width="1"/>${T(gx + r * .5, cy + r * .3 + 17, (n * 100).toFixed(1), 15, "#3cff7a")}`;
    };
    let lines = "";
    ["ENG 1", "ENG 2", "FUEL", "FLAP"].forEach((t, i) => { lines += T(x + w * .1, y + h * (.66 + i * .085), t, 13, "#e8edf2", "start") + `<rect x="${f1(x + w * .38)}" y="${f1(y + h * (.64 + i * .085))}" width="${f1(w * (.3 - i * .04))}" height="7" fill="#3cff7a" fill-opacity=".8"/>`; });
    return `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" fill="#020306"/>` + g(x + w * .3, .86) + g(x + w * .7, .862) + lines;
  }
  function screenFor(kind, x, y, w, h) { return kind === "pfd" ? pfd(x, y, w, h) : kind === "nd" ? nd(x, y, w, h) : eng(x, y, w, h); }
  // The bezel (frame layer) for a screen, with soft keys round it.
  function bezel(x, y, w, h, keys = true) {
    let s = `<rect x="${f1(x - 16)}" y="${f1(y - 16)}" width="${f1(w + 32)}" height="${f1(h + 32)}" rx="12" fill="url(#cpBlack)"/>
      <rect x="${f1(x - 3)}" y="${f1(y - 3)}" width="${f1(w + 6)}" height="${f1(h + 6)}" rx="5" fill="#000"/>`;
    if (keys) for (let i = 0; i < 4; i++) s += `<rect x="${f1(x + w * (.12 + i * .22))}" y="${f1(y - 13)}" width="${f1(w * .1)}" height="7" rx="2" fill="#2e3135"/>`;
    return s;
  }
  // Live-layer extras for each screen: faint glass reflection on the screen itself.
  const glassOn = (x, y, w, h) => `<path d="M${f1(x)} ${f1(y)}h${f1(w)}L${f1(x)} ${f1(y + h * .5)}Z" fill="#fff" fill-opacity=".05"/>`;

  // ---------- flight decks (airliners, bizjets, turboprops, transports) ----------
  const PAL = {
    airbus:    { ceil: "#3f4a55", frame: "#6a7885", frameLow: "#55616d", glare: "#2b3238", glareLow: "#1c2126", lip: "#2a3036", panel: "#5f6c79", panelLow: "#46515c", plate: "#7d8996", plateLow: "#66727e", mcp: "#7d8996", lcd: "#ff9a1f", yokes: false },
    boeing:    { ceil: "#403d3a", frame: "#67625d", frameLow: "#55504c", glare: "#2b2826", glareLow: "#1d1b19", lip: "#2b2826", panel: "#5c5853", panelLow: "#46423e", plate: "#76716b", plateLow: "#615c57", mcp: "#7a7570", lcd: "#f2f2f2", yokes: true },
    regional:  { ceil: "#3e444a", frame: "#626970", frameLow: "#50565c", glare: "#292d31", glareLow: "#1c1f22", lip: "#2a2e32", panel: "#585f66", panelLow: "#454b51", plate: "#737a82", plateLow: "#5f666d", mcp: "#737a82", lcd: "#3cff7a", yokes: true },
    transport: { ceil: "#383d33", frame: "#5a6152", frameLow: "#4b5145", glare: "#25291f", glareLow: "#191c15", lip: "#25291f", panel: "#4f5647", panelLow: "#3e4438", plate: "#666d5d", plateLow: "#545a4c", mcp: "#666d5d", lcd: "#3cff7a", yokes: true, eyebrow: true, chin: true },
    bizjet:    { ceil: "#2b2622", frame: "#433a33", frameLow: "#362f29", glare: "#1d1916", glareLow: "#120f0d", lip: "#5a3416", panel: "#2f2a26", panelLow: "#221e1b", plate: "#3d3630", plateLow: "#2e2924", mcp: "#3d3630", lcd: "#3cff7a", yokes: true, leather: "#8a735c", wood: true },
    turboTwin: { ceil: "#40464b", frame: "#5e656b", frameLow: "#4d5358", glare: "#272b2f", glareLow: "#1b1e21", lip: "#272b2f", panel: "#535a60", panelLow: "#41474c", plate: "#6b7279", plateLow: "#585e64", mcp: "#6b7279", lcd: "#3cff7a", yokes: true }
  };
  const DECK = {
    airbus:    { T: 150, G: 700, cp: .33, lp: -.37, post: 34, screens: [["pfd", -.13], ["nd", .09], ["eng", .33], ["nd", .57]] },
    boeing:    { T: 175, G: 688, cp: .32, lp: -.35, post: 44, screens: [["pfd", -.13], ["nd", .09], ["eng", .32], ["nd", .55]] },
    regional:  { T: 185, G: 690, cp: .31, lp: -.35, post: 42, screens: [["pfd", -.13], ["nd", .09], ["eng", .31], ["nd", .53]] },
    transport: { T: 205, G: 670, cp: .30, lp: -.34, post: 52, screens: [["pfd", -.13], ["nd", .09], ["eng", .30], ["nd", .51]] },
    bizjet:    { T: 200, G: 700, cp: .33, lp: -.38, post: 40, screens: [["pfd", -.12], ["nd", .10], ["eng", .33]] },
    turboTwin: { T: 190, G: 690, cp: .31, lp: -.35, post: 42, screens: [["pfd", -.13], ["nd", .09], ["eng", .31], ["nd", .53]] }
  };

  function yoke(x, y, s = 1) {
    const w = 135 * s;
    return `<path d="M${f1(x - 34 * s)} ${H}L${f1(x - 26 * s)} ${f1(y + 50 * s)}H${f1(x + 26 * s)}L${f1(x + 34 * s)} ${H}Z" fill="url(#cpBlack)"/>
      <path d="M${f1(x - w)} ${f1(y - 40 * s)}Q${f1(x - w - 10 * s)} ${f1(y + 10 * s)} ${f1(x - w + 18 * s)} ${f1(y + 40 * s)}Q${f1(x)} ${f1(y + 70 * s)} ${f1(x + w - 18 * s)} ${f1(y + 40 * s)}Q${f1(x + w + 10 * s)} ${f1(y + 10 * s)} ${f1(x + w)} ${f1(y - 40 * s)}"
        fill="none" stroke="#111214" stroke-width="${f1(34 * s)}" stroke-linecap="round"/>
      <path d="M${f1(x - w)} ${f1(y - 40 * s)}Q${f1(x - w - 10 * s)} ${f1(y + 10 * s)} ${f1(x - w + 18 * s)} ${f1(y + 40 * s)}" fill="none" stroke="#fff" stroke-opacity=".14" stroke-width="${f1(7 * s)}" stroke-linecap="round" transform="translate(${f1(-8 * s)} 0)"/>
      <rect x="${f1(x - 46 * s)}" y="${f1(y + 18 * s)}" width="${f1(92 * s)}" height="${f1(48 * s)}" rx="${f1(10 * s)}" fill="#26282b"/>
      <rect x="${f1(x - 36 * s)}" y="${f1(y + 26 * s)}" width="${f1(72 * s)}" height="${f1(26 * s)}" rx="3" fill="#d9d4c7" fill-opacity=".8"/>
      <circle cx="${f1(x - w + 2 * s)}" cy="${f1(y - 30 * s)}" r="${f1(7 * s)}" fill="#a12a22"/>`;
  }
  function sidestick(x, y, s = 1) {
    return `<ellipse cx="${f1(x)}" cy="${f1(y + 95 * s)}" rx="${f1(60 * s)}" ry="${f1(22 * s)}" fill="#111214"/>
      <path d="M${f1(x - 26 * s)} ${f1(y + 95 * s)}C${f1(x - 34 * s)} ${f1(y + 20 * s)} ${f1(x - 30 * s)} ${f1(y - 30 * s)} ${f1(x - 6 * s)} ${f1(y - 40 * s)}C${f1(x + 22 * s)} ${f1(y - 46 * s)} ${f1(x + 34 * s)} ${f1(y - 10 * s)} ${f1(x + 26 * s)} ${f1(y + 95 * s)}Z" fill="url(#cpBlack)"/>
      <circle cx="${f1(x + 4 * s)}" cy="${f1(y - 26 * s)}" r="${f1(8 * s)}" fill="#a12a22"/><rect x="${f1(x - 18 * s)}" y="${f1(y - 10 * s)}" width="${f1(10 * s)}" height="${f1(26 * s)}" rx="4" fill="#2c2f33"/>`;
  }
  function knob(x, y, r = 12) { return `<circle cx="${f1(x)}" cy="${f1(y + 2)}" r="${f1(r + 2)}" fill="#000" fill-opacity=".5"/><circle cx="${f1(x)}" cy="${f1(y)}" r="${f1(r)}" fill="url(#cpKnob)"/>`; }
  function wiper(px, py, len, dir) {
    const ex = px + dir * len, ey = py - 10;
    return `<path d="M${f1(px)} ${f1(py)}L${f1(ex)} ${f1(ey)}" stroke="#111214" stroke-width="10" stroke-linecap="round"/>
      <path d="M${f1(px + dir * len * .15)} ${f1(py - 8)}L${f1(ex + dir * 10)} ${f1(ey - 9)}" stroke="#1a1c1f" stroke-width="6" stroke-linecap="round"/>
      <path d="M${f1(px)} ${f1(py - 3)}L${f1(ex)} ${f1(ey - 3)}" stroke="#fff" stroke-opacity=".15" stroke-width="2"/>
      <circle cx="${f1(px)}" cy="${f1(py)}" r="11" fill="#141517"/>`;
  }

  function deckFront(kind, W) {
    const pal = PAL[kind], d = DECK[kind], cx = W / 2;
    const cpX = cx + d.cp * W, lpX = cx + d.lp * W, pw = d.post;
    const yB = (x) => d.G - 0.00004 * (x - cx) * (x - cx) * (1000 / W) * 1000 / 1000 - Math.abs(x - cx) * 0.06; // window bottom: slightly lower ahead of you
    const yT = (x) => d.T - Math.abs(x - cx) * 0.05 + (x > cpX ? 8 : 0);
    const w1 = [[cpX - pw / 2, yB(cpX)], [cx, yB(cx) + 6], [lpX + pw / 2, yB(lpX)], [lpX + pw * .8 - 18, yT(lpX) - 10], [cx, yT(cx)], [cpX - pw * .4, yT(cpX)]];
    const w2 = [[cpX + pw / 2, yB(cpX) - 4], [W + 60, yB(cpX) - 50], [W + 60, yT(cpX) + 40], [cpX + pw * .4, yT(cpX) + 2]];
    const w3 = [[lpX - pw / 2, yB(lpX) - 4], [-60, yB(lpX) - 60], [-60, yT(lpX) + 70], [lpX + pw * .8 - 18 - pw * 1.1, yT(lpX) - 4]];
    const wins = [w1, w2];
    if (lpX - pw / 2 > 40) wins.push(w3);
    if (pal.eyebrow) wins.push([[cx - .16 * W, yT(cx) - 30], [cx + .2 * W, yT(cx) - 34], [cx + .19 * W, yT(cx) - 92], [cx - .15 * W, yT(cx) - 88]]);
    if (pal.chin && lpX > 0) wins.push([[lpX - .02 * W, 985], [lpX - .07 * W, 860], [lpX + .06 * W, 850], [lpX + .09 * W, 980]]);
    const sh = shell(W, wins);
    let s = sh.svg;
    // Overhead panel, seen at the top
    const ohY = yT(cx) - (pal.eyebrow ? 108 : 34);
    if (ohY > 50) {
      const oh = [[cx - .30 * W, -10], [cpX + .32 * W, -10], [cpX + .12 * W, ohY], [cx - .12 * W, ohY]];
      s += `<path d="${P(oh)}" fill="url(#cpPlate)"/><path d="${P(oh)}" fill="url(#${kind === "airbus" ? "cpPush" : "cpToggle"})" opacity=".85"/>
        <path d="M${f1(cx - .12 * W)} ${f1(ohY)}H${f1(cpX + .12 * W)}" stroke="#000" stroke-opacity=".5" stroke-width="6"/>`;
    }
    // Wipers parked along the bottom of the front windows
    s += wiper(cx + .12 * W, yB(cx + .12 * W) - 14, .28 * W, -1) + wiper(cpX + .12 * W, yB(cpX) - 18, .2 * W, 1);
    // Glareshield: a dark coaming following the window line, a lit lip, then the panel.
    const gl = (dy) => [[-10, yB(0) + dy], [lpX, yB(lpX) + dy + 6], [cx, yB(cx) + dy + 10], [cpX, yB(cpX) + dy + 4], [W + 10, yB(W) + dy - 6]];
    const top = gl(16), mid = gl(96), low = gl(116);
    s += `<path d="${P([...top, ...mid.slice().reverse()])}" fill="url(#cpGlare)"/>
      <path d="${P([...mid, ...low.slice().reverse()])}" fill="${pal.wood ? "url(#cpWood)" : "url(#cpLip)"}"/>
      <path d="${P([...low, [W + 10, H], [-10, H]])}" fill="url(#cpPanel)"/>`;
    // Autopilot panel on the glareshield, centred on the aircraft (in front of the centre post)
    const fy = yB(cpX) + 34, fw = Math.min(.5 * W, 760), fx = cpX - fw / 2;
    s += `<rect x="${f1(fx)}" y="${f1(fy)}" width="${f1(fw)}" height="56" rx="6" fill="url(#cpPlate)"/><rect x="${f1(fx)}" y="${f1(fy + 50)}" width="${f1(fw)}" height="6" fill="#000" fill-opacity=".4"/>`;
    const lcds = [];
    ["SPD", "HDG", "ALT", "V/S"].forEach((lab, i) => {
      const lx = fx + fw * (.06 + i * .24);
      s += `<rect x="${f1(lx)}" y="${f1(fy + 9)}" width="${f1(fw * .13)}" height="24" rx="3" fill="#050505"/>` + T(lx + fw * .065, fy + 48, lab, 11, "#e8edf2", "middle", 'opacity=".7"') + knob(lx + fw * .17, fy + 24, 11);
      lcds.push([lx + fw * .065, fy + 27, ["fcuSpd", "fcuHdg", "fcuAlt", "fcuVs"][i]]);
    });
    // Your own panel on the glareshield (display controls) and the warning lights
    const ex = cx - .2 * W;
    if (ex > 40) {
      s += `<rect x="${f1(ex - .1 * W)}" y="${f1(yB(cx) + 38)}" width="${f1(.18 * W)}" height="48" rx="6" fill="url(#cpPlate)"/>` + knob(ex - .05 * W, yB(cx) + 62, 10) + knob(ex + .03 * W, yB(cx) + 62, 13);
      s += `<rect x="${f1(ex - .1 * W + 8)}" y="${f1(yB(cx) + 46)}" width="34" height="30" rx="4" fill="#3a0d0a"/><rect x="${f1(ex - .1 * W + 48)}" y="${f1(yB(cx) + 46)}" width="34" height="30" rx="4" fill="#3a2a06"/>`;
    }
    // Screens: bezels here, pictures on the live layer
    const sw = Math.min(.21 * W, 300), sy = yB(cx) + 160;
    const live = [];
    d.screens.forEach(([k, off]) => {
      const x = cx + off * W - sw / 2;
      if (x > W + 20 || x + sw < -20) return;
      s += bezel(x, sy, sw, sw * .95);
      live.push(screenFor(k, x, sy, sw, sw * .95) + glassOn(x, sy, sw, sw * .95));
    });
    // Standby instrument between the screens
    const sbx = cx + .21 * W;
    if (sbx < cpX - 60) { s += `<rect x="${f1(sbx - 44)}" y="${f1(sy + 12)}" width="88" height="88" rx="10" fill="url(#cpBlack)"/>`; live.push(pfdMini(sbx - 36, sy + 20, 72, 72)); }
    const front = pal.yokes ? yoke(cx - .01 * W, 905, 1.15) + yoke(cpX + .34 * W, 920, .95) : sidestick(.03 * W, 880, 1.1);
    if (pal.leather) s += `<path d="${P([[-10, yB(0) + 130], [.08 * W, yB(0) + 120], [.06 * W, H], [-10, H]])}" fill="${pal.leather}"/>`;
    s += finish(W);
    // FCU / MCP numbers and screen reflections in the windscreen (stronger at night)
    let lv = live.join("");
    for (const [x, y, key] of lcds) lv += T(x, y, "—", 19, pal.lcd, "middle", `data-cp-txt="${key}" font-weight="700" font-family="ui-monospace,Menlo,Consolas,monospace"`);
    lv += `<g class="cp-refl" clip-path="url(#cpGlassL)">${d.screens.map(([k, off]) => `<rect x="${f1(cx + off * W - sw / 2)}" y="${f1(yB(cx) - 130)}" width="${f1(sw)}" height="110" fill="${k === "pfd" ? "#3a78c0" : "#40e070"}" opacity=".5" filter="url(#cpBlurL)"/>`).join("")}</g>`;
    return { frame: s, live: lv, front, holes: sh.holes };
  }
  function pfdMini(x, y, w, h) {
    const cx = x + w / 2, cy = y + h / 2, id = `cpM${uid++}`;
    return `<clipPath id="${id}"><circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(w / 2)}"/></clipPath>
      <g clip-path="url(#${id})"><g data-cp-att data-cx="${f1(cx)}" data-cy="${f1(cy)}" data-k="${f1(h / 40)}">
        <rect x="${f1(cx - w)}" y="${f1(cy - h * 2)}" width="${f1(2 * w)}" height="${f1(2 * h)}" fill="#2f7fd0"/><rect x="${f1(cx - w)}" y="${f1(cy)}" width="${f1(2 * w)}" height="${f1(2 * h)}" fill="#8b5a2b"/>
        <path d="M${f1(cx - w)} ${f1(cy)}H${f1(cx + w)}" stroke="#fff" stroke-width="2"/></g></g>
      <path d="M${f1(cx - w * .3)} ${f1(cy)}h${f1(w * .2)}M${f1(cx + w * .3)} ${f1(cy)}h${f1(-w * .2)}" stroke="#f5c518" stroke-width="4"/>`;
  }

  // Cockpit side window (drawn for the left; the right is the mirror). The nose is to the right.
  function deckSide(kind, W) {
    const pal = PAL[kind];
    let behind = "";
    if (kind === "turboTwin") {
      behind = `<path d="M${f1(.10 * W)} 470Q${f1(.20 * W)} 446 ${f1(.33 * W)} 452Q${f1(.385 * W)} 470 ${f1(.33 * W)} 500Q${f1(.20 * W)} 514 ${f1(.10 * W)} 502Z" fill="url(#cpWingUnder)"/>
        <ellipse cx="${f1(.345 * W)}" cy="476" rx="${f1(.07 * W)}" ry="300" fill="url(#cpProp)"/>
        <ellipse cx="${f1(.345 * W)}" cy="476" rx="${f1(.07 * W)}" ry="300" fill="none" stroke="#000" stroke-opacity=".08" stroke-width="10"/>
        <ellipse cx="${f1(.35 * W)}" cy="476" rx="12" ry="20" fill="#2a2d31"/>`;
    }
    const win = [[.10 * W, 650], [.085 * W, 215], [.70 * W, 170], [.80 * W, 620]];
    const shield = [[.885 * W, 612], [.85 * W, 150], [W + 60, 95], [W + 60, 660]];
    const wins = [win, shield];
    if (kind !== "bizjet") wins.push([[-60, 625], [-60, 255], [.035 * W, 248], [.042 * W, 622]]);
    const sh = shell(W, wins);
    let s = behind + sh.svg;
    // Sliding-window track and handle, sun visor
    s += `<path d="M${f1(.09 * W)} 668L${f1(.80 * W)} 640" stroke="#000" stroke-opacity=".5" stroke-width="8"/>
      <rect x="${f1(.42 * W)}" y="668" width="120" height="26" rx="8" fill="url(#cpBlack)"/>
      <path d="${RP([[.12 * W, 232], [.40 * W, 214], [.41 * W, 300], [.13 * W, 316]], 12)}" fill="#3a2b12" fill-opacity=".35" stroke="#1a1c1f" stroke-width="6"/>`;
    // Side console: armrest, oxygen-mask box, and the tiller (and the sidestick on Airbus types)
    s += `<path d="${P([[-10, 722], [W + 10, 690], [W + 10, H], [-10, H]])}" fill="url(#cpPanel)"/>
      <path d="${P([[-10, 722], [W + 10, 690], [W + 10, 712], [-10, 746]])}" fill="url(#cpLip)"/>
      <rect x="${f1(.16 * W)}" y="790" width="${f1(.40 * W)}" height="76" rx="36" fill="${pal.leather || "#25282c"}"/>
      <rect x="${f1(.16 * W)}" y="790" width="${f1(.40 * W)}" height="18" rx="9" fill="#fff" fill-opacity=".07"/>
      <rect x="${f1(.03 * W)}" y="770" width="${f1(.10 * W)}" height="120" rx="8" fill="url(#cpPlate)"/><rect x="${f1(.045 * W)}" y="790" width="${f1(.07 * W)}" height="40" rx="4" fill="#15171a"/>`;
    if (kind === "airbus") s += sidestick(.66 * W, 830, 1.05) + `<circle cx="${f1(.86 * W)}" cy="880" r="40" fill="url(#cpKnob)"/>`;
    else s += `<circle cx="${f1(.72 * W)}" cy="880" r="52" fill="url(#cpKnob)"/><rect x="${f1(.72 * W + 20)}" y="842" width="16" height="34" rx="7" fill="#3a3c3f"/>`;
    if (pal.wood) s += `<rect x="-10" y="700" width="${W + 20}" height="18" fill="url(#cpWood)" transform="rotate(-1.3 ${W / 2} 709)"/>`;
    s += finish(W);
    return { frame: s, live: "", holes: sh.holes };
  }

  // ---------- light aircraft ----------
  const GA = { ceil: "#9c958a", frame: "#c2bbaf", frameLow: "#9f988c", glare: "#26282a", glareLow: "#18191b", lip: "#2a2c2e", panel: "#34373a", panelLow: "#25272a", plate: "#3f4246", plateLow: "#303336", cowl: "#f3f5f7", cowlLow: "#a9b0b7" };
  const TP = { ceil: "#4b5055", frame: "#62686e", frameLow: "#4d5257", glare: "#202325", glareLow: "#151618", lip: "#26292c", panel: "#363a3e", panelLow: "#282b2e", plate: "#42464b", plateLow: "#33373b", cowl: "#3a3f45", cowlLow: "#1d2024" };

  // A round gauge: bezel and face (frame layer), plus its needle (live layer).
  function dial(cx, cy, r, kind) {
    let face = `<circle cx="${f1(cx)}" cy="${f1(cy + 3)}" r="${f1(r + 11)}" fill="#000" fill-opacity=".55"/><circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r + 9)}" fill="url(#cpBezel)"/>
      <circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}" fill="#08090a"/>`;
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([a, b]) => { face += `<circle cx="${f1(cx + a * (r + 4))}" cy="${f1(cy + b * (r + 4))}" r="3" fill="#7b8086"/>`; });
    let ticks = "";
    for (let a = 0; a < 360; a += 30) { const rad = a * Math.PI / 180; ticks += `M${f1(cx + Math.sin(rad) * r * .92)} ${f1(cy - Math.cos(rad) * r * .92)}L${f1(cx + Math.sin(rad) * r * .76)} ${f1(cy - Math.cos(rad) * r * .76)}`; }
    if (kind !== "att" && kind !== "hdg" && kind !== "tc") face += `<path d="${ticks}" stroke="#eef1f4" stroke-width="3"/><circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * .84)}" fill="none" stroke="#eef1f4" stroke-width="1.5" stroke-dasharray="2 ${f1(r * .14)}"/>`;
    if (kind === "asi") face += `<path d="M${f1(cx + Math.sin(-2.2) * r * .86)} ${f1(cy - Math.cos(-2.2) * r * .86)}A${f1(r * .86)} ${f1(r * .86)} 0 0 1 ${f1(cx + Math.sin(.6) * r * .86)} ${f1(cy - Math.cos(.6) * r * .86)}" fill="none" stroke="#2fbf4a" stroke-width="6"/>`;
    const needle = (key, scale, a0, len, wdt, min = -999, max = 999) =>
      `<g data-cp-needle="${key}" data-scale="${scale}" data-a0="${a0}" data-min="${min}" data-max="${max}" data-cx="${f1(cx)}" data-cy="${f1(cy)}"><path d="M${f1(cx)} ${f1(cy + r * .15)}L${f1(cx - wdt)} ${f1(cy)}L${f1(cx)} ${f1(cy - r * len)}L${f1(cx + wdt)} ${f1(cy)}Z" fill="#f4f6f8"/></g>`;
    let live = "";
    if (kind === "asi") live = needle("gs", 1.9, -150, .82, 5, -150, 175);
    if (kind === "alt") live = needle("alt", .036, 0, .5, 7) + needle("alt", .36, 0, .82, 4);
    if (kind === "vsi") live = needle("vs", .085, -90, .8, 5, -260, 80);
    if (kind === "att") live = pfdMini(cx - r, cy - r, 2 * r, 2 * r) + `<path d="M${f1(cx - r * .55)} ${f1(cy + 4)}h${f1(r * .35)}l${f1(r * .2)} 12l${f1(r * .2)} -12h${f1(r * .35)}" fill="none" stroke="#f5a623" stroke-width="5"/>`;
    if (kind === "hdg") {
      let card = "";
      for (let a = 0; a < 360; a += 10) { const rad = a * Math.PI / 180, r1 = r * (a % 30 ? .84 : .78); card += `M${f1(cx + Math.sin(rad) * r * .92)} ${f1(cy - Math.cos(rad) * r * .92)}L${f1(cx + Math.sin(rad) * r1)} ${f1(cy - Math.cos(rad) * r1)}`; }
      let lab = "";
      ["N", "3", "6", "E", "12", "15", "S", "21", "24", "W", "30", "33"].forEach((t, i) => { lab += `<text x="${f1(cx)}" y="${f1(cy - r * .52)}" font-size="${f1(r * .24)}" fill="#fff" text-anchor="middle" transform="rotate(${i * 30} ${f1(cx)} ${f1(cy)})">${t}</text>`; });
      live = `<g data-cp-rose data-cx="${f1(cx)}" data-cy="${f1(cy)}"><path d="${card}" stroke="#fff" stroke-width="2.5"/>${lab}</g>
        <path d="M${f1(cx)} ${f1(cy - r * .35)}v${f1(r * .7)}M${f1(cx - r * .3)} ${f1(cy - r * .05)}h${f1(r * .6)}M${f1(cx - r * .12)} ${f1(cy + r * .3)}h${f1(r * .24)}" stroke="#f5a623" stroke-width="4"/>`;
    }
    if (kind === "tc") live = `<g data-cp-bank data-cx="${f1(cx)}" data-cy="${f1(cy)}"><path d="M${f1(cx - r * .7)} ${f1(cy)}H${f1(cx + r * .7)}M${f1(cx)} ${f1(cy - r * .18)}v${f1(r * .3)}" stroke="#fff" stroke-width="6" stroke-linecap="round"/><circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * .12)}" fill="#fff"/></g>
      <path d="M${f1(cx - r * .45)} ${f1(cy + r * .5)}Q${f1(cx)} ${f1(cy + r * .62)} ${f1(cx + r * .45)} ${f1(cy + r * .5)}" stroke="#eef1f4" stroke-width="10" fill="none" stroke-opacity=".35"/><circle cx="${f1(cx)}" cy="${f1(cy + r * .56)}" r="${f1(r * .08)}" fill="#111"/>`;
    return { face, live };
  }

  function lightFront(kind, W) {
    const cx = W / 2, high = kind === "lightHigh", turbo = kind === "turboSingle", pal = turbo ? TP : GA;
    const top = high ? 175 : 110;
    // Through the windscreen: the engine cowling, the spinner and the propeller disc.
    const peak = turbo ? 470 : 505;
    let s = `<path d="M${f1(cx - .36 * W)} 740Q${f1(cx)} ${peak} ${f1(cx + .36 * W)} 740Z" fill="url(#cpCowl)"/>
      <path d="M${f1(cx - .2 * W)} 700Q${f1(cx)} ${peak + 55} ${f1(cx + .2 * W)} 700" fill="none" stroke="#000" stroke-opacity=".18" stroke-width="3"/>
      <path d="M${f1(cx - .36 * W)} 740Q${f1(cx)} ${peak} ${f1(cx + .36 * W)} 740" fill="none" stroke="#fff" stroke-opacity=".35" stroke-width="4" transform="translate(0 4)"/>
      ${turbo ? `<rect x="${f1(cx + .1 * W)}" y="${peak + 70}" width="${f1(.05 * W)}" height="34" rx="10" fill="#15171a"/>` : ""}
      <ellipse cx="${f1(cx)}" cy="${peak - 30}" rx="${f1(Math.min(.36 * W, 540))}" ry="${turbo ? 330 : 270}" fill="url(#cpProp)"/>
      <path d="M${f1(cx - 34)} ${peak + 12}Q${f1(cx)} ${peak - 50} ${f1(cx + 34)} ${peak + 12}Z" fill="${turbo ? "#1c1f22" : "#c62828"}"/>
      <path d="M${f1(cx - 12)} ${peak - 4}Q${f1(cx)} ${peak - 30} ${f1(cx + 6)} ${peak - 8}" stroke="#fff" stroke-opacity=".4" stroke-width="4" fill="none"/>`;
    const ws = [[.11 * W, 668], [.09 * W, top], [.91 * W, top], [.89 * W, 668]];
    const sw = [[-60, 700], [-60, top + 50], [.05 * W, top + 22], [.066 * W, 676]];
    const sh = shell(W, [ws, sw, mir(W, sw)], "url(#cpFrame)", 40);
    s += sh.svg;
    if (high) s += `<path d="M${f1(cx - 4)} ${top - 4}v14" stroke="#111" stroke-width="6"/><rect x="${f1(cx - 40)}" y="${top + 8}" width="80" height="50" rx="10" fill="url(#cpBlack)"/>
      <rect x="${f1(cx - 26)}" y="${top + 18}" width="52" height="24" rx="4" fill="#efe7cf"/><path d="M${f1(cx)} ${top + 18}v24" stroke="#c62828" stroke-width="2"/>${T(cx - 13, top + 37, "33", 13, "#111")}${T(cx + 14, top + 37, "N", 13, "#111")}`;
    // Glareshield (felt) and the panel
    s += `<path d="M-10 700Q${f1(cx)} 648 ${W + 10} 700V778Q${f1(cx)} 730 -10 778Z" fill="url(#cpGlare)"/>
      <path d="M-10 778Q${f1(cx)} 730 ${W + 10} 778V792Q${f1(cx)} 744 -10 792Z" fill="url(#cpLip)"/>
      <path d="M-10 792Q${f1(cx)} 744 ${W + 10} 792V${H}H-10Z" fill="url(#cpPanel)"/>`;
    let live = "";
    if (turbo) {
      const sw2 = Math.min(.24 * W, 330);
      s += bezel(cx - sw2 - 24, 810, sw2, sw2 * .8) + bezel(cx + 24, 810, sw2, sw2 * .8);
      live += pfd(cx - sw2 - 24, 810, sw2, sw2 * .8) + nd(cx + 24, 810, sw2, sw2 * .8);
    } else {
      const r = Math.min(.05 * W, 54), gx = cx - .27 * W, dx = 2 * r + 34;
      [["asi", 0, 0], ["att", 1, 0], ["alt", 2, 0], ["tc", 0, 1], ["hdg", 1, 1], ["vsi", 2, 1]].forEach(([k, i, j]) => {
        const g = dial(gx + (i - 1) * dx + dx, 848 + j * (2 * r + 30), r, k);
        s += g.face; live += g.live;
      });
      // Radio stack and switches
      const rx = cx + .12 * W, rw = Math.min(.2 * W, 290);
      for (let i = 0; i < 4; i++) {
        s += `<rect x="${f1(rx)}" y="${806 + i * 48}" width="${f1(rw)}" height="40" rx="4" fill="url(#cpBlack)"/>` + knob(rx + rw - 18, 826 + i * 48, 11);
        live += T(rx + 14, 834 + i * 48, ["118.450", "121.500", "7000", "112.20"][i], 20, i === 2 ? "#ffb21a" : "#3cff7a", "start", 'font-family="ui-monospace,Menlo,Consolas,monospace" font-weight="700"');
      }
      s += `<rect x="${f1(.03 * W)}" y="900" width="${f1(.1 * W)}" height="34" fill="url(#cpToggle)"/>`;
    }
    s += finish(W);
    return { frame: s, live, front: yoke(cx - .2 * W, 925, .95) + yoke(cx + .25 * W, 935, .85), holes: sh.holes };
  }

  function lightSide(kind, W) {
    let behind = "";
    if (kind === "lightHigh") {
      behind = `<path d="${P([[-20, -10], [W + 20, -10], [.62 * W, 64], [.38 * W, 70]])}" fill="url(#cpWingUnder)"/>
        <path d="M${f1(.38 * W)} 70L${f1(.62 * W)} 64" stroke="#000" stroke-opacity=".25" stroke-width="3"/>
        <path d="M${f1(.73 * W)} ${H + 20}L${f1(.48 * W)} 34" stroke="url(#cpStrut)" stroke-width="34" stroke-linecap="round"/>
        <path d="M${f1(.73 * W)} ${H + 20}L${f1(.48 * W)} 34" stroke="#000" stroke-opacity=".15" stroke-width="10" transform="translate(12 2)"/>`;
    } else {
      const tipY = kind === "turboSingle" ? 430 : 418;
      behind = `<path d="${P([[.12 * W, H + 20], [.99 * W, H + 20], [.58 * W, tipY], [.45 * W, tipY - 4]])}" fill="url(#cpWing)"/>
        <path d="${P([[.62 * W, H + 20], [.84 * W, H + 20], [.565 * W, tipY + 2], [.535 * W, tipY + 1]])}" fill="#2a2c2f" fill-opacity=".9"/>
        <path d="M${f1(.20 * W)} ${H + 20}L${f1(.465 * W)} ${tipY}" stroke="#000" stroke-opacity=".2" stroke-width="3"/>
        <path d="M${f1(.99 * W)} ${H + 20}L${f1(.58 * W)} ${tipY}" stroke="${kind === "turboSingle" ? "#1d4f91" : "#b3261e"}" stroke-width="7"/>`;
    }
    const top = kind === "lightHigh" ? 64 : 150;
    const win = [[.06 * W, 760], [.05 * W, top + 30], [.12 * W, top], [.90 * W, top - 10], [.97 * W, 772]];
    const sh = shell(W, [win], "url(#cpFrame)", 48);
    let s = behind + sh.svg;
    s += `<path d="${P([[-10, 802], [W + 10, 792], [W + 10, H], [-10, H]])}" fill="url(#cpPanel)"/><path d="${P([[-10, 802], [W + 10, 792], [W + 10, 808], [-10, 820]])}" fill="url(#cpLip)"/>
      <rect x="${f1(.56 * W)}" y="856" width="${f1(.14 * W)}" height="30" rx="14" fill="url(#cpBlack)"/><circle cx="${f1(.56 * W + 14)}" cy="871" r="12" fill="#2b2e31"/>
      <rect x="${f1(.15 * W)}" y="880" width="${f1(.24 * W)}" height="70" rx="10" fill="#000" fill-opacity=".25"/>` + finish(W);
    return { frame: s, live: "", holes: sh.holes };
  }

  // ---------- helicopter ----------
  function heliFront(W) {
    const cx = W / 2, col = "#1b1f23";
    const ws = [[.08 * W, 690], [.10 * W, 90], [cx - 22, 70], [cx - 24, 600], [cx - .19 * W, 668]];
    const ws2 = mir(W, ws);
    const chinL = [[.06 * W, 990], [.075 * W, 720], [cx - .2 * W, 700], [cx - .2 * W, 990]];
    const sh = shell(W, [ws, ws2, chinL, mir(W, chinL)], col, 34);
    let s = sh.svg;
    // Overhead console
    s += `<path d="${P([[cx - .14 * W, -10], [cx + .14 * W, -10], [cx + .08 * W, 62], [cx - .08 * W, 62]])}" fill="url(#cpPlate)"/><path d="${P([[cx - .14 * W, -10], [cx + .14 * W, -10], [cx + .08 * W, 62], [cx - .08 * W, 62]])}" fill="url(#cpToggle)" opacity=".8"/>`;
    // Instrument pod with glare hood
    const pw = Math.min(.42 * W, 660);
    s += `<path d="M${f1(cx - pw / 2)} ${H + 10}L${f1(cx - pw / 2 + 20)} 640Q${f1(cx)} 586 ${f1(cx + pw / 2 - 20)} 640L${f1(cx + pw / 2)} ${H + 10}Z" fill="url(#cpPanel)"/>
      <path d="M${f1(cx - pw / 2 + 8)} 650Q${f1(cx)} 584 ${f1(cx + pw / 2 - 8)} 650L${f1(cx + pw / 2 - 20)} 690Q${f1(cx)} 640 ${f1(cx - pw / 2 + 20)} 690Z" fill="url(#cpGlare)"/>`;
    const sw = Math.min(pw * .4, 250), sy = 712;
    s += bezel(cx - sw - 14, sy, sw, sw * .82) + bezel(cx + 14, sy, sw, sw * .82);
    const live = pfd(cx - sw - 14, sy, sw, sw * .82) + nd(cx + 14, sy, sw, sw * .82);
    // Cyclic between your knees, collective at your left
    s += `<path d="M${f1(cx - .25 * W)} ${H + 10}L${f1(cx - .24 * W)} 860" stroke="url(#cpBlack)" stroke-width="22"/>
      <path d="M${f1(cx - .25 * W - 26)} 870C${f1(cx - .25 * W - 30)} 800 ${f1(cx - .25 * W + 30)} 790 ${f1(cx - .25 * W + 24)} 870Z" fill="url(#cpBlack)"/><circle cx="${f1(cx - .25 * W)}" cy="818" r="7" fill="#a12a22"/>
      <path d="M-20 960L${f1(.12 * W)} 900" stroke="url(#cpBlack)" stroke-width="30" stroke-linecap="round"/>` + finish(W);
    return { frame: s, live, holes: sh.holes };
  }
  function heliSide(W) {
    const col = "#1b1f23";
    const up = [[.06 * W, 600], [.05 * W, 140], [.93 * W, 112], [.96 * W, 610]];
    const lo = [[.07 * W, 952], [.065 * W, 660], [.96 * W, 668], [.99 * W, 960]];
    const behind = `<path d="M-20 888H${W + 20}" stroke="#2f343a" stroke-width="26"/><path d="M-20 882H${W + 20}" stroke="#fff" stroke-opacity=".18" stroke-width="6"/>
      <path d="M${f1(.62 * W)} 668L${f1(.69 * W)} 888" stroke="#2f343a" stroke-width="28"/><path d="M${f1(.62 * W)} 668L${f1(.69 * W)} 888" stroke="#fff" stroke-opacity=".14" stroke-width="6" transform="translate(-8 0)"/>
      <rect x="${f1(.30 * W)}" y="800" width="${f1(.16 * W)}" height="20" rx="6" fill="#2f343a"/>`;
    const sh = shell(W, [up, lo], col, 36);
    const s = behind + sh.svg + `<rect x="${f1(.40 * W)}" y="618" width="${f1(.12 * W)}" height="30" rx="10" fill="url(#cpBlack)"/>` + finish(W);
    return { frame: s, live: "", holes: sh.holes };
  }

  // ---------- fast jet ----------
  function fighterFront(W) {
    const cx = W / 2, g = "#7dff9e";
    const glass = [[-60, 740], [-60, -60], [W + 60, -60], [W + 60, 740], [cx, 650]];
    const sh = shell(W, [glass], "#353b42", 10);
    let s = sh.svg;
    s += `<path d="M${f1(.17 * W)} 700L${f1(.03 * W)} -10H${f1(.085 * W)}L${f1(.215 * W)} 700Z" fill="url(#cpFrame)"/><path d="M${f1(W - .17 * W)} 700L${f1(W - .03 * W)} -10H${f1(W - .085 * W)}L${f1(W - .215 * W)} 700Z" fill="url(#cpFrame)"/>
      <path d="M${f1(.215 * W)} 700L${f1(.085 * W)} -10" stroke="#fff" stroke-opacity=".12" stroke-width="5"/><path d="M${f1(W - .215 * W)} 700L${f1(W - .085 * W)} -10" stroke="#fff" stroke-opacity=".12" stroke-width="5"/>
      <path d="M-10 735Q${f1(cx)} 612 ${W + 10} 735V${H}H-10Z" fill="url(#cpGlare)"/>
      <path d="M-10 800Q${f1(cx)} 690 ${W + 10} 800V${H}H-10Z" fill="url(#cpPanel)"/>`;
    const hw = Math.min(.21 * W, 310);
    s += `<path d="M${f1(cx - hw)} 660L${f1(cx - hw * .82)} 350H${f1(cx + hw * .82)}L${f1(cx + hw)} 660Z" fill="#8cffb0" fill-opacity=".045"/>
      <path d="M${f1(cx - hw)} 660L${f1(cx - hw * .82)} 350H${f1(cx + hw * .82)}L${f1(cx + hw)} 660" fill="none" stroke="#a9b3bb" stroke-opacity=".6" stroke-width="6"/>
      <rect x="${f1(cx - hw * 1.08)}" y="655" width="${f1(hw * 2.16)}" height="70" rx="10" fill="url(#cpBlack)"/>`;
    const sw = Math.min(.17 * W, 250);
    const sx = [cx - sw * 1.62, cx - sw / 2, cx + sw * .62];
    sx.forEach((x, i) => { s += bezel(x, 830 + (i === 1 ? 10 : 0), sw, sw * .8); });
    const front = `<path d="M${f1(cx)} ${H + 10}V950" stroke="#15171a" stroke-width="26"/><rect x="${f1(cx - 24)}" y="890" width="48" height="90" rx="20" fill="url(#cpBlack)"/><circle cx="${f1(cx + 6)}" cy="905" r="8" fill="#a12a22"/>`;
    s += finish(W);
    // HUD symbology (live)
    const id = `cpH${uid++}`, k = 300 / 24;
    let ladder = "";
    for (let d = -15; d <= 15; d += 5) {
      if (!d) { ladder += `<path d="M${f1(cx - hw * 1.2)} 505h${f1(hw * .9)}M${f1(cx + hw * .3)} 505h${f1(hw * .9)}" fill="none" stroke="${g}" stroke-width="3"/>`; continue; }
      const y = 505 - d * k;
      ladder += `<path d="M${f1(cx - 120)} ${f1(y)}h70${d < 0 ? "v-10" : "v10"}M${f1(cx + 120)} ${f1(y)}h-70${d < 0 ? "v-10" : "v10"}" fill="none" stroke="${g}" stroke-width="2.5" ${d < 0 ? 'stroke-dasharray="12 7"' : ""}/>` + T(cx - 132, y + 8, Math.abs(d), 20, g, "end") + T(cx + 132, y + 8, Math.abs(d), 20, g, "start");
    }
    let tape = `<g data-cp-tapeh="hdg" data-step="5" data-k="14">`;
    for (let i = -4; i <= 4; i++) tape += `<path d="M${f1(cx + i * 5 * 14)} 372v${i % 2 ? 8 : 14}" stroke="${g}" stroke-width="2.5"/>` + (i % 2 ? "" : `<text data-i="${i}" x="${f1(cx + i * 5 * 14)}" y="404" font-size="19" fill="${g}" text-anchor="middle">—</text>`);
    tape += "</g>";
    const live = `<clipPath id="${id}"><path d="M${f1(cx - hw * .97)} 655L${f1(cx - hw * .8)} 356H${f1(cx + hw * .8)}L${f1(cx + hw * .97)} 655Z"/></clipPath>
      <clipPath id="${id}l"><rect x="${f1(cx - hw)}" y="418" width="${f1(2 * hw)}" height="235"/></clipPath>
      <g clip-path="url(#${id})" font-family="ui-monospace,Menlo,Consolas,monospace" font-weight="700">
        <g clip-path="url(#${id}l)"><g data-cp-att data-cx="${f1(cx)}" data-cy="505" data-k="${f1(k)}">${ladder}</g></g>${tape}
        <path d="M${f1(cx)} 410v10" stroke="${g}" stroke-width="3"/>
        <path d="M${f1(cx - 40)} 470l18 0l11 14l11 -14l11 14l11 -14l18 0" stroke="${g}" stroke-width="3" fill="none"/>
        <circle cx="${f1(cx)}" cy="520" r="12" fill="none" stroke="${g}" stroke-width="3"/><path d="M${f1(cx - 34)} 520h22M${f1(cx + 12)} 520h22M${f1(cx)} 508v-14" stroke="${g}" stroke-width="3"/>
        <rect x="${f1(cx - hw * .8)}" y="488" width="86" height="36" fill="none" stroke="${g}" stroke-width="2.5"/>${T(cx - hw * .8 + 43, 515, "—", 24, g, "middle", 'data-cp-txt="gs"')}
        <rect x="${f1(cx + hw * .8 - 106)}" y="488" width="106" height="36" fill="none" stroke="${g}" stroke-width="2.5"/>${T(cx + hw * .8 - 53, 515, "—", 24, g, "middle", 'data-cp-txt="alt"')}
        ${T(cx - hw * .8, 600, "G 1.0", 18, g, "start")}${T(cx + hw * .8, 600, "—", 18, g, "end", 'data-cp-txt="vs"')}
      </g>` + pfd(sx[0], 830, sw, sw * .8) + nd(sx[1], 840, sw, sw * .8) + eng(sx[2], 830, sw, sw * .8);
    return { frame: s, live, front, holes: sh.holes };
  }
  function fighterSide(W, view) {
    const glass = [[-60, 770], [-60, -60], [W + 60, -60], [W + 60, 770]];
    const sh = shell(W, [glass], "#2a2f35", 10);
    let s = sh.svg + `<path d="M${f1(.86 * W)} 800Q${f1(.82 * W)} 300 ${f1(.70 * W)} -10H${f1(.77 * W)}Q${f1(.89 * W)} 300 ${f1(.93 * W)} 800Z" fill="url(#cpFrame)"/>
      <path d="M-10 770H${W + 10}V${H}H-10Z" fill="url(#cpPanel)"/><path d="M-10 770H${W + 10}V796H-10Z" fill="url(#cpLip)"/>
      <rect x="${f1(.22 * W)}" y="840" width="${f1(.52 * W)}" height="170" rx="12" fill="url(#cpPlate)"/><rect x="${f1(.25 * W)}" y="860" width="${f1(.2 * W)}" height="40" fill="url(#cpToggle)"/>`;
    if (view === "left") s += `<path d="M${f1(.55 * W)} 1010L${f1(.57 * W)} 880" stroke="#15171a" stroke-width="22"/><rect x="${f1(.54 * W)}" y="812" width="96" height="84" rx="26" fill="url(#cpBlack)"/><rect x="${f1(.54 * W + 18)}" y="828" width="20" height="24" rx="5" fill="#9b2a22"/>`;
    else s += `<path d="M${f1(.57 * W)} 1010V880" stroke="#15171a" stroke-width="20"/><rect x="${f1(.57 * W - 26)}" y="790" width="52" height="110" rx="22" fill="url(#cpBlack)"/><circle cx="${f1(.57 * W)}" cy="808" r="8" fill="#a12a22"/>`;
    return { frame: s + finish(W), live: "", holes: sh.holes };
  }

  // ---------- glider, balloon, drone ----------
  function gliderFront(W) {
    const cx = W / 2;
    const glass = [[-60, H + 60], [-60, -60], [W + 60, -60], [W + 60, H + 60]];
    const sh = shell(W, [glass], "#ddd", 10);
    const r = Math.min(.045 * W, 48);
    let s = sh.svg + `<path d="M-10 ${H}L${f1(.06 * W)} -10" stroke="#fff" stroke-opacity=".18" stroke-width="26"/><path d="M${W + 10} ${H}L${f1(W - .06 * W)} -10" stroke="#fff" stroke-opacity=".18" stroke-width="26"/>
      <path d="M${f1(cx)} 300c7 18 -6 34 2 52s-4 32 4 50" stroke="#e53935" stroke-width="5" fill="none" stroke-linecap="round"/><rect x="${f1(cx - 10)}" y="290" width="20" height="13" rx="2" fill="#f5f5f5" fill-opacity=".85"/>
      <path d="M${f1(cx - .28 * W)} ${H + 10}Q${f1(cx - .25 * W)} 760 ${f1(cx)} 748Q${f1(cx + .25 * W)} 760 ${f1(cx + .28 * W)} ${H + 10}Z" fill="url(#cpPanel)"/>
      <path d="M${f1(cx - .27 * W)} 900Q${f1(cx - .24 * W)} 762 ${f1(cx)} 750Q${f1(cx + .24 * W)} 762 ${f1(cx + .27 * W)} 900" fill="none" stroke="#fff" stroke-opacity=".12" stroke-width="5"/>`;
    let live = "";
    [["asi", -.12], ["alt", 0], ["vsi", .12]].forEach(([k, o]) => { const g = dial(cx + o * W, k === "alt" ? 848 : 862, r, k); s += g.face; live += g.live; });
    s += finish(W);
    return { frame: s, live, front: `<path d="M${f1(cx)} ${H + 10}V950" stroke="#15171a" stroke-width="20"/><rect x="${f1(cx - 20)}" y="900" width="40" height="70" rx="18" fill="url(#cpBlack)"/>`, holes: sh.holes };
  }
  function gliderSide(W) {
    const glass = [[-60, 820], [-60, -60], [W + 60, -60], [W + 60, 820]];
    const sh = shell(W, [glass], "#e3e6e9", 10);
    const s = `<path d="${P([[.04 * W, H + 20], [.40 * W, H + 20], [.49 * W, 236], [.475 * W, 238]])}" fill="url(#cpWing)"/>
      <path d="M${f1(.40 * W)} ${H + 20}L${f1(.49 * W)} 236" stroke="#fff" stroke-width="3"/>` + sh.svg + `<path d="M-10 820H${W + 10}V840H-10Z" fill="#9aa1a8"/>` + finish(W);
    return { frame: s, live: "", holes: sh.holes };
  }
  function balloon(W, front) {
    const cx = W / 2;
    const glass = [[-60, 800], [-60, -60], [W + 60, -60], [W + 60, 800]];
    const sh = shell(W, [glass], "url(#cpWicker)", 10);
    let s = `<path d="M${f1(.08 * W)} 820L${f1(.30 * W)} -10M${f1(.92 * W)} 820L${f1(.70 * W)} -10" stroke="#262626" stroke-width="8"/>
      <path d="M${f1(.08 * W)} 820L${f1(.30 * W)} -10M${f1(.92 * W)} 820L${f1(.70 * W)} -10" stroke="#fff" stroke-opacity=".15" stroke-width="2" transform="translate(-2 0)"/>` + sh.svg;
    s += `<rect x="-10" y="792" width="${W + 20}" height="56" rx="26" fill="#5b3a1d"/><rect x="-10" y="798" width="${W + 20}" height="12" rx="6" fill="#fff" fill-opacity=".10"/>`;
    if (front) s += `<rect x="${f1(cx - 160)}" y="-10" width="320" height="80" rx="12" fill="url(#cpMetal)"/><rect x="${f1(cx - 130)}" y="64" width="260" height="24" rx="8" fill="#26282b"/>
      <ellipse cx="${f1(cx)}" cy="98" rx="80" ry="24" fill="#ff9a2a" fill-opacity=".35" filter="url(#cpBlurS)"/>`;
    return { frame: s + finish(W), live: "", holes: sh.holes };
  }
  function droneCam(W) {
    const c = "#e8f5ff", L = 60, m = 40, cx = W / 2;
    const corner = (x, y, sx, sy) => `<path d="M${f1(x)} ${f1(y + sy * L)}V${f1(y)}H${f1(x + sx * L)}" stroke="${c}" stroke-width="5" fill="none"/>`;
    const frame = corner(m, m + 40, 1, 1) + corner(W - m, m + 40, -1, 1) + corner(m, H - m - 40, 1, -1) + corner(W - m, H - m - 40, -1, -1)
      + `<path d="M${f1(cx - 60)} 500h40M${f1(cx + 20)} 500h40M${f1(cx)} 440v40M${f1(cx)} 520v40" stroke="${c}" stroke-width="3"/>`;
    const live = `<circle cx="${f1(m + 22)}" cy="${m + 82}" r="9" fill="#ef4444"/>
      <g font-family="ui-monospace,Menlo,Consolas,monospace" font-weight="700" font-size="26" fill="${c}">
        ${T(m + 40, m + 91, "REC · CAMERA", 26, c, "start")}
        ${T(W - m, m + 91, "—", 26, c, "end", 'data-cp-txt="alt"')}${T(W - m, m + 124, "—", 26, c, "end", 'data-cp-txt="hdg"')}
      </g>`;
    return { frame, live, holes: "" };
  }


  // ======================= ships: the view from the bridge =======================
  const SHIP_LABEL = { cargo: "Cargo", tanker: "Tanker", passenger: "Passenger", hsc: "High-speed craft", fishing: "Fishing", tug: "Tug", pilot: "Pilot boat",
    work: "Work vessel", service: "Port service", sar: "Lifeboat", law: "Patrol", military: "Navy", leisure: "Pleasure craft", other: "Vessel", unknown: "Vessel" };
  function classifyVessel(v) {
    const cat = v.cat || "unknown", len = Number(v.len) || 0;
    const out = (kind, sub, family) => ({ kind, sub, label: `${SHIP_LABEL[cat] || "Vessel"} · ${family}`, name: v.name || "" });
    if (cat === "beacon") return { kind: null, label: "Distress beacon", name: v.name || "" };
    if (cat === "sar") return out("lifeboat", "sar", "lifeboat wheelhouse");
    if (cat === "leisure") return (Number(v.type) === 36 || Number(v.nav) === 8) ? out("yacht", "sail", "yacht cockpit") : out("motorboat", "motor", "helm");
    if (cat === "cargo") return out("bridge", len >= 120 || !len ? "container" : "general", "ship's bridge");
    if (cat === "tanker") return out("bridge", "tanker", "ship's bridge");
    if (cat === "passenger" || cat === "hsc") return out("bridge", "passenger", "ship's bridge");
    if (cat === "military") return len && len < 45 ? out("wheelhouse", "patrol", "wheelhouse") : out("bridge", "navy", "ship's bridge");
    if (len >= 90) return out("bridge", "general", "ship's bridge");
    if (cat === "tug") return out("wheelhouse", "tug", "wheelhouse");
    if (cat === "fishing") return out("wheelhouse", "fishing", "wheelhouse");
    if (cat === "pilot" || cat === "law") return out("wheelhouse", "pilot", "wheelhouse");
    return out("wheelhouse", "work", "wheelhouse");
  }
  const SHIP_PAL = {
    bridge:     { ceil: "#c4c8c9", frame: "#4b5157", frameLow: "#30353a", glare: "#3b4146", glareLow: "#24282c", lip: "#1d2024", panel: "#6c7379", panelLow: "#4d5358", plate: "#80878d", plateLow: "#6a7177" },
    wheelhouse: { ceil: "#d8d9d4", frame: "#dfe0db", frameLow: "#b9bab4", glare: "#3b4044", glareLow: "#25292c", lip: "#1d2023", panel: "#5c6268", panelLow: "#43484d", plate: "#70777d", plateLow: "#5b6167" },
    lifeboat:   { ceil: "#2b3644", frame: "#25303c", frameLow: "#1b232c", glare: "#1d242c", glareLow: "#141a20", lip: "#11161b", panel: "#2f3843", panelLow: "#232a33", plate: "#3a4450", plateLow: "#2d3640" },
    yacht:      { ceil: "#cfd3d6", frame: "#e9ecee", frameLow: "#c9ced2", glare: "#2c3034", glareLow: "#1d2023", lip: "#1b1e21", panel: "#3b4045", panelLow: "#2a2e32", plate: "#4a5056", plateLow: "#393e43" }
  };
  SHIP_PAL.motorboat = SHIP_PAL.yacht;
  const HZ = 447; // the horizon's height on screen (bridge views look 3° down with a 55° view)

  // --- screens (live layer) ---
  function radar(x, y, w, h) {
    const cx = x + w / 2, cy = y + h * .52, r = Math.min(w, h) * .42, id = `cpR${uid++}`;
    let ticks = "";
    for (let a = 0; a < 360; a += 10) { const rad = a * Math.PI / 180, r1 = r - (a % 30 ? 6 : 12); ticks += `M${f1(cx + Math.sin(rad) * r)} ${f1(cy - Math.cos(rad) * r)}L${f1(cx + Math.sin(rad) * r1)} ${f1(cy - Math.cos(rad) * r1)}`; }
    let labels = "";
    for (let a = 0; a < 360; a += 90) labels += `<text x="${f1(cx)}" y="${f1(cy - r + 26)}" font-size="13" fill="#9fe7b4" text-anchor="middle" transform="rotate(${a} ${f1(cx)} ${f1(cy)})">${["N", "E", "S", "W"][a / 90]}</text>`;
    const blob = (dx, dy, rx, ry) => `<ellipse cx="${f1(cx + dx * r)}" cy="${f1(cy + dy * r)}" rx="${f1(rx * r)}" ry="${f1(ry * r)}" fill="#ffcf4a" fill-opacity=".75"/>`;
    return `<clipPath id="${id}"><circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}"/></clipPath>
      <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" fill="#020504"/>
      <circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}" fill="#03150b"/>
      <g clip-path="url(#${id})">
        <path d="M${f1(cx - r * .9)} ${f1(cy - r * .55)}Q${f1(cx - r * .3)} ${f1(cy - r * .2)} ${f1(cx - r * .45)} ${f1(cy + r * .5)}" stroke="#ffcf4a" stroke-opacity=".7" stroke-width="7" fill="none"/>
        <path d="M${f1(cx + r * .95)} ${f1(cy - r * .1)}Q${f1(cx + r * .45)} ${f1(cy + r * .1)} ${f1(cx + r * .6)} ${f1(cy + r * .8)}" stroke="#ffcf4a" stroke-opacity=".6" stroke-width="6" fill="none"/>
        ${blob(.25, -.45, .03, .02)}${blob(-.2, -.7, .025, .02)}${blob(.4, .25, .02, .018)}
        <path d="M${f1(cx)} ${f1(cy)}L${f1(cx + r * .35)} ${f1(cy - r * .94)}" stroke="#9fe7b4" stroke-opacity=".35" stroke-width="${f1(r * .5)}" stroke-linecap="butt" opacity=".25"/>
      </g>
      <g data-cp-rose data-cx="${f1(cx)}" data-cy="${f1(cy)}"><path d="${ticks}" stroke="#9fe7b4" stroke-width="2"/>${labels}</g>
      ${[.33, .66].map((k) => `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * k)}" fill="none" stroke="#9fe7b4" stroke-opacity=".35" stroke-width="1.5"/>`).join("")}
      <path d="M${f1(cx)} ${f1(cy)}V${f1(cy - r)}" stroke="#e8edf2" stroke-width="2"/>
      ${T(x + 10, y + 22, "HDG", 13, "#9fe7b4", "start")}${T(x + 48, y + 22, "—", 15, "#e8edf2", "start", 'data-cp-txt="hdg"')}
      ${T(x + w - 10, y + 22, "6 NM", 13, "#9fe7b4", "end")}${T(x + 10, y + h - 10, "SOG", 13, "#9fe7b4", "start")}${T(x + 48, y + h - 10, "—", 15, "#e8edf2", "start", 'data-cp-txt="sog1"')}`;
  }
  function ecdis(x, y, w, h) {
    const cx = x + w * .5, cy = y + h * .58, id = `cpE${uid++}`;
    return `<clipPath id="${id}"><rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}"/></clipPath>
      <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" fill="#bcd9ee"/>
      <g clip-path="url(#${id})">
        <path d="M${f1(x)} ${f1(y + h * .1)}C${f1(x + w * .3)} ${f1(y + h * .2)} ${f1(x + w * .35)} ${f1(y + h * .45)} ${f1(x + w * .2)} ${f1(y + h)}H${f1(x)}Z" fill="#f2deb0" stroke="#7b6a46" stroke-width="1.5"/>
        <path d="M${f1(x + w)} ${f1(y)}C${f1(x + w * .75)} ${f1(y + h * .25)} ${f1(x + w * .8)} ${f1(y + h * .6)} ${f1(x + w)} ${f1(y + h * .8)}Z" fill="#f2deb0" stroke="#7b6a46" stroke-width="1.5"/>
        <path d="M${f1(x + w * .26)} ${f1(y + h * .3)}C${f1(x + w * .4)} ${f1(y + h * .6)} ${f1(x + w * .3)} ${f1(y + h * .9)} ${f1(x + w * .3)} ${f1(y + h)}" fill="none" stroke="#7fb3d5" stroke-width="10" stroke-opacity=".6"/>
        <path d="M${f1(cx)} ${f1(y + h)}L${f1(cx + w * .05)} ${f1(y + h * .3)}L${f1(cx + w * .1)} ${f1(y - 10)}" fill="none" stroke="#c03bc0" stroke-width="3" stroke-dasharray="10 6"/>
        ${[[.6, .25], [.7, .7], [.42, .82]].map(([a, b]) => `<circle cx="${f1(x + w * a)}" cy="${f1(y + h * b)}" r="5" fill="#d33" stroke="#fff" stroke-width="1.5"/>`).join("")}
        <g data-cp-needle="hdg" data-scale="1" data-a0="0" data-min="-99999" data-max="99999" data-cx="${f1(cx)}" data-cy="${f1(cy)}">
          <path d="M${f1(cx)} ${f1(cy - 18)}l10 26h-20z" fill="#111" stroke="#fff" stroke-width="2"/><path d="M${f1(cx)} ${f1(cy - 18)}V${f1(cy - h * .4)}" stroke="#111" stroke-width="2.5"/></g>
      </g>
      <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="24" fill="#1d2b3a"/>${T(x + 8, y + 17, "CHART · NORTH UP", 12, "#dbe7f3", "start")}`;
  }
  function conning(x, y, w, h) {
    const cx = x + w / 2, ry = y + h * .9, rr = Math.min(w * .38, h * .38);
    const row = (lab, key, yy) => T(x + 12, yy, lab, 13, "#8aa0b4", "start") + T(x + w - 12, yy, "—", 22, "#e8edf2", "end", `data-cp-txt="${key}" font-family="ui-monospace,Menlo,Consolas,monospace" font-weight="700"`);
    return `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" fill="#05090e"/>
      ${row("HEADING", "hdgDeg", y + h * .14)}${row("SPEED (SOG)", "sog1kn", y + h * .28)}${row("COURSE (COG)", "cogDeg", y + h * .42)}${row("RATE OF TURN", "rotTxt", y + h * .56)}
      <path d="M${f1(cx - rr)} ${f1(ry)}A${f1(rr)} ${f1(rr)} 0 0 1 ${f1(cx + rr)} ${f1(ry)}" fill="none" stroke="#3a4654" stroke-width="10"/>
      <path d="M${f1(cx - rr)} ${f1(ry)}A${f1(rr)} ${f1(rr)} 0 0 1 ${f1(cx - rr * .05)} ${f1(ry - rr)}" fill="none" stroke="#d9433b" stroke-width="4"/>
      <path d="M${f1(cx + rr * .05)} ${f1(ry - rr)}A${f1(rr)} ${f1(rr)} 0 0 1 ${f1(cx + rr)} ${f1(ry)}" fill="none" stroke="#2fbf4a" stroke-width="4"/>
      <g data-cp-needle="rudder" data-scale="1.8" data-a0="0" data-min="-70" data-max="70" data-cx="${f1(cx)}" data-cy="${f1(ry)}"><path d="M${f1(cx)} ${f1(ry)}V${f1(ry - rr * .92)}" stroke="#f5c518" stroke-width="5" stroke-linecap="round"/></g>
      ${T(cx, ry - 6, "RUDDER", 11, "#8aa0b4")}`;
  }
  // Repeaters hanging from the bridge ceiling (live numbers).
  function repeaters(W, y) {
    const cx = W / 2, bw = Math.min(.12 * W, 170), gap = 18;
    const items = [["HDG", "hdg"], ["SOG", "sog1"], ["COG", "cog"], ["ROT", "rotShort"]];
    const x0 = cx - (items.length * bw + (items.length - 1) * gap) / 2;
    let frame = "", live = "";
    items.forEach(([lab, key], i) => {
      const x = x0 + i * (bw + gap);
      frame += `<path d="M${f1(x + bw * .3)} 0V${y}M${f1(x + bw * .7)} 0V${y}" stroke="#2a2e32" stroke-width="5"/><rect x="${f1(x)}" y="${y}" width="${f1(bw)}" height="62" rx="6" fill="url(#cpBlack)"/>`;
      live += `<rect x="${f1(x + 7)}" y="${y + 7}" width="${f1(bw - 14)}" height="48" rx="3" fill="#120b02"/>` + T(x + 14, y + 26, lab, 12, "#c98a2a", "start") +
        T(x + bw - 14, y + 47, "—", 24, "#ffb21a", "end", `data-cp-txt="${key}" font-family="ui-monospace,Menlo,Consolas,monospace" font-weight="700"`);
    });
    return { frame, live };
  }
  function shipWheel(cx, cy, r, spokes = 8, rim = "#5a3a1e") {
    let s = `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}" fill="none" stroke="#000" stroke-opacity=".4" stroke-width="${f1(r * .16)}" transform="translate(0 6)"/>
      <circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}" fill="none" stroke="${rim}" stroke-width="${f1(r * .13)}"/>
      <circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}" fill="none" stroke="#fff" stroke-opacity=".18" stroke-width="${f1(r * .03)}" transform="translate(-2 -3)"/>`;
    for (let i = 0; i < spokes; i++) {
      const a = (i / spokes) * Math.PI * 2;
      s += `<path d="M${f1(cx)} ${f1(cy)}L${f1(cx + Math.cos(a) * r * 1.22)} ${f1(cy + Math.sin(a) * r * 1.22)}" stroke="${rim}" stroke-width="${f1(r * .07)}" stroke-linecap="round"/>`;
    }
    return s + `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * .16)}" fill="url(#cpMetal)"/>`;
  }

  // --- what you see over the bow (behind the glass) ---
  function foredeck(sub, W, near, bowY) {
    const cx = W / 2;
    const deckCol = { container: "#6b2a20", general: "#5d3a2a", tanker: "#7d2a1e", passenger: "#e7eaed", navy: "#6b737b", tug: "#3b4148", fishing: "#455a64", pilot: "#3a3f45", patrol: "#5f676f", work: "#4a5258", sar: "#26384d" }[sub] || "#555";
    const edge = sub === "passenger" ? "#b8bec4" : "#d7dbde";
    let s = `<path d="${P([[-.15 * W, near], [1.15 * W, near], [cx + .035 * W, bowY + 6], [cx, bowY], [cx - .035 * W, bowY + 6]])}" fill="${deckCol}"/>
      <path d="M${f1(-.15 * W)} ${near}L${f1(cx - .035 * W)} ${bowY + 6}L${f1(cx)} ${bowY}L${f1(cx + .035 * W)} ${bowY + 6}L${f1(1.15 * W)} ${near}" fill="none" stroke="${edge}" stroke-width="6"/>`;
    // Rails along the sides up to the bow
    s += `<path d="M${f1(-.15 * W)} ${near - 50}L${f1(cx)} ${bowY - 12}L${f1(1.15 * W)} ${near - 50}" fill="none" stroke="${edge}" stroke-width="3" stroke-opacity=".8"/>`;
    const lerp = (a, b, t) => a + (b - a) * t;
    if (sub === "container") {
      const cols = ["#1f5fa8", "#b23a2e", "#2e7d4f", "#c9a227", "#7a7f85", "#e8e8e8", "#8a3f86", "#1f8a9a"];
      // Seen from high up: rows of stacks stretching towards the bow, mostly their tops, stopping short of the forecastle.
      const rows = 14, far = bowY + 34;
      for (let j = rows - 1; j >= 0; j--) {
        const e = (q) => 1 - Math.pow(1 - q, 1.6);
        const t = j / rows, t2 = (j + .85) / rows;
        const y = lerp(near + 10, far, e(t)), y2 = lerp(near + 10, far, e(t2));
        const wd = lerp(1.05 * W, .16 * W, e(t)), wd2 = lerp(1.05 * W, .16 * W, e(t2));
        const side = Math.max(2, lerp(26, 3, e(t)));       // the visible end wall of each stack
        const n = 12;
        for (let i = 0; i < n; i++) {
          const c = cols[(i * 5 + j * 3 + (i > 5 ? 1 : 0)) % cols.length];
          const a0 = cx - wd / 2 + (wd / n) * i, a1 = a0 + wd / n - 1.5, b0 = cx - wd2 / 2 + (wd2 / n) * i, b1 = b0 + wd2 / n - 1.2;
          s += `<path d="${P([[a0, y], [a1, y], [b1, y2], [b0, y2]])}" fill="${c}"/>`;                // top
          s += `<rect x="${f1(a0)}" y="${f1(y)}" width="${f1(a1 - a0)}" height="${f1(side)}" fill="${c}" opacity=".72"/>`; // end wall
        }
        s += `<path d="M${f1(cx - wd / 2)} ${f1(y)}H${f1(cx + wd / 2)}" stroke="#000" stroke-opacity=".35" stroke-width="2"/>`;
      }
      s += `<path d="${P([[cx - .09 * W, far + 2], [cx + .09 * W, far + 2], [cx + .03 * W, bowY + 8], [cx - .03 * W, bowY + 8]])}" fill="#6b2a20"/>`;
      s += `<path d="M${f1(cx)} ${bowY - 6}V${bowY - 70}" stroke="#d7dbde" stroke-width="4"/><circle cx="${f1(cx)}" cy="${bowY - 72}" r="4" fill="#fff"/>`;
    } else if (sub === "general") {
      for (let j = 5; j >= 0; j--) {
        const t = j / 6, e = 1 - Math.pow(1 - t, 1.8);
        const y = lerp(near, bowY + 20, e), wd = lerp(.7 * W, .07 * W, e), hgt = lerp(60, 5, e);
        s += `<rect x="${f1(cx - wd / 2)}" y="${f1(y - hgt)}" width="${f1(wd)}" height="${f1(hgt * .8)}" fill="#3e5a3a"/>`;
      }
      s += `<path d="M${f1(cx - .1 * W)} ${near - 20}L${f1(cx - .02 * W)} ${bowY - 40}" stroke="#d1a21f" stroke-width="8"/>`;
    } else if (sub === "tanker") {
      s += `<path d="M${f1(cx)} ${near}L${f1(cx)} ${bowY + 2}" stroke="#d7dbde" stroke-width="26"/><path d="M${f1(cx)} ${near}L${f1(cx)} ${bowY + 2}" stroke="#7b8086" stroke-width="8"/>`;
      for (const o of [-.22, -.14, .14, .22]) s += `<path d="M${f1(cx + o * W)} ${near}L${f1(cx + o * W * .08)} ${bowY + 8}" stroke="#2f7d4f" stroke-width="7"/>`;
      s += `<path d="M${f1(cx + .05 * W)} ${near - 120}L${f1(cx + .02 * W)} ${HZ + 20}" stroke="#e5e7ea" stroke-width="10"/>`;
    } else if (sub === "passenger") {
      s += `<path d="${P([[cx - .2 * W, near], [cx + .2 * W, near], [cx + .02 * W, bowY + 18], [cx - .02 * W, bowY + 18]])}" fill="#1f3550" fill-opacity=".55"/>
        <path d="M${f1(cx)} ${bowY}V${bowY - 80}" stroke="#e7eaed" stroke-width="5"/>`;
    } else if (sub === "navy") {
      s += `<rect x="${f1(cx - .05 * W)}" y="${near - 160}" width="${f1(.1 * W)}" height="90" rx="20" fill="#59616a"/><path d="M${f1(cx)} ${near - 150}L${f1(cx)} ${bowY + 30}" stroke="#4b525a" stroke-width="16"/>`;
    }
    if (sub === "tug") s += `<path d="M${f1(-.15 * W)} ${near - 10}L${f1(cx - .04 * W)} ${bowY + 14}Q${f1(cx)} ${bowY - 4} ${f1(cx + .04 * W)} ${bowY + 14}L${f1(1.15 * W)} ${near - 10}" fill="none" stroke="#141516" stroke-width="34"/>`;
    if (sub === "fishing") s += `<path d="M${f1(cx - .18 * W)} ${near}L${f1(cx - .1 * W)} ${HZ - 60}L${f1(cx + .1 * W)} ${HZ - 60}L${f1(cx + .18 * W)} ${near}" fill="none" stroke="#e0a21f" stroke-width="12"/>`;
    return s;
  }
  // Bow wave and wake
  const wake = (W, sternY, spread) => `<path d="${P([[W / 2 - 40, sternY], [W / 2 + 40, sternY], [W / 2 + spread * W, HZ + 4], [W / 2 - spread * W, HZ + 4]])}" fill="#f4f8fb" fill-opacity=".35"/>
    <path d="M${f1(W / 2 - 40)} ${sternY}L${f1(W / 2 - spread * W)} ${HZ + 4}M${f1(W / 2 + 40)} ${sternY}L${f1(W / 2 + spread * W)} ${HZ + 4}" stroke="#fff" stroke-opacity=".55" stroke-width="6"/>`;

  function bridgeFront(sub, W, kind) {
    const pal = SHIP_PAL[kind], cx = W / 2;
    const big = kind === "bridge";
    const top = big ? 150 : kind === "lifeboat" ? 230 : 175, bot = big ? 600 : kind === "lifeboat" ? 600 : 640;
    const behind = foredeck(sub, W, big ? 680 : 760, big ? HZ + 22 : HZ + 70);
    const n = big ? Math.max(4, Math.round(W / 260)) : 3, gap = big ? 22 : kind === "lifeboat" ? 40 : 30;
    const pw = (W + 40 - gap * (n - 1)) / n;
    const wins = [];
    for (let i = 0; i < n; i++) {
      const x0 = -20 + i * (pw + gap), x1 = x0 + pw;
      wins.push([[x0 + 10, bot], [x0, top], [x1, top], [x1 - 10, bot]]);
    }
    const sh = shell(W, wins, "url(#cpFrame)", big ? 10 : 22);
    let s = behind + sh.svg;
    // Sun blinds part-way down on some windows
    if (big) wins.forEach((w, i) => { if (i % 2 === 0) s += `<rect x="${f1(w[1][0] + 4)}" y="${top}" width="${f1(pw - 8)}" height="${i % 4 === 0 ? 70 : 40}" fill="#2b2418" fill-opacity=".55"/><rect x="${f1(w[1][0] + 4)}" y="${(i % 4 === 0 ? 70 : 40) + top - 6}" width="${f1(pw - 8)}" height="8" fill="#5b5040"/>`; });
    // Clear-view screen (a spinning glass disc) on the middle window of smaller craft; wipers on the others
    if (!big) {
      const mid = wins[1], mx = (mid[1][0] + mid[2][0]) / 2, my = (top + bot) / 2 - 20, rr = Math.min(pw * .34, 120);
      s += `<circle cx="${f1(mx)}" cy="${f1(my)}" r="${f1(rr)}" fill="#fff" fill-opacity=".05" stroke="#2a2e32" stroke-width="10"/><circle cx="${f1(mx)}" cy="${f1(my)}" r="16" fill="url(#cpMetal)"/>`;
      [wins[0], wins[2]].forEach((w) => { const px = (w[0][0] + w[3][0]) / 2; s += `<path d="M${f1(px)} ${bot - 6}L${f1(px - pw * .3)} ${bot - 30}" stroke="#141517" stroke-width="8" stroke-linecap="round"/><circle cx="${f1(px)}" cy="${bot - 6}" r="9" fill="#141517"/>`; });
    } else {
      wins.forEach((w, i) => { if (i % 2) { const px = (w[0][0] + w[3][0]) / 2; s += `<path d="M${f1(px)} ${bot - 4}V${bot - 160}" stroke="#141517" stroke-width="7"/>`; } });
    }
    // Console along the front
    s += `<path d="M-10 ${bot + 22}H${W + 10}V${bot + 92}H-10Z" fill="url(#cpGlare)"/><path d="M-10 ${bot + 92}H${W + 10}V${bot + 108}H-10Z" fill="url(#cpLip)"/>
      <path d="M-10 ${bot + 108}H${W + 10}V${H}H-10Z" fill="url(#cpPanel)"/>`;
    let live = "";
    const sw = Math.min((big ? .21 : .24) * W, 320), sy = bot + 135, sh2 = H - sy + 40;
    const screens = big ? [["radar", -.37], ["ecdis", -.135], ["conning", .135], ["radar", .37]] : [["radar", -.2], ["ecdis", .08]];
    screens.forEach(([k, o]) => {
      const x = cx + o * W - sw / 2;
      if (x > W + 10 || x + sw < -10) return;
      s += bezel(x, sy, sw, Math.min(sw * .82, sh2), false);
      live += (k === "radar" ? radar : k === "ecdis" ? ecdis : conning)(x, sy, sw, Math.min(sw * .82, sh2)) + glassOn(x, sy, sw, sw * .82);
    });
    if (!big) {
      // VHF radio and engine controls
      s += `<rect x="${f1(cx + .3 * W)}" y="${bot + 128}" width="${f1(.14 * W)}" height="54" rx="6" fill="url(#cpBlack)"/>` + knob(cx + .33 * W, bot + 155, 11);
      live += T(cx + .36 * W, bot + 164, "CH 16", 20, "#3cff7a", "start", 'font-family="ui-monospace,Menlo,Consolas,monospace" font-weight="700"');
    }
    // Ceiling repeaters on big bridges
    if (big) { const r = repeaters(W, 52); s += r.frame; live += r.live; }
    s += finish(W);
    const front = big ? `<rect x="${f1(cx - 34)}" y="935" width="68" height="80" rx="12" fill="url(#cpPlate)"/>` + shipWheel(cx, 960, 30, 6, "#202326")
      : kind === "lifeboat" ? `<rect x="${f1(cx + .12 * W)}" y="860" width="50" height="160" rx="14" fill="url(#cpBlack)"/><circle cx="${f1(cx + .12 * W + 25)}" cy="860" r="26" fill="url(#cpKnob)"/>` + shipWheel(cx - .12 * W, 940, 70, 6, "#1c1e21")
      : shipWheel(cx, 960, Math.min(.12 * W, 150), 8, sub === "tug" ? "#2a2c2f" : "#5a3a1e") + `<rect x="${f1(cx + .24 * W)}" y="900" width="30" height="110" rx="10" fill="#1b1d20"/><circle cx="${f1(cx + .24 * W + 15)}" cy="900" r="20" fill="#b3261e"/>`;
    return { frame: s, live, front, holes: sh.holes };
  }

  // Side windows / bridge wing (left; the right is the mirror) and the view aft.
  function bridgeSide(sub, W, kind, aft) {
    const big = kind === "bridge", cx = W / 2;
    const top = big ? 160 : kind === "lifeboat" ? 240 : 180, bot = big ? 610 : 640;
    let behind = "";
    if (aft) {
      // Over the stern: the deck behind the bridge (and the funnel on big ships), then the wake.
      behind = wake(W, big ? 560 : 650, big ? .22 : .3) + `<path d="${P([[-.1 * W, 760], [1.1 * W, 760], [cx + .08 * W, big ? 560 : 650], [cx - .08 * W, big ? 560 : 650]])}" fill="${big ? "#5c3a2c" : "#4a5258"}"/>`;
      if (big) behind += `<path d="M${f1(cx - .12 * W)} 700Q${f1(cx - .12 * W)} 330 ${f1(cx - .06 * W)} 300H${f1(cx + .06 * W)}Q${f1(cx + .12 * W)} 330 ${f1(cx + .12 * W)} 700Z" fill="#b42f22"/><rect x="${f1(cx - .1 * W)}" y="300" width="${f1(.2 * W)}" height="60" fill="#151617"/>`;
    } else {
      // The bridge wing (or the side deck) with its rail, the sea beyond.
      behind = big ? `<path d="M-10 ${bot - 30}H${W + 10}V${bot + 40}H-10Z" fill="#9aa1a7"/><path d="M-10 ${bot - 120}H${W + 10}" stroke="#e5e8ea" stroke-width="7"/>` +
        Array.from({ length: 8 }, (_, i) => `<path d="M${f1((i + .5) * W / 8)} ${bot - 120}V${bot - 30}" stroke="#e5e8ea" stroke-width="5"/>`).join("")
        : `<path d="M-10 ${bot - 40}H${W + 10}V${bot + 40}H-10Z" fill="${sub === "sar" ? "#26384d" : "#4a5258"}"/><path d="M-10 ${bot - 44}H${W + 10}" stroke="#d7dbde" stroke-width="10"/>`;
    }
    const n = big ? 3 : 2, gap = 28, pw = (W * .86 - gap * (n - 1)) / n, x0 = W * .07;
    const wins = [];
    for (let i = 0; i < n; i++) { const a = x0 + i * (pw + gap); wins.push([[a, bot], [a, top], [a + pw, top], [a + pw, bot]]); }
    const sh = shell(W, wins, "url(#cpFrame)", big ? 10 : 22);
    let s = behind + sh.svg;
    if (!aft && big) s += `<rect x="${f1(x0 + pw + gap / 2 - 9)}" y="${f1((top + bot) / 2 - 40)}" width="18" height="80" rx="6" fill="url(#cpBlack)"/>`; // wing door handle
    s += `<path d="M-10 ${bot + 30}H${W + 10}V${H}H-10Z" fill="url(#cpPanel)"/><path d="M-10 ${bot + 30}H${W + 10}V${bot + 46}H-10Z" fill="url(#cpLip)"/>`;
    if (!aft) s += `<rect x="${f1(.2 * W)}" y="${bot + 90}" width="${f1(.3 * W)}" height="${f1(H - bot - 60)}" rx="10" fill="url(#cpPlate)"/><rect x="${f1(.23 * W)}" y="${bot + 110}" width="${f1(.12 * W)}" height="60" rx="4" fill="#0b0d0f"/>`;
    return { frame: s + finish(W), live: "", front: "", holes: sh.holes };
  }

  // Yachts and motorboats: out in the open air.
  function yachtView(sub, W, view) {
    const cx = W / 2, sail = sub === "sail";
    let s = "";
    if (view === "forward") {
      s += `<path d="${P([[-.25 * W, H], [1.25 * W, H], [cx + .02 * W, HZ + 60], [cx, HZ + 50], [cx - .02 * W, HZ + 60]])}" fill="#eef1f3"/>
        <path d="${P([[-.25 * W, H], [1.25 * W, H], [cx + .02 * W, HZ + 60], [cx, HZ + 50], [cx - .02 * W, HZ + 60]])}" fill="none" stroke="#8d969e" stroke-width="5"/>
        <path d="${P([[cx - .3 * W, H], [cx + .3 * W, H], [cx + .1 * W, 720], [cx - .1 * W, 720]])}" fill="#dfe3e6"/>
        <path d="M${f1(cx - .1 * W)} 720H${f1(cx + .1 * W)}" stroke="#9aa2a9" stroke-width="4"/>
        <path d="M${f1(-.2 * W)} 820L${f1(cx - .012 * W)} ${HZ + 30}M${f1(1.2 * W)} 820L${f1(cx + .012 * W)} ${HZ + 30}" stroke="#bfc5ca" stroke-width="3"/>
        <path d="M${f1(-.2 * W)} 900L${f1(cx - .015 * W)} ${HZ + 40}M${f1(1.2 * W)} 900L${f1(cx + .015 * W)} ${HZ + 40}" stroke="#bfc5ca" stroke-width="3"/>
        <path d="M${f1(cx - .03 * W)} ${HZ + 56}Q${f1(cx)} ${HZ + 18} ${f1(cx + .03 * W)} ${HZ + 56}" fill="none" stroke="#c9ced2" stroke-width="5"/>`;
      if (sail) {
        s += `<path d="M${f1(cx - .03 * W)} -10L${f1(cx - .015 * W)} 740" stroke="#c9ced3" stroke-width="16"/><path d="M${f1(cx - .03 * W)} -10L${f1(cx - .015 * W)} 740" stroke="#fff" stroke-opacity=".5" stroke-width="4" transform="translate(-4 0)"/>
          <path d="M${f1(cx - .025 * W)} 40L${f1(cx)} ${HZ + 50}" stroke="#555" stroke-width="2.5"/>
          <path d="M${f1(cx - .025 * W)} 60L${f1(-.1 * W)} 860M${f1(cx - .025 * W)} 60L${f1(1.1 * W)} 860" stroke="#666" stroke-width="2.5"/>
          <path d="M${f1(cx - .022 * W)} 70L${f1(cx + .004 * W)} ${HZ + 46}L${f1(cx + .3 * W)} ${HZ + 160}Z" fill="#f7f7f2" fill-opacity=".9" stroke="#c8c8bd" stroke-width="3"/>
          <path d="M${f1(cx + .004 * W)} ${HZ + 46}L${f1(cx + .3 * W)} ${HZ + 160}" stroke="#9c9c90" stroke-width="3"/>`;
      } else {
        s += `<path d="M-10 560Q${f1(cx)} 470 ${W + 10} 560" fill="none" stroke="#2a2e32" stroke-width="16"/><path d="M-10 560Q${f1(cx)} 470 ${W + 10} 560V600Q${f1(cx)} 515 -10 600Z" fill="#7aa9c4" fill-opacity=".12"/>`;
      }
    } else if (view === "aft") {
      s += wake(W, 760, .32) + `<path d="${P([[-.1 * W, H], [1.1 * W, H], [cx + .25 * W, 760], [cx - .25 * W, 760]])}" fill="#eef1f3"/>
        <path d="M${f1(cx - .3 * W)} 760Q${f1(cx)} 690 ${f1(cx + .3 * W)} 760" fill="none" stroke="#c9ced3" stroke-width="10"/>`;
    } else {
      s += `<path d="M-10 800H${W + 10}V${H}H-10Z" fill="#eef1f3"/><path d="M-10 800H${W + 10}" stroke="#8d969e" stroke-width="6"/>
        <path d="M-10 640H${W + 10}M-10 720H${W + 10}" stroke="#bfc5ca" stroke-width="4"/>` +
        [.15, .5, .85].map((k) => `<path d="M${f1(k * W)} 800V630" stroke="#c9ced3" stroke-width="9"/>`).join("");
    }
    s += `<rect width="${W}" height="${H}" fill="url(#cpVig)"/>`;
    let live = "", front = "";
    if (view === "forward") {
      // Wheel with the compass in front of it
      const r = Math.min(.2 * W, 260);
      s += shipWheel(cx, H + r * .35, r, 12, "#b7bdc3");
      const cr = 52, ccx = cx, ccy = H - r * .55;
      s += `<circle cx="${f1(ccx)}" cy="${f1(ccy)}" r="${cr + 12}" fill="url(#cpBlack)"/>`;
      let card = "";
      for (let a = 0; a < 360; a += 10) { const rad = a * Math.PI / 180, r1 = cr * (a % 30 ? .84 : .76); card += `M${f1(ccx + Math.sin(rad) * cr * .94)} ${f1(ccy - Math.cos(rad) * cr * .94)}L${f1(ccx + Math.sin(rad) * r1)} ${f1(ccy - Math.cos(rad) * r1)}`; }
      live = `<circle cx="${f1(ccx)}" cy="${f1(ccy)}" r="${cr}" fill="#0b0d10"/><g data-cp-rose data-cx="${f1(ccx)}" data-cy="${f1(ccy)}"><path d="${card}" stroke="#fff" stroke-width="2"/>` +
        ["N", "E", "S", "W"].map((t, i) => `<text x="${f1(ccx)}" y="${f1(ccy - cr * .45)}" font-size="16" fill="#fff" text-anchor="middle" transform="rotate(${i * 90} ${f1(ccx)} ${f1(ccy)})">${t}</text>`).join("") +
        `</g><path d="M${f1(ccx)} ${f1(ccy - cr)}v16" stroke="#e53935" stroke-width="4"/>`;
    }
    return { frame: s, live, front, holes: "" };
  }

  function vesselSvg(kind, sub, view, W) {
    if (kind === "yacht" || kind === "motorboat") return yachtView(sub, W, view);
    if (view === "forward") return bridgeFront(sub, W, kind);
    return bridgeSide(sub, W, kind, view === "aft");
  }

  // ---------- public: draw ----------
  function svg(kind, view, widthPx, heightPx, sub) {
    if (!kind || view === "down") return { frame: "", live: "", front: "" };
    const W = Math.max(500, Math.round(H * (widthPx / Math.max(1, heightPx))));
    const side = view === "left" || view === "right";
    uid = 0;
    let pal = PAL[kind] || SHIP_PAL[kind] || (kind === "turboSingle" ? TP : GA);
    if (kind === "heli" || kind === "fighter" || kind === "glider" || kind === "balloon" || kind === "uav") pal = PAL.regional;
    let r = null;
    if (SHIP_PAL[kind]) r = vesselSvg(kind, sub, view, W);
    else if (PAL[kind]) r = side ? deckSide(kind, W) : deckFront(kind, W);
    else if (kind === "lightHigh" || kind === "lightLow" || kind === "turboSingle") r = side ? lightSide(kind, W) : lightFront(kind, W);
    else if (kind === "heli") r = side ? heliSide(W) : heliFront(W);
    else if (kind === "fighter") r = side ? fighterSide(W, view) : fighterFront(W);
    else if (kind === "glider") r = side ? gliderSide(W) : gliderFront(W);
    else if (kind === "balloon") r = balloon(W, !side);
    else if (kind === "uav") r = droneCam(W);
    if (!r) return { frame: "", live: "", front: "" };
    const flip = view === "right" && kind !== "uav";
    const wrap = (body) => (flip ? `<g transform="translate(${W} 0) scale(-1 1)">${body}</g>` : body);
    const open = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" width="100%" height="100%" aria-hidden="true" font-family="system-ui,-apple-system,Segoe UI,sans-serif">`;
    // The live layer has its own copy of the window shapes, for the screen reflections in the glass.
    const liveDefs = `<defs><filter id="cpBlurL" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="22"/></filter>${r.holes ? `<clipPath id="cpGlassL"><path d="${r.holes}"/></clipPath>` : ""}</defs>`;
    return {
      frame: `${open}${defs(pal)}${wrap(r.frame)}</svg>`,
      live: r.live ? `${open}${liveDefs}${wrap(r.live)}</svg>` : "",
      // Controls in front of the screens (yokes, sticks); dimmed at night like the frame.
      front: r.front ? `${open}${defs(pal).replace(/ id="cp/g, ' id="cpF').replace(/url\(#cp/g, "url(#cpF")}${wrap(r.front.replace(/url\(#cp/g, "url(#cpF"))}</svg>` : ""
    };
  }

  // ---------- public: move the live parts ----------
  const fmtAlt = (v) => (v == null ? "—" : String(Math.round(v / 10) * 10));
  function live(rootEl, d) {
    if (!rootEl || !d) return;
    const hdg = d.hdg == null ? null : ((d.hdg % 360) + 360) % 360;
    const rotRate = Number(d.rot) || 0;
    const vals = { alt: d.alt, gs: d.gs, hdg, vs: d.vs, rudder: clamp(rotRate / 2, -35, 35) };
    const deg3 = (a) => (a == null ? "—" : String(Math.round(((a % 360) + 360) % 360) % 360).padStart(3, "0"));
    const txt = {
      alt: d.onGround ? "GND" : fmtAlt(d.alt),
      gs: d.gs == null ? "—" : String(Math.round(d.gs)),
      hdg: hdg == null ? "—" : String(Math.round(hdg) % 360).padStart(3, "0"),
      vs: d.vs == null ? "—" : `${d.vs > 0 ? "+" : ""}${Math.round(d.vs / 100) * 100}`,
      fcuSpd: d.gs == null ? "---" : String(Math.round(d.gs)),
      fcuHdg: hdg == null ? "---" : String(Math.round(hdg) % 360).padStart(3, "0"),
      fcuAlt: d.alt == null ? "-----" : String(Math.max(0, Math.round(d.alt / 1000) * 1000)).padStart(5, "0"),
      fcuVs: d.vs == null || Math.abs(d.vs) < 150 ? "-----" : `${d.vs > 0 ? "+" : "-"}${String(Math.round(Math.abs(d.vs) / 100)).padStart(2, "0")}00`,
      // ships
      sog1: d.gs == null ? "—" : Number(d.gs).toFixed(1), sog1kn: d.gs == null ? "—" : `${Number(d.gs).toFixed(1)} kn`,
      cog: deg3(d.cog), cogDeg: d.cog == null ? "—" : `${deg3(d.cog)}°`, hdgDeg: hdg == null ? "—" : `${deg3(hdg)}°`,
      rotTxt: `${rotRate > 0 ? "+" : ""}${Math.round(rotRate)}°/min`, rotShort: `${rotRate > 0 ? "+" : ""}${Math.round(rotRate)}`
    };
    rootEl.querySelectorAll("[data-cp-txt]").forEach((el) => { const v = txt[el.getAttribute("data-cp-txt")]; if (v != null && el.textContent !== v) el.textContent = v; });
    const bank = Number(d.bank) || 0, pitch = Number(d.pitch) || 0;
    const rot = (el, deg, extra = "") => {
      // Keep turning the short way round (359° → 1° is +2°, not -358°).
      if (Number.isFinite(el._cpA)) deg = el._cpA + ((((deg - el._cpA) % 360) + 540) % 360) - 180;
      el._cpA = deg;
      el.style.transformOrigin = `${el.getAttribute("data-cx")}px ${el.getAttribute("data-cy")}px`;
      el.style.transform = `rotate(${deg.toFixed(1)}deg)${extra}`;
    };
    rootEl.querySelectorAll("[data-cp-att]").forEach((el) => rot(el, -bank, ` translateY(${(pitch * (Number(el.getAttribute("data-k")) || 0)).toFixed(1)}px)`));
    rootEl.querySelectorAll("[data-cp-bank]").forEach((el) => rot(el, clamp(bank, -40, 40)));
    if (hdg != null) rootEl.querySelectorAll("[data-cp-rose]").forEach((el) => rot(el, -hdg));
    rootEl.querySelectorAll("[data-cp-needle]").forEach((el) => {
      const v = vals[el.getAttribute("data-cp-needle")];
      if (v == null) return;
      const a = Number(el.getAttribute("data-a0")) + v * Number(el.getAttribute("data-scale"));
      rot(el, clamp(a, Number(el.getAttribute("data-min")), Number(el.getAttribute("data-max"))));
    });
    // Moving tapes: labels show the nearest round numbers, the tape slides between them.
    rootEl.querySelectorAll("[data-cp-tape]").forEach((g) => {
      const v = vals[g.getAttribute("data-cp-tape")];
      if (v == null) return;
      const step = Number(g.getAttribute("data-step")), k = Number(g.getAttribute("data-k")), div = Number(g.getAttribute("data-div")) || 1, pad = Number(g.getAttribute("data-pad")) || 0;
      const base = Math.round(v / step) * step;
      g.querySelectorAll("text[data-i]").forEach((t) => {
        const n = base + Number(t.getAttribute("data-i")) * step;
        const s = n < 0 ? "" : String(Math.round(n / div)).padStart(pad, "0");
        if (t.textContent !== s) t.textContent = s;
      });
      g.style.transform = `translateY(${((v - base) * k).toFixed(1)}px)`;
    });
    rootEl.querySelectorAll("[data-cp-tapeh]").forEach((g) => {
      if (hdg == null) return;
      const step = Number(g.getAttribute("data-step")), k = Number(g.getAttribute("data-k"));
      const base = Math.round(hdg / step) * step;
      g.querySelectorAll("text[data-i]").forEach((t) => {
        const n = (((base + Number(t.getAttribute("data-i")) * step) % 360) + 360) % 360;
        const s = step >= 10 ? String(n / 10).padStart(2, "0") : String(n).padStart(3, "0");
        if (t.textContent !== s) t.textContent = s;
      });
      g.style.transform = `translateX(${(-(hdg - base) * k).toFixed(1)}px)`;
    });
  }

  window.HOSAC_Cockpit = { classify, svg, live };
})();
