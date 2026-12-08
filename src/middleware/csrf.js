const { sendError } = require("../lib/errors");
/**
 * CSRF-lite: state-changing requests must carry `X-Requested-With: XMLHttpRequest`.
 * Browsers can't add custom headers to a plain cross-site form post, and a
 * cross-origin fetch that adds one triggers a CORS preflight that our allowlist
 * rejects. The client sets this header on every axios request.
 */

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Returns true when the request is safe from the CSRF-lite point of view. */
function passesCsrfLite(req) {
  const method = String(req.method || "").toUpperCase();
  if (!STATE_CHANGING.has(method)) return true;
  return req.get("x-requested-with") === "XMLHttpRequest";
}

/** Writes the standard 403 CSRF response. */
function sendCsrfError(res) {
  return sendError(res, 403, "CSRF", "Missing CSRF header");
}

/** Express middleware form, for routes that don't go through requireAuth (login/logout). */
function requireCsrfHeader(req, res, next) {
  if (!passesCsrfLite(req)) return sendCsrfError(res);
  return next();
}

module.exports = { passesCsrfLite, sendCsrfError, requireCsrfHeader };
