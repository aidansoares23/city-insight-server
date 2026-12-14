const questionService = require("../services/questionService");
const questionReportService = require("../services/questionReportService");
const { setPublicCache } = require("../lib/cacheHeaders");

// `req.params.slug`, `questionId` and `answerId` are already validated by router.param in cityRoutes.

/** GET /api/cities/:slug/questions: `{ questions }`, unanswered first. Same for everyone, so CDN-cached. */
async function listQuestionsForCity(req, res) {
  const questions = await questionService.listQuestions(req.params.slug);
  setPublicCache(res, "short");
  res.json({ questions });
}

/** POST /api/cities/:slug/questions, body `{ text }`: 201 with the new question. */
async function askQuestionForCity(req, res) {
  const question = await questionService.askQuestion({
    cityId: req.params.slug,
    userId: req.user.sub,
    text: req.body?.text,
  });
  res.status(201).json({ question });
}

/** POST /api/cities/:slug/questions/:questionId/answers, body `{ text, connection? }`: the updated question. */
async function answerQuestionForCity(req, res) {
  const question = await questionService.answerQuestion({
    cityId: req.params.slug,
    questionId: req.params.questionId,
    userId: req.user.sub,
    text: req.body?.text,
    connection: req.body?.connection,
  });
  res.json({ question });
}

/**
 * POST /api/cities/:slug/questions/:questionId/report and
 * POST /api/cities/:slug/questions/:questionId/answers/:answerId/report.
 * Body `{ reason, note? }`. 400 bad reason · 404 post gone · 403 own post.
 */
async function reportQuestionPost(req, res) {
  const { questionId, answerId = null } = req.params;
  await questionReportService.reportPost({
    userId: req.user.sub,
    cityId: req.params.slug,
    questionId,
    answerId,
    reason: req.body?.reason,
    note: req.body?.note,
  });
  res.json({ ok: true, reported: true });
}

module.exports = { listQuestionsForCity, askQuestionForCity, answerQuestionForCity, reportQuestionPost };
