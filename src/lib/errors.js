/**
 * Application-level error with an HTTP `status` code and a machine-readable `code` string.
 * Defaults to `500` / `"ERROR"` when not specified. Anything thrown from a route
 * handler ends up in `middleware/errorHandlers.js`, which turns it into
 * `{ error: { code, message, details? } }`.
 */
class AppError extends Error {
  constructor(message, { status = 500, code = "ERROR", details } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const badRequest = (message, code = "BAD_REQUEST", details) =>
  new AppError(message, { status: 400, code, details });

const unauthorized = (message, code = "UNAUTHENTICATED") =>
  new AppError(message, { status: 401, code });

const forbidden = (message, code = "FORBIDDEN") =>
  new AppError(message, { status: 403, code });

const notFound = (message = "Not found", code = "NOT_FOUND") =>
  new AppError(message, { status: 404, code });

const serviceUnavailable = (message, code = "UNAVAILABLE") =>
  new AppError(message, { status: 503, code });

/**
 * Writes an error response from middleware that answers directly instead of calling
 * next(err): the same `{ error: { code, message, requestId } }` shape the central
 * error handler produces, so every error a client sees carries the request id.
 */
function sendError(res, status, code, message) {
  const requestId = res.req?.id;
  return res.status(status).json({ error: { code, message, ...(requestId ? { requestId } : {}) } });
}

module.exports = {
  sendError,
  AppError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  serviceUnavailable,
};
