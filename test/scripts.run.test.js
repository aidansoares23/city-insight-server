// The data-sync pipeline (`ci weekly-refresh` and friends): which steps run, how
// failures are reported, and that dry runs write nothing. Sources and Firestore are faked.
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

const CITIES = [
  { id: "fresno-ca", name: "Fresno", state: "CA", lat: 36.7, lng: -119.8 },
  { id: "chico-ca", name: "Chico", state: "CA", lat: 39.7, lng: -121.8 },
  { id: "reno-nv", name: "Reno", state: "NV", lat: 39.5, lng: -119.8 },
];

let writes;
function fakeDb() {
  return {
    collection: (name) => ({
      async get() {
        assert.equal(name, "cities");
        return { docs: CITIES.map((c) => ({ id: c.id, data: () => ({ ...c }) })) };
      },
    }),
  };
}

beforeEach(() => {
  writes = [];
  setMock("src/config/firebase.js", { db: fakeDb(), admin: { firestore: { FieldValue: {}, Timestamp: {} } } });
  setMock("src/services/cityMetrics.js", {
    async upsertCityMetrics(cityId, patch, opts) { writes.push({ cityId, patch, owner: opts?.owner }); },
  });
});

describe("weekly-refresh pipeline", () => {
  it("only lists steps the runner knows (air-quality was missing, so the run stopped halfway)", () => {
    const { STEP_MAP, WEEKLY_STEPS } = fresh("src/scripts/tasks/run.js");
    for (const step of WEEKLY_STEPS) assert.equal(typeof STEP_MAP[step], "function", step);
  });

  it("recomputes scores after every source sync", () => {
    const { WEEKLY_STEPS } = fresh("src/scripts/tasks/run.js");
    assert.deepEqual(WEEKLY_STEPS.slice(-2), ["stats", "livability"]);
  });

  it("keeps going after a step fails for some cities, and reports every failure", async () => {
    const ran = [];
    const step = (name, failed = []) => async () => { ran.push(name); return { failed }; };
    setMock("src/scripts/tasks/metrics.js", { taskMetrics: step("metrics", ["reno-nv"]) });
    setMock("src/scripts/tasks/safetyApi.js", { taskSafetyApi: step("safety-api") });
    setMock("src/scripts/tasks/airQuality.js", { taskAirQuality: step("air-quality", ["chico-ca"]) });
    setMock("src/scripts/tasks/stats.js", { taskStats: step("stats") });
    setMock("src/scripts/tasks/livability.js", { taskLivability: step("livability") });
    const { taskRun, WEEKLY_STEPS } = fresh("src/scripts/tasks/run.js");

    const { failed } = await taskRun({ steps: WEEKLY_STEPS, all: true });
    assert.deepEqual(ran, WEEKLY_STEPS);
    assert.deepEqual(failed, ["metrics:reno-nv", "air-quality:chico-ca"]);
  });

  it("refuses unknown steps before running anything", async () => {
    const { taskRun } = fresh("src/scripts/tasks/run.js");
    await assert.rejects(taskRun({ steps: ["safety"], all: true }), /unknown step "safety"/);
  });
});

describe("metrics (Census ACS)", () => {
  function load(fetchByState) {
    setMock("src/services/censusService.js", {
      ACS_YEAR: "2024",
      fetchAcsPlacesByState: fetchByState,
      indexPlacesBySlug: (rows) => new Map(rows.map((r) => [r.slug, r])),
    });
    return fresh("src/scripts/tasks/metrics.js");
  }

  it("marks every city of a state whose request failed, and still updates the others", async () => {
    const { taskMetrics } = load(async (state) => {
      if (state === "NV") throw new Error("HTTP 503");
      return [
        { slug: "fresno-ca", population: 545000, medianRent: 1300, medianIncome: 60000, medianFamilyIncome: 70000 },
        { slug: "chico-ca", population: 102000, medianRent: 1400, medianIncome: 55000, medianFamilyIncome: 80000 },
      ];
    });
    const result = await taskMetrics({});
    assert.deepEqual(result.failed, ["reno-nv"]);
    assert.deepEqual(writes.map((w) => w.cityId).sort(), ["chico-ca", "fresno-ca"]);
    assert.equal(writes[0].owner, "metricsSync");
    assert.equal(writes[0].patch.meta.source, "acs:2024");
  });

  it("a city the Census doesn't list is skipped, not failed", async () => {
    const { taskMetrics } = load(async () => [{ slug: "fresno-ca", population: 1, medianRent: 1, medianIncome: 1, medianFamilyIncome: 1 }]);
    const result = await taskMetrics({ cities: ["fresno-ca", "chico-ca"] });
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.touchedCityIds, ["fresno-ca"]);
  });

  it("dry run writes nothing", async () => {
    const { taskMetrics } = load(async () => [{ slug: "fresno-ca", population: 1, medianRent: 1, medianIncome: 1, medianFamilyIncome: 1 }]);
    await taskMetrics({ dryRun: true });
    assert.equal(writes.length, 0);
  });
});

