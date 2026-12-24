const {
  withIsoTimestamps,
  buildNextCursorFromDoc,
  parseCursorFromQuery,
} = require("../lib/firestore");
const {
  validateReviewBody,
  blockedReviewFields,
  normalizeIncomingRatings,
  normalizeIncomingComment,
  normalizeIncomingAnswers,
  normalizeIncomingConnection,
  normalizeIncomingTags,
  normalizeIncomingLifeStage,
} = require("../lib/reviews");
const { badRequest, notFound } = require("../lib/errors");
const { BLOCKED_TEXT_MESSAGE } = require("../lib/textFilter");
const reviewService = require("../services/reviewService");
const reactionService = require("../services/reactionService");
const { reviewListCache } = require("../services/reviewListCache");
const { parseLimit } = require("../lib/numbers");

// `req.params.slug` is already normalized and validated by router.param in cityRoutes.

const EMPTY_COUNTS = Object.freeze({ helpful: 0, agree: 0, disagree: 0 });

/** Shapes a Firestore review document into the public API response format with ISO timestamps. */
function toReview(docId, data, reactions = null) {
  return withIsoTimestamps({
    id: docId,
    cityId: data.cityId,
    ratings: data.ratings,
    comment: data.comment ?? null,
    answers: data.answers ?? null,
    connection: data.connection ?? null,
    tags: data.tags ?? [],
    lifeStage: data.lifeStage ?? null,
    isEdited: data.isEdited ?? false,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    reactions: reactions ?? { ...EMPTY_COUNTS },
  });
}

/** Extends `toReview` with `userId`, for responses about the caller's own review. */
function toMyReview(docId, data) {
  return { ...toReview(docId, data), userId: data.userId };
}

/** POST /api/cities/:slug/reviews — upserts the caller's review; 201 on create, 200 on update. */
async function createOrUpdateReviewForCity(req, res) {
  const { ok, errors } = validateReviewBody(req.body);
  if (!ok) throw badRequest("Invalid review payload", "VALIDATION_ERROR", { errors });
  const blocked = blockedReviewFields(req.body);
  if (blocked.length) throw badRequest(BLOCKED_TEXT_MESSAGE, "TEXT_NOT_ALLOWED", { fields: blocked });

  const result = await reviewService.upsertMyReviewForCity({
    cityId: req.params.slug,
    userId: req.user.sub,
    ratings: normalizeIncomingRatings(req.body.ratings),
    comment: normalizeIncomingComment(req.body.comment),
    answers: normalizeIncomingAnswers(req.body.answers),
    connection: normalizeIncomingConnection(req.body.connection),
    tags: normalizeIncomingTags(req.body.tags),
    lifeStage: normalizeIncomingLifeStage(req.body.lifeStage),
  });

  res.status(result.created ? 201 : 200).json({
    ok: true,
    created: result.created,
    review: result.review ? toMyReview(result.reviewId, result.review) : null,
  });
}

/**
 * One page of a city's reviews with reaction counts: the same for every viewer.
 * Reads one review past the page so `nextCursor` is set only when another page exists
 * (otherwise a city with 4 reviews would offer "Show more" that loads nothing).
 */
async function loadReviewPage({ cityId, pageSize, cursor }) {
  const fetched = await reviewService.listReviewsForCity({ cityId, pageSize: pageSize + 1, cursor });
  const docs = fetched.slice(0, pageSize);
  const hasMore = fetched.length > pageSize;
  const countsMap = await reactionService.getReactionCountsForReviews(docs.map((doc) => doc.id));
  return {
    reviews: docs.map((doc) => toReview(doc.id, doc.data(), countsMap.get(doc.id) ?? EMPTY_COUNTS)),
    nextCursor: hasMore ? buildNextCursorFromDoc(docs[docs.length - 1]) : null,
  };
}

/** GET /api/cities/:slug/reviews — paginated; `pageSize` (1–50) plus cursor params. */
async function listReviewsForCity(req, res) {
  const cityId = req.params.slug;
  const pageSize = parseLimit(req.query.pageSize, { def: 10, max: 50 });
  const cursor = parseCursorFromQuery(req.query);

  // The first page is what every city visit loads, so it's served from memory.
  const page = cursor
    ? await loadReviewPage({ cityId, pageSize, cursor })
    : await reviewListCache.getOrLoad(`${cityId}:${pageSize}`, () => loadReviewPage({ cityId, pageSize, cursor }));

  const myReactionsMap = req.user
    ? await reactionService.getMyReactionsForReviews({
        userId: req.user.sub,
        cityId,
        reviewIds: page.reviews.map((r) => r.id),
      })
    : new Map();

  const reviews = page.reviews.map((review) => ({ ...review, myReaction: myReactionsMap.get(review.id) ?? null }));
  res.json({ reviews, pageSize, nextCursor: page.nextCursor });
}

/** GET /api/cities/:slug/reviews/:reviewId — 404 if missing or from another city. */
async function getReviewByIdForCity(req, res) {
  const reviewDoc = await reviewService.getReviewByIdForCity({
    cityId: req.params.slug,
    reviewId: String(req.params.reviewId).trim(),
  });
  if (!reviewDoc) throw notFound("Review not found for this city");

  res.json({ review: toReview(reviewDoc.id, reviewDoc.data) });
}

/**
 * GET /api/cities/:slug/reviews/me — the caller's review, or `{ review: null }`.
 * `takenDown: true` when a moderator hid their last one (they can't post a new one).
 */
async function getMyReviewForCity(req, res) {
  const { reviewId, review, takenDown } = await reviewService.getMyReviewForCity({
    cityId: req.params.slug,
    userId: req.user.sub,
  });
  res.json({ review: review ? toMyReview(reviewId, review) : null, takenDown: Boolean(takenDown) });
}

/** DELETE /api/cities/:slug/reviews/me */
async function deleteMyReviewForCity(req, res) {
  await reviewService.deleteMyReviewForCity({ cityId: req.params.slug, userId: req.user.sub });
  res.json({ ok: true, deleted: true });
}

module.exports = {
  createOrUpdateReviewForCity,
  listReviewsForCity,
  getReviewByIdForCity,
  getMyReviewForCity,
  deleteMyReviewForCity,
};
