const { db } = require("../../config/firebase");
const { fetchAgenciesByState, fetchOffenseRates } = require("../../services/fbiService");
const { upsertCityMetrics } = require("../../services/cityMetrics");
const { toNumOrNull } = require("../../lib/numbers");
const { YEARS_TO_AVG, WEIGHT_VIOLENT, WEIGHT_PROPERTY, RATE_AT_ZERO, computeSafetyScore } = require("../lib/safetyCalibration");

// The window to look in; the most recent YEARS_TO_AVG years with data inside it are used.
const FROM_YEAR = 2021;
const TO_YEAR   = new Date().getFullYear() - 1;
// Fewer reported months than this (agencies switching systems leave gaps) is too
// little to score a city on; it keeps its previous score instead.
const MIN_MONTHS = 6;

const PIPELINE_VERSION = "syncSafetyFromFbi:v2";

/**
 * Averages monthly per-100k rates over the most recent `n` years that have data,
 * looking back from `toYear` to `fromYear`, and annualizes them. Rates map is keyed
 * "MM-YYYY" → number (null for months the agency didn't report).
 * @returns {{ avg: number|null, yearsUsed: number[], months: number }}
 */
function avgAnnualRate(ratesMap, n, fromYear, toYear) {
  const totals = [];
  let months = 0;
  for (let yr = toYear; yr >= fromYear && totals.length < n; yr--) {
    const monthlyValues = Object.entries(ratesMap || {})
      .filter(([key]) => key.endsWith(`-${yr}`))
      // Unreported months come back as null; toNumOrNull would make them 0 crimes.
      .map(([, v]) => (v == null || v === "" ? null : toNumOrNull(v)))
      .filter((v) => v !== null);
    if (monthlyValues.length === 0) continue;
    months += monthlyValues.length;
    totals.push({ year: yr, avg: monthlyValues.reduce((a, b) => a + b, 0) / monthlyValues.length });
  }
  if (totals.length === 0) return { avg: null, yearsUsed: [], months: 0 };
  const monthlyAvg = totals.reduce((a, b) => a + b.avg, 0) / totals.length;
  // Annualize: FBI rates are monthly per 100k; RATE_AT_ZERO is calibrated for annual rates.
  return { avg: monthlyAvg * 12, yearsUsed: totals.map((t) => t.year), months };
}

/**
 * Strips law enforcement suffixes from an agency name to extract the city name.
 * e.g. "Portland Police Department" → "portland"
 *      "Salem Police Bureau"        → "salem"
 */
function cityNameFromAgency(agencyName) {
  return String(agencyName)
    .replace(/\s+(Police|Department of Public Safety|Public Safety).*/i, "")
    .trim()
    .toLowerCase();
}

/**
 * Syncs safety scores from the FBI Crime Data Explorer API into `city_metrics`.
 * The FBI API returns rates already normalized per 100k, so no population lookup is needed.
 * Matches cities to FBI "City" type agencies by extracting the city name from agency_name.
 * Run the `metrics` task first to ensure population data exists (used only for logging here).
 * @param {{ cities?: string[]|null, dryRun?: boolean, verbose?: boolean }} [options]
 * @returns {Promise<{ touchedCityIds: string[], patches: object[], skipped: string[], unmatched: string[], failed: string[] }>}
 *   `failed`: the FBI API couldn't be reached for these cities (the CLI exits non-zero).
 *   `skipped` / `unmatched` keep their previous score and aren't failures.
 */
