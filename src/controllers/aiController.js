const { randomUUID } = require("crypto");
const { AI_ENABLED, NODE_ENV } = require("../config/env");
const { badRequest, forbidden, notFound, serviceUnavailable } = require("../lib/errors");
const { answerQuery } = require("../services/ai/agent");
const {
  SESSION_ID_RE,
  loadSessionMessages,
  getSession,
  saveSessionMessages,
  writeAuditLog,
} = require("../services/ai/sessionStore");

const MAX_QUERY_LENGTH = 1000;

/** GET /api/ai/status — whether AI features are enabled on this server. */
function getAiStatus(_req, res) {
  res.json({ enabled: AI_ENABLED });
}

/** Validates and cleans the raw query string from the request body. */
function parseQuery(body) {
  const rawQuery = String(body?.query ?? "").trim();
  if (!rawQuery) throw badRequest("query is required", "MISSING_QUERY");
  if (rawQuery.length > MAX_QUERY_LENGTH) {
    throw badRequest(`query must be <= ${MAX_QUERY_LENGTH} characters`, "QUERY_TOO_LONG");
  }
  // Strip ASCII control characters: a prompt-injection surface with no
  // legitimate use in a natural-language city question.
  return { rawQuery, userQuery: rawQuery.replace(/[\x00-\x1F\x7F]/g, "") };
}

/** Returns the requested session id ("" for a new conversation), or throws 400. */
function parseSessionId(raw) {
  const sessionId = String(raw ?? "").trim();
  if (sessionId && !SESSION_ID_RE.test(sessionId)) {
    throw badRequest("Invalid sessionId", "INVALID_SESSION_ID");
  }
  return sessionId;
}

/**
 * POST /api/ai/query — body `{ query, sessionId? }`.
 *
 * Answers with tool-using Claude. Pass the returned `sessionId` back to continue
 * the same thread. Session history and an audit log are written fire-and-forget.
 * `toolCallTrace` is included outside production only, since it exposes
 * internal tool names and data shapes.
 */
async function runAiQuery(req, res) {
  if (!AI_ENABLED) throw serviceUnavailable("AI features are currently disabled.", "AI_DISABLED");

  const { rawQuery, userQuery } = parseQuery(req.body);
  const requestedSessionId = parseSessionId(req.body?.sessionId);
  const sessionId = requestedSessionId || randomUUID();
  const history = requestedSessionId ? await loadSessionMessages(sessionId) : [];

  const { response, toolCallTrace } = await answerQuery({ userQuery, history });

  saveSessionMessages(
    sessionId,
    [...history, { role: "user", content: userQuery }, { role: "assistant", content: response }],
    req.user?.sub,
  ).catch((err) => console.error("[ai_sessions] write failed:", err.message));

  writeAuditLog({ query: rawQuery, response, toolCallTrace, sessionId })
    .catch((err) => console.error("[ai_logs] write failed:", err.message));

  res.json({
    response,
    ...(NODE_ENV === "production" ? {} : { toolCallTrace }),
    sessionId,
  });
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

  if (session.userId && session.userId !== (req.user?.sub ?? null)) {
    throw forbidden("Session belongs to another user");
  }

  res.json({ sessionId, messages: session.messages ?? [] });
}

module.exports = { getAiStatus, runAiQuery, getAiSession };
