const { AI_TOOLS } = require("./tools");
const { AppError } = require("../../lib/errors");
const { getCity, aggregateReviews, compareCities, rankCities, filterCities } = require("./queryService");
const { getLocalKnowledge, getThingsToDo, getWeatherByMonth, driveTimes } = require("./moreTools");
const { fetchAllCityRows } = require("../cityService");
const { detectRankingMetric, detectRankingOrder, detectStateFilter, mentionsKnownCity } = require("./intent");
const { cityLinesFromRows, buildSystemPrompt, aboutAskerBlock } = require("./prompt");
const { createMessage, streamMessage, firstText, isRefusal, AI_MODEL } = require("./model");
const { addUsage } = require("./usage");

const MAX_AGENTIC_TURNS = 8;
// Room for adaptive thinking plus a short answer (thinking counts toward max_tokens).
const MAX_TOKENS = 4096;
// Picking tools needs some thought; formatting a ranking we already computed needs little.
const AGENT_EFFORT = "medium";
const FORMAT_EFFORT = "low";

const GAVE_UP_MESSAGE =
  "I couldn't finish answering that one. Try asking it a simpler way, or about one or two cities.";
const REFUSAL_MESSAGE =
  "I can't help with that one. Try asking about a city: its rent, safety, air, or what residents say.";

/** Thrown inside a run when the model declines; answerQuery turns it into REFUSAL_MESSAGE. */
class RefusalStop extends Error {}

/** Throws RefusalStop when the model declined, otherwise returns the response. */
function checkRefusal(response) {
  if (isRefusal(response)) {
    console.warn("[ai] model declined:", response.stop_details?.category ?? "no category");
    throw new RefusalStop();
  }
  return response;
}

/** Dispatches a single tool call from the model to the matching service function. */
async function executeTool(toolName, toolInput) {
  switch (toolName) {
    case "getCity":          return getCity(toolInput.name);
    case "aggregateReviews": return aggregateReviews(toolInput.cityName);
    case "compareCities":    return compareCities(toolInput.cities);
    case "rankCities":       return rankCities(toolInput.metric, toolInput.limit, toolInput.state, toolInput.order);
    case "filterCities":     return filterCities(toolInput);
    case "getLocalKnowledge": return getLocalKnowledge(toolInput.city);
    case "getThingsToDo":    return getThingsToDo(toolInput.city, toolInput.category);
    case "getWeatherByMonth": return getWeatherByMonth(toolInput.city, toolInput.month);
    case "driveTimes":       return driveTimes(toolInput.from, toolInput.to);
    default:
      throw new AppError(`Unknown tool: ${toolName}`, { status: 500, code: "UNKNOWN_TOOL" });
  }
}

const METRIC_WORDS = {
  livabilityScore: "livability",
  safetyScore: "safety",
  affordability: "rent",
  reviewCount: "number of reviews",
  walkabilityAvg: "walkability",
  cleanlinessAvg: "cleanliness",
  overallAvg: "resident ratings",
};

