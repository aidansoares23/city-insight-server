const { anthropicClient, AI_MODEL } = require("../../config/anthropic");
const { AppError } = require("../../lib/errors");
const { recordUsage, costUsd } = require("./usage");
const { assertWithinBudget, noteSpend } = require("./budget");

/** Records a finished (or cancelled) call's tokens and its cost toward today's budget. */
function account(usage, model, feature) {
  if (!usage) return;
  recordUsage(usage, { model, feature });
  noteSpend(costUsd(usage, model));
}

/**
 * Calls the Anthropic Messages API with the app's model.
 *
 * SDK errors carry their own HTTP `status` (401 bad key, 429 rate limited,
 * 529 overloaded...). Passing them straight to the error handler would echo
 * that status to the browser, and a 401 there looks like "your session
 * expired". So every upstream failure becomes a 503 AI_UNAVAILABLE here.
 */
async function createMessage(params, { feature } = {}) {
  await assertWithinBudget();
  try {
    const response = await anthropicClient.messages.create({ model: AI_MODEL, ...params });
    account(response?.usage, response?.model || AI_MODEL, feature);
    return response;
  } catch (err) {
    console.error(`[anthropic] request failed (status ${err?.status ?? "n/a"}):`, err?.message);
    throw new AppError("The AI assistant is temporarily unavailable. Please try again shortly.", {
      status: 503,
      code: "AI_UNAVAILABLE",
    });
  }
}

/**
 * Like createMessage, but streams: calls `onText(delta)` for each piece of answer
 * text as it arrives, then resolves with the complete message. `signal` cancels
 * the request (used when the browser goes away mid-answer).
 */
async function streamMessage(params, { onText, signal, feature } = {}) {
  await assertWithinBudget();
  let stream;
  try {
    stream = anthropicClient.messages.stream({ model: AI_MODEL, ...params }, signal ? { signal } : undefined);
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
        onText?.(event.delta.text);
      }
    }
    const response = await stream.finalMessage();
    account(response?.usage, response?.model || AI_MODEL, feature);
    return response;
  } catch (err) {
    if (signal?.aborted) {
      // Cancelled mid-answer: the tokens so far are still billed, so count them.
      const partial = stream?.currentMessage;
      account(partial?.usage, partial?.model || AI_MODEL, feature);
      throw err;
    }
    console.error(`[anthropic] stream failed (status ${err?.status ?? "n/a"}):`, err?.message);
    throw new AppError("The AI assistant is temporarily unavailable. Please try again shortly.", {
      status: 503,
      code: "AI_UNAVAILABLE",
    });
  }
}

/**
 * Returns the answer text of a Messages API response ("" if none).
 * Responses can begin with `thinking` blocks, so text blocks are found by type and joined.
 */
function firstText(response) {
  return (response?.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

/** True when the model's safety classifiers declined the request (HTTP 200, stop_reason "refusal"). */
function isRefusal(response) {
  return response?.stop_reason === "refusal";
}

module.exports = { createMessage, streamMessage, firstText, isRefusal, AI_MODEL };
