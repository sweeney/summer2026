// GeoQuest mode — a GeoGuessr-style game.
//
// You're dropped into a Google Street View panorama somewhere on Earth. Look
// around for clues, then open the world map in the corner, zoom in and pin
// where you think you are. The closer the pin, the more points, plus a bonus
// for the right country (revealed at the end).
//
// Two ways to play, sharing one level ladder:
//   ⏱ Timed Challenge — five minutes to look around, then the street freezes
//                       and only the map is left.
//   🌍 Global Explorer — the same rounds with no clock.
//
// The ladder never ends. Within every hundred levels:
//   20–30 landmarks (easy first, then hard) · 40–49 capital cities (all hard)
//   every 50th a ★ Wonder level (×2) · every 100th a ★★ Grand Wonder (×3)
//   everything else: anywhere in the world, from famous city streets early on
//   to remote roads later, with scoring getting stricter as you climb.

import { createMap } from "./map.js?v=9";
import { latLonToWorld, worldToLatLon, haversineKm, countryAt } from "./geo.js?v=9";
import { byCode, flagUrl, DATA_BASE } from "./data.js?v=9";
import { PLACES } from "./places.js?v=9";
import * as store from "./store.js?v=9";

const LOOK_SECONDS = 5 * 60;
const MAX_POINTS = 5000;
const COUNTRY_BONUS = 1000;
const SVG_NS = "http://www.w3.org/2000/svg";

// ---- the level ladder -------------------------------------------------------

export function levelInfo(level) {
  const r = ((level - 1) % 100) + 1; // position within this hundred, 1..100
  const lap = Math.floor((level - 1) / 100); // how many hundreds already done
  const t = Math.min(1, (level - 1) / 150); // 0 → 1 overall difficulty
  const base = { level, lap, t, mult: 1, special: 0 };

  if (level % 100 === 0)
    return { ...base, kind: "s", special: 2, mult: 3, band: "★★ Grand Wonder", falloff: 400 };
  if (level % 50 === 0)
    return { ...base, kind: "s", special: 1, mult: 2, band: "★ Wonder level", falloff: 500 };
  if (r >= 20 && r <= 30) {
    const hard = r >= 25 || lap > 0;
    return { ...base, kind: "l", hard, band: hard ? "Landmarks · hard" : "Landmarks · easy", falloff: 900 - 500 * t };
  }
  if (r >= 40 && r <= 49) return { ...base, kind: "c", band: "Capital cities", falloff: 700 - 300 * t };
  const label = t < 0.2 ? "World · easy" : t < 0.6 ? "World · medium" : "World · hard";
  return { ...base, kind: "w", band: label, falloff: 2000 - 1200 * t };
}

// Points for a guess `km` away: 5000 for spot on, falling away smoothly. The
// falloff distance shrinks as levels climb, so the same miss earns less later.
function distancePoints(km, falloff) {
  if (km < 0.5) return MAX_POINTS;
  return Math.round(MAX_POINTS * Math.exp(-km / falloff));
}

// World rounds pick a difficulty around a centre that slides from easy (1) at
// level 1 to hard (3) by level ~150, with some spread either side.
function pickDifficulty(t) {
  const centre = 1 + 2 * t;
  const floor = t < 0.07 ? 0 : 0.06; // the first ten levels stay properly easy
  const w = [1, 2, 3].map((d) => Math.max(floor, 1 - Math.abs(centre - d)));
  let roll = Math.random() * (w[0] + w[1] + w[2]);
  for (let i = 0; i < 3; i++) if ((roll -= w[i]) <= 0) return i + 1;
  return 3;
}

function pickPlace(info, avoidId = null) {
  let pool = PLACES.filter((p) => p.kind === info.kind);
  let key = info.kind;
  if (info.kind === "w") {
    const d = pickDifficulty(info.t);
    pool = pool.filter((p) => p.d === d);
    key += d;
  } else if (info.kind === "l") {
    pool = pool.filter((p) => p.d === (info.hard ? 3 : 1));
    key += info.hard ? 3 : 1;
  }
  const seenAll = store.get("gqSeen", {});
  let seen = new Set(seenAll[key] || []);
  let fresh = pool.filter((p) => !seen.has(p.id) && p.id !== avoidId);
  if (!fresh.length) {
    seen = new Set(); // been everywhere in this pool — start it over
    fresh = pool.filter((p) => p.id !== avoidId);
  }
  const place = fresh[Math.floor(Math.random() * fresh.length)];
  seen.add(place.id);
  seenAll[key] = [...seen];
  store.set("gqSeen", seenAll);
  return place;
}

