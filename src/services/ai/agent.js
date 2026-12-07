const { AI_TOOLS } = require("../../lib/aiTools");
const { AppError } = require("../../lib/errors");
const { getCity, aggregateReviews, compareCities, rankCities, filterCities } = require("../aiQueryService");
const { fetchAllCityRows } = require("../cityService");
const { detectRankingMetric, detectRankingOrder, detectStateFilter } = require("./intent");
const { cityLinesFromRows, buildSystemPrompt } = require("./prompt");
const { createMessage, firstText } = require("./model");

const MAX_AGENTIC_TURNS = 8;
const MAX_TOKENS = 1024;

const GAVE_UP_MESSAGE =
  "I wasn't able to complete this query within the allowed number of steps. Please try rephrasing or narrowing your question.";

/** Dispatches a single tool call from the model to the matching service function. */
async function executeTool(toolName, toolInput) {
  switch (toolName) {
    case "getCity":          return getCity(toolInput.name);
    case "aggregateReviews": return aggregateReviews(toolInput.cityName);
    case "compareCities":    return compareCities(toolInput.cities);
    case "rankCities":       return rankCities(toolInput.metric, toolInput.limit, toolInput.state, toolInput.order);
    case "filterCities":     return filterCities(toolInput);
    default:
      throw new AppError(`Unknown tool: ${toolName}`, { status: 500, code: "UNKNOWN_TOOL" });
  }
}

/** Per-request context shared by both execution paths. */
function createRun(systemPrompt) {
  return {
    systemPrompt,
    toolCallTrace: [],
    // Dedup within one request: identical name+input is only executed once.
    toolResultCache: new Map(),
  };
}

/**
 * Fast path for ranking questions.
 *
 * Detects ranked-list intent, calls rankCities directly, and hands Claude the
 * result as a synthetic tool_use / tool_result pair with `tool_choice: none`
 * so it can only format the data, not re-derive the ranking.
 *
 * Works on its own copy of the messages, so nothing leaks into the agentic
 * loop if it falls through. Returns the answer text, or null when the query is
 * not a ranking question or rankCities failed.
 */
async function tryPreRanking(userQuery, baseMessages, run) {
  const metric = detectRankingMetric(userQuery);
  if (!metric) return null;

  const state = detectStateFilter(userQuery);
  const order = detectRankingOrder(userQuery);
  const rankInput = { metric, limit: 10, order, ...(state ? { state } : {}) };

  let rankResult;
  try {
    rankResult = await rankCities(metric, rankInput.limit, state, order);
  } catch (err) {
    rankResult = { error: err.message ?? "rankCities failed" };
  }

  // Seed the dedup cache so the agentic loop won't redo this exact call.
  run.toolResultCache.set(`rankCities:${JSON.stringify(rankInput)}`, rankResult);
  run.toolCallTrace.push({ tool: "rankCities", input: rankInput, result: rankResult });

  if (rankResult.error) return null;

  // A fixed id is fine: this pair lives only in this request's API messages.
  const syntheticId = "pre_rank_0";
  const messages = [
    ...baseMessages,
    { role: "assistant", content: [{ type: "tool_use", id: syntheticId, name: "rankCities", input: rankInput }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: syntheticId, content: JSON.stringify(rankResult) }] },
  ];

  const response = await createMessage({
    max_tokens: MAX_TOKENS,
    system: run.systemPrompt,
    tools: AI_TOOLS,
    tool_choice: { type: "none" },
    messages,
  });
  return firstText(response);
}

/** Runs one tool call, using the per-request dedup cache. */
async function runToolCall(toolCall, run) {
  const cacheKey = `${toolCall.name}:${JSON.stringify(toolCall.input)}`;
  if (run.toolResultCache.has(cacheKey)) {
    return { toolCall, result: run.toolResultCache.get(cacheKey), toolError: null };
  }
  try {
    const result = await executeTool(toolCall.name, toolCall.input);
    run.toolResultCache.set(cacheKey, result);
    return { toolCall, result, toolError: null };
  } catch (err) {
    const toolError = err.message ?? "Tool execution failed";
    return { toolCall, result: { error: toolError }, toolError };
  }
}

/**
 * General path: model → tools → model, up to MAX_AGENTIC_TURNS rounds, until
 * the model ends its turn. Returns the final text ("" if turns run out).
 */
async function runAgenticLoop(baseMessages, run) {
  const messages = [...baseMessages];

  for (let turn = 0; turn < MAX_AGENTIC_TURNS; turn++) {
    const response = await createMessage({
      max_tokens: MAX_TOKENS,
      system: run.systemPrompt,
      tools: AI_TOOLS,
      messages,
    });

    if (response.stop_reason !== "tool_use") {
      // end_turn, max_tokens, or anything unexpected: return whatever text exists.
      return firstText(response);
    }

    messages.push({ role: "assistant", content: response.content });

    const toolCalls = response.content.filter((block) => block.type === "tool_use");
    const outcomes = await Promise.all(toolCalls.map((call) => runToolCall(call, run)));

    for (const { toolCall, result, toolError } of outcomes) {
      run.toolCallTrace.push({
        tool: toolCall.name,
        input: toolCall.input,
        result,
        ...(toolError ? { error: toolError } : {}),
      });
    }

    messages.push({
      role: "user",
      content: outcomes.map(({ toolCall, result }) => ({
        type: "tool_result",
        tool_use_id: toolCall.id,
        content: JSON.stringify(result),
      })),
    });
  }

  return "";
}

/**
 * Answers one user query given the prior conversation.
 *
 * `history` holds only real user text and final assistant text — the clean
 * conversation that gets persisted. Tool scaffolding never enters it.
 *
 * @returns {Promise<{ response: string, toolCallTrace: object[] }>}
 */
async function answerQuery({ userQuery, history = [] }) {
  const cityLines = cityLinesFromRows(await fetchAllCityRows());
  const run = createRun(buildSystemPrompt(cityLines));
  const baseMessages = [...history, { role: "user", content: userQuery }];

  const response =
    (await tryPreRanking(userQuery, baseMessages, run)) ??
    (await runAgenticLoop(baseMessages, run));

  return { response: response || GAVE_UP_MESSAGE, toolCallTrace: run.toolCallTrace };
}

module.exports = { answerQuery, executeTool, MAX_AGENTIC_TURNS };
