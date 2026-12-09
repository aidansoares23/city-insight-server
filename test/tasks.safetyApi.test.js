const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

setMock("src/config/firebase", { db: {}, admin: {} });
const { avgAnnualRate } = require("../src/scripts/tasks/safetyApi");

const months = (year, values) =>
  Object.fromEntries(values.map((v, i) => [`${String(i + 1).padStart(2, "0")}-${year}`, v]));

describe("avgAnnualRate", () => {
  it("uses the most recent years that have data and counts reported months", () => {
    const rates = { ...months(2025, Array(12).fill(null)), ...months(2024, Array(12).fill(10)), ...months(2023, Array(12).fill(20)), ...months(2022, Array(12).fill(30)), ...months(2021, Array(12).fill(99)) };
    const r = avgAnnualRate(rates, 3, 2021, 2025);
    assert.deepEqual(r.yearsUsed, [2024, 2023, 2022]);
    assert.equal(r.avg, 20 * 12);
    assert.equal(r.months, 36);
  });
  it("a partly reported year averages only its reported months (Redding 2023)", () => {
    const r = avgAnnualRate(months(2023, [null, null, null, null, 40, 80, 100, 140, 90, 100, 95, 75]), 3, 2021, 2023);
    assert.equal(r.months, 8);
    assert.equal(r.avg, 90 * 12);
  });
});
