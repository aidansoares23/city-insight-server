const { AI_DAILY_BUDGET_USD } = require("../../config/env");
const { AppError } = require("../../lib/errors");

/**
 * Site-wide daily AI spend ceiling (AI_DAILY_BUDGET_USD).
 *
 * Today's spend is read from ai_usage_daily/{day}.costUsd (written by usage.js) at
 * most once a minute, plus whatever this instance spent since that read, so a burst
 * can't run far past the ceiling between reads. Fails open: if Firestore can't be
 * read, Ask keeps working (the per-user quota still applies).
 */
const READ_EVERY_MS = 60_000;
const dayKey = (now) => new Date(now).toISOString().slice(0, 10);

let day = null;
let spentAtRead = 0;
let spentSinceRead = 0;
let readAt = 0;

function rollDay(now) {
  const today = dayKey(now);
  if (day !== today) {
    day = today;
    spentAtRead = 0;
    spentSinceRead = 0;
    readAt = 0;
  }
}

/** Records spend this instance just made (called after each Claude call). */
function noteSpend(costUsd, now = Date.now()) {
  rollDay(now);
  if (Number.isFinite(costUsd) && costUsd > 0) spentSinceRead += costUsd;
}

/** Today's estimated spend in USD. */
async function spentToday({ now = Date.now(), readStored } = {}) {
  rollDay(now);
  if (now - readAt >= READ_EVERY_MS) {
    try {
      const stored = readStored ? await readStored(day) : await readFromFirestore(day);
      spentAtRead = Number.isFinite(stored) ? stored : 0;
      spentSinceRead = 0;
      readAt = now;
    } catch (err) {
      console.error("[ai_budget] read failed, allowing:", err.message);
    }
  }
  return spentAtRead + spentSinceRead;
}

async function readFromFirestore(today) {
  const { db } = require("../../config/firebase");
  const snap = await db.collection("ai_usage_daily").doc(today).get();
  return snap.exists ? Number(snap.data()?.costUsd) || 0 : 0;
}

/** Throws 503 AI_BUDGET_REACHED once today's spend reaches the ceiling. */
async function assertWithinBudget(options = {}) {
  const budget = options.budget ?? AI_DAILY_BUDGET_USD;
  if (!(budget > 0)) return;
  if ((await spentToday(options)) >= budget) {
    throw new AppError("Ask has reached today’s limit for the whole site. It’ll be back after midnight UTC.", {
      status: 503,
      code: "AI_BUDGET_REACHED",
    });
  }
}

/** For tests. */
function _reset() {
  day = null;
  spentAtRead = 0;
  spentSinceRead = 0;
  readAt = 0;
}

module.exports = { assertWithinBudget, noteSpend, spentToday, _reset };
