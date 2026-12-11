// test/utils.cityStats.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

// Mock firebase and timestamps before requiring cityStats

setMock("src/config/firebase.js", {
  db: {},
  admin: { firestore: { FieldValue: { serverTimestamp: () => "server-ts" } } },
});
setMock("src/lib/timestamps.js", {
  updatedTimestamp: () => ({ updatedAt: "server-ts" }),
  serverTimestamps: () => ({ createdAt: "server-ts", updatedAt: "server-ts" }),
});

const {
  normalizeRatings,
  addRatings,
  subRatings,
  computeAverages,
  computeAveragesFromStats,
  assertSumsNonNegative,
  normalizeFlatCityMetrics,
  computeLivabilityV0,
  computeLivabilityFromNorms,
  blendParts,
  computeLivabilityNorms,
  computeLivability,
} = require("../src/services/cityStats");

const ALL_KEYS = ["safety", "affordability", "walkability", "cleanliness", "overall"];
const VALID_SUMS = { safety: 7, affordability: 5, walkability: 4, cleanliness: 8, overall: 6 };

// ─── normalizeRatings ─────────────────────────────────────────────────────────

test("normalizeRatings: preserves valid numeric values", () => {
  const result = normalizeRatings(VALID_SUMS);
  for (const k of ALL_KEYS) assert.equal(result[k], VALID_SUMS[k]);
});

test("normalizeRatings: missing keys become 0", () => {
  const result = normalizeRatings({});
  for (const k of ALL_KEYS) assert.equal(result[k], 0);
});

test("normalizeRatings: null/NaN values become 0", () => {
  const result = normalizeRatings({ safety: null, affordability: NaN, walkability: undefined });
  assert.equal(result.safety, 0);
  assert.equal(result.affordability, 0);
  assert.equal(result.walkability, 0);
});

test("normalizeRatings: non-object input returns all zeros", () => {
  const result = normalizeRatings(null);
  for (const k of ALL_KEYS) assert.equal(result[k], 0);
});

// ─── addRatings / subRatings ──────────────────────────────────────────────────

test("addRatings: sums corresponding keys", () => {
  const a = { safety: 3, affordability: 2, walkability: 1, cleanliness: 4, overall: 5 };
  const b = { safety: 1, affordability: 1, walkability: 1, cleanliness: 1, overall: 1 };
  const result = addRatings(a, b);
  assert.equal(result.safety, 4);
  assert.equal(result.overall, 6);
});

test("subRatings: subtracts corresponding keys", () => {
  const a = { safety: 10, affordability: 8, walkability: 6, cleanliness: 4, overall: 5 };
  const b = { safety: 3, affordability: 2, walkability: 1, cleanliness: 1, overall: 2 };
  const result = subRatings(a, b);
  assert.equal(result.safety, 7);
  assert.equal(result.overall, 3);
});

test("subRatings: missing keys in b treated as 0", () => {
  const result = subRatings(VALID_SUMS, {});
  for (const k of ALL_KEYS) assert.equal(result[k], VALID_SUMS[k]);
});

// ─── computeAverages ─────────────────────────────────────────────────────────

test("computeAverages: divides sums by count", () => {
  const sums = { safety: 14, affordability: 10, walkability: 8, cleanliness: 16, overall: 12 };
  const result = computeAverages(2, sums);
  assert.equal(result.safety, 7);
  assert.equal(result.overall, 6);
});

test("computeAverages: count=0 returns all null", () => {
  const result = computeAverages(0, VALID_SUMS);
  for (const k of ALL_KEYS) assert.equal(result[k], null);
});

test("computeAveragesFromStats: extracts count, sums, averages from stats doc", () => {
  const doc = { count: 2, sums: { safety: 14, affordability: 10, walkability: 8, cleanliness: 16, overall: 12 } };
  const { count, averages } = computeAveragesFromStats(doc);
  assert.equal(count, 2);
  assert.equal(averages.safety, 7);
});

// ─── assertSumsNonNegative ────────────────────────────────────────────────────

test("assertSumsNonNegative: does not throw for non-negative sums", () => {
  assert.doesNotThrow(() => assertSumsNonNegative({ cityId: "city-x", sums: VALID_SUMS }));
});

test("assertSumsNonNegative: throws when a key goes negative", () => {
  const badSums = { ...VALID_SUMS, safety: -0.5 };
  assert.throws(
    () => assertSumsNonNegative({ cityId: "city-x", sums: badSums }),
    (err) => err.message.includes("city-x") && err.message.includes("safety"),
  );
});

