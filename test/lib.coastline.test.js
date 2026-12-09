const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { oceanMiles } = require("../src/lib/coastline");

describe("oceanMiles", () => {
  it("puts beach towns at the water and valley towns far inland", () => {
    assert.ok(oceanMiles(34.0195, -118.4912) < 2); // Santa Monica
    assert.ok(oceanMiles(33.6595, -117.9988) < 2); // Huntington Beach
    const sloMiles = oceanMiles(35.2828, -120.6596); // San Luis Obispo
    assert.ok(sloMiles > 4 && sloMiles < 10);
    assert.ok(oceanMiles(36.7378, -119.7871) > 90); // Fresno
    assert.ok(oceanMiles(40.5865, -122.3917) > 80); // Redding
  });

  it("measures the bay cities to the ocean, not the bay", () => {
    assert.ok(oceanMiles(37.8044, -122.2712) > 10); // Oakland
  });

  it("returns null without coordinates", () => {
    assert.equal(oceanMiles(null, -118), null);
    assert.equal(oceanMiles(NaN, NaN), null);
  });
});
