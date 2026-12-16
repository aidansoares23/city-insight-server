#!/usr/bin/env node
/**
 * Adds or refreshes cities in src/scripts/data/cityCounties.json and
 * src/scripts/data/cityWalkability.json. Run by hand when a city is added; the app
 * never calls these services.
 *
 *   node src/scripts/buildPlaceFixtures.js <cities.json> [--dry-run]
 *
 * <cities.json> is shaped like `{ cities: { [cityId]: { lat, lng } } }`, the same input
 * as buildClimateFixture.js. Cities in the file are written; every other city already
 * in the fixtures is kept as is.
 *
 * For each city:
 * - Census 2020 TIGERweb: the incorporated place containing the city's point, and the
 *   county containing that point.
 * - EPA National Walkability Index: population-weighted mean of NatWalkInd (1-20) over
 *   the block groups that intersect the place boundary.
 * Both sources are public domain.
 */
const fs = require("node:fs");
const path = require("node:path");

const TIGER = "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/tigerWMS_Census2020/MapServer";
const PLACES_LAYER = 26; // Incorporated Places
const COUNTIES_LAYER = 82; // Counties
const EPA_WALK = "https://geodata.epa.gov/arcgis/rest/services/OA/WalkabilityIndex/MapServer/0/query";
const DATA = path.join(__dirname, "data");
const COUNTIES_FILE = path.join(DATA, "cityCounties.json");
const WALK_FILE = path.join(DATA, "cityWalkability.json");

/** POSTs an ArcGIS REST query (geometry can be too long for a URL) and returns the JSON. */
async function arcgis(url, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ f: "json", ...params }),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`${url}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body;
}

const pointQuery = (lat, lng) => ({
  geometry: `${lng},${lat}`,
  geometryType: "esriGeometryPoint",
  inSR: "4326",
  spatialRel: "esriSpatialRelIntersects",
});

/** The incorporated place and county containing the point. */
async function placeAndCounty(lat, lng) {
  const place = await arcgis(`${TIGER}/${PLACES_LAYER}/query`, {
    ...pointQuery(lat, lng),
    outFields: "GEOID,NAME,POP100",
    returnGeometry: "true",
    outSR: "4326",
  });
  const county = await arcgis(`${TIGER}/${COUNTIES_LAYER}/query`, {
    ...pointQuery(lat, lng),
    outFields: "NAME",
    returnGeometry: "false",
  });
  const p = place.features?.[0];
  if (!p) throw new Error("no incorporated place contains this point; check the coordinates");
  return { place: p, countyName: county.features?.[0]?.attributes?.NAME ?? null };
}

/** Every block group intersecting the polygon, following ArcGIS paging. */
async function blockGroups(rings) {
  const geometry = JSON.stringify({ rings, spatialReference: { wkid: 4326 } });
  const rows = [];
  for (let offset = 0; ; ) {
    const body = await arcgis(EPA_WALK, {
      geometry,
      geometryType: "esriGeometryPolygon",
      inSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
      outFields: "GEOID10,NatWalkInd,TotPop",
      returnGeometry: "false",
      orderByFields: "GEOID10",
      resultOffset: String(offset),
    });
    const page = (body.features ?? []).map((f) => f.attributes);
    rows.push(...page);
    if (!body.exceededTransferLimit || page.length === 0) break;
    offset += page.length;
  }
  return rows;
}

/** Population-weighted walk index over the block groups. */
function walkIndex(rows) {
  const pop = rows.reduce((a, r) => a + (r.TotPop || 0), 0);
  if (!pop) return null;
  const weighted = rows.reduce((a, r) => a + r.NatWalkInd * (r.TotPop || 0), 0);
  return Math.round((weighted / pop) * 10) / 10;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const sortKeys = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
const writeJson = (file, data) => fs.writeFileSync(file, `${JSON.stringify(data, null, 1)}\n`);

async function main() {
  const args = process.argv.slice(2);
  const citiesPath = args.find((a) => !a.startsWith("--"));
  const dryRun = args.includes("--dry-run");
  if (!citiesPath) {
    console.error("usage: node src/scripts/buildPlaceFixtures.js <cities.json> [--dry-run]");
    process.exit(1);
  }
  const cities = readJson(citiesPath).cities;
  const counties = readJson(COUNTIES_FILE);
  const walk = readJson(WALK_FILE);

  let failed = 0;
  for (const [cityId, city] of Object.entries(cities).sort(([a], [b]) => a.localeCompare(b))) {
    try {
      const { place, countyName } = await placeAndCounty(Number(city.lat), Number(city.lng));
      const rows = await blockGroups(place.geometry.rings);
      const entry = {
        walkIndex: walkIndex(rows),
        blockGroups: rows.length,
        censusGeoid: place.attributes.GEOID,
        census2020Pop: place.attributes.POP100,
      };
      console.log(`${cityId}: ${place.attributes.NAME}, ${countyName}, walk=${entry.walkIndex} over ${rows.length} block groups`);
      counties.cities[cityId] = countyName;
      walk.cities[cityId] = entry;
    } catch (err) {
      console.error(`${cityId}: ${err.message}`);
      failed++;
    }
  }

  if (dryRun) {
    console.log("dry run: fixtures not written");
  } else {
    counties.cities = sortKeys(counties.cities);
    walk.cities = sortKeys(walk.cities);
    writeJson(COUNTIES_FILE, counties);
    writeJson(WALK_FILE, walk);
    console.log(`wrote ${COUNTIES_FILE} and ${WALK_FILE}`);
  }
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