test("assertSumsNonNegative: allows values within epsilon", () => {
  const almostZero = { ...VALID_SUMS, affordability: -1e-10 };
  assert.doesNotThrow(() => assertSumsNonNegative({ cityId: "city-x", sums: almostZero }));
});

// ─── normalizeFlatCityMetrics ─────────────────────────────────────────────────

test("normalizeFlatCityMetrics: extracts numeric fields", () => {
  const doc = { medianRent: 2500, population: 800000, safetyScore: 7.5 };
  const result = normalizeFlatCityMetrics("city-x", doc);
  assert.equal(result.cityId, "city-x");
  assert.equal(result.medianRent, 2500);
  assert.equal(result.population, 800000);
  assert.equal(result.safetyScore, 7.5);
});

test("normalizeFlatCityMetrics: legacy 0–100 safetyScore normalized to 0–10", () => {
  const doc = { medianRent: 2000, population: 500000, safetyScore: 75 };
  const result = normalizeFlatCityMetrics("city-x", doc);
  assert.equal(result.safetyScore, 7.5);
});

test("normalizeFlatCityMetrics: non-numeric fields become null", () => {
  const result = normalizeFlatCityMetrics("city-x", { medianRent: "invalid" });
  assert.equal(result.medianRent, null);
  assert.equal(result.safetyScore, null);
  assert.equal(result.population, null);
});

test("normalizeFlatCityMetrics: stored nulls stay null instead of becoming 0", () => {
  const result = normalizeFlatCityMetrics("city-x", { medianRent: null, population: "", aqiValue: null });
  assert.equal(result.medianRent, null);
  assert.equal(result.population, null);
  assert.equal(result.aqiValue, null);
});

test("normalizeFlatCityMetrics: an AQI of 0 is a bad reading, treated as missing", () => {
  assert.equal(normalizeFlatCityMetrics("city-x", { aqiValue: 0 }).aqiValue, null);
  assert.equal(normalizeFlatCityMetrics("city-x", { aqiValue: 32 }).aqiValue, 32);
});

test("normalizeFlatCityMetrics: handles empty/null doc", () => {
  const result = normalizeFlatCityMetrics("city-x", {});
  assert.equal(result.medianRent, null);
  assert.equal(result.safetyScore, null);
});

// ─── computeLivabilityV0 ─────────────────────────────────────────────────────

test("computeLivabilityV0: computes weighted blend of all three signals", () => {
  // reviewScore = round(7/10*100) = 70
  // safetyScore = round(8*10) = 80
  // rentScore = round((1 - 2000/3500)*100) = round(42.86) = 43
  // score = round(70*0.5 + 80*0.35 + 43*0.15) = round(35+28+6.45) = round(69.45) = 69
  const result = computeLivabilityV0({
    averages: { overall: 7 },
    metrics: { safetyScore: 8, medianRent: 2000 },
  });
  assert.equal(result.version, "v0");
  assert.equal(result.score, 69);
});

test("computeLivabilityV0: renormalizes when safety is missing", () => {
  // safetyScore undefined → NaN → excluded. review (0.5) + rent (0.15) → totalWeight = 0.65
  // reviewScore = round(8/10*100) = 80
  // rentScore = round((1 - 1750/3500)*100) = round(50) = 50
  // score = round(80 * (0.5/0.65) + 50 * (0.15/0.65)) = round(61.54 + 11.54) = 73
  const result = computeLivabilityV0({
    averages: { overall: 8 },
    metrics: { medianRent: 1750 }, // safetyScore absent (undefined)
  });
  assert.equal(result.version, "v0");
  assert.equal(result.score, 73);
});

test("computeLivabilityV0: renormalizes when rent is missing", () => {
  // review (0.5) + safety (0.35) → totalWeight = 0.85
  // reviewScore = 80, safetyScore = 60
  // score = round(80 * (0.5/0.85) + 60 * (0.35/0.85)) = round(47.06 + 24.71) = 72
  const result = computeLivabilityV0({
    averages: { overall: 8 },
    metrics: { safetyScore: 6, medianRent: null },
  });
  assert.equal(result.score, 72);
});

