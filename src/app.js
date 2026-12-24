const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const { NODE_ENV, CLIENT_ORIGINS, TRUST_PROXY_HOPS } = require("./config/env");

const cityRoutes = require("./routes/cityRoutes");
const meRoutes = require("./routes/meRoutes");
const authRoutes = require("./routes/authRoutes");
const aiRoutes = require("./routes/aiRoutes");
const planRoutes = require("./routes/planRoutes");
const adminRoutes = require("./routes/adminRoutes");
const { getNorms } = require("./controllers/livabilityController");

const { notFoundHandler, errorHandler } = require("./middleware/errorHandlers");
const { requestId, accessLog } = require("./middleware/requestContext");
const { apiLimiter, authLimiter, aiLimiter, feedbackLimiter, clientErrorLimiter } = require("./middleware/rateLimiter");
const { warmCityListCache } = require("./services/cityService");
const { requireCsrfHeader } = require("./middleware/csrf");
const { optionalAuth } = require("./middleware/optionalAuth");
const { submitFeedback } = require("./controllers/feedbackController");
const { reportClientError } = require("./controllers/clientErrorController");

const app = express();
const startedAt = Date.now();

if (NODE_ENV === "production") {
  // Number of proxies between the client and us (Render's load balancer = 1).
  // Determines what req.ip is, and therefore what the rate limiters key on.
  app.set("trust proxy", TRUST_PROXY_HOPS);
}

// Every request gets an id (X-Request-Id) and, outside tests, one log line.
app.use(requestId);
app.use(accessLog({ enabled: NODE_ENV !== "test" }));

// This is a JSON API, so helmet's defaults (incl. a locked-down CSP) are enough.
app.use(helmet());
app.use(express.json({ limit: "100kb" }));
app.use(cookieParser());

app.use(
  cors({
    origin(origin, cb) {
      // No Origin header means same-origin (proxied by Vercel) or server-to-server —
      // neither is a cross-origin browser attack.
      if (!origin || CLIENT_ORIGINS.includes(origin)) return cb(null, true);
      return cb(Object.assign(new Error("Origin not allowed"), { status: 403, code: "CORS" }));
    },
    credentials: true,
  }),
);

// ── Health / wake-up ──────────────────────────────────────────────────────────
// The client pings this on load to learn when the server is reachable (after a
// deploy or restart). It is mounted twice: /health for Render's own
// health check, and /api/health because the browser can only reach the API
// through the Vercel `/api/*` rewrite. No database access and no rate limit,
// so it answers as soon as the process is listening.
function health(req, res) {
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    service: "city-insight-api",
    ts: new Date().toISOString(),
    uptimeS: Math.round((Date.now() - startedAt) / 1000),
  });
}
app.get("/health", health);
app.get("/api/health", health);

// ── Rate limits (most specific first) ────────────────────────────────────────
app.use("/api/auth/login", authLimiter);
app.use("/api/ai", aiLimiter);
app.use("/api/feedback", feedbackLimiter);
app.use("/api/client-errors", clientErrorLimiter);
app.use("/api", apiLimiter);

// ── Routes ───────────────────────────────────────────────────────────────────
app.use("/api/auth", authRoutes);
app.use("/api/cities", cityRoutes);
app.use("/api/me", meRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/plans", planRoutes);
app.use("/api/admin", adminRoutes);
app.get("/api/livability/norms", getNorms);
app.post("/api/feedback", requireCsrfHeader, optionalAuth, submitFeedback);
// No auth on purpose: reports are kept without an account or IP.
app.post("/api/client-errors", requireCsrfHeader, reportClientError);

app.use(notFoundHandler);
app.use(errorHandler);

// Warm the city list cache on startup so the first visitor after a cold start
// doesn't pay for the full-collection read.
if (NODE_ENV !== "test") {
  warmCityListCache().catch((err) =>
    console.warn("[startup] City list cache warm-up failed:", err.message),
  );
}

module.exports = app;
