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
  // As in requireAuth: the bypass applies only when x-dev-user is sent; else the cookie decides.
  if (isBypassEnabled() && req.header("x-dev-user")) {
    req.user = resolveDevBypassUser(req);
    return next();
  }
  const user = userFromSessionToken(req.cookies?.[SESSION_COOKIE]);
  // A revoked session is treated as signed out, like an expired one.
  req.user = user && (await isSessionCurrent(user)) ? user : null;
  return next();
}

module.exports = { optionalAuth };
