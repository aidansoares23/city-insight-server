const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

/** A history subcollection mock: add() records, and pruning finds nothing to delete. */
function historyCol(added = []) {
  return {
    async add(data) { added.push(data); },
    orderBy() { return { offset() { return { async get() { return { empty: true, docs: [] }; } }; } }; },
  };
}

function loadCityMetrics(dbMock) {
  const adminMock = {
    firestore: {
      FieldValue: { serverTimestamp: () => "__server_ts__" },
    },
  };

  setMock("src/config/firebase.js", { db: dbMock, admin: adminMock });
  setMock("src/lib/timestamps.js", {
    updatedTimestamp: () => ({ updatedAt: "__server_ts__" }),
  });
  setMock("src/lib/numbers.js", {
    toNumOrNull: (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v)),
    toOptionalNumOrNull: (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v)),
    medianRentToAffordability10: (rent) => (rent == null ? null : 10 - rent / 500),
    normalizeSafetyTo10: (v) => (v == null ? null : Number(v)),
  });
  setMock("src/lib/objects.js", {
    isPlainObject: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  });
  setMock("src/lib/meta.js", {
    buildNamespacedMetaUpdate: () => null,
  });

  const p = require.resolve("../src/services/cityMetrics");
  delete require.cache[p];
  return require("../src/services/cityMetrics");
}

// ─── getCityMetrics ───────────────────────────────────────────────────────────

describe("getCityMetrics", () => {
  it("returns null-filled object when doc does not exist", async () => {
    const dbMock = {
      collection() {
        return {
          doc() { return { async get() { return { exists: false }; } }; },
        };
      },
    };

    const { getCityMetrics } = loadCityMetrics(dbMock);
    const result = await getCityMetrics("portland-or");

    assert.equal(result.cityId, "portland-or");
    assert.equal(result.medianRent, null);
    assert.equal(result.safetyScore, null);
    assert.equal(result.population, null);
    assert.equal(result.crimeIndexPer100k, null);
    assert.equal(result.costScore, null);
    assert.equal(result.comfortableDays, null);
    assert.equal(result.walkIndex, null);
    assert.equal(result.meta, null);
  });

  it("normalizes and returns data from existing doc", async () => {
    const dbMock = {
      collection() {
        return {
          doc() {
            return {
              async get() {
                return {
                  exists: true,
                  data() {
                    return {
                      medianRent: 2000,
                      population: 650000,
                      safetyScore: 7,
                      crimeIndexPer100k: 1200,
                      comfortableDays: 289,
                      summerHighF: 79,
                      walkIndex: "12.1",
                      oceanMiles: 9.4,
                      countyName: " San Luis Obispo County ",
                    };
                  },
                };
              },
            };
          },
        };
      },
    };

    const { getCityMetrics } = loadCityMetrics(dbMock);
    const result = await getCityMetrics("portland-or");

    assert.equal(result.medianRent, 2000);
    assert.equal(result.population, 650000);
    assert.equal(result.safetyScore, 7);
    assert.equal(result.crimeIndexPer100k, 1200);
    assert.ok(result.costScore !== undefined);
    // Public data reaches the city page (it was stored but dropped here before).
    assert.equal(result.comfortableDays, 289);
    assert.equal(result.summerHighF, 79);
    assert.equal(result.walkIndex, 12.1);
    assert.equal(result.oceanMiles, 9.4);
    assert.equal(result.countyName, "San Luis Obispo County");
    assert.equal(result.hotDays, null);
  });
});

// ─── upsertCityMetrics ────────────────────────────────────────────────────────

describe("upsertCityMetrics", () => {
  it("writes all provided fields without an owner", async () => {
    const written = [];
    const dbMock = {
      collection() {
        return {
          doc() {
            return {
              async set(data) { written.push(data); },
            };
          },
        };
      },
    };

    const { upsertCityMetrics } = loadCityMetrics(dbMock);
    await upsertCityMetrics("portland-or", { medianRent: 2000, population: 650000 });

    assert.equal(written.length, 1);
    assert.equal(written[0].medianRent, 2000);
    assert.equal(written[0].population, 650000);
    assert.equal(written[0].cityId, "portland-or");
  });

  it("null-guards: skips null field when existing value is non-null (owner mode)", async () => {
    const written = [];
    const dbMock = {
      collection() {
        return {
          doc() {
            return {
              async get() {
                return {
                  exists: true,
                  data() { return { medianRent: 1800, population: 600000 }; },
                };
              },
              async set(data) { written.push({ ...data }); },
              collection() { return historyCol(); },
            };
          },
        };
      },
    };

    const { upsertCityMetrics } = loadCityMetrics(dbMock);
    // medianRent is owned by metricsSync; passing null should NOT overwrite existing 1800
    await upsertCityMetrics("portland-or", { medianRent: null, population: 700000 }, { owner: "metricsSync" });

    assert.equal(written.length, 1);
    // medianRent should NOT be written (null-guarded)
    assert.ok(!Object.prototype.hasOwnProperty.call(written[0], "medianRent"));
    // population should be written
    assert.equal(written[0].population, 700000);
  });

  it("records a snapshot with serverTimestamp when values change (owner mode)", async () => {
    const snapshots = [];
    const dbMock = {
      collection() {
        return {
          doc() {
            return {
              async get() {
                return { exists: true, data() { return { medianRent: 1800 }; } };
              },
              async set() {},
              collection() { return historyCol(snapshots); },
            };
          },
        };
      },
    };

    const { upsertCityMetrics } = loadCityMetrics(dbMock);
    await upsertCityMetrics("portland-or", { medianRent: 2000 }, { owner: "metricsSync" });

    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].pipeline, "metricsSync");
    // serverTimestamp sentinel (not a real Date string)
    assert.equal(snapshots[0].syncedAt, "__server_ts__");
    assert.equal(snapshots[0].changed, true);
    assert.equal(snapshots[0].newValues.medianRent, 2000);
    assert.equal(snapshots[0].prevValues.medianRent, 1800);
  });

  it("records nothing when a sync changes nothing", async () => {
    const snapshots = [];
    const dbMock = {
      collection() {
        return {
          doc() {
            return {
              async get() { return { exists: true, data() { return { medianRent: 2000 }; } }; },
              async set() {},
              collection() { return historyCol(snapshots); },
            };
          },
        };
      },
    };
    const { upsertCityMetrics } = loadCityMetrics(dbMock);
    await upsertCityMetrics("portland-or", { medianRent: 2000 }, { owner: "metricsSync" });
    assert.equal(snapshots.length, 0);
  });
});

describe("upsertCityMetrics publicDataSync", () => {
  it("writes only the public-data fields, keeping county as text", async () => {
    let written = null;
    const ref = {
      async get() { return { exists: true, data: () => ({ medianRent: 2000 }) }; },
      async set(data) { written = written ?? data; },
      async update() {},
      collection: () => historyCol(),
    };
    const { upsertCityMetrics } = loadCityMetrics({ collection: () => ({ doc: () => ref }) });
    await upsertCityMetrics(
      "x",
      { walkIndex: "12.5", countyName: " Kern County ", medianRent: 999, comfortableDays: 200 },
      { owner: "publicDataSync" },
    );
    assert.equal(written.walkIndex, 12.5);
    assert.equal(written.countyName, "Kern County");
    assert.equal(written.comfortableDays, 200);
    assert.equal("medianRent" in written, false);
  });
});
