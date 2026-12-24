const { recordServerError } = require("../services/admin/errorLog");
const { randomUUID } = require("crypto");
const { NODE_ENV } = require("../config/env");
const { getAiSettings } = require("../services/aiSettings");
const { badRequest, forbidden, notFound } = require("../lib/errors");
const { answerQuery } = require("../services/ai/agent");
const { getAskContext } = require("../services/personalService");
const { refundAiQuota } = require("../services/ai/quota");
const { AI_MODEL } = require("../services/ai/model");
const {
  SESSION_ID_RE,
  getSession,
  saveSessionMessages,
  writeAuditLog,
  listUserSessions,
  deleteSession,
  titleFrom,
} = require("../services/ai/sessionStore");

const MAX_QUERY_LENGTH = 1000;

/**
 * GET /api/ai/status — which AI features are on: `{ ask, summaries }`.
 * `enabled` mirrors `ask` for clients built before the two switches.
 */
async function getAiStatus(_req, res) {
  const { ask, summaries } = await getAiSettings();
  res.set("Cache-Control", "no-store");
  res.json({ ask, summaries, enabled: ask });
}

/** Validates and cleans the raw query string from the request body. */
function parseQuery(body) {
  const rawQuery = String(body?.query ?? "").trim();
  if (rawQuery.length > MAX_QUERY_LENGTH) {
    throw badRequest(`query must be <= ${MAX_QUERY_LENGTH} characters`, "QUERY_TOO_LONG");
  }
  // Strip ASCII control characters: a prompt-injection surface with no
  // legitimate use in a natural-language city question.
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  const userQuery = rawQuery.replace(/[\x00-\x1F\x7F]/g, "").trim();
  // Checked after stripping, so a query of only control characters isn't sent to the model empty.
  if (!userQuery) throw badRequest("query is required", "MISSING_QUERY");
  return { rawQuery, userQuery };
}

/** Returns the requested session id ("" for a new conversation), or throws 400. */
function parseSessionId(raw) {
  const sessionId = String(raw ?? "").trim();
  if (sessionId && !SESSION_ID_RE.test(sessionId)) {
    throw badRequest("Invalid sessionId", "INVALID_SESSION_ID");
  }
  return sessionId;
}

/** Loads the caller's own conversation, or starts a new one (unknown or someone else's id). */
async function resolveSession(requestedSessionId, userId) {
  if (requestedSessionId) {
    const session = await getSession(requestedSessionId).catch((err) => {
      console.error("[ai_sessions] load failed:", err.message);
      return null;
    });
    if (session && (session.userId ?? null) === userId) {
      return { sessionId: requestedSessionId, history: session.messages ?? [] };
    }
  }
  return { sessionId: randomUUID(), history: [] };
}

/** Saves the turn and the audit record, fire-and-forget. */
function recordTurn({ sessionId, history, userQuery, rawQuery, userId, result }) {
  const { response, toolCallTrace, cities, compare, usage } = result;
  saveSessionMessages(
    sessionId,
    [
      ...history,
      { role: "user", content: userQuery },
      { role: "assistant", content: response, cities, ...(compare ? { compare } : {}) },
    ],
    userId,
    history.length === 0 ? { title: titleFrom(userQuery) } : {},
  ).catch((err) => console.error("[ai_sessions] write failed:", err.message));

  writeAuditLog({ query: rawQuery, response, toolCallTrace, sessionId, userId, usage, model: AI_MODEL })
    .catch((err) => console.error("[ai_logs] write failed:", err.message));
}

/**
 * Gives back the day's question when no answer came. A question the person abandoned
 * (closed the page mid-answer) still counts: the model was already working on it.
 */
async function refundQuestion(req, res) {
  if (!res.locals?.aiQuotaTaken || !req.user?.sub) return;
  res.locals.aiQuotaTaken = false;
  try {
    await refundAiQuota(req.user.sub);
    if (res.locals.aiRemaining != null) res.locals.aiRemaining += 1;
  } catch (err) {
    console.error("[aiQuota] refund failed:", err.message);
  }
}

/** The answer payload shared by the JSON reply and the stream's final "done" event. */
function answerPayload(res, sessionId, { response, toolCallTrace, cities, compare }) {
  return {
    response,
    cities,
    compare,
    sessionId,
    ...(res.locals.aiRemaining != null ? { remainingToday: res.locals.aiRemaining } : {}),
    ...(NODE_ENV === "production" ? {} : { toolCallTrace }),
  };
}

