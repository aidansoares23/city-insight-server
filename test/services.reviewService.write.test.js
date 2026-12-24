// The review write path end to end against an in-memory Firestore: creating, editing
// and deleting a review keeps city_stats (count, sums, livability) exact, and deleting
// your review also clears its reactions so a new review in the same slot starts at zero.
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

process.env.REVIEW_ID_SALT ||= "test-salt";

/** A tiny Firestore: docs keyed by "collection/id", transactions run straight through. */
function memoryDb(seed = {}) {
  const docs = new Map(Object.entries(seed));
  const snap = (path) => ({
    id: path.split("/")[1],
    exists: docs.has(path),
    data: () => (docs.has(path) ? structuredClone(docs.get(path)) : undefined),
    ref: ref(path),
  });
  function ref(path) {
    return {
      path,
      async get() { return snap(path); },
      async delete() { docs.delete(path); },
      async set(data, opts) { docs.set(path, opts?.merge ? { ...(docs.get(path) || {}), ...data } : data); },
    };
  }
  const db = {
    docs,
    collection(name) {
      return {
        doc: (id) => ref(`${name}/${id}`),
        where(field, op, value) {
          return {
            async get() {
              const found = [...docs.keys()].filter((p) => p.startsWith(`${name}/`) && docs.get(p)[field] === value);
              return { docs: found.map(snap), size: found.length };
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: (r) => r.get(),
        set: (r, data, opts) => { docs.set(r.path, opts?.merge ? { ...(docs.get(r.path) || {}), ...data } : data); },
        delete: (r) => { docs.delete(r.path); },
        update: (r, data) => {
          if (!docs.has(r.path)) throw new Error(`update of missing doc ${r.path}`);
          const cur = { ...docs.get(r.path) };
          for (const [k, v] of Object.entries(data)) cur[k] = v?.__inc != null ? (cur[k] || 0) + v.__inc : v;
          docs.set(r.path, cur);
        },
      });
    },
  };
  return db;
}

const ALL = (n) => ({ safety: n, affordability: n, walkability: n, cleanliness: n, overall: n });
const NORMS = { scales: "fixed", reviewPrior: { mean: 6, weight: 5 }, safetyScore: { min: 0, max: 10 } };

let db;
let svc;
beforeEach(() => {
  db = memoryDb({
    "cities/fresno-ca": { name: "Fresno" },
    "city_metrics/fresno-ca": { safetyScore: 5 },
    "livability_config/norms": NORMS,
  });
  setMock("src/config/firebase.js", {
    db,
    admin: { firestore: { Timestamp: { now: () => "now" }, FieldValue: { increment: (n) => ({ __inc: n }) } } },
  });
  setMock("src/lib/timestamps.js", { updatedTimestamp: () => ({}), serverTimestamps: () => ({}) });
  setMock("src/services/cityService.js", { invalidateCityListCache() {}, invalidateCityDetailsCache() {} });
  setMock("src/services/livabilityRefresh.js", { maybeRefreshLivability() {} });
  fresh("src/services/cityStats.js");
  fresh("src/services/reportService.js");
  svc = fresh("src/services/reviewService.js");
});

const stats = () => db.docs.get("city_stats/fresno-ca");

describe("review writes keep city_stats exact", () => {
  it("create: count 1, sums equal the ratings, livability includes the rating", async () => {
    const r = await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: "Nice" });
    assert.equal(r.created, true);
    assert.equal(stats().count, 1);
    assert.deepEqual(stats().sums, ALL(8));
    // Safety 5 on the fixed 0–9 scale -> 56. Rating 8 on 1–10 -> 78 (parts are rounded),
    // and one review earns 1/6 of its 9/20 share (climate has no data, so it leaves the
    // total): 7.5%. 78 x 0.075 + 56 x 0.925 = 57.65 -> 58.
    assert.equal(stats().livability.version, "v7");
    assert.equal(stats().livability.score, 58);
  });

  it("edit: applies only the difference, count unchanged, marked edited", async () => {
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: "Nice" });
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u2", ratings: ALL(4), comment: null });
    const r = await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(6), comment: "Okay" });
    assert.equal(r.created, false);
    assert.equal(r.review.isEdited, true);
    assert.equal(stats().count, 2);
    assert.deepEqual(stats().sums, ALL(10));
  });

  it("delete: count and sums go back down; the last delete leaves no review score", async () => {
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: null });
    await svc.deleteMyReviewForCity({ cityId: "fresno-ca", userId: "u1" });
    assert.equal(stats().count, 0);
    assert.deepEqual(stats().sums, ALL(0));
    assert.equal(stats().livability.score, 56, "safety alone once no reviews are left");
  });

  it("rejects a review for a city that doesn't exist, writing nothing", async () => {
    await assert.rejects(
      svc.upsertMyReviewForCity({ cityId: "atlantis-ca", userId: "u1", ratings: ALL(5), comment: null }),
      (err) => err.code === "CITY_NOT_FOUND",
    );
    assert.equal(stats(), undefined);
  });

  it("deleting a review that isn't there is a 404 and leaves stats alone", async () => {
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: null });
    await assert.rejects(svc.deleteMyReviewForCity({ cityId: "fresno-ca", userId: "nobody" }), (err) => err.status === 404);
    assert.equal(stats().count, 1);
  });
});

