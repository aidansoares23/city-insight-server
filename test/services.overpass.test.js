const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { bucketPlaces, notabilityScore } = require("../src/services/overpassService");

const el = (id, tags) => ({ type: "node", id, lat: 1, lon: 2, tags });

describe("overpass place ranking", () => {
  it("ranks notable places first and chains last", () => {
    assert.ok(notabilityScore({ wikipedia: "en:X" }) > notabilityScore({ website: "x" }));
    assert.ok(notabilityScore({ brand: "Starbucks", website: "x" }) < notabilityScore({}));
  });

  it("buckets by category, ranked, de-duplicated by name, capped per category", () => {
    const b = bucketPlaces(
      [
        el(1, { name: "Starbucks", amenity: "cafe", brand: "Starbucks" }),
        el(2, { name: "Starbucks", amenity: "cafe", brand: "Starbucks" }),
        el(3, { name: "Local Cafe", amenity: "cafe", website: "x" }),
        el(4, { name: "Old Mission", historic: "monument", wikipedia: "en:Mission" }),
        el(5, { name: "Nameless", amenity: "bench" }),
        el(6, { name: "Ok", amenity: "cafe" }), // too short a name
        el(7, { name: "Big Park", leisure: "park" }),
      ],
      2,
    );
    assert.deepEqual(b.restaurants.map((p) => p.name), ["Local Cafe", "Starbucks"]);
    assert.deepEqual(b.attractions.map((p) => p.name), ["Old Mission"]);
    assert.deepEqual(b.outdoors.map((p) => p.name), ["Big Park"]);
    assert.equal(b.nightlife.length, 0);
  });
});