test("computeLivabilityV0: only review signal → score equals review conversion", () => {
  // safetyScore and medianRent absent → both filtered out, only review remains
  // reviewScore = round(5/10*100) = 50 → score = 50
  const result = computeLivabilityV0({
    averages: { overall: 5 },
    metrics: {}, // no safety, no rent
  });
  assert.equal(result.score, 50);
});

test("computeLivabilityV0: all signals null → score is null", () => {
  const result = computeLivabilityV0({ averages: {}, metrics: {} });
  assert.equal(result.version, "v0");
  assert.equal(result.score, null);
});

test("computeLivabilityV0: perfect scores → 100", () => {
  const result = computeLivabilityV0({
    averages: { overall: 10 },
    metrics: { safetyScore: 10, medianRent: 0 },
  });
  assert.equal(result.score, 100);
});

test("computeLivabilityV0: rent above ceiling clamped to 0", () => {
  // rent > RENT_MAX (3500) → rentScore = 0 (clamped, but still included)
  // safetyScore absent → excluded. review(0.5) + rent(0.15) → totalWeight = 0.65
  // score = round(50 * (0.5/0.65) + 0 * (0.15/0.65)) = round(38.46) = 38
  const result = computeLivabilityV0({
    averages: { overall: 5 },
    metrics: { medianRent: 5000 }, // safetyScore absent
  });
  assert.equal(result.score, 38);
});

// ─── computeLivabilityFromNorms ─────────────────────────────────────────────────────

// Norms used across v1 tests: review 4–8, safety 5–9, rent $1,000–$3,000
const TEST_NORMS = {
  reviewOverall: { min: 4, max: 8 },
  safetyScore:   { min: 5, max: 9 },
  medianRent:    { min: 1000, max: 3000 },
};

test("computeLivabilityFromNorms: top-of-range inputs → 100", () => {
  // overallAvg=8 → reviewScore=100, safety=9 → safetyScore=100, rent=$1000 → rentScore=100
  const result = computeLivabilityFromNorms({
    averages: { overall: 8 },
    metrics: { safetyScore: 9, medianRent: 1000 },
    norms: TEST_NORMS,
  });
  assert.equal(result.version, "v1");
  assert.equal(result.score, 100);
});

test("computeLivabilityFromNorms: bottom-of-range inputs → 0", () => {
  // overallAvg=4 → 0, safety=5 → 0, rent=$3000 → 0
  const result = computeLivabilityFromNorms({
    averages: { overall: 4 },
    metrics: { safetyScore: 5, medianRent: 3000 },
    norms: TEST_NORMS,
  });
  assert.equal(result.score, 0);
});

test("computeLivabilityFromNorms: midpoint inputs → 50", () => {
  // overallAvg=6 → 50, safety=7 → 50, rent=$2000 → 50
  // all signals = 50, blend = 50
  const result = computeLivabilityFromNorms({
    averages: { overall: 6 },
    metrics: { safetyScore: 7, medianRent: 2000 },
    norms: TEST_NORMS,
  });
  assert.equal(result.score, 50);
});

test("computeLivabilityFromNorms: renormalizes when safety norm is absent", () => {
  // safety norm missing → signal dropped. review(0.5) + rent(0.15) → totalWeight=0.65
  // reviewScore = (6-4)/(8-4)*100 = 50, rentScore = (3000-2000)/(3000-1000)*100 = 50
  // score = round(50*(0.5/0.65) + 50*(0.15/0.65)) = round(50) = 50
  const result = computeLivabilityFromNorms({
    averages: { overall: 6 },
    metrics: { safetyScore: 7, medianRent: 2000 },
    norms: { reviewOverall: { min: 4, max: 8 }, medianRent: { min: 1000, max: 3000 } },
  });
  assert.equal(result.score, 50);
});

test("computeLivabilityFromNorms: returns null when no norms are present for any signal", () => {
  const result = computeLivabilityFromNorms({
    averages: { overall: 6 },
    metrics: { safetyScore: 7, medianRent: 2000 },
    norms: {},
  });
  assert.equal(result.version, "v1");
  assert.equal(result.score, null);
});

test("computeLivabilityFromNorms: returns null when averages and metrics are empty", () => {
  const result = computeLivabilityFromNorms({ averages: {}, metrics: {}, norms: TEST_NORMS });
  assert.equal(result.score, null);
});

// ─── computeLivabilityNorms ───────────────────────────────────────────────────

