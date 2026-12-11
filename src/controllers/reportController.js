const reportService = require("../services/reportService");

/**
 * POST /api/cities/:slug/reviews/:reviewId/report
 * Body: `{ reason, note? }`. 400 bad reason · 404 review missing / other city · 403 own review.
 */
async function reportReview(req, res) {
  await reportService.reportReview({
    userId: req.user.sub,
    reviewId: String(req.params.reviewId).trim(),
    cityId: req.params.slug,
    reason: req.body?.reason,
    note: req.body?.note,
  });
  res.json({ ok: true, reported: true });
}

module.exports = { reportReview };
