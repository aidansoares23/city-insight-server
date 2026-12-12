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


test("computeLivabilityNorms: adds the review prior and a rent-to-income range", () => {
  const norms = computeLivabilityNorms([
    { count: 10, averages: { overall: 5 }, metrics: { medianRent: 1500, medianIncome: 60000 } },
    { count: 30, averages: { overall: 7 }, metrics: { medianRent: 2500, medianIncome: 150000 } },
  ]);
  assert.equal(norms.reviewPrior.mean, 6.5);
  assert.deepEqual(norms.rentToIncome, { min: 0.2, max: 0.3, count: 2 });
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


test("computeLivabilityNorms ranges comfortable days", () => {
  const norms = computeLivabilityNorms([
    { metrics: { comfortableDays: 150 } }, { metrics: { comfortableDays: 300 } }, { metrics: { comfortableDays: null } },
  ]);
  assert.deepEqual(norms.comfortableDays, { min: 150, max: 300, count: 2 });
});


// ─── computeLivability (v7: fixed scales) ─────────────────────────────────────

{
  const { FIXED_SCALES } = require("../src/services/cityStats");
  const { BALANCED } = require("../src/lib/livabilityWeights");
  const NORMS = { scales: "fixed", aqiValue: { min: 10, max: 70, median: 40 } };
  const city = (over = {}) => ({
    averages: {}, count: 0, norms: NORMS,
    metrics: { safetyScore: 7, medianRent: 2000, medianFamilyIncome: 100000, aqiValue: 30, comfortableDays: 250, ...over },
  });
  const round3 = (n) => Math.round(n * 1000) / 1000;

  test("v7: parts read straight off the fixed anchors", () => {
    const r = computeLivability(city());
    assert.equal(r.version, "v7");
    assert.equal(r.parts.safety, 78, "7 on the 0–9 span");
    assert.equal(r.parts.air, 78, "AQI 30 on the 65–20 span");
    assert.equal(r.parts.climate, 55, "250 days on the 140–340 span");
    // rent $2,000 → 67; share 24% of $100k → 40; average 53.5
    assert.equal(r.parts.affordability, 53.5);
  });

  test("v7: values past an anchor score 0 or 100, not beyond", () => {
    const { parts } = computeLivability(city({ medianRent: 900, aqiValue: 140, medianFamilyIncome: 40000 }));
    assert.equal(parts.air, 0);
    assert.ok(parts.affordability >= 0 && parts.affordability <= 100);
    assert.equal(FIXED_SCALES.aqiValue.max, 65);
  });

  test("v7: a city's score doesn't depend on other cities' ranges in the norms", () => {
    const wide = { ...NORMS, safetyScore: { min: 0, max: 10 }, medianRent: { min: 500, max: 9000 } };
    assert.deepEqual(computeLivability({ ...city(), norms: wide }), computeLivability(city()));
  });

  test("v7: a missing AQI counts as the dataset median, or drops out without norms", () => {
    assert.equal(computeLivability(city({ aqiValue: null })).parts.air, 56, "median 40 on the 65–20 span");
    assert.equal(computeLivability(city({ aqiValue: 0 })).parts.air, 56, "0 is a bad reading");
    assert.equal(computeLivability({ ...city({ aqiValue: null }), norms: null }).parts.air, null);
  });

  test("v7: a city with no reviews gets no review score (not a phantom average)", () => {
    const none = computeLivability({ ...city(), averages: { overall: null }, count: 0 });
    assert.equal(none.parts.reviews, null);
    assert.equal(none.parts.reviewConfidence, 0);
    const zeroCount = computeLivability({ ...city(), averages: { overall: 7 }, count: 0 });
    assert.equal(zeroCount.score, none.score);
  });

  test("v7: reviews earn their weight, so one review nudges and many count", () => {
    const strong = { safetyScore: 9, medianRent: 1400, medianFamilyIncome: 120000, aqiValue: 20, comfortableDays: 330 };
    const none = computeLivability({ ...city(strong), averages: { overall: null }, count: 0 });
    const one10 = computeLivability({ ...city(strong), averages: { overall: 10 }, count: 1 });
    const one1 = computeLivability({ ...city(strong), averages: { overall: 1 }, count: 1 });
    const many1 = computeLivability({ ...city(strong), averages: { overall: 1 }, count: 95 });
    assert.ok(one10.score >= none.score, `${one10.score} vs ${none.score}`);
    assert.ok(none.score - one1.score <= 8, `one bad review can't sink a city: ${none.score} -> ${one1.score}`);
    assert.equal(one10.parts.reviews, 100, "the plain average, not pulled to a site mean");
    assert.equal(one10.parts.reviewConfidence, round3(1 / 6));
    assert.ok(many1.score < one1.score - 20, "many bad reviews do count");
  });

  test("v7: rent-to-income uses family income when present", () => {
    const base = { medianFamilyIncome: null, medianIncome: 60000 };
    const household = computeLivability(city(base));
    const family = computeLivability(city({ ...base, medianFamilyIncome: 120000 }));
    assert.ok(family.parts.affordability > household.parts.affordability);
  });

  test("v7: the parts and balanced weights rebuild the score", () => {
    const r = computeLivability({ ...city(), averages: { overall: 8.2 }, count: 12 });
    assert.deepEqual(Object.keys(r.parts), ["reviews", "safety", "affordability", "air", "climate", "reviewConfidence"]);
    const rebuilt = blendParts(r.parts, BALANCED, r.parts.reviewConfidence);
    assert.ok(Math.abs(rebuilt - r.score) <= 0.5, `rebuilt ${rebuilt} vs score ${r.score}`);
  });

  test("v7: without climate data, climate's weight leaves the total", () => {
    const r = computeLivability({ ...city({ comfortableDays: null }), averages: { overall: 8.2 }, count: 12 });
    assert.equal(r.parts.climate, null);
    const rebuilt = blendParts(r.parts, { ...BALANCED, climate: 0 }, r.parts.reviewConfidence);
    assert.ok(Math.abs(rebuilt - r.score) <= 0.5, `rebuilt ${rebuilt} vs score ${r.score}`);
  });

  test("v7: a mild city outscores a hot one that is otherwise the same", () => {
    const mild = computeLivability(city({ comfortableDays: 320 }));
    const hot = computeLivability(city({ comfortableDays: 150 }));
    assert.ok(mild.score - hot.score >= 10, `${mild.score} vs ${hot.score}`);
  });

  test("v7: a missing metric drops out instead of scoring as 0", () => {
    const { parts } = computeLivability(city({ safetyScore: null, medianRent: null, medianFamilyIncome: null, comfortableDays: null }));
    assert.equal(parts.safety, null, "no safety data is not 'least safe'");
    assert.equal(parts.affordability, null, "no rent figure is not 'cheapest'");
    assert.equal(parts.climate, null);
  });

  test("v7: no data at all scores null", () => {
    assert.deepEqual(computeLivability({ averages: {}, metrics: {}, norms: null }), { version: "v7", score: null });
  });

  test("computeLivabilityNorms marks new norms as fixed-scale", () => {
    assert.equal(computeLivabilityNorms([city(), city()]).scales, "fixed");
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
