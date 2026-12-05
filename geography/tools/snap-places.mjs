#!/usr/bin/env node
// Moves each GeoQuest place (js/places.js) onto the middle of the nearest road.
//
// Why: GeoQuest's keyless Street View embed opens the panorama nearest to the
// coordinates it's given, and if those fall inside a building that can be a
// business's indoor photo tour — a bar, a hairdresser — rather than the street.
// A point on a road's centreline is nearest to the Street View car's own
// outdoor imagery instead.
//
// Roads come from OpenStreetMap via the public Overpass API (data © OSM
// contributors, ODbL; only the resulting coordinates are kept). Responses are
// cached per place in tools/.cache/overpass/, so re-runs are quick and polite.
//
// Usage (in tools/):
//   node snap-places.mjs           report what would move (read-only, the default)
//   node snap-places.mjs --write   also rewrite js/places.js
//   node snap-places.mjs --refresh ignore the cache and ask Overpass again
//
// A place is only moved if a road lies within RADIUS_M; anything further is
// listed so it can be fixed by hand. Running it again after --write moves
// nothing (every place is already on a road), so it is safe to re-run.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLACES = resolve(__dirname, "..", "js", "places.js");
const CACHE = resolve(__dirname, ".cache", "overpass");
const WRITE = process.argv.includes("--write");
const REFRESH = process.argv.includes("--refresh");

const OVERPASS = "https://overpass-api.de/api/interpreter";
const RADIUS_M = 300;
const MIN_MOVE_M = 3; // closer than this already counts as on the road
// Streets the Street View car (or trekker, on pedestrian streets) photographs.
// Not service roads, footpaths, tunnels or anything mapped as indoors.
const ROADS = "^(trunk|primary|secondary|tertiary|unclassified|residential|living_street|pedestrian)(_link)?$";

// ---- geometry: local flat-earth metres, plenty accurate within 300 m --------

const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
function toXY([lat, lng], [lat0, lng0]) {
  return [rad(lng - lng0) * R * Math.cos(rad(lat0)), rad(lat - lat0) * R];
}
function fromXY([x, y], [lat0, lng0]) {
  return [lat0 + (y / R) * (180 / Math.PI), lng0 + (x / (R * Math.cos(rad(lat0)))) * (180 / Math.PI)];
}
function nearestOnSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return [a[0] + t * dx, a[1] + t * dy];
}

// ---- Overpass -----------------------------------------------------------------
// The public servers can take half a minute per query when busy, so places are
// asked about in batches (one query, many `around` clauses), and the answer is
// split back into one cache file per place. A busy or failing server is
// retried, then the next mirror is tried.

const MIRRORS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
const BATCH = 25;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cacheFile = (lat, lng) => resolve(CACHE, `${lat},${lng},${RADIUS_M}.json`);

async function overpass(query) {
  let last;
  for (const url of MIRRORS) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "geoquest-place-snapper/1.0" },
          body: "data=" + encodeURIComponent(query),
          signal: AbortSignal.timeout(180_000),
        });
        if (res.ok) return await res.json();
        last = new Error(`HTTP ${res.status} from ${url}`);
        if (res.status !== 429 && res.status < 500) throw last;
      } catch (e) {
        last = e;
      }
      console.log(`  (${last.message}; retrying)`);
      await sleep(5000 * attempt);
    }
  }
  throw last;
}

// Fill the cache for every place that isn't in it yet.
async function fetchMissing(places) {
  mkdirSync(CACHE, { recursive: true });
  const todo = REFRESH ? places : places.filter(([lat, lng]) => !existsSync(cacheFile(lat, lng)));
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const sets = batch.map(([lat, lng]) => `way(around:${RADIUS_M},${lat},${lng})[highway~"${ROADS}"][!tunnel][indoor!=yes][area!=yes];`).join("");
    process.stdout.write(`asking Overpass about places ${i + 1}–${i + batch.length} of ${todo.length} ... `);
    const t0 = Date.now();
    const json = await overpass(`[out:json][timeout:180];(${sets});out tags geom;`);
    console.log(`${json.elements?.length ?? 0} roads, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    // Each place keeps the roads that come anywhere near it (a generous box).
    for (const [lat, lng] of batch) {
      const dLat = (RADIUS_M * 2) / 111_000, dLng = dLat / Math.cos(rad(+lat));
      const near = (json.elements || []).filter((w) =>
        (w.geometry || []).some((g) => Math.abs(g.lat - lat) < dLat && Math.abs(g.lon - lng) < dLng));
      writeFileSync(cacheFile(lat, lng), JSON.stringify({ elements: near }));
    }
    await sleep(2000);
  }
}
const roadsNear = (lat, lng) => JSON.parse(readFileSync(cacheFile(lat, lng), "utf8"));

// ---- main ---------------------------------------------------------------------

const src = readFileSync(PLACES, "utf8");
// rows look like:  ["w", 1, 51.5154, -0.1418, "GBR", "Oxford Circus, London"],
const ROW = /\["([wlcs])", (\d), (-?\d+(?:\.\d+)?), (-?\d+(?:\.\d+)?), "([A-Z]{3})", "((?:[^"\\]|\\.)*)"\]/g;
const rows = [...src.matchAll(ROW)];
if (rows.length < 200) {
  console.error(`Only found ${rows.length} place rows in ${PLACES}; has its format changed?`);
  process.exit(1);
}
console.log(`${rows.length} places · roads within ${RADIUS_M} m · ${WRITE ? "WRITING js/places.js" : "read-only (pass --write to apply)"}\n`);

await fetchMissing(rows.map((m) => [m[3], m[4]]));
console.log();

const moves = new Map(); // row text -> replacement
const far = [];
let onRoad = 0;
for (const [i, m] of rows.entries()) {
  const [text, kind, d, latS, lngS, cca3, name] = m;
  const here = [+latS, +lngS];
  const data = roadsNear(latS, lngS);
  let best = null;
  for (const way of data.elements || []) {
    const pts = (way.geometry || []).map((g) => toXY([g.lat, g.lon], here));
    for (let j = 1; j < pts.length; j++) {
      const q = nearestOnSegment([0, 0], pts[j - 1], pts[j]);
      const dist = Math.hypot(q[0], q[1]);
      if (!best || dist < best.dist) best = { dist, q, road: way.tags?.name || way.tags?.highway };
    }
  }
  const tag = `[${String(i + 1).padStart(3)}/${rows.length}] ${name}`;
  if (!best) {
    far.push(name);
    console.log(`${tag}: no road within ${RADIUS_M} m — left as is`);
    continue;
  }
  if (best.dist < MIN_MOVE_M) {
    onRoad++;
    continue;
  }
  const [lat, lng] = fromXY(best.q, here).map((v) => Math.round(v * 1e5) / 1e5);
  console.log(`${tag}: ${Math.round(best.dist)} m → ${best.road} (${lat}, ${lng})`);
  moves.set(text, `["${kind}", ${d}, ${lat}, ${lng}, "${cca3}", "${name}"]`);
}

console.log(`\n${moves.size} to move · ${onRoad} already on a road · ${far.length} with no road nearby`);
if (far.length) console.log("Check by hand:", far.join("; "));

if (WRITE && moves.size) {
  const out = src.replace(ROW, (text) => moves.get(text) ?? text);
  writeFileSync(PLACES, out);
  console.log(`Wrote ${PLACES}`);
}
