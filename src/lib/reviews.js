const crypto = require("crypto");
const { isPlainObject } = require("./objects");

const REQUIRED_RATING_KEYS = [
  "safety",
  "affordability",
  "walkability",
  "cleanliness",
  "overall",
];
const MAX_COMMENT_LEN = 800;

// Optional short answers that turn a rating into something you can't get from a
// search: what surprised the writer, a spot most people miss, who the city suits.
const ANSWER_KEYS = ["surprise", "hiddenGem", "goodFor"];
const MAX_ANSWER_LEN = 300;
// How the writer knows the city; shown next to their review as context.
const CONNECTIONS = ["live", "lived", "visited"];
const MAX_YEARS = 80;

/**
 * Generates a deterministic 32-char review document ID from `userId` and `cityId`
 * using SHA-256 HMAC with `REVIEW_ID_SALT`. Ensures one review per user per city.
 */
function makeReviewId(userId, cityId) {
  const salt = process.env.REVIEW_ID_SALT;
  if (!salt) throw new Error("Missing REVIEW_ID_SALT in env");

  return crypto
    .createHmac("sha256", salt)
    .update(`${userId}:${cityId}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Validates that `ratings` is a plain object containing all required keys as finite integers in [1, 10].
 * @returns {string[]} array of error messages; empty if valid
 */
function validateRatings(ratings) {
  const errors = [];
  if (!isPlainObject(ratings)) return ["ratings is required (object)"];

  for (const key of REQUIRED_RATING_KEYS) {
    const rating = ratings[key];

    if (typeof rating !== "number" || !Number.isFinite(rating)) {
      errors.push(`ratings.${key} must be a finite number`);
      continue;
    }
    if (!Number.isInteger(rating))
      errors.push(`ratings.${key} must be an integer`);
    if (rating < 1 || rating > 10)
      errors.push(`ratings.${key} must be between 1 and 10`);
  }
  return errors;
}

/**
 * Validates the full review request body: ratings (via `validateRatings`), optional comment
 * (≤ 800 chars), optional short answers (≤ 300 each) and optional connection to the city.
 * @returns {{ ok: boolean, errors: string[] }}
 */
function validateReviewBody(body) {
  const errors = [];
  if (!isPlainObject(body)) {
    return { ok: false, errors: ["Body must be an object"] };
  }

  errors.push(...validateRatings(body.ratings));

  if (body.comment != null) {
    if (typeof body.comment !== "string") {
      errors.push("comment must be a string or null");
    } else if (body.comment.length > MAX_COMMENT_LEN) {
      errors.push(`comment must be <= ${MAX_COMMENT_LEN} chars`);
    }
  }

  if (body.answers != null) {
    if (!isPlainObject(body.answers)) errors.push("answers must be an object or null");
    else {
      for (const key of Object.keys(body.answers)) {
        if (!ANSWER_KEYS.includes(key)) errors.push(`answers.${key} is not a known question`);
      }
      for (const key of ANSWER_KEYS) {
        const v = body.answers[key];
        if (v == null) continue;
        if (typeof v !== "string") errors.push(`answers.${key} must be a string or null`);
        else if (v.length > MAX_ANSWER_LEN) errors.push(`answers.${key} must be <= ${MAX_ANSWER_LEN} chars`);
      }
    }
  }

  if (body.connection != null) {
    if (!isPlainObject(body.connection)) errors.push("connection must be an object or null");
    else {
      const { kind, years } = body.connection;
      if (!CONNECTIONS.includes(kind)) errors.push(`connection.kind must be one of ${CONNECTIONS.join(", ")}`);
      if (years != null) {
        if (!Number.isInteger(years) || years < 0 || years > MAX_YEARS) {
          errors.push(`connection.years must be a whole number from 0 to ${MAX_YEARS}`);
        } else if (kind === "visited") errors.push("connection.years only applies to live or lived");
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Coerces all required rating keys to finite rounded integers; missing/invalid keys default to `0`. */
function normalizeIncomingRatings(ratings) {
  const normalized = {};
  for (const key of REQUIRED_RATING_KEYS) {
    normalized[key] = Number.isFinite(Number(ratings?.[key]))
      ? Math.round(Number(ratings[key]))
      : 0;
  }
  return normalized;
}

/** Trims a comment string; returns `null` if the input is null/undefined or empty after trimming. */
function normalizeIncomingComment(comment) {
  if (comment == null) return null;
  const trimmed = String(comment).trim();
  return trimmed ? trimmed : null;
}

/** Trimmed answers with empty ones dropped; `null` when none are left. */
function normalizeIncomingAnswers(answers) {
  if (!isPlainObject(answers)) return null;
  const out = {};
  for (const key of ANSWER_KEYS) {
    const v = typeof answers[key] === "string" ? answers[key].trim() : "";
    if (v) out[key] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** `{ kind, years }` (years only for live/lived), or `null`. Assumes the body was validated. */
function normalizeIncomingConnection(connection) {
  if (!isPlainObject(connection) || !CONNECTIONS.includes(connection.kind)) return null;
  const years = connection.kind !== "visited" && Number.isInteger(connection.years) ? connection.years : null;
  return { kind: connection.kind, years };
}

module.exports = {
  ANSWER_KEYS,
  CONNECTIONS,
  normalizeIncomingAnswers,
  normalizeIncomingConnection,
  REQUIRED_RATING_KEYS,
  makeReviewId,
  validateReviewBody,
  normalizeIncomingRatings,
  normalizeIncomingComment,
};
