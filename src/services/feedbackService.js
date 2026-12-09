const { db, admin } = require("../config/firebase");
const { badRequest } = require("../lib/errors");

/**
 * Visitor feedback ("Send feedback" in the site footer), stored in `feedback` and
 * listed on the admin overview. Anyone can send it; a signed-in user's id is kept.
 */
const MAX_MESSAGE = 2000;
const MAX_CONTACT = 200;

/** Validates and stores one piece of feedback. Returns its id. */
async function submitFeedback({ message, page, contact, userId = null } = {}) {
  const text = typeof message === "string" ? message.trim() : "";
  if (text.length < 3) throw badRequest("Please write a few words.");
  if (text.length > MAX_MESSAGE) throw badRequest(`Please keep it under ${MAX_MESSAGE} characters.`);
  const reachAt = typeof contact === "string" ? contact.trim().slice(0, MAX_CONTACT) : "";
  // Paths only: a query string could carry someone's search or other input.
  const path = typeof page === "string" ? page.split("?")[0].slice(0, 200) : "";
  const ref = await db.collection("feedback").add({
    message: text,
    page: path.startsWith("/") ? path : null,
    contact: reachAt || null,
    userId: userId ? String(userId).slice(0, 128) : null,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return ref.id;
}

module.exports = { submitFeedback, MAX_MESSAGE };