/** A short, plain progress line for a tool call, shown while the answer is being worked out. */
function statusFor(name, input = {}) {
  const city = (v) => String(v ?? "").split(",")[0].trim();
  switch (name) {
    case "getCity":          return `Looking up ${city(input.name) || "the city"}`;
    case "aggregateReviews": return `Reading what residents say about ${city(input.cityName) || "the city"}`;
    case "compareCities": {
      const names = (Array.isArray(input.cities) ? input.cities : []).map(city).filter(Boolean);
      return names.length >= 2 ? `Comparing ${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : "Comparing cities";
    }
    case "rankCities":       return `Ranking cities by ${METRIC_WORDS[input.metric] ?? "that measure"}`;
    case "filterCities":     return "Finding cities that fit";
    case "getLocalKnowledge": return `Reading what locals answered about ${city(input.city) || "the city"}`;
    case "getThingsToDo":    return `Finding things to do in ${city(input.city) || "the city"}`;
    case "getWeatherByMonth": return `Checking the weather in ${city(input.city) || "the city"}`;
    case "driveTimes":       return `Checking drive times from ${city(input.from) || "there"}`;
    default:                 return "Checking the data";
  }
}

/**
 * Per-request context shared by both execution paths. With `onEvent`, the run
 * streams: progress ({type:"status"}), answer text ({type:"text"}), and
 * {type:"reset"} if text that turned out not to be the answer must be cleared.
 */
function createRun(
  systemPrompt,
  { onEvent = null, signal = null, tools = AI_TOOLS, feature = "ask", streamText = true, finalTool = null, maxTurns = MAX_AGENTIC_TURNS } = {},
) {
  return {
    systemPrompt,
    onEvent,
    signal,
    tools,
    // Which budget line the tokens count toward (ai_usage_daily).
    feature,
    // Ask streams its answer as it's written; the planner only streams status lines.
    streamText,
    // A tool that ends the loop instead of running (the planner's submitPlan); its input lands in finalInput.
    finalTool,
    finalInput: null,
    maxTurns,
    toolCallTrace: [],
    // Tokens and estimated cost across every model call in this answer.
    usage: { calls: 0, costUsd: 0 },
    // Dedup within one request: identical name+input is only executed once.
    toolResultCache: new Map(),
  };
}

/** One model call: streamed when the run has a listener, otherwise a plain request. */
async function callModel(params, run) {
  if (!run.onEvent || !run.streamText) {
    const response = await createMessage(params, { feature: run.feature });
    addUsage(run.usage, response?.usage, response?.model || AI_MODEL);
    return checkRefusal(response);
  }
  let sentText = false;
  const response = await streamMessage(params, {
    feature: run.feature,
    signal: run.signal,
    onText: (text) => {
      sentText = true;
      run.onEvent({ type: "text", text });
    },
  });
  addUsage(run.usage, response?.usage, response?.model || AI_MODEL);
  // Text written before a tool call (or before a refusal) isn't the answer: clear it.
  if (sentText && (response.stop_reason === "tool_use" || isRefusal(response))) run.onEvent({ type: "reset" });
  return checkRefusal(response);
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
async function tryPreRanking(userQuery, baseMessages, run, { history = [], cityRows = [] } = {}) {
  // Follow-ups ("which of those is cheapest?") depend on the conversation, and a question
  // naming a city ("is Fresno the safest?") is about that city: both need the full loop.
  if (history.length > 0 || mentionsKnownCity(userQuery, cityRows)) return null;

  const metric = detectRankingMetric(userQuery);
  if (!metric) return null;

  const state = detectStateFilter(userQuery);
  const order = detectRankingOrder(userQuery, metric);
  const rankInput = { metric, limit: 10, order, ...(state ? { state } : {}) };
  run.onEvent?.({ type: "status", text: statusFor("rankCities", rankInput) });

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

  const response = await callModel(
    {
      max_tokens: MAX_TOKENS,
      output_config: { effort: FORMAT_EFFORT },
      system: run.systemPrompt,
      tools: AI_TOOLS,
      tool_choice: { type: "none" },
      messages,
    },
    run,
  );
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
 * General path: model → tools → model, up to `run.maxTurns` rounds, until
 * the model ends its turn. Returns the final text ("" if turns run out).
 * With `run.finalTool`, a call to that tool ends the loop and its input is kept in
 * `run.finalInput`; near the last turn the model is told to call it.
 */
async function runAgenticLoop(baseMessages, run) {
  const messages = [...baseMessages];

  for (let turn = 0; turn < run.maxTurns; turn++) {
    if (run.signal?.aborted) return "";
    const response = await callModel(
      {
        max_tokens: MAX_TOKENS,
        output_config: { effort: AGENT_EFFORT },
        system: run.systemPrompt,
        tools: run.tools,
        messages,
      },
      run,
    );

    const finalCall = run.finalTool && response.content?.find((b) => b.type === "tool_use" && b.name === run.finalTool);
    if (finalCall) {
      run.finalInput = finalCall.input ?? null;
      return "";
    }

    if (response.stop_reason !== "tool_use") {
      // end_turn, max_tokens, or anything unexpected: return whatever text exists.
      return firstText(response);
    }

    // Append the whole content, thinking blocks included and unmodified.
    messages.push({ role: "assistant", content: response.content });

    const toolCalls = response.content.filter((block) => block.type === "tool_use");
    for (const call of toolCalls) run.onEvent?.({ type: "status", text: statusFor(call.name, call.input) });
    const outcomes = await Promise.all(toolCalls.map((call) => runToolCall(call, run)));

    for (const { toolCall, result, toolError } of outcomes) {
      run.toolCallTrace.push({
        tool: toolCall.name,
        input: toolCall.input,
        result,
        ...(toolError ? { error: toolError } : {}),
      });
    }

    const content = outcomes.map(({ toolCall, result, toolError }) => ({
      type: "tool_result",
      tool_use_id: toolCall.id,
      content: JSON.stringify(result),
      ...(toolError ? { is_error: true } : {}),
    }));
    if (run.finalTool && turn >= run.maxTurns - 2) {
      content.push({ type: "text", text: `That's enough research. Call ${run.finalTool} now with what you have.` });
    }
    messages.push({ role: "user", content });
  }

  return "";
}

