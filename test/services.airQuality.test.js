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
  it("uses the 2024 EPA breakpoints (Good ends at 9.0 µg/m³)", () => {
    assert.equal(pm25ToAqi(0), 0);
    assert.equal(pm25ToAqi(9), 50);
    assert.equal(pm25ToAqi(9.1), 51);
    assert.equal(pm25ToAqi(10), 53, "10 µg/m³ is Moderate now, not Good (42)");
    assert.equal(pm25ToAqi(12), 56);
    assert.equal(pm25ToAqi(35.4), 100);
    assert.equal(pm25ToAqi(35.5), 101);
    assert.equal(pm25ToAqi(225.5), 301);
    assert.equal(pm25ToAqi(400), 500);
    assert.equal(pm25ToAqi(-1), null);
  });

  it("covers every one-decimal reading from 0 to 325.4 (no gaps between bands)", () => {
    for (let tenths = 0; tenths <= 3254; tenths++) {
      const aqi = pm25ToAqi(tenths / 10);
      assert.ok(Number.isInteger(aqi) && aqi >= 0 && aqi <= 500, `${tenths / 10} → ${aqi}`);
    }
  });
});
