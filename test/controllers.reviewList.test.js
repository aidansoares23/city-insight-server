const { setMock, fresh } = require("./helpers");
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

let listCalls;
let myReactionCalls;
let stored; // reviews the mocked service holds, newest first
const makeDoc = (id) => ({ id, data: () => ({ cityId: "fresno-ca", ratings: {}, comment: "nice", createdAt: null }) });
const doc = makeDoc("r1");

setMock("src/config/firebase", { db: {}, admin: { firestore: { Timestamp: { fromDate: (d) => d } } } });
setMock("src/services/reviewService", {
  async listReviewsForCity(args) { listCalls.push(args); return stored.slice(0, args.pageSize); },
});
setMock("src/services/reactionService", {
  async getReactionCountsForReviews() { return new Map([["r1", { helpful: 2, agree: 0, disagree: 0 }]]); },
  async getMyReactionsForReviews(args) { myReactionCalls.push(args); return new Map([["r1", "helpful"]]); },
});
const { invalidateReviewLists } = fresh("src/services/reviewListCache.js");
const { listReviewsForCity } = fresh("src/controllers/reviewController.js");

function call(query = {}, user = null) {
  let body;
  return listReviewsForCity({ params: { slug: "fresno-ca" }, query, user }, { json: (b) => (body = b) }).then(() => body);
}

beforeEach(() => {
  listCalls = [];
  myReactionCalls = [];
  stored = [doc];
  invalidateReviewLists();
});

describe("GET /api/cities/:slug/reviews caching", () => {
  it("serves the first page from memory after one read", async () => {
    await call();
    const body = await call();
    assert.equal(listCalls.length, 1);
    assert.deepEqual(body.reviews[0].reactions, { helpful: 2, agree: 0, disagree: 0 });
    assert.equal(body.reviews[0].myReaction, null);
  });

  it("adds the viewer's own reaction without caching it", async () => {
    await call();
    const mine = await call({}, { sub: "u1" });
    const anon = await call();
    assert.equal(listCalls.length, 1);
    assert.equal(myReactionCalls.length, 1);
    assert.equal(mine.reviews[0].myReaction, "helpful");
    assert.equal(anon.reviews[0].myReaction, null);
  });

  it("reads again after a write invalidates, and never caches later pages", async () => {
    await call();
    invalidateReviewLists();
    await call();
    await call({ cursorId: "r1", cursorCreatedAt: "2026-01-01T00:00:00Z" });
    await call({ cursorId: "r1", cursorCreatedAt: "2026-01-01T00:00:00Z" });
    assert.equal(listCalls.length, 4);
  });

  it("a write to another city keeps this city's page cached", async () => {
    await call();
    invalidateReviewLists("chico-ca");
    await call();
    assert.equal(listCalls.length, 1);
    invalidateReviewLists("fresno-ca");
    await call();
    assert.equal(listCalls.length, 2);
  });

  it("looks up the viewer's reactions for this city", async () => {
    await call({}, { sub: "u1" });
    assert.deepEqual(myReactionCalls[0], { userId: "u1", cityId: "fresno-ca", reviewIds: ["r1"] });
  });
});

describe("GET /api/cities/:slug/reviews nextCursor", () => {
  it("is null when every review fits on the page", async () => {
    stored = ["r1", "r2", "r3", "r4"].map(makeDoc);
    const body = await call();
    assert.equal(body.reviews.length, 4);
    assert.equal(body.nextCursor, null);
  });

  it("is null when the reviews exactly fill the page", async () => {
    stored = ["r1", "r2"].map(makeDoc);
    const body = await call({ pageSize: "2" });
    assert.equal(body.reviews.length, 2);
    assert.equal(body.nextCursor, null);
  });

  it("points at the last review shown when more exist", async () => {
    stored = ["r1", "r2", "r3"].map(makeDoc);
    const body = await call({ pageSize: "2" });
    assert.deepEqual(body.reviews.map((r) => r.id), ["r1", "r2"]);
    assert.equal(body.nextCursor?.id, "r2");
  });
});
