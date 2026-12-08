/**
 * Keeps the most recent server errors (5xx) in Firestore for the admin overview.
 * Capped at MAX_PER_MINUTE writes so an outage can't flood the collection.
 * Never throws.
 */
const MAX_PER_MINUTE = 20;
let windowStart = 0;
let writtenInWindow = 0;

function recordServerError({ method, path, status, code, message }) {
  if (process.env.NODE_ENV === "test") return;
  const now = Date.now();
  if (now - windowStart > 60_000) {
    windowStart = now;
    writtenInWindow = 0;
  }
  if (writtenInWindow >= MAX_PER_MINUTE) return;
  writtenInWindow += 1;
  try {
    const { db, admin } = require("../../config/firebase");
    db.collection("error_logs")
      .add({
        method: String(method || ""),
        // Paths only: query strings can carry user input.
        path: String(path || "").split("?")[0].slice(0, 200),
        status: Number(status) || 500,
        code: String(code || "").slice(0, 60),
        message: String(message || "").slice(0, 500),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      })
      .catch((err) => console.error("[error_logs] write failed:", err.message));
  } catch (err) {
    console.error("[error_logs] record failed:", err.message);
  }
}

module.exports = { recordServerError, MAX_PER_MINUTE };
