#!/usr/bin/env node
// Regenerates ../data/water.json and ../data/water-detail.json: lakes and
// rivers for GeoQuest's world map. No-one finds Chicago without Lake Michigan.
//
// Two files, so the first round doesn't pay for detail it may never zoom into:
//
//   water.json         Natural Earth 1:50m — the big lakes and rivers. Loaded
//                      with the first round.
//   water-detail.json  Natural Earth 1:10m, plus its Europe supplement (the
//                      Tweed, Tay, Wye, Great Ouse…). Loaded the first time the
//                      map is zoomed in, and replaces water.json from then on.
//
// Every layer carries a zoom tier; the app shows a layer once the view is
// zoomed in at least that far (see zoomTier in js/quest.js):
//   0 whole world · 1 a continent or so · 2 a large country · 3 the UK or closer
//
// The paths must sit exactly on top of countries.json's world paths, so this
// uses the same projection (Equal Earth fitted to WORLD_WIDTH) and rounding,
// and refuses to write if the viewBox differs from the one in countries.json.
// The 1:10m lines carry far more points than the map can show, so each line is
// simplified (Douglas–Peucker) to below the coordinate precision first.
//
// Output: { source, viewBox, layers: [{ kind: "lake" | "river", tier, d }] }
//
// Run:  npm run water   (in tools/)   ·   --refresh re-downloads the sources
// All sources are public domain (naturalearthdata.com).

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { geoEqualEarth, geoPath } from "d3-geo";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA = resolve(__dirname, "..", "data");
const CACHE = resolve(__dirname, ".cache");
const REFRESH = process.argv.includes("--refresh");

// Keep in step with build-data.mjs.
const WORLD_WIDTH = 2000;
const COORD_PRECISION = 1;
const K = 10 ** COORD_PRECISION;
const SIMPLIFY = 0.5 / K; // drop points that bend a line by less than half a rounding step

const NE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/";
const SRC = {
  lakes50: "ne_50m_lakes",
  rivers50: "ne_50m_rivers_lake_centerlines",
  lakes10: "ne_10m_lakes",
  rivers10: "ne_10m_rivers_lake_centerlines",
  lakesEu: "ne_10m_lakes_europe",
  riversEu: "ne_10m_rivers_europe",
};

const isRiver = (f) => /River/.test(f.properties.featurecla); // not lake centrelines
const rank = (f) => f.properties.scalerank;

// [file, kind, which features, tier]
const BASE = [
  ["lakes50", "lake", (f) => rank(f) <= 1, 0],
  ["lakes50", "lake", (f) => rank(f) >= 2 && rank(f) <= 4, 1],
  ["lakes50", "lake", (f) => rank(f) >= 5, 2],
  ["rivers50", "river", (f) => isRiver(f) && rank(f) <= 2, 0],
  ["rivers50", "river", (f) => isRiver(f) && rank(f) >= 3 && rank(f) <= 4, 1],
  ["rivers50", "river", (f) => isRiver(f) && rank(f) === 5, 2],
];
const DETAIL = [
  ["lakes10", "lake", (f) => rank(f) <= 7, 2],
  ["lakes10", "lake", (f) => rank(f) >= 8, 3],
  ["lakesEu", "lake", () => true, 3],
  // At country scale, only the bigger rivers (rank ≤ 6, e.g. the Thames); the
  // rest (Severn, Trent…) wait for UK scale so borders stay readable.
  ["rivers10", "river", (f) => isRiver(f) && rank(f) <= 6, 2],
  ["rivers10", "river", (f) => isRiver(f) && rank(f) >= 7, 3],
  ["riversEu", "river", isRiver, 3],
];

// ---- helpers ----------------------------------------------------------------

async function loadCached(name) {
  mkdirSync(CACHE, { recursive: true });
  const file = resolve(CACHE, name + ".geojson");
  if (existsSync(file) && !REFRESH) return JSON.parse(readFileSync(file, "utf8"));
  const url = NE + name + ".geojson";
  process.stdout.write(`  fetching ${url} ... `);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const text = await res.text();
  writeFileSync(file, text);
  console.log(`ok (${(text.length / 1024).toFixed(0)} KiB)`);
  return JSON.parse(text);
}

// Douglas–Peucker on a flat [x, y, x, y, …] list.
function simplify(pts, tol) {
  const n = pts.length / 2;
  if (n <= 2) return pts;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = pts[2 * a], ay = pts[2 * a + 1], bx = pts[2 * b], by = pts[2 * b + 1];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
    let worst = -1, at = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[2 * i], py = pts[2 * i + 1];
      const d = len ? Math.abs(dy * px - dx * py + bx * ay - by * ax) / len : Math.hypot(px - ax, py - ay);
      if (d > worst) { worst = d; at = i; }
    }
    if (worst > tol) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[2 * i], pts[2 * i + 1]);
  return out;
}

