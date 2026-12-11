const { refreshAllLivability, previewAllLivability } = require("../../services/livabilityRefresh");
const { recomputeCityLivability } = require("../../services/cityStats");

/**
 * Recomputes the livability score for one or all cities.
 *
 * `--all`: the same refresh the server runs daily after reviews. Fresh dataset-wide
 * ranges go to `livability_config/norms` (where review writes read them), every city is
 * rescored against them, and the city index is rebuilt. With `--dry-run` nothing is
 * written: it prints each city whose score would change, before → after.
 *
 * `--city`: rescores one city against the ranges already stored. Run `--all` first if
 * they've never been computed.
 *
 * @param {{ all?: boolean, city?: string|null, dryRun?: boolean }} [options]
 * @returns {Promise<{ touchedCityIds: string[], preview?: { cityId: string, before: number|null, after: number|null }[] }>}
 */
async function taskLivability({ all = false, city = null, dryRun = false } = {}) {
  if (!all && !city) throw new Error("livability requires --all or --city <slug>");
  if (all && city) throw new Error("use either --all OR --city, not both");

  if (all && dryRun) {
    const { cities } = await previewAllLivability();
    const changed = cities.filter((c) => c.before !== c.after);
    for (const c of changed) console.log(`[dry-run][livability] ${c.cityId}: ${c.before} → ${c.after}`);
    console.log(`[dry-run] ${changed.length} of ${cities.length} cities would change score`);
    return { touchedCityIds: [], preview: cities };
  }

  if (all) {
    const { norms, cityIds } = await refreshAllLivability({
      onCity: (cityId, result) => console.log(`[livability] ${cityId}:`, result),
    });
    console.log("[livability] norms stored in livability_config/norms:", JSON.stringify(norms));
    return { touchedCityIds: cityIds };
  }

  if (dryRun) {
    console.log(`[dry-run] would recompute livability for ${city}`);
    return { touchedCityIds: [] };
  }
  console.log(`[livability] ${city}:`, await recomputeCityLivability(city));
  return { touchedCityIds: [city] };
}

module.exports = { taskLivability };
