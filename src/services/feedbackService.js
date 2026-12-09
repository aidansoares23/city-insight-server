const { db, admin } = require("../config/firebase");
const { AppError, badRequest } = require("../lib/errors");

/**
 * Visitor feedback ("Send feedback" in the site footer), stored in `feedback` and
 * listed on the admin overview. Anyone can send it. Only whether the sender was
 * signed in is kept, not who: feedback isn't tied to an account, so it needs no
 * clean-up when one is deleted.
 */
const MAX_MESSAGE = 2000;
const MAX_CONTACT = 200;
/**
 * Site-wide ceiling per UTC day, on top of the per-IP limit: a cheap backstop if many
 * IPs spam the form. Per process, so it resets on restart, which is fine for a backstop.
 */
const MAX_PER_DAY = 200;
const daily = { day: "", count: 0 };

/** Counts one submission against today's ceiling; throws 429 once it's reached. */
function takeDailySlot(now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  if (daily.day !== day) Object.assign(daily, { day, count: 0 });
  if (daily.count >= MAX_PER_DAY) {
    throw new AppError("We're getting a lot of feedback right now. Please try again tomorrow.", { status: 429, code: "FEEDBACK_BUSY" });
  }
  daily.count += 1;
}

/** Validates and stores one piece of feedback. Returns its id. */
async function submitFeedback({ message, page, contact, signedIn = false } = {}) {
  const text = typeof message === "string" ? message.trim() : "";
  if (text.length < 3) throw badRequest("Please write a few words.");
  if (text.length > MAX_MESSAGE) throw badRequest(`Please keep it under ${MAX_MESSAGE} characters.`);
  const reachAt = typeof contact === "string" ? contact.trim().slice(0, MAX_CONTACT) : "";
  // Paths only: a query string could carry someone's search or other input.
  const path = typeof page === "string" ? page.split("?")[0].slice(0, 200) : "";
  takeDailySlot();
  const ref = await db.collection("feedback").add({
    message: text,
    page: path.startsWith("/") ? path : null,
    contact: reachAt || null,
    signedIn: signedIn === true,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return ref.id;
}

module.exports = { submitFeedback, MAX_MESSAGE, MAX_PER_DAY };