test("computeLivabilityNorms: extracts min/max from city data", () => {
  const cityDataList = [
    { averages: { overall: 4 }, metrics: { safetyScore: 5, medianRent: 1000 } },
    { averages: { overall: 6 }, metrics: { safetyScore: 7, medianRent: 2000 } },
    { averages: { overall: 8 }, metrics: { safetyScore: 9, medianRent: 3000 } },
  ];
  const norms = computeLivabilityNorms(cityDataList);
  assert.equal(norms.reviewOverall.min, 4);
  assert.equal(norms.reviewOverall.max, 8);
  assert.equal(norms.reviewOverall.count, 3);
  assert.equal(norms.safetyScore.min, 5);
  assert.equal(norms.safetyScore.max, 9);
  assert.equal(norms.medianRent.min, 1000);
  assert.equal(norms.medianRent.max, 3000);
});

test("computeLivabilityNorms: returns null for signals with fewer than 2 data points", () => {
  // Only 1 city with a review → degenerate range, can't rank
  const cityDataList = [
    { averages: { overall: 6 }, metrics: { safetyScore: 7, medianRent: null } },
    { averages: {},              metrics: { safetyScore: 8, medianRent: null } },
  ];
  const norms = computeLivabilityNorms(cityDataList);
  assert.equal(norms.reviewOverall, null);     // only 1 review value → null
  assert.equal(norms.medianRent, null);        // no rent values → null
  assert.notEqual(norms.safetyScore, null);    // 2 safety values → valid
  assert.equal(norms.safetyScore.count, 2);
});

test("computeLivabilityNorms: skips cities with missing/null metrics", () => {
  const cityDataList = [
    { averages: { overall: 5 }, metrics: { safetyScore: null, medianRent: 1500 } },
    { averages: { overall: 7 }, metrics: { safetyScore: 8,    medianRent: 2500 } },
  ];
  const norms = computeLivabilityNorms(cityDataList);
  assert.equal(norms.reviewOverall.count, 2);
  assert.equal(norms.safetyScore, null);       // only 1 valid safety value → null
  assert.equal(norms.medianRent.count, 2);
});

// ─── v2: review shrinkage and rent-to-income ─────────────────────────────────

test("computeLivability v3: thin review counts are pulled toward the site average, on the 1–10 scale", () => {
  const norms = {
    reviewOverall: { min: 4, max: 8 }, // ignored in v3: ratings use their own scale
    reviewPrior: { mean: 6, weight: 5 },
  };
  const few = computeLivability({ averages: { overall: 8 }, metrics: {}, norms, count: 1 }).score;
  const many = computeLivability({ averages: { overall: 8 }, metrics: {}, norms, count: 500 }).score;
  // 1 review of 8 → (8 + 30) / 6 ≈ 6.33 → (6.33 − 1) / 9 → 59; 500 reviews keep ≈ 7.98 → 78.
  assert.equal(few, 59);
  assert.equal(many, 78);
});

test("computeLivability v3: a flat or narrow review range no longer decides the review score", () => {
  // Every real review so far says 6: the old range (6–6) scored reviews as nothing at all.
  const flat = { reviewOverall: { min: 6, max: 6 }, reviewPrior: { mean: 6, weight: 5 } };
  assert.equal(computeLivability({ averages: { overall: 6 }, metrics: {}, norms: flat, count: 1 }).score, 56);
  // A narrow range (6.0–6.3) used to turn 6.3 into 100 and 6.0 into 0.
  const narrow = { reviewOverall: { min: 6, max: 6.3 }, reviewPrior: { mean: 6, weight: 5 } };
  const up = computeLivability({ averages: { overall: 8 }, metrics: {}, norms: narrow, count: 1 }).score;
  const flatOne = computeLivability({ averages: { overall: 6 }, metrics: {}, norms: narrow, count: 1 }).score;
  assert.ok(up - flatOne <= 5, `one review moved the review score by ${up - flatOne}`);
});

test("computeLivability v3: a city with no reviews gets no review score (not the site average)", () => {
  const norms = { reviewPrior: { mean: 6, weight: 5 }, safetyScore: { min: 0, max: 10 } };
  const metrics = { safetyScore: 8 };
  // averages as computeAverages returns them for count 0: every key null.
  const none = computeLivability({ averages: { overall: null }, metrics, norms, count: 0 });
  assert.deepEqual({ version: none.version, score: none.score }, { version: "v3", score: 80 }); // safety alone, not blended with a phantom 6
  assert.equal(none.parts.reviews, null);
  const zeroCount = computeLivability({ averages: { overall: 7 }, metrics, norms, count: 0 });
  assert.equal(zeroCount.score, 80);
});

