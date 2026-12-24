const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { parseInterests } = require("../src/lib/interests");

describe("parseInterests", () => {
  it("keeps known keys once, in list order", () => {
    assert.deepEqual(parseInterests(["skiing", "coast", "skiing"]), ["coast", "skiing"]);
    assert.deepEqual(parseInterests([]), []);
  });

  it("rejects unknown keys and non-lists", () => {
    assert.equal(parseInterests(["coast", "nightlife"]), null);
    assert.equal(parseInterests("coast"), null);
  });
});
