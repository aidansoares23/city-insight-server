const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

setMock("src/config/env", { OPENAQ_API_KEY: "test" });
const { pickYearlyAverage, pm25ToAqi } = require("../src/services/airQualityService");

describe("pickYearlyAverage", () => {
  it("averages the sensors that cover the most recent complete year", () => {
    const perSensor = [
      { 2025: { value: 8.8, coverage: 97 }, 2024: { value: 10.9, coverage: 97 } },
      { 2025: { value: 11.2, coverage: 90 } },
      { 2025: { value: 40, coverage: 20 } }, // barely reported: ignored
      null, // failed to load
    ];
    assert.deepEqual(pickYearlyAverage(perSensor, 2025), { year: 2025, pm25Avg: 10, sensors: 2 });
  });
  it("falls back to an earlier year when last year isn't complete anywhere", () => {
    const perSensor = [{ 2025: { value: 5, coverage: 40 }, 2024: { value: 7, coverage: 88 } }];
    assert.deepEqual(pickYearlyAverage(perSensor, 2025), { year: 2024, pm25Avg: 7, sensors: 1 });
  });
  it("gives up after three years back", () => {
    assert.equal(pickYearlyAverage([{ 2020: { value: 5, coverage: 99 } }], 2025), null);
  });
});

describe("pm25ToAqi", () => {
  it("uses EPA breakpoints", () => {
    assert.equal(pm25ToAqi(0), 0);
    assert.equal(pm25ToAqi(12), 50);
    assert.equal(pm25ToAqi(10), 42);
  });
});