test("computeLivability v1 (legacy norms, no prior): reviews still ranked across cities", () => {
  const norms = { reviewOverall: { min: 4, max: 8 } };
  const r = computeLivability({ averages: { overall: 6 }, metrics: {}, norms, count: 10 });
  assert.deepEqual({ version: r.version, score: r.score }, { version: "v1", score: 50 });
});

test("computeLivability v3: affordability blends raw rent with rent as a share of income", () => {
  const norms = { rentToIncome: { min: 0.2, max: 0.4 }, medianRent: { min: 1000, max: 3000 } };
  // $2,000 rent is mid-range (50). On $120k income it's a 0.20 share (100) → blend 75.
  const rich = computeLivability({ averages: {}, metrics: { medianRent: 2000, medianIncome: 120000 }, norms });
  // Same rent on $60k income is a 0.40 share (0) → blend 25.
  const poor = computeLivability({ averages: {}, metrics: { medianRent: 2000, medianIncome: 60000 }, norms });
  // No income: raw rent alone (50).
  const unknown = computeLivability({ averages: {}, metrics: { medianRent: 2000 }, norms });
  assert.deepEqual([rich.score, poor.score, unknown.score], [75, 25, 50]);
  assert.equal(rich.version, "v3");
});

test("computeLivabilityNorms: adds the review prior and a rent-to-income range", () => {
  const norms = computeLivabilityNorms([
    { count: 10, averages: { overall: 5 }, metrics: { medianRent: 1500, medianIncome: 60000 } },
    { count: 30, averages: { overall: 7 }, metrics: { medianRent: 2500, medianIncome: 150000 } },
  ]);
  assert.equal(norms.reviewPrior.mean, 6.5);
  assert.deepEqual(norms.rentToIncome, { min: 0.2, max: 0.3, count: 2 });
});

// ─── v4: missing air counts as the median; family income for affordability ───

const V4_NORMS = {
  reviewPrior: { mean: 6, weight: 5 },
  safetyScore: { min: 0, max: 10 },
  medianRent: { min: 1000, max: 3000 },
  rentToIncome: { min: 0.1, max: 0.5 },
  aqiValue: { min: 10, max: 70, median: 40 },
};

test("v5: a city with no AQI is scored at the median AQI, not left out", () => {
  const metrics = { safetyScore: 10, medianRent: 1000, medianIncome: 120000 };
  const missing = computeLivabilityFromNorms({ averages: {}, metrics, norms: V4_NORMS, count: 0 });
  const atMedian = computeLivabilityFromNorms({ averages: {}, metrics: { ...metrics, aqiValue: 40 }, norms: V4_NORMS, count: 0 });
  assert.equal(missing.version, "v5");
  assert.equal(missing.score, atMedian.score);
  // Before v4/v5 the missing signal was dropped, which scored this perfect-elsewhere city 100.
  assert.ok(missing.score < 100);
});

test("v3 norms (no AQI median) still drop a missing AQI", () => {
  const { aqiValue, ...rest } = V4_NORMS;
  const norms = { ...rest, aqiValue: { min: aqiValue.min, max: aqiValue.max } };
  const r = computeLivabilityFromNorms({ averages: {}, metrics: { safetyScore: 10, medianRent: 1000, medianIncome: 120000 }, norms, count: 0 });
  assert.equal(r.version, "v3");
  assert.equal(r.score, 100);
});

test("rent-to-income uses family income when present", () => {
  const base = { safetyScore: 5, medianRent: 2000, aqiValue: 40, medianIncome: 60000 };
  const household = computeLivabilityFromNorms({ averages: {}, metrics: base, norms: V4_NORMS, count: 0 });
  const family = computeLivabilityFromNorms({ averages: {}, metrics: { ...base, medianFamilyIncome: 120000 }, norms: V4_NORMS, count: 0 });
  assert.ok(family.score > household.score, `${family.score} > ${household.score}`);
});

