const express = require("express");

const {
  listCities,
  getCityBySlug,
  getCityDetails,
  getCityAttractions,
  getCitySummary,
} = require("../controllers/cityController");
const {
  listReviewsForCity,
  getMyReviewForCity,
  createOrUpdateReviewForCity,
  deleteMyReviewForCity,
  getReviewByIdForCity,
} = require("../controllers/reviewController");
const { listQuestionsForCity, askQuestionForCity, answerQuestionForCity, reportQuestionPost } = require("../controllers/questionController");
const { getMonthlyClimate } = require("../controllers/climateController");
const { upsertReaction, deleteReaction } = require("../controllers/reactionController");
const { reportReview } = require("../controllers/reportController");
const { requireAuth } = require("../middleware/requireAuth");
const { optionalAuth } = require("../middleware/optionalAuth");
const { validateSlugParam } = require("../middleware/validateSlug");
const { summaryLimiter, reportLimiter, questionLimiter } = require("../middleware/rateLimiter");
const { rejectSuspended } = require("../middleware/rejectSuspended");
const { isDocId } = require("../lib/ids");
const { notFound } = require("../lib/errors");

const router = express.Router();

// Normalizes :slug and 404s malformed ones for every route below.
router.param("slug", validateSlugParam);
// A malformed review id can't exist: 404 instead of letting Firestore throw.
router.param("reviewId", (req, res, next, id) => (isDocId(id) ? next() : next(notFound("Review not found"))));
router.param("questionId", (req, res, next, id) => (isDocId(id) ? next() : next(notFound("Question not found"))));
router.param("answerId", (req, res, next, id) => (isDocId(id) ? next() : next(notFound("Answer not found"))));

// ── Cities ──────────────────────────────────────────────────────────────────
router.get("/", listCities);
// Static, before "/:slug" so "climate" isn't read as a city.
router.get("/climate/monthly", getMonthlyClimate);
router.get("/:slug", getCityBySlug);
router.get("/:slug/details", getCityDetails);
router.get("/:slug/attractions", getCityAttractions);
// Can trigger a paid AI generation on a cache miss, so it gets its own limit.
router.get("/:slug/summary", summaryLimiter, getCitySummary);

// ── Ask a local ─────────────────────────────────────────────────────────────
router.get("/:slug/questions", listQuestionsForCity);
router.post("/:slug/questions", questionLimiter, requireAuth, rejectSuspended, askQuestionForCity);
router.post("/:slug/questions/:questionId/answers", questionLimiter, requireAuth, rejectSuspended, answerQuestionForCity);
router.post("/:slug/questions/:questionId/report", reportLimiter, requireAuth, rejectSuspended, reportQuestionPost);
router.post("/:slug/questions/:questionId/answers/:answerId/report", reportLimiter, requireAuth, rejectSuspended, reportQuestionPost);

// ── Reviews (nested) ────────────────────────────────────────────────────────
// "/me" routes must come before "/:reviewId" or Express treats "me" as an id.
router.get("/:slug/reviews", optionalAuth, listReviewsForCity);
router.get("/:slug/reviews/me", requireAuth, getMyReviewForCity);
router.post("/:slug/reviews", requireAuth, rejectSuspended, createOrUpdateReviewForCity);
router.delete("/:slug/reviews/me", requireAuth, deleteMyReviewForCity);

// Reactions — also before "/:reviewId".
router.put("/:slug/reviews/:reviewId/reactions/:type", requireAuth, rejectSuspended, upsertReaction);
router.delete("/:slug/reviews/:reviewId/reactions", requireAuth, deleteReaction);
router.post("/:slug/reviews/:reviewId/report", reportLimiter, requireAuth, rejectSuspended, reportReview);

router.get("/:slug/reviews/:reviewId", getReviewByIdForCity);

module.exports = router;
