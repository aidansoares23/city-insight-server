const { anthropicClient, AI_MODEL } = require("../../config/anthropic");
const { AppError } = require("../../lib/errors");

/**
 * Calls the Anthropic Messages API with the app's model.
 *
 * SDK errors carry their own HTTP `status` (401 bad key, 429 rate limited,
 * 529 overloaded...). Passing them straight to the error handler would echo
 * that status to the browser, and a 401 there looks like "your session
 * expired". So every upstream failure becomes a 503 AI_UNAVAILABLE here.
 */
async function createMessage(params) {
  try {
    return await anthropicClient.messages.create({ model: AI_MODEL, ...params });
  } catch (err) {
    console.error(`[anthropic] request failed (status ${err?.status ?? "n/a"}):`, err?.message);
    throw new AppError("The AI assistant is temporarily unavailable. Please try again shortly.", {
      status: 503,
      code: "AI_UNAVAILABLE",
    });
  }
}

/** Returns the first text block's text from a Messages API response ("" if none). */
function firstText(response) {
  return response?.content?.find((block) => block.type === "text")?.text ?? "";
}

module.exports = { createMessage, firstText, AI_MODEL };