test("computeLivabilityNorms records the AQI median and ignores non-positive readings", () => {
  const norms = computeLivabilityNorms([
    { metrics: { aqiValue: 10 } },
    { metrics: { aqiValue: 30 } },
    { metrics: { aqiValue: 50 } },
    { metrics: { aqiValue: 0 } },
    { metrics: {} },
  ]);
  assert.deepEqual(norms.aqiValue, { min: 10, max: 50, count: 3, median: 30 });
});

test("v5 returns the parts, and balanced weights (review weight scaled) rebuild the score", () => {
  const { BALANCED } = require("../src/lib/livabilityWeights");
  const r = computeLivabilityFromNorms({
    averages: { overall: 8.2 },
    metrics: { safetyScore: 6.3, medianRent: 1850, medianFamilyIncome: 98000, aqiValue: 33 },
    norms: V4_NORMS,
    count: 12,
  });
  assert.equal(r.version, "v5");
  assert.deepEqual(Object.keys(r.parts), ["reviews", "safety", "affordability", "air", "climate", "reviewConfidence"]);
  assert.equal(r.parts.climate, null);
  const rebuilt = blendParts(r.parts, { ...BALANCED, climate: 0 }, r.parts.reviewConfidence);
  assert.ok(Math.abs(rebuilt - r.score) <= 0.5, `rebuilt ${rebuilt} vs score ${r.score}`);
});

test("v5: reviews earn their weight, so a perfect first review nudges a strong city up", () => {
  const metrics = { safetyScore: 9.5, medianRent: 1500, medianFamilyIncome: 120000, aqiValue: 15 };
  const none = computeLivabilityFromNorms({ averages: { overall: null }, metrics, norms: V4_NORMS, count: 0 });
  const one10 = computeLivabilityFromNorms({ averages: { overall: 10 }, metrics, norms: V4_NORMS, count: 1 });
  const one1 = computeLivabilityFromNorms({ averages: { overall: 1 }, metrics, norms: V4_NORMS, count: 1 });
  assert.ok(one10.score >= none.score, `${one10.score} vs ${none.score}`);
  assert.ok(none.score - one1.score <= 8, `one bad review can't sink a city: ${none.score} -> ${one1.score}`); // 7.5% weight
  assert.equal(one10.parts.reviews, 100); // the plain average, not pulled to the site mean
  assert.equal(one10.parts.reviewConfidence, round3(1 / 6));
  const many = computeLivabilityFromNorms({ averages: { overall: 1 }, metrics, norms: V4_NORMS, count: 95 });
  assert.ok(many.score < one1.score - 20, "many bad reviews do count");
});

const round3 = (n) => Math.round(n * 1000) / 1000;

const V6_NORMS = { ...V4_NORMS, comfortableDays: { min: 120, max: 330, count: 107 } };

test("v6 adds climate from comfortable days, and balanced weights rebuild the score", () => {
  const { BALANCED } = require("../src/lib/livabilityWeights");
  const metrics = { safetyScore: 6.3, medianRent: 1850, medianFamilyIncome: 98000, aqiValue: 33, comfortableDays: 288 };
  const r = computeLivabilityFromNorms({ averages: { overall: 8.2 }, metrics, norms: V6_NORMS, count: 12 });
  assert.equal(r.version, "v6");
  assert.equal(r.parts.climate, 80); // (288 - 120) / 210
  const rebuilt = blendParts(r.parts, BALANCED, r.parts.reviewConfidence);
  assert.ok(Math.abs(rebuilt - r.score) <= 0.5, `rebuilt ${rebuilt} vs score ${r.score}`);
});

test("v6: a mild city outscores a hot one that is otherwise the same", () => {
  const base = { safetyScore: 6, medianRent: 1800, medianFamilyIncome: 90000, aqiValue: 35 };
  const mild = computeLivabilityFromNorms({ averages: { overall: null }, metrics: { ...base, comfortableDays: 320 }, norms: V6_NORMS, count: 0 });
  const hot = computeLivabilityFromNorms({ averages: { overall: null }, metrics: { ...base, comfortableDays: 130 }, norms: V6_NORMS, count: 0 });
  assert.ok(mild.score - hot.score >= 10, `${mild.score} vs ${hot.score}`);
});

test("v6: a city with no climate data is scored on the other parts", () => {
  const metrics = { safetyScore: 6, medianRent: 1800, medianFamilyIncome: 90000, aqiValue: 35 };
  const v6 = computeLivabilityFromNorms({ averages: { overall: null }, metrics, norms: V6_NORMS, count: 0 });
  const v5 = computeLivabilityFromNorms({ averages: { overall: null }, metrics, norms: V4_NORMS, count: 0 });
  assert.equal(v6.parts.climate, null);
  assert.equal(v6.score, v5.score);
});

