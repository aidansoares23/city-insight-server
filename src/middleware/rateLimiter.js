const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const { NODE_ENV } = require("../config/env");
const { db, admin } = require("../config/firebase");

const FIFTEEN_MIN = 15 * 60 * 1000;

/** express-rate-limit handler that returns a 429 JSON error response. */
function handler(req, res) {
  res.status(429).json({
    error: {
      code: "RATE_LIMITED",
      message: "Too many requests. Please slow down and try again later.",
    },
  });
}

/**
 * The visitor's IP, for rate-limit keys.
 *
 * Production traffic passes through several proxies (Vercel's /api rewrite, then
 * Cloudflare and Render's load balancer), so `req.ip` with a fixed hop count lands
 * on a rotating proxy address shared by everyone. Instead:
 *  - via Vercel (`x-vercel-id` present): Vercel overwrites X-Forwarded-For with the
 *    visitor's IP, so its first entry is the visitor;
 *  - direct to Render: Cloudflare sets CF-Connecting-IP to the connecting client;
 *  - otherwise (local dev, tests): `req.ip`.
 * A direct caller can forge the Vercel headers to rotate keys, which only lets them
 * dodge this limit; the per-user AI quota below is the real cost guard.
 */
function clientIp(req) {
  const headers = req.headers || {};
  if (headers["x-vercel-id"]) {
    const first = String(headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (first) return first;
  }
  const cf = String(headers["cf-connecting-ip"] || "").trim();
  if (cf) return cf;
  return req.ip || "unknown";
}

/** Builds a per-visitor limiter; `max: 0` disables it in tests. */
function perIpLimiter(max) {
  return rateLimit({
    windowMs: FIFTEEN_MIN,
    max: NODE_ENV === "test" ? 0 : max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    // ipKeyGenerator groups IPv6 addresses by /56 so one host can't rotate through its range.
    keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
    handler,
  });
}

// General API limit for every /api route.
const apiLimiter = perIpLimiter(300);

// Login is the brute-force target, so it's much stricter.
const authLimiter = perIpLimiter(20);

// Each AI query can trigger up to 8 Anthropic calls.
const aiLimiter = perIpLimiter(20);

// City summaries can trigger a paid AI generation on a cache miss.
const summaryLimiter = perIpLimiter(60);

// ---------------------------------------------------------------------------
// Per-user daily AI quota — enforced in addition to the IP-based aiLimiter.
// Persisted in Firestore (collection: aiQuota, doc: userId) so the quota
// survives server restarts. Resets at midnight UTC.
// ---------------------------------------------------------------------------
const AI_DAILY_USER_LIMIT = 50;

/**
 * Express middleware: enforces a per-user daily AI query quota.
 * Must be placed after requireAuth so req.user is populated.
 */
async function userAiQuotaMiddleware(req, res, next) {
  if (NODE_ENV === "test") return next();

  const userId = req.user?.sub;
  if (!userId) return next(); // unauthenticated — let requireAuth handle it

  const now = Date.now();
  const nextMidnightUtc = new Date();
  nextMidnightUtc.setUTCHours(24, 0, 0, 0);
  const resetAt = nextMidnightUtc.getTime();

  try {
    const ref = db.collection("aiQuota").doc(userId);
    const snap = await ref.get();

    if (!snap.exists || now >= snap.data().resetAt) {
      // First query today or window expired — reset counter
      await ref.set({ count: 1, resetAt });
      res.locals.aiRemaining = AI_DAILY_USER_LIMIT - 1;
      return next();
    }

    if (snap.data().count >= AI_DAILY_USER_LIMIT) {
      return res.status(429).json({
        error: {
          code: "DAILY_AI_LIMIT",
          message: `You’ve asked ${AI_DAILY_USER_LIMIT} questions today, the daily limit. You can ask more after midnight UTC.`,
        },
      });
    }

    await ref.update({ count: admin.firestore.FieldValue.increment(1) });
    res.locals.aiRemaining = Math.max(0, AI_DAILY_USER_LIMIT - snap.data().count - 1);
    return next();
  } catch (err) {
    // Fail open so a Firestore outage doesn't block all AI queries
    console.error("[aiQuota] Firestore error, allowing request:", err.message);
    return next();
  }
}

module.exports = { apiLimiter, authLimiter, aiLimiter, summaryLimiter, userAiQuotaMiddleware, clientIp };
