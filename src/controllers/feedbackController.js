const feedbackService = require("../services/feedbackService");

/** POST /api/feedback: { message, page?, contact? } -> 201 { ok: true } */
async function submitFeedback(req, res) {
  const { message, page, contact } = req.body || {};
  await feedbackService.submitFeedback({ message, page, contact, userId: req.user?.sub ?? null });
  res.status(201).json({ ok: true });
}

module.exports = { submitFeedback };
