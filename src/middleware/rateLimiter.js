const { timingSafeEqual } = require("node:crypto");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const { NODE_ENV } = require("../config/env");
const { sendError } = require("../lib/errors");
const { takeAiQuota, nextResetAt, AI_DAILY_USER_LIMIT } = require("../services/ai/quota");

const FIFTEEN_MIN = 15 * 60 * 1000;

/** express-rate-limit handler that returns a 429 JSON error response. */
function handler(req, res) {
  sendError(res, 429, "RATE_LIMITED", "Too many requests. Please slow down and try again later.");
}

/** Whether the request carries the Vercel edge middleware's shared secret (env read at call time so tests can vary it). */
function fromOurProxy(req) {
  const { PROXY_SECRET } = require("../config/env");
  if (!PROXY_SECRET) return Boolean(req.headers?.["x-vercel-id"]); // not configured: trust the header, as before
  const sent = Buffer.from(String(req.headers?.["x-ci-proxy-secret"] || ""));
  const expected = Buffer.from(PROXY_SECRET);
  return sent.length === expected.length && timingSafeEqual(sent, expected);
}

/**
 * The visitor's IP, for rate-limit keys.
 *
 * Production traffic passes through several proxies (Vercel's /api rewrite, then
 * Cloudflare and Render's load balancer), so `req.ip` with a fixed hop count lands
 * on a rotating proxy address shared by everyone. Instead:
 *  - via our Vercel proxy: Vercel overwrites X-Forwarded-For with the visitor's IP,
 *    so its first entry is the visitor. With PROXY_SECRET set, "via our proxy" means
 *    the request carries the secret, so direct callers can't forge their way here;
 *  - direct to Render: Cloudflare sets CF-Connecting-IP to the connecting client;
 *  - otherwise (local dev, tests): `req.ip`.
 */
function clientIp(req) {
  const headers = req.headers || {};
  if (fromOurProxy(req)) {
    const first = String(headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (first) return first;
  }
  const cf = String(headers["cf-connecting-ip"] || "").trim();
  if (cf) return cf;
  return req.ip || "unknown";
}

/** Builds a per-visitor limiter; `max: 0` disables it in tests. Requests `skip` matches don't count. */
function perIpLimiter(max, { skip } = {}) {
  return rateLimit({
    windowMs: FIFTEEN_MIN,
    max: NODE_ENV === "test" ? 0 : max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    ...(skip ? { skip } : {}),
    // ipKeyGenerator groups IPv6 addresses by /56 so one host can't rotate through its range.
    keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
    handler,
  });
}

// General API limit for every /api route.
const apiLimiter = perIpLimiter(300);

// Login is the brute-force target, so it's much stricter.
const authLimiter = perIpLimiter(20);

// Feedback is a public write: a handful per visitor is plenty.
const feedbackLimiter = perIpLimiter(5);

/**
 * GET /api/ai/status, which every page load makes to see which AI features are on. It
 * never calls a model, so it only counts toward the general limit. (Paths here are
 * relative to the /api/ai mount.)
 */
const isAiStatusCheck = (req) => req.method === "GET" && /^\/status\/?$/i.test(req.path);

// Each AI query can trigger up to 8 Anthropic calls.
const aiLimiter = perIpLimiter(20, { skip: isAiStatusCheck });

// City summaries can trigger a paid AI generation on a cache miss.
const summaryLimiter = perIpLimiter(60);

// Reporting a review: a few per visitor is plenty.
const reportLimiter = perIpLimiter(10);

// Asking and answering locals' questions: a public write, so a modest cap.
const questionLimiter = perIpLimiter(20);

// Browser error reports: the client sends at most five per page load.
const clientErrorLimiter = perIpLimiter(10);

/**
 * Express middleware: enforces a per-user daily AI query quota.
 * Must be placed after requireAuth so req.user is populated.
 */
async function userAiQuotaMiddleware(req, res, next) {
  if (NODE_ENV === "test") return next();

  const userId = req.user?.sub;
  if (!userId) return next(); // unauthenticated — let requireAuth handle it

  const now = Date.now();
  try {
    const remaining = await takeAiQuota(userId, { now, resetAt: nextResetAt(now) });
    if (remaining < 0) {
      return sendError(
        res,
        429,
        "DAILY_AI_LIMIT",
        `You’ve asked ${AI_DAILY_USER_LIMIT} questions today, the daily limit. You can ask more after midnight UTC.`,
      );
    }
    res.locals.aiRemaining = Math.max(0, remaining);
    // So the controller can give it back if no answer comes.
    res.locals.aiQuotaTaken = true;
    return next();
  } catch (err) {
    // Fail open so a Firestore outage doesn't block all AI queries
    console.error("[aiQuota] Firestore error, allowing request:", err.message);
    return next();
  }
}

module.exports = { clientErrorLimiter, apiLimiter, authLimiter, aiLimiter, summaryLimiter, feedbackLimiter, reportLimiter, questionLimiter, userAiQuotaMiddleware, clientIp };
