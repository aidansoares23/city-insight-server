const feedbackService = require("../services/feedbackService");

/** POST /api/feedback: { message, page?, contact?, kind?, impact?, steps?, device? } -> 201 { ok: true } */
async function submitFeedback(req, res) {
  const { message, page, contact, kind, impact, steps, device } = req.body || {};
  await feedbackService.submitFeedback({
    message,
    page,
    contact,
    details: { kind, impact, steps, device },
    signedIn: Boolean(req.user?.sub),
  });
  res.status(201).json({ ok: true });
}

module.exports = { submitFeedback };
