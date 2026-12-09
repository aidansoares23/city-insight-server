const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { parseLivabilityWeights, BALANCED } = require("../src/lib/livabilityWeights");

describe("parseLivabilityWeights", () => {
  it("accepts and rounds to half steps", () => {
    assert.deepEqual(parseLivabilityWeights({ reviews: 7.3, safety: "10", affordability: 0, air: 2, climate: 4.2 }), {
      reviews: 7.5, safety: 10, affordability: 0, air: 2, climate: 4,
    });
    assert.deepEqual(parseLivabilityWeights(BALANCED), BALANCED);
  });
  it("rejects bad input", () => {
    for (const bad of [null, [], "x", { reviews: 1 }, { ...BALANCED, safety: 11 }, { ...BALANCED, air: -1 },
      { ...BALANCED, walkability: 5 }, { reviews: 0, safety: 0, affordability: 0, air: 0, climate: 0 }, { ...BALANCED, safety: "abc" },
      { ...BALANCED, climate: 12 }]) {
      assert.throws(() => parseLivabilityWeights(bad), (e) => e.status === 400, JSON.stringify(bad));
    }
  });
  it("gives weights saved before climate existed the balanced climate weight", () => {
    assert.deepEqual(parseLivabilityWeights({ reviews: 5, safety: 5, affordability: 5, air: 5 }), {
      reviews: 5, safety: 5, affordability: 5, air: 5, climate: BALANCED.climate,
    });
  });
});
