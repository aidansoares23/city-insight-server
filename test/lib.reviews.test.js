// test/lib.reviews.test.js
const test = require("node:test");
const { describe, it } = test;
const assert = require("node:assert/strict");

process.env.REVIEW_ID_SALT = "test-review-salt";

const {
  makeReviewId,
  validateReviewBody,
  blockedReviewFields,
  normalizeIncomingRatings,
} = require("../src/lib/reviews");

const VALID_RATINGS = { safety: 7, affordability: 5, walkability: 4, cleanliness: 8, overall: 6 };

// ─── makeReviewId ─────────────────────────────────────────────────────────────

test("makeReviewId: is deterministic", () => {
  assert.equal(makeReviewId("user1", "city-a"), makeReviewId("user1", "city-a"));
});

test("makeReviewId: different inputs produce different IDs", () => {
  assert.notEqual(makeReviewId("user1", "city-a"), makeReviewId("user2", "city-a"));
  assert.notEqual(makeReviewId("user1", "city-a"), makeReviewId("user1", "city-b"));
});

test("makeReviewId: returns 32-character hex string", () => {
  const id = makeReviewId("user1", "city-a");
  assert.equal(id.length, 32);
  assert.match(id, /^[0-9a-f]{32}$/);
});

// ─── validateReviewBody ───────────────────────────────────────────────────────

test("validateReviewBody: valid body passes", () => {
  const result = validateReviewBody({ ratings: VALID_RATINGS });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test("validateReviewBody: valid body with comment passes", () => {
  const result = validateReviewBody({ ratings: VALID_RATINGS, comment: "Great city!" });
  assert.equal(result.ok, true);
});

test("validateReviewBody: null comment is allowed", () => {
  const result = validateReviewBody({ ratings: VALID_RATINGS, comment: null });
  assert.equal(result.ok, true);
});

test("validateReviewBody: rating out of range (0) fails", () => {
  const result = validateReviewBody({ ratings: { ...VALID_RATINGS, safety: 0 } });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("safety")));
});

test("validateReviewBody: rating out of range (11) fails", () => {
  const result = validateReviewBody({ ratings: { ...VALID_RATINGS, affordability: 11 } });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("affordability")));
});

test("validateReviewBody: non-integer rating fails", () => {
  const result = validateReviewBody({ ratings: { ...VALID_RATINGS, walkability: 5.5 } });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("walkability")));
});

test("validateReviewBody: string rating fails", () => {
  const result = validateReviewBody({ ratings: { ...VALID_RATINGS, overall: "7" } });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("overall")));
});

test("validateReviewBody: missing rating key fails", () => {
  const { safety: _omit, ...withoutSafety } = VALID_RATINGS;
  const result = validateReviewBody({ ratings: withoutSafety });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("safety")));
});

test("validateReviewBody: comment over max length fails", () => {
  const result = validateReviewBody({ ratings: VALID_RATINGS, comment: "x".repeat(801) });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("comment")));
});

test("validateReviewBody: non-string comment fails", () => {
  const result = validateReviewBody({ ratings: VALID_RATINGS, comment: 42 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("comment")));
});

test("validateReviewBody: non-object body fails", () => {
  const result = validateReviewBody(null);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
});

// ─── normalizeIncomingRatings ────────────────────────────────────────────────

test("normalizeIncomingRatings: preserves valid integer ratings", () => {
  const result = normalizeIncomingRatings(VALID_RATINGS);
  assert.deepEqual(result, VALID_RATINGS);
});

test("normalizeIncomingRatings: rounds float to nearest integer", () => {
  const result = normalizeIncomingRatings({ ...VALID_RATINGS, safety: 6.7 });
  assert.equal(result.safety, 7);
});

test("normalizeIncomingRatings: missing keys default to 0", () => {
  const result = normalizeIncomingRatings({});
  for (const val of Object.values(result)) assert.equal(val, 0);
});

test("normalizeIncomingRatings: non-numeric values default to 0", () => {
  const result = normalizeIncomingRatings({ ...VALID_RATINGS, affordability: "abc" });
  assert.equal(result.affordability, 0);
});

// ─── normalizeIncomingComment ────────────────────────────────────────────────

test("normalizeIncomingComment: trims and returns non-empty string", () => {
  const { normalizeIncomingComment: norm } = require("../src/lib/reviews");
  assert.equal(norm("  hello  "), "hello");
  assert.equal(norm("Great!"), "Great!");
});