describe("answers and connection", () => {
  it("are stored, returned, cleared on edit, and survive hide + unhide", async () => {
    const answers = { hiddenGem: "Bishop Peak" };
    const connection = { kind: "live", years: 6 };
    const r = await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: null, answers, connection });
    assert.deepEqual(r.review.answers, answers);
    const [path] = [...db.docs.keys()].filter((p) => p.startsWith("reviews/"));
    assert.deepEqual(db.docs.get(path).connection, connection);

    const reviewId = path.split("/")[1];
    const data = db.docs.get(path);
    await svc.deleteReviewById(reviewId);
    await svc.restoreReview(reviewId, data);
    assert.deepEqual(db.docs.get(path).answers, answers);
    assert.deepEqual(db.docs.get(path).connection, connection);

    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: null });
    assert.equal(db.docs.get(path).answers, null, "an edit without answers clears them");
  });
});

describe("tags and life stage", () => {
  const counts = () => stats().tagCounts;
  const write = (userId, tags, extra = {}) =>
    svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId, ratings: ALL(7), comment: null, tags, ...extra });

  it("count per city on create, move on edit, and drop on delete", async () => {
    await write("u1", ["carNeeded", "hotSummers"], { lifeStage: "family" });
    await write("u2", ["carNeeded"]);
    assert.equal(counts().carNeeded, 2);
    assert.equal(counts().hotSummers, 1);
    assert.equal(counts().foggy, 0, "every known tag is written, so merges can't keep stale counts");

    await write("u1", ["carNeeded", "greatFood"]);
    assert.equal(counts().hotSummers, 0, "untagged on edit");
    assert.equal(counts().greatFood, 1);
    assert.equal(counts().carNeeded, 2, "kept on edit counts once");

    await svc.deleteMyReviewForCity({ cityId: "fresno-ca", userId: "u2" });
    assert.equal(counts().carNeeded, 1);
  });

  it("are stored on the review and survive hide + unhide", async () => {
    const r = await write("u1", ["walkable"], { lifeStage: "student" });
    assert.deepEqual(r.review.tags, ["walkable"]);
    assert.equal(r.review.lifeStage, "student");
    const reviewId = r.reviewId;
    const data = db.docs.get(`reviews/${reviewId}`);
    await svc.deleteReviewById(reviewId);
    assert.equal(counts().walkable, 0);
    await svc.restoreReview(reviewId, data);
    assert.equal(counts().walkable, 1);
    assert.equal(db.docs.get(`reviews/${reviewId}`).lifeStage, "student");
  });

  it("old reviews without tags edit and delete cleanly", async () => {
    const { reviewId } = await write("u1", undefined);
    db.docs.set(`reviews/${reviewId}`, { ...db.docs.get(`reviews/${reviewId}`), tags: undefined });
    await write("u1", ["foggy"]);
    assert.equal(counts().foggy, 1);
    await svc.deleteMyReviewForCity({ cityId: "fresno-ca", userId: "u1" });
    assert.equal(counts().foggy, 0);
  });
});

