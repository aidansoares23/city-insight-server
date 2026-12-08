const Anthropic = require("@anthropic-ai/sdk");
const { ANTHROPIC_API_KEY } = require("./env");

/** Shared Anthropic client instance — initialized once and reused across the app. */
const anthropicClient = new Anthropic.default({ apiKey: ANTHROPIC_API_KEY });

/**
 * The Claude model used for all AI features (Ask and city summaries).
 * Haiku 5.5: fast and low-cost, with adaptive thinking on by default (depth set per
 * request with `output_config.effort`). Override with AI_MODEL to try another model.
 */
const AI_MODEL = process.env.AI_MODEL || "claude-haiku-5-5";

module.exports = { anthropicClient, AI_MODEL };
