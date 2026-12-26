const adminService = require("../services/admin/adminService");
const { badRequest } = require("../lib/errors");

const { isDocId } = require("../lib/ids");
const { isValidSlug } = require("../lib/slugs");
const dataHistory = require("../services/admin/dataHistory");

function idParam(req, name) {
  const id = String(req.params[name] || "");
  if (!isDocId(id)) throw badRequest(`Invalid ${name}`, "BAD_ID");
  return id;
}

/**
 * `{ cityId, questionId, answerId }` from a request body for Ask a local moderation;
 * `answerId` null means the question itself. 400 on anything malformed.
 */
function postTarget(body) {
  const { cityId, questionId, answerId = null } = body ?? {};
  if (!isValidSlug(cityId)) throw badRequest("Invalid cityId", "BAD_ID");
  if (!isDocId(questionId)) throw badRequest("Invalid questionId", "BAD_ID");
  if (answerId !== null && !isDocId(answerId)) throw badRequest("Invalid answerId", "BAD_ID");
  return { cityId, questionId, answerId };
}

/** Data tools default to a dry run; only an explicit `dryRun: false` writes. */
const isDryRun = (body) => body?.dryRun !== false;

/** GET /api/admin/overview */
async function getOverview(_req, res) {
  res.json(await adminService.getOverview());
}

/** GET /api/admin/reviews?q=&cityId=&limit= */
async function listReviews(req, res) {
  const { q = "", cityId = "", limit } = req.query;
  res.json(await adminService.listReviews({ q: String(q).slice(0, 200), cityId: String(cityId).slice(0, 100), limit }));
}

/** POST /api/admin/reviews/:reviewId/hide */
async function hideReview(req, res) {
  res.json(await adminService.hideReview(idParam(req, "reviewId"), req.user));
}

/** POST /api/admin/reviews/:reviewId/unhide */
async function unhideReview(req, res) {
  res.json(await adminService.unhideReview(idParam(req, "reviewId"), req.user));
}

/** DELETE /api/admin/reviews/:reviewId */
async function deleteReview(req, res) {
  res.json(await adminService.deleteReview(idParam(req, "reviewId"), req.user));
}

/** GET /api/admin/reports — reported reviews, most reported first. */
async function listReports(req, res) {
  res.json(await adminService.listReports());
}

/** GET /api/admin/question-reports — reported Ask a local posts, most reported first. */
async function listQuestionReports(_req, res) {
  res.json(await adminService.listQuestionReports());
}

/** POST /api/admin/question-reports/remove, body `{ cityId, questionId, answerId? }`. */
async function removeQuestionPost(req, res) {
  res.json(await adminService.removeQuestionPost(postTarget(req.body), req.user));
}

/** POST /api/admin/question-reports/dismiss, body `{ cityId, questionId, answerId? }`. */
async function dismissQuestionReports(req, res) {
  res.json(await adminService.dismissQuestionReports(postTarget(req.body), req.user));
}

/** POST /api/admin/reports/:reviewId/dismiss — clear a review's reports, keep the review. */
async function dismissReports(req, res) {
  res.json(await adminService.dismissReports(idParam(req, "reviewId"), req.user));
}

/** POST /api/admin/data/livability  body { dryRun? } */
async function runLivability(req, res) {
  res.json(await adminService.runLivability({ dryRun: isDryRun(req.body) }, req.user));
}

/** POST /api/admin/data/reload — drop this server's cached city data. */
async function reloadData(req, res) {
  res.json(await adminService.reloadData(req.user));
}

/** POST /api/admin/data/resync  body { source: "census"|"fbi", cityId, dryRun? } */
async function resyncCity(req, res) {
  const { source, cityId } = req.body || {};
  res.json(await adminService.resyncCity({ source, cityId, dryRun: isDryRun(req.body) }, req.user));
}

/** POST /api/admin/data/summary  body { cityId } */
async function regenerateSummary(req, res) {
  res.json(await adminService.regenerateSummary({ cityId: req.body?.cityId }, req.user));
}

/** GET /api/admin/settings/ai */
async function getAiSettings(_req, res) {
  res.json(await adminService.getAiSettingsForAdmin());
}

/** PUT /api/admin/settings/ai  body { ask?: boolean, summaries?: boolean } */
async function setAiSettings(req, res) {
  const { ask, summaries } = req.body || {};
  const patch = Object.fromEntries(Object.entries({ ask, summaries }).filter(([, v]) => v !== undefined));
  res.json(await adminService.setAiSettings(patch, req.user));
}

/** POST /api/admin/data/attractions  body { cityId } */
async function refreshAttractions(req, res) {
  res.json(await adminService.refreshAttractions({ cityId: req.body?.cityId }, req.user));
}

/** GET /api/admin/data/runs — the last sync runs and what each changed. */
async function listDataRuns(_req, res) {
  res.json({ runs: await dataHistory.listDataRuns() });
}

/** GET /api/admin/data/history/:slug — one city's recent data history. */
async function getCityHistory(req, res) {
  res.json(await dataHistory.getCityHistory(req.params.slug));
}

/** GET /api/admin/users */
async function listUsers(_req, res) {
  res.json(await adminService.listUsers());
}

/** POST /api/admin/users/:uid/quota-reset */
async function resetAskQuota(req, res) {
  res.json(await adminService.resetAskQuota(idParam(req, "uid"), req.user));
}

/** POST /api/admin/users/:uid/suspend  body { suspended: boolean } */
async function setSuspended(req, res) {
  if (typeof req.body?.suspended !== "boolean") throw badRequest("suspended must be true or false");
  res.json(await adminService.setSuspended(idParam(req, "uid"), req.body.suspended, req.user));
}

module.exports = {
  reloadData,
  getOverview,
  listReviews,
  hideReview,
  unhideReview,
  deleteReview,
  listReports,
  dismissReports,
  listQuestionReports,
  removeQuestionPost,
  dismissQuestionReports,
  runLivability,
  resyncCity,
  regenerateSummary,
  getAiSettings,
  setAiSettings,
  refreshAttractions,
  listDataRuns,
  getCityHistory,
  listUsers,
  resetAskQuota,
  setSuspended,
};
