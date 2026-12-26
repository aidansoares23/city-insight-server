const { db } = require("../config/firebase");
const { AppError } = require("../lib/errors");
const { updatedTimestamp } = require("../lib/timestamps");
const { parseInterests, INTEREST_KEYS } = require("../lib/interests");
const { fetchAllCityRows } = require("./cityService");
const { createTtlCache } = require("../lib/ttlCache");

// Home city and interests for Ask, so asking several questions in a row costs one read.
const askContextCache = createTtlCache({ ttlMs: 10 * 60 * 1000, maxEntries: 1000 });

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
  askContextCache.delete(String(userId));
  return slug ?? null;
}

/** Replaces the user's interests. 400 for keys outside the fixed list. */
async function setInterests({ userId, interests }) {
  const parsed = parseInterests(interests);
  if (!parsed) {
    throw new AppError(`interests must be a list drawn from: ${INTEREST_KEYS.join(", ")}`, { status: 400, code: "VALIDATION_ERROR" });
  }
  await updateUser(userId, { interests: parsed });
  askContextCache.delete(String(userId));
  return parsed;
}

/** Clears the new-answers marker once the user has seen their questions. */
async function markAnswersSeen({ userId }) {
  await updateUser(userId, { unreadAnswers: 0 });
}

/**
 * What Ask may know about a signed-in user: `{ homeCity, interests }`, both from fixed
 * lists (a covered city's slug, interest keys). Empty on any failure: it's a nicety.
 */
async function getAskContext(userId) {
  if (!userId) return { homeCity: null, interests: [] };
  try {
    return await askContextCache.getOrLoad(String(userId), async () => {
      const snap = await db.collection("users").doc(String(userId)).get();
      const data = snap.exists ? snap.data() || {} : {};
      return {
        homeCity: typeof data.homeCity === "string" ? data.homeCity : null,
        interests: parseInterests(Array.isArray(data.interests) ? data.interests : []) ?? [],
      };
    });
  } catch (err) {
    console.warn("[ask] couldn't read the user's preferences:", err.message);
    return { homeCity: null, interests: [] };
  }
}

/** Drops a user's cached Ask context (account deletion). */
function forgetAskContext(userId) {
  askContextCache.delete(String(userId));
}

module.exports = { setHomeCity, setInterests, markAnswersSeen, getAskContext, forgetAskContext };
