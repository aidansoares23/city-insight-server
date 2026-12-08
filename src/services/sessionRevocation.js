/**
 * Server-side session revocation for the stateless session JWT.
 *
 * Each `users/{uid}` doc may carry `sessionsValidAfter` (ms). A session token whose
 * `iat` (issued-at, seconds) is before that second is dead. Setting it to "now"
 * ends every existing session for that user: "sign out everywhere", suspension.
 * A deleted account has no user doc, so its old cookies stop working too; login
 * creates the doc before issuing a token, so a real session always has one.
 *
 * The value is cached per user for a minute, so this costs at most one read per
 * signed-in user per minute per server instance. Revoking on this instance takes
 * effect at once; another instance (if there ever is one) catches up within the TTL.
 */
const TTL_MS = 60 * 1000;
const MAX_ENTRIES = 5000;

/** uid -> { validAfter: number|null (null = no user doc), at: ms } */
const cache = new Map();
/** uid -> count of revocations/deletions on this instance; a read that started before one must not overwrite it. */
const writes = new Map();

function db() {
  return require("../config/firebase").db;
}

function remember(uid, validAfter, now = Date.now()) {
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(uid, { validAfter, at: now });
}

/**
 * The user's `sessionsValidAfter` in ms (0 when never set), or null if the user
 * doc does not exist. Fails open (0) when Firestore can't be reached, like the
 * suspension check: the rest of the request needs Firestore anyway.
 */
async function sessionsValidAfter(uid, { now = Date.now() } = {}) {
  const hit = cache.get(uid);
  if (hit && now - hit.at < TTL_MS) return hit.validAfter;
  const writesBefore = writes.get(uid) || 0;
  try {
    const snap = await db().collection("users").doc(uid).get();
    // A revocation or deletion landed while we were reading: it is newer than what we read.
    // (Keep null: it means the account was deleted. `?? 0` would turn that into "allowed".)
    if ((writes.get(uid) || 0) !== writesBefore) {
      const latest = cache.get(uid);
      return latest ? latest.validAfter : 0;
    }
    const validAfter = snap.exists ? Number(snap.get("sessionsValidAfter")) || 0 : null;
    remember(uid, validAfter, now);
    return validAfter;
  } catch (err) {
    console.error("[sessions] revocation check failed, allowing:", err.message);
    return 0;
  }
}

/** Whether a verified session (with `iat` in seconds) is still allowed. */
async function isSessionCurrent(user, opts) {
  if (!user?.sub) return false;
  const validAfter = await sessionsValidAfter(user.sub, opts);
  if (validAfter === null) return false; // account deleted
  if (!validAfter) return true;
  // Compare whole seconds: a token issued in the same second as a revocation
  // (a fresh sign-in right after "sign out everywhere") must still work.
  return Number(user.iat) >= Math.floor(validAfter / 1000);
}

/** Ends every existing session for `uid`. Returns the new cutoff (ms). */
async function revokeSessions(uid, { now = Date.now() } = {}) {
  await db().collection("users").doc(uid).set({ sessionsValidAfter: now }, { merge: true });
  writes.set(uid, (writes.get(uid) || 0) + 1);
  remember(uid, now, now);
  return now;
}

/** Call after deleting a user doc so this instance stops accepting its cookies at once. */
function forgetUser(uid) {
  writes.set(uid, (writes.get(uid) || 0) + 1);
  remember(uid, null);
}

/** Test helper. */
function clearSessionCache() {
  cache.clear();
  writes.clear();
}

module.exports = { sessionsValidAfter, isSessionCurrent, revokeSessions, forgetUser, clearSessionCache, TTL_MS };
