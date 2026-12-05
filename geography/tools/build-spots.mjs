#!/usr/bin/env node
// Regenerates ../data/spots.json: many Street View starting spots per GeoQuest
// place, all on the middle of a real road.
//
// Why: with one coordinate per place every visit to Oxford Circus opened on
// the same corner, and coordinates that fell on a building or a square often
// opened a business's indoor photo tour instead of the street (the keyless
// embed shows whatever panorama is nearest). Spots sampled along ordinary
// roads give each place a dozen different starts, each nearest to the Street
// View car's own outdoor imagery.
//
// Roads: OpenStreetMap data from OpenFreeMap's vector tiles (openfreemap.org;
// © OSM contributors, ODbL), read at zoom 14 from its CDN. (The public
// Overpass servers were the first choice, but are too often "at capacity" for
// a few hundred city-sized queries.) Only roads the car drives: trunk, primary,
// secondary, tertiary and minor (residential/unclassified) — no footpaths,
// pedestrian streets, service roads, tracks, motorways or tunnels. Each
// place's roads are cached in tools/.cache/tile-roads/.
//
// Sampling is seeded by the place's id, so a re-run with the same cache gives
// the same spots; only --refresh (fresh tiles) changes them.
//
// Output: { "<place id>": [[lat, lng], …], … }   (ids as in js/places.js)
//
// Usage (in tools/):
//   npm run spots              build from cache, fetching what's missing
//   npm run spots -- --check   report only: how many spots each place would get
//   npm run spots -- --refresh ignore the cache and fetch the tiles again

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const CACHE = resolve(__dirname, ".cache", "tile-roads");
const CHECK = process.argv.includes("--check");
const REFRESH = process.argv.includes("--refresh");

const ROAD_CLASSES = new Set(["trunk", "primary", "secondary", "tertiary", "minor"]);
const MIN_GAP_M = 150; // spots at least this far apart
const WARN_BELOW = 4; // flag places that end up with fewer spots than this

// How far from the place to look, and how many spots to keep, by kind and
// difficulty. Landmarks and wonders stay close so the landmark is in view.
function plan(kind, d) {
  if (kind === "l" || kind === "s") return { radius: 350, count: 8 };
  if (kind === "c") return { radius: 1500, count: 14 };
  if (d === 1) return { radius: 1200, count: 14 };
  if (d === 2) return { radius: 1000, count: 12 };
  return { radius: 3000, count: 12 };
}

// ---- places -------------------------------------------------------------------

const { PLACES } = await import(resolve(ROOT, "js", "places.js"));
if (!Array.isArray(PLACES) || PLACES.length < 200) {
  console.error(`js/places.js gave ${PLACES?.length} places; has its format changed?`);
  process.exit(1);
}

// ---- geometry (local flat-earth metres; fine over a few km) -------------------

const R = 6371008.8;
const rad = (x) => (x * Math.PI) / 180;
const toXY = (lat, lng, [lat0, lng0]) => [rad(lng - lng0) * R * Math.cos(rad(lat0)), rad(lat - lat0) * R];
const fromXY = ([x, y], [lat0, lng0]) => [
  lat0 + (y / R) * (180 / Math.PI),
  lng0 + (x / (R * Math.cos(rad(lat0)))) * (180 / Math.PI),
];

// Small seeded PRNG (mulberry32) keyed on the place id.
function rng(seedText) {
  let h = 2166136261;
  for (const ch of seedText) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Pick up to `count` points spread along the road segments inside `radius`,
// uniformly by length, keeping them MIN_GAP_M apart.
function sample(place, ways, { radius, count }) {
  const origin = [place.lat, place.lng];
  const segs = [];
  let total = 0;
  for (const w of ways) {
    const pts = (w.geometry || []).map((g) => toXY(g.lat, g.lon, origin));
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      // keep only the bits within the radius (by midpoint: close enough)
      if (Math.hypot((a[0] + b[0]) / 2, (a[1] + b[1]) / 2) > radius) continue;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 1) continue;
      segs.push({ a, b, len, start: total });
      total += len;
    }
  }
  if (!total) return [];
  const rand = rng(place.id);
  const chosen = [];
  for (let tries = 0; tries < count * 40 && chosen.length < count; tries++) {
    const at = rand() * total;
    let lo = 0, hi = segs.length - 1; // binary search for the segment holding `at`
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].start <= at) lo = mid; else hi = mid - 1;
    }
    const s = segs[lo];
    const t = (at - s.start) / s.len;
    const p = [s.a[0] + t * (s.b[0] - s.a[0]), s.a[1] + t * (s.b[1] - s.a[1])];
    if (chosen.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < MIN_GAP_M)) continue;
    chosen.push(p);
  }
  return chosen.map((p) => fromXY(p, origin).map((v) => Math.round(v * 1e5) / 1e5));
}

