const { upsertCityMetrics } = require("../../services/cityMetrics");
const { db } = require("../../config/firebase");
const { fetchAcsPlacesByState, indexPlacesBySlug, ACS_YEAR } = require("../../services/censusService");

/**
 * Syncs population, median rent and median household/family income from the Census
 * ACS 5-year API into `city_metrics`.
 * Groups cities by state and issues one ACS request per unique state.
 * Matches ACS place names to city slugs via `censusNameToStateSlug`; unmatched cities are skipped.
 * Upserts within each state are written in parallel. Run `livability --all` afterwards to
 * propagate score changes (the server's daily refresh only runs after review writes).
 * @param {{ cities?: string[]|null, dryRun?: boolean, verbose?: boolean }} [options]
 * @returns {Promise<{ touchedCityIds: string[], patches: object[], failed: string[] }>}
 *   `failed`: cities whose state's ACS request failed (the CLI exits non-zero).
 */
async function taskMetrics({ cities, dryRun = false, verbose = false } = {}) {
  console.log(`=== metrics (ACS ${ACS_YEAR}) ===`);

  // Load city docs to get name + state for each slug we care about.
  const snap = await db.collection("cities").get();
  const allCityDocs = snap.docs.map((doc) => ({
    id: doc.id,
    name: doc.data()?.name ?? null,
    state: doc.data()?.state ?? null,
  }));

  const targetIds = cities ? new Set(cities) : null;
  const cityDocs = targetIds
    ? allCityDocs.filter((c) => targetIds.has(c.id))
    : allCityDocs;

  // Group by state so we make one ACS request per state.
  const byState = new Map();
  for (const city of cityDocs) {
    const abbr = String(city.state || "").trim().toUpperCase();
    if (!abbr) {
      console.log(`[metrics] skip (no state): ${city.id}`);
      continue;
    }
    if (!byState.has(abbr)) byState.set(abbr, []);
    byState.get(abbr).push(city);
  }

  const touchedCityIds = [];
  const patches = [];
  const failed = [];

  let first = true;
  for (const [stateAbbr, stateCities] of byState) {
    // Space out per-state requests so a multi-state run doesn't burst the API.
    if (!first) await new Promise((resolve) => setTimeout(resolve, 1000));
    first = false;
    let acsRows;
    try {
      acsRows = await fetchAcsPlacesByState(stateAbbr);
    } catch (err) {
      console.error(`[metrics] ACS fetch failed for ${stateAbbr}:`, err.message);
      failed.push(...stateCities.map((c) => c.id));
      continue;
    }

    const bySlug = indexPlacesBySlug(acsRows, stateAbbr);

    const writes = [];
    for (const city of stateCities) {
      const row = bySlug.get(city.id);
      if (!row) {
        console.log(`[metrics] skip (not found in ACS ${stateAbbr}): ${city.id}`);
        continue;
      }

      const patch = {
        population: row.population,
        medianRent: row.medianRent,
        medianIncome: row.medianIncome,
        medianFamilyIncome: row.medianFamilyIncome,
        medianHomeValue: row.medianHomeValue,
        meta: {
          source: `acs:${ACS_YEAR}`,
          syncedAtIso: new Date().toISOString(),
          version: `acs:${ACS_YEAR}:v1`,
        },
      };

      patches.push({ cityId: city.id, patch });
      if (dryRun) {
        console.log(`[dry-run][metrics] would upsert ${city.id}`, patch);
        touchedCityIds.push(city.id);
      } else {
        writes.push({ cityId: city.id, patch });
      }
    }

    if (writes.length) {
      await Promise.all(
        writes.map(({ cityId, patch }) => upsertCityMetrics(cityId, patch, { owner: "metricsSync" })),
      );
      for (const { cityId } of writes) {
        touchedCityIds.push(cityId);
        if (verbose) console.log(`[metrics] updated ${cityId}`);
      }
    }
  }

  console.log(`✅ metrics done. Updated ${touchedCityIds.length}/${cityDocs.length} cities.`);
  return { touchedCityIds, patches, failed };
}

module.exports = { taskMetrics };
