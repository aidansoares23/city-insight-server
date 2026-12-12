const meService = require("../services/meService");
const personalService = require("../services/personalService");
const { listUserQuestions } = require("../services/questionService");
const { normalizeSlug, isValidSlug } = require("../lib/slugs");
const { badRequest } = require("../lib/errors");
const { ADMIN_EMAILS } = require("../config/env");
const { isAdminUser } = require("../lib/adminAccess");
const { parseLimit } = require("../lib/numbers");

/** The user fields the client needs; internal ones (who suspended them, the session cutoff) stay server-side. */
const PUBLIC_USER_FIELDS = [
  "uid", "email", "displayName", "displayNameCustomized", "picture", "emailVerified",
  "suspended", "livabilityWeights", "homeCity", "interests", "unreadAnswers", "createdAt", "updatedAt",
];
function publicUser(user) {
  return Object.fromEntries(PUBLIC_USER_FIELDS.filter((k) => user?.[k] !== undefined).map((k) => [k, user[k]]));
}

/** GET /api/me — upserts the user from their session claims and returns `{ user, created }`. */
async function getMe(req, res) {
  const result = await meService.upsertMeFromAuthClaims(req.user);
  res.json({
    user: { id: result.sub, sub: result.sub, ...publicUser(result.user) },
    created: result.created,
    isAdmin: isAdminUser(req.user, ADMIN_EMAILS),
  });
}

/** GET /api/me/reviews — the user's reviews; `limit` query param capped at 100. */
async function listMyReviews(req, res) {
  const limit = parseLimit(req.query.limit, { def: 50, max: 100 });
  const reviews = await meService.listMyReviews({ userId: req.user.sub, limit });
  res.json({ reviews });
}

/** DELETE /api/me — permanently deletes the account and everything it wrote. */
async function deleteAccount(req, res) {
  await meService.deleteAccount({ userId: req.user.sub });
  res.json({ ok: true, deleted: true });
}

/** GET /api/me/favorites */
async function listMyFavorites(req, res) {
  const favorites = await meService.listMyFavorites({ userId: req.user.sub });
  res.json({ favorites });
}

/** GET /api/me/favorites/:slug — { favorited } for one city. */
async function getFavorite(req, res) {
  res.json(await meService.isFavorite({ userId: req.user.sub, citySlug: req.params.slug }));
}

/** PUT /api/me/favorites/:slug (idempotent) */
async function addFavorite(req, res) {
  const favorite = await meService.addFavorite({ userId: req.user.sub, citySlug: req.params.slug });
  res.json({ ok: true, favorite });
}

/** DELETE /api/me/favorites/:slug (idempotent) */
async function removeFavorite(req, res) {
  await meService.removeFavorite({ userId: req.user.sub, citySlug: req.params.slug });
  res.json({ ok: true, deleted: true });
}

/** PATCH /api/me — updates the display name. */
async function updateProfile(req, res) {
  const userId = req.user.sub;
  const result = await meService.updateProfile({ userId, displayName: req.body?.displayName });
  res.json({ ok: true, user: { id: userId, sub: userId, ...result.user } });
}

/** PUT /api/me/livability-weights — { weights: {reviews, safety, affordability, air} | null } */
async function setLivabilityWeights(req, res) {
  const weights = await meService.setLivabilityWeights({ userId: req.user.sub, weights: req.body?.weights ?? null });
  res.json({ ok: true, livabilityWeights: weights });
}

/** PUT /api/me/home-city — { slug | null } */
async function setHomeCity(req, res) {
  const raw = req.body?.slug;
  const slug = raw == null || raw === "" ? null : normalizeSlug(raw);
  if (slug != null && (typeof raw !== "string" || !isValidSlug(slug))) throw badRequest("Invalid city", "VALIDATION_ERROR");
  res.json({ ok: true, homeCity: await personalService.setHomeCity({ userId: req.user.sub, slug }) });
}

/** PUT /api/me/interests — { interests: string[] } */
async function setInterests(req, res) {
  res.json({ ok: true, interests: await personalService.setInterests({ userId: req.user.sub, interests: req.body?.interests }) });
}

/** GET /api/me/questions — `{ asked, answered }` across every city. */
async function listMyQuestions(req, res) {
  res.json(await listUserQuestions(req.user.sub));
}

/** POST /api/me/questions/seen — clears the new-answers marker. */
async function markAnswersSeen(req, res) {
  await personalService.markAnswersSeen({ userId: req.user.sub });
  res.json({ ok: true });
}

module.exports = {
  setHomeCity,
  setInterests,
  listMyQuestions,
  markAnswersSeen,
  setLivabilityWeights,
  getMe,
  listMyReviews,
  deleteAccount,
  listMyFavorites,
  getFavorite,
  addFavorite,
  removeFavorite,
  updateProfile,
};
