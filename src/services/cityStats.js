const { db } = require("../config/firebase");
const { updatedTimestamp } = require("../lib/timestamps");
const {
  toFiniteNumber,
  normalizeSafetyTo10,
  rangeScore,
  rangeScoreInverted,
  toOptionalNumOrNull,
} = require("../lib/numbers");
const { isPlainObject } = require("../lib/objects");
const { REQUIRED_RATING_KEYS: RATING_KEYS, TAG_KEYS } = require("../lib/reviews");
const { recordChange } = require("../lib/history");
const { BALANCED } = require("../lib/livabilityWeights");

/** Coerces all rating keys to finite numbers; missing or non-numeric values become `0` (safe for aggregation). */
function normalizeRatings(ratings) {
  const ratingsInput = isPlainObject(ratings) ? ratings : {};
  const result = {};
  for (const key of RATING_KEYS)
    result[key] = Number.isFinite(Number(ratingsInput[key])) ? Number(ratingsInput[key]) : 0;
  return result;
}

/** Adds two rating objects element-wise across all rating keys. */
function addRatings(a, b) {
  const ratingsA = normalizeRatings(a);
  const ratingsB = normalizeRatings(b);
  const result = {};
  for (const key of RATING_KEYS) result[key] = ratingsA[key] + ratingsB[key];
  return result;
}

/** Subtracts rating object `b` from `a` element-wise across all rating keys. */
function subRatings(a, b) {
  const ratingsA = normalizeRatings(a);
  const ratingsB = normalizeRatings(b);
  const result = {};
  for (const key of RATING_KEYS) result[key] = ratingsA[key] - ratingsB[key];
  return result;
}

/** Divides each sum by `count` to produce per-key averages; returns `null` for each key if `count` is 0. */
function computeAverages(count, sums) {
  const totalCount = toFiniteNumber(count, 0);
  const normalizedSums = normalizeRatings(sums);
  const averages = {};
  for (const key of RATING_KEYS) averages[key] = totalCount > 0 ? normalizedSums[key] / totalCount : null;
  return averages;
}

/** Extracts `count` and `sums` from a `city_stats` document and returns `{ count, sums, averages }`. */
function computeAveragesFromStats(statsDoc) {
  const count = toFiniteNumber(statsDoc?.count, 0);
  const sums = normalizeRatings(statsDoc?.sums);
  return { count, sums, averages: computeAverages(count, sums) };
}

/**
 * Every known tag with its count (0 when absent). Always writing all keys matters:
 * city_stats is written with merge, which would otherwise keep a stale count for a
 * tag that was left out.
 */
function normalizeTagCounts(raw) {
  const out = {};
  for (const key of TAG_KEYS) {
    const n = Math.round(toFiniteNumber(raw?.[key], 0));
    out[key] = n > 0 ? n : 0;
  }
  return out;
}

/** Counts after a review's tags change from `removed` to `added` (either may be empty). */
function applyTagDelta(counts, added = [], removed = []) {
  const next = normalizeTagCounts(counts);
  for (const t of removed) if (t in next) next[t] = Math.max(0, next[t] - 1);
  for (const t of added) if (t in next) next[t] += 1;
  return next;
}

