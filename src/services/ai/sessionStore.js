const { admin, db } = require("../../config/firebase");

const SESSIONS = "ai_sessions";
const LOGS = "ai_logs";
const MAX_SESSION_MESSAGES = 40; // 20 user + 20 assistant turns

/** Session ids are server-issued UUIDs. */
const SESSION_ID_RE = /^[0-9a-f-]{36}$/;

/** Returns the raw session document data, or null if it doesn't exist. */
async function getSession(sessionId) {
  const snap = await db.collection(SESSIONS).doc(sessionId).get();
  return snap.exists ? snap.data() : null;
}

/**
 * Writes the message history back, trimming the oldest turn-pairs until it fits
 * within MAX_SESSION_MESSAGES. Callers fire-and-forget with `.catch()`.
 */
async function saveSessionMessages(sessionId, messages, userId, { title = null } = {}) {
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
      // Set once, on a conversation's first turn: older turns get trimmed from `messages`.
      ...(title ? { title, createdAt: admin.firestore.FieldValue.serverTimestamp() } : {}),
    },
    { merge: true },
  );
}

const TITLE_MAX = 80;

/** A short, single-line label for a conversation from its first question. */
function titleFrom(text) {
  const oneLine = String(text || "").replace(/\s+/g, " ").trim();
  return oneLine.length > TITLE_MAX ? `${oneLine.slice(0, TITLE_MAX - 1).trimEnd()}…` : oneLine;
}

const toMillis = (ts) => (typeof ts?.toMillis === "function" ? ts.toMillis() : 0);
const toIso = (ts) => (typeof ts?.toDate === "function" ? ts.toDate().toISOString() : null);

/** One row of the "past chats" list. Older sessions have no stored title: use their first question. */
function summarizeSession(id, data) {
  const messages = Array.isArray(data?.messages) ? data.messages : [];
  const firstQuestion = messages.find((m) => m?.role === "user")?.content;
  return {
    sessionId: id,
    title: data?.title || titleFrom(firstQuestion) || "Untitled chat",
    lastActiveAt: toIso(data?.lastActiveAt),
    turns: Number(data?.turnCount) || Math.ceil(messages.length / 2),
  };
}

/**
 * The user's conversations, most recent first. Filters on userId alone and sorts
 * here, so no composite index is needed (a user has at most a few hundred).
 */
async function listUserSessions(userId, { limit = 30 } = {}) {
  if (!userId) return [];
  const snap = await db.collection(SESSIONS).where("userId", "==", userId).limit(500).get();
  return snap.docs
    .sort((a, b) => toMillis(b.get("lastActiveAt")) - toMillis(a.get("lastActiveAt")))
    .slice(0, limit)
    .map((d) => summarizeSession(d.id, d.data()));
}

async function deleteSession(sessionId) {
  await db.collection(SESSIONS).doc(sessionId).delete();
}

/** How long an ai_logs record is kept. Firestore's TTL policy on `expireAt` deletes it after this. */
const AUDIT_LOG_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Appends a full audit record (including the tool-call trace) to ai_logs. Records carry
 * the user id (admin spend per user, deleted with the account) and an `expireAt` 90 days out.
 */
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
    expireAt: admin.firestore.Timestamp.fromMillis(Date.now() + AUDIT_LOG_TTL_MS),
  });
}

module.exports = {
  AUDIT_LOG_TTL_MS,
  SESSION_ID_RE,
  getSession,
  saveSessionMessages,
  writeAuditLog,
  listUserSessions,
  deleteSession,
  summarizeSession,
  titleFrom,
};