test("normalizeIncomingComment: returns null for empty/whitespace/null", () => {
  const { normalizeIncomingComment: norm } = require("../src/lib/reviews");
  assert.equal(norm(null), null);
  assert.equal(norm(""), null);
  assert.equal(norm("   "), null);
});

describe("review answers and connection", () => {
  const { validateReviewBody, normalizeIncomingAnswers, normalizeIncomingConnection } = require("../src/lib/reviews");
  const ratings = { safety: 5, affordability: 5, walkability: 5, cleanliness: 5, overall: 5 };

  it("accepts the optional answers and connection", () => {
    const r = validateReviewBody({
      ratings,
      answers: { surprise: "The fog", hiddenGem: "Bishop Peak at sunrise", goodFor: null },
      connection: { kind: "live", years: 6 },
    });
    assert.deepEqual(r.errors, []);
    assert.equal(validateReviewBody({ ratings, connection: { kind: "visited" } }).ok, true);
  });

  it("rejects unknown questions, long answers and bad connections", () => {
    const errs = (body) => validateReviewBody({ ratings, ...body }).errors;
    assert.match(errs({ answers: { favoriteColor: "x" } })[0], /not a known question/);
    assert.match(errs({ answers: { surprise: "x".repeat(301) } })[0], /<= 300/);
    assert.match(errs({ answers: { surprise: 4 } })[0], /string/);
    assert.match(errs({ answers: "hi" })[0], /object/);
    assert.match(errs({ connection: { kind: "owner" } })[0], /one of/);
    assert.match(errs({ connection: { kind: "live", years: 2.5 } })[0], /whole number/);
    assert.match(errs({ connection: { kind: "live", years: 200 } })[0], /whole number/);
    assert.match(errs({ connection: { kind: "visited", years: 2 } })[0], /only applies/);
  });

  it("normalizes: trims, drops empty answers, null when nothing is left", () => {
    assert.deepEqual(normalizeIncomingAnswers({ surprise: "  fog  ", hiddenGem: "   " }), { surprise: "fog" });
    assert.equal(normalizeIncomingAnswers({ surprise: " " }), null);
    assert.equal(normalizeIncomingAnswers(undefined), null);
    assert.deepEqual(normalizeIncomingConnection({ kind: "lived", years: 3 }), { kind: "lived", years: 3 });
    assert.deepEqual(normalizeIncomingConnection({ kind: "live" }), { kind: "live", years: null });
    assert.equal(normalizeIncomingConnection(null), null);
  });
});

describe("review tags and life stage", () => {
  const {
    validateReviewBody, normalizeIncomingTags, normalizeIncomingLifeStage, MAX_TAGS, TAG_KEYS,
  } = require("../src/lib/reviews");
  const errs = (body) => validateReviewBody({ ratings: VALID_RATINGS, ...body }).errors;

  it("accepts known tags and life stages, and leaves both optional", () => {
    assert.deepEqual(errs({ tags: ["carNeeded", "foggy"], lifeStage: "family" }), []);
    assert.deepEqual(errs({ tags: null, lifeStage: null }), []);
    assert.deepEqual(errs({}), []);
  });

  it("rejects unknown tags, too many tags, non-arrays and unknown life stages", () => {
    assert.match(errs({ tags: ["carNeeded", "dragons"] })[0], /unknown values: dragons/);
    assert.match(errs({ tags: TAG_KEYS.slice(0, MAX_TAGS + 1) })[0], /at most/);
    assert.match(errs({ tags: "carNeeded" })[0], /array/);
    assert.match(errs({ lifeStage: "wizard" })[0], /lifeStage must be one of/);
  });

  it("normalizes tags to the list's order without repeats", () => {
    assert.deepEqual(normalizeIncomingTags(["foggy", "carNeeded", "foggy"]), ["carNeeded", "foggy"]);
    assert.deepEqual(normalizeIncomingTags(undefined), []);
    assert.equal(normalizeIncomingLifeStage("retired"), "retired");
    assert.equal(normalizeIncomingLifeStage("x"), null);
  });
});

describe("blockedReviewFields", () => {
  it("names each free-text field with a blocked word", () => {
    const body = { comment: "full of wh0res", answers: { surprise: "fine", hiddenGem: "ask the kike at the deli" } };
    assert.deepEqual(blockedReviewFields(body), ["comment", "answers.hiddenGem"]);
  });

  it("returns nothing for clean text, everyday swearing or no text", () => {
    assert.deepEqual(blockedReviewFields({ comment: "the traffic is shit but the tacos are great" }), []);
    assert.deepEqual(blockedReviewFields({ comment: null, answers: null }), []);
  });
});