describe("air-quality (OpenAQ)", () => {
  function load(impl) {
    setMock("src/services/airQualityService.js", { fetchCityAirQuality: impl });
    return fresh("src/scripts/tasks/airQuality.js");
  }

  it("an unreachable API is a failure; no monitor nearby is not", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { taskAirQuality } = load(async (lat) => {
      if (lat === 36.7) return { aqiValue: 60, pm25Avg: 13.2, year: 2025, sensors: 3 };
      if (lat === 39.7) throw new Error("timeout");
      return null;
    });
    const run = taskAirQuality({});
    for (let i = 0; i < 10; i++) { await Promise.resolve(); t.mock.timers.tick(1000); await new Promise(setImmediate); }
    const result = await run;
    assert.deepEqual(result.failed, ["chico-ca"]);
    assert.deepEqual(result.touchedCityIds, ["fresno-ca"]);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].owner, "airQualitySync");
  });
});

describe("livability", () => {
  it("--all --dry-run previews score changes and writes nothing", async () => {
    let refreshed = false;
    setMock("src/services/livabilityRefresh.js", {
      async previewAllLivability() {
        return { cities: [{ cityId: "fresno-ca", before: 61, after: 64 }, { cityId: "chico-ca", before: 70, after: 70 }] };
      },
      async refreshAllLivability() { refreshed = true; return { norms: {}, cityIds: [] }; },
    });
    setMock("src/services/cityStats.js", { async recomputeCityLivability() { throw new Error("should not write"); } });
    const { taskLivability } = fresh("src/scripts/tasks/livability.js");
    const result = await taskLivability({ all: true, dryRun: true });
    assert.equal(refreshed, false);
    assert.deepEqual(result.touchedCityIds, []);
    assert.equal(result.preview.filter((c) => c.before !== c.after).length, 1);
  });

  it("needs exactly one of --all and --city", async () => {
    const { taskLivability } = fresh("src/scripts/tasks/livability.js");
    await assert.rejects(taskLivability({}), /--all or --city/);
    await assert.rejects(taskLivability({ all: true, city: "fresno-ca" }), /either --all OR --city/);
  });
});

describe("safety-api (FBI)", () => {
  const months = (year, value) =>
    Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${String(i + 1).padStart(2, "0")}-${year}`, value]));
  const lastYear = new Date().getFullYear() - 1;

  function load({ agencies, rates }) {
    setMock("src/services/fbiService.js", { fetchAgenciesByState: agencies, fetchOffenseRates: rates });
    return fresh("src/scripts/tasks/safetyApi.js");
  }

  it("separates failures (API down) from cities with no agency or too few months", async () => {
    const { taskSafetyApi } = load({
      async agencies(state) {
        if (state === "NV") throw new Error("HTTP 502");
        return [
          { ori: "CA1", agency_name: "Fresno Police Department", agency_type_name: "City" },
          { ori: "CA2", agency_name: "Chico Police Department", agency_type_name: "City" },
          { ori: "CA9", agency_name: "Fresno County Sheriff", agency_type_name: "County" },
        ];
      },
      async rates(ori, type) {
        if (ori === "CA2") return { [`03-${lastYear}`]: 10 }; // one month: too little to score
        return months(lastYear, type === "violent-crime" ? 50 : 200);
      },
    });
    const result = await taskSafetyApi({});
    assert.deepEqual(result.failed, ["reno-nv"]);
    assert.deepEqual(result.skipped, ["chico-ca"]);
    assert.deepEqual(result.touchedCityIds, ["fresno-ca"]);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].owner, "safetySync");
    assert.deepEqual(writes[0].patch.meta.yearsUsed.violent, [lastYear]);
  });

  it("a city with no FBI city agency is unmatched, not failed", async () => {
    const { taskSafetyApi } = load({ agencies: async () => [], rates: async () => null });
    const result = await taskSafetyApi({ cities: ["fresno-ca"] });
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.unmatched, ["fresno-ca"]);
  });
});

describe("user-counts", () => {
  function load(reviews, users) {
    const updates = [];
    const doc = (id, data) => ({ id, get: (k) => data[k], ref: { update: async (p) => updates.push({ id, ...p }) } });
    setMock("src/config/firebase.js", {
      admin: {},
      db: {
        collection: (name) => ({
          select: () => ({
            async get() {
              const list = name === "reviews" ? reviews.map((r, i) => doc(`r${i}`, r)) : Object.entries(users).map(([id, d]) => doc(id, d));
              return { docs: list, size: list.length };
            },
          }),
        }),
      },
    });
    return { updates, ...fresh("src/scripts/tasks/userCounts.js") };
  }

  it("writes only users whose count is wrong, and never creates user docs", async () => {
    const { taskUserCounts, updates } = load(
      [{ userId: "a" }, { userId: "a" }, { userId: "b" }, { userId: "deleted" }],
      { a: { reviewCount: 2 }, b: {}, c: { reviewCount: 4 } },
    );
    const { changed } = await taskUserCounts({});
    assert.deepEqual(changed, ["b", "c"]);
    assert.deepEqual(updates, [{ id: "b", reviewCount: 1 }, { id: "c", reviewCount: 0 }]);
  });

  it("dry run writes nothing", async () => {
    const { taskUserCounts, updates } = load([{ userId: "a" }], { a: {} });
    assert.deepEqual((await taskUserCounts({ dryRun: true })).changed, ["a"]);
    assert.equal(updates.length, 0);
  });
});
