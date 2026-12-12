const { db } = require("../config/firebase");
const { AppError } = require("../lib/errors");
const { updatedTimestamp } = require("../lib/timestamps");
const { parseInterests, INTEREST_KEYS } = require("../lib/interests");
const { fetchAllCityRows } = require("./cityService");

/**
 * Account personalization stored on the user doc: home city, interests, and the count
 * of new answers to the user's questions. GET /api/me already reads that doc, so none
 * of this costs an extra read per page.
 */

/**
 * update(), not set(): if the account was deleted mid-request, don't bring the doc
 * back (a recreated doc without a session cutoff would revive old cookies).
 */
async function updateUser(userId, patch) {
  try {
    await db.collection("users").doc(String(userId)).update({ ...patch, ...updatedTimestamp() });
  } catch (err) {
    if (err?.code === 5 || err?.code === "not-found") {
      throw new AppError("This session has ended. Please sign in again.", { status: 401, code: "UNAUTHENTICATED" });
    }
    throw err;
  }
}

/** Sets (or with null, clears) the user's home city. 404 for a city we don't cover. */
async function setHomeCity({ userId, slug }) {
  if (slug != null) {
    const rows = await fetchAllCityRows();
    if (!rows.some((r) => r.id === slug)) throw new AppError("City not found", { status: 404, code: "CITY_NOT_FOUND" });
  }
  await updateUser(userId, { homeCity: slug ?? null });
  return slug ?? null;
}

/** Replaces the user's interests. 400 for keys outside the fixed list. */
async function setInterests({ userId, interests }) {
  const parsed = parseInterests(interests);
  if (!parsed) {
    throw new AppError(`interests must be a list drawn from: ${INTEREST_KEYS.join(", ")}`, { status: 400, code: "VALIDATION_ERROR" });
  }
  await updateUser(userId, { interests: parsed });
  return parsed;
}

/** Clears the new-answers marker once the user has seen their questions. */
async function markAnswersSeen({ userId }) {
  await updateUser(userId, { unreadAnswers: 0 });
}

module.exports = { setHomeCity, setInterests, markAnswersSeen };
