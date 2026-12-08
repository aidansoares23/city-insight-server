const { ADMIN_EMAILS } = require("../config/env");
const { isAdminUser } = require("../lib/adminAccess");
const { requireAuth } = require("./requireAuth");
const { sendError } = require("../lib/errors");

/** Signed-in users on the ADMIN_EMAILS allowlist only; everyone else gets 403. */
function adminOnly(req, res, next) {
  if (isAdminUser(req.user, ADMIN_EMAILS)) return next();
  return sendError(res, 403, "FORBIDDEN", "Admins only.");
}

/** Route guard: requireAuth (session + CSRF), then the allowlist check. */
const requireAdmin = [requireAuth, adminOnly];

module.exports = { requireAdmin, adminOnly };
