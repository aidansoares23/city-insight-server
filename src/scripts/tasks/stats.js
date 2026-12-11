const { db } = require("../../config/firebase");
const { recomputeCityStatsFromReviews } = require("../../services/cityStats");

/**
 * Recomputes `city_stats` from the reviews collection for one or all cities.
 * Requires `--all` or `--city`; passing both is an error.
 * @param {{ all?: boolean, city?: string|null, dryRun?: boolean }} [options]
 * @returns {Promise<{ touchedCityIds: string[], ok?: number, failed?: string[] }>}
 */
async function taskStats({ all = false, city = null, dryRun = false } = {}) {
  if (!all && !city) throw new Error("stats requires --all or --city <slug>");
  if (all && city) throw new Error("use either --all OR --city, not both");

  const cityIds = all
    ? (await db.collection("cities").get()).docs.map((d) => d.id)
    : [city];

  if (dryRun) {
    console.log(`[dry-run] would recompute stats for ${cityIds.length} cities`);
    return { touchedCityIds: cityIds };
  }

  let ok = 0;
  const failed = [];

  for (const cityId of cityIds) {
    try {
      const stats = await recomputeCityStatsFromReviews(cityId);
      console.log(`✅ ${cityId}: count=${stats.count}`);
      ok += 1;
    } catch (e) {
      console.error(`❌ ${cityId}:`, e?.message || e);
      failed.push(cityId);
    }
  }

  return { touchedCityIds: cityIds, ok, failed };
}

module.exports = { taskStats };
