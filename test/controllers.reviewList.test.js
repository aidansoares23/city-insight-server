const { setMock, fresh } = require("./helpers");
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

let listCalls;
let myReactionCalls;
const doc = { id: "r1", data: () => ({ cityId: "fresno-ca", ratings: {}, comment: "nice" }) };

setMock("src/config/firebase", { db: {}, admin: { firestore: { Timestamp: { fromDate: (d) => d } } } });
setMock("src/services/reviewService", {
  async listReviewsForCity(args) { listCalls.push(args); return [doc]; },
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
