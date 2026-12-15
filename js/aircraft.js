(function () {
    "use strict";

    const WORKER_URL = "https://aircraft.andrew-froggatt01.workers.dev";
    // Every 5 s: the map glides aircraft along between fixes, so this looks as smooth as 3.5 s did,
    // and it keeps HOSAC under adsb.lol's rate limit (the Worker caches each circle for 4 s).
    const AIRCRAFT_REFRESH_MS = 5000;
    // Map zoom steps: snap to quarter levels, +/− buttons move half a level, mouse wheel needs more scrolling per level.
    const FINE_ZOOM = { snap: 0.25, delta: 0.5, wheelPx: 120 };
    const WORKER_TIMEOUT_MS = 6500;

    const MILES_PER_NM = 1.15078;
    const KM_PER_MILE = 1.60934;
    const EARTH_RADIUS_MI = 3958.8;
    const DEFAULT_RADIUS_KM = 105;

    const OSM_TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
    // Map tiles, plus the aircraft data sources' licences (adsb.lol: ODbL; FlyItalyADSB: CC BY-SA 4.0).
    const OSM_ATTRIBUTION = '&copy; OpenStreetMap contributors · Aircraft: <a href="https://adsb.lol" target="_blank" rel="noopener">adsb.lol</a> (ODbL), <a href="https://flyitalyadsb.com" target="_blank" rel="noopener">FlyItalyADSB</a> (CC BY-SA 4.0)';

    const SNAPSHOT_KEY = "hosac_aircraft_snapshot_v1";
    const SNAPSHOT_MAX_AGE_MS = 120 * 1000;
    const SNAPSHOT_MAX_DISTANCE_M = 2500;
    const SNAPSHOT_SAVE_EVERY_MS = 8000;

    const MAX_TRACK_POINTS = 180;
    const INCIDENT_SEARCH_NM = [20, 40, 65, 95, 130, 175];

    const FIX_BLEND_TAU_MS = 3500;
    const TURN_SMOOTH_FACTOR = 0.25;
    const MIN_GLIDE_SPEED_KTS = 25;

    const EMERGENCY_SQUAWK_MAP = {
        "7700": "General Emergency",
        "7600": "Radio / Comms Failure",
        "7500": "Unlawful Interference",
        "7400": "UAV Lost Link"
    };

    const AIRLINE_PREFIX_MAP = {
        BAW: "British Airways",
        EZY: "easyJet",
        RYR: "Ryanair",
        VIR: "Virgin Atlantic",
        EXS: "Jet2",
        TOM: "TUI Airways",
        AFR: "Air France",
        KLM: "KLM",
        DLH: "Lufthansa",
        SWR: "Swiss",
        AAL: "American Airlines",
        UAL: "United Airlines",
        DAL: "Delta Air Lines",
        UAE: "Emirates",
        QTR: "Qatar Airways",
        THY: "Turkish Airlines",
        EIN: "Aer Lingus",
        LOG: "Loganair",
        BEE: "Flybe",
        AUR: "Aurigny",
        WZZ: "Wizz Air",
        NOZ: "Norwegian",
        SAS: "SAS"
    };

    let aircraftMap = null;
    let homeMarker = null;
    let aircraftRadiusCircle = null;

    const aircraftMarkers = new Map();
    const aircraftMetaCache = new Map();
    const aircraftAnimations = new Map();
    const aircraftHeadingState = new Map();
    const aircraftHistory = new Map();
    const activeIncidents = new Map();
    const incidentLog = [];
    const acxPrevDistMap = new Map();

    const adsbdbCache = new Map();
    const adsbdbPending = new Map();
    const photoCache = new Map();
    const photoPending = new Map();
    const routeCache = new Map();
    const routePending = new Map();
    const acxBoardPrefetchQueued = new Set();
    const avioAirportCoordCache = new Map();

    let activeFilter = "all";
    let currentAircraftRadiusKm = DEFAULT_RADIUS_KM;
    let currentAircraftRadius = DEFAULT_RADIUS_KM / KM_PER_MILE;
    let loadingAircraft = false;
    // Feed snapshot time ("now", ms) of the last dataset applied, and the circle it was for.
    // The worker answers from its caches, so a reply can repeat or even predate what's already
    // on screen; applying it would pull every aircraft back and then jump it forward again.
    let lastFeedNowMs = 0;
    let lastFeedAreaKey = "";
    let refreshTimer = null;

    let selectedIncidentId = null;
    let incidentTrackLine = null;
    let incidentStartMarker = null;
    let incidentEndMarker = null;

    let acxTrackedId = null;
    let acxTrackedName = "";
    let acxTrackedSeen = 0;
    let acxTrackLanded = false;    // tracked aircraft has touched down: trail frozen, LANDED shown
    let acxTrackLandedAt = 0;
    let acxTrackTimer = null;
    let acxTrail = [];
    let acxTrailLine = null;
    let acxTrailCasing = null;
    const acxHistory = new Map();      // id -> [[lat, lon, t], ...] observed positions (feeds the breadcrumb)
    let acxTrackMap = null;
    let acxTrackMarker = null;
    let acxTrackTrailGroup = null;
    let acxTrackHome = null;
    let acxTrackHomeRing = null;
    let acxTrackProj = null;
    let acxTrackZoom = 11;
    let acxTrackLastDraw = 0;
    let acxTrackLastMove = 0;
    let acxTrackIconSig = "";
    const ACX_NO_SIGNAL_MS = 30 * 1000;
    let acxLastPanTime = 0;
    let acxTrackBar = null;

    let acxOpenId = null;
    let acxClockTimer = null;
    let acxState = {
        photo: null,
        route: undefined,
        photoDone: false,
        routeDone: false,
        lastAc: null
    };

    let avioModalEl = null;
    let avioActiveId = null;
    let avioActiveRoute = null;
    let avioPhotoFor = null;
    let avioOpenedFromBoard = false;
    let avioMap = null;
    let acxPopupState = null; // map quick-look popup: { id, el, popup }
    let avioLayerGroup = null;
    let closestViewerActive = false;

    // Avioframe live-flight state
    let avioTrail = [];
    let avioOrigPt = null;
    let avioDestPt = null;
    let avioOrigPts = [];
    let avioPlaneMarker = null;
    let avioSolidLine = null;
    let avioDottedLine = null;
    let avioRenderToken = 0;
    let avioFitMode = 0; // 0 = not fitted, 1 = aircraft only, 2 = full route
    let avioLastLineUpdate = 0;
    let avioOutOfRange = false;
    let avioLastMeta = null;
    let avioLastPos = null;
    let avioHeading = 0;

    let rafId = null;
    let lastRafTime = 0;

    function acxEsc(val) {
        return String(val == null ? "" : val)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    // Legacy element ids -> ids used by the V2 index.html stat cards (both are written if present).
    const TEXT_ID_ALIASES = {
        "ac-total": "card-ac-count",
        "ac-military": "card-ac-mil",
        "ac-uav": "card-ac-uav",
        "ac-emergency": "card-ac-emg",
        "ac-last-refresh": "card-ac-refresh"
    };

    function setText(id, val) {
        if (val == null) return;
        const targets = [id];
        if (TEXT_ID_ALIASES[id]) targets.push(TEXT_ID_ALIASES[id]);
        targets.forEach((tid) => {
            const el = document.getElementById(tid);
            if (el) el.textContent = String(val);
        });
    }

    function normalizeDeg(deg) {
        const n = Number(deg);
        if (!Number.isFinite(n)) return 0;
        return ((n % 360) + 360) % 360;
    }

    function shortestAngleDiff(fromDeg, toDeg) {
        return ((normalizeDeg(toDeg) - normalizeDeg(fromDeg) + 540) % 360) - 180;
    }

    function getSafeCoords() {
        const loc = window.currentLocation;
        if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lon))) {
            return {
                lat: Number(loc.lat),
                lon: Number(loc.lon),
                name: String(loc.name || window.currentLocationName || "Local")
            };
        }
        const lat = Number(window.currentLat);
        const lon = Number(window.currentLon);
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
            return {
                lat,
                lon,
                name: String(window.currentLocationName || "Local")
            };
        }
        return { lat: 51.725, lon: -2.533, name: "Lydney" };
    }

    function getSafeRadiusKm() {
        const candidates = [
            window.HOSAC_V2 && window.HOSAC_V2.aircraftTrackingRadiusKm,
            window.aircraftTrackingRadiusKm,
            currentAircraftRadiusKm,
            DEFAULT_RADIUS_KM
        ];
        for (const c of candidates) {
            const n = Number(c);
            if (Number.isFinite(n) && n > 0) return n;
        }
        return DEFAULT_RADIUS_KM;
    }

    function getSafeRadiusMiles() {
        return getSafeRadiusKm() / KM_PER_MILE;
    }

    function reportAircraftHealth(status, detail) {
        if (window.HOSAC_V2 && typeof window.HOSAC_V2.updateFeedHealth === "function") {
            window.HOSAC_V2.updateFeedHealth("aircraft", status, detail);
        }
    }

    function syncAircraftTelemetryCards({ source = "ADS-B Worker", status = "Live", refreshedAt = "" } = {}) {
        setText("ac-source", source);
        setText("ac-status", status);
        setText("card-ac-source", status && status !== "Live" ? `${source} · ${status}` : source);
        if (refreshedAt) {
            setText("ac-last-refresh", refreshedAt);
            setText("ac-updated", refreshedAt);
        }
    }

    function projectDeadReckonedFix(anim, nowMs) {
        const dtSec = Math.max(0, (nowMs - anim.fixReceivedAt) / 1000);
        const speedKts = Number(anim.gsKts);
        const trackDeg = Number(anim.trackDeg);

        if (!Number.isFinite(speedKts) || speedKts < MIN_GLIDE_SPEED_KTS || !Number.isFinite(trackDeg) || dtSec <= 0) {
            return { lat: anim.fixLat, lon: anim.fixLon };
        }

        const speedMps = speedKts * 0.514444;
        const distMeters = Math.min(speedMps * dtSec, 25000);
        const radBrng = (normalizeDeg(trackDeg) * Math.PI) / 180;
        const lat1 = (anim.fixLat * Math.PI) / 180;
        const lon1 = (anim.fixLon * Math.PI) / 180;
        const angDist = distMeters / 6371000;

        const lat2 = Math.asin(
            Math.sin(lat1) * Math.cos(angDist) +
            Math.cos(lat1) * Math.sin(angDist) * Math.cos(radBrng)
        );
        const lon2 = lon1 + Math.atan2(
            Math.sin(radBrng) * Math.sin(angDist) * Math.cos(lat1),
            Math.cos(angDist) - Math.sin(lat1) * Math.sin(lat2)
        );

        return {
            lat: (lat2 * 180) / Math.PI,
            lon: (lon2 * 180) / Math.PI
        };
    }

    function scheduleAircraftGlide(id, marker, lat, lon, trackDeg, gsKts, fixAgeSec) {
        if (!marker) return;
        const now = performance.now();
        const existingAnim = aircraftAnimations.get(id);

        // Same position as the fix we're already gliding from: the feed hasn't heard this
        // aircraft again yet. Keep projecting from the original fix time instead of restarting
        // the clock, which would drag the aircraft back to where it was seconds ago.
        if (existingAnim && existingAnim.marker === marker &&
            Math.abs(existingAnim.fixLat - lat) < 1e-7 && Math.abs(existingAnim.fixLon - lon) < 1e-7) {
            return;
        }

        // seen_pos: how many seconds old this position already was when the feed sent it.
        const ageMs = Number.isFinite(Number(fixAgeSec)) ? Math.min(30, Math.max(0, Number(fixAgeSec))) * 1000 : 0;
        const currentLatLng = marker.getLatLng ? marker.getLatLng() : { lat, lon };
        const startLat = Number.isFinite(Number(currentLatLng.lat)) ? Number(currentLatLng.lat) : lat;
        const startLon = Number.isFinite(Number(currentLatLng.lng)) ? Number(currentLatLng.lng) : lon;

        const existing = aircraftAnimations.get(id);
        const nextTrack = Number.isFinite(Number(trackDeg))
            ? normalizeDeg(trackDeg)
            : (existing ? existing.trackDeg : 0);
        const nextGs = Number.isFinite(Number(gsKts))
            ? Number(gsKts)
            : (existing ? existing.gsKts : 0);

        aircraftAnimations.set(id, {
            id,
            marker,
            curLat: startLat,
            curLon: startLon,
            fixLat: lat,
            fixLon: lon,
            fixReceivedAt: now - ageMs,
            trackDeg: nextTrack,
            gsKts: nextGs
        });

        ensureAnimationLoop();
    }

    function stepAircraftAnimations(nowMs) {
        const dtMs = Math.min(100, Math.max(0, nowMs - (lastRafTime || nowMs)));
        lastRafTime = nowMs;
        const blendAlpha = dtMs > 0 ? 1 - Math.exp(-dtMs / FIX_BLEND_TAU_MS) : 0;

        aircraftAnimations.forEach((anim, id) => {
            if (!anim || !anim.marker) {
                aircraftAnimations.delete(id);
                return;
            }

            const targetFix = projectDeadReckonedFix(anim, nowMs);
            anim.curLat += (targetFix.lat - anim.curLat) * blendAlpha;
            anim.curLon += (targetFix.lon - anim.curLon) * blendAlpha;

            const dLat = targetFix.lat - anim.curLat;
            const dLon = targetFix.lon - anim.curLon;
            if (Math.abs(dLat) < 1e-7 && Math.abs(dLon) < 1e-7) {
                anim.curLat = targetFix.lat;
                anim.curLon = targetFix.lon;
            }

            try {
                anim.marker.setLatLng([anim.curLat, anim.curLon]);
            } catch (_) {}

            let drawHeading;
            if (Number.isFinite(anim.trackDeg)) {
                const prevHeading = aircraftHeadingState.has(id) ? aircraftHeadingState.get(id) : anim.trackDeg;
                const diff = shortestAngleDiff(prevHeading, anim.trackDeg);
                const nextHeading = Math.abs(diff) < 0.25
                    ? anim.trackDeg
                    : normalizeDeg(prevHeading + diff * TURN_SMOOTH_FACTOR);

                aircraftHeadingState.set(id, nextHeading);
                drawHeading = nextHeading;

                const el = anim.marker.getElement && anim.marker.getElement();
                const rotTarget = el && (el.querySelector("[data-ac-rot]") || el.firstElementChild);
                if (rotTarget) {
                    rotTarget.style.transform = `rotate(${nextHeading}deg)`;
                }
            }

            if (id === avioActiveId) {
                updateAvioframeLive(anim.curLat, anim.curLon, drawHeading);
            }

            if (id === acxTrackedId) {
                acxFollow(id, anim.curLat, anim.curLon);
                // In-between (smoothing) points only while the signal is fresh, so a signal gap
                // isn't filled with a guessed, dead-reckoned path. Real fixes are always recorded.
                if (Date.now() - acxTrackedSeen < ACX_NO_SIGNAL_MS) {
                    acxAppendBreadcrumb(anim.curLat, anim.curLon, true);
                }
            }
        });

        if (aircraftAnimations.size > 0) {
            rafId = requestAnimationFrame(stepAircraftAnimations);
        } else {
            rafId = null;
        }
    }

    function ensureAnimationLoop() {
        if (!rafId) {
            lastRafTime = performance.now();
            rafId = requestAnimationFrame(stepAircraftAnimations);
        }
    }
    /* ------------------------------------------------------------------
       Aircraft Classification, Icons, Routes, Photos & Follow Mode
       ------------------------------------------------------------------ */

    function getAircraftId(ac, lat, lon) {
        if (ac && ac.hex) return String(ac.hex).trim().toUpperCase();
        if (ac && ac.r) return String(ac.r).trim().toUpperCase();
        if (ac && ac.flight && String(ac.flight).trim()) return String(ac.flight).trim().toUpperCase();
        const fLat = Number.isFinite(Number(lat)) ? Number(lat).toFixed(3) : "0.000";
        const fLon = Number.isFinite(Number(lon)) ? Number(lon).toFixed(3) : "0.000";
        return `AC-${fLat}-${fLon}`;
    }

    function isEmergency(ac) {
        if (!ac) return false;
        const sq = String(ac.squawk ?? "").trim();
        return Object.prototype.hasOwnProperty.call(EMERGENCY_SQUAWK_MAP, sq);
    }

    function getEmergencyDescription(squawk) {
        return EMERGENCY_SQUAWK_MAP[String(squawk ?? "").trim()] || "";
    }

    function getEmergencyService(ac) {
        if (!ac) return "";
        const cs = String(ac.flight || "").trim().toUpperCase();
        const op = String(ac.ownOp || "").toUpperCase();
        const desc = String(ac.desc || "").toUpperCase();
        // UK special-purpose squawks catch emergency flights whose callsign doesn't give them away:
        // 0020 air ambulance (HEMS), 0023 search and rescue in progress, 0032 and 0041-0061 police air support.
        const sq = String(ac.squawk ?? "").trim();
        if (sq === "0020") return "AIR AMB";
        if (sq === "0023") return "SAR";
        if (sq === "0032" || (/^00[4-6]\d$/.test(sq) && Number(sq) >= 41 && Number(sq) <= 61)) return "POLICE";
        if (/^(HLE|LNX|HELIMED|AIRAMB)/.test(cs) || /HELI ?MED|AIR AMBULANCE|CHARITY/.test(op)) {
            return "AIR AMB";
        }
        if (/^(POLICE|NPAS)|^POL\d/.test(cs) || /POLICE|CONSTABULARY|NPAS/.test(op)) {
            return "POLICE";
        }
        if (/^(SRG|RESCUE)|^CG\d/.test(cs) || /COAST ?GUARD|SEARCH AND RESCUE/.test(op) || /\bSAR\b/.test(desc)) {
            return "SAR";
        }
        return "";
    }

    function isMilitary(ac) {
        if (!ac) return false;
        if (ac.mil === true) return true;
        if (typeof ac.dbFlags === "number" && (ac.dbFlags & 1) === 1) return true;
        const cs = String(ac.flight || "").trim().toUpperCase();
        const op = String(ac.ownOp || "").toUpperCase();
        if (/^(RRR|RFR|RAF|CNV|NATO|USAF|GAF|FAF|IAM)/.test(cs)) return true;
        if (/ROYAL AIR FORCE|ROYAL NAVY|ARMY AIR|USAF|AIR FORCE|DEFENCE|MOD\b/.test(op)) return true;
        return false;
    }

    function isUAV(ac) {
        if (!ac) return false;
        const cat = String(ac.category || "").trim().toUpperCase();
        const typeCode = String(ac.t || "").trim().toUpperCase();
        const desc = String(ac.desc || "").toUpperCase();
        const cs = String(ac.flight || "").trim().toUpperCase();
        // ADS-B emitter category B6 = UAV / drone (A7 is rotorcraft, handled by isHelicopter)
        if (cat === "B6") return true;
        if (/^(MQ9|MQ1|RQ4|Q9|UAV|UAS|DRONE)/.test(typeCode)) return true;
        if (/\b(UAV|UAS|DRONE|REAPER|PREDATOR|GLOBAL HAWK)\b/.test(desc)) return true;
        if (/^DRONE|^UAV/.test(cs)) return true;
        return false;
    }

    function isHelicopter(ac) {
        if (!ac) return false;
        const cat = String(ac.category || "").trim().toUpperCase();
        const typeCode = String(ac.t || "").trim().toUpperCase();
        const desc = String(ac.desc || "").toUpperCase();
        if (cat === "A7") return true;
        if (/HELICOPTER|ROTORCRAFT|GYROCOPTER/.test(desc)) return true;
        if (/^(EC\d\d|AS\d\d|A109|A119|A139|A169|A189|AW\d+|B06|B407|B412|B429|R22|R44|R66|S76|S92|S61|H60|H47|H64|H125|H130|H135|H145|H160|EH10|CH47|AH64|MI8|MI17|GAZL|SCOUT|WASP|LYNX|WILD|MRLN|PUMA|NH90|APCH)/.test(typeCode)) return true;
        return false;
    }

    function getAircraftKind(ac) {
        if (isUAV(ac)) return "uav";
        if (isHelicopter(ac)) return "heli";
        if (isMilitary(ac)) return "mil";
        return "airliner";
    }
    window.isUAV = isUAV;
    window.HOSAC_aircraftShape = (ac) => getAircraftShape(ac); // used by the cockpit view (aircraft-cockpit.js)

    function acMatchesFilter(ac, filterKey = activeFilter) {
        const key = String(filterKey || "all").toLowerCase();
        if (key === "all") return true;
        if (key === "military" || key === "mil") return isMilitary(ac);
        if (key === "uav" || key === "drone") return isUAV(ac);
        if (key === "emergency" || key === "emg") return isEmergency(ac) || Boolean(getEmergencyService(ac));
        if (key === "civil" || key === "commercial") return !isMilitary(ac) && !isUAV(ac);
        return true;
    }

    function getIconSignature(ac) {
        const emg = isEmergency(ac);
        const svc = getEmergencyService(ac);
        const kind = getAircraftKind(ac);
        const gnd = ac && ac.alt_baro === "ground";
        return `${emg ? "E" : "0"}:${svc}:${kind}:${isMilitary(ac) ? "M" : "C"}:${getAircraftShape(ac)}:${getAircraftIconSize(ac)}:${gnd ? "G" : "A"}`;
    }

    /* ------------------------------------------------------------------
       Silhouette + size by aircraft type.
       Colour still comes from role (getAircraftKind); shape and size come
       from the ADS-B emitter category and the ICAO type code.
       ------------------------------------------------------------------ */

    // ICAO type-code patterns (matched against ac.t, upper-case).
    const TYPE_SUPER = /^(A388|A38\d|A124|A225|AN22|C5M?|C5)$/;
    const TYPE_QUAD = /^(A38\d|A34\d|B74\d|B74[A-Z]|BLCF|A124|A225|AN22|IL76|IL62|C17|C5M?|A400|C130|C30J|K35R|K35E|KC35|B52|E3TF|E3CF|E6|P3|B461|B462|B463|RJ70|RJ85|RJ1H|DC8\d?|VC10|NIM)$/;
    const TYPE_HEAVY = /^(A30\d|A30B|A310|A33\d|A34\d|A35\d|A35K|B74\d|B74[A-Z]|BLCF|B76\d|B77\d|B77[A-Z]|B78\d|B78X|MD11|DC10|L101|IL76|IL96|C17|A400|KC10|K35R|KC35|E3TF|E3CF|B52|VOYG|A3ST|BLCF)$/;
    const TYPE_BIZJET = /^(C25[A-C]|C25M|C500|C501|C510|C525|C526|C550|C551|C55B|C560|C56X|C650|C680|C68A|C700|C750|CL30|CL35|CL60|CL64|GL5T|GL6T|GL7T|GLEX|GLF\d|G150|G280|GALX|ASTR|F2TH|F900|FA10|FA20|FA50|FA7X|FA8X|FA6X|E50P|E55P|E545|E550|E35L|LJ\d\d|H25[A-C]|HA4T|PC24|HDJT|SF50|PRM1|BE40|EA50|C25|LEG\d)$/;
    const TYPE_TURBOPROP = /^(DH8[A-D]|AT4\d|AT7\d|ATP|SF34|SB20|D328|JS31|JS32|JS41|B190|BE20|BE30|BE9L|BE9T|B350|PC12|TBM\d|DHC6|DHC7|L410|AN24|AN26|AN28|AN30|AN32|F27|F50|SW4|SW3|P180|E110|E120|SH33|SH36|C212|CN35|C295|SC7|PAY\d|MU2|KODI|P68T|EPIC|M600|PA46T|AT8T|AT5T)$/;
    const TYPE_LIGHT = /^(C1[0-9]{2}|C2[0-9]{2}|C3[0-9]{2}|C4[0-9]{2}|P28[A-Z]|PA\d\d|P32R|P46T?|PA46|SR2\d|S22T|DA\d\d|DV20|BE\d\d|M20[A-Z]|AA5|AA1|RV\d+|TB\d+|TOBA|CRUZ|DR40|DR\d+|ROBI|R200|R300|EV97|EUPA|C42|CTSW|SIRA|SAVG|GA8|BN2[A-Z]?|AC11|AC14|P68|LA4|J3|PA18|PA22|CH7A|CP\d+|PITS|EXTR|E300|YK\d\d|ULAC|PIVI|SLG2|FDCT|BDOG|HUSK|AT3|TECN|G115|DIMO|SF25)$/;
    const TYPE_GLIDER = /^(GLID|ASK\d+|AS\d\d|ASW\d+|ASG\d+|ASH\d+|DG\d+|LS\d+|DUOD|DISC|VENT|NIMB|ARCP|PUCH|JANU|GROB|G103|G109|PIK\d+|STD\w*|SZD\w*)$/;
    const TYPE_BALLOON = /^(BALL|BALN|AIRSHIP|SHIP)$/;
    const TYPE_FIGHTER = /^(EUFI|TYPH|F35|F15\w*|F16|F18\w*|FA18|F22|TORN|HAWK|T6|TEX2|A10|M2KC|RFAL|GRIF|JAS39|SB39|MIR2|SU\d\d|MG\d\d|T38|L39|AJET|HUNT|JAGR|F5|T50|M346|PC21|PC9|TUCA|G120|TUTR)$/;
    const TYPE_HEAVY_HELI = /^(H47|CH47|S92|EH10|MRLN|PUMA|NH90|H60|S70|UH60|MH60|S61|SH3|H53|CH53|AW01|MI8|MI17|MI26|H225|EC25|AS32|H215)$/;

    function getAircraftShape(ac) {
        if (!ac) return "airliner";
        const kind = getAircraftKind(ac);
        if (kind === "uav") return "uav";
        if (kind === "heli") return "heli";

        const cat = String(ac.category || "").trim().toUpperCase();
        const t = String(ac.t || "").trim().toUpperCase();

        if (cat === "B2" || TYPE_BALLOON.test(t)) return "balloon";
        if (cat === "B1" || TYPE_GLIDER.test(t)) return "glider";

        // Military: fast jets use the fighter shape; transports/tankers use their real silhouette.
        if (kind === "mil") {
            if (TYPE_FIGHTER.test(t) || cat === "A6") return "mil";
            if (TYPE_QUAD.test(t)) return "quad";
            if (TYPE_TURBOPROP.test(t)) return "turboprop";
            if (TYPE_BIZJET.test(t)) return "bizjet";
            if (TYPE_HEAVY.test(t) || /^(A3\d\d|B7\d\d|B73\d|A32\d|A31\d|A2\d\w|P8|E7)/.test(t)) return "airliner";
            if (TYPE_LIGHT.test(t)) return "light";
            return "mil";
        }

        if (TYPE_QUAD.test(t)) return "quad";
        if (TYPE_BIZJET.test(t)) return "bizjet";
        if (TYPE_TURBOPROP.test(t)) return "turboprop";
        if (TYPE_LIGHT.test(t)) return "light";
        if (TYPE_FIGHTER.test(t)) return "mil";

        // No type match: fall back on the emitter category.
        if (cat === "A1" || cat === "B4") return "light";
        if (cat === "A6") return "bizjet";
        return "airliner";
    }

    // Icon size in px, by weight class.
    function getAircraftIconSize(ac) {
        if (!ac) return 28;
        const shape = getAircraftShape(ac);
        const cat = String(ac.category || "").trim().toUpperCase();
        const t = String(ac.t || "").trim().toUpperCase();

        if (shape === "heli") return TYPE_HEAVY_HELI.test(t) ? 30 : 26;
        if (shape === "uav") return /^(MQ9|RQ4|Q9|MQ4|WK45|HRON)/.test(t) ? 26 : 20;
        if (shape === "balloon") return 20;
        if (shape === "glider") return 22;

        if (TYPE_SUPER.test(t)) return 38;
        if (TYPE_HEAVY.test(t)) return 34;

        const byCat = { A1: 18, B4: 18, A2: 22, A3: 28, A4: 30, A5: 34, A6: 24 };
        if (byCat[cat]) return byCat[cat];

        const byShape = { light: 18, turboprop: 22, bizjet: 22, mil: 24, quad: 34, airliner: 28 };
        return byShape[shape] || 28;
    }

    // Top-down silhouettes, all drawn pointing north in a 64x64 box.
    const AIRCRAFT_SHAPES = {
        // High-wing single prop (Cessna/Piper style)
        light: `<path d="M30 10h4l1 10h22v7H35l-1 20h8v6H22v-6h8l-1-20H7v-7h22z"/><rect x="31" y="6.5" width="2" height="4" rx="1"/><rect x="25" y="5.4" width="14" height="2.2" rx="1.1"/>`,
        // Straight-wing twin turboprop (Dash 8 / ATR / King Air)
        turboprop: `<path d="M32 4c2 0 3.2 2.4 3.2 6V22H58v6H35.2V48l8 3v5H20.8v-5l8-3V28H6v-6h22.8V10c0-3.6 1.2-6 3.2-6z"/><rect x="15" y="15" width="5.5" height="17" rx="2.6"/><rect x="43.5" y="15" width="5.5" height="17" rx="2.6"/><rect x="11.5" y="13.2" width="12.5" height="1.9" rx=".95"/><rect x="40" y="13.2" width="12.5" height="1.9" rx=".95"/>`,
        // Swept wing, rear-mounted engines, T-tail (Citation / Gulfstream / Learjet)
        bizjet: `<path d="M32 4c1.6 0 2.5 2.4 2.5 6V22L55 34v3.5L34.5 32V50l8 4v3.5L32 56l-10.5 1.5V54l8-4V32L9 37.5V34l20.5-12V10c0-3.6.9-6 2.5-6z"/><rect x="35.3" y="37" width="5" height="10" rx="2.5"/><rect x="23.7" y="37" width="5" height="10" rx="2.5"/>`,
        // Four-engine widebody / transport (747 / A380 / A340 / C-17 / A400M)
        quad: `<path d="M32 2c2.2 0 3.6 2.8 3.6 6.5V22L60 38v5L35.6 35.5V50l7 4.5v4L32 56.5l-10.6 2v-4l7-4.5V35.5L4 43v-5l24.4-16V8.5C28.4 4.8 29.8 2 32 2z"/><rect x="41.5" y="24" width="3.6" height="9" rx="1.8"/><rect x="50.5" y="30" width="3.6" height="9" rx="1.8"/><rect x="18.9" y="24" width="3.6" height="9" rx="1.8"/><rect x="9.9" y="30" width="3.6" height="9" rx="1.8"/>`,
        // Long, thin straight wings, T-tail
        glider: `<path d="M31 6h2l1 14h26v3.5H34L33.4 52H41v3.5H23V52h7.6L30 23.5H4V20h26z"/>`,
        // Top-down balloon envelope (rotationally symmetric, so heading rotation is invisible)
        balloon: `<circle cx="32" cy="32" r="21"/><g fill="none" stroke-width="1.6" stroke-opacity=".75"><circle cx="32" cy="32" r="13"/><path d="M32 11v42M11 32h42M17.2 17.2l29.6 29.6M46.8 17.2L17.2 46.8"/></g><circle cx="32" cy="32" r="4.5" fill="#0f172a" stroke-width="1.2"/>`,
        airliner: `<path d="M32 3c1.9 0 3.2 2.6 3.2 6v14.6l22.3 13.5v5.4L35.2 36.8v14.4l6.2 4.6v4.2L32 57.2l-9.4 2.8v-4.2l6.2-4.6V36.8L6.5 42.5v-5.4l22.3-13.5V9c0-3.4 1.3-6 3.2-6z"/>`,
        mil: `<path d="M32 2l4.6 19.5L58 43.5v6.5l-21.6-5.2L35 58l-3 -2-3 2-1.4-13.2L6 50v-6.5l21.4-22z"/>`,
        uav: `<path d="M32 4c1.4 0 2 2 2 5v10L60 26v4L34 30v18l10 8v3l-12-3-12 3v-3l10-8V30L4 30v-4l26-7V9c0-3 .6-5 2-5z"/>`,
        heli: `<path d="M30 35L34 35L33.5 55.5L30.5 55.5Z"/><path d="M25 51.8L39 51.8L38.2 55.8L25.8 55.8Z"/><rect x="35.2" y="50.6" width="2.6" height="8.6" rx="1.3"/><path d="M32 7C38.4 7 41.2 12.5 41.2 19L41.2 28C41.2 33.4 38.4 37.4 35.6 39L28.4 39C25.6 37.4 22.8 33.4 22.8 28L22.8 19C22.8 12.5 25.6 7 32 7Z"/><path d="M32 9.6C35.8 9.6 38 12.8 38.3 17.6L25.7 17.6C26 12.8 28.2 9.6 32 9.6Z" fill="#ffffff" fill-opacity=".65" stroke="none"/><circle cx="32" cy="23" r="21.5" fill-opacity=".16" stroke-width="1.4" stroke-opacity=".8"/><g class="hosac-rotor" fill="#f1f5f9"><rect x="10" y="21.4" width="44" height="3.2" rx="1.6"/><rect x="10" y="21.4" width="44" height="3.2" rx="1.6" transform="rotate(90 32 23)"/></g><circle cx="32" cy="23" r="3.6" fill="#0f172a" stroke-width="1.2"/>`
    };

    function aircraftSvg(shapeKey, fill, size, outline) {
        const shape = AIRCRAFT_SHAPES[shapeKey] || AIRCRAFT_SHAPES.airliner;
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}" style="display:block;overflow:visible" aria-hidden="true">` +
            `<g fill="${fill}" stroke="${outline || "#0f172a"}" stroke-width="2.6" stroke-linejoin="round" paint-order="stroke">${shape}</g></svg>`;
    }

    function ensureAircraftIconStyles() {
        if (document.getElementById("hosac-ac-icon-styles")) return;
        const style = document.createElement("style");
        style.id = "hosac-ac-icon-styles";
        // !important resets so no page-level CSS can turn the markers back into dots / boxes.
        style.textContent = `
            .leaflet-marker-icon.hosac-ac-icon,
            .leaflet-marker-icon.avio-plane-pin {
                background: transparent !important;
                border: 0 !important;
                border-radius: 0 !important;
                box-shadow: none !important;
                overflow: visible !important;
            }
            .hosac-ac-icon { cursor: pointer; }
            .hosac-ac-icon .hosac-ac-rot,
            .avio-plane-pin .avio-plane-rot {
                width: 100%;
                height: 100%;
                display: block;
                transform-origin: 50% 50%;
                will-change: transform;
            }
            .hosac-ac-icon .hosac-ac-rot { filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.7)); }
            .avio-plane-pin .avio-plane-rot { filter: drop-shadow(0 1px 3px rgba(0, 0, 0, 0.5)); }
            .hosac-ac-icon svg, .avio-plane-pin svg { width: 100%; height: 100%; }
            .hosac-rotor { transform-origin: 32px 23px; animation: hosac-rotor-spin 0.45s linear infinite; }
            .hosac-ac-gnd .hosac-rotor { animation: none; }
            @keyframes hosac-rotor-spin { to { transform: rotate(360deg); } }
            .hosac-ac-gnd { opacity: 0.6; }
            .hosac-ac-emg::before {
                content: "";
                position: absolute;
                inset: -6px;
                border-radius: 50%;
                border: 2px solid #ef4444;
                pointer-events: none;
                animation: hosac-ac-pulse 1.4s ease-out infinite;
            }
            @keyframes hosac-ac-pulse {
                0% { transform: scale(0.6); opacity: 0.9; }
                100% { transform: scale(1.5); opacity: 0; }
            }
        `;
        document.head.appendChild(style);
    }

    function buildIcon(ac, id) {
        ensureAircraftIconStyles();

        const emg = isEmergency(ac);
        const gnd = ac && ac.alt_baro === "ground";

        const fill = acxIconFill(ac);

        const initialHeading = aircraftHeadingState.has(id)
            ? aircraftHeadingState.get(id)
            : normalizeDeg(ac && ac.track);

        const shape = getAircraftShape(ac);
        const size = getAircraftIconSize(ac);
        // Keep a minimum click/tap target; small icons are drawn centred inside it.
        const box = Math.max(size, 26);
        const pad = (box - size) / 2;
        const cls = `hosac-ac-icon${emg ? " hosac-ac-emg" : ""}${gnd ? " hosac-ac-gnd" : ""}`;

        return L.divIcon({
            className: cls,
            iconSize: [box, box],
            iconAnchor: [box / 2, box / 2],
            html: `<div class="hosac-ac-rot" data-ac-rot="1" style="box-sizing:border-box;padding:${pad}px;transform:rotate(${initialHeading}deg)">${aircraftSvg(shape, fill, size)}</div>`
        });
    }

    function acxAirlineName(ac) {
        if (!ac) return "";
        if (ac.ownOp && String(ac.ownOp).trim()) return String(ac.ownOp).trim();
        const cs = String(ac.flight || "").trim().toUpperCase();
        const prefix = cs.slice(0, 3);
        return AIRLINE_PREFIX_MAP[prefix] || "";
    }

    function acxCaption(ac, callsign) {
        if (!ac) return "";
        const parts = [];
        if (callsign) parts.push(callsign);
        if (ac.r && String(ac.r).trim() && String(ac.r).trim() !== callsign) {
            parts.push(String(ac.r).trim());
        }
        if (ac.desc && String(ac.desc).trim()) {
            parts.push(String(ac.desc).trim());
        } else if (ac.t && String(ac.t).trim()) {
            parts.push(String(ac.t).trim());
        }
        return parts.join(" · ");
    }

    function acxPlanespottersGalleryUrl(ac) {
        const reg = ac && ac.r ? String(ac.r).trim() : "";
        const hex = ac && ac.hex ? String(ac.hex).trim() : "";
        if (reg) {
            // Planespotters' gallery-by-registration page is /photos/reg/ (/photos/registration/ is a 404).
            return `https://www.planespotters.net/photos/reg/${encodeURIComponent(reg.toUpperCase())}`;
        }
        if (hex) {
            // Hex pages only resolve in upper case (lower case is a 404).
            return `https://www.planespotters.net/hex/${encodeURIComponent(hex.toUpperCase())}`;
        }
        return "https://www.planespotters.net/";
    }

    async function fetchAdsbdbAircraft(ac) {
        const hex = ac && ac.hex ? String(ac.hex).trim().toLowerCase() : "";
        if (!hex) return null;
        if (adsbdbCache.has(hex)) return adsbdbCache.get(hex);
        if (adsbdbPending.has(hex)) return adsbdbPending.get(hex);

        const req = (async () => {
            try {
                const res = await fetch(`https://api.adsbdb.com/v0/aircraft/${encodeURIComponent(hex)}`);
                if (!res.ok) return null;
                const data = await res.json();
                const info = data && data.response && data.response.aircraft ? data.response.aircraft : null;
                if (info && ac) {
                    if (!ac.r && info.registration) ac.r = info.registration;
                    if (!ac.t && info.icao_type) ac.t = info.icao_type;
                    if (!ac.desc && info.type) ac.desc = info.type;
                    if (!ac.ownOp && info.registered_owner) ac.ownOp = info.registered_owner;
                    if (!ac.manufacturer && info.manufacturer) ac.manufacturer = info.manufacturer;
                }
                adsbdbCache.set(hex, info);
                return info;
            } catch (_) {
                return null;
            } finally {
                adsbdbPending.delete(hex);
            }
        })();

        adsbdbPending.set(hex, req);
        return req;
    }

    /* ------------------------------------------------------------------
       Aircraft photos. Tried in order, first hit wins:
         1. Planespotters by ICAO hex           (this exact airframe)
         2. Planespotters by registration/serial (this exact airframe)
         3. adsbdb airframe photo                (this exact airframe)
         4. Wikipedia image of the TYPE          (representative, e.g. "a Wildcat")
       Military airframes are rarely on Planespotters, so 3–4 matter most for them.
       ------------------------------------------------------------------ */

    // Type text (ICAO type code + description + operator) -> Wikipedia article.
    const TYPE_PHOTO_ARTICLES = [
        // Military / government helicopters
        [/WILDCAT|AW-?159/, "AgustaWestland AW159 Wildcat"],
        [/\bLYNX\b/, "Westland Lynx"],
        [/MERLIN|AW-?101|EH-?101|\bEH10\b|\bMRLN\b/, "AgustaWestland AW101"],
        [/CHINOOK|CH-?47|\bH47\b/, "Boeing CH-47 Chinook"],
        [/\bPUMA\b|SA-?330/, "Aérospatiale SA 330 Puma"],
        [/APACHE|AH-?64|\bH64\b/, "Boeing AH-64 Apache"],
        [/SEA ?HAWK|MH-?60|SH-?60/, "Sikorsky SH-60 Seahawk"],
        [/BLACK ?HAWK|UH-?60|\bH60\b|\bS-?70\b/, "Sikorsky UH-60 Black Hawk"],
        [/JUNO|\bH135\b|EC-?135|\bEC35\b/, "Airbus Helicopters H135"],
        [/JUPITER|\bH145\b|EC-?145|\bEC45\b|BK-?117/, "Airbus Helicopters H145"],
        [/GAZELLE|\bGAZL\b|SA-?34[12]/, "Aérospatiale Gazelle"],
        [/NH-?90/, "NHIndustries NH90"],
        [/AW-?139|\bA139\b/, "AgustaWestland AW139"],
        [/AW-?169|\bA169\b/, "AgustaWestland AW169"],
        [/AW-?189|\bA189\b/, "AgustaWestland AW189"],
        [/AW-?109|\bA109\b/, "AgustaWestland AW109"],
        [/\bS-?92\b/, "Sikorsky S-92"],
        [/DAUPHIN|AS-?365|EC-?155|\bH155\b/, "Eurocopter AS365 Dauphin"],
        [/SQUIRREL|ECUREUIL|AS-?350|\bH125\b|\bAS50\b/, "Eurocopter AS350 Écureuil"],
        [/GRIFFIN|BELL 412|\bB412\b/, "Bell 412"],
        [/COUGAR|SUPER PUMA|AS-?332|\bH215\b|\bH225\b|EC-?225/, "Eurocopter AS332 Super Puma"],
        // Military fixed-wing
        [/TYPHOON|\bEUFI\b|EF-?2000/, "Eurofighter Typhoon"],
        [/\bF-?35|LIGHTNING II/, "Lockheed Martin F-35 Lightning II"],
        [/\bHAWK\b/, "BAE Systems Hawk"],
        [/A400|ATLAS/, "Airbus A400M Atlas"],
        [/\bC-?17\b|GLOBEMASTER/, "Boeing C-17 Globemaster III"],
        [/\bC-?130|HERCULES|\bC30J\b/, "Lockheed Martin C-130J Super Hercules"],
        [/VOYAGER|\bVOYG\b|MRTT|\bKC-?30\b/, "Airbus A330 MRTT"],
        [/\bP-?8\b|POSEIDON/, "Boeing P-8 Poseidon"],
        [/\bE-?7\b|WEDGETAIL/, "Boeing E-7 Wedgetail"],
        [/RC-?135|RIVET JOINT/, "Boeing RC-135"],
        [/KC-?135|\bK35R\b|STRATOTANKER/, "Boeing KC-135 Stratotanker"],
        [/KC-?46|PEGASUS/, "Boeing KC-46 Pegasus"],
        [/\bE-?3\b|SENTRY|\bE3TF\b|\bE3CF\b/, "Boeing E-3 Sentry"],
        [/MQ-?9|REAPER|PROTECTOR/, "General Atomics MQ-9 Reaper"],
        [/RQ-?4|GLOBAL HAWK/, "Northrop Grumman RQ-4 Global Hawk"],
        [/TEXAN|\bT-?6\b|\bTEX2\b/, "Beechcraft T-6 Texan II"],
        [/PREFECT|G-?120/, "Grob G 120TP"],
        [/TUTOR|G-?115|\bTUTR\b/, "Grob G 115"],
        [/PHENOM 100|\bE50P\b/, "Embraer Phenom 100"],
        [/SHADOW R|KING AIR 350|\bB350\b/, "Beechcraft King Air 350"],
        [/\bF-?15\b|STRIKE EAGLE/, "McDonnell Douglas F-15 Eagle"],
        [/\bF-?16\b|FIGHTING FALCON/, "General Dynamics F-16 Fighting Falcon"],
        [/\bF-?22\b|RAPTOR/, "Lockheed Martin F-22 Raptor"],
        [/\bA-?10\b|THUNDERBOLT/, "Fairchild Republic A-10 Thunderbolt II"],
        [/\bB-?52\b|STRATOFORTRESS/, "Boeing B-52 Stratofortress"],
        [/\bCV-?22\b|\bV-?22\b|OSPREY/, "Bell Boeing V-22 Osprey"],
        [/\bC-?5\b|GALAXY/, "Lockheed C-5 Galaxy"]
    ];

    const wikiPhotoCache = new Map();

    // Lookup caches grow with every aircraft ever seen, and the page runs for weeks between
    // reloads, so trim them now and then (oldest first; a trimmed one is just looked up again).
    function trimMap(m, max) {
        if (!m || m.size <= max) return;
        const it = m.keys();
        for (let n = m.size - max; n > 0; n--) m.delete(it.next().value);
    }
    setInterval(() => {
        trimMap(adsbdbCache, 600);
        trimMap(photoCache, 300);
        trimMap(routeCache, 600);
        trimMap(wikiPhotoCache, 150);
        trimMap(avioAirportCoordCache, 400);
        // Per-aircraft notes only matter while the aircraft is on the map.
        for (const id of acxPrevDistMap.keys()) if (!aircraftMarkers.has(id)) acxPrevDistMap.delete(id);
        for (const id of acxBoardPrefetchQueued) if (!aircraftMarkers.has(id)) acxBoardPrefetchQueued.delete(id);
    }, 10 * 60 * 1000);

    function acxPhotoTypeText(ac) {
        return [ac && ac.t, ac && ac.desc, ac && ac.ownOp].filter(Boolean).join(" ").toUpperCase();
    }

    function acxPlanespottersResult(data, ac) {
        const first = data && Array.isArray(data.photos) && data.photos.length ? data.photos[0] : null;
        const img = first && ((first.thumbnail_large && first.thumbnail_large.src) || (first.thumbnail && first.thumbnail.src) || "");
        if (!img) return null;
        return {
            found: true,
            imageUrl: img,
            photographer: first.photographer || "",
            pageUrl: first.link || acxPlanespottersGalleryUrl(ac),
            source: "Planespotters"
        };
    }

    async function acxFetchJson(url) {
        try {
            const res = await fetch(url);
            if (!res.ok) return null;
            return await res.json();
        } catch (_) {
            return null;
        }
    }

    async function acxWikiSummaryPhoto(title) {
        if (!title) return null;
        if (wikiPhotoCache.has(title)) return wikiPhotoCache.get(title);
        const data = await acxFetchJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}`);
        const img = data && data.type !== "disambiguation" && data.thumbnail && data.thumbnail.source;
        const result = img
            ? {
                found: true,
                imageUrl: img,
                representative: true,
                typeName: data.title || title,
                photographer: `Type photo: ${data.title || title}`,
                pageUrl: (data.content_urls && data.content_urls.desktop && data.content_urls.desktop.page) || `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`,
                source: "Wikipedia"
            }
            : null;
        wikiPhotoCache.set(title, result);
        return result;
    }

    // Exact-airframe photo from Wikimedia Commons, searched by registration / military serial.
    async function acxCommonsAirframePhoto(reg) {
        const r = String(reg || "").trim().toUpperCase();
        const compact = r.replace(/[^A-Z0-9]/g, "");
        // Very short registrations (e.g. "N1") match too much unrelated text.
        if (compact.length < 4) return null;
        const url = "https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*" +
            "&generator=search&gsrnamespace=6&gsrlimit=6" +
            `&gsrsearch=${encodeURIComponent(`"${r}" filetype:bitmap`)}` +
            "&prop=imageinfo&iiprop=url%7Cextmetadata&iiextmetadatafilter=Artist%7CLicenseShortName&iiurlwidth=640";
        const data = await acxFetchJson(url);
        const pages = data && data.query && data.query.pages ? Object.values(data.query.pages) : [];
        if (!pages.length) return null;
        pages.sort((a, b) => (a.index || 0) - (b.index || 0));
        const titleHas = (p) => String(p.title || "").toUpperCase().replace(/[^A-Z0-9]/g, "").includes(compact);
        // Prefer files whose name carries the registration; otherwise only trust the top
        // result when the registration is distinctive (has digits, 5+ chars, e.g. ZZ332).
        const distinctive = /\d/.test(compact) && compact.length >= 5;
        const pick = pages.find(titleHas) || (distinctive ? pages[0] : null);
        const info = pick && pick.imageinfo && pick.imageinfo[0];
        const img = info && (info.thumburl || info.url);
        if (!img) return null;
        const meta = info.extmetadata || {};
        const artist = meta.Artist && meta.Artist.value
            ? String(meta.Artist.value).replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim()
            : "";
        const licence = meta.LicenseShortName && meta.LicenseShortName.value ? String(meta.LicenseShortName.value) : "";
        return {
            found: true,
            imageUrl: img,
            photographer: [artist || "Wikimedia contributor", licence].filter(Boolean).join(", "),
            pageUrl: info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(pick.title)}`,
            source: "Wikimedia Commons"
        };
    }

    async function acxWikiSearchPhoto(query) {
        if (!query) return null;
        const search = await acxFetchJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=3&format=json&origin=*&srsearch=${encodeURIComponent(query)}`);
        const hits = (search && search.query && search.query.search) || [];
        for (const h of hits) {
            const photo = await acxWikiSummaryPhoto(h.title);
            if (photo) return photo;
        }
        return null;
    }

    async function acxTypePhoto(ac) {
        const text = acxPhotoTypeText(ac);
        if (!text) return null;
        const match = TYPE_PHOTO_ARTICLES.find(([re]) => re.test(text));
        if (match) {
            const hit = await acxWikiSummaryPhoto(match[1]);
            if (hit) return hit;
        }
        // Not in the table: search Wikipedia, most specific description first.
        const noun = getAircraftKind(ac) === "heli" ? "helicopter" : "aircraft";
        const desc = ac && ac.desc ? String(ac.desc).trim() : "";
        const maker = ac && ac.manufacturer ? String(ac.manufacturer).trim() : "";
        const t = ac && ac.t ? String(ac.t).trim().toUpperCase() : "";
        const queries = [];
        if (desc.length >= 3) queries.push(`${desc} ${noun}`);
        // Strip variant suffixes: "A320-214" -> "A320", "737-8AS" -> "737".
        const baseDesc = desc.replace(/[-\s][A-Z0-9]{1,4}$/i, "").trim();
        if (baseDesc && baseDesc !== desc && baseDesc.length >= 3) queries.push(`${maker} ${baseDesc} ${noun}`.trim());
        if (t) queries.push(`${maker} ${t} ${noun}`.trim());
        for (const q of queries) {
            const photo = await acxWikiSearchPhoto(q);
            if (photo) return photo;
        }
        return null;
    }

    async function fetchAircraftPhoto(ac) {
        const hex = ac && ac.hex ? String(ac.hex).trim().toLowerCase() : "";
        const reg0 = ac && ac.r ? String(ac.r).trim().toUpperCase() : "";
        const key = hex || reg0;
        if (!key) return { found: false };
        if (photoCache.has(key)) return photoCache.get(key);
        if (photoPending.has(key)) return photoPending.get(key);

        const req = (async () => {
            const notFound = () => ({ found: false, pageUrl: acxPlanespottersGalleryUrl(ac) });
            try {
                // 1. Planespotters by hex
                if (hex) {
                    const hit = acxPlanespottersResult(await acxFetchJson(`https://api.planespotters.net/pub/photos/hex/${encodeURIComponent(hex)}`), ac);
                    if (hit) { photoCache.set(key, hit); return hit; }
                }

                // adsbdb fills in registration / type / operator (and may have its own photo).
                const info = await fetchAdsbdbAircraft(ac);
                const reg = ac && ac.r ? String(ac.r).trim().toUpperCase() : "";

                // 2. Planespotters by registration / military serial
                if (reg) {
                    const hit = acxPlanespottersResult(await acxFetchJson(`https://api.planespotters.net/pub/photos/reg/${encodeURIComponent(reg)}`), ac);
                    if (hit) { photoCache.set(key, hit); return hit; }
                }

                // 3. adsbdb airframe photo
                const adsbImg = info && (info.url_photo_thumbnail || info.url_photo);
                if (adsbImg) {
                    const hit = {
                        found: true,
                        imageUrl: info.url_photo || adsbImg,
                        photographer: "",
                        pageUrl: info.url_photo || acxPlanespottersGalleryUrl(ac),
                        source: "adsbdb / airport-data"
                    };
                    photoCache.set(key, hit);
                    return hit;
                }

                // 4. Wikimedia Commons, by registration / serial (exact airframe)
                if (reg) {
                    const hit = await acxCommonsAirframePhoto(reg);
                    if (hit) { photoCache.set(key, hit); return hit; }
                }

                // 5. Representative photo of the type (e.g. Navy Wildcat -> AW159 Wildcat)
                const typeHit = await acxTypePhoto(ac);
                const result = typeHit || notFound();
                photoCache.set(key, result);
                return result;
            } catch (_) {
                return notFound();
            } finally {
                photoPending.delete(key);
            }
        })();

        photoPending.set(key, req);
        return req;
    }

    function normalizeRouteLookupCallsign(flight) {
        const cleaned = String(flight || "").trim().toUpperCase().replace(/\s+/g, "");
        if (!/^[A-Z]{2,3}\d{1,4}[A-Z]{0,2}$/.test(cleaned)) return "";
        return cleaned;
    }

    function getCachedRouteForAircraft(ac) {
        const cs = normalizeRouteLookupCallsign(ac && ac.flight);
        if (!cs) return null;
        return routeCache.has(cs) ? routeCache.get(cs) : null;
    }

    function parseAdsbdbRouteResponse(payload, callsign) {
        const routeObj = payload && payload.response && payload.response.flightroute;
        if (!routeObj) return null;
        const orig = routeObj.origin || {};
        const dest = routeObj.destination || {};
        const fromCode = String(orig.iata_code || orig.icao_code || "").trim().toUpperCase();
        const toCode = String(dest.iata_code || dest.icao_code || "").trim().toUpperCase();
        if (!fromCode || !toCode) return null;

        return {
            callsign,
            airline: routeObj.airline && (routeObj.airline.name || routeObj.airline.icao) ? (routeObj.airline.name || routeObj.airline.icao) : "",
            from: {
                code: fromCode,
                icao: String(orig.icao_code || "").trim().toUpperCase(),
                name: String(orig.municipality || orig.name || "").trim(),
                lat: Number(orig.latitude),
                lon: Number(orig.longitude)
            },
            to: {
                code: toCode,
                icao: String(dest.icao_code || "").trim().toUpperCase(),
                name: String(dest.municipality || dest.name || "").trim(),
                lat: Number(dest.latitude),
                lon: Number(dest.longitude)
            }
        };
    }

    // Air ambulance, police and coastguard flights go where they're sent: their callsigns are reused
    // for every job, so a route database only holds some earlier flight (e.g. an air ambulance shown
    // as Kidlington → Bristol airport while it sat at a hospital). No route is looked up for them.
    function isUnscheduledFlight(ac) {
        return Boolean(getEmergencyService(ac));
    }

    // Does a route fit where the aircraft actually is? Off the line between the two airports by more
    // than a modest detour, or on the ground away from both airports, means the database route is for
    // some other flight with the same callsign.
    function routeFitsPosition(route, ac) {
        if (!route || !route.from || !route.to || !ac) return true;
        const a = { lat: route.from.lat, lon: route.from.lon }, b = { lat: route.to.lat, lon: route.to.lon };
        const here = { lat: Number(ac.lat), lon: Number(ac.lon) };
        if (![a.lat, a.lon, b.lat, b.lon, here.lat, here.lon].every(Number.isFinite)) return true; // can't tell
        const direct = greatCircleNm(a, b);
        const flown = greatCircleNm(a, here), togo = greatCircleNm(here, b);
        if (flown + togo > direct * 1.25 + 25) return false;
        if (ac.alt_baro === "ground" && Math.min(flown, togo) > 4) return false;
        return true;
    }

    // adsb.lol's route lookup takes the aircraft's position as well as its callsign and says whether
    // the route is plausible for an aircraft there. Its reply is checked field by field, so a change
    // in format just falls back to adsbdb.
    let routesetBlocked = false; // the browser refused it (e.g. cross-site rules): don't keep trying
    async function fetchRoutesetRoute(cs, ac) {
        if (routesetBlocked) return undefined;
        const lat = Number(ac && ac.lat), lng = Number(ac && ac.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
        const ctrl = typeof AbortController === "function" ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 6000) : null;
        try {
            const res = await fetch("https://api.adsb.lol/api/0/routeset", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ planes: [{ callsign: cs, lat, lng }] }),
                signal: ctrl ? ctrl.signal : undefined
            });
            if (!res.ok) return undefined;
            let data = await res.json();
            if (typeof data === "string") { try { data = JSON.parse(data); } catch (_) { return undefined; } }
            const item = Array.isArray(data) ? data.find((r) => r && String(r.callsign || "").toUpperCase() === cs) || data[0] : null;
            if (!item) return undefined;
            if (item.plausible === false || item.plausible === 0 || item.plausible === "0") return null; // known route, wrong for here
            const aps = Array.isArray(item._airports) ? item._airports.filter(Boolean) : [];
            if (aps.length < 2) return undefined;
            const ap = (x) => ({
                code: String(x.iata || x.icao || "").trim().toUpperCase(),
                icao: String(x.icao || "").trim().toUpperCase(),
                name: String(x.location || x.name || "").trim(),
                lat: Number(x.lat),
                lon: Number(x.lon)
            });
            const from = ap(aps[0]), to = ap(aps[aps.length - 1]);
            if (!from.code || !to.code) return undefined;
            return { callsign: cs, airline: "", from, to, plausible: item.plausible === true || item.plausible === 1 };
        } catch (err) {
            if (err && err.name === "TypeError" && navigator.onLine !== false) routesetBlocked = true;
            return undefined; // blocked or offline: use adsbdb instead
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async function acxFetchRoute(ac) {
        const cs = normalizeRouteLookupCallsign(ac && ac.flight);
        if (!cs) return null;
        if (isUnscheduledFlight(ac)) return null;
        if (routeCache.has(cs)) return routeCache.get(cs);
        if (routePending.has(cs)) return routePending.get(cs);

        const req = (async () => {
            const viaRouteset = await fetchRoutesetRoute(cs, ac);
            if (viaRouteset === null) { routeCache.set(cs, null); return null; }
            if (viaRouteset && routeFitsPosition(viaRouteset, ac)) {
                routeCache.set(cs, viaRouteset);
                return viaRouteset;
            }
            try {
                const res = await fetch(`https://api.adsbdb.com/v0/callsign/${encodeURIComponent(cs)}`);
                if (res.ok) {
                    const data = await res.json();
                    const parsed = parseAdsbdbRouteResponse(data, cs);
                    if (parsed) {
                        // adsbdb's airline name is nicer; keep it if routeset had the airports.
                        const fits = routeFitsPosition(parsed, ac);
                        routeCache.set(cs, fits ? parsed : null);
                        return fits ? parsed : null;
                    }
                }
            } catch (_) {}

            try {
                const res2 = await fetch(`https://hexdb.io/api/v1/route/icao/${encodeURIComponent(cs)}`);
                if (res2.ok) {
                    const txt = await res2.text();
                    const clean = txt.trim();
                    const parts = clean.split("-");
                    if (parts.length >= 2) {
                        const fromIcao = parts[0].trim().toUpperCase();
                        const toIcao = parts[parts.length - 1].trim().toUpperCase();
                        if (/^[A-Z]{4}$/.test(fromIcao) && /^[A-Z]{4}$/.test(toIcao)) {
                            const fallbackRoute = {
                                callsign: cs,
                                airline: "",
                                from: { code: fromIcao, icao: fromIcao, name: fromIcao, lat: NaN, lon: NaN },
                                to: { code: toIcao, icao: toIcao, name: toIcao, lat: NaN, lon: NaN }
                            };
                            routeCache.set(cs, fallbackRoute);
                            return fallbackRoute;
                        }
                    }
                }
            } catch (_) {}

            routeCache.set(cs, null);
            return null;
        })();

        routePending.set(cs, req);
        try {
            return await req;
        } finally {
            routePending.delete(cs);
        }
    }

    /* ------------------------------------------------------------------
       Aircraft Tracking (Follow Mode) & Breadcrumb Trail
       ------------------------------------------------------------------ */

    function acxIsPinned(id) {
        return Boolean(id) && (id === acxTrackedId || id === avioActiveId);
    }

    function acxRecordHistory(id, lat, lon) {
        if (!id || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
        let arr = acxHistory.get(id);
        if (!arr) { arr = []; acxHistory.set(id, arr); }
        const prev = arr[arr.length - 1];
        if (prev && haversineMiles(prev[0], prev[1], lat, lon) < 0.093) return; // < ~150 m
        arr.push([lat, lon, Date.now()]);
        if (arr.length > 600) arr.shift();
    }

    function acxPruneHistory() {
        const cutoff = Date.now() - 15 * 60 * 1000;
        acxHistory.forEach((arr, id) => {
            if (acxIsPinned(id)) return;
            const last = arr[arr.length - 1];
            if (!last || last[2] < cutoff) acxHistory.delete(id);
        });
    }

    function acxClearTrail() {
        if (aircraftMap) {
            if (acxTrailLine) { try { aircraftMap.removeLayer(acxTrailLine); } catch (_) {} }
            if (acxTrailCasing) { try { aircraftMap.removeLayer(acxTrailCasing); } catch (_) {} }
        }
        acxTrailLine = null;
        acxTrailCasing = null;
        acxTrail = [];
        if (acxTrackTrailGroup) acxTrackTrailGroup.clearLayers();
        if (acxTrackProj) { try { acxTrackProj.setLatLngs([]); } catch (_) {} }
    }

    // The trail runs from the moment tracking starts until it is stopped or the aircraft lands.
    // Nothing is dropped off the start: when it gets long, older points are thinned (every other
    // point removed) so a multi-hour flight stays smooth to draw but keeps its whole route.
    const ACX_TRAIL_MAX_POINTS = 4000;
    const ACX_SMOOTH_MIN_GAP_MS = 1000;

    function acxThinTrail() {
        const keepRecent = Math.floor(ACX_TRAIL_MAX_POINTS / 4);
        const cut = acxTrail.length - keepRecent;
        if (cut <= 2) return;
        const older = acxTrail.slice(0, cut);
        const thinned = older.filter((_, i) => i === 0 || i === older.length - 1 || i % 2 === 0);
        acxTrail = thinned.concat(acxTrail.slice(cut));
    }

    function acxAppendBreadcrumb(lat, lon, smooth = false) {
        if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return;
        if (acxTrackLanded) return; // trail ends at touchdown
        const pt = [Number(lat), Number(lon), Date.now()];
        const prev = acxTrail[acxTrail.length - 1];
        if (!prev) {
            acxTrail.push(pt);
        } else {
            const dLat = pt[0] - prev[0];
            const dLon = pt[1] - prev[1];
            const distSq = dLat * dLat + dLon * dLon;
            const minDistSq = smooth ? 2.5e-7 : 1e-6;
            const minGapOk = !smooth || pt[2] - prev[2] >= ACX_SMOOTH_MIN_GAP_MS;
            if (distSq >= minDistSq && minGapOk) {
                acxTrail.push(pt);
                if (acxTrail.length > ACX_TRAIL_MAX_POINTS) acxThinTrail();
            }
        }
        if (!aircraftMap || acxTrail.length < 2) return;
        // Dark casing under a solid bright line: readable on any map background.
        if (!acxTrailCasing) {
            acxTrailCasing = L.polyline(acxTrail, { color: "#020617", weight: 8, opacity: 0.5, interactive: false, lineCap: "round", lineJoin: "round" }).addTo(aircraftMap);
            acxTrailLine = L.polyline(acxTrail, { color: "#22d3ee", weight: 4, opacity: 0.95, interactive: false, lineCap: "round", lineJoin: "round" }).addTo(aircraftMap);
        } else {
            acxTrailCasing.setLatLngs(acxTrail);
            acxTrailLine.setLatLngs(acxTrail);
        }
    }

    function acxEnsureTrackStyles() {
        if (document.getElementById("acx-track-styles")) return;
        const st = document.createElement("style");
        st.id = "acx-track-styles";
        st.textContent = `
            #stage-left.acx-tracking > .pane-mode:not(#left-track-pane):not(.hidden):not([hidden]) { flex: 0 0 34%; height: auto; }
            #stage-left.acx-tracking > #left-track-pane { flex: 1 1 auto; height: auto; display: flex; }
            #left-track-pane { border-color: rgba(34,211,238,0.55); }
            #acx-track-stats { display: flex; flex-wrap: wrap; gap: 4px 14px; padding: 4px 10px; font: 600 12px/1.3 system-ui,-apple-system,sans-serif; color: #e2e8f0; background: rgba(8,14,26,0.96); border-bottom: 1px solid rgba(148,163,184,0.2); flex-shrink: 0; }
            #acx-track-stats b { color: #22d3ee; font-weight: 700; }
            #acx-track-stats .acx-warn { color: #f59e0b; }
            #acx-track-map { width: 100%; height: 100%; }
            .acx-tb { min-width: 28px; height: 26px; padding: 0 8px; border: 1px solid rgba(148,163,184,0.3); border-radius: 6px; background: #1e293b; color: #f8fafc; font: 700 12px/1 system-ui,sans-serif; cursor: pointer; }
            .acx-tb--stop { background: #ef4444; border-color: #ef4444; }
            .hosac-ac-tracked::after { content: ""; position: absolute; inset: -5px; border-radius: 50%; border: 2px solid #22d3ee; box-shadow: 0 0 8px #22d3ee; pointer-events: none; }
            .acx-track-icon { background: transparent !important; border: 0 !important; }
        `;
        document.head.appendChild(st);
    }

    function acxFitLayout() {
        window.dispatchEvent(new Event("resize"));
        setTimeout(() => {
            try { if (window.HOSAC_V2 && typeof window.HOSAC_V2.invalidateAllMaps === "function") window.HOSAC_V2.invalidateAllMaps(); } catch (_) {}
            try { if (window.rainRadarMap) window.rainRadarMap.invalidateSize({ pan: false }); } catch (_) {}
            try { if (acxTrackMap) acxTrackMap.invalidateSize({ pan: false }); } catch (_) {}
            try { if (aircraftMap) aircraftMap.invalidateSize({ pan: false }); } catch (_) {}
        }, 250);
    }

    function acxEnsureTrackPane() {
        let pane = document.getElementById("left-track-pane");
        if (pane) return pane;
        const host = document.getElementById("stage-left");
        if (!host) return null;
        acxEnsureTrackStyles();
        pane = document.createElement("div");
        pane.id = "left-track-pane";
        pane.className = "pane-mode hidden";
        pane.style.flexDirection = "column";
        pane.innerHTML =
            '<div class="pane-toolbar">' +
              '<h2 class="pane-title" id="acx-track-title">Tracking</h2>' +
              '<div style="display:flex;gap:4px;align-items:center;">' +
                '<button type="button" class="acx-tb" id="acx-tz-out" title="Zoom out">−</button>' +
                '<button type="button" class="acx-tb" id="acx-tz-in" title="Zoom in">+</button>' +
                '<button type="button" class="acx-tb acx-tb--stop" id="acx-tz-stop">Stop follow</button>' +
              '</div>' +
            '</div>' +
            '<div id="acx-track-stats"></div>' +
            '<div class="map-viewport"><div id="acx-track-map"></div></div>';
        host.appendChild(pane);
        pane.querySelector("#acx-tz-out").addEventListener("click", () => acxSetTrackZoom(acxTrackZoom - 1));
        pane.querySelector("#acx-tz-in").addEventListener("click", () => acxSetTrackZoom(acxTrackZoom + 1));
        pane.querySelector("#acx-tz-stop").addEventListener("click", () => stopAircraftTracking(false));
        return pane;
    }

    function acxSetTrackZoom(z) {
        acxTrackZoom = Math.max(5, Math.min(16, Math.round(z)));
        if (acxTrackMap) acxTrackMap.setZoom(acxTrackZoom, { animate: false });
    }

    function acxEnsureTrackMap() {
        if (acxTrackMap || typeof L === "undefined") return acxTrackMap;
        const el = document.getElementById("acx-track-map");
        if (!el) return null;
        acxTrackMap = L.map("acx-track-map", { zoomControl: false, attributionControl: true }).setView([getSafeCoords().lat, getSafeCoords().lon], acxTrackZoom);
        if (acxTrackMap.attributionControl && acxTrackMap.attributionControl.setPrefix) acxTrackMap.attributionControl.setPrefix(false);
        L.tileLayer(OSM_TILE_URL, { attribution: OSM_ATTRIBUTION, maxZoom: 18 }).addTo(acxTrackMap);
        acxTrackTrailGroup = L.layerGroup().addTo(acxTrackMap);
        acxTrackProj = L.polyline([], { color: "#f8fafc", weight: 2, opacity: 0.8, dashArray: "2 7", interactive: false }).addTo(acxTrackMap);
        const c = getSafeCoords();
        acxTrackHomeRing = L.circle([c.lat, c.lon], { radius: getSafeRadiusKm() * 1000, color: "#38bdf8", weight: 1.5, opacity: 0.6, fillOpacity: 0.03, interactive: false }).addTo(acxTrackMap);
        acxTrackHome = L.circleMarker([c.lat, c.lon], { radius: 5, color: "#0f172a", weight: 2, fillColor: "#38bdf8", fillOpacity: 1, interactive: false }).addTo(acxTrackMap);
        return acxTrackMap;
    }

    // Single source of truth for marker colour (main map, tracking pane).
    // Military fixed-wing AND military helicopters are red; emergency squawks are
    // also red but carry the pulsing ring, so they still stand out.
    function acxIconFill(ac) {
        if (isEmergency(ac)) return "#ef4444";
        if (getEmergencyService(ac)) return "#f59e0b";
        const kind = getAircraftKind(ac);
        if (kind === "uav") return "#a855f7";
        if (isMilitary(ac)) return "#dc2626";
        if (kind === "heli") return "#2dd4bf";
        return "#38bdf8";
    }

    function acxShowTrackPane() {
        const pane = acxEnsureTrackPane();
        const host = document.getElementById("stage-left");
        if (!pane || !host) return;
        host.classList.add("acx-tracking");
        pane.classList.remove("hidden");
        pane.hidden = false;
        acxEnsureTrackMap();
        const c = getSafeCoords();
        if (acxTrackHome) acxTrackHome.setLatLng([c.lat, c.lon]);
        if (acxTrackHomeRing) { acxTrackHomeRing.setLatLng([c.lat, c.lon]); acxTrackHomeRing.setRadius(getSafeRadiusKm() * 1000); }
        acxFitLayout();
    }

    function acxHideTrackPane() {
        const pane = document.getElementById("left-track-pane");
        const host = document.getElementById("stage-left");
        if (pane) pane.classList.add("hidden");
        if (host) host.classList.remove("acx-tracking");
        if (acxTrackMarker && acxTrackMap) { try { acxTrackMap.removeLayer(acxTrackMarker); } catch (_) {} }
        acxTrackMarker = null;
        acxTrackIconSig = "";
        acxFitLayout();
    }

    function acxUpdateTrackPane() {
        const pane = document.getElementById("left-track-pane");
        if (!pane || acxTrackedId === null) return;
        const meta = aircraftMetaCache.get(acxTrackedId);
        const ac = meta && meta.ac;
        const title = document.getElementById("acx-track-title");
        if (title) title.textContent = `Tracking · ${acxTrackedName || acxTrackedId}`;
        const el = document.getElementById("acx-track-stats");
        if (!el) return;
        const age = Date.now() - acxTrackedSeen;
        const cells = [];
        if (acxTrackLanded) {
            if (acxTrackLandedAt) {
                const t = new Date(acxTrackLandedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
                cells.push(`<span style="color:#22c55e;font-weight:800;">🛬 LANDED ${t}</span>`);
            } else {
                cells.push(`<span style="color:#94a3b8;font-weight:800;">ON GROUND · trail starts at take-off</span>`);
            }
        }
        if (age > ACX_NO_SIGNAL_MS) cells.push(`<span class="acx-warn">⚠ NO SIGNAL ${age >= 120000 ? Math.floor(age / 60000) + " min" : Math.round(age / 1000) + " s"}</span>`);
        if (ac) {
            cells.push(ac.alt_baro === "ground" ? "<b>GND</b>" : (ac.alt_baro != null ? `<b>${Number(ac.alt_baro).toLocaleString()}</b> ft` : ""));
            if (Number.isFinite(Number(ac.gs))) cells.push(`<b>${Math.round(Number(ac.gs) * MILES_PER_NM)}</b> mph`);
            if (Number.isFinite(Number(ac.track))) cells.push(`HDG <b>${Math.round(Number(ac.track))}°</b>`);
            const vr = Number(ac.baro_rate);
            if (Number.isFinite(vr) && Math.abs(vr) >= 64) cells.push(`${vr > 0 ? "▲" : "▼"} <b>${Math.abs(Math.round(vr)).toLocaleString()}</b> fpm`);
        }
        const pos = acxCurrentPos();
        if (pos) {
            const c = getSafeCoords();
            const d = meta && Number.isFinite(meta.actualDistance) ? meta.actualDistance : haversineMiles(c.lat, c.lon, pos.lat, pos.lon);
            const out = meta && typeof meta.outsideCircle === "boolean" ? meta.outsideCircle : d > getSafeRadiusMiles();
            cells.push(`<b>${d.toFixed(1)}</b> mi from you${out ? ' <span class="acx-warn">(outside circle)</span>' : ""}`);
        }
        el.innerHTML = cells.filter(Boolean).join(" · ");
    }

    function acxCurrentPos() {
        const anim = aircraftAnimations.get(acxTrackedId);
        if (anim && Number.isFinite(anim.curLat)) return { lat: anim.curLat, lon: anim.curLon };
        const m = aircraftMetaCache.get(acxTrackedId);
        if (m && m.ac && Number.isFinite(Number(m.ac.lat))) return { lat: Number(m.ac.lat), lon: Number(m.ac.lon) };
        return null;
    }

    function acxDrawTrackTrail(now) {
        if (!acxTrackTrailGroup || acxTrail.length < 2) return;
        acxTrackTrailGroup.clearLayers();
        L.polyline(acxTrail, { color: "#020617", weight: 9, opacity: 0.55, interactive: false, lineCap: "round", lineJoin: "round" }).addTo(acxTrackTrailGroup);
        const n = acxTrail.length;
        const chunks = 5;
        for (let i = 0; i < chunks; i++) {
            const a = Math.floor((i * (n - 1)) / chunks);
            const b = Math.min(n - 1, Math.floor(((i + 1) * (n - 1)) / chunks) + 1);
            if (b <= a) continue;
            L.polyline(acxTrail.slice(a, b + 1), { color: "#22d3ee", weight: 5, opacity: 0.35 + 0.65 * ((i + 1) / chunks), interactive: false, lineCap: "round", lineJoin: "round" }).addTo(acxTrackTrailGroup);
        }
        for (let i = 1; i < n; i++) {
            const t0 = acxTrail[i - 1][2], t1 = acxTrail[i][2];
            if (t0 && t1 && Math.floor(t0 / 60000) !== Math.floor(t1 / 60000)) {
                L.circleMarker([acxTrail[i][0], acxTrail[i][1]], { radius: 3, color: "#020617", weight: 1, fillColor: "#f8fafc", fillOpacity: 1, interactive: false }).addTo(acxTrackTrailGroup);
            }
        }
    }

    function acxUpdateTrackMap(lat, lon) {
        if (!acxTrackMap || acxTrackedId === null) return;
        const now = performance.now();
        const meta = aircraftMetaCache.get(acxTrackedId);
        const ac = meta && meta.ac;
        const heading = ac && Number.isFinite(Number(ac.track)) ? (aircraftHeadingState.has(acxTrackedId) ? aircraftHeadingState.get(acxTrackedId) : Number(ac.track)) : 0;
        if (ac) {
            const fill = acxIconFill(ac);
            const sig = `${getAircraftShape(ac)}:${fill}`;
            if (!acxTrackMarker || sig !== acxTrackIconSig) {
                if (acxTrackMarker) { try { acxTrackMap.removeLayer(acxTrackMarker); } catch (_) {} }
                acxTrackMarker = L.marker([lat, lon], {
                    icon: L.divIcon({
                        className: "hosac-ac-icon acx-track-icon",
                        iconSize: [44, 44],
                        iconAnchor: [22, 22],
                        html: `<div class="hosac-ac-rot" data-ac-rot="1" style="transform:rotate(${heading}deg)">${aircraftSvg(getAircraftShape(ac), fill, 44)}</div>`
                    }),
                    interactive: false,
                    zIndexOffset: 1000
                }).addTo(acxTrackMap);
                acxTrackIconSig = sig;
            }
        }
        if (!acxTrackMarker) return;
        acxTrackMarker.setLatLng([lat, lon]);
        const el = acxTrackMarker.getElement && acxTrackMarker.getElement();
        const rot = el && el.querySelector("[data-ac-rot]");
        if (rot) rot.style.transform = `rotate(${heading}deg)`;

        if (now - acxTrackLastMove > 200) {
            acxTrackLastMove = now;
            try { acxTrackMap.setView([lat, lon], acxTrackZoom, { animate: false }); } catch (_) {}
        }
        if (now - acxTrackLastDraw > 600) {
            acxTrackLastDraw = now;
            acxDrawTrackTrail(now);
            const gs = ac ? Number(ac.gs) : NaN;
            const trk = ac ? Number(ac.track) : NaN;
            if (acxTrackProj) {
                if (Number.isFinite(gs) && gs > 30 && Number.isFinite(trk)) {
                    const f = projectDeadReckonedFix({ fixLat: lat, fixLon: lon, fixReceivedAt: Date.now() - 180000, gsKts: gs, trackDeg: trk }, Date.now());
                    acxTrackProj.setLatLngs([[lat, lon], [f.lat, f.lon]]);
                } else {
                    acxTrackProj.setLatLngs([]);
                }
            }
        }
    }

    function acxEnsureTrackBar() {
        if (acxTrackBar) return acxTrackBar;
        const bar = document.createElement("div");
        bar.id = "acx-track-bar";
        bar.style.cssText =
            "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:10000;" +
            "display:none;align-items:center;gap:10px;padding:8px 14px;border-radius:999px;" +
            "background:rgba(10,16,28,0.92);color:#f1f5f9;border:1px solid rgba(56,189,248,0.45);" +
            "box-shadow:0 8px 24px rgba(0,0,0,0.45);font:600 12px/1.2 system-ui,-apple-system,sans-serif;" +
            "backdrop-filter:blur(8px);max-width:92vw;";

        const label = document.createElement("span");
        label.id = "acx-track-label";
        label.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";

        const stopBtn = document.createElement("button");
        stopBtn.type = "button";
        stopBtn.textContent = "Stop";
        stopBtn.style.cssText =
            "border:none;border-radius:999px;padding:4px 10px;background:#ef4444;color:#fff;" +
            "font:700 11px/1 system-ui,-apple-system,sans-serif;cursor:pointer;flex-shrink:0;";
        stopBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            stopAircraftTracking(true);
        });

        bar.appendChild(label);
        bar.appendChild(stopBtn);
        document.body.appendChild(bar);
        acxTrackBar = bar;
        return bar;
    }

    function acxUpdateTrackBar() {
        const bar = acxEnsureTrackBar();
        bar.style.display = "none";
        acxUpdateTrackPane();
        if (acxTrackedId === null) {
            bar.style.display = "none";
            setText("card-ac-status", "Standby");
            return;
        }
        const meta = aircraftMetaCache.get(acxTrackedId);
        const ac = meta && meta.ac;
        const parts = [`Tracking ${acxTrackedName || acxTrackedId}`];
        if (ac && ac.alt_baro != null) {
            parts.push(ac.alt_baro === "ground" ? "GND" : `${Number(ac.alt_baro).toLocaleString()} ft`);
        }
        if (ac && Number.isFinite(Number(ac.gs))) {
            parts.push(`${Math.round(Number(ac.gs) * MILES_PER_NM)} mph`);
        }
        if (meta && Number.isFinite(meta.actualDistance)) {
            parts.push(`${meta.actualDistance.toFixed(1)} mi`);
        }
        const label = document.getElementById("acx-track-label");
        if (label) label.textContent = parts.join(" · ");
        setText("card-ac-status", `Following ${acxTrackedName || acxTrackedId}`);
    }

    function syncFollowButtonUI() {
        if (acxPopupState) acxFillAircraftPopup(acxPopupState.el, acxPopupState.id);
        const btn = document.getElementById("btn-ac-follow");
        if (!btn) return;
        const hasTarget = Boolean(acxTrackedId || getNearestAircraftId());
        const isFollowing = Boolean(acxTrackedId);
        btn.disabled = !hasTarget;
        btn.classList.toggle("is-active", isFollowing);
        btn.setAttribute("aria-pressed", isFollowing ? "true" : "false");
        btn.textContent = isFollowing ? "🎯 Following" : "🎯 Follow";
    }

    function startAircraftTracking(id) {
        const targetId = id || acxOpenId || avioActiveId || getNearestAircraftId();
        if (!targetId) return;
        const meta = aircraftMetaCache.get(targetId);
        if (!meta || !meta.ac) return;

        acxTrackedId = targetId;
        acxTrackedName = meta.callsign || targetId;
        acxTrackedSeen = Date.now();
        acxLastPanTime = 0;
        // Already on the ground when picked (e.g. waiting to depart): no trail until it takes off.
        acxTrackLanded = meta.ac.alt_baro === "ground";
        acxTrackLandedAt = 0; // 0 = "on ground" since selection, not a landing we watched

        acxClearTrail();
        acxEnsureTrackStyles();
        // Seed the breadcrumb with everything seen so far, so it is long from the first second.
        acxTrail = (acxHistory.get(targetId) || []).map((pt) => pt.slice());
        aircraftMarkers.forEach((m0) => {
            const e0 = m0.getElement && m0.getElement();
            if (e0) e0.classList.remove("hosac-ac-tracked");
        });
        const marker = aircraftMarkers.get(targetId);
        const lat = Number.isFinite(Number(meta.ac.lat))
            ? Number(meta.ac.lat)
            : (marker ? marker.getLatLng().lat : null);
        const lon = Number.isFinite(Number(meta.ac.lon))
            ? Number(meta.ac.lon)
            : (marker ? marker.getLatLng().lng : null);

        if (Number.isFinite(lat) && Number.isFinite(lon)) {
            acxAppendBreadcrumb(lat, lon);
            if (aircraftMap) {
                aircraftMap.panTo([lat, lon], { animate: true, duration: 0.4 });
                acxLastPanTime = performance.now();
            }
        }

        if (marker) marker.setOpacity(1);
        acxShowTrackPane();
        acxTrackLastMove = 0;
        acxTrackLastDraw = 0;
        if (Number.isFinite(lat) && Number.isFinite(lon)) acxUpdateTrackMap(lat, lon);
        acxUpdateTrackBar();
        syncFollowButtonUI();
        if (avioActiveId === targetId) updateAvioframeIfOpen();

        // Tracking (and its trail) now lasts until the user presses Stop. A long signal loss no longer
        // ends it: the trail is kept and the bar shows how long the aircraft has been silent.
        if (acxTrackTimer) clearInterval(acxTrackTimer);
        acxTrackTimer = setInterval(() => {
            if (acxTrackedId === null) return;
            acxUpdateTrackBar();
        }, 2000);
    }

    function stopAircraftTracking(recenter = false) {
        const prevId = acxTrackedId;
        acxTrackedId = null;
        acxTrackedName = "";
        acxTrackedSeen = 0;
        acxTrackLanded = false;
        acxTrackLandedAt = 0;
        if (acxTrackTimer) {
            clearInterval(acxTrackTimer);
            acxTrackTimer = null;
        }
        acxClearTrail();
        if (prevId && aircraftMarkers.has(prevId)) {
            const pm = aircraftMarkers.get(prevId);
            pm.setOpacity(1);
            const pe = pm.getElement && pm.getElement();
            if (pe) pe.classList.remove("hosac-ac-tracked");
        }
        acxHideTrackPane();
        acxUpdateTrackBar();
        syncFollowButtonUI();
        if (avioActiveId !== null) updateAvioframeIfOpen();

        if (recenter && aircraftMap) {
            const coords = getSafeCoords();
            aircraftMap.setView([coords.lat, coords.lon], aircraftMap.getZoom(), { animate: true });
        }
    }

    function toggleFollowAircraft() {
        if (acxTrackedId) {
            stopAircraftTracking(false);
        } else {
            const targetId = acxOpenId || avioActiveId || getNearestAircraftId();
            if (targetId) startAircraftTracking(targetId);
        }
    }

    function acxFollow(id, lat, lon) {
        if (id !== acxTrackedId) return;
        if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return;
        const m = aircraftMarkers.get(id);
        const el = m && m.getElement && m.getElement();
        if (el && !el.classList.contains("hosac-ac-tracked")) el.classList.add("hosac-ac-tracked");
        acxUpdateTrackMap(Number(lat), Number(lon));
    }

    function acxOnTrackedUpdate(ac) {
        if (!ac || getAircraftId(ac) !== acxTrackedId) return;
        acxTrackedSeen = Date.now();
        const marker = aircraftMarkers.get(acxTrackedId);
        if (marker) marker.setOpacity(1);
        const hasPos = Number.isFinite(Number(ac.lat)) && Number.isFinite(Number(ac.lon));
        const onGround = ac.alt_baro === "ground";
        if (onGround && !acxTrackLanded) {
            // Touchdown: record the landing point, then freeze the trail.
            if (hasPos) acxAppendBreadcrumb(Number(ac.lat), Number(ac.lon));
            acxTrackLanded = true;
            acxTrackLandedAt = Date.now();
        } else if (!onGround && acxTrackLanded && ac.alt_baro != null) {
            // Airborne again (go-around / touch-and-go / next leg): carry on drawing.
            acxTrackLanded = false;
            acxTrackLandedAt = 0;
        }
        if (hasPos) acxAppendBreadcrumb(Number(ac.lat), Number(ac.lon));
        acxUpdateTrackBar();
    }
    /* ------------------------------------------------------------------
       Avioframe Route-on-the-Map Modal & Avioframe OVERHEAD Board
       ------------------------------------------------------------------ */

    function ensureAvioframeStyles() {
        if (document.getElementById("avioframe-modal-styles")) return;
        const style = document.createElement("style");
        style.id = "avioframe-modal-styles";
        style.textContent = `
            #avioframe-modal {
                position: fixed;
                inset: 0;
                z-index: 10050;
                display: none;
                align-items: center;
                justify-content: center;
                padding: 16px;
                background: rgba(5, 8, 13, 0.82);
                backdrop-filter: blur(6px);
                font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
            }
            #avioframe-modal.open {
                display: flex;
            }
            .avio-frame-outer {
                width: min(1500px, 98vw);
                height: min(92vh, 920px);
                height: min(92dvh, 920px);
                max-height: 92vh;
                max-height: 92dvh;
                padding: 12px;
                border-radius: 6px;
                background: #17181a;
                border: 1px solid rgba(255, 255, 255, 0.14);
                box-shadow: 0 28px 70px rgba(0, 0, 0, 0.78);
                display: flex;
                flex-direction: column;
            }
            .avio-screen {
                flex: 1 1 auto;
                min-height: 0;
                display: grid;
                grid-template-columns: minmax(250px, 330px) minmax(0, 1fr);
                background: #f6f4ef;
                color: #111315;
                border-radius: 3px;
                overflow: hidden;
                position: relative;
            }
            .avio-left-pane {
                padding: 22px 24px 18px;
                display: flex;
                flex-direction: column;
                justify-content: space-between;
                background: #f8f6f1;
                border-right: 1px solid rgba(17, 19, 21, 0.12);
                position: relative;
            }
            .avio-top-bar {
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                gap: 10px;
            }
            .avio-airline-badge {
                font-size: 1.45rem;
                font-weight: 900;
                letter-spacing: -0.02em;
                color: #ea580c;
                line-height: 1.05;
            }
            .avio-airline-badge.is-generic {
                color: #1e293b;
                font-size: 1.15rem;
            }
            .avio-hdr-btns {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-shrink: 0;
            }
            .avio-btn {
                border: 1px solid rgba(17, 19, 21, 0.22);
                background: #ffffff;
                color: #111315;
                border-radius: 5px;
                padding: 4px 9px;
                font-size: 0.72rem;
                font-weight: 700;
                cursor: pointer;
                line-height: 1.2;
            }
            .avio-btn:hover {
                border-color: #ea580c;
                color: #ea580c;
            }
            .avio-btn.avio-btn--close {
                min-height: 44px;
                min-width: 96px;
                padding: 8px 18px;
                font-size: 1rem;
                border-width: 2px;
                touch-action: manipulation;
            }
            .avio-btn.is-active {
                background: #111315;
                color: #f8f6f1;
                border-color: #111315;
            }
            .avio-route-block {
                margin: 14px 0 10px;
            }
            .avio-route-codes {
                display: flex;
                align-items: baseline;
                gap: 8px;
                font-size: clamp(1.7rem, 3.1vw, 2.35rem);
                font-weight: 900;
                letter-spacing: -0.03em;
                color: #0f172a;
                line-height: 1.05;
            }
            .avio-route-arrow {
                font-size: 1.35rem;
                font-weight: 700;
                color: #475569;
            }
            .avio-route-cities {
                margin-top: 4px;
                display: flex;
                align-items: baseline;
                justify-content: space-between;
                gap: 10px;
                font-size: 0.88rem;
                color: #334155;
                font-weight: 500;
            }
            .avio-route-city-to {
                text-align: right;
            }
            .avio-telemetry-row {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 14px;
                padding-top: 12px;
                padding-bottom: 12px;
                border-top: 1px solid rgba(17, 19, 21, 0.14);
                border-bottom: 1px solid rgba(17, 19, 21, 0.14);
            }
            .avio-metric-lbl {
                font-size: 0.64rem;
                font-weight: 700;
                letter-spacing: 0.08em;
                text-transform: uppercase;
                color: #64748b;
            }
            .avio-metric-val {
                margin-top: 2px;
                font-size: 1.35rem;
                font-weight: 900;
                color: #0f172a;
                line-height: 1.1;
                font-variant-numeric: tabular-nums;
            }
            .avio-metric-unit {
                font-size: 0.72rem;
                font-weight: 700;
                color: #475569;
                margin-left: 3px;
            }
            .avio-atc {
                display: flex;
                align-items: baseline;
                gap: 8px;
                margin: 8px 0 2px;
                font-size: 0.72rem;
                font-weight: 700;
                color: #334155;
                font-variant-numeric: tabular-nums;
                white-space: nowrap;
                overflow: hidden;
            }
            .avio-atc-lbl {
                flex: none;
                padding: 1px 6px;
                border-radius: 4px;
                background: #0f172a;
                color: #facc15;
                font-size: 0.62rem;
                letter-spacing: 0.08em;
            }
            #avio-atc-text { overflow: hidden; text-overflow: ellipsis; }
            #avio-atc-listen { flex: none; margin-left: auto; color: #1d4ed8; text-decoration: none; }
            .avio-footer-meta {
                margin-top: 10px;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                font-size: 0.68rem;
                font-weight: 700;
                letter-spacing: 0.05em;
                text-transform: uppercase;
                color: #475569;
            }
            .avio-footer-meta a {
                color: #ea580c;
                text-decoration: none;
                font-weight: 700;
            }
            .avio-right-pane {
                position: relative;
                min-height: 300px;
                min-width: 0;
                background: #dbe4ec;
            }
            #avioframe-map {
                position: absolute;
                inset: 0;
                width: 100%;
                height: 100%;
                z-index: 1;
            }
            .avio-photo {
                position: relative;
                display: block;
                margin: 10px 0 4px;
                border-radius: 10px;
                overflow: hidden;
                background: #d8dee6;
                aspect-ratio: 16 / 10;
                max-height: 30vh;
                max-height: 30dvh;
                text-decoration: none;
            }
            .avio-photo[hidden] { display: none; }
            .avio-photo img {
                display: block;
                width: 100%;
                height: 100%;
                object-fit: cover;
            }
            .avio-photo-credit {
                position: absolute;
                left: 0;
                right: 0;
                bottom: 0;
                padding: 14px 8px 5px;
                font-size: 0.64rem;
                font-weight: 700;
                letter-spacing: 0.03em;
                color: #ffffff;
                background: linear-gradient(to top, rgba(0, 0, 0, 0.7), rgba(0, 0, 0, 0));
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .avio-progress {
                margin: 4px 0 14px;
            }
            .avio-progress-bar {
                height: 6px;
                border-radius: 999px;
                background: rgba(17, 19, 21, 0.14);
                overflow: hidden;
            }
            .avio-progress-bar span {
                display: block;
                height: 100%;
                width: 0;
                border-radius: 999px;
                background: #dc2626;
                transition: width 0.4s linear;
            }
            .avio-progress-text {
                display: flex;
                justify-content: space-between;
                gap: 8px;
                margin-top: 6px;
                font-size: 0.68rem;
                font-weight: 700;
                letter-spacing: 0.04em;
                text-transform: uppercase;
                color: #475569;
                font-variant-numeric: tabular-nums;
            }
            .leaflet-tooltip.avio-apt-label {
                background: #111315;
                color: #f8f6f1;
                border: 0;
                border-radius: 4px;
                padding: 2px 6px;
                font-size: 0.72rem;
                font-weight: 800;
                letter-spacing: 0.06em;
                box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
            }
            .leaflet-tooltip.avio-apt-label::before { display: none; }
            .avio-compass {
                position: absolute;
                top: 12px;
                right: 12px;
                z-index: 450;
                width: 34px;
                height: 34px;
                border-radius: 999px;
                background: rgba(248, 246, 241, 0.92);
                border: 1px solid rgba(17, 19, 21, 0.25);
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 0.72rem;
                font-weight: 900;
                color: #0f172a;
                box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
                pointer-events: none;
            }
            .avio-zoom {
                position: absolute;
                top: 56px;
                right: 12px;
                z-index: 450;
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .avio-zoom-btn {
                width: 34px;
                height: 34px;
                padding: 0;
                border-radius: 8px;
                background: rgba(248, 246, 241, 0.95);
                border: 1px solid rgba(17, 19, 21, 0.25);
                color: #0f172a;
                font: 800 1.2rem/1 system-ui, -apple-system, sans-serif;
                cursor: pointer;
                box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
            }
            .avio-zoom-btn:hover { background: #ffffff; }
            .avio-zoom-btn:disabled { opacity: 0.4; cursor: default; }
            .avio-brand-stamp {
                margin-top: 8px;
                text-align: center;
                font-size: 0.72rem;
                letter-spacing: 0.36em;
                color: rgba(255, 255, 255, 0.36);
                font-weight: 600;
                user-select: none;
            }

            /* Avioframe OVERHEAD Board */
            #acx-overhead-board {
                position: fixed;
                inset: 0;
                z-index: 10045;
                display: none;
                align-items: center;
                justify-content: center;
                padding: 16px;
                background: rgba(5, 8, 13, 0.84);
                backdrop-filter: blur(6px);
                font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
            }
            #acx-overhead-board.open {
                display: flex;
            }
            .acx-board-frame {
                width: min(960px, 96vw);
                max-height: 88vh;
                max-height: 88dvh;
                padding: 12px;
                border-radius: 6px;
                background: #17181a;
                border: 1px solid rgba(255, 255, 255, 0.14);
                box-shadow: 0 28px 70px rgba(0, 0, 0, 0.82);
                display: flex;
                flex-direction: column;
            }
            .acx-board-screen {
                flex: 1 1 auto;
                min-height: 0;
                display: flex;
                flex-direction: column;
                background: #232220;
                color: #e5e2dc;
                padding: 20px 24px 16px;
                border-radius: 3px;
                overflow: hidden;
            }
            .acx-board-top {
                display: flex;
                align-items: baseline;
                justify-content: space-between;
                gap: 12px;
                padding-bottom: 10px;
                border-bottom: 1px solid #d4a13a;
            }
            .acx-board-title {
                font-size: clamp(1.3rem, 2.5vw, 1.75rem);
                font-weight: 800;
                letter-spacing: 0.08em;
                color: #e0ad3b;
                line-height: 1;
            }
            .acx-board-right {
                display: flex;
                align-items: center;
                gap: 14px;
                font-size: 0.88rem;
                font-weight: 700;
                letter-spacing: 0.08em;
                color: #d6d3cd;
            }
            .acx-board-close {
                background: #17181a;
                color: #e5e2dc;
                border: 1px solid rgba(255, 255, 255, 0.24);
                border-width: 2px;
                border-radius: 5px;
                min-height: 44px;
                min-width: 96px;
                padding: 8px 18px;
                font-size: 1rem;
                font-weight: 700;
                cursor: pointer;
                touch-action: manipulation;
            }
            .acx-board-close:hover {
                border-color: #e0ad3b;
                color: #e0ad3b;
            }
            .acx-board-scroll {
                flex: 1 1 auto;
                overflow-y: auto;
                margin-top: 6px;
            }
            .acx-board-table {
                width: 100%;
                border-collapse: collapse;
                font-variant-numeric: tabular-nums;
            }
            .acx-board-table th {
                text-align: left;
                padding: 10px 8px;
                font-size: 0.72rem;
                font-weight: 700;
                letter-spacing: 0.1em;
                color: #9e9a92;
                border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            }
            .acx-board-table th.num,
            .acx-board-table td.num {
                text-align: right;
            }
            .acx-board-table td {
                padding: 9px 8px;
                font-size: 0.88rem;
                border-bottom: 1px solid rgba(255, 255, 255, 0.06);
                color: #e5e2dc;
            }
            .acx-board-row {
                background: rgba(255, 255, 255, 0.02);
                cursor: pointer;
                transition: background-color 0.12s ease;
            }
            .acx-board-row:hover {
                background: rgba(224, 173, 59, 0.12);
            }
            .acx-board-flight {
                color: #e0ad3b;
                font-weight: 700;
                letter-spacing: 0.04em;
            }
            .acx-trend-in { color: #34d399; font-size: 0.76rem; margin-left: 4px; }
            .acx-trend-out { color: #fbbf24; font-size: 0.76rem; margin-left: 4px; }

            /* Layout with the view from the aircraft: details (top left) and map + trail (bottom left)
               share the left column; the 3D view fills the right. */
            .avio-screen {
                grid-template-columns: minmax(300px, 34%) minmax(0, 1fr);
                grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
                grid-template-areas: "info view" "map view";
            }
            .avio-left-pane {
                grid-area: info;
                min-height: 0;
                overflow-y: auto;
                padding: 12px 16px 10px;
                gap: 6px;
                border-bottom: 1px solid rgba(17, 19, 21, 0.12);
            }
            .avio-left-pane .avio-airline-badge { font-size: 1.1rem; }
            .avio-left-pane .avio-route-codes { font-size: clamp(1.5rem, 3.2vh, 2.2rem); line-height: 1.05; }
            .avio-left-pane .avio-photo { margin: 4px 0 2px; aspect-ratio: auto; height: clamp(70px, 14vh, 140px); flex: 0 0 auto; }
            .avio-left-pane .avio-photo img { width: 100%; height: 100%; object-fit: cover; }
            .avio-left-pane .avio-metric-val { font-size: clamp(1.1rem, 2.6vh, 1.6rem); }
            .avio-right-pane {
                grid-area: map;
                min-height: 0;
                border-right: 1px solid rgba(17, 19, 21, 0.12);
            }
            .avio-view-pane {
                grid-area: view;
                position: relative;
                min-width: 0;
                min-height: 0;
                background: #0b1220;
            }

            @media (max-width: 760px) {
                .avio-screen {
                    grid-template-columns: 1fr;
                    grid-template-rows: auto minmax(200px, 1fr) minmax(220px, 1fr);
                    grid-template-areas: "info" "view" "map";
                }
                .avio-left-pane {
                    border-right: none;
                    border-bottom: 1px solid rgba(17, 19, 21, 0.12);
                    padding: 16px 18px 14px;
                }
                .avio-right-pane {
                    min-height: 260px;
                }
                .acx-board-screen {
                    padding: 14px 12px;
                }
                .acx-board-table th,
                .acx-board-table td {
                    padding: 7px 5px;
                    font-size: 0.78rem;
                }
            }
        `;
        document.head.appendChild(style);
    }

    function ensureAvioframeModal() {
        ensureAvioframeStyles();
        if (avioModalEl) return avioModalEl;

        const modal = document.createElement("div");
        modal.id = "avioframe-modal";
        modal.setAttribute("role", "dialog");
        modal.setAttribute("aria-modal", "true");
        modal.setAttribute("aria-labelledby", "avio-route-codes");

        modal.innerHTML = `
            <div class="avio-frame-outer">
                <div class="avio-screen">
                    <div class="avio-left-pane">
                        <div>
                            <div class="avio-top-bar">
                                <div id="avio-airline-badge" class="avio-airline-badge is-generic">AIRCRAFT</div>
                                <div class="avio-hdr-btns">
                                    <button type="button" id="avioframe-follow-btn" class="avio-btn">Follow</button>
                                    <button type="button" id="avioframe-close-btn" class="avio-btn avio-btn--close" aria-label="Close aircraft card">✕ Close</button>
                                </div>
                            </div>
                            <div class="avio-route-block">
                                <div id="avio-route-codes" class="avio-route-codes">
                                    <span id="avio-from-code">---</span>
                                    <span class="avio-route-arrow">→</span>
                                    <span id="avio-to-code">---</span>
                                </div>
                                <div class="avio-route-cities">
                                    <span id="avio-from-name">Origin</span>
                                    <span id="avio-to-name" class="avio-route-city-to">Destination</span>
                                </div>
                            </div>
                        </div>

                        <a id="avio-photo" class="avio-photo" href="#" target="_blank" rel="noopener noreferrer" hidden>
                            <img id="avio-photo-img" alt="Aircraft photo" referrerpolicy="no-referrer" />
                            <span id="avio-photo-credit" class="avio-photo-credit"></span>
                        </a>

                        <div id="avio-progress" class="avio-progress" style="visibility:hidden">
                            <div class="avio-progress-bar"><span id="avio-progress-fill"></span></div>
                            <div class="avio-progress-text">
                                <span id="avio-prog-flown">&mdash;</span>
                                <span id="avio-prog-togo">&mdash;</span>
                            </div>
                        </div>

                        <div>
                            <div class="avio-telemetry-row">
                                <div>
                                    <div class="avio-metric-lbl">Altitude</div>
                                    <div id="avio-stat-alt" class="avio-metric-val">—</div>
                                </div>
                                <div>
                                    <div class="avio-metric-lbl">Ground Speed</div>
                                    <div id="avio-stat-spd" class="avio-metric-val">—</div>
                                </div>
                            </div>
                            <div id="avio-atc" class="avio-atc" style="display:none">
                                <span class="avio-atc-lbl">ATC</span>
                                <span id="avio-atc-text">&mdash;</span>
                                <a id="avio-atc-listen" href="#" target="_blank" rel="noopener noreferrer" style="display:none">Listen ↗</a>
                            </div>
                            <div class="avio-footer-meta">
                                <span id="avio-caption">LIVE TELEMETRY</span>
                                <a id="avioframe-photo-link" href="#" target="_blank" rel="noopener noreferrer">Photos ↗</a>
                            </div>
                        </div>
                    </div>

                    <div class="avio-view-pane" id="avio-view-pane"></div>

                    <div class="avio-right-pane">
                        <div id="avioframe-map"></div>
                        <div class="avio-compass" aria-hidden="true">N</div>
                        <div class="avio-zoom" id="avio-zoom">
                            <button type="button" class="avio-zoom-btn" id="avio-zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
                            <button type="button" class="avio-zoom-btn" id="avio-zoom-out" title="Zoom out" aria-label="Zoom out">&minus;</button>
                        </div>
                    </div>
                </div>
                <div class="avio-brand-stamp">A V I O F R A M E</div>
            </div>
        `;

        document.body.appendChild(modal);
        avioModalEl = modal;

        modal.addEventListener("click", (e) => {
            if (e.target === modal) closeAvioframeModal();
        });

        document.getElementById("avioframe-close-btn")?.addEventListener("click", closeAvioframeModal);
        document.getElementById("avioframe-follow-btn")?.addEventListener("click", () => {
            if (!avioActiveId) return;
            if (acxTrackedId === avioActiveId) {
                stopAircraftTracking(false);
            } else {
                const fid = avioActiveId;
                startAircraftTracking(fid);
                if (acxTrackedId === fid) {
                    avioOpenedFromBoard = false;
                    closeAvioframeModal();
                    return;
                }
            }
            updateAvioframeIfOpen();
        });

        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && avioModalEl && avioModalEl.classList.contains("open")) {
                closeAvioframeModal();
            }
        });

        return modal;
    }

    async function resolveAirportCoords(airport) {
        if (!airport) return null;
        if (Number.isFinite(Number(airport.lat)) && Number.isFinite(Number(airport.lon))) {
            return { lat: Number(airport.lat), lon: Number(airport.lon) };
        }
        const key = String(airport.icao || airport.code || "").trim().toUpperCase();
        if (!key) return null;
        if (avioAirportCoordCache.has(key)) return avioAirportCoordCache.get(key);

        try {
            const res = await fetch(`https://hexdb.io/api/v1/airport/icao/${encodeURIComponent(key)}`);
            if (res.ok) {
                const data = await res.json();
                const lat = Number(data.latitude ?? data.lat);
                const lon = Number(data.longitude ?? data.lon);
                if (Number.isFinite(lat) && Number.isFinite(lon)) {
                    const pt = { lat, lon };
                    avioAirportCoordCache.set(key, pt);
                    return pt;
                }
            }
        } catch (_) {}
        avioAirportCoordCache.set(key, null);
        return null;
    }

    function bindAvioZoomButtons() {
        const wrap = document.getElementById("avio-zoom");
        const btnIn = document.getElementById("avio-zoom-in");
        const btnOut = document.getElementById("avio-zoom-out");
        if (!wrap || !btnIn || !btnOut || !avioMap) return;
        L.DomEvent.disableClickPropagation(wrap);
        L.DomEvent.disableScrollPropagation(wrap);
        btnIn.addEventListener("click", () => avioMap && avioMap.zoomIn());
        btnOut.addEventListener("click", () => avioMap && avioMap.zoomOut());
        const sync = () => {
            if (!avioMap) return;
            const z = avioMap.getZoom();
            btnIn.disabled = z >= avioMap.getMaxZoom();
            btnOut.disabled = z <= avioMap.getMinZoom();
        };
        avioMap.on("zoomend", sync);
        avioMap.whenReady(sync);
    }

    function ensureAvioframeMap(lat, lon) {
        if (typeof L === "undefined") return null;
        const container = document.getElementById("avioframe-map");
        if (!container) return null;

        const safeLat = Number.isFinite(Number(lat)) ? Number(lat) : 51.725;
        const safeLon = Number.isFinite(Number(lon)) ? Number(lon) : -2.533;

        if (!avioMap) {
            avioMap = L.map("avioframe-map", { zoomControl: false, zoomSnap: FINE_ZOOM.snap, zoomDelta: FINE_ZOOM.delta, wheelPxPerZoomLevel: FINE_ZOOM.wheelPx }).setView([safeLat, safeLon], 6);
            window.avioMap = avioMap;
            bindAvioZoomButtons();
            L.tileLayer(OSM_TILE_URL, {
                attribution: OSM_ATTRIBUTION,
                maxZoom: 18
            }).addTo(avioMap);
            avioLayerGroup = L.layerGroup().addTo(avioMap);
        }

        if (typeof avioMap.invalidateSize === "function") {
            setTimeout(() => avioMap && avioMap.invalidateSize(), 70);
        }

        return avioMap;
    }

    /* ---- Avioframe live flight path helpers ---- */

    function toRadians(d) { return (d * Math.PI) / 180; }
    function toDegrees(r) { return (r * 180) / Math.PI; }

    function greatCircleNm(a, b) {
        return haversineMiles(a.lat, a.lon, b.lat, b.lon) / MILES_PER_NM;
    }

    // Points along the great-circle between a and b (what a real flight plan looks like on a flat map).
    function greatCirclePoints(a, b, maxStepNm = 25) {
        const lat1 = toRadians(a.lat), lon1 = toRadians(a.lon);
        const lat2 = toRadians(b.lat), lon2 = toRadians(b.lon);
        const d = 2 * Math.asin(Math.sqrt(
            Math.sin((lat2 - lat1) / 2) ** 2 +
            Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2
        ));
        if (!Number.isFinite(d) || d < 1e-6 || d > 3.1) {
            return [[a.lat, a.lon], [b.lat, b.lon]];
        }
        const steps = Math.max(2, Math.min(120, Math.ceil((d * 3440.065) / maxStepNm)));
        const pts = [];
        let prevLon = null;
        for (let i = 0; i <= steps; i++) {
            const f = i / steps;
            const A = Math.sin((1 - f) * d) / Math.sin(d);
            const B = Math.sin(f * d) / Math.sin(d);
            const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
            const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
            const z = A * Math.sin(lat1) + B * Math.sin(lat2);
            const lat = toDegrees(Math.atan2(z, Math.sqrt(x * x + y * y)));
            let lon = toDegrees(Math.atan2(y, x));
            if (prevLon !== null) {
                while (lon - prevLon > 180) lon -= 360;
                while (lon - prevLon < -180) lon += 360;
            }
            prevLon = lon;
            pts.push([lat, lon]);
        }
        return pts;
    }

    function buildAvioPlaneIcon(ac, heading) {
        ensureAircraftIconStyles();
        const size = 36;
        return L.divIcon({
            className: "avio-plane-pin",
            iconSize: [size, size],
            iconAnchor: [size / 2, size / 2],
            html: `<div class="avio-plane-rot" style="transform:rotate(${normalizeDeg(heading)}deg)">${aircraftSvg(getAircraftShape(ac), "#dc2626", size, "#ffffff")}</div>`
        });
    }

    function avioCurrentMeta() {
        return (avioActiveId && aircraftMetaCache.get(avioActiveId)) || avioLastMeta || null;
    }

    function avioCurrentPos() {
        const anim = avioActiveId ? aircraftAnimations.get(avioActiveId) : null;
        if (anim && Number.isFinite(anim.curLat) && Number.isFinite(anim.curLon)) {
            return { lat: anim.curLat, lon: anim.curLon };
        }
        if (avioLastPos) return avioLastPos;
        const meta = avioCurrentMeta();
        if (meta && meta.ac && Number.isFinite(Number(meta.ac.lat)) && Number.isFinite(Number(meta.ac.lon))) {
            return { lat: Number(meta.ac.lat), lon: Number(meta.ac.lon) };
        }
        return null;
    }

    function setAvioPhoto(photo) {
        const wrap = document.getElementById("avio-photo");
        const img = document.getElementById("avio-photo-img");
        const credit = document.getElementById("avio-photo-credit");
        if (!wrap || !img) return;

        if (photo && photo.found && photo.imageUrl) {
            img.onload = () => { wrap.hidden = false; };
            img.onerror = () => {
                wrap.hidden = true;
                // A specific-airframe image failed: fall back to a photo of the type.
                if (photo.representative) return;
                const forId = avioPhotoFor;
                const meta = avioCurrentMeta();
                if (!meta || !meta.ac) return;
                acxTypePhoto(meta.ac).then((typeHit) => {
                    if (typeHit && avioPhotoFor === forId) setAvioPhoto(typeHit);
                });
            };
            img.src = photo.imageUrl;
            if (photo.pageUrl) wrap.href = photo.pageUrl;
            if (credit) {
                credit.textContent = `📷 ${photo.photographer ? `${photo.photographer} · ` : ""}${photo.source || "Planespotters"}`;
            }
        } else {
            wrap.hidden = true;
            img.removeAttribute("src");
        }
    }

    function resetAvioState() {
        setAvioPhoto(null);
        avioRenderToken += 1;
        if (avioOutOfRange && avioActiveId) {
            aircraftAnimations.delete(avioActiveId);
            aircraftHeadingState.delete(avioActiveId);
        }
        avioTrail = [];
        avioOrigPt = null;
        avioDestPt = null;
        avioOrigPts = [];
        avioPlaneMarker = null;
        avioSolidLine = null;
        avioDottedLine = null;
        avioFitMode = 0;
        avioLastLineUpdate = 0;
        avioOutOfRange = false;
        avioLastMeta = null;
        avioLastPos = null;
        if (avioLayerGroup) avioLayerGroup.clearLayers();
    }

    /* ------------------------------------------------------------------
       ATC strip: which air traffic unit the aircraft is most likely talking to, and its published
       frequency (OurAirports data, data/atc-frequencies.json, UK and Ireland). It's a best guess from
       position and height, not the aircraft's actual frequency. UK airband audio can't legally be
       streamed, so "Listen" only appears for a destination or origin outside the UK, and opens
       LiveATC's own site (its streams may not be played inside other apps).
       ------------------------------------------------------------------ */
    let atcData = null, atcLoading = null, atcLastAt = 0, atcLastKey = "";
    function loadAtcData() {
        if (atcData || atcLoading) return;
        const v = window.HOSAC_VERSION ? `?v=${encodeURIComponent(window.HOSAC_VERSION)}` : "";
        atcLoading = fetch(`data/atc-frequencies.json${v}`)
            .then((r) => (r.ok ? r.json() : null))
            .then((j) => { atcData = j && Array.isArray(j.airports) ? j.airports : []; })
            .catch(() => { atcData = []; })
            .finally(() => { atcLoading = null; });
    }
    function atcShortName(name) {
        return String(name || "")
            .replace(/\b(International|Airport|Aerodrome|Airfield|Heliport|Regional)\b/gi, "")
            .replace(/^London\s+(?=\S)/i, (m, o, str) => (/^London\s+(Heathrow|Gatwick|Stansted|Luton|City|Southend|Oxford|Biggin)/i.test(str) ? "" : m))
            .replace(/\s{2,}/g, " ").trim();
    }
    function atcPick(ap, kinds) {
        for (const k of kinds) if (ap[4][k] && ap[4][k].length) return { kind: k, freq: ap[4][k][0] };
        return null;
    }
    const ATC_WORD = { TWR: "Tower", GND: "Ground", APP: "Approach", INFO: "Radio", ATIS: "ATIS" };
    function atcGuess(ac, lat, lon) {
        if (!atcData || !atcData.length) return null;
        const onGround = ac.alt_baro === "ground";
        const alt = onGround ? 0 : Number(ac.alt_baro);
        const near = atcData
            .map((a) => ({ a, nm: haversineMiles(lat, lon, a[2], a[3]) / MILES_PER_NM }))
            .sort((x, y) => x.nm - y.nm);
        const say = (n, p) => ({ text: `${atcShortName(n.a[1])} ${ATC_WORD[p.kind]} ${p.freq}`, icao: n.a[0] });
        if (onGround) {
            const n = near[0];
            const p = n && n.nm <= 3 && atcPick(n.a, ["GND", "TWR", "INFO"]);
            return p ? say(n, p) : null;
        }
        if (!Number.isFinite(alt)) return null;
        if (alt < 3000) {
            const n = near.find((x) => x.nm <= 8 && atcPick(x.a, ["TWR", "INFO"]));
            if (n) return say(n, atcPick(n.a, ["TWR", "INFO"]));
        }
        if (alt < 10000) {
            const dest = avioActiveRoute && avioActiveRoute.to && avioActiveRoute.to.icao;
            const d = dest && near.find((x) => x.a[0] === dest && x.nm <= 40 && atcPick(x.a, ["APP"]));
            const n = d || near.find((x) => x.nm <= 30 && atcPick(x.a, ["APP"]));
            if (n) return say(n, atcPick(n.a, ["APP"]));
        }
        // En route: the area control centre (sector frequencies change too often to list).
        if (lon < -15 || (lat > 61 && lon < -10)) return { text: "Shanwick Oceanic · HF / datalink" };
        const nearest = near[0];
        if (nearest && /^EI/.test(nearest.a[0]) && !/^EG/.test(nearest.a[0])) return { text: "Shannon Control · sector frequency varies" };
        return { text: `${lat > 55 ? "Scottish" : "London"} Control · sector frequency varies` };
    }
    function updateAvioAtc(lat, lon) {
        const wrap = document.getElementById("avio-atc");
        if (!wrap) return;
        const now = Date.now();
        if (now - atcLastAt < 5000) return;
        atcLastAt = now;
        loadAtcData();
        const meta = avioCurrentMeta();
        const ac = meta && meta.ac;
        const g = ac ? atcGuess(ac, lat, lon) : null;
        const route = avioActiveRoute;
        const abroad = [route && route.to && route.to.icao, route && route.from && route.from.icao]
            .find((c) => /^[A-Z]{4}$/.test(c || "") && !/^EG/.test(c));
        const key = `${g ? g.text : ""}|${abroad || ""}`;
        if (key === atcLastKey) return;
        atcLastKey = key;
        const textEl = document.getElementById("avio-atc-text");
        const listenEl = document.getElementById("avio-atc-listen");
        if (textEl) textEl.textContent = g ? g.text : "";
        if (listenEl) {
            listenEl.style.display = abroad ? "" : "none";
            if (abroad) {
                listenEl.href = `https://www.liveatc.net/search/?icao=${encodeURIComponent(abroad)}`;
                listenEl.textContent = `Listen ${abroad} ↗`;
                listenEl.title = `Search LiveATC for ${abroad} (opens LiveATC's site)`;
            }
        }
        wrap.style.display = g || abroad ? "flex" : "none";
    }

    function updateAvioProgress(lat, lon) {
        const wrap = document.getElementById("avio-progress");
        if (!wrap) return;
        if (!avioOrigPt || !avioDestPt) {
            wrap.style.visibility = "hidden";
            return;
        }
        const here = { lat, lon };
        const flown = greatCircleNm(avioOrigPt, here);
        const togo = greatCircleNm(here, avioDestPt);
        const total = flown + togo;
        const pct = total > 0 ? Math.max(0, Math.min(100, (flown / total) * 100)) : 0;

        const fillEl = document.getElementById("avio-progress-fill");
        const flownEl = document.getElementById("avio-prog-flown");
        const togoEl = document.getElementById("avio-prog-togo");
        if (fillEl) fillEl.style.width = `${pct.toFixed(1)}%`;
        if (flownEl) flownEl.textContent = `${Math.round(flown).toLocaleString()} nm flown`;

        let eta = "";
        const meta = avioCurrentMeta();
        const gs = meta && meta.ac ? Number(meta.ac.gs) : NaN;
        if (Number.isFinite(gs) && gs > 80) {
            const mins = (togo / gs) * 60;
            eta = mins >= 60 ? ` · ${Math.floor(mins / 60)}h ${Math.round(mins % 60)}m` : ` · ${Math.round(mins)} min`;
        }
        if (togoEl) togoEl.textContent = `${Math.round(togo).toLocaleString()} nm to go${eta}`;
        wrap.style.visibility = "visible";
    }

    // Called every animation frame while the Avioframe is open (see stepAircraftAnimations)
    // and after every ADS-B poll. Moves the plane, extends the solid "flown" line and
    // re-draws the dotted "still to fly" line from the aircraft's current position.
    function updateAvioframeLive(lat, lon, heading, force = false) {
        if (!avioMap || !avioActiveId || !Number.isFinite(lat) || !Number.isFinite(lon)) return;

        avioLastPos = { lat, lon };
        if (Number.isFinite(heading)) avioHeading = heading;

        if (avioPlaneMarker) {
            avioPlaneMarker.setLatLng([lat, lon]);
            const el = avioPlaneMarker.getElement && avioPlaneMarker.getElement();
            const rot = el && el.querySelector(".avio-plane-rot");
            if (rot) rot.style.transform = `rotate(${avioHeading}deg)`;
        }

        const now = performance.now();
        if (!force && now - avioLastLineUpdate < 400) return;
        avioLastLineUpdate = now;

        const prev = avioTrail[avioTrail.length - 1];
        if (!prev || haversineMiles(prev[0], prev[1], lat, lon) * 1609.34 > 250) {
            avioTrail.push([lat, lon]);
            if (avioTrail.length > 2000) avioTrail.splice(1, avioTrail.length - 2000);
        }

        if (avioSolidLine) {
            const solid = avioOrigPts.length ? avioOrigPts.concat(avioTrail) : avioTrail.slice();
            solid.push([lat, lon]);
            avioSolidLine.setLatLngs(solid);
        }
        if (avioDottedLine && avioDestPt) {
            avioDottedLine.setLatLngs(greatCirclePoints({ lat, lon }, avioDestPt));
        }

        updateAvioProgress(lat, lon);
        updateAvioAtc(lat, lon);

        // No route known: keep the aircraft on screen by gently panning when it nears the edge.
        if (!avioDestPt && avioFitMode > 0) {
            try {
                if (!avioMap.getBounds().pad(-0.2).contains([lat, lon])) {
                    avioMap.panTo([lat, lon], { animate: true, duration: 0.6 });
                }
            } catch (_) {}
        }
    }

    function buildAvioLayers(ac, origPt, destPt) {
        if (!avioLayerGroup) return;
        avioLayerGroup.clearLayers();

        const pos = avioCurrentPos();
        const first = avioTrail[0] || (pos ? [pos.lat, pos.lon] : null);
        avioOrigPts = origPt && first ? greatCirclePoints(origPt, { lat: first[0], lon: first[1] }) : [];

        // Dotted = still to fly, solid = already flown.
        avioDottedLine = destPt
            ? L.polyline([], {
                color: "#dc2626",
                weight: 4,
                opacity: 0.95,
                dashArray: "1 10",
                lineCap: "round",
                interactive: false
            }).addTo(avioLayerGroup)
            : null;

        avioSolidLine = L.polyline([], {
            color: "#dc2626",
            weight: 3.5,
            opacity: 0.95,
            lineCap: "round",
            lineJoin: "round",
            interactive: false
        }).addTo(avioLayerGroup);

        const airportMarker = (pt, route) => {
            if (!pt) return;
            const label = String((route && (route.code || route.icao)) || "").trim();
            const m = L.circleMarker([pt.lat, pt.lon], {
                radius: 6,
                color: "#ffffff",
                weight: 2,
                fillColor: "#991b1b",
                fillOpacity: 1,
                interactive: false
            }).addTo(avioLayerGroup);
            if (label) {
                m.bindTooltip(label, { permanent: true, direction: "top", offset: [0, -6], className: "avio-apt-label" });
            }
        };
        airportMarker(origPt, avioActiveRoute && avioActiveRoute.from);
        airportMarker(destPt, avioActiveRoute && avioActiveRoute.to);

        const heading = pos && Number.isFinite(avioHeading) ? avioHeading : normalizeDeg(ac && ac.track);
        avioPlaneMarker = pos
            ? L.marker([pos.lat, pos.lon], {
                icon: buildAvioPlaneIcon(ac, heading),
                interactive: false,
                zIndexOffset: 1000
            }).addTo(avioLayerGroup)
            : null;
    }

    async function renderAvioframeRouteGeometry(id, route) {
        if (!avioMap || !avioLayerGroup || !id || id !== avioActiveId) return;
        const token = ++avioRenderToken;

        const meta = avioCurrentMeta();
        const ac = meta && meta.ac;
        const pos = avioCurrentPos();
        if (!ac || !pos) return;

        try { avioMap.invalidateSize(false); } catch (_) {}
        if (!avioTrail.length) avioTrail.push([pos.lat, pos.lon]);

        const hasRoute = Boolean(route && route.from && route.to);

        // Show the aircraft straight away while airport coordinates are looked up.
        if (!avioPlaneMarker) {
            buildAvioLayers(ac, null, null);
            updateAvioframeLive(pos.lat, pos.lon, undefined, true);
        }

        let origPt = null;
        let destPt = null;
        if (hasRoute) {
            [origPt, destPt] = await Promise.all([
                resolveAirportCoords(route.from),
                resolveAirportCoords(route.to)
            ]);
            if (token !== avioRenderToken || id !== avioActiveId) return;
        }

        avioOrigPt = origPt;
        avioDestPt = destPt;
        buildAvioLayers(ac, origPt, destPt);

        const cur = avioCurrentPos() || pos;
        updateAvioframeLive(cur.lat, cur.lon, undefined, true);

        try { avioMap.invalidateSize(false); } catch (_) {}
        if (origPt && destPt) {
            if (avioFitMode < 2) {
                avioMap.fitBounds(
                    L.latLngBounds([[origPt.lat, origPt.lon], [destPt.lat, destPt.lon], [cur.lat, cur.lon]]),
                    { padding: [48, 48], maxZoom: 9 }
                );
                avioFitMode = 2;
            }
        } else if (avioFitMode < 1) {
            avioMap.setView([cur.lat, cur.lon], 8);
            avioFitMode = 1;
        }
    }

    function updateAvioframeIfOpen() {
        if (!avioModalEl || !avioModalEl.classList.contains("open") || !avioActiveId) return;
        const meta = aircraftMetaCache.get(avioActiveId) || (avioOutOfRange ? avioLastMeta : null);
        if (!meta || !meta.ac) return;

        const ac = meta.ac;
        const callsign = meta.callsign || (ac.flight || "").trim() || ac.r || ac.hex || "Unknown";
        const airline = acxAirlineName(ac);
        const route = avioActiveRoute || getCachedRouteForAircraft(ac);
        const displayAirline = (route && route.airline) || airline || "LIVE AIRCRAFT";

        const badgeEl = document.getElementById("avio-airline-badge");
        if (badgeEl) {
            badgeEl.textContent = displayAirline;
            badgeEl.classList.toggle("is-generic", !airline && !(route && route.airline));
        }

        const followBtn = document.getElementById("avioframe-follow-btn");
        if (followBtn) {
            const isFollowing = acxTrackedId === avioActiveId;
            followBtn.textContent = isFollowing ? "Following" : "Follow";
            followBtn.classList.toggle("is-active", isFollowing);
        }

        const fromCodeEl = document.getElementById("avio-from-code");
        const fromNameEl = document.getElementById("avio-from-name");
        const toCodeEl = document.getElementById("avio-to-code");
        const toNameEl = document.getElementById("avio-to-name");

        if (route && route.from && route.to) {
            if (fromCodeEl) fromCodeEl.textContent = route.from.code || route.from.icao || "---";
            if (fromNameEl) fromNameEl.textContent = route.from.name || route.from.code || "Origin";
            if (toCodeEl) toCodeEl.textContent = route.to.code || route.to.icao || "---";
            if (toNameEl) toNameEl.textContent = route.to.name || route.to.code || "Destination";
        } else {
            if (fromCodeEl) fromCodeEl.textContent = "---";
            if (fromNameEl) fromNameEl.textContent = "Origin";
            if (toCodeEl) toCodeEl.textContent = "---";
            const svc = getEmergencyService(ac);
            if (fromNameEl && svc) fromNameEl.textContent = svc === "AIR AMB" ? "Air ambulance" : svc === "POLICE" ? "Police" : "Search & rescue";
            if (toNameEl) toNameEl.textContent = svc ? "On task · no fixed route" : normalizeRouteLookupCallsign(callsign) ? "Route unavailable" : "No route";
        }

        const altEl = document.getElementById("avio-stat-alt");
        if (altEl) {
            if (ac.alt_baro === "ground") {
                altEl.innerHTML = `GND`;
            } else if (ac.alt_baro != null) {
                altEl.innerHTML = `${Number(ac.alt_baro).toLocaleString()}<span class="avio-metric-unit">FT</span>`;
            } else {
                altEl.textContent = "—";
            }
        }

        const spdEl = document.getElementById("avio-stat-spd");
        if (spdEl) {
            const kts = Number(ac.gs);
            if (Number.isFinite(kts)) {
                spdEl.innerHTML = `${Math.round(kts)}<span class="avio-metric-unit">KTS</span>`;
            } else {
                spdEl.textContent = "—";
            }
        }

        const capEl = document.getElementById("avio-caption");
        if (capEl) {
            const cap = acxCaption(ac, callsign);
            const svcLabel = getEmergencyService(ac);
            const outCircle = Boolean(meta && meta.outsideCircle);
            capEl.textContent = avioOutOfRange
                ? `SIGNAL LOST · ${callsign}`
                : outCircle ? `OUTSIDE CIRCLE · ${callsign}`
                : `${svcLabel ? `${svcLabel} · ` : ""}${cap || callsign}`;
        }

        const livePos = avioCurrentPos();
        if (livePos) updateAvioframeLive(livePos.lat, livePos.lon, undefined, true);

        if (window.HOSAC_AircraftView) window.HOSAC_AircraftView.update(ac, avioOutOfRange);

        const linkEl = document.getElementById("avioframe-photo-link");
        if (linkEl) linkEl.href = acxPlanespottersGalleryUrl(ac);
    }

    async function openAvioframeForAircraft(id, fromBoard = false) {
        const targetId = id || getNearestAircraftId();
        if (!targetId) return;
        const meta = aircraftMetaCache.get(targetId);
        if (!meta || !meta.ac) return;

        ensureAvioframeModal();
        resetAvioState();
        avioActiveId = targetId;
        avioOpenedFromBoard = Boolean(fromBoard);
        avioActiveRoute = getCachedRouteForAircraft(meta.ac);
        avioPhotoFor = targetId;
        avioHeading = aircraftHeadingState.has(targetId)
            ? aircraftHeadingState.get(targetId)
            : normalizeDeg(meta.ac.track);

        avioModalEl.classList.add("open");
        ensureAvioframeMap(meta.ac.lat, meta.ac.lon);
        updateAvioframeIfOpen();
        if (window.HOSAC_AircraftView) {
            window.HOSAC_AircraftView.open(document.getElementById("avio-view-pane"), meta.ac);
        }
        renderAvioframeRouteGeometry(targetId, avioActiveRoute);

        fetchAdsbdbAircraft(meta.ac).then(() => {
            if (avioActiveId === targetId) updateAvioframeIfOpen();
        });

        fetchAircraftPhoto(meta.ac).then((photo) => {
            if (avioActiveId !== targetId || avioPhotoFor !== targetId) return;
            const linkEl = document.getElementById("avioframe-photo-link");
            if (linkEl && photo && photo.pageUrl) {
                linkEl.href = photo.pageUrl;
            }
            setAvioPhoto(photo);
        });

        if (!avioActiveRoute) {
            acxFetchRoute(meta.ac).then((route) => {
                if (avioActiveId !== targetId) return;
                avioActiveRoute = route;
                updateAvioframeIfOpen();
                renderAvioframeRouteGeometry(targetId, route);
            });
        }
    }

    /* ------------------------------------------------------------------
       Quick-look popup (map marker click) — details + photo, with a
       button to open the full Avioview. Board clicks still go straight
       to Avioview.
       ------------------------------------------------------------------ */



    function acxEnsurePopupStyles() {
        if (document.getElementById("acx-popup-styles")) return;
        const st = document.createElement("style");
        st.id = "acx-popup-styles";
        st.textContent = `
            .acx-popup .leaflet-popup-content-wrapper { padding: 0; border-radius: 12px; overflow: hidden; background: #0f172a; color: #e2e8f0; border: 1px solid rgba(148,163,184,0.25); box-shadow: 0 10px 28px rgba(0,0,0,0.45); }
            .acx-popup .leaflet-popup-content { margin: 0; width: 250px !important; font: 500 12px/1.35 system-ui,-apple-system,sans-serif; }
            .acx-popup .leaflet-popup-tip { background: #0f172a; border: 1px solid rgba(148,163,184,0.25); }
            .acx-popup a.leaflet-popup-close-button { color: #f8fafc; top: 8px; right: 8px; width: 40px; height: 40px; display: flex; align-items: center; justify-content: center; font: 700 28px/1 system-ui,-apple-system,sans-serif; border-radius: 999px; background: rgba(15,23,42,0.88); border: 2px solid rgba(248,250,252,0.55); box-shadow: 0 2px 8px rgba(0,0,0,0.5); z-index: 2; touch-action: manipulation; }
            .acx-popup a.leaflet-popup-close-button::after { content: ""; position: absolute; inset: -8px; }
            .acx-popup a.leaflet-popup-close-button:hover { color: #fbbf24; border-color: #fbbf24; }
            .acx-pop-photo { position: relative; height: 130px; background: #1e293b; display: flex; align-items: center; justify-content: center; color: #64748b; font-size: 11px; }
            .acx-pop-photo img { width: 100%; height: 100%; object-fit: cover; display: block; }
            .acx-pop-photo a { display: block; width: 100%; height: 100%; }
            .acx-pop-credit { position: absolute; left: 0; right: 0; bottom: 0; padding: 2px 8px; font-size: 10px; color: #e2e8f0; background: linear-gradient(transparent, rgba(0,0,0,0.75)); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none; }
            .acx-pop-body { padding: 10px 12px 12px; }
            .acx-pop-head { display: flex; align-items: center; gap: 8px; }
            .acx-pop-cs { font-size: 16px; font-weight: 800; color: #f8fafc; letter-spacing: 0.02em; }
            .acx-pop-tag { font-size: 10px; font-weight: 800; letter-spacing: 0.06em; padding: 2px 6px; border-radius: 999px; background: #1e293b; color: #38bdf8; text-transform: uppercase; }
            .acx-pop-tag.is-emg { background: #ef4444; color: #fff; }
            .acx-pop-tag.is-svc { background: #f59e0b; color: #111; }
            .acx-pop-tag.is-mil { color: #f87171; }
            .acx-pop-tag.is-uav { color: #a855f7; }
            .acx-pop-tag.is-heli { color: #2dd4bf; }
            .acx-pop-sub { margin-top: 2px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .acx-pop-route { margin-top: 6px; font-weight: 700; color: #e2e8f0; }
            .acx-pop-route:empty { display: none; }
            .acx-pop-more { display: block; margin-top: 8px; text-align: right; font-size: 11px; font-weight: 700; color: #38bdf8 !important; text-decoration: none; }
            .acx-pop-more:hover { text-decoration: underline; }
            .acx-pop-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-top: 8px; }
            .acx-pop-grid div { background: #1e293b; border-radius: 6px; padding: 4px 6px; }
            .acx-pop-grid span { display: block; font-size: 9px; font-weight: 700; letter-spacing: 0.06em; color: #64748b; text-transform: uppercase; }
            .acx-pop-grid b { display: block; font-size: 12px; color: #f8fafc; font-variant-numeric: tabular-nums; white-space: nowrap; }
            .acx-pop-actions { display: flex; gap: 6px; margin-top: 10px; }
            .acx-pop-btn { flex: 1 1 0; min-width: 0; height: 32px; padding: 0 6px; border: 0; border-radius: 8px; background: #ea580c; color: #fff; font: 800 12px/1 system-ui,sans-serif; letter-spacing: 0.04em; cursor: pointer; white-space: nowrap; }
            .acx-pop-btn:hover { background: #f97316; }
            .acx-pop-btn--track { background: #1e293b; color: #22d3ee; border: 1px solid rgba(34,211,238,0.55); }
            .acx-pop-btn--track:hover { background: #273449; }
            .acx-pop-btn--track.is-active { background: #ef4444; border-color: #ef4444; color: #fff; }
            .acx-pop-btn--track.is-active:hover { background: #f05252; }
        `;
        document.head.appendChild(st);
    }

    function acxBuildAircraftPopupEl(id) {
        const el = document.createElement("div");
        el.className = "acx-pop";
        el.innerHTML = `
            <div class="acx-pop-photo" data-f="photo">Loading photo…</div>
            <div class="acx-pop-body">
                <div class="acx-pop-head">
                    <span class="acx-pop-cs" data-f="cs"></span>
                    <span class="acx-pop-tag" data-f="tag"></span>
                </div>
                <div class="acx-pop-sub" data-f="sub"></div>
                <div class="acx-pop-route" data-f="route"></div>
                <div class="acx-pop-grid">
                    <div><span>Alt</span><b data-f="alt">—</b></div>
                    <div><span>Speed</span><b data-f="spd">—</b></div>
                    <div><span>Hdg</span><b data-f="hdg">—</b></div>
                    <div><span>Dist</span><b data-f="dist">—</b></div>
                </div>
                <a class="acx-pop-more" data-f="more" href="https://www.planespotters.net/" target="_blank" rel="noopener noreferrer">More photos ↗</a>
                <div class="acx-pop-actions">
                    <button type="button" class="acx-pop-btn acx-pop-btn--track" data-f="track">🎯 Track</button>
                    <button type="button" class="acx-pop-btn acx-pop-btn--avio">Open Avioview</button>
                </div>
            </div>`;
        el.querySelector(".acx-pop-btn--avio").addEventListener("click", () => {
            if (aircraftMap) aircraftMap.closePopup();
            openAvioframeForAircraft(id, false);
        });
        el.querySelector(".acx-pop-btn--track").addEventListener("click", () => {
            if (acxTrackedId === id) {
                stopAircraftTracking(false);
                acxFillAircraftPopup(el, id);
                return;
            }
            startAircraftTracking(id);
            // Tracking panel is now open: get the popup out of the way.
            if (acxTrackedId === id && aircraftMap) aircraftMap.closePopup();
            else acxFillAircraftPopup(el, id);
        });
        return el;
    }

    function acxFillAircraftPopup(el, id) {
        if (!el) return;
        const meta = aircraftMetaCache.get(id);
        if (!meta || !meta.ac) return;
        acxFillPopupFields(el, meta.ac, meta.callsign, meta.actualDistance);

        const trackBtn = el.querySelector('[data-f="track"]');
        if (trackBtn) {
            const tracking = acxTrackedId === id;
            trackBtn.textContent = tracking ? "■ Stop tracking" : "🎯 Track";
            trackBtn.classList.toggle("is-active", tracking);
            trackBtn.setAttribute("aria-pressed", tracking ? "true" : "false");
        }
    }

    // Shared by the main-map popup and the UK Military popup: callsign, tag, type, route,
    // gallery link, altitude, speed, heading, distance.
    function acxFillPopupFields(el, ac, callsignIn, distMiles) {
        if (!el || !ac) return;
        const set = (f, text) => {
            const node = el.querySelector(`[data-f="${f}"]`);
            if (node) node.textContent = text;
        };

        const callsign = callsignIn || (ac.flight || "").trim() || ac.r || String(ac.hex || "").toUpperCase() || "Unknown";
        set("cs", callsign);

        const tagEl = el.querySelector('[data-f="tag"]');
        if (tagEl) {
            const kind = getAircraftKind(ac);
            const svc = getEmergencyService(ac);
            let label = { uav: "UAV", heli: "Heli", mil: "Military", airliner: "Civil" }[kind] || "Civil";
            let cls = `acx-pop-tag is-${kind}`;
            if (kind === "heli" && isMilitary(ac)) { label = "Mil Heli"; cls = "acx-pop-tag is-mil"; }
            if (isEmergency(ac)) { label = `EMG ${ac.squawk || ""}`.trim(); cls = "acx-pop-tag is-emg"; }
            else if (svc) { label = svc; cls = "acx-pop-tag is-svc"; }
            tagEl.textContent = label;
            tagEl.className = cls;
        }

        const subParts = [];
        const airline = acxAirlineName(ac);
        if (airline) subParts.push(airline);
        if (ac.r && String(ac.r).trim() !== callsign) subParts.push(String(ac.r).trim());
        const type = (ac.desc && String(ac.desc).trim()) || (ac.t && String(ac.t).trim()) || "";
        if (type) subParts.push(type);
        set("sub", subParts.join(" · ") || (ac.hex ? `ICAO ${String(ac.hex).toUpperCase()}` : ""));

        const route = getCachedRouteForAircraft(ac);
        if (route && route.from && route.to) {
            const from = route.from.code || route.from.icao || "---";
            const to = route.to.code || route.to.icao || "---";
            set("route", `${from} → ${to}`);
        } else {
            set("route", "");
        }

        // Gallery link: refreshed each fill, as the registration can arrive after the popup opens.
        const moreEl = el.querySelector('[data-f="more"]');
        if (moreEl) moreEl.href = acxPlanespottersGalleryUrl(ac);

        if (ac.alt_baro === "ground") set("alt", "GND");
        else if (ac.alt_baro != null && Number.isFinite(Number(ac.alt_baro))) set("alt", `${Number(ac.alt_baro).toLocaleString()} ft`);
        else set("alt", "—");

        const kts = Number(ac.gs);
        set("spd", Number.isFinite(kts) ? `${Math.round(kts)} kt` : "—");

        const trk = Number(ac.track);
        set("hdg", Number.isFinite(trk) ? `${Math.round(normalizeDeg(trk))}°` : "—");

        const dist = Number(distMiles);
        set("dist", Number.isFinite(dist) ? `${dist < 10 ? dist.toFixed(1) : Math.round(dist)} mi` : "—");

        // Gemini note: "What's going on?" for emergency / police / air ambulance / SAR aircraft,
        // otherwise "About this aircraft" (one note per type and operator, kept 30 days).
        if (window.HorizonAI) {
            const svc = getEmergencyService(ac);
            const emg = isEmergency(ac);
            const operator = ac.ownOp || airline || "";
            const facts = {
                callsign, registration: ac.r, type, typeCode: ac.t, operator,
                role: emg ? `Emergency squawk ${ac.squawk}` : svc || (isMilitary(ac) ? "Military" : ""),
                squawk: ac.squawk,
                altitudeFt: ac.alt_baro, speedKt: Number.isFinite(kts) ? Math.round(kts) : "",
                distanceMiles: Number.isFinite(dist) ? dist.toFixed(1) : "",
                position: Number.isFinite(Number(ac.lat)) ? `${Number(ac.lat).toFixed(3)}, ${Number(ac.lon).toFixed(3)}` : "",
                route: route && route.from && route.to ? `${route.from.name || route.from.code || ""} to ${route.to.name || route.to.code || ""}` : ""
            };
            const spec = (svc || emg)
                ? { mode: "event", kind: "aircraft", id: String(ac.hex || callsign), title: callsign, facts }
                : { mode: "about", kind: "aircraft", id: `${ac.t || type || "unknown"}|${operator || (isMilitary(ac) ? "military" : "")}`.slice(0, 80), title: [type, operator].filter(Boolean).join(" · ") || callsign, facts };
            window.HorizonAI.attach(el.querySelector(".acx-pop-actions"), spec, "acx-pop-btn");
        }
    }

    function acxSetPopupPhoto(el, photo, ac) {
        const box = el && el.querySelector('[data-f="photo"]');
        if (!box) return;
        if (!photo || !photo.found || !photo.imageUrl) {
            box.textContent = "No photo available";
            return;
        }
        box.textContent = "";
        const link = document.createElement("a");
        link.href = photo.pageUrl || "#";
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        const img = document.createElement("img");
        img.src = photo.imageUrl;
        img.alt = photo.representative ? `${photo.typeName || "Aircraft type"} (type photo)` : "Aircraft photo";
        img.loading = "lazy";
        img.addEventListener("error", () => {
            // A specific-airframe image failed to load: fall back to a photo of the type.
            if (!photo.representative && ac) {
                box.textContent = "Loading photo…";
                acxTypePhoto(ac).then((typeHit) => {
                    if (box.isConnected) acxSetPopupPhoto(el, typeHit || { found: false }, null);
                });
            } else {
                box.textContent = "No photo available";
            }
        });
        link.appendChild(img);
        box.appendChild(link);
        const credit = document.createElement("div");
        credit.className = "acx-pop-credit";
        credit.textContent = photo.representative
            ? `Type photo · ${photo.typeName || ""} · Wikipedia`
            : `© ${photo.photographer || "Unknown"} · ${photo.source || "Planespotters"}`;
        box.appendChild(credit);
    }

    function acxOpenAircraftPopup(id, marker) {
        const meta = aircraftMetaCache.get(id);
        if (!meta || !meta.ac || !aircraftMap || !marker) return;
        acxEnsurePopupStyles();

        const el = acxBuildAircraftPopupEl(id);
        acxFillAircraftPopup(el, id);

        // Point the popup tip at the top edge of the (variable-size) aircraft icon.
        const iconSize = getAircraftIconSize(meta.ac);
        const popup = L.popup({
            className: "acx-popup",
            maxWidth: 250,
            minWidth: 250,
            offset: [0, -Math.max(4, Math.round(iconSize / 2) - 5)],
            autoPan: true,
            autoPanPadding: [24, 24]
        })
            .setLatLng(marker.getLatLng())
            .setContent(el)
            .openOn(aircraftMap);

        // Pan once to fit, then stop auto-panning so the popup can follow the gliding marker
        // without dragging the map around.
        popup.options.autoPan = false;
        acxPopupState = { id, el, popup };

        const follow = () => popup.setLatLng(marker.getLatLng());
        const onMarkerRemoved = () => { if (aircraftMap) aircraftMap.closePopup(popup); };
        marker.on("move", follow);
        marker.on("remove", onMarkerRemoved);
        popup.on("remove", () => {
            marker.off("move", follow);
            marker.off("remove", onMarkerRemoved);
            if (acxPopupState && acxPopupState.popup === popup) acxPopupState = null;
        });

        const ac = meta.ac;
        const stillOpen = () => acxPopupState && acxPopupState.popup === popup;

        fetchAircraftPhoto(ac).then((photo) => { if (stillOpen()) acxSetPopupPhoto(el, photo, ac); });
        fetchAdsbdbAircraft(ac).then(() => { if (stillOpen()) acxFillAircraftPopup(el, id); });
        if (!getCachedRouteForAircraft(ac)) {
            acxFetchRoute(ac).then(() => { if (stillOpen()) acxFillAircraftPopup(el, id); });
        }
    }

    function openAvioframeClosest() {
        let nearestId = getNearestAircraftId();
        if (!nearestId && activeFilter !== "all") {
            const prevFilter = activeFilter;
            activeFilter = "all";
            nearestId = getNearestAircraftId();
            if (nearestId) {
                applyFilter("all");
            } else {
                activeFilter = prevFilter;
            }
        }
        if (!nearestId) {
            syncClosestUI(Infinity, "", null);
            return;
        }
        closestViewerActive = true;
        openAvioframeForAircraft(nearestId, false);
    }

    function closeAvioframeModal() {
        if (avioModalEl) avioModalEl.classList.remove("open");
        if (window.HOSAC_AircraftView) window.HOSAC_AircraftView.close();
        resetAvioState();
        avioActiveId = null;
        avioActiveRoute = null;
        atcLastAt = 0; atcLastKey = "";
        avioPhotoFor = null;
        if (closestViewerActive) {
            closestViewerActive = false;
        }
        if (avioOpenedFromBoard) {
            avioOpenedFromBoard = false;
            openAircraftBoard();
        }
        syncClosestUI(
            (() => {
                const id = getNearestAircraftId();
                const m = id && aircraftMetaCache.get(id);
                return m ? m.actualDistance : Infinity;
            })(),
            (() => {
                const id = getNearestAircraftId();
                const m = id && aircraftMetaCache.get(id);
                return m ? m.callsign : "";
            })(),
            getNearestAircraftId()
        );
    }

    function ensureOverheadBoard() {
        ensureAvioframeStyles();
        let board = document.getElementById("acx-overhead-board");
        if (board) return board;

        board = document.createElement("div");
        board.id = "acx-overhead-board";
        board.setAttribute("role", "dialog");
        board.setAttribute("aria-modal", "true");
        board.setAttribute("aria-label", "Overhead Flight Board");

        board.innerHTML = `
            <div class="acx-board-frame">
                <div class="acx-board-screen">
                    <div class="acx-board-top">
                        <div class="acx-board-title">OVERHEAD</div>
                        <div class="acx-board-right">
                            <span id="acx-board-loc-clock">LOCAL · --:--</span>
                            <button type="button" id="acx-board-close-btn" class="acx-board-close" aria-label="Close flight board">✕ Close</button>
                        </div>
                    </div>
                    <div class="acx-board-scroll">
                        <table class="acx-board-table">
                            <thead>
                                <tr>
                                    <th>FLIGHT</th>
                                    <th>TYPE</th>
                                    <th>FROM</th>
                                    <th>TO</th>
                                    <th class="num">ALT FT</th>
                                    <th class="num">MI</th>
                                </tr>
                            </thead>
                            <tbody id="acx-board-tbody"></tbody>
                        </table>
                    </div>
                </div>
                <div class="avio-brand-stamp">A V I O F R A M E</div>
            </div>
        `;

        document.body.appendChild(board);

        board.addEventListener("click", (e) => {
            if (e.target === board) closeAircraftBoard();
        });

        document.getElementById("acx-board-close-btn")?.addEventListener("click", closeAircraftBoard);

        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && board.classList.contains("open")) {
                closeAircraftBoard();
            }
        });

        return board;
    }

    function formatBoardClockLabel() {
        const coords = getSafeCoords();
        const place = String(coords.name || "LOCAL").trim().toUpperCase().slice(0, 18);
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, "0");
        const mm = String(now.getMinutes()).padStart(2, "0");
        return `${place} · ${hh}:${mm}`;
    }

    function renderAircraftBoardRows() {
        const tbody = document.getElementById("acx-board-tbody");
        const clockEl = document.getElementById("acx-board-loc-clock");
        if (clockEl) clockEl.textContent = formatBoardClockLabel();
        if (!tbody) return;

        const rows = [];
        aircraftMetaCache.forEach((meta, id) => {
            if (!meta || !meta.ac || meta.outsideCircle) return;
            if (!acMatchesFilter(meta.ac)) return;
            rows.push({ id, ...meta });
        });

        rows.sort((a, b) => (a.actualDistance || Infinity) - (b.actualDistance || Infinity));

        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:#9e9a92;padding:20px;">No aircraft currently in range</td></tr>`;
            return;
        }

        tbody.innerHTML = rows.slice(0, 40).map((row) => {
            const ac = row.ac;
            const callsign = row.callsign || (ac.flight || "").trim() || ac.r || ac.hex || "—";
            const typeCode = String(ac.t || ac.desc || "—").trim().toUpperCase().slice(0, 8);
            const route = getCachedRouteForAircraft(ac);
            const fromCode = route && route.from ? (route.from.code || route.from.icao || "—") : "—";
            const toCode = route && route.to ? (route.to.code || route.to.icao || "—") : "—";

            if (!route && !acxBoardPrefetchQueued.has(row.id) && normalizeRouteLookupCallsign(ac.flight)) {
                acxBoardPrefetchQueued.add(row.id);
                acxFetchRoute(ac).then(() => {
                    const boardEl = document.getElementById("acx-overhead-board");
                    if (boardEl && boardEl.classList.contains("open")) {
                        renderAircraftBoardRows();
                    }
                });
            }

            const altStr = ac.alt_baro === "ground"
                ? "GND"
                : (ac.alt_baro != null ? Number(ac.alt_baro).toLocaleString() : "—");
            const distVal = Number.isFinite(row.actualDistance) ? row.actualDistance.toFixed(1) : "—";

            const prevDist = acxPrevDistMap.get(row.id);
            let trendHtml = "";
            if (Number.isFinite(prevDist) && Number.isFinite(row.actualDistance)) {
                const delta = row.actualDistance - prevDist;
                if (delta < -0.15) trendHtml = `<span class="acx-trend-in">↓</span>`;
                else if (delta > 0.15) trendHtml = `<span class="acx-trend-out">↑</span>`;
            }
            if (Number.isFinite(row.actualDistance)) {
                acxPrevDistMap.set(row.id, row.actualDistance);
            }

            return `
                <tr class="acx-board-row" data-ac-id="${acxEsc(row.id)}">
                    <td class="acx-board-flight">${acxEsc(callsign)}</td>
                    <td>${acxEsc(typeCode)}</td>
                    <td>${acxEsc(fromCode)}</td>
                    <td>${acxEsc(toCode)}</td>
                    <td class="num">${acxEsc(altStr)}</td>
                    <td class="num">${acxEsc(distVal)}${trendHtml}</td>
                </tr>
            `;
        }).join("");

        tbody.querySelectorAll(".acx-board-row").forEach((tr) => {
            tr.addEventListener("click", () => {
                const id = tr.getAttribute("data-ac-id");
                if (!id) return;
                closeAircraftBoard();
                openAvioframeForAircraft(id, true);
            });
        });
    }

    function openAircraftBoard() {
        const board = ensureOverheadBoard();
        board.classList.add("open");
        renderAircraftBoardRows();
        return true;
    }

    function closeAircraftBoard() {
        const board = document.getElementById("acx-overhead-board");
        if (board) board.classList.remove("open");
    }

    function toggleAircraftBoard() {
        const board = document.getElementById("acx-overhead-board");
        if (board && board.classList.contains("open")) {
            closeAircraftBoard();
            return false;
        }
        return openAircraftBoard();
    }
    /* ------------------------------------------------------------------
       Map Setup, Filters, Emergency Squawks & Telemetry Fetch
       ------------------------------------------------------------------ */

    function initAircraftMap() {
        const container = document.getElementById("aircraft-map");
        if (!container || typeof L === "undefined") return;

        const coords = getSafeCoords();
        const radiusKm = getSafeRadiusKm();
        const radiusMeters = radiusKm * 1000;

        if (!aircraftMap) {
            aircraftMap = L.map("aircraft-map", {
                zoomControl: true,
                preferCanvas: false,
                // Finer zoom: + / − move half a level (about 1.4×, not 2×); pinch and wheel settle on quarter levels.
                zoomSnap: FINE_ZOOM.snap,
                zoomDelta: FINE_ZOOM.delta,
                wheelPxPerZoomLevel: FINE_ZOOM.wheelPx
            }).setView([coords.lat, coords.lon], 8);

            window.aircraftMap = aircraftMap;

            L.tileLayer(OSM_TILE_URL, {
                attribution: OSM_ATTRIBUTION,
                maxZoom: 18
            }).addTo(aircraftMap);

            homeMarker = L.circleMarker([coords.lat, coords.lon], {
                radius: 6,
                color: "#0f172a",
                weight: 2,
                fillColor: "#38bdf8",
                fillOpacity: 1
            }).addTo(aircraftMap).bindPopup("Home / Reference Location");

            aircraftRadiusCircle = L.circle([coords.lat, coords.lon], {
                radius: radiusMeters,
                color: "#38bdf8",
                weight: 1.5,
                opacity: 0.55,
                fillColor: "#38bdf8",
                fillOpacity: 0.05,
                interactive: false
            }).addTo(aircraftMap);
            fitAircraftMapToRadius();
        } else {
            aircraftMap.setView([coords.lat, coords.lon], aircraftMap.getZoom());
            if (homeMarker) homeMarker.setLatLng([coords.lat, coords.lon]);
            if (aircraftRadiusCircle) {
                aircraftRadiusCircle.setLatLng([coords.lat, coords.lon]);
                aircraftRadiusCircle.setRadius(radiusMeters);
            }
        }

        if (typeof aircraftMap.invalidateSize === "function") {
            setTimeout(() => aircraftMap && aircraftMap.invalidateSize(), 60);
        }
    }

    // Zoom the map so the whole range circle shows (e.g. 60 mi by day, 100 mi at night).
    function fitAircraftMapToRadius() {
        if (!aircraftMap || !aircraftRadiusCircle) return;
        // Wait for the day / night layout swap to settle so the map knows its real size.
        setTimeout(() => {
            try {
                aircraftMap.invalidateSize();
                const size = aircraftMap.getSize();
                if (!size || size.x < 50 || size.y < 50) return;
                // Fit the circle in quarter-level steps, so it fills the map without being cut off.
                const bounds = aircraftRadiusCircle.getBounds();
                aircraftMap.options.zoomSnap = 0.05;
                const exact = aircraftMap.getBoundsZoom(bounds, false, L.point(16, 16));
                aircraftMap.options.zoomSnap = FINE_ZOOM.snap;
                aircraftMap.setView(bounds.getCenter(), Math.floor(exact / FINE_ZOOM.snap) * FINE_ZOOM.snap, { animate: true });
            } catch (_) {}
        }, 400);
    }

    function updateAircraftRadiusCircle() {
        const coords = getSafeCoords();
        const radiusMeters = getSafeRadiusKm() * 1000;
        if (aircraftMap && aircraftRadiusCircle) {
            aircraftRadiusCircle.setLatLng([coords.lat, coords.lon]);
            aircraftRadiusCircle.setRadius(radiusMeters);
        }
    }

    function setAircraftTrackingRadius(radiusKm) {
        const parsed = Number(radiusKm);
        if (!Number.isFinite(parsed) || parsed <= 0) return;
        const changed = Math.abs(parsed - currentAircraftRadiusKm) > 0.05;
        currentAircraftRadiusKm = parsed;
        currentAircraftRadius = parsed / KM_PER_MILE;
        updateAircraftRadiusCircle();
        if (changed) fitAircraftMapToRadius();
        loadAircraft();
    }

    function haversineMiles(lat1, lon1, lat2, lon2) {
        const toRad = (deg) => (deg * Math.PI) / 180;
        const dLat = toRad(lat2 - lat1);
        const dLon = toRad(lon2 - lon1);
        const a =
            Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
        return 2 * EARTH_RADIUS_MI * Math.asin(Math.min(1, Math.sqrt(a)));
    }

    function getNearestAircraftId() {
        let bestId = null;
        let bestDist = Infinity;
        aircraftMetaCache.forEach((meta, id) => {
            if (!meta || !meta.ac || meta.outsideCircle) return;
            if (!acMatchesFilter(meta.ac)) return;
            if (Number.isFinite(meta.actualDistance) && meta.actualDistance < bestDist) {
                bestDist = meta.actualDistance;
                bestId = id;
            }
        });
        return bestId;
    }

    function syncClosestUI(nearestDist, nearestCallsign, nearestId) {
        const hasNearest = Number.isFinite(nearestDist) && nearestDist < Infinity;
        setText("ac-closest", hasNearest ? `${nearestDist.toFixed(1)} mi` : "—");
        setText("ac-closest-callsign", hasNearest ? (nearestCallsign || "—") : "—");
        setText(
            "card-ac-closest",
            hasNearest ? `${nearestCallsign || "Aircraft"} · ${nearestDist.toFixed(1)} mi` : "None in range"
        );

        const btn = document.getElementById("btn-ac-closest");
        if (btn) {
            const hasAny = Boolean(nearestId || getNearestAircraftId());
            btn.disabled = !hasAny;
            btn.classList.toggle("is-active", Boolean(closestViewerActive && hasAny));
            btn.setAttribute("aria-pressed", closestViewerActive && hasAny ? "true" : "false");
        }
        syncFollowButtonUI();
    }

    function applyFilter(filterKey) {
        activeFilter = filterKey || "all";

        document.querySelectorAll("[data-ac-filter]").forEach((el) => {
            const key = el.getAttribute("data-ac-filter");
            const active = key === activeFilter;
            el.classList.toggle("is-active", active);
            el.classList.toggle("active", active);
            el.setAttribute("aria-pressed", active ? "true" : "false");
        });

        let nearestDist = Infinity;
        let nearestCallsign = "";
        let nearestId = null;

        aircraftMarkers.forEach((marker, id) => {
            const meta = aircraftMetaCache.get(id);
            const visible = Boolean(meta && meta.ac && acMatchesFilter(meta.ac, activeFilter));

            if (aircraftMap) {
                if (visible) {
                    if (!aircraftMap.hasLayer(marker)) marker.addTo(aircraftMap);
                } else if (aircraftMap.hasLayer(marker)) {
                    aircraftMap.removeLayer(marker);
                }
            }

            if (visible && meta && Number.isFinite(meta.actualDistance) && meta.actualDistance < nearestDist) {
                nearestDist = meta.actualDistance;
                nearestCallsign = meta.callsign;
                nearestId = id;
            }
        });

        syncClosestUI(nearestDist, nearestCallsign, nearestId);

        const boardEl = document.getElementById("acx-overhead-board");
        if (boardEl && boardEl.classList.contains("open")) {
            renderAircraftBoardRows();
        }
    }

    function clearIncidentOverlay() {
        if (incidentTrackLine && aircraftMap) {
            try { aircraftMap.removeLayer(incidentTrackLine); } catch (_) {}
        }
        if (incidentStartMarker && aircraftMap) {
            try { aircraftMap.removeLayer(incidentStartMarker); } catch (_) {}
        }
        if (incidentEndMarker && aircraftMap) {
            try { aircraftMap.removeLayer(incidentEndMarker); } catch (_) {}
        }
        incidentTrackLine = null;
        incidentStartMarker = null;
        incidentEndMarker = null;
        selectedIncidentId = null;
    }

    function selectIncident(id) {
        clearIncidentOverlay();
        const inc = activeIncidents.get(id);
        if (!inc) return;
        selectedIncidentId = id;

        const pts = aircraftHistory.get(id) || [];
        if (aircraftMap && pts.length >= 2) {
            incidentTrackLine = L.polyline(pts.map((p) => [p.lat, p.lon]), {
                color: "#ffc107",
                weight: 3,
                opacity: 0.9
            }).addTo(aircraftMap);
        }

        if (aircraftMap && Number.isFinite(Number(inc.lat)) && Number.isFinite(Number(inc.lon))) {
            incidentEndMarker = L.circleMarker([Number(inc.lat), Number(inc.lon)], {
                radius: 7,
                color: "#111827",
                fillColor: "#ffc107",
                fillOpacity: 1,
                weight: 2
            }).addTo(aircraftMap).bindPopup(
                `<strong>${acxEsc(inc.callsign || id)}</strong><br/>${acxEsc(inc.type || "Emergency")}`
            ).openPopup();
        }
    }

    function renderIncidentsList() {
        const listEl = document.getElementById("ac-incidents-list") || document.getElementById("emergency-incidents-list");
        if (!listEl) return;

        const items = Array.from(activeIncidents.values());
        if (!items.length) {
            listEl.innerHTML = `<div class="ac-empty-note" style="color:#94a3b8;font-size:0.82rem;">No active emergency squawks (7400/7500/7600/7700) in tracked range.</div>`;
            return;
        }

        listEl.innerHTML = items.map((inc) => {
            const activeCls = inc.id === selectedIncidentId ? " is-selected" : "";
            const altStr = inc.alt != null && inc.alt !== "ground"
                ? `${Number(inc.alt).toLocaleString()} ft`
                : (inc.alt === "ground" ? "GND" : "—");
            return `
                <div class="ac-incident-item${activeCls}" data-inc-id="${acxEsc(inc.id)}" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(251,191,36,0.35);background:rgba(245,158,11,0.1);cursor:pointer;margin-bottom:6px;">
                    <div style="display:flex;justify-content:space-between;gap:8px;font-weight:700;font-size:0.84rem;">
                        <span>🚨 ${acxEsc(inc.callsign || inc.id)}</span>
                        <span>SQ ${acxEsc(inc.squawk)}</span>
                    </div>
                    <div style="font-size:0.76rem;color:#fde68a;margin-top:2px;">
                        ${acxEsc(inc.type || "Emergency")} · ${acxEsc(altStr)}
                    </div>
                </div>
            `;
        }).join("");

        listEl.querySelectorAll("[data-inc-id]").forEach((row) => {
            row.addEventListener("click", () => {
                const incId = row.getAttribute("data-inc-id");
                if (incId) selectIncident(incId);
            });
        });
    }

    function thinTrack(hist) {
        if (!Array.isArray(hist) || hist.length <= MAX_TRACK_POINTS) return;
        const step = Math.ceil(hist.length / MAX_TRACK_POINTS);
        const thinned = hist.filter((_, idx) => idx % step === 0 || idx === hist.length - 1);
        hist.length = 0;
        thinned.forEach((p) => hist.push(p));
    }

    function processIncidents(aircraftList, refLat, refLon) {
        const seenNow = new Set();
        const now = Date.now();
        const list = Array.isArray(aircraftList) ? aircraftList : [];

        list.forEach((ac) => {
            if (!isEmergency(ac)) return;
            const lat = Number(ac.lat);
            const lon = Number(ac.lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

            const dist = haversineMiles(refLat, refLon, lat, lon);
            const maxNm = INCIDENT_SEARCH_NM[INCIDENT_SEARCH_NM.length - 1];
            if (dist > maxNm * MILES_PER_NM) return;

            const id = getAircraftId(ac, lat, lon);
            const sq = String(ac.squawk ?? "").trim();
            const callsign = (ac.flight || "").trim() || ac.r || String(ac.hex || "").toUpperCase() || id;
            const desc = getEmergencyDescription(sq) || `Squawk ${sq}`;

            seenNow.add(id);

            const hist = aircraftHistory.get(id) || [];
            const prevPt = hist[hist.length - 1];
            if (!prevPt || Math.hypot(lat - prevPt.lat, lon - prevPt.lon) > 0.0005) {
                hist.push({ lat, lon, t: now, squawk: sq });
                if (hist.length > MAX_TRACK_POINTS) thinTrack(hist);
                aircraftHistory.set(id, hist);
            }

            const existing = activeIncidents.get(id);
            const incRecord = {
                id,
                hex: ac.hex || id,
                callsign,
                squawk: sq,
                type: desc,
                lat,
                lon,
                alt: ac.alt_baro ?? ac.alt_geom ?? null,
                gs: ac.gs ?? null,
                track: ac.track ?? null,
                distMiles: dist,
                firstSeen: existing ? existing.firstSeen : now,
                lastSeen: now
            };
            activeIncidents.set(id, incRecord);

            if (!existing) {
                incidentLog.unshift({ ...incRecord, loggedAt: now });
                if (incidentLog.length > 100) incidentLog.pop();
            }
        });

        activeIncidents.forEach((inc, id) => {
            if (!seenNow.has(id) && now - inc.lastSeen > 60000) {
                activeIncidents.delete(id);
                if (selectedIncidentId === id) clearIncidentOverlay();
            }
        });

        renderIncidentsList();
        const activeArr = Array.from(activeIncidents.values());
        window.activeAircraftIncidents = activeArr;
        return activeArr;
    }

    function notifyAlertEngine(list, incidents) {
        if (typeof window.evaluateAircraftAlerts === "function") {
            try {
                window.evaluateAircraftAlerts(list, incidents);
            } catch (_) {}
        }
    }

    function readAircraftSnapshot(refLat, refLon) {
        try {
            const raw = localStorage.getItem(SNAPSHOT_KEY);
            if (!raw) return null;
            const snap = JSON.parse(raw);
            if (!snap || !Array.isArray(snap.aircraft) || !snap.aircraft.length) return null;
            if (Date.now() - Number(snap.savedAt || 0) > SNAPSHOT_MAX_AGE_MS) return null;

            const snapLat = Number(snap.lat);
            const snapLon = Number(snap.lon);
            if (Number.isFinite(snapLat) && Number.isFinite(snapLon)) {
                const distMeters = haversineMiles(refLat, refLon, snapLat, snapLon) * KM_PER_MILE * 1000;
                if (distMeters > SNAPSHOT_MAX_DISTANCE_M) return null;
            }
            return snap;
        } catch (_) {
            return null;
        }
    }

    function writeAircraftSnapshot(aircraftList, refLat, refLon, force = false) {
        try {
            const now = Date.now();
            const raw = localStorage.getItem(SNAPSHOT_KEY);
            if (!force && raw) {
                const prev = JSON.parse(raw);
                if (prev && now - Number(prev.savedAt || 0) < SNAPSHOT_SAVE_EVERY_MS) return;
            }
            const trimmed = (Array.isArray(aircraftList) ? aircraftList : []).slice(0, 250).map((ac) => ({
                hex: ac.hex,
                flight: ac.flight,
                r: ac.r,
                t: ac.t,
                desc: ac.desc,
                ownOp: ac.ownOp,
                category: ac.category,
                squawk: ac.squawk,
                dbFlags: ac.dbFlags,
                lat: ac.lat,
                lon: ac.lon,
                alt_baro: ac.alt_baro,
                alt_geom: ac.alt_geom,
                baro_rate: ac.baro_rate,
                geom_rate: ac.geom_rate,
                gs: ac.gs,
                track: ac.track
            }));
            localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
                savedAt: now,
                lat: refLat,
                lon: refLon,
                aircraft: trimmed
            }));
        } catch (_) {}
    }

    function applyAircraftDataset(aircraftList, { sourceLabel = "Live ADS-B", statusLabel = "Live", fromSnapshot = false, extraPinned = [] } = {}) {
        const coords = getSafeCoords();
        const radiusMiles = getSafeRadiusMiles();
        const list = Array.isArray(aircraftList) ? aircraftList : [];
        const combined = Array.isArray(extraPinned) && extraPinned.length ? list.concat(extraPinned) : list;

        window.latestAircraftData = list;

        if (!aircraftMap) {
            initAircraftMap();
        }

        const activeIds = new Set();
        let totalCount = 0;
        let milCount = 0;
        let uavCount = 0;
        let svcCount = 0;
        let nearestDist = Infinity;
        let nearestCallsign = "";
        let nearestId = null;

        combined.forEach((ac) => {
            if (!ac) return;
            const lat = Number(ac.lat);
            const lon = Number(ac.lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

            const dist = haversineMiles(coords.lat, coords.lon, lat, lon);
            const id = getAircraftId(ac, lat, lon);
            // Followed / opened aircraft stay live outside the circle; everything else is clipped to it.
            const outsideCircle = dist > radiusMiles;
            if (outsideCircle && !acxIsPinned(id)) return;
            acxRecordHistory(id, lat, lon);
            const callsign = (ac.flight || "").trim() || ac.r || String(ac.hex || "").toUpperCase() || id;

            activeIds.add(id);
            if (id === avioActiveId && avioOutOfRange) {
                avioOutOfRange = false;
                avioLastMeta = null;
            }
            if (!outsideCircle) {
                totalCount += 1;
                if (isMilitary(ac)) milCount += 1;
                if (isUAV(ac)) uavCount += 1;
            }

            const existingMeta = aircraftMetaCache.get(id);
            const mergedAc = existingMeta && existingMeta.ac ? { ...existingMeta.ac, ...ac } : { ...ac };
            if (!ac.r && existingMeta && existingMeta.ac && existingMeta.ac.r) mergedAc.r = existingMeta.ac.r;
            if (!ac.t && existingMeta && existingMeta.ac && existingMeta.ac.t) mergedAc.t = existingMeta.ac.t;
            if (!ac.desc && existingMeta && existingMeta.ac && existingMeta.ac.desc) mergedAc.desc = existingMeta.ac.desc;
            if (!ac.ownOp && existingMeta && existingMeta.ac && existingMeta.ac.ownOp) mergedAc.ownOp = existingMeta.ac.ownOp;

            aircraftMetaCache.set(id, {
                ac: mergedAc,
                callsign,
                actualDistance: dist,
                outsideCircle
            });

            // Emergency services in the circle (police, air ambulance, coastguard/SAR), using enriched data.
            if (!outsideCircle && getEmergencyService(mergedAc)) svcCount += 1;

            if (!outsideCircle && acMatchesFilter(mergedAc, activeFilter) && dist < nearestDist) {
                nearestDist = dist;
                nearestCallsign = callsign;
                nearestId = id;
            }

            const sig = getIconSignature(mergedAc);
            let marker = aircraftMarkers.get(id);
            const shouldShow = Boolean(aircraftMap && acMatchesFilter(mergedAc, activeFilter));

            if (!marker) {
                marker = L.marker([lat, lon], {
                    icon: buildIcon(mergedAc, id),
                    opacity: 1,
                    zIndexOffset: isEmergency(mergedAc) ? 1000 : 0
                });
                marker._acIconSig = sig;
                marker.on("click", () => {
                    acxOpenAircraftPopup(id, marker);
                });
                aircraftMarkers.set(id, marker);
                if (shouldShow) {
                    marker.addTo(aircraftMap);
                }
                if (Number.isFinite(Number(mergedAc.track))) {
                    aircraftHeadingState.set(id, normalizeDeg(mergedAc.track));
                }
            } else {
                if (marker._acIconSig !== sig) {
                    marker.setIcon(buildIcon(mergedAc, id));
                    marker._acIconSig = sig;
                }
                if (aircraftMap) {
                    if (shouldShow && !aircraftMap.hasLayer(marker)) {
                        marker.addTo(aircraftMap);
                    } else if (!shouldShow && aircraftMap.hasLayer(marker)) {
                        aircraftMap.removeLayer(marker);
                    }
                }
            }

            scheduleAircraftGlide(id, marker, lat, lon, mergedAc.track, mergedAc.gs, ac.seen_pos);

            if (acxPopupState && acxPopupState.id === id) {
                acxFillAircraftPopup(acxPopupState.el, id);
            }

            if (id === acxTrackedId) {
                acxOnTrackedUpdate(mergedAc);
            }
        });

        aircraftMarkers.forEach((marker, id) => {
            // A followed aircraft is never dropped for being absent from one poll; it keeps gliding (NO SIGNAL is shown).
            if (id === acxTrackedId) return;
            if (!activeIds.has(id)) {
                if (aircraftMap && aircraftMap.hasLayer(marker)) {
                    try { aircraftMap.removeLayer(marker); } catch (_) {}
                }
                const keepForAvio = id === avioActiveId;
                if (keepForAvio) {
                    // Leave the Avioframe open: remember the last fix and keep gliding until it is closed.
                    avioLastMeta = aircraftMetaCache.get(id) || avioLastMeta;
                    avioOutOfRange = true;
                }
                aircraftMarkers.delete(id);
                aircraftMetaCache.delete(id);
                if (!keepForAvio) {
                    aircraftAnimations.delete(id);
                    aircraftHeadingState.delete(id);
                }
                if (acxTrackedId === id) {
                    stopAircraftTracking(false);
                }
                if (keepForAvio) {
                    updateAvioframeIfOpen();
                }
            }
        });

        setText("ac-total", totalCount);
        setText("ac-military", milCount);
        setText("ac-uav", uavCount);
        setText("ac-emergency", svcCount);
        syncClosestUI(nearestDist, nearestCallsign, nearestId);

        const nowTimeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        syncAircraftTelemetryCards({
            source: sourceLabel,
            status: statusLabel,
            refreshedAt: fromSnapshot ? `Cached (${nowTimeStr})` : nowTimeStr
        });

        const incidents = processIncidents(list, coords.lat, coords.lon);
        notifyAlertEngine(list, incidents);

        updateAvioframeIfOpen();

        const boardEl = document.getElementById("acx-overhead-board");
        if (boardEl && boardEl.classList.contains("open")) {
            renderAircraftBoardRows();
        }
    }

    // The main query is clipped to the circle. If a followed / opened aircraft has left it, look for it
    // with a small query around its last known position so following continues until the user stops it.
    // A tracked (or open) aircraft that has left the main circle is looked up on its own.
    // This used to ask the worker for a fresh 30 nm circle around the aircraft on every 3.5 s poll.
    // The centre moved with the aircraft, so every one missed the worker's cache and became extra
    // calls to the ADS-B feeds, doubling HOSAC's traffic while tracking. That ran into the feed's
    // rate limit, and then even the main map went without updates for minutes at a time.
    // Now: one small lookup by ICAO hex, at most every PINNED_LOOKUP_MS per aircraft. Between
    // lookups the aircraft keeps gliding on dead reckoning, as it does whenever a fix is missed.
    const PINNED_LOOKUP_MS = 8000;
    const pinnedLastLookup = new Map(); // id -> time of last lookup

    async function fetchPinnedOutsideCircle(rawList) {
        const found = [];
        const have = new Set();
        (rawList || []).forEach((ac) => {
            if (!ac) return;
            have.add(getAircraftId(ac, Number(ac.lat), Number(ac.lon)));
        });
        const wanted = [];
        [acxTrackedId, avioActiveId].forEach((id) => { if (id && !have.has(id) && !wanted.includes(id)) wanted.push(id); });
        const now = Date.now();
        for (const [k, t] of pinnedLastLookup) {
            if (!wanted.includes(k) && now - t > 60000) pinnedLastLookup.delete(k);
        }
        for (const id of wanted) {
            if (now - (pinnedLastLookup.get(id) || 0) < PINNED_LOOKUP_MS) continue;
            const m = aircraftMetaCache.get(id) || (id === avioActiveId ? avioLastMeta : null);
            const hex = String((m && m.ac && m.ac.hex) || id).trim().toLowerCase();
            if (!/^~?[0-9a-f]{6}$/.test(hex)) continue; // no ICAO address to look up
            pinnedLastLookup.set(id, now);
            const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
            const tid = controller ? setTimeout(() => controller.abort(), 8000) : null;
            try {
                const res = await fetch(`${WORKER_URL}/hex/${encodeURIComponent(hex)}`, controller ? { signal: controller.signal } : undefined);
                if (!res.ok) continue;
                const data = await res.json();
                const arr = Array.isArray(data) ? data : (Array.isArray(data.ac) ? data.ac : (Array.isArray(data.aircraft) ? data.aircraft : []));
                const hit = arr.find((ac) => ac && getAircraftId(ac, Number(ac.lat), Number(ac.lon)) === id);
                if (hit) found.push(hit);
            } catch (_) {
                /* keep gliding on dead reckoning; NO SIGNAL shows in the tracking window */
            } finally {
                if (tid) clearTimeout(tid);
            }
        }
        return found;
    }

    /* ------------------------------------------------------------------
       UK MILITARY WATCH — full-screen live map of every military aircraft
       over the UK and its surrounding airspace.
       The worker only does circle queries (max 250 nm), so two circles cover
       the UK; results are merged and filtered with isMilitary().
       Behaves like the tracking map: live (dead-reckoned) positions, trails,
       click an aircraft to follow it.
       ------------------------------------------------------------------ */
    const UKMIL_REFRESH_MS = 10000;
    const UKMIL_TIMEOUT_MS = 9000;
    // South circle covers Scilly–Kent–N. Ireland–Lake District; north circle covers Scotland–Shetland.
    const UKMIL_QUERIES = [{ lat: 52.4, lon: -2.6 }, { lat: 57.6, lon: -3.6 }];
    const UKMIL_BOUNDS = { s: 49.5, n: 61.2, w: -9.0, e: 2.5 };
    const UKMIL_LOST_MS = 30000;     // greyed out in the list after this long without a fix
    const UKMIL_DROP_MS = 120000;    // removed after this long without a fix
    const UKMIL_RESET_AFTER_MS = 5 * 60 * 1000; // reopening after this long starts a fresh picture
    const UKMIL_TRAIL_MAX = 400;

    let ukmilEl = null;
    let ukmilMap = null;
    let ukmilTimer = null;
    let ukmilAnimTimer = null;
    let ukmilLoading = false;
    let ukmilSelected = null;
    let ukmilFollowing = false;
    let ukmilHasFitted = false;
    let ukmilClosedAt = 0;
    const ukmilAircraft = new Map(); // hex -> { ac, lat, lon, fixAt, seenAt, marker, sig, trail, casing, line }

    function ukmilEnsureStyles() {
        if (document.getElementById("ukmil-styles")) return;
        acxEnsureTrackStyles(); // reuse the .acx-tb button style
        const st = document.createElement("style");
        st.id = "ukmil-styles";
        st.textContent = `
            #ukmil-modal { position: fixed; inset: 0; z-index: 10040; display: none; padding: 14px; background: rgba(5,8,13,0.84); backdrop-filter: blur(4px); }
            #ukmil-modal.open { display: flex; }
            .ukmil-frame { flex: 1; min-height: 0; display: flex; flex-direction: column; background: #0b1220; border: 1px solid rgba(148,163,184,0.25); border-radius: 12px; overflow: hidden; box-shadow: 0 24px 60px rgba(0,0,0,0.7); }
            .ukmil-head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 8px 12px; background: #0f172a; border-bottom: 1px solid rgba(148,163,184,0.2); }
            .ukmil-title { font: 800 14px/1 system-ui,-apple-system,sans-serif; color: #f8fafc; letter-spacing: 0.06em; }
            .ukmil-title .ukmil-live { color: #ef4444; }
            #ukmil-count { margin-left: 8px; color: #f87171; }
            .ukmil-status { flex: 1; min-width: 160px; color: #94a3b8; font: 600 12px/1.2 system-ui,sans-serif; }
            .ukmil-actions { display: flex; gap: 6px; }
            .acx-tb.is-active { background: #0e7490; border-color: #22d3ee; }
            .ukmil-body { flex: 1; min-height: 0; display: flex; }
            .ukmil-mapwrap { position: relative; flex: 1; min-width: 0; display: flex; flex-direction: column; }
            #ukmil-stats { display: flex; flex-wrap: wrap; gap: 4px 14px; padding: 5px 10px; font: 600 12px/1.3 system-ui,-apple-system,sans-serif; color: #e2e8f0; background: rgba(8,14,26,0.96); border-bottom: 1px solid rgba(148,163,184,0.2); }
            #ukmil-stats:empty { display: none; }
            #ukmil-stats b { color: #22d3ee; font-weight: 700; }
            #ukmil-map { flex: 1; min-height: 0; }
            .ukmil-list { width: 270px; flex-shrink: 0; overflow-y: auto; background: #0f172a; border-left: 1px solid rgba(148,163,184,0.2); }
            .ukmil-row { display: grid; grid-template-columns: 10px 1fr auto; gap: 2px 8px; padding: 7px 10px; border-bottom: 1px solid rgba(148,163,184,0.12); cursor: pointer; color: #e2e8f0; font: 600 12px/1.3 system-ui,sans-serif; }
            .ukmil-row:hover { background: #1e293b; }
            .ukmil-row.is-sel { background: #164e63; }
            .ukmil-row.is-lost { opacity: 0.45; }
            .ukmil-dot { width: 10px; height: 10px; border-radius: 50%; margin-top: 3px; }
            .ukmil-cs { font-weight: 800; color: #f8fafc; }
            .ukmil-alt { color: #cbd5e1; font-variant-numeric: tabular-nums; }
            .ukmil-sub { grid-column: 2 / 4; color: #94a3b8; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .ukmil-empty { padding: 16px; color: #94a3b8; font: 600 12px/1.4 system-ui,sans-serif; }
            @media (max-width: 800px) {
                .ukmil-body { flex-direction: column; }
                .ukmil-list { width: auto; height: 35%; border-left: 0; border-top: 1px solid rgba(148,163,184,0.2); }
            }
        `;
        document.head.appendChild(st);
    }

    function ukmilEnsureModal() {
        if (ukmilEl) return ukmilEl;
        ukmilEnsureStyles();
        const el = document.createElement("div");
        el.id = "ukmil-modal";
        el.setAttribute("role", "dialog");
        el.setAttribute("aria-modal", "true");
        el.setAttribute("aria-label", "UK military aircraft, live");
        el.innerHTML = `
            <div class="ukmil-frame">
                <div class="ukmil-head">
                    <div class="ukmil-title"><span class="ukmil-live">●</span> UK MILITARY · LIVE<span id="ukmil-count"></span></div>
                    <div class="ukmil-status" id="ukmil-status">Scanning UK airspace…</div>
                    <div class="ukmil-actions">
                        <button type="button" class="acx-tb" id="ukmil-fit" title="Zoom to show every aircraft">Fit all</button>
                        <button type="button" class="acx-tb" id="ukmil-follow" title="Keep the selected aircraft centred" disabled>Follow</button>
                        <button type="button" class="acx-tb acx-tb--stop" id="ukmil-close">Close</button>
                    </div>
                </div>
                <div class="ukmil-body">
                    <div class="ukmil-mapwrap">
                        <div id="ukmil-stats"></div>
                        <div id="ukmil-map"></div>
                    </div>
                    <div class="ukmil-list" id="ukmil-list"><div class="ukmil-empty">Scanning…</div></div>
                </div>
            </div>`;
        document.body.appendChild(el);

        el.querySelector("#ukmil-close").addEventListener("click", closeUkMilWatch);
        el.querySelector("#ukmil-fit").addEventListener("click", () => { ukmilFollowing = false; ukmilSyncFollowBtn(); ukmilFitAll(); });
        el.querySelector("#ukmil-follow").addEventListener("click", () => {
            if (!ukmilSelected) return;
            ukmilFollowing = !ukmilFollowing;
            ukmilSyncFollowBtn();
            if (ukmilFollowing) ukmilCentreOnSelected(true);
        });
        el.querySelector("#ukmil-list").addEventListener("click", (e) => {
            const row = e.target.closest("[data-hex]");
            if (row) ukmilSelect(row.getAttribute("data-hex"));
        });
        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && el.classList.contains("open")) closeUkMilWatch();
        });

        ukmilEl = el;
        return el;
    }

    function ukmilEnsureMap() {
        if (ukmilMap || typeof L === "undefined") return ukmilMap;
        ukmilMap = L.map("ukmil-map", { zoomControl: true, attributionControl: true })
            .fitBounds([[UKMIL_BOUNDS.s, UKMIL_BOUNDS.w], [UKMIL_BOUNDS.n, UKMIL_BOUNDS.e]]);
        if (ukmilMap.attributionControl && ukmilMap.attributionControl.setPrefix) ukmilMap.attributionControl.setPrefix(false);
        L.tileLayer(OSM_TILE_URL, { attribution: OSM_ATTRIBUTION, maxZoom: 18 }).addTo(ukmilMap);
        const c = getSafeCoords();
        L.circleMarker([c.lat, c.lon], { radius: 5, color: "#0f172a", weight: 2, fillColor: "#38bdf8", fillOpacity: 1, interactive: false }).addTo(ukmilMap);
        // Dragging the map yourself stops follow, like any tracking map.
        ukmilMap.on("dragstart", () => { if (ukmilFollowing) { ukmilFollowing = false; ukmilSyncFollowBtn(); } });
        return ukmilMap;
    }

    function ukmilClear() {
        ukmilAircraft.forEach((e) => {
            if (!ukmilMap) return;
            [e.marker, e.casing, e.line].forEach((layer) => { if (layer && ukmilMap.hasLayer(layer)) ukmilMap.removeLayer(layer); });
        });
        ukmilAircraft.clear();
        ukmilSelected = null;
        ukmilFollowing = false;
        ukmilHasFitted = false;
    }

    function openUkMilWatch() {
        if (typeof L === "undefined") return;
        const el = ukmilEnsureModal();
        el.classList.add("open");
        ukmilEnsureMap();
        // A fresh picture if the map was closed a while ago; otherwise keep the trails.
        if (ukmilClosedAt && Date.now() - ukmilClosedAt > UKMIL_RESET_AFTER_MS) ukmilClear();
        setTimeout(() => { try { ukmilMap.invalidateSize({ pan: false }); } catch (_) {} }, 60);
        ukmilRenderList();
        ukmilRenderStats();
        ukmilSyncFollowBtn();
        ukmilFetch();
        if (ukmilTimer) clearInterval(ukmilTimer);
        ukmilTimer = setInterval(() => { if (!document.hidden) ukmilFetch(); }, UKMIL_REFRESH_MS);
        if (ukmilAnimTimer) clearInterval(ukmilAnimTimer);
        ukmilAnimTimer = setInterval(ukmilAnimate, 500);
    }

    function closeUkMilWatch() {
        if (ukmilEl) ukmilEl.classList.remove("open");
        if (ukmilTimer) { clearInterval(ukmilTimer); ukmilTimer = null; }
        if (ukmilAnimTimer) { clearInterval(ukmilAnimTimer); ukmilAnimTimer = null; }
        if (ukmilMap) ukmilMap.closePopup();
        ukmilClosedAt = Date.now();
    }

    async function ukmilFetchCircle(q) {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const tid = controller ? setTimeout(() => controller.abort(), UKMIL_TIMEOUT_MS) : null;
        try {
            const res = await fetch(`${WORKER_URL}/lat/${q.lat}/lon/${q.lon}/dist/250`, controller ? { signal: controller.signal } : undefined);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            return Array.isArray(data) ? data : (Array.isArray(data.ac) ? data.ac : (Array.isArray(data.aircraft) ? data.aircraft : []));
        } finally {
            if (tid) clearTimeout(tid);
        }
    }

    // Worker v1.2+ has /mil (one small request, already cut to the UK box). Older workers 404,
    // in which case we fall back to the two 250 nm circle queries.
    let ukmilMilRouteMissing = false;

    async function ukmilFetchMilRoute() {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const tid = controller ? setTimeout(() => controller.abort(), UKMIL_TIMEOUT_MS) : null;
        try {
            const b = UKMIL_BOUNDS;
            const res = await fetch(`${WORKER_URL}/mil?s=${b.s}&n=${b.n}&w=${b.w}&e=${b.e}`, controller ? { signal: controller.signal } : undefined);
            if (res.status === 404) { ukmilMilRouteMissing = true; return null; }
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            return Array.isArray(data.ac) ? data.ac : [];
        } finally {
            if (tid) clearTimeout(tid);
        }
    }

    async function ukmilFetch() {
        if (ukmilLoading) return;
        ukmilLoading = true;
        try {
            let results = null;
            if (!ukmilMilRouteMissing) {
                try {
                    const list = await ukmilFetchMilRoute();
                    if (list) results = [{ status: "fulfilled", value: list }];
                } catch (_) { /* fall through to circle queries this cycle */ }
            }
            if (!results) results = await Promise.allSettled(UKMIL_QUERIES.map(ukmilFetchCircle));
            const ok = results.filter((r) => r.status === "fulfilled");
            if (!ok.length) throw new Error("feed unreachable");
            const found = new Map();
            ok.forEach((r) => r.value.forEach((ac) => {
                if (!ac || !ac.hex) return;
                const lat = Number(ac.lat);
                const lon = Number(ac.lon);
                if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
                if (lat < UKMIL_BOUNDS.s || lat > UKMIL_BOUNDS.n || lon < UKMIL_BOUNDS.w || lon > UKMIL_BOUNDS.e) return;
                if (!isMilitary(ac)) return;
                found.set(String(ac.hex).toLowerCase(), ac);
            }));
            ukmilApply(found);
            const partial = ok.length < results.length ? " · partial (one area failed)" : "";
            ukmilSetStatus(`Updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })} · refreshes every ${UKMIL_REFRESH_MS / 1000}s${partial}`);
        } catch (err) {
            ukmilSetStatus(`Feed unreachable — retrying (${err && err.message ? err.message : "error"})`);
        } finally {
            ukmilLoading = false;
        }
    }

    function ukmilSetStatus(text) {
        const s = document.getElementById("ukmil-status");
        if (s) s.textContent = text;
    }

    function ukmilTrailColour(e, hex) {
        return hex === ukmilSelected ? "#22d3ee" : acxIconFill(e.ac);
    }

    function ukmilApply(found) {
        if (!ukmilMap) return;
        const now = Date.now();

        found.forEach((ac, hex) => {
            let e = ukmilAircraft.get(hex);
            const lat = Number(ac.lat);
            const lon = Number(ac.lon);
            // seen_pos = seconds since this position was received.
            const fixAt = now - (Number.isFinite(Number(ac.seen_pos)) ? Number(ac.seen_pos) * 1000 : 0);
            if (!e) {
                e = { ac: { ...ac }, lat, lon, fixAt, seenAt: now, trail: [], marker: null, sig: "", casing: null, line: null };
                ukmilAircraft.set(hex, e);
            } else {
                e.ac = { ...e.ac, ...ac };
                e.lat = lat;
                e.lon = lon;
                e.fixAt = fixAt;
                e.seenAt = now;
            }

            const last = e.trail[e.trail.length - 1];
            if (!last || Math.abs(last[0] - lat) > 1e-4 || Math.abs(last[1] - lon) > 1e-4) {
                e.trail.push([lat, lon, now]);
                if (e.trail.length > UKMIL_TRAIL_MAX) e.trail.shift();
            }

            const sig = getIconSignature(e.ac);
            if (!e.marker) {
                e.marker = L.marker([lat, lon], { icon: buildIcon(e.ac, `ukmil-${hex}`), zIndexOffset: 500 })
                    .addTo(ukmilMap)
                    .bindTooltip(() => ukmilCallsign(e.ac), { direction: "top", offset: [0, -10] });
                e.marker.on("click", () => ukmilSelect(hex));
                e.sig = sig;
            } else if (sig !== e.sig) {
                e.marker.setIcon(buildIcon(e.ac, `ukmil-${hex}`));
                e.sig = sig;
            }

            if (e.trail.length >= 2) {
                const colour = ukmilTrailColour(e, hex);
                if (!e.casing) {
                    e.casing = L.polyline(e.trail, { color: "#020617", weight: 6, opacity: 0.45, interactive: false, lineCap: "round", lineJoin: "round" }).addTo(ukmilMap);
                    e.line = L.polyline(e.trail, { color: colour, weight: 3, opacity: 0.9, interactive: false, lineCap: "round", lineJoin: "round" }).addTo(ukmilMap);
                } else {
                    e.casing.setLatLngs(e.trail);
                    e.line.setLatLngs(e.trail);
                }
            }
        });

        // Drop aircraft that have been silent for too long.
        ukmilAircraft.forEach((e, hex) => {
            if (now - e.seenAt <= UKMIL_DROP_MS) return;
            [e.marker, e.casing, e.line].forEach((layer) => { if (layer && ukmilMap.hasLayer(layer)) ukmilMap.removeLayer(layer); });
            ukmilAircraft.delete(hex);
            if (ukmilPopup && ukmilPopup.hex === hex) ukmilMap.closePopup(ukmilPopup.popup);
            if (ukmilSelected === hex) { ukmilSelected = null; ukmilFollowing = false; ukmilSyncFollowBtn(); }
        });

        const countEl = document.getElementById("ukmil-count");
        if (countEl) countEl.textContent = ` · ${ukmilAircraft.size} aircraft`;

        if (!ukmilHasFitted && ukmilAircraft.size > 0) {
            ukmilHasFitted = true;
            ukmilFitAll();
        }
        ukmilRenderList();
        ukmilRenderStats();
        if (ukmilPopup) ukmilFillPopup(ukmilPopup.el, ukmilPopup.hex);
    }

    // Smooth movement between 10 s updates: dead-reckon from the last fix using speed + track.
    function ukmilAnimate() {
        if (!ukmilMap) return;
        const now = Date.now();
        ukmilAircraft.forEach((e) => {
            if (!e.marker) return;
            const ac = e.ac;
            const gs = Number(ac.gs);
            const trk = Number(ac.track);
            let lat = e.lat;
            let lon = e.lon;
            if (ac.alt_baro !== "ground" && Number.isFinite(gs) && gs >= MIN_GLIDE_SPEED_KTS && Number.isFinite(trk)) {
                const dt = Math.min(60, Math.max(0, (now - e.fixAt) / 1000));
                const nm = (gs * dt) / 3600;
                const rad = (trk * Math.PI) / 180;
                lat = e.lat + (nm * Math.cos(rad)) / 60;
                lon = e.lon + (nm * Math.sin(rad)) / (60 * Math.max(0.2, Math.cos((e.lat * Math.PI) / 180)));
            }
            e.marker.setLatLng([lat, lon]);
            const el = e.marker.getElement && e.marker.getElement();
            const rot = el && el.querySelector("[data-ac-rot]");
            if (rot && Number.isFinite(trk)) rot.style.transform = `rotate(${normalizeDeg(trk)}deg)`;
            if (el) el.classList.toggle("hosac-ac-tracked", false);
        });
        const sel = ukmilSelected && ukmilAircraft.get(ukmilSelected);
        if (sel && sel.marker) {
            const el = sel.marker.getElement && sel.marker.getElement();
            if (el) el.classList.add("hosac-ac-tracked");
        }
        if (ukmilFollowing) ukmilCentreOnSelected(false);
    }

    function ukmilCentreOnSelected(zoomIn) {
        const e = ukmilSelected && ukmilAircraft.get(ukmilSelected);
        if (!e || !e.marker || !ukmilMap) return;
        const pos = e.marker.getLatLng();
        if (zoomIn && ukmilMap.getZoom() < 8) ukmilMap.setView(pos, 8, { animate: true });
        else ukmilMap.panTo(pos, { animate: true, duration: 0.45 });
    }

    function ukmilFitAll() {
        if (!ukmilMap) return;
        const pts = [];
        ukmilAircraft.forEach((e) => { if (e.marker) pts.push(e.marker.getLatLng()); });
        if (pts.length) ukmilMap.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 8 });
        else ukmilMap.fitBounds([[UKMIL_BOUNDS.s, UKMIL_BOUNDS.w], [UKMIL_BOUNDS.n, UKMIL_BOUNDS.e]]);
    }

    function ukmilSelect(hex) {
        if (!ukmilAircraft.has(hex)) return;
        const prev = ukmilSelected;
        ukmilSelected = hex;
        ukmilFollowing = true;
        [prev, hex].forEach((h) => {
            const e = h && ukmilAircraft.get(h);
            if (e && e.line) {
                e.line.setStyle({ color: ukmilTrailColour(e, h), weight: h === hex ? 4 : 3, opacity: h === hex ? 0.95 : 0.9 });
                if (h === hex) { e.casing.bringToFront(); e.line.bringToFront(); }
            }
        });
        ukmilSyncFollowBtn();
        ukmilCentreOnSelected(true);
        ukmilRenderList();
        ukmilRenderStats();
        if (ukmilPopup && ukmilPopup.hex === hex) ukmilFillPopup(ukmilPopup.el, hex);
        else ukmilOpenPopup(hex);
    }

    function ukmilSyncFollowBtn() {
        if (ukmilPopup) ukmilFillPopup(ukmilPopup.el, ukmilPopup.hex);
        const btn = document.getElementById("ukmil-follow");
        if (!btn) return;
        btn.disabled = !ukmilSelected;
        btn.classList.toggle("is-active", Boolean(ukmilSelected && ukmilFollowing));
        btn.textContent = ukmilSelected && ukmilFollowing ? "Following" : "Follow";
    }

    function ukmilCallsign(ac) {
        return (ac.flight || "").trim() || ac.r || String(ac.hex || "").toUpperCase();
    }

    function ukmilAltText(ac) {
        if (ac.alt_baro === "ground") return "GND";
        const a = Number(ac.alt_baro);
        if (!Number.isFinite(a)) return "—";
        return a >= 10000 ? `FL${Math.round(a / 100)}` : `${a.toLocaleString()} ft`;
    }

    function ukmilRenderList() {
        const list = document.getElementById("ukmil-list");
        if (!list) return;
        if (!ukmilAircraft.size) {
            list.innerHTML = `<div class="ukmil-empty">${ukmilHasFitted ? "No military aircraft currently visible over the UK." : "Scanning UK airspace…"}</div>`;
            return;
        }
        const now = Date.now();
        const rows = Array.from(ukmilAircraft.entries())
            .sort((a, b) => ukmilCallsign(a[1].ac).localeCompare(ukmilCallsign(b[1].ac)))
            .map(([hex, e]) => {
                const ac = e.ac;
                const type = (ac.desc && String(ac.desc).trim()) || ac.t || "Unknown type";
                const sub = [type, ac.r && ac.r !== ukmilCallsign(ac) ? ac.r : "", ac.ownOp || ""].filter(Boolean).join(" · ");
                const lost = now - e.seenAt > UKMIL_LOST_MS || Number(ac.seen_pos) * 1000 > UKMIL_LOST_MS;
                const cls = `ukmil-row${hex === ukmilSelected ? " is-sel" : ""}${lost ? " is-lost" : ""}`;
                return `<div class="${cls}" data-hex="${acxEsc(hex)}" role="button" tabindex="0">` +
                    `<span class="ukmil-dot" style="background:${acxIconFill(ac)}"></span>` +
                    `<span class="ukmil-cs">${acxEsc(ukmilCallsign(ac))}</span>` +
                    `<span class="ukmil-alt">${acxEsc(ukmilAltText(ac))}</span>` +
                    `<span class="ukmil-sub">${acxEsc(sub)}${lost ? " · signal lost" : ""}</span>` +
                    `</div>`;
            });
        list.innerHTML = rows.join("");
    }

    function ukmilRenderStats() {
        const box = document.getElementById("ukmil-stats");
        if (!box) return;
        const e = ukmilSelected && ukmilAircraft.get(ukmilSelected);
        if (!e) {
            box.textContent = "";
            return;
        }
        const ac = e.ac;
        const parts = [
            `<b>${acxEsc(ukmilCallsign(ac))}</b>`,
            acxEsc((ac.desc && String(ac.desc).trim()) || ac.t || "Unknown type"),
            ac.r ? `Reg <b>${acxEsc(ac.r)}</b>` : "",
            `Alt <b>${acxEsc(ukmilAltText(ac))}</b>`,
            Number.isFinite(Number(ac.gs)) ? `Spd <b>${Math.round(Number(ac.gs))} kt</b>` : "",
            Number.isFinite(Number(ac.track)) ? `Hdg <b>${Math.round(normalizeDeg(Number(ac.track)))}°</b>` : "",
            ac.squawk ? `Sqk <b>${acxEsc(ac.squawk)}</b>` : "",
            ac.ownOp ? acxEsc(ac.ownOp) : ""
        ].filter(Boolean);
        box.innerHTML = parts.map((p) => `<span>${p}</span>`).join("");
    }

    /* ---- UK Military popup: photo, type, altitude, speed, heading, distance ---- */
    let ukmilPopup = null; // { hex, el, popup }

    function ukmilBuildPopupEl(hex) {
        const el = document.createElement("div");
        el.className = "acx-pop";
        el.innerHTML = `
            <div class="acx-pop-photo" data-f="photo">Loading photo…</div>
            <div class="acx-pop-body">
                <div class="acx-pop-head">
                    <span class="acx-pop-cs" data-f="cs"></span>
                    <span class="acx-pop-tag" data-f="tag"></span>
                </div>
                <div class="acx-pop-sub" data-f="sub"></div>
                <div class="acx-pop-route" data-f="route"></div>
                <div class="acx-pop-grid">
                    <div><span>Alt</span><b data-f="alt">—</b></div>
                    <div><span>Speed</span><b data-f="spd">—</b></div>
                    <div><span>Hdg</span><b data-f="hdg">—</b></div>
                    <div><span>Dist</span><b data-f="dist">—</b></div>
                </div>
                <a class="acx-pop-more" data-f="more" href="https://www.planespotters.net/" target="_blank" rel="noopener noreferrer">More photos ↗</a>
                <div class="acx-pop-actions">
                    <button type="button" class="acx-pop-btn acx-pop-btn--track" data-f="ukfollow">🎯 Follow</button>
                    <button type="button" class="acx-pop-btn acx-pop-btn--avio" data-f="uktrack" title="Close this map and track the aircraft in the main tracking window">📍 Track</button>
                </div>
            </div>`;
        el.querySelector('[data-f="uktrack"]').addEventListener("click", () => ukmilTrackOnMain(hex));
        el.querySelector('[data-f="ukfollow"]').addEventListener("click", () => {
            if (ukmilSelected !== hex) {
                ukmilSelect(hex);
                return;
            }
            ukmilFollowing = !ukmilFollowing;
            ukmilSyncFollowBtn();
            if (ukmilFollowing) ukmilCentreOnSelected(false);
            ukmilFillPopup(el, hex);
        });
        return el;
    }

    // Hand a military aircraft over to the main dashboard's tracking window. Works even when it is far
    // outside the local circle: a tracked aircraft is "pinned", so loadAircraft keeps re-finding it near
    // its last position (fetchPinnedOutsideCircle) and applyAircraftDataset never drops it.
    function ukmilTrackOnMain(hex) {
        const e = ukmilAircraft.get(hex);
        if (!e) return;
        const pos = e.marker ? e.marker.getLatLng() : { lat: e.lat, lng: e.lon };
        const ac = { ...e.ac, lat: pos.lat, lon: pos.lng };
        const id = getAircraftId(ac, pos.lat, pos.lng);
        const c = getSafeCoords();
        const dist = haversineMiles(c.lat, c.lon, pos.lat, pos.lng);

        const existing = aircraftMetaCache.get(id);
        aircraftMetaCache.set(id, {
            ...(existing || {}),
            ac: existing && existing.ac ? { ...existing.ac, ...ac } : ac,
            callsign: ukmilCallsign(ac),
            actualDistance: dist,
            outsideCircle: dist > getSafeRadiusMiles()
        });

        // Carry the trail already flown on the military map into the tracking breadcrumb.
        if (e.trail.length) {
            const seen = new Set();
            const merged = e.trail
                .map((p) => [p[0], p[1], Number(p[2]) || Date.now()])
                .concat(acxHistory.get(id) || [])
                .sort((a, b) => a[2] - b[2])
                .filter((p) => {
                    const k = `${p[0].toFixed(4)},${p[1].toFixed(4)}`;
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                });
            acxHistory.set(id, merged.slice(-600));
        }

        closeUkMilWatch();
        try {
            if (window.HOSAC_V2 && typeof window.HOSAC_V2.switchView === "function") window.HOSAC_V2.switchView("dashboard");
        } catch (_) {}
        startAircraftTracking(id);
        // Fetch straight away so the aircraft's marker appears on the main map without waiting a cycle.
        loadAircraft();
    }

    function ukmilFillPopup(el, hex) {
        const e = ukmilAircraft.get(hex);
        if (!el || !e) return;
        const c = getSafeCoords();
        const pos = e.marker ? e.marker.getLatLng() : { lat: e.lat, lng: e.lon };
        const dist = haversineMiles(c.lat, c.lon, pos.lat, pos.lng);
        acxFillPopupFields(el, e.ac, ukmilCallsign(e.ac), dist);
        const btn = el.querySelector('[data-f="ukfollow"]');
        if (btn) {
            const on = ukmilSelected === hex && ukmilFollowing;
            btn.textContent = on ? "■ Stop following" : "🎯 Follow";
            btn.classList.toggle("is-active", on);
            btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
    }

    function ukmilOpenPopup(hex) {
        const e = ukmilAircraft.get(hex);
        if (!e || !e.marker || !ukmilMap) return;
        acxEnsurePopupStyles();

        const el = ukmilBuildPopupEl(hex);
        ukmilFillPopup(el, hex);
        const size = getAircraftIconSize(e.ac);
        const popup = L.popup({
            className: "acx-popup",
            maxWidth: 250,
            minWidth: 250,
            offset: [0, -Math.max(4, Math.round(size / 2) - 5)],
            autoPan: true,
            autoPanPadding: [24, 24]
        })
            .setLatLng(e.marker.getLatLng())
            .setContent(el)
            .openOn(ukmilMap);
        // Fit once on open, then let it ride along with the moving marker without dragging the map.
        popup.options.autoPan = false;
        ukmilPopup = { hex, el, popup };

        const marker = e.marker;
        const ride = () => popup.setLatLng(marker.getLatLng());
        marker.on("move", ride);
        popup.on("remove", () => {
            marker.off("move", ride);
            if (ukmilPopup && ukmilPopup.popup === popup) ukmilPopup = null;
        });

        const stillOpen = () => ukmilPopup && ukmilPopup.popup === popup;
        fetchAircraftPhoto(e.ac).then((photo) => { if (stillOpen()) acxSetPopupPhoto(el, photo, e.ac); });
        fetchAdsbdbAircraft(e.ac).then(() => { if (stillOpen()) ukmilFillPopup(el, hex); });
    }

    async function loadAircraft() {
        if (loadingAircraft) return;
        loadingAircraft = true;

        const coords = getSafeCoords();
        const radiusNm = Math.max(25, Math.ceil(getSafeRadiusMiles() / MILES_PER_NM));

        if (!aircraftMap) {
            initAircraftMap();
        }

        if (aircraftMetaCache.size === 0) {
            const snap = readAircraftSnapshot(coords.lat, coords.lon);
            if (snap && Array.isArray(snap.aircraft)) {
                applyAircraftDataset(snap.aircraft, {
                    sourceLabel: "Snapshot Cache",
                    statusLabel: "Syncing…",
                    fromSnapshot: true
                });
            }
        }

        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timeoutId = controller ? setTimeout(() => controller.abort(), WORKER_TIMEOUT_MS) : null;

        try {
            const url = `${WORKER_URL}/lat/${encodeURIComponent(coords.lat.toFixed(2))}/lon/${encodeURIComponent(coords.lon.toFixed(2))}/dist/${encodeURIComponent(radiusNm)}`;
            const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
            if (!res.ok) {
                throw new Error(`Worker HTTP ${res.status}`);
            }

            const data = await res.json();
            const rawList = Array.isArray(data)
                ? data
                : (Array.isArray(data.ac) ? data.ac : (Array.isArray(data.aircraft) ? data.aircraft : []));

            const isStale = Boolean(data && data.stale);
            const sourceName = (data && data.source) || "ADS-B Worker";

            // Skip a reply that is the same snapshot (or an older one) than what is already shown.
            const areaKey = url;
            if (areaKey !== lastFeedAreaKey) {
                lastFeedAreaKey = areaKey;
                lastFeedNowMs = 0;
            }
            const feedNowMs = Number(data && data.now);
            if (Number.isFinite(feedNowMs) && feedNowMs > 0) {
                if (feedNowMs <= lastFeedNowMs) {
                    reportAircraftHealth(isStale ? "cached" : "live", `${rawList.length} aircraft via ${sourceName}`);
                    return;
                }
                lastFeedNowMs = feedNowMs;
            }

            if (!isStale && rawList.length > 0) {
                writeAircraftSnapshot(rawList, coords.lat, coords.lon, true);
            }

            const extraPinned = await fetchPinnedOutsideCircle(rawList);

            applyAircraftDataset(rawList, {
                sourceLabel: sourceName,
                statusLabel: isStale ? "Stale Feed" : "Live",
                fromSnapshot: false,
                extraPinned
            });
            acxPruneHistory();

            reportAircraftHealth(
                isStale ? "cached" : "live",
                `${rawList.length} aircraft via ${sourceName}`
            );
        } catch (err) {
            syncAircraftTelemetryCards({
                source: "ADS-B Worker",
                status: aircraftMetaCache.size > 0 ? "Stale / Retry" : "Offline"
            });
            reportAircraftHealth(
                aircraftMetaCache.size > 0 ? "cached" : "offline",
                err && err.message ? err.message : "ADS-B worker unreachable"
            );
        } finally {
            if (timeoutId) clearTimeout(timeoutId);
            loadingAircraft = false;
        }
    }

    function bindAircraftControls() {
        document.querySelectorAll("[data-ac-filter]").forEach((el) => {
            el.addEventListener("click", (e) => {
                e.preventDefault();
                const key = el.getAttribute("data-ac-filter") || "all";
                applyFilter(key);
            });
        });

        document.getElementById("btn-ac-closest")?.addEventListener("click", (e) => {
            e.preventDefault();
            openAvioframeClosest();
        });

        document.getElementById("btn-ac-ukmil")?.addEventListener("click", (e) => {
            e.preventDefault();
            openUkMilWatch();
        });

        document.getElementById("btn-ac-follow")?.addEventListener("click", (e) => {
            e.preventDefault();
            toggleFollowAircraft();
        });

        // Note: #btn-ac-board is handled by v2-shell.js capture delegation calling window.openAircraftBoard()

        document.getElementById("btn-ac-refresh")?.addEventListener("click", (e) => {
            e.preventDefault();
            loadAircraft();
        });
    }

    function startAircraftPolling() {
        if (refreshTimer) clearInterval(refreshTimer);
        refreshTimer = setInterval(() => {
            if (!document.hidden) {
                loadAircraft();
            }
        }, AIRCRAFT_REFRESH_MS);
    }

    function bootAircraftModule() {
        initAircraftMap();
        bindAircraftControls();
        applyFilter(activeFilter);
        loadAircraft();
        startAircraftPolling();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", bootAircraftModule);
    } else {
        bootAircraftModule();
    }

    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) {
            if (aircraftMap && typeof aircraftMap.invalidateSize === "function") {
                setTimeout(() => aircraftMap && aircraftMap.invalidateSize(), 60);
            }
            if (avioMap && typeof avioMap.invalidateSize === "function") {
                setTimeout(() => avioMap && avioMap.invalidateSize(), 80);
            }
            loadAircraft();
        }
    });

    function resizeAvioMapSoon() {
        if (avioMap && typeof avioMap.invalidateSize === "function") {
            setTimeout(() => avioMap && avioMap.invalidateSize(), 120);
        }
    }
    window.addEventListener("resize", resizeAvioMapSoon);
    window.addEventListener("orientationchange", resizeAvioMapSoon);

    // v2-shell dispatches this when it cannot find a board opener of its own.
    window.addEventListener("hosac:open-board", () => openAircraftBoard());

    window.addEventListener("hosac:location-updated", () => {
        initAircraftMap();
        loadAircraft();
    });

    window.addEventListener("hosac:tracking-radius-changed", (ev) => {
        const detail = ev && ev.detail;
        if (detail && Number.isFinite(Number(detail.aircraftTrackingRadiusKm)) && Number(detail.aircraftTrackingRadiusKm) > 0) {
            setAircraftTrackingRadius(Number(detail.aircraftTrackingRadiusKm));
        } else {
            updateAircraftRadiusCircle();
            loadAircraft();
        }
    });

    window.addEventListener("hosac:settings-updated", (ev) => {
        const detail = ev && ev.detail;
        if (detail && Number.isFinite(Number(detail.aircraftTrackingRadiusKm)) && Number(detail.aircraftTrackingRadiusKm) > 0) {
            setAircraftTrackingRadius(Number(detail.aircraftTrackingRadiusKm));
        } else {
            updateAircraftRadiusCircle();
            loadAircraft();
        }
    });

    window.loadAircraft = loadAircraft;
    window.initAircraftMap = initAircraftMap;
    window.setAircraftTrackingRadius = setAircraftTrackingRadius;
    window.openAircraftBoard = openAircraftBoard;
    window.closeAircraftBoard = closeAircraftBoard;
    window.toggleAircraftBoard = toggleAircraftBoard;
    window.openAvioframeForAircraft = openAvioframeForAircraft;
    window.openAvioframeClosest = openAvioframeClosest;
    window.openUkMilWatch = openUkMilWatch;
    window.closeUkMilWatch = closeUkMilWatch;
    window.closeAvioframeModal = closeAvioframeModal;
    window.startAircraftTracking = startAircraftTracking;
    // From an alert: show one aircraft on the map (switching the filter if it would hide it) and
    // follow it. Returns false if it isn't in the current feed.
    window.focusAircraftOnMap = function (id) {
        const key = String(id || "").trim().toUpperCase();
        const meta = key ? aircraftMetaCache.get(key) : null;
        if (!meta || !meta.ac) return false;
        if (!acMatchesFilter(meta.ac)) applyFilter("all");
        startAircraftTracking(key);
        try { document.getElementById("aircraft-map")?.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (_) {}
        return acxTrackedId === key;
    };
    window.stopAircraftTracking = stopAircraftTracking;
    window.toggleFollowAircraft = toggleFollowAircraft;
    // Used by the Live Sky view so aircraft there use the same colours as on the main map.
    window.HOSAC_aircraftColour = acxIconFill;
    // Emergency activity view: "AIR AMB" / "POLICE" / "SAR" or "" for one aircraft.
    window.HOSAC_emergencyService = getEmergencyService;
    window.HOSAC_aircraftId = (ac) => getAircraftId(ac, ac && ac.lat, ac && ac.lon);
    // Live Sky draws the same silhouettes as the map: shape key, size in px, and the SVG for a colour.
    window.HOSAC_aircraftIcon = (ac) => {
        const shape = getAircraftShape(ac);
        return { shape, size: getAircraftIconSize(ac), svg: (fill, outline) => aircraftSvg(shape, fill, 64, outline) };
    };
})();