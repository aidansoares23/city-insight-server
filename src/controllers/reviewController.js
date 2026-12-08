const {
  withIsoTimestamps,
  buildNextCursorFromDoc,
  parseCursorFromQuery,
} = require("../lib/firestore");
const {
  validateReviewBody,
  normalizeIncomingRatings,
  normalizeIncomingComment,
} = require("../lib/reviews");
const { badRequest, notFound } = require("../lib/errors");
const reviewService = require("../services/reviewService");
const reactionService = require("../services/reactionService");

// `req.params.slug` is already normalized and validated by router.param in cityRoutes.

const EMPTY_COUNTS = Object.freeze({ helpful: 0, agree: 0, disagree: 0 });

/** Shapes a Firestore review document into the public API response format with ISO timestamps. */
function toReview(docId, data, reactions = null) {
  return withIsoTimestamps({
    id: docId,
    cityId: data.cityId,
    ratings: data.ratings,
    comment: data.comment ?? null,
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

  const result = await reviewService.upsertMyReviewForCity({
    cityId: req.params.slug,
    userId: req.user.sub,
    ratings: normalizeIncomingRatings(req.body.ratings),
    comment: normalizeIncomingComment(req.body.comment),
  });

  res.status(result.created ? 201 : 200).json({
    ok: true,
    created: result.created,
    review: result.review ? toMyReview(result.reviewId, result.review) : null,
  });
}

/** GET /api/cities/:slug/reviews — paginated; `pageSize` (1–50) plus cursor params. */
async function listReviewsForCity(req, res) {
  const rawPageSize = parseInt(req.query.pageSize || "10", 10);
  const pageSize = Math.max(1, Math.min(Number.isFinite(rawPageSize) ? rawPageSize : 10, 50));

  const docs = await reviewService.listReviewsForCity({
    cityId: req.params.slug,
    pageSize,
    cursor: parseCursorFromQuery(req.query),
  });

  const reviewIds = docs.map((doc) => doc.id);
  const [countsMap, myReactionsMap] = await Promise.all([
    reactionService.getReactionCountsForReviews(reviewIds),
    req.user
      ? reactionService.getMyReactionsForReviews({ userId: req.user.sub, reviewIds })
      : new Map(),
  ]);

  const reviews = docs.map((doc) => ({
    ...toReview(doc.id, doc.data(), countsMap.get(doc.id) ?? EMPTY_COUNTS),
    myReaction: myReactionsMap.get(doc.id) ?? null,
  }));

  const nextCursor = docs.length ? buildNextCursorFromDoc(docs[docs.length - 1]) : null;
  res.json({ reviews, pageSize, nextCursor });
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

/** GET /api/cities/:slug/reviews/me — the caller's review, or `{ review: null }`. */
async function getMyReviewForCity(req, res) {
  const { reviewId, review } = await reviewService.getMyReviewForCity({
    cityId: req.params.slug,
    userId: req.user.sub,
  });
  res.json({ review: review ? toMyReview(reviewId, review) : null });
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
