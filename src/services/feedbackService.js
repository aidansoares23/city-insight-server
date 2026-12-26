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
const MAX_STEPS = 2000;

/** The optional "Add details" choices. Anything else is dropped, not rejected. */
const KINDS = new Set(["bug", "data", "idea", "other"]);
const IMPACTS = new Set(["minor", "annoying", "blocking"]);

/**
 * The optional details a sender chose to add, cleaned. Unknown or malformed values
 * are dropped rather than refused: the message is what matters.
 * Device info is only ever sent when the sender ticks the box.
 */
function cleanDetails({ kind, impact, steps, device } = {}) {
  const out = {};
  if (KINDS.has(kind)) out.kind = kind;
  if (IMPACTS.has(impact)) out.impact = impact;
  const stepsText = typeof steps === "string" ? steps.trim().slice(0, MAX_STEPS) : "";
  if (stepsText) out.steps = stepsText;
  if (device && typeof device === "object") {
    const browser = typeof device.browser === "string" ? device.browser.trim().slice(0, 300) : "";
    const viewport = typeof device.viewport === "string" && /^\d{2,5}x\d{2,5}$/.test(device.viewport) ? device.viewport : "";
    if (browser || viewport) out.device = { browser: browser || null, viewport: viewport || null };
  }
  return out;
}
/**
 * Site-wide ceilings per UTC day, on top of the per-IP limit: a cheap backstop if many
 * IPs spam the form. Signed-in senders have their own allowance, so anonymous spam
 * can't use up the day and shut out people with accounts. Per process, so they reset
 * on restart, which is fine for a backstop.
 */
const MAX_PER_DAY = 200;
const MAX_SIGNED_IN_PER_DAY = 500;
const daily = { day: "", anonymous: 0, signedIn: 0 };

/** Counts one submission against today's ceiling for its kind of sender; throws 429 once it's reached. */
function takeDailySlot(signedIn, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  if (daily.day !== day) Object.assign(daily, { day, anonymous: 0, signedIn: 0 });
  const key = signedIn ? "signedIn" : "anonymous";
  if (daily[key] >= (signedIn ? MAX_SIGNED_IN_PER_DAY : MAX_PER_DAY)) {
    throw new AppError("We're getting a lot of feedback right now. Please try again tomorrow.", { status: 429, code: "FEEDBACK_BUSY" });
  }
  daily[key] += 1;
}

/** Validates and stores one piece of feedback. Returns its id. */
async function submitFeedback({ message, page, contact, details, signedIn = false } = {}) {
  const text = typeof message === "string" ? message.trim() : "";
  if (text.length < 3) throw badRequest("Please write a few words.");
  if (text.length > MAX_MESSAGE) throw badRequest(`Please keep it under ${MAX_MESSAGE} characters.`);
  const reachAt = typeof contact === "string" ? contact.trim().slice(0, MAX_CONTACT) : "";
  // Paths only: a query string could carry someone's search or other input.
  const path = typeof page === "string" ? page.split("?")[0].slice(0, 200) : "";
  takeDailySlot(signedIn === true);
  const ref = await db.collection("feedback").add({
    message: text,
    page: path.startsWith("/") ? path : null,
    contact: reachAt || null,
    ...cleanDetails(details),
    signedIn: signedIn === true,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return ref.id;
}

module.exports = { submitFeedback, MAX_MESSAGE, MAX_PER_DAY, MAX_SIGNED_IN_PER_DAY };
