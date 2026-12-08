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

module.exports = {
  AppError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  serviceUnavailable,
};
