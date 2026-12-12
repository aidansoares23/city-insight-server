const questionService = require("../services/questionService");
const { setPublicCache } = require("../lib/cacheHeaders");

// `req.params.slug` is already normalized and validated by router.param in cityRoutes.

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

module.exports = { listQuestionsForCity, askQuestionForCity, answerQuestionForCity };