/**
 * POST /api/ai/query — body `{ query, sessionId? }`.
 *
 * Answers with tool-using Claude. Pass the returned `sessionId` back to continue
 * the same thread (only your own threads continue). Session history and an audit
 * log are written fire-and-forget. `toolCallTrace` is included outside production
 * only, since it exposes internal tool names and data shapes.
 *
 * With `Accept: application/x-ndjson` the reply streams one JSON object per line:
 *   {type:"status", text}  progress, e.g. "Looking up Fresno"
 *   {type:"text", text}    a piece of the answer as it's written
 *   {type:"reset"}         clear the text so far (it wasn't the answer)
 *   {type:"done", ...}     the final answer, same fields as the JSON reply
 *   {type:"error", code, message}
 */
async function runAiQuery(req, res) {
  const { rawQuery, userQuery } = parseQuery(req.body);
  const requestedSessionId = parseSessionId(req.body?.sessionId);
  const userId = req.user?.sub ?? null;
  const [{ sessionId, history }, asker] = await Promise.all([
    resolveSession(requestedSessionId, userId),
    getAskContext(userId),
  ]);

  const wantsStream = String(req.headers.accept || "").includes("application/x-ndjson");
  if (!wantsStream) {
    let result;
    try {
      result = await answerQuery({ userQuery, history, asker });
    } catch (err) {
      await refundQuestion(req, res);
      throw err;
    }
    recordTurn({ sessionId, history, userQuery, rawQuery, userId, result });
    return res.json(answerPayload(res, sessionId, result));
  }

  res.status(200);
  res.set({
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  // Stop paying for an answer nobody will read.
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });
  const send = (event) => {
    if (!res.writableEnded && !abort.signal.aborted) res.write(`${JSON.stringify(event)}\n`);
  };

  try {
    const result = await answerQuery({ userQuery, history, onEvent: send, signal: abort.signal, asker });
    if (abort.signal.aborted) return;
    recordTurn({ sessionId, history, userQuery, rawQuery, userId, result });
    send({ type: "done", ...answerPayload(res, sessionId, result) });
  } catch (err) {
    if (!abort.signal.aborted) {
      await refundQuestion(req, res);
      const code = err?.code || "AI_ERROR";
      if (!err?.status || err.status >= 500) {
        // The stream already started, so the error handler never sees this: log and record it here.
        console.error(`[ai] stream failed id=${req.id ?? "-"} user=${userId ?? "-"}:`, err?.message);
        recordServerError({
          method: req.method,
          path: req.originalUrl,
          status: err?.status || 500,
          code,
          message: err?.message,
          requestId: req.id,
          userId,
        });
      }
      send({
        type: "error",
        code,
        // AppErrors carry a message meant for people; anything else stays generic.
        message: err?.status ? err.message : "Something went wrong on our end. Please try again.",
        ...(req.id ? { requestId: req.id } : {}),
      });
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
}

/**
 * GET /api/ai/session/:sessionId — stored history for a session. Allowed when
 * the session is anonymous (userId null) or belongs to the caller.
 */
async function getAiSession(req, res) {
  const sessionId = parseSessionId(req.params.sessionId);
  if (!sessionId) throw badRequest("Invalid sessionId", "INVALID_SESSION_ID");

  const session = await getSession(sessionId);
  if (!session) throw notFound("Session not found", "SESSION_NOT_FOUND");

  if ((session.userId ?? null) !== (req.user?.sub ?? null)) {
    throw forbidden("Session belongs to another user");
  }

  res.json({ sessionId, messages: session.messages ?? [] });
}

/** GET /api/ai/sessions — the signed-in user's past conversations, newest first. */
async function listAiSessions(req, res) {
  res.set({ "Cache-Control": "no-store" });
  res.json({ sessions: await listUserSessions(req.user.sub) });
}

/** DELETE /api/ai/session/:sessionId — removes one of your own conversations. */
async function deleteAiSession(req, res) {
  const sessionId = parseSessionId(req.params.sessionId);
  if (!sessionId) throw badRequest("Invalid sessionId", "INVALID_SESSION_ID");
  const session = await getSession(sessionId);
  if (!session) throw notFound("Session not found", "SESSION_NOT_FOUND");
  if ((session.userId ?? null) !== req.user.sub) throw forbidden("Session belongs to another user");
  await deleteSession(sessionId);
  res.json({ ok: true, deleted: true });
}

module.exports = { getAiStatus, runAiQuery, getAiSession, listAiSessions, deleteAiSession };