async function taskSafetyApi({ cities, dryRun = false, verbose = false } = {}) {
  console.log(`=== safety-api (FBI CDE ${FROM_YEAR}–${TO_YEAR}) ===`);

  const snap = await db.collection("cities").get();
  const allCityDocs = snap.docs.map((doc) => ({
    id:    doc.id,
    name:  doc.data()?.name  ?? null,
    state: doc.data()?.state ?? null,
  }));

  const targetIds = cities ? new Set(cities) : null;
  const cityDocs  = targetIds
    ? allCityDocs.filter((c) => targetIds.has(c.id))
    : allCityDocs;

  // Group by state so we fetch agencies once per state.
  const byState = new Map();
  for (const city of cityDocs) {
    const abbr = String(city.state || "").trim().toUpperCase();
    if (!abbr) {
      console.log(`[safety-api] skip (no state): ${city.id}`);
      continue;
    }
    if (!byState.has(abbr)) byState.set(abbr, []);
    byState.get(abbr).push(city);
  }

  const syncedAt = new Date().toISOString();
  const touchedCityIds = [];
  const patches = [];
  const skipped = [];
  const unmatched = [];
  const failed = [];

  for (const [stateAbbr, stateCities] of byState) {
    let agencies;
    try {
      agencies = await fetchAgenciesByState(stateAbbr);
    } catch (err) {
      console.error(`[safety-api] agencies fetch failed (${stateAbbr}):`, err.message);
      failed.push(...stateCities.map((c) => c.id));
      continue;
    }

    // Index City-type agencies by normalized city name; last write wins on dupes.
    const agencyByCity = new Map();
    for (const agency of agencies) {
      if (agency.agency_type_name !== "City") continue;
      const key = cityNameFromAgency(agency.agency_name);
      agencyByCity.set(key, agency);
    }

    for (const city of stateCities) {
      const key    = String(city.name || "").toLowerCase().trim();
      const agency = agencyByCity.get(key);

      if (!agency) {
        console.log(`[safety-api] skip (no FBI city agency match): ${city.id}`);
        unmatched.push(city.id);
        continue;
      }

      if (verbose) {
        console.log(`[safety-api] ${city.id} → ORI ${agency.ori} (${agency.agency_name})`);
      }

      let violentRates, propertyRates;
      try {
        [violentRates, propertyRates] = await Promise.all([
          fetchOffenseRates(agency.ori, "violent-crime",  agency.agency_name, FROM_YEAR, TO_YEAR),
          fetchOffenseRates(agency.ori, "property-crime", agency.agency_name, FROM_YEAR, TO_YEAR),
        ]);
      } catch (err) {
        console.error(`[safety-api] offense fetch failed (${agency.ori}):`, err.message);
        failed.push(city.id);
        continue;
      }

      if (!violentRates || !propertyRates) {
        console.log(`[safety-api] skip (no offense rate data): ${city.id}`);
        continue;
      }

      const violent  = avgAnnualRate(violentRates,  YEARS_TO_AVG, FROM_YEAR, TO_YEAR);
      const property = avgAnnualRate(propertyRates, YEARS_TO_AVG, FROM_YEAR, TO_YEAR);

      if (violent.months < MIN_MONTHS || property.months < MIN_MONTHS) {
        console.log(`[safety-api] skip (only ${Math.min(violent.months, property.months)} months reported): ${city.id}`);
        skipped.push(city.id);
        continue;
      }
      if (violent.avg == null || property.avg == null) {
        console.log(`[safety-api] skip (insufficient rate data): ${city.id}`);
        continue;
      }

      // Weighted average of per-100k rates — directly comparable to RATE_AT_ZERO.
      const crimeIndexPer100k =
        (violent.avg * WEIGHT_VIOLENT + property.avg * WEIGHT_PROPERTY) /
        (WEIGHT_VIOLENT + WEIGHT_PROPERTY);
      const safetyScore = computeSafetyScore(crimeIndexPer100k);

      const patch = {
        safetyScore,
        crimeIndexPer100k: Number(crimeIndexPer100k.toFixed(2)),
        meta: {
          source:     PIPELINE_VERSION,
          syncedAt,
          ori:        agency.ori,
          agencyName: agency.agency_name,
          yearsUsed:  { violent: violent.yearsUsed, property: property.yearsUsed },
          monthsUsed: { violent: violent.months, property: property.months },
          weights:    { violent: WEIGHT_VIOLENT, property: WEIGHT_PROPERTY },
          rateAtZero: RATE_AT_ZERO,
        },
      };

      if (dryRun) {
        console.log(`[dry-run][safety-api] would upsert ${city.id}`, patch);
      } else {
        await upsertCityMetrics(city.id, patch, { owner: "safetySync" });
      }

      touchedCityIds.push(city.id);
      patches.push({ cityId: city.id, patch });
      console.log(
        `[ok] ${city.id}: crimeIndexPer100k=${crimeIndexPer100k.toFixed(2)} safetyScore=${safetyScore}`,
      );
    }
  }

  console.log(`✅ safety-api done. Updated ${touchedCityIds.length}/${cityDocs.length} cities.`);
  if (skipped.length) console.log(`[safety-api] kept previous scores (too few months): ${skipped.join(", ")}`);
  if (unmatched.length) console.log(`[safety-api] no FBI city agency (kept previous scores): ${unmatched.join(", ")}`);
  return { touchedCityIds, patches, skipped, unmatched, failed };
}

module.exports = { taskSafetyApi, avgAnnualRate };
