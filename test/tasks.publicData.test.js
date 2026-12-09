const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

function load() {
  setMock("src/config/firebase.js", { db: {}, admin: {} });
  setMock("src/services/cityMetrics.js", { upsertCityMetrics: async () => {} });
  return fresh("src/scripts/tasks/publicData.js");
}

describe("publicDataPatch", () => {
  it("joins climate, walkability, county and the ocean distance for a known city", () => {
    const { publicDataPatch } = load();
    const p = publicDataPatch("santa-monica-ca", { lat: 34.0195, lng: -118.4912 });
    assert.equal(p.countyName, "Los Angeles County");
    assert.ok(p.walkIndex > 10);
    assert.ok(p.oceanMiles < 2);
    assert.ok(p.comfortableDays > 100);
    assert.ok(Number.isFinite(p.summerHighF));
    assert.ok(p.meta.sources.climate.includes("NOAA"));
    assert.ok(p.meta.sources.climate.includes("SANTA MONICA MUNI AP"), p.meta.sources.climate);
  });

  it("returns null for a city with no data and no coordinates", () => {
    const { publicDataPatch } = load();
    assert.equal(publicDataPatch("nowhere-zz", {}), null);
  });
});
