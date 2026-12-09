const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 8);

// In-memory Firestore: two cities, stored norms with a settable age.
let store;
let writes;
let failReads;
const doc = (col, id) => ({
  async get() {
    if (failReads) throw new Error("firestore down");
    const data = store[col]?.[id];
    return { exists: data != null, data: () => data };
  },
  async set(data) { writes.push([col, id, data]); },
});
setMock("src/config/firebase.js", {
  db: {
    collection: (col) => ({
      doc: (id) => doc(col, id),
      async get() { return { docs: Object.keys(store[col] || {}).map((id) => ({ id })) }; },
    }),
  },
  admin: {},
});
setMock("src/lib/timestamps.js", { updatedTimestamp: () => ({ updatedAt: "server-ts" }) });
const rescored = [];
setMock("src/services/cityStats.js", {
  ...require("../src/services/cityStats"),
  async recomputeCityLivabilityWithNorms(id) { rescored.push(id); return { version: "v1", score: 50 }; },
});
let indexRebuilds = 0;
setMock("src/services/cityIndex.js", { async rebuildCityIndex() { indexRebuilds++; return []; } });
let invalidated = 0;
setMock("src/services/cityService.js", {
  invalidateCityListCache() { invalidated++; },
  invalidateCityDetailsCache() {},
});

const { maybeRefreshLivability, normsAgeMs, refreshAllLivability } = require("../src/services/livabilityRefresh");

const normsUpdated = (ageMs) => ({ updatedAt: { toMillis: () => NOW - ageMs } });

beforeEach(() => {
  failReads = false;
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
    livability_config: { norms: normsUpdated(2 * DAY) },
  };
});

describe("livability refresh", () => {
  it("normsAgeMs: unknown or missing timestamps count as infinitely old", () => {
    assert.equal(normsAgeMs(null, NOW), Infinity);
    assert.equal(normsAgeMs({ updatedAt: "server-ts" }, NOW), Infinity);
    assert.equal(normsAgeMs(normsUpdated(5000), NOW), 5000);
  });

  it("skips when the ranges are under a day old", async () => {
    store.livability_config.norms = normsUpdated(DAY - 60_000);
    assert.equal(await maybeRefreshLivability({ now: NOW }), false);
    assert.equal(writes.length, 0);
    assert.equal(rescored.length, 0);
  });

  it("refreshes stale ranges from current data and rescores every city", async () => {
    assert.equal(await maybeRefreshLivability({ now: NOW }), true);
    const [[col, id, norms]] = writes;
    assert.deepEqual([col, id], ["livability_config", "norms"]);
    // Averages 5 and 7 (2 reviews each) shrink toward the site mean 6 with weight 5: 40/7 and 44/7.
    assert.equal(norms.reviewOverall.min.toFixed(3), (40 / 7).toFixed(3));
    assert.equal(norms.reviewOverall.max.toFixed(3), (44 / 7).toFixed(3));
    assert.deepEqual(norms.reviewPrior, { mean: 6, weight: 5 });
    assert.deepEqual(norms.medianRent, { min: 1500, max: 2500, count: 2 });
    assert.deepEqual(rescored.sort(), ["a-ca", "b-ca"]);
    assert.equal(invalidated, 1);
    assert.equal(indexRebuilds, 1, "the city index is rebuilt after a full rescore");
  });

  it("runs one refresh at a time", async () => {
    const [first, second] = await Promise.all([
      maybeRefreshLivability({ now: NOW }),
      maybeRefreshLivability({ now: NOW }),
    ]);
    assert.deepEqual([first, second], [true, false]);
    assert.equal(rescored.length, 2);
  });

  it("never throws: a failure is logged and reported as no refresh", async () => {
    failReads = true;
    const original = console.error;
    console.error = () => {};
    try {
      assert.equal(await maybeRefreshLivability({ now: NOW }), false);
    } finally {
      console.error = original;
    }
  });

  it("refreshAllLivability reports each city", async () => {
    const seen = [];
    await refreshAllLivability({ onCity: (id) => seen.push(id) });
    assert.deepEqual(seen.sort(), ["a-ca", "b-ca"]);
  });
});
