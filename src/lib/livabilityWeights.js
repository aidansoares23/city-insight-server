const { badRequest } = require("./errors");

/**
 * Personal livability priorities: how much a person cares about each part of the
 * score, 0 (not at all) to 10 (a lot). The site's own score uses BALANCED (about
 * 39/26/13/9/13). Scores are computed in the browser from these and the city's data;
 * the server only stores them.
 */
const WEIGHT_KEYS = ["reviews", "safety", "affordability", "air", "climate"];
const BALANCED = { reviews: 9, safety: 6, affordability: 3, air: 2, climate: 3 };
/** Keys added after people had saved weights; a request without one gets the balanced value. */
const OPTIONAL_KEYS = ["climate"];

/** Validates a weights object from a request. Returns a clean copy, or throws 400. */
function parseLivabilityWeights(input) {
  if (input == null || typeof input !== "object" || Array.isArray(input)) {
    throw badRequest("Weights must be an object.", "INVALID_INPUT");
  }
  const unknown = Object.keys(input).filter((k) => !WEIGHT_KEYS.includes(k));
  if (unknown.length) throw badRequest(`Unknown weight: ${unknown[0]}`, "INVALID_INPUT");
  const out = {};
  for (const key of WEIGHT_KEYS) {
    const n = input[key] == null && OPTIONAL_KEYS.includes(key) ? BALANCED[key] : Number(input[key]);
    if (!Number.isFinite(n) || n < 0 || n > 10) {
      throw badRequest(`${key} must be a number from 0 to 10.`, "INVALID_INPUT");
    }
    out[key] = Math.round(n * 2) / 2; // half steps are plenty
  }
  if (WEIGHT_KEYS.every((k) => out[k] === 0)) {
    throw badRequest("At least one priority must be above 0.", "INVALID_INPUT");
  }
  return out;
}

module.exports = { WEIGHT_KEYS, BALANCED, parseLivabilityWeights };
