const rateLimit = require("express-rate-limit");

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

/** Builds a per-IP limiter; `max: 0` disables it in tests. */
function perIpLimiter(max) {
  return rateLimit({
    windowMs: FIFTEEN_MIN,
    max: NODE_ENV === "test" ? 0 : max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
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
      return next();
    }

    if (snap.data().count >= AI_DAILY_USER_LIMIT) {
      return res.status(429).json({
        error: {
          code: "DAILY_AI_LIMIT",
          message: `Daily AI query limit of ${AI_DAILY_USER_LIMIT} reached. Resets at midnight UTC.`,
        },
      });
    }

    await ref.update({ count: admin.firestore.FieldValue.increment(1) });
    return next();
  } catch (err) {
    // Fail open so a Firestore outage doesn't block all AI queries
    console.error("[aiQuota] Firestore error, allowing request:", err.message);
    return next();
  }
}

module.exports = { apiLimiter, authLimiter, aiLimiter, summaryLimiter, userAiQuotaMiddleware };