/** Tags at least `min` reviewers picked, most picked first: `[{ tag, count }]`. */
function topTags(counts, { min = 1 } = {}) {
  const normalized = normalizeTagCounts(counts);
  return TAG_KEYS.filter((t) => normalized[t] >= min)
    .map((tag) => ({ tag, count: normalized[tag] }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Throws if any rating sum is below `-epsilon` (default `1e-6`).
 * Throws rather than clamping so aggregate bugs surface immediately instead of silently corrupting data.
 */
function assertSumsNonNegative({ cityId, sums, epsilon = 1e-6 }) {
  for (const key of RATING_KEYS) {
    const sumValue = toFiniteNumber(sums?.[key], 0);
    if (sumValue < -epsilon)
      throw new Error(`city_stats sums went negative for ${cityId}.${key} (${sumValue})`);
  }
}

/**
 * A metric as a number, or NaN when it's missing. Unlike toFiniteNumber, null counts as
 * missing: Number(null) is 0, which would score a city with no safety data as the least
 * safe and one with no rent figure as the cheapest.
 */
function presentNumber(value) {
  return value == null || value === "" ? NaN : toFiniteNumber(value, NaN);
}

/**
 * Computes a city's livability score (0–100) and its parts. Each public signal is scored on
 * a fixed scale (FIXED_SCALES), so a city's score moves only when its own data does:
 *   safety          crime-based 0–10 score
 *   affordability   half raw rent, half rent as a share of income (inverted: cheaper scores higher)
 *   air             AQI (inverted); a city with no reading is scored at the dataset median
 *   climate         comfortable days a year (NOAA normals)
 * The resident rating is scored on its own 1–10 scale and earns its weight: its share of
 * the balanced weights is scaled by n / (n + 5), so one review counts for little and
 * dozens count fully (see blendParts). Missing parts drop out.
 *
 * `norms` (from `livability_config/norms`) supplies only the median AQI; without it, a
 * city with no air reading is scored on the other parts.
 *
 * Earlier formulas (v0–v6: fixed thresholds, then min–max ranges across cities) were
 * retired once every stored score was v7; see git history before 2026-12-12.
 *
 * @returns {{ version: "v7", score: number|null, parts?: object }}
 */
function computeLivability({ averages, metrics, norms = null, count = null }) {
  // The plain average (no prior): reviewWeightShare already allows for thin counts.
  const overallRating = shrunkOverall(averages?.overall, count, null);
  const reviewConfidence = reviewWeightShare(count);
  const reviewScore = Number.isFinite(overallRating) ? rangeScore(overallRating, RATING_MIN, RATING_MAX) : null;

  const rawSafety = presentNumber(metrics?.safetyScore);
  const safetyScore = Number.isFinite(rawSafety)
    ? rangeScore(rawSafety, FIXED_SCALES.safetyScore.min, FIXED_SCALES.safetyScore.max)
    : null;

  // Affordability blends what rent costs (raw rent) with what locals can afford
  // (rent as a share of income), half each; either alone if the other is unknown.
  const rawRent = presentNumber(metrics?.medianRent);
  const share = rentShareOfIncome(metrics);
  const affordabilityParts = [
    Number.isFinite(rawRent)
      ? rangeScoreInverted(rawRent, FIXED_SCALES.medianRent.min, FIXED_SCALES.medianRent.max)
      : null,
    share != null ? rangeScoreInverted(share, FIXED_SCALES.rentToIncome.min, FIXED_SCALES.rentToIncome.max) : null,
  ].filter((part) => part != null);
  const rentScore = affordabilityParts.length
    ? affordabilityParts.reduce((sum, part) => sum + part, 0) / affordabilityParts.length
    : null;

  // A city with no air reading is scored at the median instead of being left out.
  // Leaving it out let the other signals stand in for it, so a city in a smoggy valley
  // with no monitor data (Visalia) ranked as if its air were as good as the rest.
  const measuredAqi = toFiniteNumber(metrics?.aqiValue, NaN);
  const rawAqi = measuredAqi > 0 ? measuredAqi : toFiniteNumber(norms?.aqiValue?.median, NaN);
  const aqiScore = Number.isFinite(rawAqi)
    ? rangeScoreInverted(rawAqi, FIXED_SCALES.aqiValue.min, FIXED_SCALES.aqiValue.max)
    : null;

  const rawComfy = presentNumber(metrics?.comfortableDays);
  const climateScore = Number.isFinite(rawComfy)
    ? rangeScore(rawComfy, FIXED_SCALES.comfortableDays.min, FIXED_SCALES.comfortableDays.max)
    : null;

  const parts = { reviews: reviewScore, safety: safetyScore, affordability: rentScore, air: aqiScore, climate: climateScore };
  // Climate counts only where it's known: without it, its weight leaves the total too.
  const weights = climateScore != null ? BALANCED_SHARES : { ...BALANCED_SHARES, climate: 0 };
  const blended = blendParts(parts, weights, reviewConfidence);
  if (blended == null) return { version: "v7", score: null };

  // The parts (0-100, null when missing) let the browser re-weight the score for a
  // person's own priorities; with the balanced weights and the review weight scaled by
  // reviewConfidence, they give back `score`.
  const round1 = (n) => (n == null ? null : Math.round(n * 10) / 10);
  return {
    version: "v7",
    score: Math.round(blended),
    parts: {
      reviews: round1(reviewScore),
      safety: round1(safetyScore),
      affordability: round1(rentScore),
      air: round1(aqiScore),
      climate: round1(climateScore),
      reviewConfidence: Math.round(reviewConfidence * 1000) / 1000,
    },
  };
}

/**
 * v7's fixed scales: the value that scores 0 or 100 for each part (rent, share of
 * income and AQI are inverted: `min` scores 100). Values outside score 0 or 100.
 * Set from the spread across our California cities in December 2026 (rounded out a
 * little) and then frozen, so today's scores barely change but a city's score now
 * moves only when its own data does, not when another city's does.
 *   safety: 0 to 9 on the crime-based 0–10 score
 *   rent: $1,300 a month scores 100, $3,400 scores 0
 *   rent as a share of family income: 12% scores 100, 32% scores 0
 *   air: AQI 20 scores 100, 65 scores 0
 *   climate: 140 comfortable days a year score 0, 340 score 100
 * If cities outside this spread are added, widen these on purpose, not by recomputing.
 */
const FIXED_SCALES = Object.freeze({
  safetyScore: { min: 0, max: 9 },
  medianRent: { min: 1300, max: 3400 },
  rentToIncome: { min: 0.12, max: 0.32 },
  aqiValue: { min: 20, max: 65 },
  comfortableDays: { min: 140, max: 340 },
});


/** The review rating scale; a city's average is scored on it directly. */
const RATING_MIN = 1;
const RATING_MAX = 10;

/** Reviews a city needs for half its review weight (reviewWeightShare); also the prior's weight in the stored norms. */
const REVIEW_PRIOR_WEIGHT = 5;

/** The site's balanced weights (same as BALANCED in lib/livabilityWeights.js); blendParts normalizes them. */
const BALANCED_SHARES = BALANCED;
const PUBLIC_KEYS = ["safety", "affordability", "air", "climate"];

/**
 * The blend (mirrored in the client's personalFit.js): reviews take
 * `confidence × their share of the weights`; public data takes the rest, split by
 * its own weights over the parts it has. Null parts drop out. Returns 0-100 or null.
 */
function blendParts(parts, weights, confidence) {
  const total = Object.values(weights).reduce((a, b) => a + (Number(b) || 0), 0);
  if (!(total > 0)) return null;
  const pub = PUBLIC_KEYS.filter((k) => parts[k] != null && Number(weights[k]) > 0);
  const pubWeight = pub.reduce((a, k) => a + Number(weights[k]), 0);
  const publicScore = pubWeight > 0 ? pub.reduce((a, k) => a + parts[k] * Number(weights[k]), 0) / pubWeight : null;
  const hasReviews = parts.reviews != null && Number(weights.reviews) > 0 && confidence > 0;
  if (publicScore == null) return hasReviews ? parts.reviews : null;
  if (!hasReviews) return publicScore;
  const share = confidence * (Number(weights.reviews) / total);
  return parts.reviews * share + publicScore * (1 - share);
}

/** The share of the review weight a city has earned, n / (n + 5); 0 without reviews. */
function reviewWeightShare(count) {
  const n = toFiniteNumber(count, 0);
  return n > 0 ? n / (n + REVIEW_PRIOR_WEIGHT) : 0;
}

/**
 * A city's overall rating pulled toward the site-wide average, as if it had
 * `prior.weight` extra reviews at that average (a Bayesian average). Thin review
 * counts move toward the middle; well-reviewed cities keep their own average.
 * Without a prior or a count, returns the plain average.
 */
function shrunkOverall(average, count, prior) {
  // No rating means no rating: Number(null) is 0, which the prior would turn into a site-average score.
  if (average == null || toFiniteNumber(count, 1) <= 0) return NaN;
  const avg = toFiniteNumber(average, NaN);
  if (!Number.isFinite(avg)) return NaN;
  const n = toFiniteNumber(count, NaN);
  const mean = toFiniteNumber(prior?.mean, NaN);
  const weight = toFiniteNumber(prior?.weight, NaN);
  if (!Number.isFinite(n) || !Number.isFinite(mean) || !Number.isFinite(weight) || weight <= 0) return avg;
  return (n * avg + weight * mean) / (n + weight);
}

/** Yearly rent as a share of median household income (e.g. 0.31), or null if either is unknown. */
function rentShareOfIncome(metrics) {
  const rent = toFiniteNumber(metrics?.medianRent, NaN);
  // Family income where known: household income counts students and roommates as
  // separate low-income households, which makes college towns (SLO, Davis, Chico)
  // look far less affordable to working residents than they are.
  const family = toFiniteNumber(metrics?.medianFamilyIncome, NaN);
  const income = family > 0 ? family : toFiniteNumber(metrics?.medianIncome, NaN);
  if (!Number.isFinite(rent) || !Number.isFinite(income) || rent <= 0 || income <= 0) return null;
  return (rent * 12) / income;
}

/**
 * Computes min/max distribution stats for each livability signal from a list of city data.
 * Used by the livability pipeline to produce the norms stored in `livability_config/norms`.
 * Returns `null` for a signal if fewer than 2 data points exist (degenerate range — rangeScore
 * would return null for every city, so the signal is unusable).
 *
 * @param {Array<{ averages: object, metrics: object }>} cityDataList
 * @returns {{ reviewOverall, safetyScore, medianRent, rentToIncome, aqiValue: ({min, max, count}|null), reviewPrior: ({mean, weight}|null) }}
 */
function computeLivabilityNorms(cityDataList) {
  const reviewVals = [];
  const safetyVals = [];
  const rentVals   = [];
  const aqiVals    = [];
  const comfyVals  = [];

  // Site-wide average rating, weighted by review count: the prior thin cities shrink toward.
  let ratingSum = 0;
  let ratingCount = 0;
  for (const { averages, count } of cityDataList) {
    const ov = averages?.overall;
    const n = toFiniteNumber(count, 0);
    if (ov != null && Number.isFinite(toFiniteNumber(ov, NaN)) && n > 0) {
      ratingSum += toFiniteNumber(ov, NaN) * n;
      ratingCount += n;
    }
  }
  const reviewPrior = ratingCount > 0 ? { mean: ratingSum / ratingCount, weight: REVIEW_PRIOR_WEIGHT } : null;
  const shareVals = [];

  for (const { averages, metrics, count } of cityDataList) {
    // Explicit null-check before toFiniteNumber: Number(null) === 0 (finite), so
    // null fields must be excluded before the isFinite guard can do its job.
    const ov = averages?.overall;
    if (ov != null && Number.isFinite(toFiniteNumber(ov, NaN))) reviewVals.push(shrunkOverall(ov, count, reviewPrior));

    const share = rentShareOfIncome(metrics);
    if (share != null) shareVals.push(share);

    const sv = metrics?.safetyScore;
    if (sv != null && Number.isFinite(toFiniteNumber(sv, NaN))) safetyVals.push(toFiniteNumber(sv, NaN));

    const rv = metrics?.medianRent;
    if (rv != null && Number.isFinite(toFiniteNumber(rv, NaN))) rentVals.push(toFiniteNumber(rv, NaN));

    const av = metrics?.aqiValue;
    if (av != null && toFiniteNumber(av, NaN) > 0) aqiVals.push(toFiniteNumber(av, NaN));

    const cv = metrics?.comfortableDays;
    if (cv != null && Number.isFinite(toFiniteNumber(cv, NaN))) comfyVals.push(toFiniteNumber(cv, NaN));
  }

  function minMaxOrNull(vals) {
    if (vals.length < 2) return null;
    return { min: Math.min(...vals), max: Math.max(...vals), count: vals.length };
  }
  function withMedian(range, vals) {
    if (!range) return null;
    const sorted = [...vals].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return { ...range, median };
  }

  return {
    reviewOverall: minMaxOrNull(reviewVals),
    safetyScore:   minMaxOrNull(safetyVals),
    medianRent:    minMaxOrNull(rentVals),
    aqiValue:      withMedian(minMaxOrNull(aqiVals), aqiVals),
    rentToIncome:  minMaxOrNull(shareVals),
    comfortableDays: minMaxOrNull(comfyVals),
    reviewPrior,
    scales: "fixed", // tells the client calculator to score on FIXED_SCALES too
  };
}

/**
 * Normalizes a raw `city_metrics` document into `{ cityId, medianRent, population, medianIncome, medianFamilyIncome, safetyScore, aqiValue, comfortableDays }`
 * with null-safe coercion. An AQI of 0 or less is treated as missing: a city-wide average can't be
 * zero, so it's a bad reading (and min–max scoring would make it the "best air" anchor).
 */
function normalizeFlatCityMetrics(cityId, metricsDoc) {
  const safeDoc = isPlainObject(metricsDoc) ? metricsDoc : {};
  const aqi = toOptionalNumOrNull(safeDoc.aqiValue);
  return {
    cityId,
    medianRent:  toOptionalNumOrNull(safeDoc.medianRent),
    population:  toOptionalNumOrNull(safeDoc.population),
    medianIncome: toOptionalNumOrNull(safeDoc.medianIncome),
    medianFamilyIncome: toOptionalNumOrNull(safeDoc.medianFamilyIncome),
    safetyScore: normalizeSafetyTo10(safeDoc.safetyScore),
    aqiValue:    aqi != null && aqi > 0 ? aqi : null,
    comfortableDays: toOptionalNumOrNull(safeDoc.comfortableDays),
  };
}

/** Recomputes and writes one city's livability from its `city_stats`, `city_metrics` and the stored norms. */
async function recomputeCityLivability(cityId) {
  const normsSnap = await db.collection("livability_config").doc("norms").get();
  return recomputeCityLivabilityWithNorms(cityId, normsSnap.exists ? normsSnap.data() : null);
}

/**
 * Recomputes one city's livability against norms the caller already has (so a batch
 * reads the norms once), in a transaction over the city's stats and metrics.
 */
async function recomputeCityLivabilityWithNorms(cityId, norms) {
  const statsRef   = db.collection("city_stats").doc(cityId);
  const metricsRef = db.collection("city_metrics").doc(cityId);

  return db.runTransaction(async (tx) => {
    const [statsSnap, metricsSnap] = await Promise.all([
      tx.get(statsRef),
      tx.get(metricsRef),
    ]);

    const { count, sums } = computeAveragesFromStats(statsSnap.exists ? statsSnap.data() || {} : {});
    const averages = computeAverages(count, sums);
    const metrics  = normalizeFlatCityMetrics(cityId, metricsSnap.exists ? metricsSnap.data() || {} : {});
    const livability = computeLivability({ averages, metrics, norms, count });
    const before = statsSnap.exists ? statsSnap.data()?.livability ?? null : null;

    tx.set(statsRef, { cityId, livability, ...updatedTimestamp() }, { merge: true });
    return { livability, before };
  }).then(async ({ livability, before }) => {
    // Recomputes are the bulk changes worth a history; review writes are their own record.
    if (before?.score !== livability.score || before?.version !== livability.version) {
      await recordChange(statsRef, {
        pipeline: "livability",
        prevValues: { score: before?.score ?? null, version: before?.version ?? null },
        newValues: { score: livability.score ?? null, version: livability.version },
      });
    }
    return livability;
  });
}

/** Full recompute: aggregates all reviews for a city, writes corrected `city_stats`, then calls `recomputeCityLivability`. */
async function recomputeCityStatsFromReviews(cityId) {
  const snap = await db.collection("reviews").where("cityId", "==", cityId).get();

  let count = 0;
  let sums = normalizeRatings({});
  let tagCounts = normalizeTagCounts({});
  for (const doc of snap.docs) {
    sums = addRatings(sums, normalizeRatings(doc.data()?.ratings));
    tagCounts = applyTagDelta(tagCounts, doc.data()?.tags ?? []);
    count += 1;
  }

  assertSumsNonNegative({ cityId, sums });

  const statsDoc = { cityId, count, sums, tagCounts, ...updatedTimestamp() };
  await db.collection("city_stats").doc(cityId).set(statsDoc, { merge: true });
  await recomputeCityLivability(cityId);
  return statsDoc;
}

module.exports = {
  blendParts,
  normalizeRatings,
  addRatings,
  subRatings,

  assertSumsNonNegative,
  normalizeTagCounts,
  applyTagDelta,
  topTags,
  computeAverages,
  computeAveragesFromStats,
  normalizeFlatCityMetrics,

  computeLivability,
  computeLivabilityNorms,
  FIXED_SCALES,
  recomputeCityLivability,
  recomputeCityLivabilityWithNorms,

  recomputeCityStatsFromReviews,
};
