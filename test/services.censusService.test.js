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