// ---- Street View ------------------------------------------------------------
// With a Google Maps API key we use the official Maps Embed API (free, but the
// key needs a billing account). Without one we fall back to the classic keyless
// Street View embed, which Google doesn't document and could change.

function panoUrl([lat, lng], heading) {
  const key = (store.get("gqKey", "") || "").trim();
  if (key) {
    return (
      "https://www.google.com/maps/embed/v1/streetview?key=" + encodeURIComponent(key) +
      `&location=${lat},${lng}&heading=${heading}&pitch=0&fov=90`
    );
  }
  return `https://maps.google.com/maps?q=&layer=c&cbll=${lat},${lng}&cbp=11,${heading},0,0,0&output=svembed`;
}

// ---- lakes and rivers -------------------------------------------------------
// Built by tools/build-water.mjs in the same world coordinates as the country
// outlines, as ready-to-draw layers, each with a zoom tier: a layer shows once
// the view is zoomed in at least that far (zoomTier below).
//
//   water.json         the big lakes and rivers, loaded with the first round
//   water-detail.json  the detailed set (down to the Tay and the Wye), loaded
//                      the first time anyone zooms in to tier 2; from then on
//                      it replaces the coarse set at tiers 2 and 3
//
// Each file is fetched once per visit and shared by every round. If one fails
// the map is just plainer, never broken.

const waterFiles = new Map();
function loadWater(name) {
  if (!waterFiles.has(name)) {
    waterFiles.set(name, fetch(DATA_BASE + name)
      .then((r) => (r.ok ? r.json() : null))
      .then((w) => w?.layers || null)
      .catch(() => null));
  }
  return waterFiles.get(name);
}

// How much water detail suits a view `w` units wide, of a world `full` wide:
// 0 the whole world · 1 a continent · 2 a large country · 3 the UK or closer.
const zoomTier = (w, full) => (w < full / 15 ? 3 : w < full / 6 ? 2 : w < full / 2.5 ? 1 : 0);

// ---- starting spots ---------------------------------------------------------
// data/spots.json (tools/build-spots.mjs) gives each place about a dozen
// starting points along real roads near it, so a place opens somewhere new
// each visit, and on a street rather than inside a building. A place without
// spots (or if the file fails to load) starts at its own coordinates.

let spotsPromise = null;
const loadSpots = () =>
  (spotsPromise ??= fetch(DATA_BASE + "spots.json")
    .then((r) => (r.ok ? r.json() : {}))
    .catch(() => ({})));

function pickSpot(place, spots) {
  const list = spots[place.id];
  return list?.length ? list[Math.floor(Math.random() * list.length)] : [place.lat, place.lng];
}

// ---- small helpers ----------------------------------------------------------

