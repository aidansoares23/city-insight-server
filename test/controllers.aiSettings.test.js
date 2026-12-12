const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

setMock("src/config/firebase.js", { db: {}, admin: { firestore: { FieldValue: {}, Timestamp: {} } } });
setMock("src/services/ai/agent.js", { answerQuery: async () => assert.fail("the model must not be called") });

function fakeRes() {
  return {
    headers: {},
    body: null,
    set(k, v) { this.headers[k] = v; return this; },
    json(b) { this.body = b; return this; },
  };
}

describe("AI switches over HTTP", () => {
  it("GET /api/ai/status reports each switch and is never cached", async () => {
    setMock("src/config/env.js", { NODE_ENV: "test" });
    setMock("src/services/aiSettings.js", {
      getAiSettings: async () => ({ ask: false, summaries: true }),
      isAiFeatureEnabled: async () => false,
    });
    const { getAiStatus } = fresh("src/controllers/aiController.js");
    const res = fakeRes();
    await getAiStatus({}, res);
    assert.deepEqual(res.body, { ask: false, summaries: true, enabled: false });
    assert.equal(res.headers["Cache-Control"], "no-store");
  });

  it("POST /api/ai/query answers 503 AI_DISABLED when Ask is off, before the quota", async () => {
    setMock("src/services/aiSettings.js", { isAiFeatureEnabled: async (f) => f !== "ask" });
    const { requireAiFeature } = fresh("src/middleware/requireAiFeature.js");
    let passed;
    await requireAiFeature("ask")({}, fakeRes(), (err) => { passed = err; });
    assert.equal(passed?.status, 503);
    assert.equal(passed?.code, "AI_DISABLED");

    const routes = fresh("src/routes/aiRoutes.js");
    const query = routes.stack.find((l) => l.route?.path === "/query" && l.route.methods.post);
    const names = query.route.stack.map((l) => l.handle.name);
    assert.ok(names.indexOf("aiFeatureGate") >= 0, "the Ask switch guards the route");
    assert.ok(names.indexOf("aiFeatureGate") < names.indexOf("userAiQuotaMiddleware"), "switch check runs before the quota");
  });

  it("lets the request through when the feature is on", async () => {
    setMock("src/services/aiSettings.js", { isAiFeatureEnabled: async () => true });
    const { requireAiFeature } = fresh("src/middleware/requireAiFeature.js");
    let called = false;
    let passed = "unset";
    await requireAiFeature("summaries")({}, fakeRes(), (err) => { called = true; passed = err; });
    assert.equal(called, true);
    assert.equal(passed, undefined);
  });

  it("PUT /api/admin/settings/ai passes only the switches given, with the admin", async () => {
    let seen = null;
    setMock("src/services/admin/adminService.js", {
      setAiSettings: async (patch, actor) => {
        seen = { patch, actor };
        return { ask: false, summaries: true };
      },
    });
    setMock("src/services/admin/dataHistory.js", {});
    const { setAiSettings } = fresh("src/controllers/adminController.js");
    const res = fakeRes();
    await setAiSettings({ body: { ask: false, extra: 1 }, user: { sub: "admin-1" } }, res);
    assert.deepEqual(seen, { patch: { ask: false }, actor: { sub: "admin-1" } });
    assert.deepEqual(res.body, { ask: false, summaries: true });
  });
});
