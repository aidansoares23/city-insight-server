/**
 * Suspended accounts can still sign in and read, but can't write reviews,
 * react, or use Ask. The set of suspended ids is cached for a minute so the
 * check costs no Firestore read per request; admin actions update it at once.
 */
// Admin changes apply to this instance at once, so the reload only catches changes made
// elsewhere; every 5 minutes keeps it to ~300 reads a day (free-tier Firestore).
const REFRESH_MS = 5 * 60_000;
let suspended = new Set();
let loadedAt = 0;
let loading = null;

async function load() {
  const { db } = require("../../config/firebase");
  const snap = await db.collection("users").where("suspended", "==", true).select().get();
  suspended = new Set(snap.docs.map((d) => d.id));
  loadedAt = Date.now();
}

/** Whether a user id is suspended. Fails open (false) if Firestore is unreachable. */
async function isSuspended(uid) {
  if (!uid) return false;
  if (Date.now() - loadedAt > REFRESH_MS) {
    loading ??= load()
      .catch((err) => console.error("[suspension] load failed:", err.message))
      .finally(() => {
        loading = null;
      });
    await loading;
  }
  return suspended.has(uid);
}

/** Applies an admin's change to the cache immediately. */
function setSuspendedLocal(uid, value) {
  if (value) suspended.add(uid);
  else suspended.delete(uid);
}

/** Express middleware (after requireAuth): 403 ACCOUNT_SUSPENDED for suspended users. */
async function rejectSuspended(req, res, next) {
  if (process.env.NODE_ENV === "test") return next();
  if (await isSuspended(req.user?.sub)) {
    return res.status(403).json({
      error: { code: "ACCOUNT_SUSPENDED", message: "This account can't post or use Ask right now." },
    });
  }
  return next();
}

/** For tests: replace the cached set. */
function _setForTest(ids) {
  suspended = new Set(ids);
  loadedAt = Date.now();
}

module.exports = { isSuspended, setSuspendedLocal, rejectSuspended, _setForTest };
