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

/** Livability is scored against dataset-wide ranges; refresh them at most this often. */
const REFRESH_EVERY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 20;

const normsRef = () => db.collection("livability_config").doc("norms");

/** Reads every city's stats + metrics and computes fresh min/max ranges. */
async function computeCurrentNorms() {
  const cityIds = (await db.collection("cities").get()).docs.map((d) => d.id);
  const [statsSnaps, metricsSnaps] = await Promise.all([
    Promise.all(cityIds.map((id) => db.collection("city_stats").doc(id).get())),
    Promise.all(cityIds.map((id) => db.collection("city_metrics").doc(id).get())),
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
      currentScore: statsDoc.livability?.score ?? null,
    };
  });
  return { cityIds, cityData, norms: computeLivabilityNorms(cityData) };
}

/**
 * What a full refresh would do, without writing anything: each city's current
 * score next to the score it would get against freshly computed ranges.
 * @returns {Promise<{ norms: object, cities: { cityId: string, before: number|null, after: number|null }[] }>}
 */
async function previewAllLivability() {
  const { cityData, norms } = await computeCurrentNorms();
  const cities = cityData.map((d) => ({
    cityId: d.id,
    before: d.currentScore,
    after: computeLivability({ averages: d.averages, metrics: d.metrics, norms, count: d.count }).score ?? null,
  }));
  return { norms, cities };
}

/**
 * Recomputes the ranges from today's data, stores them in `livability_config/norms`
 * (where review writes read them), then rescores every city against them.
 * @param {{ onCity?: (cityId: string, livability: object) => void }} [options]
 * @returns {Promise<{ norms: object, cityIds: string[] }>}
 */
async function refreshAllLivability({ onCity } = {}) {
  const { cityIds, norms } = await computeCurrentNorms();
  await normsRef().set({ version: "v6", ...norms, ...updatedTimestamp() });

  for (let i = 0; i < cityIds.length; i += BATCH_SIZE) {
    const batch = cityIds.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(batch.map((id) => recomputeCityLivabilityWithNorms(id, norms)));
    if (onCity) batch.forEach((id, j) => onCity(id, results[j]));
  }

  await flushRun("livability recompute");
  await rebuildCityIndex();
  invalidateCityListCache();
  cityIds.forEach((id) => invalidateCityDetailsCache(id));
  return { norms, cityIds };
}

/** Milliseconds since the stored ranges were written, or Infinity if never/unknown. */
function normsAgeMs(normsDoc, now) {
  const updatedAt = normsDoc?.updatedAt;
  const ms = typeof updatedAt?.toMillis === "function" ? updatedAt.toMillis() : NaN;
  return Number.isFinite(ms) ? now - ms : Infinity;
}

let running = null;

/**
 * Refreshes livability in the background when the stored ranges are over a day old.
 * Reviews are the only thing that moves the ranges between data syncs (which run
 * `ci livability --all` themselves), so review writes call this after they commit.
 * Never throws and never blocks the caller; one refresh at a time per process.
 * @returns {Promise<boolean>} whether a refresh ran (for tests)
 */
function maybeRefreshLivability({ now = Date.now() } = {}) {
  if (running) return running.then(() => false);
  running = (async () => {
    try {
      const snap = await normsRef().get();
      if (normsAgeMs(snap.exists ? snap.data() : null, now) < REFRESH_EVERY_MS) return false;
      const { cityIds } = await refreshAllLivability();
      console.log(`[livability] daily refresh: rescored ${cityIds.length} cities`);
      return true;
    } catch (err) {
      console.error("[livability] daily refresh failed:", err.message);
      return false;
    } finally {
      running = null;
    }
  })();
  return running;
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
  maybeRefreshLivability,
  getLivabilityNorms,
  normsAgeMs,
};