test("computeLivabilityNorms ranges comfortable days", () => {
  const norms = computeLivabilityNorms([
    { metrics: { comfortableDays: 150 } }, { metrics: { comfortableDays: 300 } }, { metrics: { comfortableDays: null } },
  ]);
  assert.deepEqual(norms.comfortableDays, { min: 150, max: 300, count: 2 });
});

// ─── v7: fixed scales ──────────────────────────────────────────────────────────

{
  const { computeLivabilityNorms: norms7, FIXED_SCALES } = require("../src/services/cityStats");
  const city = (over = {}) => ({
    averages: {}, count: 0,
    metrics: { safetyScore: 7, medianRent: 2000, medianFamilyIncome: 100000, aqiValue: 30, comfortableDays: 250, ...over },
  });

  test("v7: new norms switch to fixed scales", () => {
    const n = norms7([city(), city({ safetyScore: 4, medianRent: 3000 })]);
    assert.equal(n.scales, "fixed");
    const r = computeLivabilityFromNorms({ ...city(), norms: n });
    assert.equal(r.version, "v7");
  });

  test("v7: a city's score doesn't move when another city's data does", () => {
    const a = city();
    const before = computeLivabilityFromNorms({ ...a, norms: norms7([a, city({ safetyScore: 5 })]) });
    const after = computeLivabilityFromNorms({ ...a, norms: norms7([a, city({ safetyScore: 9.8, medianRent: 1100, aqiValue: 12 })]) });
    assert.deepEqual(after, before);
  });

  test("v7: parts read straight off the anchors", () => {
    const n = norms7([city(), city()]);
    const { parts } = computeLivabilityFromNorms({ ...city(), norms: n });
    assert.equal(parts.safety, 78, "7 on the 0–9 span");
    assert.equal(parts.air, 78, "AQI 30 on the 65–20 span");
    assert.equal(parts.climate, 55, "250 days on the 140–340 span");
    // rent $2,000 → 67; share 24% of $100k → 40; average 53.5
    assert.equal(parts.affordability, 53.5);
  });

  test("v7: values past an anchor score 0 or 100, not beyond", () => {
    const n = norms7([city(), city()]);
    const { parts } = computeLivabilityFromNorms({ ...city({ medianRent: 900, aqiValue: 140, medianFamilyIncome: 40000 }), norms: n });
    assert.equal(parts.air, 0);
    assert.ok(parts.affordability >= 0 && parts.affordability <= 100);
    assert.equal(FIXED_SCALES.aqiValue.max, 65);
  });

  test("v7: a missing AQI still counts as the dataset median", () => {
    const n = norms7([city({ aqiValue: 20 }), city({ aqiValue: 40 }), city({ aqiValue: 60 })]);
    const { parts } = computeLivabilityFromNorms({ ...city({ aqiValue: null }), norms: n });
    assert.equal(parts.air, 56, "median 40 on the 65–20 span");
  });

  test("v6 norms (no `scales`) score exactly as before", () => {
    const n = { ...norms7([city(), city({ safetyScore: 4, medianRent: 3000 })]) };
    delete n.scales;
    assert.equal(computeLivabilityFromNorms({ ...city(), norms: n }).version, "v6");
  });
}

test.describe("tag counts", () => {
  const { normalizeTagCounts, applyTagDelta, topTags } = require("../src/services/cityStats");

  test.it("never go negative and ignore unknown tags", () => {
    const c = applyTagDelta({ carNeeded: 1, dragons: 9 }, ["foggy", "dragons"], ["carNeeded", "carNeeded"]);
    assert.equal(c.carNeeded, 0);
    assert.equal(c.foggy, 1);
    assert.equal("dragons" in c, false);
    assert.equal(normalizeTagCounts({ foggy: -3 }).foggy, 0);
  });

  test.it("topTags keeps tags at or over the minimum, most picked first", () => {
    assert.deepEqual(topTags({ foggy: 2, carNeeded: 5, greatFood: 1 }, { min: 2 }), [
      { tag: "carNeeded", count: 5 },
      { tag: "foggy", count: 2 },
    ]);
    assert.deepEqual(topTags(undefined, { min: 2 }), []);
  });
});
