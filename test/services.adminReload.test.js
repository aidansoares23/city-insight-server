const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

describe("admin reloadData", () => {
  it("drops every in-memory city cache and logs who did it", async () => {
    const calls = [];
    const logged = [];
    setMock("src/config/firebase.js", {
      admin: { firestore: { FieldValue: { serverTimestamp: () => "ts" }, Timestamp: {} } },
      db: { collection: (name) => ({ add: async (doc) => logged.push({ name, ...doc }) }) },
    });
    setMock("src/services/cityService.js", {
      clearAllCityCaches: () => calls.push("city"),
      invalidateCityListCache() {}, invalidateCityDetailsCache() {}, invalidateCityAttractionsCache() {},
    });
    setMock("src/services/aiSummaryService.js", { clearSummaryCache: () => calls.push("summaries") });
    setMock("src/services/reviewListCache.js", { invalidateReviewLists: (cityId) => calls.push(`reviews:${cityId ?? "all"}`) });
    setMock("src/services/livabilityRefresh.js", {});
    setMock("src/services/reviewService.js", {});
    setMock("src/services/cityIndex.js", {});

    const { reloadData } = fresh("src/services/admin/adminService.js");
    const result = await reloadData({ sub: "admin-1" });

    assert.deepEqual(calls, ["city", "summaries", "reviews:all"]);
    assert.equal(result.ok, true);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].name, "admin_actions");
    assert.equal(logged[0].action, "data.reload");
    assert.equal(logged[0].by, "admin-1");
  });
});
