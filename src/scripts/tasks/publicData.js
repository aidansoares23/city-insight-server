const { db } = require("../../config/firebase");
const { upsertCityMetrics } = require("../../services/cityMetrics");
const { oceanMiles } = require("../../lib/coastline");
const climate = require("../data/cityClimate.json");
const walkability = require("../data/cityWalkability.json");
const counties = require("../data/cityCounties.json");

/** "station SANTA MONICA MUNI AP (3.7 km)", or both stations when a city averages two. */
function climateStations(c) {
  const list = (c.stations ?? []).map((s) => `${s.name} (${s.km} km)`).join(" + ");
  return `station ${list || "unknown"}${c.rainStation ? `, rain days from ${c.rainStation.name}` : ""}`;
}

/**
 * The public-data fields for one city, from the committed fixtures and its coordinates.
 * These describe what a place is like (weather, walkability, the ocean, its county)
 * rather than how good it is, so City Match uses them and livability doesn't.
 * Sources are in each fixture's `meta`.
 * @returns {object|null} a city_metrics patch, or null when nothing is known
 */
function publicDataPatch(cityId, city = {}) {
  const c = climate.cities?.[cityId] ?? null;
  const w = walkability.cities?.[cityId] ?? null;
  const patch = {
    walkIndex: w?.walkIndex ?? null,
    oceanMiles: oceanMiles(Number(city.lat), Number(city.lng)),
    countyName: counties.cities?.[cityId] ?? null,
    summerHighF: c?.summerHighF ?? null,
    winterLowF: c?.winterLowF ?? null,
    comfortableDays: c?.comfortableDays ?? null,
    warmDays: c?.warmDays ?? null,
    hotDays: c?.hotDays ?? null,
    rainyDays: c?.rainyDays ?? null,
  };
  if (Object.values(patch).every((v) => v == null)) return null;
  return {
    ...patch,
    meta: {
      sources: {
        climate: c ? `${climate.meta?.source}; ${climateStations(c)}` : null,
        walkability: w ? walkability.meta?.source : null,
        county: patch.countyName ? counties.meta?.source : null,
        ocean: patch.oceanMiles != null ? "Distance from city coordinates to a traced Pacific shoreline (src/lib/coastline.js)" : null,
      },
      syncedAtIso: new Date().toISOString(),
    },
  };
}

/**
 * Writes climate, walkability, distance to the ocean and county into `city_metrics`
 * (owner publicDataSync). No network calls: everything comes from committed fixtures.
 * @param {{ cities?: string[]|null, dryRun?: boolean }} [options]
 * @returns {Promise<{ touchedCityIds: string[] }>}
 */
async function taskPublicData({ cities, dryRun = false } = {}) {
  console.log("=== public-data (climate, walkability, ocean, county) ===");
  const snap = await db.collection("cities").get();
  const targetIds = cities ? new Set(cities) : null;
  const docs = snap.docs.filter((d) => !targetIds || targetIds.has(d.id));
  const touchedCityIds = [];

  for (const doc of docs) {
    const patch = publicDataPatch(doc.id, doc.data() || {});
    if (!patch) {
      console.log(`[public-data] ${doc.id}: no data, skipped`);
      continue;
    }
    const summary = `walk=${patch.walkIndex} ocean=${patch.oceanMiles}mi comfy=${patch.comfortableDays}d summer=${patch.summerHighF}F county=${patch.countyName}`;
    if (dryRun) {
      console.log(`[dry-run] ${doc.id}: ${summary}`);
    } else {
      await upsertCityMetrics(doc.id, patch, { owner: "publicDataSync" });
      console.log(`[public-data] ${doc.id}: ${summary}`);
    }
    touchedCityIds.push(doc.id);
  }
  console.log(`[public-data] ${dryRun ? "would update" : "updated"} ${touchedCityIds.length} of ${docs.length} cities`);
  return { touchedCityIds };
}

module.exports = { taskPublicData, publicDataPatch };
