const { admin, db } = require("../../config/firebase");

const SESSIONS = "ai_sessions";
const LOGS = "ai_logs";
const MAX_SESSION_MESSAGES = 40; // 20 user + 20 assistant turns

/** Session ids are server-issued UUIDs. */
const SESSION_ID_RE = /^[0-9a-f-]{36}$/;

/**
 * Fetches the persisted message history for a session.
 * Returns an empty array when the session does not exist or on read error,
 * so callers can treat missing and new sessions identically.
 */
async function loadSessionMessages(sessionId) {
  try {
    const snap = await db.collection(SESSIONS).doc(sessionId).get();
    return snap.exists ? (snap.data().messages ?? []) : [];
  } catch (err) {
    console.error("[ai_sessions] load failed:", err.message);
    return [];
  }
}

/** Returns the raw session document data, or null if it doesn't exist. */
async function getSession(sessionId) {
  const snap = await db.collection(SESSIONS).doc(sessionId).get();
  return snap.exists ? snap.data() : null;
}

/**
 * Writes the message history back, trimming the oldest turn-pairs until it fits
 * within MAX_SESSION_MESSAGES. Callers fire-and-forget with `.catch()`.
 */
async function saveSessionMessages(sessionId, messages, userId) {
  let history = messages;
  while (history.length > MAX_SESSION_MESSAGES && history.length >= 2) {
    history = history.slice(2); // drop the oldest user+assistant pair
  }
  await db.collection(SESSIONS).doc(sessionId).set(
    {
      messages: history,
      userId: userId ?? null,
      lastActiveAt: admin.firestore.FieldValue.serverTimestamp(),
      turnCount: admin.firestore.FieldValue.increment(1),
    },
    { merge: true },
  );
}

/** Appends a full audit record (including the tool-call trace) to ai_logs. */
async function writeAuditLog({ query, response, toolCallTrace, sessionId, userId = null, usage = null, model = null }) {
  await db.collection(LOGS).add({
    query,
    response,
    toolCallTrace,
    sessionId,
    userId,
    model,
    ...(usage ? { usage } : {}),
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

module.exports = {
  SESSION_ID_RE,
  loadSessionMessages,
  getSession,
  saveSessionMessages,
  writeAuditLog,
};