// ---- roads from vector tiles ----------------------------------------------------

const TILEJSON = "https://tiles.openfreemap.org/planet";
const Z = 14; // the tiles' most detailed zoom: every road is in it
const CONCURRENCY = 6;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (id) => id.replace(/[^\w.-]+/g, "_");
const cacheFile = (p) => resolve(CACHE, `${safe(p.id)}.json`);

const tileX = (lng) => Math.floor(((lng + 180) / 360) * 2 ** Z);
const tileY = (lat) => {
  const r = rad(lat);
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** Z);
};

async function fetchTile(template, x, y) {
  const url = template.replace("{z}", Z).replace("{x}", x).replace("{y}", y);
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "geoquest-spot-builder/1.0" }, signal: AbortSignal.timeout(60_000) });
      if (res.status === 204 || res.status === 404) return null; // empty sea tile
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return new VectorTile(new PbfReader(new Uint8Array(await res.arrayBuffer())));
    } catch (e) {
      if (attempt >= 4) throw new Error(`tile ${Z}/${x}/${y}: ${e.message}`);
      await sleep(2000 * attempt);
    }
  }
}

// The drivable road lines from every tile overlapping the place's circle.
async function roadsFor(p, template) {
  const { radius } = plan(p.kind, p.d);
  const dLat = (radius / R) * (180 / Math.PI), dLng = dLat / Math.cos(rad(p.lat));
  const [x0, x1] = [tileX(p.lng - dLng), tileX(p.lng + dLng)];
  const [y0, y1] = [tileY(p.lat + dLat), tileY(p.lat - dLat)];
  const ways = [];
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      const layer = (await fetchTile(template, x, y))?.layers.transportation;
      for (let i = 0; i < (layer?.length || 0); i++) {
        const f = layer.feature(i);
        const { class: cls, brunnel } = f.properties;
        if (!ROAD_CLASSES.has(cls) || brunnel === "tunnel") continue;
        const g = f.toGeoJSON(x, y, Z).geometry;
        const lines = g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
        for (const line of lines) {
          ways.push({ geometry: line.map(([lon, lat]) => ({ lat: +lat.toFixed(6), lon: +lon.toFixed(6) })) });
        }
      }
    }
  }
  return ways;
}

async function fetchMissing() {
  mkdirSync(CACHE, { recursive: true });
  const todo = PLACES.filter((p) => REFRESH || !existsSync(cacheFile(p)));
  if (!todo.length) return;
  const template = (await (await fetch(TILEJSON)).json()).tiles[0];
  console.log(`reading roads for ${todo.length} places from ${template.split("/{z}")[0]}`);
  let done = 0;
  const t0 = Date.now();
  async function worker() {
    for (let p; (p = todo.shift()); ) {
      writeFileSync(cacheFile(p), JSON.stringify(await roadsFor(p, template)));
      if (++done % 20 === 0) console.log(`  ${done} places, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

// ---- main ---------------------------------------------------------------------

await fetchMissing();

const out = {};
const thin = [];
let total = 0;
for (const p of PLACES) {
  const spots = sample(p, JSON.parse(readFileSync(cacheFile(p), "utf8")), plan(p.kind, p.d));
  // Few roads usually means a site seen on foot (Uluru, Petra, Machu Picchu),
  // where Google's walking trekker imagery sits at the place's own point.
  if (spots.length < WARN_BELOW) {
    thin.push(`${p.name} (${spots.length})`);
    spots.push([p.lat, p.lng]);
  }
  if (spots.length) out[p.id] = spots;
  total += spots.length;
}

console.log(`\n${PLACES.length} places → ${total} spots (${(total / PLACES.length).toFixed(1)} each)`);
if (thin.length) console.log(`Few or no roads nearby — these also keep the place's own point:\n  ${thin.join("\n  ")}`);

if (CHECK) {
  console.log("\n--check: nothing written.");
} else {
  const json = JSON.stringify(out);
  writeFileSync(resolve(ROOT, "data", "spots.json"), json);
  console.log(`Wrote data/spots.json (${(json.length / 1024).toFixed(0)} KiB)`);
}