/**
 * The cities an answer drew on, in the order the tools returned them, for the
 * photo links under the answer. Plus a Compare link when exactly the cities of
 * one compareCities call came up. Safe to send to the browser: names and slugs only.
 */
function referencedCities(trace) {
  const seen = new Map();
  let compare = null;
  const add = (c) => {
    if (c?.slug && !seen.has(c.slug)) seen.set(c.slug, { slug: c.slug, name: c.name ?? null, state: c.state ?? null });
  };

  for (const step of trace) {
    const r = step.result;
    if (!r || r.error) continue;
    if (step.tool === "getCity" && r.found) (r.cities ?? []).slice(0, 1).forEach(add);
    else if (step.tool === "aggregateReviews" && r.found) add(r.city);
    else if (step.tool === "compareCities") {
      const found = (r.cities ?? []).filter((c) => c?.slug);
      found.forEach(add);
      if (!compare && found.length >= 2) compare = found.slice(0, 2).map((c) => c.slug);
    } else if ((step.tool === "rankCities" || step.tool === "filterCities") && Array.isArray(r.cities)) {
      r.cities.slice(0, 5).forEach(add);
    }
  }

  return { cities: [...seen.values()].slice(0, 8), compare };
}

/** Only role and text go to the model: stored messages also carry display fields. */
function toModelHistory(history) {
  return history
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content)
    .map((m) => ({ role: m.role, content: m.content }));
}

/**
 * Answers one user query given the prior conversation.
 *
 * `history` holds only real user text and final assistant text: the clean
 * conversation that gets persisted. Tool scaffolding never enters it.
 *
 * Pass `onEvent` to stream progress and answer text as it's written (see createRun).
 *
 * @returns {Promise<{ response: string, toolCallTrace: object[], cities: object[], compare: string[]|null }>}
 */
async function answerQuery({ userQuery, history = [], onEvent = null, signal = null, asker = null }) {
  const cityRows = await fetchAllCityRows();
  const about = aboutAskerBlock(asker ?? {}, cityRows);
  const system = buildSystemPrompt(cityLinesFromRows(cityRows));
  const run = createRun(about ? [...system, about] : system, { onEvent, signal });
  const modelHistory = toModelHistory(history);
  const baseMessages = [...modelHistory, { role: "user", content: userQuery }];

  let response;
  try {
    response =
      (await tryPreRanking(userQuery, baseMessages, run, { history: modelHistory, cityRows })) ??
      (await runAgenticLoop(baseMessages, run));
  } catch (err) {
    if (!(err instanceof RefusalStop)) throw err;
    return { response: REFUSAL_MESSAGE, toolCallTrace: run.toolCallTrace, cities: [], compare: null, usage: run.usage };
  }

  return {
    response: response || GAVE_UP_MESSAGE,
    toolCallTrace: run.toolCallTrace,
    usage: run.usage,
    ...referencedCities(run.toolCallTrace),
  };
}

module.exports = { answerQuery, referencedCities, toModelHistory, statusFor, createRun, runAgenticLoop, executeTool, RefusalStop };
