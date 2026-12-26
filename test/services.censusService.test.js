const { test } = require("node:test");
const assert = require("node:assert/strict");

const { indexPlacesBySlug, acsNumber } = require("../src/services/censusService");

test("indexPlacesBySlug: a city beats a same-named CDP, in either order", () => {
  const city = { name: "Burbank city, California", population: 105000 };
  const cdp = { name: "Burbank CDP, California", population: 5552 };
  assert.equal(indexPlacesBySlug([city, cdp], "CA").get("burbank-ca"), city);
  assert.equal(indexPlacesBySlug([cdp, city], "CA").get("burbank-ca"), city);
});

test("indexPlacesBySlug: a CDP with no city namesake is still indexed", () => {
  const cdp = { name: "East Los Angeles CDP, California", population: 118000 };
  assert.equal(indexPlacesBySlug([cdp], "CA").get("east-los-angeles-ca"), cdp);
});

test("acsNumber: ACS negative 'no data' codes become null", () => {
  assert.equal(acsNumber("-666666666"), null);
  assert.equal(acsNumber("1850"), 1850);
  assert.equal(acsNumber(null), null);
});

test("fetchAcsPlacesByState: asks for home value and reads every column by name", async () => {
  const { setMock, fresh } = require("./helpers");
  setMock("src/config/env.js", { ...require("../src/config/env"), CENSUS_API_KEY: "test-key" });
  const census = fresh("src/services/censusService.js");
  const realFetch = globalThis.fetch;
  let asked;
  globalThis.fetch = async (url) => {
    asked = url;
    return {
      ok: true,
      headers: { get: () => "application/json" },
      json: async () => [
        ["NAME", "B25077_001E", "B01003_001E", "B25064_001E", "B19013_001E", "B19113_001E", "state", "place"],
        ["Davis city, California", "845300", "66850", "2105", "79000", "135000", "06", "18100"],
        ["Tiny CDP, California", "-666666666", "40", "-666666666", "-666666666", "-666666666", "06", "99999"],
      ],
    };
  };
  try {
    const rows = await census.fetchAcsPlacesByState("CA");
    assert.match(asked, /B25077_001E/);
    assert.equal(rows[0].medianHomeValue, 845300);
    assert.equal(rows[0].medianIncome, 79000);
    assert.equal(rows[0].medianRent, 2105);
    assert.equal(rows[1].medianHomeValue, null);
  } finally {
    globalThis.fetch = realFetch;
  }
});
