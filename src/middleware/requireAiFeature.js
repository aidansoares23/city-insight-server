const { isAiFeatureEnabled } = require("../services/aiSettings");
const { serviceUnavailable } = require("../lib/errors");

const MESSAGES = {
  ask: "Ask is switched off right now.",
  summaries: "City summaries are switched off right now.",
};

/**
 * 503 AI_DISABLED when an admin switch (or AI_ENABLED=false) has the feature off.
 * Goes before the Ask quota, so a refused question doesn't use up one of the day's.
 */
function requireAiFeature(feature) {
  return async function aiFeatureGate(_req, _res, next) {
    try {
      if (await isAiFeatureEnabled(feature)) return next();
      return next(serviceUnavailable(MESSAGES[feature], "AI_DISABLED"));
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = { requireAiFeature };