describe("each user's reviewCount (admin Users tab)", () => {
  const count = (uid) => db.docs.get(`users/${uid}`)?.reviewCount;

  it("goes up on a new review only, and down on delete", async () => {
    db.docs.set("users/u1", { email: "a@example.com" });
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: null });
    assert.equal(count("u1"), 1);
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(6), comment: null });
    assert.equal(count("u1"), 1, "an edit isn't a new review");
    await svc.deleteMyReviewForCity({ cityId: "fresno-ca", userId: "u1" });
    assert.equal(count("u1"), 0);
  });

  it("never recreates a deleted account's user doc", async () => {
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "gone", ratings: ALL(8), comment: null });
    assert.equal(db.docs.has("users/gone"), false);
    await svc.deleteMyReviewForCity({ cityId: "fresno-ca", userId: "gone" });
    assert.equal(db.docs.has("users/gone"), false);
  });

  it("an admin hide (delete) and unhide (restore) move it down and back up", async () => {
    db.docs.set("users/u1", {});
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: "x" });
    const [path] = [...db.docs.keys()].filter((p) => p.startsWith("reviews/"));
    const reviewId = path.split("/")[1];
    const data = db.docs.get(path);
    await svc.deleteReviewById(reviewId);
    assert.equal(count("u1"), 0);
    await svc.restoreReview(reviewId, data);
    assert.equal(count("u1"), 1);
  });
});

describe("reactions follow their review", () => {
  it("deleting your review clears its reactions, so a new review starts at zero", async () => {
    const { reviewId } = await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: null });
    db.docs.set(`review_reactions/u2:${reviewId}`, { reviewId, userId: "u2", type: "disagree" });
    db.docs.set("review_reactions/u2:other", { reviewId: "other", userId: "u2", type: "helpful" });
    await svc.deleteMyReviewForCity({ cityId: "fresno-ca", userId: "u1" });
    assert.equal(db.docs.has(`review_reactions/u2:${reviewId}`), false);
    assert.equal(db.docs.has("review_reactions/u2:other"), true, "other reviews' reactions stay");
  });

  it("deleting your review clears its reports too", async () => {
    const { reviewId } = await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(8), comment: null });
    db.docs.set(`review_reports/u2:${reviewId}`, { reviewId, userId: "u2", reason: "spam" });
    await svc.deleteMyReviewForCity({ cityId: "fresno-ca", userId: "u1" });
    assert.equal(db.docs.has(`review_reports/u2:${reviewId}`), false);
  });
});

describe("a review a moderator took down", () => {
  /** Posts u1's review, then hides it the way the admin tool does (copy aside, delete live). */
  async function postAndHide() {
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(2), comment: "spam" });
    const [path] = [...db.docs.keys()].filter((p) => p.startsWith("reviews/"));
    const reviewId = path.split("/")[1];
    db.docs.set(`hidden_reviews/${reviewId}`, db.docs.get(path));
    await svc.deleteReviewById(reviewId);
    return reviewId;
  }

  it("can't be replaced by posting again: 403 REVIEW_TAKEN_DOWN, nothing written", async () => {
    await postAndHide();
    await assert.rejects(
      svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(2), comment: "spam again" }),
      (err) => err.status === 403 && err.code === "REVIEW_TAKEN_DOWN",
    );
    assert.equal([...db.docs.keys()].filter((p) => p.startsWith("reviews/")).length, 0);
    assert.equal(stats().count, 0);
  });

  it("only blocks that author in that city", async () => {
    await postAndHide();
    const other = await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u2", ratings: ALL(7), comment: null });
    assert.equal(other.created, true);
    db.docs.set("cities/clovis-ca", { name: "Clovis" });
    db.docs.set("city_metrics/clovis-ca", { safetyScore: 5 });
    const elsewhere = await svc.upsertMyReviewForCity({ cityId: "clovis-ca", userId: "u1", ratings: ALL(7), comment: null });
    assert.equal(elsewhere.created, true);
  });

  it("is lifted once an admin deletes the hidden copy", async () => {
    const reviewId = await postAndHide();
    db.docs.delete(`hidden_reviews/${reviewId}`);
    const r = await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u1", ratings: ALL(6), comment: "fair" });
    assert.equal(r.created, true);
  });

  it("getMyReviewForCity says takenDown, and false otherwise", async () => {
    await postAndHide();
    const mine = await svc.getMyReviewForCity({ cityId: "fresno-ca", userId: "u1" });
    assert.deepEqual([mine.review, mine.takenDown], [null, true]);
    const none = await svc.getMyReviewForCity({ cityId: "fresno-ca", userId: "u2" });
    assert.deepEqual([none.review, none.takenDown], [null, false]);
    await svc.upsertMyReviewForCity({ cityId: "fresno-ca", userId: "u2", ratings: ALL(7), comment: null });
    const live = await svc.getMyReviewForCity({ cityId: "fresno-ca", userId: "u2" });
    assert.equal(live.takenDown, false);
    assert.ok(live.review);
  });
});
