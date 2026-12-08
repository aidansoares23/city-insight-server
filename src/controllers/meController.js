const meService = require("../services/meService");
const { ADMIN_EMAILS } = require("../config/env");
const { isAdminUser } = require("../lib/adminAccess");

/** GET /api/me — upserts the user from their session claims and returns `{ user, created }`. */
async function getMe(req, res) {
  const result = await meService.upsertMeFromAuthClaims(req.user);
  res.json({
    user: { id: result.sub, sub: result.sub, ...(result.user || {}) },
    created: result.created,
    isAdmin: isAdminUser(req.user, ADMIN_EMAILS),
  });
}

/** GET /api/me/reviews — the user's reviews; `limit` query param capped at 100. */
async function listMyReviews(req, res) {
  const rawLimit = Number(req.query.limit ?? 50);
  const limit = Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50, 100);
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

module.exports = {
  getMe,
  listMyReviews,
  deleteAccount,
  listMyFavorites,
  addFavorite,
  removeFavorite,
  updateProfile,
};
