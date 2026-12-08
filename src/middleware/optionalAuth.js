const {
  SESSION_COOKIE,
  isBypassEnabled,
  resolveDevBypassUser,
  userFromSessionToken,
} = require("./authHelpers");
const { isSessionCurrent } = require("../services/sessionRevocation");

/**
 * Express middleware that optionally authenticates a request.
 * Sets `req.user` from a valid `ci_session` cookie, or `null` otherwise — never 401s.
 * Supports the same dev bypass as `requireAuth` for local development.
 */
async function optionalAuth(req, res, next) {
  if (isBypassEnabled()) {
    req.user = resolveDevBypassUser(req);
    return next();
  }
  const user = userFromSessionToken(req.cookies?.[SESSION_COOKIE]);
  // A revoked session is treated as signed out, like an expired one.
  req.user = user && (await isSessionCurrent(user)) ? user : null;
  return next();
}

module.exports = { optionalAuth };
