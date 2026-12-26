const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

// In-memory Firestore covering what cityIndex uses: doc get/set/delete, getAll,
// collection get, runTransaction.
function fakeDb(store) {
  const ref = (col, id) => ({
    col, id,
    async get() { const d = store[col]?.[id]; return { exists: d != null, id, data: () => d }; },
    async set(data) { (store[col] ??= {})[id] = structuredClone(data); },
    async delete() { delete store[col]?.[id]; },
  });
  return {
    collection: (col) => ({
      doc: (id) => ref(col, id),
      async get() {
        const docs = Object.entries(store[col] || {}).map(([id, d]) => ({ id, data: () => d }));
        return { empty: docs.length === 0, docs };
      },
    }),
    async getAll(...refs) { return Promise.all(refs.map((r) => r.get())); },
    async runTransaction(fn) {
      return fn({ get: (r) => r.get(), set: (r, d) => r.set(d) });
    },
  };
}

describe("city index", () => {
  let store;
  let idx;
  beforeEach(() => {
    store = {
      cities: { b: { name: "Bravo" }, a: { name: "Alpha" } },
      city_stats: { a: { count: 2, livability: { score: 70 } } },
      city_metrics: { a: { medianRent: 2000, medianIncome: 80000, medianHomeValue: 700000, population: "5000", walkIndex: 14.5, oceanMiles: 3.2, countyName: "Ventura County", comfortableDays: 220 }, b: { safetyScore: 6 } },
    };
    setMock("src/config/firebase.js", { db: fakeDb(store), admin: {} });
    idx = fresh("src/services/cityIndex.js");
  });

  it("builds sorted rows on first load and stores them", async () => {
    const rows = await idx.loadCityRows();
    assert.deepEqual(rows.map((r) => r.id), ["a", "b"]);
    assert.equal(rows[0].livabilityScore, 70);
    assert.equal(rows[0].population, 5000);
    assert.equal(rows[1].safetyScore, 6);
    assert.equal(rows[0].walkIndex, 14.5);
    assert.equal(rows[0].oceanMiles, 3.2);
    assert.equal(rows[0].countyName, "Ventura County");
    assert.equal(rows[0].comfortableDays, 220);
    assert.equal(rows[1].walkIndex, null);
    assert.equal(rows[0].medianIncome, 80000);
    assert.equal(rows[0].medianHomeValue, 700000);
    assert.equal(rows[0].rentToIncome, 0.3, "a year of $2,000 rent is 30% of $80,000");
    assert.equal(rows[1].rentToIncome, null);
    assert.equal(store.city_index.rows.rows.length, 2);
  });

  it("serves the stored index without touching the source collections", async () => {
    await idx.rebuildCityIndex();
    store.cities.c = { name: "Charlie" }; // not in the index yet
    const rows = await idx.loadCityRows();
    assert.deepEqual(rows.map((r) => r.id), ["a", "b"]);
  });

  it("refreshCityIndexRow replaces, adds and removes a single row", async () => {
    await idx.rebuildCityIndex();
    store.city_stats.b = { count: 1, livability: { score: 55 } };
    await idx.refreshCityIndexRow("b");
    assert.equal(store.city_index.rows.rows.find((r) => r.id === "b").livabilityScore, 55);

    store.cities.c = { name: "Charlie" };
    await idx.refreshCityIndexRow("c");
    assert.deepEqual(store.city_index.rows.rows.map((r) => r.id), ["a", "b", "c"]);

    delete store.cities.a;
    await idx.refreshCityIndexRow("a");
    assert.deepEqual(store.city_index.rows.rows.map((r) => r.id), ["b", "c"]);
  });

  it("drops the index if a row refresh fails, so the next load rebuilds", async () => {
    await idx.rebuildCityIndex();
    const db = fakeDb(store);
    db.getAll = async () => { throw new Error("quota"); };
    setMock("src/config/firebase.js", { db, admin: {} });
    const broken = fresh("src/services/cityIndex.js");
    await broken.refreshCityIndexRow("a");
    assert.equal(store.city_index.rows, undefined);
  });

  it("ignores an index written by a different version", async () => {
    store.city_index = { rows: { version: 999, rows: [] } };
    const rows = await idx.loadCityRows();
    assert.equal(rows.length, 2);
  });
});
