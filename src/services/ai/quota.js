const { db, admin } = require("../../config/firebase");

// ---------------------------------------------------------------------------
// Per-user daily AI quota — enforced (by middleware/rateLimiter.js) in addition to
// the IP-based aiLimiter.
// Persisted in Firestore (collection: aiQuota, doc: userId) so the quota
// survives server restarts. Resets at midnight UTC.
// ---------------------------------------------------------------------------
const { AI_DAILY_USER_LIMIT } = require("../../config/env");

/**
 * Uses one of the user's daily AI questions. Returns how many are left after this
 * one, or -1 when the limit was already reached (nothing is used then).
 *
 * Read and increment happen in one transaction, so two questions sent at the same
 * moment can't both pass at 49: Firestore retries the loser with the new count.
 */
async function takeAiQuota(
  userId,
  { now = Date.now(), resetAt = nextResetAt(now), database = db, collection = "aiQuota", limit = AI_DAILY_USER_LIMIT } = {},
) {
  const ref = database.collection(collection).doc(userId);
  return database.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || now >= Number(data.resetAt)) {
      // First question today, or yesterday's window has passed.
      tx.set(ref, { count: 1, resetAt });
      return limit - 1;
    }
    const count = Number(data.count) || 0;
    if (count >= limit) return -1;
    tx.update(ref, { count: admin.firestore.FieldValue.increment(1) });
    return limit - count - 1;
  });
}

/**
 * Gives back a question taken by takeAiQuota when no answer came (the model call
 * failed). Only within the same window, and never below zero.
 */
async function refundAiQuota(userId, { now = Date.now(), database = db, collection = "aiQuota" } = {}) {
  const ref = database.collection(collection).doc(userId);
  return database.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : null;
    if (!data || now >= Number(data.resetAt) || !(Number(data.count) > 0)) return false;
    tx.update(ref, { count: admin.firestore.FieldValue.increment(-1) });
    return true;
  });
}

/** The moment the current quota window ends: the next midnight UTC. */
function nextResetAt(now = Date.now()) {
  const d = new Date(now);
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
}

module.exports = { takeAiQuota, refundAiQuota, nextResetAt, AI_DAILY_USER_LIMIT };
