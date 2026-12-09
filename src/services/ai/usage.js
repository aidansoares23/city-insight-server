const { NODE_ENV } = require("../../config/env");

/**
 * Token usage and estimated cost of Claude calls.
 *
 * Every successful call adds its tokens to `ai_usage_daily/{YYYY-MM-DD}` (UTC),
 * split by feature ("ask", "summary"), so the admin overview can show spend.
 * Costs are estimates from published list prices, not an invoice.
 */

// USD per million tokens. Haiku 5.5 bills at a higher card once a prompt passes 100K tokens.
const PRICES = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, longInput: 0.5, longOutput: 2.5, longAbove: 100_000 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};
const CACHE_READ = 0.1; // × input rate
const CACHE_WRITE = 1.25; // × input rate (5-minute cache)

/** The price card for a model id ("claude-haiku-4-5-20251001" matches "claude-haiku-4-5"). */
function priceFor(model) {
  const id = String(model || "");
  const key = Object.keys(PRICES).find((k) => id === k || id.startsWith(`${k}-`));
  return key ? PRICES[key] : null;
}

/** Normalizes an API `usage` object to plain token counts. */
function tokensOf(usage) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    inputTokens: n(usage?.input_tokens),
    outputTokens: n(usage?.output_tokens),
    cacheReadTokens: n(usage?.cache_read_input_tokens),
    cacheWriteTokens: n(usage?.cache_creation_input_tokens),
  };
}

/** Estimated USD for one response's usage, or null when the model's price is unknown. */
function costUsd(usage, model) {
  const price = priceFor(model);
  if (!price) return null;
  const t = tokensOf(usage);
  const prompt = t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
  const long = price.longAbove && prompt > price.longAbove;
  const inRate = long ? price.longInput : price.input;
  const outRate = long ? price.longOutput : price.output;
  const dollars =
    t.inputTokens * inRate +
    t.cacheReadTokens * inRate * CACHE_READ +
    t.cacheWriteTokens * inRate * CACHE_WRITE +
    t.outputTokens * outRate;
  return dollars / 1_000_000;
}

/** Adds one response's usage into a running total (mutates and returns `total`). */
function addUsage(total, usage, model) {
  const t = tokensOf(usage);
  for (const k of Object.keys(t)) total[k] = (total[k] || 0) + t[k];
  total.costUsd = (total.costUsd || 0) + (costUsd(usage, model) || 0);
  total.calls = (total.calls || 0) + 1;
  return total;
}

const dayKey = (date = new Date()) => date.toISOString().slice(0, 10);

/** Fire-and-forget: adds one call to today's totals. Never throws. */
function recordUsage(usage, { model, feature = "other" } = {}) {
  if (NODE_ENV === "test" || !usage) return; // tests never write usage to a real database
  try {
    const { db, admin } = require("../../config/firebase");
    const inc = admin.firestore.FieldValue.increment;
    const t = tokensOf(usage);
    const cost = costUsd(usage, model) || 0;
    const safeFeature = String(feature).replace(/[^a-z0-9_]/gi, "") || "other";
    db.collection("ai_usage_daily")
      .doc(dayKey())
      .set(
        {
          day: dayKey(),
          calls: inc(1),
          inputTokens: inc(t.inputTokens),
          outputTokens: inc(t.outputTokens),
          cacheReadTokens: inc(t.cacheReadTokens),
          cacheWriteTokens: inc(t.cacheWriteTokens),
          costUsd: inc(cost),
          byFeature: { [safeFeature]: { calls: inc(1), costUsd: inc(cost) } },
        },
        { merge: true },
      )
      .catch((err) => console.error("[ai_usage] write failed:", err.message));
  } catch (err) {
    console.error("[ai_usage] record failed:", err.message);
  }
}

module.exports = { priceFor, costUsd, addUsage, recordUsage, dayKey };
