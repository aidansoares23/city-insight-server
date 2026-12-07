const {
  SESSION_COOKIE,
  isBypassEnabled,
  resolveDevBypassUser,
  userFromSessionToken,
} = require("./authHelpers");

/**
 * Express middleware that optionally authenticates a request.
 * Sets `req.user` from a valid `ci_session` cookie, or `null` otherwise — never 401s.
 * Supports the same dev bypass as `requireAuth` for local development.
 */
function optionalAuth(req, res, next) {
  req.user = isBypassEnabled()
    ? resolveDevBypassUser(req)
    : userFromSessionToken(req.cookies?.[SESSION_COOKIE]);
  return next();
}

module.exports = { optionalAuth };
