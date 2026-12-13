/* Horizon — cockpit frames for the "view from the aircraft" (Forward / Left / Right).
 *
 * The satellite view is the world; this draws the inside of the aircraft over it, with the glass
 * left clear so the world shows through. The frame is picked from the aircraft's type:
 *   airbus · boeing · regional jet · bizjet · military transport · twin turboprop ·
 *   single turboprop · light aircraft (high wing / low wing) · helicopter · fast jet (with a live HUD) ·
 *   glider · balloon basket · drone (camera feed)
 * Left / Right are the cockpit side windows, with what you'd see out of them for that type
 * (a Cessna's wing strut, a Piper's wing, an ATR's propeller, a helicopter's skid...).
 *
 * The SVG is drawn for the pane's real width and height (height is always 1000 units), so round
 * gauges stay round. Elements marked data-acv-hud / data-acv-att are updated live by aircraft-view.js.
 *
 * Used by aircraft-view.js:  HOSAC_Cockpit.classify(ac) → { kind, label }
 *                            HOSAC_Cockpit.svg(kind, view, widthPx, heightPx) → "<svg…>" or ""
 */
(function () {
  "use strict";

  const H = 1000;

  // ---------- which cockpit ----------
  const HIGH_WING = /^(C1[2-9]\d|C2[0-1]\d|C20[5-8]|C177|C210|T206|T210|P210|PA18|PA22|J3|HUSK|GA8|BN2\w?|KODI|SAVG|CTSW|C42|CH7A|P68\w?|SC7|DHC2|DHC3|BEAV|AUS\d|PA20|C170|C180|C185|C195|ATR|AT4\d|AT7\d|DH8\w|DHC6|DHC7|L410|D328|SH36|SH33|F27|F50|AN2\d|AN3\d|C212|CN35|C295|ULAC|EV97X)$/;
  const SINGLE_TURBOPROP = /^(PC12|TBM\d|KODI|M600|PA46T|P46T|EPIC|C208|C20T|PC6T?|AT8T|AT5T|GA8T|TUCA|PC21|PC9|T6)$/;
  const MIL_TRANSPORT = /^(A400|C130|C30J|C17|C5M?|AN12|AN22|AN124|A124|IL76|KC390|C2|E3TF|E3CF|K35R|KC35|VOYG|A332M?|P8|E7|C27J|CN35|C295)$/;

  function classify(ac) {
    const t = String((ac && ac.t) || "").trim().toUpperCase();
    const desc = String((ac && ac.desc) || "").trim();
    const shape = typeof window.HOSAC_aircraftShape === "function" ? window.HOSAC_aircraftShape(ac) : "airliner";
    const mil = typeof ac === "object" && ac && typeof ac.dbFlags === "number" && (ac.dbFlags & 1) === 1;
    const name = desc || t;
    const out = (kind, family) => ({ kind, label: [t, family].filter(Boolean).join(" · ") || family, name });

    if (shape === "uav") return out("uav", "drone camera");
    if (shape === "heli") return out("heli", "helicopter");
    if (shape === "balloon") return out("balloon", "balloon basket");
    if (shape === "glider") return out("glider", "glider");
    if (shape === "mil") return SINGLE_TURBOPROP.test(t) ? out("fighter", "trainer") : out("fighter", "fast jet");
    if ((mil || shape === "quad") && MIL_TRANSPORT.test(t)) return out("transport", "military transport");
    if (shape === "light") return HIGH_WING.test(t) ? out("lightHigh", "light aircraft") : out("lightLow", "light aircraft");
    if (shape === "turboprop") {
      if (SINGLE_TURBOPROP.test(t)) return out("turboSingle", "single turboprop");
      return out("turboTwin", "turboprop");
    }
    if (shape === "bizjet") return out("bizjet", "business jet");
    if (/^(A3\d\w|A2\d\w|A3ST|BCS\d)$/.test(t)) return out("airbus", "Airbus flight deck");
    if (/^(B7\d\w|B3\dM|B37M|B38M|B39M|B3XM|BLCF|B52)$/.test(t)) return out("boeing", "Boeing flight deck");
    if (shape === "quad") return out("transport", "flight deck");
    if (/^(E1\d\d|E2\d\d|E7\d|E75\w|E90|E95|E19\d|E29\d|CRJ\d|CRJX|RJ\d\d|RJ1H|B46\d|F70|F100|SU95|AJ27|C919|BCS\d)$/.test(t)) return out("regional", "regional jet");
    if (/^(GLID)$/.test(t)) return out("glider", "glider");
    if (!t) return out("regional", "flight deck");
    return out("regional", "flight deck");
  }

  // ---------- small SVG helpers ----------
  const f1 = (n) => Math.round(n * 10) / 10;
  const P = (pts) => "M" + pts.map((p) => `${f1(p[0])} ${f1(p[1])}`).join("L") + "Z";
  const mir = (W, pts) => pts.map((p) => [W - p[0], p[1]]);

  function defs(pal) {
    return `<defs>
      <linearGradient id="cpFrame" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${pal.ceil || pal.frame}"/><stop offset=".55" stop-color="${pal.frame}"/><stop offset="1" stop-color="${pal.frameLow || pal.frame}"/></linearGradient>
      <linearGradient id="cpSheen" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#fff" stop-opacity=".10"/><stop offset=".35" stop-color="#fff" stop-opacity="0"/>
        <stop offset=".62" stop-color="#fff" stop-opacity=".05"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
      <linearGradient id="cpGlare" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${pal.glare}"/><stop offset="1" stop-color="${pal.glareLow || pal.glare}"/></linearGradient>
      <linearGradient id="cpPanel" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${pal.panel}"/><stop offset="1" stop-color="${pal.panelLow || pal.panel}"/></linearGradient>
      <linearGradient id="cpWing" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#c9ced3"/><stop offset=".6" stop-color="#eef1f4"/><stop offset="1" stop-color="#dfe3e7"/></linearGradient>
      <radialGradient id="cpProp" cx=".5" cy=".5" r=".5">
        <stop offset="0" stop-color="#0b0d10" stop-opacity=".02"/><stop offset=".8" stop-color="#0b0d10" stop-opacity=".05"/>
        <stop offset=".94" stop-color="#0b0d10" stop-opacity=".13"/><stop offset="1" stop-color="#0b0d10" stop-opacity="0"/></radialGradient>
      <pattern id="cpSw" width="26" height="22" patternUnits="userSpaceOnUse">
        <rect x="4" y="5" width="12" height="7" rx="1.5" fill="#000" fill-opacity=".35"/><circle cx="20" cy="8" r="2.2" fill="#fff" fill-opacity=".35"/></pattern>
      <pattern id="cpWicker" width="34" height="18" patternUnits="userSpaceOnUse">
        <rect width="34" height="18" fill="#8a6537"/><path d="M0 9h34M8 0v18M25 0v18" stroke="#5e4222" stroke-width="2.4"/>
        <path d="M0 4h34M0 14h34" stroke="#a37c46" stroke-width="1.4"/></pattern>
    </defs>`;
  }

  // A full-screen frame with the given windows cut out of it, plus a rubber seal and glass sheen.
  function frameWithWindows(W, wins, fill = "url(#cpFrame)") {
    const holes = wins.map(P).join("");
    return `<path d="M0 0H${W}V${H}H0Z${holes}" fill="${fill}" fill-rule="evenodd"/>
      <path d="${holes}" fill="url(#cpSheen)"/>
      <path d="${holes}" fill="none" stroke="#0a0c0e" stroke-opacity=".75" stroke-width="9" stroke-linejoin="round"/>`;
  }

  // ---------- instruments ----------
  // Attitude display: blue sky / brown ground, rotated live with the bank (data-acv-att).
  function attitude(x, y, w, h, round) {
    const cx = x + w / 2, cy = y + h / 2, r = Math.max(w, h);
    const clip = `cpc${Math.round(x)}_${Math.round(y)}`;
    const shape = round ? `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(w / 2)}"/>` : `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="6"/>`;
    return `<clipPath id="${clip}">${shape}</clipPath>
      <g clip-path="url(#${clip})"><g data-acv-att data-cx="${f1(cx)}" data-cy="${f1(cy)}">
        <rect x="${f1(cx - r)}" y="${f1(cy - r)}" width="${f1(2 * r)}" height="${f1(r)}" fill="#3477c4"/>
        <rect x="${f1(cx - r)}" y="${f1(cy)}" width="${f1(2 * r)}" height="${f1(r)}" fill="#8a5a2c"/>
        <path d="M${f1(cx - r)} ${f1(cy)}H${f1(cx + r)}" stroke="#fff" stroke-width="2.5"/>
        <path d="M${f1(cx - w * .12)} ${f1(cy - h * .12)}h${f1(w * .24)}M${f1(cx - w * .08)} ${f1(cy + h * .12)}h${f1(w * .16)}" stroke="#fff" stroke-width="2"/>
      </g></g>
      <path d="M${f1(cx - w * .3)} ${f1(cy)}h${f1(w * .18)}l${f1(w * .04)} ${f1(h * .06)}M${f1(cx + w * .3)} ${f1(cy)}h${f1(-w * .18)}l${f1(-w * .04)} ${f1(h * .06)}" stroke="#f5c518" stroke-width="5" fill="none" stroke-linecap="round"/>
      <rect x="${f1(cx - 4)}" y="${f1(cy - 4)}" width="8" height="8" fill="#f5c518"/>`;
  }
  function screen(kind, x, y, w, h) {
    const bez = `<rect x="${f1(x - 7)}" y="${f1(y - 7)}" width="${f1(w + 14)}" height="${f1(h + 14)}" rx="9" fill="#141618"/>
      <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="4" fill="#05070a"/>`;
    if (kind === "pfd") return bez + attitude(x + w * .14, y + h * .1, w * .72, h * .55, false)
      + `<rect x="${f1(x + 4)}" y="${f1(y + h * .1)}" width="${f1(w * .1)}" height="${f1(h * .55)}" fill="#3a4048"/><rect x="${f1(x + w * .88)}" y="${f1(y + h * .1)}" width="${f1(w * .1)}" height="${f1(h * .55)}" fill="#3a4048"/>`;
    if (kind === "nd") {
      const cx = x + w / 2, cy = y + h * .95, r = Math.min(w * .42, h * .8);
      return bez + `<path d="M${f1(cx - r)} ${f1(cy)}A${f1(r)} ${f1(r)} 0 0 1 ${f1(cx + r)} ${f1(cy)}" fill="none" stroke="#e8edf2" stroke-width="2"/>
        <path d="M${f1(cx)} ${f1(cy)}L${f1(cx + w * .08)} ${f1(y + h * .35)}L${f1(cx + w * .02)} ${f1(y + h * .12)}" fill="none" stroke="#e040e0" stroke-width="3"/>
        <path d="M${f1(cx - 9)} ${f1(cy - 4)}l9 -16l9 16z" fill="#f5c518"/>
        <circle cx="${f1(cx - w * .22)}" cy="${f1(y + h * .4)}" r="4" fill="#42e3ff"/><circle cx="${f1(cx + w * .25)}" cy="${f1(y + h * .55)}" r="4" fill="#42e3ff"/>`;
    }
    if (kind === "eng") {
      const g = (gx) => `<path d="M${f1(gx - w * .13)} ${f1(y + h * .38)}A${f1(w * .13)} ${f1(w * .13)} 0 1 1 ${f1(gx + w * .13)} ${f1(y + h * .38)}" fill="none" stroke="#e8edf2" stroke-width="2.5"/>
        <path d="M${f1(gx)} ${f1(y + h * .38)}l${f1(w * .09)} ${f1(-w * .07)}" stroke="#39e07a" stroke-width="3.5"/>`;
      return bez + g(x + w * .3) + g(x + w * .7)
        + [0, 1, 2].map((i) => `<rect x="${f1(x + w * .15)}" y="${f1(y + h * (.58 + i * .1))}" width="${f1(w * (.5 - i * .1))}" height="5" fill="#39e07a" fill-opacity=".85"/>`).join("");
    }
    return bez;
  }
  function gauge(cx, cy, r, att) {
    if (att) return `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r + 6)}" fill="#101214"/>` + attitude(cx - r, cy - r, 2 * r, 2 * r, true);
    return `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r + 6)}" fill="#101214"/><circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}" fill="#050607"/>
      <circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * .82)}" fill="none" stroke="#e8edf2" stroke-width="2" stroke-dasharray="3 9"/>
      <path d="M${f1(cx)} ${f1(cy)}l${f1(r * .55)} ${f1(-r * .45)}" stroke="#fff" stroke-width="3.5" stroke-linecap="round"/>`;
  }
  function yoke(x, y, color = "#1c1d1f") {
    return `<g fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round">
      <path d="M${f1(x)} ${H}V${f1(y + 40)}" stroke-width="44"/>
      <path d="M${f1(x - 120)} ${f1(y - 25)}V${f1(y + 25)}Q${f1(x - 120)} ${f1(y + 45)} ${f1(x - 95)} ${f1(y + 45)}H${f1(x + 95)}Q${f1(x + 120)} ${f1(y + 45)} ${f1(x + 120)} ${f1(y + 25)}V${f1(y - 25)}" stroke-width="30"/>
      <path d="M${f1(x - 120)} ${f1(y - 25)}V${f1(y + 20)}M${f1(x + 120)} ${f1(y - 25)}V${f1(y + 20)}" stroke="#fff" stroke-opacity=".12" stroke-width="6" transform="translate(-7 0)"/></g>
      <rect x="${f1(x - 26)}" y="${f1(y + 32)}" width="52" height="26" rx="5" fill="#2c2e31"/>`;
  }
  function stick(x, y) {
    return `<path d="M${f1(x)} ${H}V${f1(y + 30)}" stroke="#151617" stroke-width="22" stroke-linecap="round"/>
      <rect x="${f1(x - 20)}" y="${f1(y - 30)}" width="40" height="76" rx="18" fill="#1d1e20"/><circle cx="${f1(x + 4)}" cy="${f1(y - 16)}" r="6" fill="#b3261e"/>`;
  }

  // ---------- airliner-style flight decks ----------
  const PAL = {
    airbus:    { ceil: "#4b5763", frame: "#64727f", frameLow: "#55626e", glare: "#2b3238", glareLow: "#1f2428", panel: "#5c6976", panelLow: "#4a5560", mcp: "#7c8895", lip: "#1d2226", yokes: false, eyebrow: false },
    boeing:    { ceil: "#4c4946", frame: "#625e5a", frameLow: "#55514d", glare: "#2e2b28", glareLow: "#221f1d", panel: "#5a5652", panelLow: "#4b4744", mcp: "#787470", lip: "#1d1b19", yokes: true, eyebrow: false },
    regional:  { ceil: "#474d53", frame: "#5d646b", frameLow: "#50565c", glare: "#2a2e32", glareLow: "#1f2225", panel: "#565d64", panelLow: "#484e54", mcp: "#737a82", lip: "#1c1f22", yokes: true, eyebrow: false },
    transport: { ceil: "#3f443a", frame: "#565d4f", frameLow: "#4b5145", glare: "#25291f", glareLow: "#1b1e17", panel: "#4d5446", panelLow: "#41473b", mcp: "#646b5c", lip: "#181b14", yokes: true, eyebrow: true, chin: true },
    bizjet:    { ceil: "#2f2925", frame: "#3d3530", frameLow: "#352e29", glare: "#1e1a17", glareLow: "#16120f", panel: "#2f2a26", panelLow: "#262220", mcp: "#4a423b", lip: "#120f0d", yokes: true, eyebrow: false, leather: "#7c6853" },
    turboTwin: { ceil: "#454b50", frame: "#596066", frameLow: "#4c5257", glare: "#272b2f", glareLow: "#1d2023", panel: "#50575d", panelLow: "#434a4f", mcp: "#6b7279", lip: "#1a1d20", yokes: true, eyebrow: false }
  };
  const DECK = {
    airbus:    { T: 165, Ts: 135, G: 705, Gs: 672, ob: .30, ot: .345, cp: 20, cpt: 14, p2: 58, screens: ["pfd", "nd", "eng", "nd", "pfd"] },
    boeing:    { T: 190, Ts: 160, G: 690, Gs: 650, ob: .27, ot: .31, cp: 27, cpt: 20, p2: 66, screens: ["pfd", "nd", "eng", "nd", "pfd"] },
    regional:  { T: 200, Ts: 172, G: 690, Gs: 655, ob: .26, ot: .30, cp: 26, cpt: 18, p2: 64, screens: ["pfd", "nd", "eng", "nd", "pfd"] },
    transport: { T: 215, Ts: 190, G: 670, Gs: 640, ob: .24, ot: .27, cp: 34, cpt: 26, p2: 74, screens: ["pfd", "nd", "eng", "nd", "pfd"] },
    bizjet:    { T: 215, Ts: 180, G: 700, Gs: 660, ob: .29, ot: .34, cp: 24, cpt: 16, p2: 70, screens: ["pfd", "nd", "eng", "pfd"] },
    turboTwin: { T: 205, Ts: 180, G: 690, Gs: 655, ob: .27, ot: .30, cp: 26, cpt: 20, p2: 66, screens: ["pfd", "nd", "nd", "pfd"] }
  };

  function deckFront(kind, W) {
    const pal = PAL[kind], d = DECK[kind], cx = W / 2;
    const dxb = d.ob * W, dxt = d.ot * W;
    const w1 = [[cx - d.cp, d.G], [cx - dxb, d.Gs], [cx - dxt, d.Ts], [cx - d.cpt, d.T]];
    const w2x = Math.max(cx - dxb - d.p2, 30);
    const w2 = [[w2x, d.Gs + 8], [0, d.Gs + 40], [0, d.Ts + 70], [Math.max(cx - dxt - d.p2 * 1.25, 10), d.Ts + 8]];
    const wins = [w1, mir(W, w1)];
    if (w2x > 60) wins.push(w2, mir(W, w2));
    if (pal.eyebrow) {
      const e = [[cx - 70, d.T - 32], [cx - dxt + 40, d.Ts - 30], [cx - dxt + 55, d.Ts - 92], [cx - 80, d.T - 95]];
      wins.push(e, mir(W, e));
    }
    if (pal.chin) {
      const c = [[cx - .40 * W, 990], [cx - .46 * W, 870], [cx - .36 * W, 860], [cx - .31 * W, 985]];
      if (cx - .46 * W > 10) wins.push(c, mir(W, c));
    }
    let s = frameWithWindows(W, wins);
    // Overhead panel
    s += `<path d="${P([[cx - .2 * W, 0], [cx + .2 * W, 0], [cx + .12 * W, d.T - 40], [cx - .12 * W, d.T - 40]])}" fill="${pal.frameLow}"/>
      <path d="${P([[cx - .2 * W, 0], [cx + .2 * W, 0], [cx + .12 * W, d.T - 40], [cx - .12 * W, d.T - 40]])}" fill="url(#cpSw)"/>`;
    // Glareshield: follows the bottom of the windows, then a dark lip, then the panel.
    const gt = (dy) => [[0, d.Gs + 46 + dy], [cx - dxb, d.Gs + 14 + dy], [cx, d.G + 14 + dy], [cx + dxb, d.Gs + 14 + dy], [W, d.Gs + 46 + dy]];
    const top = gt(0), bot = gt(78);
    s += `<path d="${P([...top, ...bot.reverse()])}" fill="url(#cpGlare)"/>`;
    const lipT = gt(78), lipB = gt(96);
    s += `<path d="${P([...lipT, ...lipB.reverse()])}" fill="${pal.lip}"/>`;
    const pt = gt(96);
    s += `<path d="${P([...pt, [W, H], [0, H]])}" fill="url(#cpPanel)"/>`;
    // Autopilot panel on the glareshield (Airbus FCU / Boeing MCP)
    const mw = Math.min(.44 * W, 720), my = d.G + 26;
    s += `<rect x="${f1(cx - mw / 2)}" y="${f1(my)}" width="${f1(mw)}" height="38" rx="5" fill="${pal.mcp}"/>`;
    for (let i = 0; i < 5; i++) {
      const x = cx - mw / 2 + mw * (0.08 + i * 0.21);
      s += `<rect x="${f1(x)}" y="${f1(my + 8)}" width="${f1(mw * .08)}" height="13" rx="2" fill="#0d0d0d"/><rect x="${f1(x + 3)}" y="${f1(my + 11)}" width="${f1(mw * .05)}" height="7" fill="#ffb21a" fill-opacity=".85"/>
        <circle cx="${f1(x + mw * .12)}" cy="${f1(my + 19)}" r="8" fill="#1a1a1a"/>`;
    }
    // Displays
    const n = d.screens.length, sw = Math.min(.13 * W, 200), gap = Math.min(.018 * W, 24);
    const total = n * sw + (n - 1) * gap, sy = d.G + 140;
    d.screens.forEach((k, i) => { s += screen(k, cx - total / 2 + i * (sw + gap), sy, sw, sw * .95); });
    if (pal.yokes) s += yoke(cx - .27 * W, 925) + yoke(cx + .27 * W, 925);
    if (pal.leather) s += `<path d="${P([[0, d.Gs + 120], [.07 * W, d.Gs + 110], [.05 * W, H], [0, H]])}" fill="${pal.leather}"/><path d="${P(mir(W, [[0, d.Gs + 120], [.07 * W, d.Gs + 110], [.05 * W, H], [0, H]]))}" fill="${pal.leather}"/>`;
    return s;
  }

  // Cockpit side window (drawn for the left; the right is the mirror). The nose is to the right.
  function deckSide(kind, W) {
    const pal = PAL[kind];
    let behind = "";
    if (kind === "turboTwin") {
      // Engine and propeller just behind the cockpit
      behind = `<path d="M${f1(.12 * W)} 470Q${f1(.20 * W)} 448 ${f1(.33 * W)} 452Q${f1(.38 * W)} 470 ${f1(.33 * W)} 500Q${f1(.20 * W)} 512 ${f1(.12 * W)} 500Z" fill="#b9bfc5"/>
        <ellipse cx="${f1(.34 * W)}" cy="478" rx="${f1(.075 * W)}" ry="300" fill="url(#cpProp)"/>
        <ellipse cx="${f1(.345 * W)}" cy="478" rx="10" ry="16" fill="#2a2d31"/>`;
    }
    const win = [[.10 * W, 660], [.09 * W, 205], [.70 * W, 165], [.79 * W, 625]];
    const shield = [[.87 * W, 615], [.84 * W, 150], [W, 105], [W, 650]];
    const wins = [win, shield];
    if (kind !== "bizjet") wins.push([[0, 630], [0, 250], [.035 * W, 245], [.04 * W, 625]]);
    let s = behind + frameWithWindows(W, wins);
    // Sill and side console
    s += `<path d="${P([[0, 720], [W, 690], [W, H], [0, H]])}" fill="url(#cpPanel)"/>
      <path d="${P([[0, 720], [W, 690], [W, 712], [0, 742]])}" fill="${pal.lip}"/>
      <rect x="${f1(.18 * W)}" y="790" width="${f1(.42 * W)}" height="70" rx="34" fill="${pal.leather || pal.glare}"/>`;
    if (kind === "airbus") s += `<rect x="${f1(.66 * W)}" y="820" width="38" height="92" rx="16" fill="#161718"/><path d="M${f1(.66 * W + 19)} 912v88" stroke="#161718" stroke-width="22"/>`;
    else s += `<circle cx="${f1(.7 * W)}" cy="880" r="42" fill="#1a1b1d"/><circle cx="${f1(.7 * W + 22)}" cy="866" r="9" fill="#3a3c3f"/>`;
    s += `<rect x="${f1(.40 * W)}" y="672" width="90" height="22" rx="6" fill="#1b1c1e"/>`; // window latch, on the frame
    return s;
  }

  // ---------- light aircraft ----------
  const GA = { frame: "#bdb6aa", ceil: "#a59e92", frameLow: "#9d968a", glare: "#2b2d2f", glareLow: "#202224", panel: "#3a3d40", panelLow: "#2f3234", lip: "#171819" };
  const TP = { frame: "#5f6469", ceil: "#4f5459", frameLow: "#4b5055", glare: "#222527", glareLow: "#1a1c1e", panel: "#3a3e42", panelLow: "#2f3236", lip: "#141618" };

  function lightFront(kind, W) {
    const cx = W / 2, high = kind === "lightHigh", turbo = kind === "turboSingle";
    const top = high ? 175 : 105;
    // Through the windscreen: the engine cowling and the propeller disc.
    const cowl = turbo ? "#2a2e33" : "#e9ebed";
    let s = `<path d="M${f1(cx - .34 * W)} 720Q${f1(cx)} ${turbo ? 470 : 500} ${f1(cx + .34 * W)} 720Z" fill="${cowl}"/>
      <path d="M${f1(cx - .34 * W)} 720Q${f1(cx)} ${turbo ? 470 : 500} ${f1(cx + .34 * W)} 720" fill="none" stroke="#000" stroke-opacity=".25" stroke-width="6"/>
      <ellipse cx="${f1(cx)}" cy="${turbo ? 470 : 500}" rx="${f1(Math.min(.34 * W, 520))}" ry="${turbo ? 300 : 250}" fill="url(#cpProp)"/>
      <path d="M${f1(cx - 30)} ${turbo ? 600 : 615}Q${f1(cx)} ${turbo ? 548 : 562} ${f1(cx + 30)} ${turbo ? 600 : 615}Z" fill="${turbo ? "#1c1f22" : "#c62828"}"/>`;
    const ws = [[.11 * W, 660], [.09 * W, top], [.91 * W, top], [.89 * W, 660]];
    const sw = [[0, 690], [0, top + 45], [.05 * W, top + 20], [.065 * W, 670]];
    s += frameWithWindows(W, [ws, sw, mir(W, sw)], "url(#cpFrame)");
    if (high) s += `<rect x="${f1(cx - 34)}" y="${top + 4}" width="68" height="44" rx="8" fill="#151617"/><rect x="${f1(cx - 22)}" y="${top + 14}" width="44" height="20" rx="4" fill="#e9e2c9"/><path d="M${f1(cx)} ${top + 14}v20" stroke="#111" stroke-width="2"/>`;
    s += `<path d="M0 690Q${f1(cx)} 640 ${W} 690V770Q${f1(cx)} 722 0 770Z" fill="url(#cpGlare)"/>
      <path d="M0 770Q${f1(cx)} 722 ${W} 770V${H}H0Z" fill="url(#cpPanel)"/>`;
    if (turbo) {
      const sw2 = Math.min(.2 * W, 300);
      s += screen("pfd", cx - sw2 - 30, 800, sw2, sw2 * .75) + screen("nd", cx + 30, 800, sw2, sw2 * .75);
    } else {
      const r = Math.min(.045 * W, 48), gx = cx - .30 * W;
      [[0, 0], [1, 0], [2, 0], [0, 1], [1, 1], [2, 1]].forEach(([i, j]) => { s += gauge(gx + i * (2 * r + 26), 840 + j * (2 * r + 24), r, i === 1 && j === 0); });
      for (let i = 0; i < 4; i++) s += `<rect x="${f1(cx + .08 * W)}" y="${800 + i * 46}" width="${f1(Math.min(.18 * W, 260))}" height="34" rx="4" fill="#101112"/><rect x="${f1(cx + .09 * W)}" y="${808 + i * 46}" width="${f1(Math.min(.07 * W, 100))}" height="16" fill="#3dff7a" fill-opacity=".55"/>`;
    }
    s += yoke(cx - .25 * W, 935) + yoke(cx + .25 * W, 935);
    return s;
  }

  function lightSide(kind, W) {
    let behind = "";
    if (kind === "lightHigh") {
      behind = `<path d="${P([[0, 0], [W, 0], [.60 * W, 70], [.40 * W, 74]])}" fill="url(#cpWing)"/>
        <path d="M${f1(.70 * W)} ${H}L${f1(.47 * W)} 40" stroke="#d7dbdf" stroke-width="30" stroke-linecap="round"/>
        <path d="M${f1(.70 * W)} ${H}L${f1(.47 * W)} 40" stroke="#000" stroke-opacity=".18" stroke-width="8" transform="translate(9 0)"/>`;
    } else if (kind === "lightLow") {
      behind = `<path d="${P([[.12 * W, H], [.98 * W, H], [.58 * W, 418], [.45 * W, 414]])}" fill="url(#cpWing)"/>
        <path d="M${f1(.98 * W)} ${H}L${f1(.58 * W)} 418" stroke="#b3261e" stroke-width="7"/>`;
    } else if (kind === "turboSingle") {
      behind = `<path d="${P([[.10 * W, H], [.90 * W, H], [.56 * W, 430], [.46 * W, 426]])}" fill="url(#cpWing)"/>`;
    }
    const top = kind === "lightHigh" ? 60 : 150;
    const win = [[.06 * W, 760], [.05 * W, top + 30], [.12 * W, top], [.90 * W, top - 10], [.97 * W, 770]];
    let s = behind + frameWithWindows(W, [win]);
    s += `<path d="${P([[0, 800], [W, 790], [W, H], [0, H]])}" fill="url(#cpPanel)"/><path d="${P([[0, 800], [W, 790], [W, 808], [0, 818]])}" fill="#171819"/>
      <rect x="${f1(.55 * W)}" y="860" width="${f1(.12 * W)}" height="26" rx="12" fill="#1b1c1e"/>`;
    return s;
  }

  // ---------- helicopter ----------
  function heliFront(W) {
    const cx = W / 2, col = "#1c2024";
    let s = `<path d="M0 0H${W}V60Q${f1(cx)} 120 0 60Z" fill="#23272b"/>
      <path d="M0 0H${f1(.085 * W)}L${f1(.045 * W)} ${H}H0Z" fill="${col}"/><path d="M${W} 0H${f1(W - .085 * W)}L${f1(W - .045 * W)} ${H}H${W}Z" fill="${col}"/>
      <path d="M${f1(cx - 13)} 80H${f1(cx + 13)}L${f1(cx + 18)} 600H${f1(cx - 18)}Z" fill="${col}"/>
      <path d="M${f1(.06 * W)} 690Q${f1(.25 * W)} 668 ${f1(cx - .17 * W)} 664" stroke="${col}" stroke-width="22" fill="none"/>
      <path d="M${f1(W - .06 * W)} 690Q${f1(W - .25 * W)} 668 ${f1(cx + .17 * W)} 664" stroke="${col}" stroke-width="22" fill="none"/>`;
    // Instrument pod, with the chin windows (glass) either side of it.
    const pw = Math.min(.40 * W, 640);
    s += `<path d="M${f1(cx - pw / 2)} ${H}L${f1(cx - pw / 2 + 30)} 610Q${f1(cx)} 570 ${f1(cx + pw / 2 - 30)} 610L${f1(cx + pw / 2)} ${H}Z" fill="#2a2f34"/>
      <path d="M${f1(cx - pw / 2 + 26)} 640Q${f1(cx)} 596 ${f1(cx + pw / 2 - 26)} 640" stroke="#121416" stroke-width="16" fill="none"/>`;
    const sw = Math.min(pw * .36, 210);
    s += screen("pfd", cx - sw - 14, 690, sw, sw * .8) + screen("nd", cx + 14, 690, sw, sw * .8);
    s += stick(cx - .26 * W, 860);
    return s;
  }
  function heliSide(W) {
    const col = "#1c2024";
    const up = [[.06 * W, 600], [.05 * W, 140], [.93 * W, 115], [.96 * W, 610]];
    const lo = [[.07 * W, 950], [.065 * W, 660], [.96 * W, 668], [.99 * W, 958]];
    const behind = `<path d="M0 885H${W}" stroke="#3b4046" stroke-width="22"/><path d="M${f1(.95 * W)} 885Q${W} 885 ${W} 840" stroke="#3b4046" stroke-width="22" fill="none"/>
      <path d="M${f1(.62 * W)} 668L${f1(.68 * W)} 885" stroke="#3b4046" stroke-width="26"/><path d="M0 885H${W}" stroke="#fff" stroke-opacity=".15" stroke-width="5" transform="translate(0 -6)"/>`;
    return behind + frameWithWindows(W, [up, lo], col) + `<rect x="${f1(.40 * W)}" y="620" width="${f1(.1 * W)}" height="26" rx="8" fill="#0e1012"/>`;
  }

  // ---------- fast jet ----------
  function fighterFront(W) {
    const cx = W / 2, col = "#353b42", g = "#7dff9e";
    let s = `<path d="M${f1(.18 * W)} 690L${f1(.04 * W)} 0H${f1(.09 * W)}L${f1(.225 * W)} 690Z" fill="${col}"/>
      <path d="M${f1(W - .18 * W)} 690L${f1(W - .04 * W)} 0H${f1(W - .09 * W)}L${f1(W - .225 * W)} 690Z" fill="${col}"/>
      <path d="M0 720Q${f1(cx)} 600 ${W} 720V${H}H0Z" fill="#1b1e22"/>
      <path d="M0 790Q${f1(cx)} 680 ${W} 790V${H}H0Z" fill="#2d3238"/>`;
    // HUD: glass, frame and live numbers
    const hw = Math.min(.20 * W, 300);
    s += `<path d="M${f1(cx - hw)} 650L${f1(cx - hw * .82)} 360H${f1(cx + hw * .82)}L${f1(cx + hw)} 650Z" fill="#8cffb0" fill-opacity=".05" stroke="#9aa5ad" stroke-opacity=".55" stroke-width="5"/>
      <rect x="${f1(cx - hw * 1.05)}" y="650" width="${f1(hw * 2.1)}" height="60" rx="8" fill="#111316"/>
      <g fill="none" stroke="${g}" stroke-width="3" stroke-opacity=".9">
        <path d="M${f1(cx - 40)} 500l18 0l11 14l11 -14l11 14l11 -14l18 0"/>
        <circle cx="${f1(cx)}" cy="540" r="12"/><path d="M${f1(cx - 34)} 540h22M${f1(cx + 12)} 540h22M${f1(cx)} 528v-14"/>
        <path d="M${f1(cx - 120)} 440h70M${f1(cx + 50)} 440h70M${f1(cx - 120)} 610h70M${f1(cx + 50)} 610h70" stroke-dasharray="14 8"/>
        <rect x="${f1(cx - hw * .78)}" y="508" width="84" height="38"/><rect x="${f1(cx + hw * .78 - 100)}" y="508" width="100" height="38"/>
      </g>
      <g fill="${g}" fill-opacity=".95" font-family="ui-monospace,Menlo,Consolas,monospace" font-weight="700" font-size="28" text-anchor="middle">
        <text x="${f1(cx)}" y="404" data-acv-hud="hdg">—</text>
        <text x="${f1(cx - hw * .78 + 42)}" y="537" data-acv-hud="gs">—</text>
        <text x="${f1(cx + hw * .78 - 50)}" y="537" data-acv-hud="alt">—</text>
      </g>`;
    const sw = Math.min(.15 * W, 230);
    s += screen("pfd", cx - sw * 1.6, 820, sw, sw * .8) + screen("nd", cx - sw / 2, 830, sw, sw * .8) + screen("eng", cx + sw * .6, 820, sw, sw * .8);
    s += stick(cx, 930);
    return s;
  }
  function fighterSide(W) {
    return `<path d="M${f1(.86 * W)} 800Q${f1(.82 * W)} 300 ${f1(.70 * W)} 0H${f1(.76 * W)}Q${f1(.88 * W)} 300 ${f1(.92 * W)} 800Z" fill="#353b42"/>
      <path d="M0 780H${W}V${H}H0Z" fill="#23272c"/><path d="M0 780H${W}V800H0Z" fill="#14171a"/>
      <rect x="${f1(.30 * W)}" y="850" width="${f1(.40 * W)}" height="150" rx="10" fill="#2f353b"/>
      <rect x="${f1(.44 * W)}" y="820" width="70" height="120" rx="24" fill="#16181b"/><rect x="${f1(.44 * W + 14)}" y="836" width="16" height="22" rx="4" fill="#9b2a22"/>`;
  }

  // ---------- glider, balloon, drone ----------
  function gliderFront(W) {
    const cx = W / 2;
    return `<path d="M0 ${H}L${f1(.06 * W)} 0" stroke="#d9dde1" stroke-opacity=".35" stroke-width="18"/><path d="M${W} ${H}L${f1(W - .06 * W)} 0" stroke="#d9dde1" stroke-opacity=".35" stroke-width="18"/>
      <path d="M${f1(cx)} 300c6 18 -6 34 2 52s-4 32 4 50" stroke="#e53935" stroke-width="5" fill="none" stroke-linecap="round"/>
      <rect x="${f1(cx - 9)}" y="292" width="18" height="12" rx="2" fill="#f5f5f5" fill-opacity=".8"/>
      <path d="M${f1(cx - .26 * W)} ${H}Q${f1(cx - .24 * W)} 770 ${f1(cx)} 760Q${f1(cx + .24 * W)} 770 ${f1(cx + .26 * W)} ${H}Z" fill="#2b2e31"/>
      ${gauge(cx - .12 * W, 860, Math.min(.04 * W, 44))}${gauge(cx, 845, Math.min(.04 * W, 44))}${gauge(cx + .12 * W, 860, Math.min(.04 * W, 44))}
      ${stick(cx, 950)}`;
  }
  function gliderSide(W) {
    return `<path d="${P([[.04 * W, H], [.40 * W, H], [.49 * W, 236], [.475 * W, 238]])}" fill="url(#cpWing)"/>
      <path d="M0 820H${W}V${H}H0Z" fill="#e3e6e9"/><path d="M0 820H${W}V836H0Z" fill="#9aa1a8"/>`;
  }
  function balloon(W, front) {
    const cx = W / 2;
    let s = `<path d="M${f1(.08 * W)} 820L${f1(.30 * W)} 0M${f1(.92 * W)} 820L${f1(.70 * W)} 0" stroke="#2a2a2a" stroke-width="7"/>
      <path d="M0 830H${W}V${H}H0Z" fill="url(#cpWicker)"/>
      <rect x="0" y="800" width="${W}" height="48" rx="22" fill="#5b3a1d"/><rect x="0" y="806" width="${W}" height="10" fill="#fff" fill-opacity=".08"/>`;
    if (front) s += `<rect x="${f1(cx - 150)}" y="0" width="300" height="70" rx="10" fill="#3a3d40"/><rect x="${f1(cx - 120)}" y="62" width="240" height="22" rx="8" fill="#2a2c2e"/>
      <ellipse cx="${f1(cx)}" cy="95" rx="70" ry="22" fill="#ff9a2a" fill-opacity=".35"/>`;
    return s;
  }
  function droneCam(W) {
    const c = "#e8f5ff", L = 60, m = 40;
    const corner = (x, y, sx, sy) => `<path d="M${f1(x)} ${f1(y + sy * L)}V${f1(y)}H${f1(x + sx * L)}" stroke="${c}" stroke-width="5" fill="none"/>`;
    const cx = W / 2;
    return corner(m, m + 40, 1, 1) + corner(W - m, m + 40, -1, 1) + corner(m, H - m - 40, 1, -1) + corner(W - m, H - m - 40, -1, -1)
      + `<path d="M${f1(cx - 60)} 500h40M${f1(cx + 20)} 500h40M${f1(cx)} 440v40M${f1(cx)} 520v40" stroke="${c}" stroke-width="3"/>
      <circle cx="${f1(m + 22)}" cy="${m + 82}" r="9" fill="#ef4444"/>
      <text x="${f1(m + 40)}" y="${m + 92}" fill="${c}" font-family="ui-monospace,Menlo,Consolas,monospace" font-weight="700" font-size="28">REC · CAMERA</text>`;
  }

  // ---------- public ----------
  function svg(kind, view, widthPx, heightPx) {
    if (!kind || view === "down") return "";
    const W = Math.max(500, Math.round(H * (widthPx / Math.max(1, heightPx))));
    const side = view === "left" || view === "right";
    let pal = PAL[kind] || (kind === "turboSingle" ? TP : GA);
    if (kind === "heli" || kind === "fighter" || kind === "glider" || kind === "balloon" || kind === "uav") pal = PAL.regional;
    let body = "";
    if (PAL[kind]) body = side ? deckSide(kind, W) : deckFront(kind, W);
    else if (kind === "lightHigh" || kind === "lightLow" || kind === "turboSingle") body = side ? lightSide(kind, W) : lightFront(kind, W);
    else if (kind === "heli") body = side ? heliSide(W) : heliFront(W);
    else if (kind === "fighter") body = side ? fighterSide(W) : fighterFront(W);
    else if (kind === "glider") body = side ? gliderSide(W) : gliderFront(W);
    else if (kind === "balloon") body = balloon(W, !side);
    else if (kind === "uav") body = droneCam(W);
    if (!body) return "";
    if (view === "right" && kind !== "uav") body = `<g transform="translate(${W} 0) scale(-1 1)">${body}</g>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" width="100%" height="100%" aria-hidden="true">${defs(pal)}${body}</svg>`;
  }

  window.HOSAC_Cockpit = { classify, svg };
})();
