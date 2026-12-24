// The per-user daily Ask quota: taking a question and giving one back when no answer came.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

setMock("src/config/env", { AI_DAILY_USER_LIMIT: 3 });
setMock("src/config/firebase.js", {
  db: null,
  admin: { firestore: { FieldValue: { increment: (n) => ({ __inc: n }) } } },
});
const { takeAiQuota, refundAiQuota } = fresh("src/services/ai/quota.js");

/** One aiQuota doc per user, with transactions that apply increments. */
function quotaDb(seed = {}) {
  const docs = new Map(Object.entries(seed));
  const ref = (id) => ({ id });
  return {
    docs,
    collection: () => ({ doc: ref }),
    async runTransaction(fn) {
      return fn({
        get: async (r) => ({ exists: docs.has(r.id), data: () => ({ ...docs.get(r.id) }) }),
        set: (r, data) => docs.set(r.id, { ...data }),
        update: (r, data) => {
          const cur = { ...docs.get(r.id) };
          for (const [k, v] of Object.entries(data)) cur[k] = v?.__inc != null ? (cur[k] || 0) + v.__inc : v;
          docs.set(r.id, cur);
        },
      });
    },
  };
}

const NOW = 1_000_000;
const RESET = NOW + 60_000;

describe("refundAiQuota", () => {
  it("gives back a question taken today", async () => {
    const database = quotaDb();
    assert.equal(await takeAiQuota("u1", { now: NOW, resetAt: RESET, database }), 2);
    assert.equal(await takeAiQuota("u1", { now: NOW, resetAt: RESET, database }), 1);
    assert.equal(await refundAiQuota("u1", { now: NOW, database }), true);
    assert.equal(database.docs.get("u1").count, 1);
    // The refunded question can be asked again.
    assert.equal(await takeAiQuota("u1", { now: NOW, resetAt: RESET, database }), 1);
  });

  it("lets someone at the limit ask again after a failed answer", async () => {
    const database = quotaDb({ u1: { count: 3, resetAt: RESET } });
    assert.equal(await takeAiQuota("u1", { now: NOW, resetAt: RESET, database }), -1);
    await refundAiQuota("u1", { now: NOW, database });
    assert.equal(await takeAiQuota("u1", { now: NOW, resetAt: RESET, database }), 0);
  });

  it("does nothing once the window has reset, for an unknown user, or at zero", async () => {
    const database = quotaDb({ old: { count: 2, resetAt: NOW - 1 }, zero: { count: 0, resetAt: RESET } });
    assert.equal(await refundAiQuota("old", { now: NOW, database }), false);
    assert.equal(await refundAiQuota("nobody", { now: NOW, database }), false);
    assert.equal(await refundAiQuota("zero", { now: NOW, database }), false);
    assert.equal(database.docs.get("old").count, 2);
    assert.equal(database.docs.get("zero").count, 0);
  });
});
