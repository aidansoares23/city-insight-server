/**
 * Browser errors reported by the client (POST /api/client-errors), kept in Firestore
 * for the admin overview. No IP address or account is stored. Each record expires
 * after 30 days (Firestore TTL policy on `expireAt`).
 *
 * Writes are capped per instance so a broken deploy can't spend the free write quota:
 * the same page + message is written at most once an hour, and at most MAX_PER_MINUTE
 * and MAX_PER_DAY records in total.
 */
const { NODE_ENV } = require("../../config/env");
const { badRequest } = require("../../lib/errors");

const COLLECTION = "client_errors";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEDUPE_MS = 60 * 60 * 1000;
const MAX_PER_MINUTE = 10;
const MAX_PER_DAY = 200;
const SOURCES = new Set(["window", "promise", "render"]);

/** Validates and trims a report body; throws 400 when it isn't one. */
function parseReport(body) {
  const message = typeof body?.message === "string" ? body.message.trim().slice(0, 300) : "";
  if (!message) throw badRequest("message is required");
  const text = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  return {
    message,
    stack: text(body.stack, 1500),
    // Paths only: query strings can carry user input.
    page: (text(body.page, 200) || "/").split(/[?#]/)[0],
    source: SOURCES.has(body.source) ? body.source : "window",
    build: text(body.build, 40) || "unknown",
  };
}

/** Creates a recorder with its own caps; `write` and `now` are injectable for tests. */
function createClientErrorLog({ write = defaultWrite, now = () => Date.now() } = {}) {
  const lastWritten = new Map(); // page|message -> time
  let minuteStart = 0;
  let inMinute = 0;
  let dayStart = 0;
  let inDay = 0;

  /** Returns true when the report was written. */
  return function recordClientError(report) {
    const t = now();
    const key = `${report.page}|${report.message}`;
    if (t - (lastWritten.get(key) ?? -Infinity) < DEDUPE_MS) return false;
    if (t - minuteStart >= 60_000) [minuteStart, inMinute] = [t, 0];
    if (t - dayStart >= 86_400_000) [dayStart, inDay] = [t, 0];
    if (inMinute >= MAX_PER_MINUTE || inDay >= MAX_PER_DAY) return false;
    inMinute += 1;
    inDay += 1;
    if (lastWritten.size > 1000) lastWritten.clear();
    lastWritten.set(key, t);
    write(report, t);
    return true;
  };
}

function defaultWrite(report, t) {
  if (NODE_ENV === "test") return; // tests never write logs to a real database
  try {
    const { db, admin } = require("../../config/firebase");
    db.collection(COLLECTION)
      .add({
        ...report,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        expireAt: admin.firestore.Timestamp.fromMillis(t + TTL_MS),
      })
      .catch((err) => console.error("[client_errors] write failed:", err.message));
  } catch (err) {
    console.error("[client_errors] record failed:", err.message);
  }
}

const recordClientError = createClientErrorLog();

module.exports = { COLLECTION, parseReport, createClientErrorLog, recordClientError, MAX_PER_MINUTE };
