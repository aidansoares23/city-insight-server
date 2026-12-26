const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

// In-memory Firestore: two cities.
let store;
let writes;
const doc = (col, id) => ({
  async get() {
    const data = store[col]?.[id];
    return { exists: data != null, data: () => data };
  },
  async set(data) { writes.push([col, id, data]); },
});
setMock("src/config/firebase.js", {
  db: {
    async getAll(...refs) {
      assert.ok(refs.length, "Firestore rejects an empty getAll");
      return Promise.all(refs.map((r) => r.get()));
    },
    collection: (col) => ({
      doc: (id) => doc(col, id),
      async get() { return { docs: Object.keys(store[col] || {}).map((id) => ({ id })) }; },
    }),
  },
  admin: {},
});
setMock("src/lib/timestamps.js", { updatedTimestamp: () => ({ updatedAt: "server-ts" }) });
const realStats = require("../src/services/cityStats");
const rescored = [];
setMock("src/services/cityStats.js", {
  ...realStats,
  async recomputeCityLivabilityWithNorms(id) { rescored.push(id); return { version: "v1", score: 50 }; },
});
let indexRebuilds = 0;
setMock("src/services/cityIndex.js", { async rebuildCityIndex() { indexRebuilds++; return []; } });
let invalidated = 0;
setMock("src/services/cityService.js", {
  invalidateCityListCache() { invalidated++; },
  invalidateCityDetailsCache() {},
});

const { refreshAllLivability, previewAllLivability } = require("../src/services/livabilityRefresh");

/** What the formula gives a city now, i.e. what an up-to-date city_stats doc holds. */
function currentLivability(id) {
  const { count, sums } = realStats.computeAveragesFromStats(store.city_stats[id]);
  return realStats.computeLivability({
    averages: realStats.computeAverages(count, sums),
    metrics: realStats.normalizeFlatCityMetrics(id, store.city_metrics[id]),
    count,
  });
}

beforeEach(() => {
  writes = [];
  rescored.length = 0;
  invalidated = 0;
  indexRebuilds = 0;
  store = {
    cities: { "a-ca": {}, "b-ca": {} },
    city_stats: {
      "a-ca": { count: 2, sums: { overall: 10 } },
      "b-ca": { count: 2, sums: { overall: 14 } },
    },
    city_metrics: { "a-ca": { medianRent: 1500 }, "b-ca": { medianRent: 2500 } },
  };
});

describe("livability refresh", () => {
  it("stores fresh ranges and rescores cities that have no score yet", async () => {
    await refreshAllLivability();
    const [[col, id, norms]] = writes;
    assert.deepEqual([col, id], ["livability_config", "norms"]);
    // Averages 5 and 7 (2 reviews each) shrink toward the site mean 6 with weight 5: 40/7 and 44/7.
    assert.equal(norms.reviewOverall.min.toFixed(3), (40 / 7).toFixed(3));
    assert.equal(norms.reviewOverall.max.toFixed(3), (44 / 7).toFixed(3));
    assert.deepEqual(norms.reviewPrior, { mean: 6, weight: 5 });
    assert.deepEqual(norms.medianRent, { min: 1500, max: 2500, count: 2 });
    assert.deepEqual(rescored.sort(), ["a-ca", "b-ca"]);
    assert.equal(invalidated, 1);
    assert.equal(indexRebuilds, 1);
  });

  it("leaves unchanged cities alone, but still reports them and rebuilds the index", async () => {
    for (const id of ["a-ca", "b-ca"]) store.city_stats[id].livability = currentLivability(id);
    const seen = {};
    const { cityIds } = await refreshAllLivability({ onCity: (id, result) => { seen[id] = result; } });
    assert.deepEqual(rescored, []);
    assert.deepEqual(cityIds, ["a-ca", "b-ca"]);
    assert.deepEqual(seen, { "a-ca": currentLivability("a-ca"), "b-ca": currentLivability("b-ca") });
    assert.equal(indexRebuilds, 1, "the index also carries metrics a sync just wrote");
    assert.equal(invalidated, 1);
  });

  it("rescores a city when only a part changed, not the rounded score", async () => {
    for (const id of ["a-ca", "b-ca"]) store.city_stats[id].livability = currentLivability(id);
    const stored = store.city_stats["b-ca"].livability;
    stored.parts = { ...stored.parts, affordability: stored.parts.affordability + 0.1 };
    await refreshAllLivability();
    assert.deepEqual(rescored, ["b-ca"]);
  });

  it("works with no cities", async () => {
    store.cities = {};
    assert.deepEqual((await refreshAllLivability()).cityIds, []);
  });

  it("previewAllLivability writes nothing and shows before and after", async () => {
    store.city_stats["a-ca"].livability = { version: "v7", score: 1 };
    const { cities } = await previewAllLivability();
    assert.deepEqual(cities, [
      { cityId: "a-ca", before: 1, after: currentLivability("a-ca").score },
      { cityId: "b-ca", before: null, after: currentLivability("b-ca").score },
    ]);
    assert.equal(writes.length, 0);
  });
});