// d3-geo's path strings only use M, L and Z, so they split cleanly into parts.
// Each part is simplified, rounded and de-duplicated; closed rings that
// collapse below a triangle (lakes smaller than a rounding step) are dropped.
const r1 = (n) => Math.round(n * K) / K;
// A relative step written as tersely as SVG allows: leading zeros dropped, a
// space only where two numbers would otherwise run together.
function num(v) {
  const t = String(r1(v)).replace(/^(-?)0\./, "$1.");
  return (t[0] === "-" ? "" : " ") + t;
}
function tidy(d) {
  let out = "";
  for (const [, body, close] of d.matchAll(/M([^MZ]+)(Z?)/g)) {
    const nums = body.split(/[L,]/).map(Number);
    const pts = simplify(nums, SIMPLIFY);
    const ring = [];
    for (let i = 0; i < pts.length; i += 2) {
      const x = r1(pts[i]), y = r1(pts[i + 1]);
      if (ring.length && ring[ring.length - 2] === x && ring[ring.length - 1] === y) continue;
      ring.push(x, y);
    }
    if (ring.length < (close ? 6 : 4)) continue;
    // Absolute start, then relative steps in whole rounding units: "l3-2"
    // rather than "L-123.4,56.7" — under half the size, the same shape.
    let s = "M" + ring[0] + "," + ring[1] + "l";
    for (let i = 2; i < ring.length; i += 2) {
      s += num(ring[i] - ring[i - 2]) + num(ring[i + 1] - ring[i - 1]);
    }
    out += s + (close ? "z" : "");
  }
  return out;
}

// ---- build ------------------------------------------------------------------

const proj = geoEqualEarth();
proj.fitWidth(WORLD_WIDTH, { type: "Sphere" });
const path = geoPath(proj);

const [[x0, y0], [x1, y1]] = path.bounds({ type: "Sphere" });
const viewBox = `${r1(x0)} ${r1(y0)} ${r1(x1 - x0)} ${r1(y1 - y0)}`;
const countries = JSON.parse(readFileSync(resolve(DATA, "countries.json"), "utf8"));
if (countries.meta.worldViewBox !== viewBox) {
  console.error(`World viewBox mismatch: countries.json has "${countries.meta.worldViewBox}", this projection gives "${viewBox}".`);
  process.exit(1);
}

const src = {};
for (const [key, name] of Object.entries(SRC)) src[key] = (await loadCached(name)).features;

// Spot checks: the projection must put these lakes and rivers where they are.
const fail = (msg) => { console.error(msg); process.exit(1); };
function expect(key, name, [lon, lat]) {
  // (names repeat — there's a Severn in Ontario too — so any match will do)
  const found = src[key].filter((x) => x.properties.name === name);
  if (!found.length) fail(`${SRC[key]}: missing expected feature "${name}"`);
  const [px, py] = proj([lon, lat]);
  const inside = found.some((f) => {
    const [[bx0, by0], [bx1, by1]] = path.bounds(f);
    return px >= bx0 && px <= bx1 && py >= by0 && py <= by1;
  });
  if (!inside) fail(`${name}: [${lon}, ${lat}] projects outside its bounds`);
}
expect("lakes50", "Lake Michigan", [-87, 44]);
expect("lakes50", "Lake Baikal", [108, 53.5]);
expect("lakes10", "Loch Ness", [-4.5, 57.2]);
expect("lakes10", "Lough Neagh", [-6.4, 54.6]);
expect("rivers10", "Severn", [-2.5, 52.4]);
expect("riversEu", "Tay", [-3.6, 56.5]);

function build(file, spec, source) {
  const layers = [];
  for (const [key, kind, pick, tier] of spec) {
    const d = src[key].filter(pick).map((f) => tidy(path(f) || "")).join("");
    if (d) layers.push({ kind, tier, d });
  }
  const json = JSON.stringify({ source, viewBox, layers });
  writeFileSync(resolve(DATA, file), json);
  const summary = layers.map((l) => `${l.kind}·t${l.tier} ${(l.d.length / 1024).toFixed(0)}K`).join(", ");
  console.log(`${file}: ${(json.length / 1024).toFixed(0)} KiB  (${summary})`);
}

build("water.json", BASE, "Natural Earth 1:50m lakes and rivers (public domain)");
build("water-detail.json", DETAIL, "Natural Earth 1:10m lakes and rivers, with the Europe supplement (public domain)");
