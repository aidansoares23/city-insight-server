const { isDeepStrictEqual } = require("node:util");
const { db } = require("../config/firebase");
const { updatedTimestamp } = require("../lib/timestamps");
const {
  computeAveragesFromStats,
  computeAverages,
  normalizeFlatCityMetrics,
  computeLivabilityNorms,
  recomputeCityLivabilityWithNorms,
  computeLivability,
} = require("./cityStats");
const { invalidateCityListCache, invalidateCityDetailsCache } = require("./cityService");
const { rebuildCityIndex } = require("./cityIndex");
const { flushRun } = require("../lib/history");

const BATCH_SIZE = 20;

const normsRef = () => db.collection("livability_config").doc("norms");

/** One document per city from `collection`, in `cityIds` order (getAll rejects an empty list). */
async function readPerCity(collection, cityIds) {
  if (!cityIds.length) return [];
  return db.getAll(...cityIds.map((id) => db.collection(collection).doc(id)));
}

/** Reads every city's stats + metrics and computes fresh min/max ranges. */
async function computeCurrentNorms() {
  const cityIds = (await db.collection("cities").get()).docs.map((d) => d.id);
  const [statsSnaps, metricsSnaps] = await Promise.all([
    readPerCity("city_stats", cityIds),
    readPerCity("city_metrics", cityIds),
  ]);
  const cityData = cityIds.map((id, i) => {
    const statsDoc = statsSnaps[i].exists ? statsSnaps[i].data() || {} : {};
    const metricsDoc = metricsSnaps[i].exists ? metricsSnaps[i].data() || {} : {};
    const { count, sums } = computeAveragesFromStats(statsDoc);
    return {
      id,
      count,
      averages: computeAverages(count, sums),
      metrics: normalizeFlatCityMetrics(id, metricsDoc),
      stored: statsDoc.livability ?? null,
    };
  });
  return { cityIds, cityData, norms: computeLivabilityNorms(cityData) };
}

/** A city's livability from data already read, against `norms`. */
const scoreOf = ({ averages, metrics, count }, norms) => computeLivability({ averages, metrics, norms, count });

/**
 * What a full refresh would do, without writing anything: each city's current
 * score next to the score it would get against freshly computed ranges.
 * @returns {Promise<{ norms: object, cities: { cityId: string, before: number|null, after: number|null }[] }>}
 */
async function previewAllLivability() {
  const { cityData, norms } = await computeCurrentNorms();
  const cities = cityData.map((d) => ({
    cityId: d.id,
    before: d.stored?.score ?? null,
    after: scoreOf(d, norms).score ?? null,
  }));
  return { norms, cities };
}

/**
 * Recomputes the ranges from today's data, stores them in `livability_config/norms`
 * (where review writes read them), then saves the cities whose livability changed
 * (score or any part). Run after a data sync. Reviews don't need it: they rescore
 * their own city, and scores use fixed scales, so no other city's score moves.
 * `onCity` is called for every city, changed or not.
 * @param {{ onCity?: (cityId: string, livability: object) => void }} [options]
 * @returns {Promise<{ norms: object, cityIds: string[] }>}
 */
async function refreshAllLivability({ onCity } = {}) {
  const { cityIds, cityData, norms } = await computeCurrentNorms();
  await normsRef().set({ version: "v6", ...norms, ...updatedTimestamp() });

  for (let i = 0; i < cityData.length; i += BATCH_SIZE) {
    const batch = cityData.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map((d) => {
        const next = scoreOf(d, norms);
        // A changed city is re-read in a transaction, in case a review landed since.
        return isDeepStrictEqual(next, d.stored) ? next : recomputeCityLivabilityWithNorms(d.id, norms);
      }),
    );
    if (onCity) batch.forEach((d, j) => onCity(d.id, results[j]));
  }

  await flushRun("livability recompute");
  // Even with no score changed: the index also carries the metrics a sync just wrote.
  await rebuildCityIndex();
  invalidateCityListCache();
  cityIds.forEach((id) => invalidateCityDetailsCache(id));
  return { norms, cityIds };
}

/** The stored ranges, for clients that show how scores are made. */
async function getLivabilityNorms() {
  const snap = await normsRef().get();
  if (!snap.exists) return null;
  const {
    reviewOverall = null, safetyScore = null, medianRent = null, aqiValue = null,
    rentToIncome = null, reviewPrior = null, comfortableDays = null, scales = null, updatedAt,
  } = snap.data() || {};
  return {
    reviewOverall,
    safetyScore,
    medianRent,
    aqiValue,
    rentToIncome,
    reviewPrior,
    comfortableDays,
    // "fixed" (v7): parts are scored on FIXED_SCALES, and the ranges above are only context.
    scales,
    updatedAt: typeof updatedAt?.toDate === "function" ? updatedAt.toDate().toISOString() : null,
  };
}

module.exports = {
  refreshAllLivability,
  previewAllLivability,
  getLivabilityNorms,
};
