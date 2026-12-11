// Reporting reviews: one report per person per review, never on your own, and reports
// go away when the review is handled (hidden, deleted by an admin or by its author).
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

/** Docs keyed by "collection/id"; enough of Firestore for the report service. */
function memoryDb(seed = {}) {
  const docs = new Map(Object.entries(seed));
  const ref = (path) => ({
    path,
    async get() {
      return { id: path.split("/")[1], exists: docs.has(path), data: () => structuredClone(docs.get(path)), ref: ref(path) };
    },
    async set(data) { docs.set(path, data); },
    async delete() { docs.delete(path); },
  });
  return {
    docs,
    collection(name) {
      const inCollection = () => [...docs.keys()].filter((p) => p.startsWith(`${name}/`));
      const query = (filter) => ({
        async get() {
          const found = inCollection().filter(filter);
          return { size: found.length, docs: found.map((p) => ({ id: p.split("/")[1], data: () => docs.get(p), ref: ref(p) })) };
        },
        limit: () => query(filter),
      });
      return {
        doc: (id) => ref(`${name}/${id}`),
        where: (field, _op, value) => query((p) => docs.get(p)[field] === value),
        limit: () => query(() => true),
      };
    },
  };
}

let db;
let svc;
beforeEach(() => {
  db = memoryDb({
    "reviews/r1": { cityId: "fresno-ca", userId: "author" },
    "reviews/r2": { cityId: "fresno-ca", userId: "author2" },
  });
  setMock("src/config/firebase.js", { db, admin: {} });
  setMock("src/lib/timestamps.js", { serverTimestamps: () => ({ createdAt: { toMillis: () => 1 } }), updatedTimestamp: () => ({}) });
  svc = fresh("src/services/reportService.js");
});

const report = (userId, reviewId = "r1", reason = "spam", extra = {}) =>
  svc.reportReview({ userId, reviewId, cityId: "fresno-ca", reason, ...extra });

describe("reportReview", () => {
  it("stores one report per person per review; reporting again replaces it", async () => {
    await report("u1", "r1", "spam");
    await report("u1", "r1", "offensive", { note: "  slurs  " });
    const doc = db.docs.get("review_reports/u1:r1");
    assert.equal(doc.reason, "offensive");
    assert.equal(doc.note, "slurs");
    assert.equal([...db.docs.keys()].filter((k) => k.startsWith("review_reports/")).length, 1);
  });

  it("rejects bad reasons, missing or other-city reviews, and your own review", async () => {
    await assert.rejects(report("u1", "r1", "boring"), (e) => e.status === 400);
    await assert.rejects(report("u1", "nope"), (e) => e.status === 404);
    await assert.rejects(svc.reportReview({ userId: "u1", reviewId: "r1", cityId: "slo-ca", reason: "spam" }), (e) => e.status === 404);
    await assert.rejects(report("author"), (e) => e.code === "CANNOT_REPORT_OWN_REVIEW");
  });

  it("caps the note", async () => {
    await report("u1", "r1", "other", { note: "x".repeat(400) });
    assert.equal(db.docs.get("review_reports/u1:r1").note.length, svc.MAX_NOTE);
  });
});

describe("listing and clearing", () => {
  it("groups by review, most reported first, with reasons and notes", async () => {
    await report("u1", "r2", "spam");
    await report("u1", "r1", "spam");
    await report("u2", "r1", "personalInfo", { note: "has a phone number" });
    const groups = await svc.listReportsByReview();
    assert.deepEqual(groups.map((g) => [g.reviewId, g.count]), [["r1", 2], ["r2", 1]]);
    assert.deepEqual(groups[0].reasons, { spam: 1, personalInfo: 1 });
    assert.deepEqual(groups[0].notes, ["has a phone number"]);
  });

  it("deleteReportsForReview clears only that review's reports", async () => {
    await report("u1", "r1");
    await report("u2", "r1");
    await report("u1", "r2");
    assert.equal(await svc.deleteReportsForReview("r1"), 2);
    assert.deepEqual((await svc.listReportsByReview()).map((g) => g.reviewId), ["r2"]);
  });
});
