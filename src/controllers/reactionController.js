const reactionService = require("../services/reactionService");
const { badRequest } = require("../lib/errors");

const VALID_TYPES = ["helpful", "agree", "disagree"];

/**
 * PUT /api/cities/:slug/reviews/:reviewId/reactions/:type
 * Creates or replaces the user's reaction on a review.
 * 400 bad type · 404 review missing / other city · 403 own review (from the service).
 */
async function upsertReaction(req, res) {
  const cityId = req.params.slug;
  const reviewId = String(req.params.reviewId).trim();
  const type = String(req.params.type).trim().toLowerCase();

  if (!VALID_TYPES.includes(type)) {
    throw badRequest(`type must be one of: ${VALID_TYPES.join(", ")}`, "VALIDATION_ERROR");
  }

  await reactionService.upsertReaction({ userId: req.user.sub, reviewId, cityId, type });
  res.json({ ok: true, reaction: { type, reviewId } });
}

/**
 * DELETE /api/cities/:slug/reviews/:reviewId/reactions
 * Removes the user's reaction. Always 200 (idempotent).
 */
async function deleteReaction(req, res) {
  const reviewId = String(req.params.reviewId).trim();
  await reactionService.deleteReaction({ userId: req.user.sub, reviewId });
  res.json({ ok: true, deleted: true });
}

module.exports = { upsertReaction, deleteReaction };
