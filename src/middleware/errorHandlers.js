const { NODE_ENV } = require("../config/env");
const { AppError } = require("../lib/errors");
const { recordServerError } = require("../services/admin/errorLog");

/** Express middleware that returns a `404 NOT_FOUND` JSON response for unmatched routes. */
function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: "NOT_FOUND",
      message: `Route not found: ${req.method} ${req.originalUrl}`,
      ...(req.id ? { requestId: req.id } : {}),
    },
  });
}

/** Picks a valid HTTP error status from an error, defaulting to 500. */
function statusOf(err) {
  // body-parser and http-errors use `status`/`statusCode`; AppError uses `status`.
  const status = Number(err?.status ?? err?.statusCode);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

/**
 * Express error-handling middleware (4-arg signature).
 * Returns `{ error: { code, message, details? } }`.
 *
 * 5xx messages are replaced with a generic one in production so internal
 * details (Firestore errors, missing env vars, SDK messages) never reach clients.
 * 4xx errors are expected traffic and are not logged as errors.
 */
// Express recognises an error handler by its four parameters, so `next` must stay.
function errorHandler(err, req, res, next) {
  const status = statusOf(err);
  const isServerError = status >= 500;
  const isProd = NODE_ENV === "production";
  // AppErrors are written by us, so their code and message are safe to return.
  // Anything else that is a 5xx is an unexpected failure and stays opaque in prod.
  const trusted = err instanceof AppError || !isServerError;

  const code =
    trusted && typeof err?.code === "string" && err.code.trim()
      ? err.code
      : isServerError
        ? "INTERNAL"
        : "ERROR";

  const rawMessage = typeof err?.message === "string" ? err.message.trim() : "";
  const message =
    isServerError && isProd && !trusted
      ? "Internal server error"
      : rawMessage || (isServerError ? "Internal server error" : "Request failed");

  if (isServerError) {
    const where = `${req.method} ${String(req.originalUrl || "").split("?")[0]}`;
    console.error(
      `[error] ${where} → ${status} ${code} id=${req.id ?? "-"} user=${req.user?.sub ?? "-"}:`,
      rawMessage,
      isProd ? "" : err?.stack,
    );
    recordServerError({
      method: req.method,
      path: req.originalUrl,
      status,
      code,
      message: rawMessage,
      requestId: req.id,
      userId: req.user?.sub,
    });
  }

  if (res.headersSent) return;

  const payload = { error: { code, message } };
  // Quoting this id lets support find the exact request in the logs.
  if (req.id) payload.error.requestId = req.id;
  if (!isServerError && err?.details && typeof err.details === "object") {
    payload.error.details = err.details;
  }
  res.status(status).json(payload);
}

module.exports = { notFoundHandler, errorHandler };
