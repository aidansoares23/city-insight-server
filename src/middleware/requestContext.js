const { randomUUID } = require("node:crypto");

/** An inbound X-Request-Id is reused only if it looks like an id (no spaces, quotes or control chars). */
const INBOUND_ID = /^[A-Za-z0-9._:-]{8,64}$/;

/** Paths that are polled constantly and would drown the log. */
const QUIET_PATHS = new Set(["/health", "/api/health"]);

/**
 * Gives every request an id: `req.id`, echoed in the `X-Request-Id` response header,
 * included in error bodies and error records, and on the request's log line. A user
 * who quotes it lets you find that exact request in the logs.
 */
function requestId(req, res, next) {
  const inbound = String(req.get?.("x-request-id") || "");
  req.id = INBOUND_ID.test(inbound) ? inbound : randomUUID();
  res.set("X-Request-Id", req.id);
  next();
}

/**
 * One JSON log line per finished request: id, method, path (no query string, which
 * can carry user input), status, duration and the signed-in user, if any.
 * `write` is injectable for tests.
 */
function accessLog({ enabled = true, write = (line) => console.log(line) } = {}) {
  return function logRequest(req, res, next) {
    if (!enabled) return next();
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      const path = String(req.originalUrl || req.url || "").split("?")[0];
      if (QUIET_PATHS.has(path)) return;
      write(
        JSON.stringify({
          t: "req",
          id: req.id ?? null,
          method: req.method,
          path,
          status: res.statusCode,
          ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
          user: req.user?.sub ?? null,
        }),
      );
    });
    next();
  };
}

module.exports = { requestId, accessLog, INBOUND_ID };
