const {
  SESSION_COOKIE,
  isBypassEnabled,
  isLocalDevRequest,
  resolveDevBypassUser,
  userFromSessionToken,
} = require("./authHelpers");
const { passesCsrfLite, sendCsrfError } = require("./csrf");
const { isSessionCurrent } = require("../services/sessionRevocation");
const { sendError } = require("../lib/errors");

/** Writes a 401 UNAUTHENTICATED response. */
function sendUnauthenticated(res, message) {
  return sendError(res, 401, "UNAUTHENTICATED", message);
}

/**
 * Express middleware that enforces authentication on a route.
 * In non-production with `DEV_AUTH_BYPASS=true`, allows localhost requests bearing an `x-dev-user` header.
 * Otherwise verifies the `ci_session` JWT cookie and enforces the CSRF-lite header on state-changing methods.
 * Then checks the session was not revoked (sign out everywhere, suspension, deleted account).
 * Populates `req.user` with `{ sub, email, name, picture, emailVerified, iat }` on success.
 */
async function requireAuth(req, res, next) {
  // Dev bypass applies only to requests that ask for it with x-dev-user; without the
  // header a request falls through to the session cookie, so real Google sign-in
  // still works locally alongside dev sign-in.
  if (isBypassEnabled() && req.header("x-dev-user")) {
    if (!isLocalDevRequest(req)) {
      return sendUnauthenticated(res, "Dev auth bypass only from localhost.");
    }
    const devUser = resolveDevBypassUser(req);
    if (!devUser) return sendUnauthenticated(res, "Missing/invalid x-dev-user");
    req.user = devUser;
    return next();
  }

  if (!passesCsrfLite(req)) return sendCsrfError(res);

  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return sendUnauthenticated(res, "Missing session");

  const user = userFromSessionToken(token);
  if (!user) return sendUnauthenticated(res, "Invalid/expired session");
  if (!(await isSessionCurrent(user))) {
    return sendUnauthenticated(res, "This session has ended. Please sign in again.");
  }

  req.user = user;
  return next();
}

module.exports = { requireAuth };