const h = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};
const svgEl = (name, attrs = {}) => {
  const e = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmt = (n) => Math.round(n).toLocaleString("en-GB");
const fmtKm = (km) => (km < 1 ? Math.round(km * 1000) + " m" : km < 10 ? km.toFixed(1) + " km" : fmt(km) + " km");
const fmtClock = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
const ease = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

// ---- the mode ---------------------------------------------------------------

export function initQuest(container, data) {
  const root = h("div", "gq");
  container.replaceChildren(root);

  const timers = new Set();
  const later = (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; };
  let tick = 0; // the timed-challenge interval
  let anim = 0; // map zoom animation frame
  let cleanupPlay = null; // listeners that only live while a round is on screen

  // ======================= home screen =======================================

  function showHome() {
    stopPlay();
    const level = store.get("gqLevel", 1);
    const info = levelInfo(level);
    const score = store.get("gqScore", 0);
    const best = store.get("gqBest", 0);
    const history = store.get("gqHistory", []);
    const keySet = !!(store.get("gqKey", "") || "").trim();

    root.innerHTML = `
      <section class="gq-home">
        <div class="gq-hero">
          <p class="section-label">Street View challenge</p>
          <h2>GeoQuest</h2>
          <p class="gq-lede">We drop you onto a street somewhere on Earth. Look around for clues —
          signs, languages, cars, plants, which side of the road people drive on — then pin where you think you are.</p>
          <div class="gq-stats">
            <div><span class="section-label">Next level</span><b>${level}</b><small>${esc(info.band)}</small></div>
            <div><span class="section-label">Total score</span><b>${fmt(score)}</b><small>points</small></div>
            <div><span class="section-label">Best round</span><b>${fmt(best)}</b><small>points</small></div>
          </div>
        </div>

        <div class="gq-cards">
          <button class="gq-card gq-card-timed" data-mode="timed" type="button">
            <span class="gq-card-icon">⏱</span>
            <span class="gq-card-title">Timed Challenge</span>
            <span class="gq-card-text">Five minutes to look around. When the clock runs out the street freezes — then it's down to the map.</span>
            <span class="gq-card-go">Play level ${level} →</span>
          </button>
          <button class="gq-card gq-card-explore" data-mode="explore" type="button">
            <span class="gq-card-icon">🌍</span>
            <span class="gq-card-title">Global Explorer</span>
            <span class="gq-card-text">No clock. Wander up and down the roads for as long as you like before you guess.</span>
            <span class="gq-card-go">Play level ${level} →</span>
          </button>
        </div>

        ${ladderHtml(level)}

        ${history.length ? `
        <div class="gq-history">
          <p class="section-label">Recent rounds</p>
          <ol>${history.map((r) => `
            <li><span class="gq-h-lv">L${r.level}</span><span class="gq-h-name">${esc(r.name)}</span>
            <span class="gq-h-km">${fmtKm(r.km)}</span><span class="gq-h-pts">${fmt(r.pts)}</span></li>`).join("")}
          </ol>
        </div>` : ""}

        <details class="gq-setup">
          <summary>Street View settings</summary>
          <p>GeoQuest works without any setup, using Google's classic Street View embed. If the street
          ever shows up blank, paste a <b>Google Maps API key</b> with the <i>Maps Embed API</i> enabled —
          it's free to use, though Google asks for a billing account. The key is only stored in this browser.</p>
          <div class="gq-keyrow">
            <input type="password" class="gq-key" placeholder="Google Maps API key (optional)" value="${esc(store.get("gqKey", ""))}" autocomplete="off" spellcheck="false" />
            <button type="button" class="seg-btn gq-key-save">Save</button>
          </div>
          <p class="gq-keynote">${keySet ? "Using your API key (official Maps Embed API)." : "Using the keyless embed."}</p>
          <p><button type="button" class="seg-btn gq-reset">Reset my progress</button></p>
        </details>
      </section>`;

    root.querySelectorAll(".gq-card").forEach((b) => (b.onclick = () => startRound(b.dataset.mode)));
    root.querySelector(".gq-key-save").onclick = () => {
      store.set("gqKey", root.querySelector(".gq-key").value.trim());
      showHome();
      root.querySelector(".gq-setup").open = true;
    };
    root.querySelector(".gq-reset").onclick = (e) => {
      const btn = e.currentTarget;
      if (btn.dataset.armed) {
        for (const k of ["gqLevel", "gqScore", "gqBest", "gqHistory", "gqSeen", "gqRound"]) store.set(k, undefined);
        showHome();
      } else {
        btn.dataset.armed = "1";
        btn.textContent = "Tap again to wipe your level and score";
      }
    };
  }

  // The current hundred as a strip of bands, with "you are here".
  function ladderHtml(level) {
    const lap = Math.floor((level - 1) / 100);
    const off = lap * 100;
    const bands = [
      [1, 19, "World", "w"], [20, 30, "Landmarks", "l"], [31, 39, "World", "w"],
      [40, 49, "Capitals", "c"], [50, 50, "★", "s1"], [51, 99, "World", "w"], [100, 100, "★★", "s2"],
    ];
    const r = ((level - 1) % 100) + 1;
    return `
      <div class="gq-ladder">
        <p class="section-label">The road ahead · levels ${off + 1}–${off + 100}</p>
        <div class="gq-strip">
          ${bands.map(([a, b, label, k]) => `
            <div class="gq-band gq-b-${k}" style="flex:${b - a + 1}" title="Levels ${off + a}–${off + b}">
              <span>${label}</span>
            </div>`).join("")}
          <div class="gq-here" style="left:${((r - 0.5) / 100) * 100}%"><i></i></div>
        </div>
        <ul class="gq-legend">
          <li><b>${off + 20}–${off + 30}</b> famous landmarks, easy then hard</li>
          <li><b>${off + 40}–${off + 49}</b> capital cities, all on the tricky side</li>
          <li><b>${off + 50}</b> ★ Wonder level — double points</li>
          <li><b>${off + 100}</b> ★★ Grand Wonder — triple points</li>
          <li>Everything else: anywhere in the world, getting harder as you climb. The levels never end.</li>
        </ul>
      </div>`;
  }

  // ======================= a round ===========================================

  async function startRound(mode) {
    const level = store.get("gqLevel", 1);
    const info = levelInfo(level);
    const spots = await loadSpots();

    // A round survives a page refresh (same place, same spot, same clock), so
    // refreshing isn't a way to dodge a hard spot or win back time.
    let round = store.get("gqRound", null);
    const place0 = round && PLACES.find((p) => p.id === round.id);
    if (!round || round.level !== level || !place0) {
      const place = pickPlace(info);
      round = { level, id: place.id, at: pickSpot(place, spots), heading: Math.floor(Math.random() * 360) };
    }
    if (!round.at) round.at = [place0.lat, place0.lng]; // a round saved before spots existed
    if (mode === "timed" && !round.deadline) round.deadline = Date.now() + LOOK_SECONDS * 1000;
    round.mode = mode;
    store.set("gqRound", round);
    playRound(round, info, spots);
  }

  function playRound(round, info, spotsNow) {
    stopPlay();
    let place = PLACES.find((p) => p.id === round.id);
    const timed = round.mode === "timed";

    root.innerHTML = "";
    const play = h("div", "gq-play" + (info.special ? " gq-special gq-special-" + info.special : ""));
    play.innerHTML = `
      <div class="gq-pano"><p class="gq-pano-loading">Loading the street…</p><iframe title="Street View — where are you?"
        allow="fullscreen" referrerpolicy="no-referrer-when-downgrade" loading="eager"></iframe></div>
      <div class="gq-lock" hidden><div><b>⏱ Time's up!</b><span>The street has frozen. Make your guess on the map.</span>
        <button type="button" class="gq-btn gq-lock-map">Open the map</button></div></div>
      <div class="gq-hud">
        <div class="gq-hud-level"><span class="section-label">Level</span><b>${round.level}</b></div>
        <div class="gq-hud-band">${esc(info.band)}${info.mult > 1 ? ` <em>×${info.mult}</em>` : ""}</div>
        ${timed ? `<div class="gq-clock" aria-live="off">5:00</div>` : `<div class="gq-clock gq-clock-free">No clock</div>`}
        <div class="gq-hud-btns">
          <button type="button" class="gq-mini gq-home-btn" title="Back to the GeoQuest menu">⌂ Menu</button>
          <button type="button" class="gq-mini gq-swap" title="If you've landed indoors, or the street is blank or black, try another spot">↻ Indoors or blank? New spot</button>
        </div>
      </div>
      <div class="gq-guess">
        <div class="gq-map" aria-label="World map — click to open, then tap where you think you are"></div>
        <div class="gq-map-hint">🗺 Tap to open the map</div>
        <div class="gq-zoom">
          <button type="button" class="gq-zbtn" data-z="in" aria-label="Zoom in">+</button>
          <button type="button" class="gq-zbtn" data-z="out" aria-label="Zoom out">−</button>
          <button type="button" class="gq-zbtn" data-z="fit" aria-label="Whole world">⤢</button>
        </div>
        <div class="gq-guess-bar">
          <button type="button" class="gq-btn gq-back">← Back to the street</button>
          <button type="button" class="gq-btn gq-go" disabled>Pin your guess first</button>
        </div>
        <div class="gq-result" hidden></div>
      </div>
      <div class="gq-intro"><div>
        ${info.special ? `<p class="gq-intro-star">${info.special === 2 ? "★★" : "★"}</p>` : ""}
        <p class="section-label">Level ${round.level}</p>
        <h3>${info.special === 2 ? "Grand Wonder!" : info.special === 1 ? "Wonder level!" : esc(info.band)}</h3>
        <p>${info.mult > 1 ? `Points ×${info.mult} — one of the wonders of the world is hiding here.` :
          info.kind === "l" ? "You're somewhere near a famous landmark." :
          info.kind === "c" ? "You're in a capital city. Which one?" : "You could be anywhere on Earth."}</p>
      </div></div>`;
    root.appendChild(play);
    document.body.classList.add("gq-playing");

    const $ = (s) => play.querySelector(s);
    const iframe = $("iframe");
    const lock = $(".gq-lock");
    const clock = $(".gq-clock");
    const guessBox = $(".gq-guess");
    const goBtn = $(".gq-go");
    const resultBox = $(".gq-result");

    function loadPano() {
      $(".gq-pano-loading").hidden = false;
      iframe.onload = () => ($(".gq-pano-loading").hidden = true);
      iframe.src = panoUrl(round.at, round.heading);
    }
    loadPano();

    later(() => $(".gq-intro").classList.add("gone"), info.special ? 2600 : 1600);
    $(".gq-intro").onclick = () => $(".gq-intro").classList.add("gone");

    // ---- the map --------------------------------------------------------------
    const map = createMap(data);
    map.setRegion("all");
    $(".gq-map").appendChild(map.svg);
    const svg = map.svg;
    svg.removeAttribute("role");
    const WORLD = map.baseView(); // [x, y, w, h] of the whole world
    // lakes under rivers, both over the land and under the pins
    const water = svgEl("g", { class: "gq-water", "data-z": 0 });
    svg.insertBefore(water, svg.querySelector(".labels"));
    const lakes = svgEl("g"), rivers = svgEl("g");
    water.append(lakes, rivers);
    function addWater(name, set) {
      loadWater(name).then((layers) => {
        if (!layers || !water.isConnected) return;
        for (const { kind, tier, d } of layers) {
          (kind === "lake" ? lakes : rivers).appendChild(svgEl("path", { class: `gq-${kind} ${set} t${tier}`, d }));
        }
        if (set === "detail") water.classList.add("has-detail");
      });
    }
    addWater("water.json", "base");
    let detailAsked = false;
    const marks = svgEl("g", { class: "gq-marks" });
    svg.appendChild(marks);

    let vb = WORLD.slice();
    let guess = null; // [x, y] in map units
    let revealed = false;
    let big = false;

    // The view box always matches the map box's shape, so the world fills it
    // edge to edge (sea beyond) instead of letterboxing.
    function fitBox() {
      const el = $(".gq-map");
      const r = el.clientWidth / Math.max(1, el.clientHeight) || 2;
      let [x, y, w, hh] = WORLD;
      if (r > w / hh) { const nw = hh * r; x -= (nw - w) / 2; w = nw; }
      else { const nh = w / r; y -= (nh - hh) / 2; hh = nh; }
      return [x, y, w, hh];
    }
    // The first view when the map opens: the whole world, except on tall
    // (portrait) screens, where that would be a thin strip — there the land
    // fills the height and you pan sideways.
    function openingBox() {
      const fit = fitBox();
      const hh = Math.min(fit[3], WORLD[3] * 0.9);
      const w = hh * (fit[2] / fit[3]);
      const cx = WORLD[0] + WORLD[2] * 0.52, cy = WORLD[1] + WORLD[3] * 0.5;
      return [cx - w / 2, cy - hh / 2, w, hh];
    }
    function normalize(box) {
      const fit = fitBox();
      let w = Math.min(Math.max(box[2], WORLD[2] / 400), fit[2]);
      const hh = w * (fit[3] / fit[2]);
      let cx = box[0] + box[2] / 2, cy = box[1] + box[3] / 2;
      cx = Math.min(Math.max(cx, WORLD[0]), WORLD[0] + WORLD[2]);
      cy = Math.min(Math.max(cy, WORLD[1]), WORLD[1] + WORLD[3]);
      if (w >= fit[2] - 1e-6) { cx = fit[0] + fit[2] / 2; cy = fit[1] + fit[3] / 2; }
      return [cx - w / 2, cy - hh / 2, w, hh];
    }
    function setVB(box) {
      vb = normalize(box);
      map.setView(vb);
      sizeMarks();
    }
    const unitsPerPx = () => vb[2] / Math.max(1, svg.clientWidth || 300);

    function toMap(clientX, clientY) {
      const ctm = svg.getScreenCTM();
      if (!ctm) return null;
      const p = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
      return [p.x, p.y];
    }
    function zoomAt(pt, factor) {
      const w = vb[2] * factor;
      const k = Math.min(Math.max(w, WORLD[2] / 400), fitBox()[2]) / vb[2];
      setVB([pt[0] - (pt[0] - vb[0]) * k, pt[1] - (pt[1] - vb[1]) * k, vb[2] * k, vb[3] * k]);
    }
    function animateTo(target, ms = 800) {
      cancelAnimationFrame(anim);
      const from = vb.slice();
      const to = normalize(target);
      const t0 = performance.now();
      const step = (now) => {
        const e = ease(Math.min(1, (now - t0) / ms));
        setVB(from.map((v, i) => v + (to[i] - v) * e));
        anim = e < 1 ? requestAnimationFrame(step) : 0;
      };
      anim = requestAnimationFrame(step);
    }

    // pins and the line between them stay the same size on screen at any zoom
    function sizeMarks() {
      const u = unitsPerPx();
      for (const m of marks.querySelectorAll("[data-px]")) m.setAttribute("r", +m.dataset.px * u);
      const z = zoomTier(vb[2], WORLD[2]);
      water.dataset.z = z;
      if (z >= 2 && !detailAsked) { detailAsked = true; addWater("water-detail.json", "detail"); }
    }
    function drawMarks(actual) {
      marks.replaceChildren();
      if (actual && guess) {
        marks.appendChild(svgEl("line", { class: "gq-line", x1: guess[0], y1: guess[1], x2: actual[0], y2: actual[1] }));
      }
      if (guess) {
        marks.appendChild(svgEl("circle", { class: "gq-pin", cx: guess[0], cy: guess[1], "data-px": 8 }));
        marks.appendChild(svgEl("circle", { class: "gq-pin-dot", cx: guess[0], cy: guess[1], "data-px": 2.5 }));
      }
      if (actual) {
        marks.appendChild(svgEl("circle", { class: "gq-actual-ring", cx: actual[0], cy: actual[1], "data-px": 16 }));
        marks.appendChild(svgEl("circle", { class: "gq-actual", cx: actual[0], cy: actual[1], "data-px": 8 }));
      }
      sizeMarks();
    }

    function setBig(on) {
      if (revealed && !on) return;
      big = on;
      guessBox.classList.toggle("big", on);
      // the map box just changed shape: re-fit, keeping the pin in view
      requestAnimationFrame(() => {
        setVB(openingBox());
        if (on && guess) setVB([guess[0] - vb[2] / 8, guess[1] - vb[3] / 8, vb[2] / 4, vb[3] / 4]);
      });
    }

    // pointer handling: drag to pan, pinch / wheel to zoom, tap to pin
    const pointers = new Map();
    let gesture = null;
    function onDown(e) {
      if (!big || revealed) return;
      svg.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, [e.clientX, e.clientY]);
      if (pointers.size === 1) gesture = { moved: false, start: [e.clientX, e.clientY], last: [e.clientX, e.clientY] };
      else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        gesture = { moved: true, pinch: Math.hypot(a[0] - b[0], a[1] - b[1]) };
      }
    }
    function onMove(e) {
      if (!pointers.has(e.pointerId) || !gesture) return;
      pointers.set(e.pointerId, [e.clientX, e.clientY]);
      if (pointers.size === 2 && gesture.pinch) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        const mid = toMap((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
        if (mid && d > 0) zoomAt(mid, gesture.pinch / d);
        gesture.pinch = d;
        return;
      }
      if (pointers.size !== 1) return;
      const [x, y] = [e.clientX, e.clientY];
      if (!gesture.moved && Math.hypot(x - gesture.start[0], y - gesture.start[1]) > 6) gesture.moved = true;
      if (gesture.moved) {
        const u = unitsPerPx();
        setVB([vb[0] - (x - gesture.last[0]) * u, vb[1] - (y - gesture.last[1]) * u, vb[2], vb[3]]);
        svg.classList.add("dragging");
      }
      gesture.last = [x, y];
    }
    function onUp(e) {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      svg.classList.remove("dragging");
      if (pointers.size === 0 && gesture && !gesture.moved && !gesture.pinch) {
        const p = toMap(e.clientX, e.clientY);
        if (p) placePin(p);
      }
      if (pointers.size === 0) gesture = null;
    }
    function onWheel(e) {
      if (!big || revealed) return;
      e.preventDefault();
      const p = toMap(e.clientX, e.clientY);
      if (p) zoomAt(p, Math.exp(Math.max(-60, Math.min(60, e.deltaY)) * 0.006));
    }
    svg.addEventListener("pointerdown", onDown);
    svg.addEventListener("pointermove", onMove);
    svg.addEventListener("pointerup", onUp);
    svg.addEventListener("pointercancel", onUp);
    svg.addEventListener("wheel", onWheel, { passive: false });

    function placePin(p) {
      guess = p;
      drawMarks(null);
      goBtn.disabled = false;
      goBtn.textContent = "Guess!";
      guessBox.classList.add("pinned");
    }

    $(".gq-map").addEventListener("click", () => { if (!big) setBig(true); });
    $(".gq-map-hint").onclick = () => setBig(true);
    $(".gq-back").onclick = () => setBig(false);
    $(".gq-lock-map").onclick = () => setBig(true);
    goBtn.onclick = () => {
      if (!big) return setBig(true);
      if (guess && !revealed) submit();
    };
    play.querySelectorAll(".gq-zbtn").forEach((b) => {
      b.onclick = () => {
        const c = [vb[0] + vb[2] / 2, vb[1] + vb[3] / 2];
        if (b.dataset.z === "fit") animateTo(fitBox(), 400);
        else zoomAt(c, b.dataset.z === "in" ? 0.6 : 1 / 0.6);
      };
    });

    $(".gq-home-btn").onclick = () => showHome();
    $(".gq-swap").onclick = () => {
      // No penalty: the spot was indoors or had no picture. A fresh place
      // (a nearby spot could well have the same problem), fresh clock.
      place = pickPlace(info, place.id);
      round.id = place.id;
      round.at = pickSpot(place, spotsNow);
      round.heading = Math.floor(Math.random() * 360);
      if (timed) round.deadline = Date.now() + LOOK_SECONDS * 1000;
      store.set("gqRound", round);
      lock.hidden = true;
      play.classList.remove("frozen");
      loadPano();
    };

    // ---- the clock ----------------------------------------------------------
    let timeUp = false;
    function updateClock() {
      if (!timed || revealed) return;
      const left = Math.max(0, (round.deadline - Date.now()) / 1000);
      clock.textContent = fmtClock(Math.ceil(left));
      clock.classList.toggle("low", left <= 30);
      if (left <= 0 && !timeUp) {
        timeUp = true;
        lock.hidden = false; // a cover over the street: no more looking around
        play.classList.add("frozen");
        setBig(true);
      } else if (left > 0 && timeUp) {
        timeUp = false;
      }
    }
    if (timed) {
      updateClock();
      tick = setInterval(updateClock, 250);
    }

    // ---- keyboard ---------------------------------------------------------------
    function onKey(e) {
      if (e.target.closest && e.target.closest("input, textarea")) return;
      if (e.key === "Escape" && big && !revealed && !timeUp) setBig(false);
      else if (e.key === "Enter" && big && guess && !revealed) { e.preventDefault(); submit(); }
      else if ((e.key === "m" || e.key === "M") && !big) setBig(true);
    }
    function onResize() { if (!anim) setVB(vb); }
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    cleanupPlay = () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };

    requestAnimationFrame(() => setVB(fitBox()));

    // ---- scoring and the reveal -------------------------------------------------
    function guessedCountry(p) {
      const at = countryAt(data, p);
      if (at) return at;
      // tapped just off a (simplified) coastline: take the nearest country
      for (const r of [0.5, 1, 1.5]) {
        for (let a = 0; a < 16; a++) {
          const c = countryAt(data, [p[0] + r * Math.cos((a * Math.PI) / 8), p[1] + r * Math.sin((a * Math.PI) / 8)]);
          if (c) return c;
        }
      }
      return null;
    }

    function submit() {
      revealed = true;
      clearInterval(tick);
      guessBox.classList.add("revealed");
      // scored from where you actually stood, not the place's nominal point
      const [lat, lng] = round.at;
      const actual = latLonToWorld(data, [lng, lat]);
      const km = haversineKm(worldToLatLon(data, guess), [lng, lat]);
      const gc = guessedCountry(guess);
      const rightCountry = gc === place.cca3 || km < 25;
      const distPts = distancePoints(km, info.falloff);
      const bonus = rightCountry ? COUNTRY_BONUS : 0;
      const total = (distPts + bonus) * info.mult;

      // progress is saved the moment you guess, so it can't be replayed
      const level = round.level;
      store.set("gqLevel", level + 1);
      store.set("gqScore", store.get("gqScore", 0) + total);
      if (total > store.get("gqBest", 0)) store.set("gqBest", total);
      store.set("gqHistory", [{ level, name: place.name, km, pts: total }, ...store.get("gqHistory", [])].slice(0, 8));
      store.set("gqRound", null);

      // colour the real country in, and a wrong guess's country too
      map.clearFills();
      map.setFill(place.cca3, "found");
      if (gc && !rightCountry) map.setFill(gc, "missed");
      drawMarks(actual);

      const country = byCode(data, place.cca3);
      const guessName = gc ? byCode(data, gc)?.name : null;
      const next = levelInfo(level + 1);
      const verdict =
        km < 1 ? "Spot on!" : km < 25 ? "Brilliant!" : km < 250 ? "So close!" : km < 1000 ? "Good guess!" :
        rightCountry ? "Right country!" : km < 3000 ? "Not bad!" : "Way off — but now you know!";

      resultBox.hidden = false;
      resultBox.innerHTML = `
        <div class="gq-res-card">
          <p class="section-label">Level ${level}${info.mult > 1 ? ` · ${esc(info.band)}` : ""}</p>
          <h3>${verdict}</h3>
          <p class="gq-res-place">
            ${country ? `<img src="${flagUrl(country)}" alt="" class="gq-res-flag" />` : ""}
            <span>You were at <b>${esc(place.name)}</b>${country ? ` in <b>${esc(country.name)}</b>` : ""}.</span>
          </p>
          <div class="gq-res-rows">
            <div><span>Your pin was</span><b>${fmtKm(km)} away</b></div>
            <div><span>Distance points</span><b>${fmt(distPts)}</b></div>
            <div class="${rightCountry ? "ok" : "no"}"><span>${rightCountry ? "✓ Right country" :
              guessName ? `✗ You guessed ${esc(guessName)}` : "✗ That pin was in the sea"}</span>
              <b>${rightCountry ? "+" + fmt(COUNTRY_BONUS) : "+0"}</b></div>
            ${info.mult > 1 ? `<div class="gq-mult"><span>${info.special === 2 ? "★★" : "★"} Wonder bonus</span><b>×${info.mult}</b></div>` : ""}
            <div class="gq-res-total"><span>This round</span><b>${fmt(total)}</b></div>
          </div>
          <p class="gq-res-sum">Total score <b>${fmt(store.get("gqScore", 0))}</b></p>
          <div class="gq-res-btns">
            <button type="button" class="gq-btn gq-next">Level ${level + 1} · ${esc(next.band)} →</button>
            <button type="button" class="gq-btn gq-btn-quiet gq-menu">Menu</button>
          </div>
          <p class="gq-res-link"><a href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat},${lng}" target="_blank" rel="noopener">Explore this place in Google Maps ↗</a></p>
        </div>`;
      // Frame both pins in the space above the results card.
      const minX = Math.min(guess[0], actual[0]), maxX = Math.max(guess[0], actual[0]);
      const minY = Math.min(guess[1], actual[1]), maxY = Math.max(guess[1], actual[1]);
      const fit = fitBox();
      const boxH = guessBox.clientHeight || 1;
      const cardTop = resultBox.getBoundingClientRect().top - guessBox.getBoundingClientRect().top;
      const room = Math.min(0.85, Math.max(0.25, cardTop / boxH - 0.06)); // share of the height that's clear
      const w = Math.max((maxX - minX) * 1.35, ((maxY - minY) * 1.35 * fit[2]) / (fit[3] * room), WORLD[2] / 40);
      const hh = (w * fit[3]) / fit[2];
      const top = (minY + maxY) / 2 - hh * (0.03 + room / 2);
      animateTo([(minX + maxX) / 2 - w / 2, top, w, hh], 1100);

      resultBox.querySelector(".gq-next").onclick = () => startRound(round.mode);
      resultBox.querySelector(".gq-menu").onclick = () => showHome();
      later(() => resultBox.querySelector(".gq-next")?.focus({ preventScroll: true }), 50);

      if (info.special || total >= MAX_POINTS * info.mult) confetti(play, info.special === 2 ? 90 : 50);
    }
  }

  function confetti(host, n) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const box = h("div", "gq-confetti");
    const colours = ["#02aaa2", "#f2c14e", "#e8434f", "#62ab63", "#5b8def", "#fff"];
    for (let i = 0; i < n; i++) {
      const s = h("i");
      s.style.left = Math.random() * 100 + "%";
      s.style.background = colours[i % colours.length];
      s.style.animationDelay = Math.random() * 0.8 + "s";
      s.style.animationDuration = 2.2 + Math.random() * 1.6 + "s";
      s.style.transform = `rotate(${Math.random() * 360}deg)`;
      box.appendChild(s);
    }
    host.appendChild(box);
    later(() => box.remove(), 5000);
  }

  function stopPlay() {
    clearInterval(tick);
    tick = 0;
    cancelAnimationFrame(anim);
    anim = 0;
    if (cleanupPlay) cleanupPlay();
    cleanupPlay = null;
    document.body.classList.remove("gq-playing");
  }

  showHome();

  return {
    destroy() {
      stopPlay();
      for (const id of timers) clearTimeout(id);
      timers.clear();
      root.remove();
    },
  };
}
