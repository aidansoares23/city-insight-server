const { isSuspended } = require("../services/admin/suspension");
const { sendError } = require("../lib/errors");

/** Express middleware (after requireAuth): 403 ACCOUNT_SUSPENDED for suspended users. */
async function rejectSuspended(req, res, next) {
  if (await isSuspended(req.user?.sub)) {
    return sendError(res, 403, "ACCOUNT_SUSPENDED", "This account can't post or use Ask right now.");
  }
  return next();
}

module.exports = { rejectSuspended };
