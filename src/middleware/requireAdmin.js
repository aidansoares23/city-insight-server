const { ADMIN_EMAILS } = require("../config/env");
const { isAdminUser } = require("../lib/adminAccess");
const { requireAuth } = require("./requireAuth");

/** Signed-in users on the ADMIN_EMAILS allowlist only; everyone else gets 403. */
function adminOnly(req, res, next) {
  if (isAdminUser(req.user, ADMIN_EMAILS)) return next();
  return res.status(403).json({ error: { code: "FORBIDDEN", message: "Admins only." } });
}

/** Route guard: requireAuth (session + CSRF), then the allowlist check. */
const requireAdmin = [requireAuth, adminOnly];

module.exports = { requireAdmin, adminOnly };
