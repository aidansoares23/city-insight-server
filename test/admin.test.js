const { setMock } = require("./helpers");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

setMock("src/config/firebase.js", { db: {}, admin: { firestore: { FieldValue: {}, Timestamp: {} } } });
setMock("src/config/env.js", { ADMIN_EMAILS: new Set(["boss@example.com"]), NODE_ENV: "test" });
setMock("src/middleware/requireAuth.js", {
  requireAuth(req, _res, next) {
    req.user = req.testUser;
    next();
  },
});
setMock("src/services/livabilityRefresh.js", {});
setMock("src/services/cityService.js", {});
setMock("src/services/reviewService.js", {});

const { isAdminUser } = require("../src/lib/adminAccess");
const { requireAdmin } = require("../src/middleware/requireAdmin");
const { costUsd, addUsage, priceFor } = require("../src/services/ai/usage");
const svc = require("../src/services/admin/adminService");

describe("isAdminUser", () => {
  const list = new Set(["boss@example.com"]);
  it("allows allowlisted emails, case-insensitively", () => {
    assert.equal(isAdminUser({ email: "Boss@Example.com", emailVerified: true }, list), true);
  });
  it("refuses other emails, unverified emails, missing users and an empty list", () => {
    assert.equal(isAdminUser({ email: "someone@example.com" }, list), false);
    assert.equal(isAdminUser({ email: "boss@example.com", emailVerified: false }, list), false);
    assert.equal(isAdminUser(null, list), false);
    assert.equal(isAdminUser({ email: "boss@example.com" }, new Set()), false);
  });
});

describe("requireAdmin", () => {
  const run = (user) => {
    const req = { testUser: user };
    let status = 200;
    let body = null;
    let passed = false;
    const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
    const [auth, gate] = requireAdmin;
    auth(req, res, () => gate(req, res, () => { passed = true; }));
    return { status, body, passed };
  };
  it("lets an admin through", () => {
    assert.equal(run({ sub: "1", email: "boss@example.com", emailVerified: true }).passed, true);
  });
  it("403s everyone else", () => {
    const r = run({ sub: "2", email: "fan@example.com", emailVerified: true });
    assert.equal(r.passed, false);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "FORBIDDEN");
  });
});

describe("admin router", () => {
  it("runs the admin guard before every route", () => {
    const router = require("../src/routes/adminRoutes");
    const [auth, gate] = requireAdmin;
    const firstRoute = router.stack.findIndex((layer) => layer.route);
    const guards = router.stack.slice(0, firstRoute).map((layer) => layer.handle);
    assert.ok(firstRoute > 0, "router has routes");
    assert.ok(guards.includes(auth) && guards.includes(gate), "requireAuth and the allowlist check come first");
    // No route is mounted on a second router that could skip the guard.
    assert.ok(router.stack.every((layer) => layer.route || guards.includes(layer.handle) || layer.name !== "router"));
  });
});

describe("AI usage cost", () => {
  it("prices Haiku 5.5 per million tokens, cache reads at a tenth", () => {
    // 10K fresh input ($0.001) + 10K cached ($0.0001) + 2K output ($0.001)
    const usage = { input_tokens: 10_000, output_tokens: 2_000, cache_read_input_tokens: 10_000 };
    assert.ok(Math.abs(costUsd(usage, "claude-haiku-5-5") - 0.0021) < 1e-12);
  });
  it("uses the long-prompt card above 100K prompt tokens", () => {
    assert.ok(Math.abs(costUsd({ input_tokens: 200_000, output_tokens: 0 }, "claude-haiku-5-5") - 0.1) < 1e-9);
  });
  it("matches dated model ids and returns null for unknown models", () => {
    assert.ok(priceFor("claude-haiku-4-5-20251001"));
    assert.equal(costUsd({ input_tokens: 10 }, "mystery-model"), null);
  });
  it("adds usage across calls", () => {
    const total = { calls: 0, costUsd: 0 };
    addUsage(total, { input_tokens: 100, output_tokens: 10 }, "claude-haiku-5-5");
    addUsage(total, { input_tokens: 50, output_tokens: 5 }, "claude-haiku-5-5");
    assert.equal(total.calls, 2);
    assert.equal(total.inputTokens, 150);
    assert.equal(total.outputTokens, 15);
  });
});

describe("admin helpers", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  it("bucketByDay counts per UTC day, oldest first, with empty days", () => {
    const buckets = svc.bucketByDay(
      [new Date("2026-12-08T01:00:00Z"), new Date("2026-12-08T23:00:00Z"), new Date("2026-12-06T10:00:00Z"), new Date("2026-11-01T00:00:00Z")],
      3,
      now,
    );
    assert.deepEqual(buckets, [
      { day: "2026-12-06", count: 1 },
      { day: "2026-12-07", count: 0 },
      { day: "2026-12-08", count: 2 },
    ]);
  });
  it("summarizeFreshness finds newest and oldest sync per source", () => {
    const [census, fbi, openaq] = svc.summarizeFreshness([
      { meta: { metricsSync: { syncedAtIso: "2026-12-08T00:00:00.000Z" }, safetySync: { syncedAt: "2026-03-01T00:00:00.000Z" } } },
      { meta: { metricsSync: { syncedAtIso: "2026-12-01T00:00:00.000Z" } } },
      {},
    ]);
    assert.deepEqual([census.cities, census.newest, census.oldest], [2, "2026-12-08T00:00:00.000Z", "2026-12-01T00:00:00.000Z"]);
    assert.equal(fbi.cities, 1);
    assert.deepEqual([openaq.cities, openaq.newest], [0, null]);
  });
  it("metricDiff lists only fields the patch would change, ignoring nulls", () => {
    assert.deepEqual(
      svc.metricDiff({ population: 100, medianRent: 2000 }, { population: 100, medianRent: 2100, medianIncome: null }, ["population", "medianRent", "medianIncome"]),
      [{ field: "medianRent", before: 2000, after: 2100 }],
    );
  });
  it("matchesReviewQuery searches text, city and author", () => {
    const row = { comment: "Great tacos", cityName: "Fresno", author: { name: "Sam", email: "sam@x.com" } };
    assert.equal(svc.matchesReviewQuery(row, "TACOS"), true);
    assert.equal(svc.matchesReviewQuery(row, "fresno"), true);
    assert.equal(svc.matchesReviewQuery(row, "sam@"), true);
    assert.equal(svc.matchesReviewQuery(row, "irvine"), false);
    assert.equal(svc.matchesReviewQuery(row, ""), true);
  });
});
