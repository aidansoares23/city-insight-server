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
 * Uses one of the user's daily AI questions. Returns how many are left after this
 * one, or -1 when the limit was already reached (nothing is used then).
 *
 * Read and increment happen in one transaction, so two questions sent at the same
 * moment can't both pass at 49: Firestore retries the loser with the new count.
 */
async function takeAiQuota(userId, { now = Date.now(), resetAt, database = db } = {}) {
  const ref = database.collection("aiQuota").doc(userId);
  return database.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || now >= Number(data.resetAt)) {
      // First question today, or yesterday's window has passed.
      tx.set(ref, { count: 1, resetAt });
      return AI_DAILY_USER_LIMIT - 1;
    }
    const count = Number(data.count) || 0;
    if (count >= AI_DAILY_USER_LIMIT) return -1;
    tx.update(ref, { count: admin.firestore.FieldValue.increment(1) });
    return AI_DAILY_USER_LIMIT - count - 1;
  });
}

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
    const remaining = await takeAiQuota(userId, { now, resetAt });
    if (remaining < 0) {
      return res.status(429).json({
        error: {
          code: "DAILY_AI_LIMIT",
          message: `You’ve asked ${AI_DAILY_USER_LIMIT} questions today, the daily limit. You can ask more after midnight UTC.`,
        },
      });
    }
    res.locals.aiRemaining = Math.max(0, remaining);
    return next();
  } catch (err) {
    // Fail open so a Firestore outage doesn't block all AI queries
    console.error("[aiQuota] Firestore error, allowing request:", err.message);
    return next();
  }
}

module.exports = { apiLimiter, authLimiter, aiLimiter, summaryLimiter, userAiQuotaMiddleware, takeAiQuota, AI_DAILY_USER_LIMIT, clientIp };
