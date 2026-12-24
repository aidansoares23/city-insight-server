// Reports on Ask a local posts: one per person per post, never on your own, cleared
// per post (a question's clear includes its answers' reports).
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

/** Just the report collection: set, where-equals chains, limit, delete. */
function reportsDb() {
  const docs = new Map();
  const snapOf = (id) => ({ id, data: () => docs.get(id), get: (f) => docs.get(id)[f], ref: { delete: async () => docs.delete(id) } });
  const query = (filters) => ({
    where: (field, _op, value) => query([...filters, [field, value]]),
    limit: () => query(filters),
    async get() {
      const ids = [...docs.keys()].filter((id) => filters.every(([f, v]) => docs.get(id)[f] === v));
      return { size: ids.length, docs: ids.map(snapOf) };
    },
  });
  return {
    docs,
    collection: () => ({ doc: (id) => ({ set: async (data) => docs.set(id, data) }), ...query([]) }),
  };
}

const POSTS = {
  q1: { id: "q1", userId: "asker", answers: [{ id: "a1", userId: "local" }, { id: "a2", userId: "other" }] },
};

let db;
let svc;
beforeEach(() => {
  db = reportsDb();
  setMock("src/config/firebase.js", { db });
  setMock("src/lib/timestamps.js", { serverTimestamps: () => ({ createdAt: { toMillis: () => 1 } }) });
  setMock("src/services/questionService.js", {
    async findPost({ questionId, answerId }) {
      const q = POSTS[questionId];
      if (!q) return null;
      return answerId ? q.answers.find((a) => a.id === answerId) ?? null : q;
    },
  });
  svc = fresh("src/services/questionReportService.js");
});

const report = (userId, target, reason = "offensive") =>
  svc.reportPost({ userId, cityId: "fresno-ca", ...target, reason });

describe("reportPost", () => {
  it("stores one report per person per post", async () => {
    await report("r1", { questionId: "q1", answerId: "a1" });
    await report("r1", { questionId: "q1", answerId: "a1" }, "spam");
    assert.equal(db.docs.size, 1);
    assert.equal(db.docs.get("r1:fresno-ca:q1:a1").reason, "spam");
  });

  it("refuses a bad reason, a missing post and your own post", async () => {
    await assert.rejects(report("r1", { questionId: "q1" }, "meh"), { status: 400 });
    await assert.rejects(report("r1", { questionId: "gone" }), { status: 404 });
    await assert.rejects(report("r1", { questionId: "q1", answerId: "gone" }), { status: 404 });
    await assert.rejects(report("asker", { questionId: "q1" }), { status: 403, code: "CANNOT_REPORT_OWN_POST" });
    assert.equal(db.docs.size, 0);
  });
});

describe("listReportsByPost / deleteReportsForPost", () => {
  beforeEach(async () => {
    await report("r1", { questionId: "q1" });
    await report("r1", { questionId: "q1", answerId: "a1" });
    await report("r2", { questionId: "q1", answerId: "a1" }, "spam");
    await report("r1", { questionId: "q1", answerId: "a2" });
  });

  it("groups by post, most reported first", async () => {
    const groups = await svc.listReportsByPost();
    assert.equal(groups.length, 3);
    assert.deepEqual(
      { answerId: groups[0].answerId, count: groups[0].count, reasons: groups[0].reasons },
      { answerId: "a1", count: 2, reasons: { offensive: 1, spam: 1 } },
    );
  });

  it("clears one answer's reports, or a question's along with its answers'", async () => {
    assert.equal(await svc.deleteReportsForPost({ cityId: "fresno-ca", questionId: "q1", answerId: "a1" }), 2);
    assert.equal(db.docs.size, 2);
    assert.equal(await svc.deleteReportsForPost({ cityId: "fresno-ca", questionId: "q1" }), 2);
    assert.equal(db.docs.size, 0);
  });
});
