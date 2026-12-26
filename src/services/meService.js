const { db, admin } = require("../config/firebase");
const { serverTimestamps, updatedTimestamp } = require("../lib/timestamps");
const { tsToIso } = require("../lib/firestore");
const { deleteMyReviewForCity } = require("./reviewService");
const { invalidateReviewLists } = require("./reviewListCache");
const { AppError } = require("../lib/errors");
const { hasBlockedWordsInName, BLOCKED_TEXT_MESSAGE } = require("../lib/textFilter");
const { forgetUser } = require("./sessionRevocation");
const { forgetAskContext } = require("./personalService");
const { deleteUserPlans } = require("./planService");
const { SUSPENDED_COLLECTION } = require("./admin/suspension");
const { parseLivabilityWeights } = require("../lib/livabilityWeights");
const { deleteUserQuestions } = require("./questionService");
const { cleanUserText } = require("../lib/userText");
const { fetchAllCityRows } = require("./cityService");

/**
 * Creates or updates the authenticated user's Firestore document from their JWT claims.
 * Sets `createdAt`/`updatedAt` server timestamps on first write; only `updatedAt` on subsequent writes.
 * @param {{ sub: string, email?: string, name?: string, picture?: string }} userClaims
 * @returns {Promise<{ created: boolean, user: object|null, sub: string }>}
 */
async function upsertMeFromAuthClaims(userClaims) {
  const sub = userClaims?.sub;
  if (!sub) throw new AppError("Missing user identity", { status: 401, code: "UNAUTHENTICATED" });

  const userRef = db.collection("users").doc(sub);
  const snap = await userRef.get();

  const base = {
    uid: sub,
    email: userClaims.email || null,
    displayName: userClaims.name || null,
    picture: userClaims.picture || null,
    emailVerified: userClaims.emailVerified ?? false,
  };

  if (!snap.exists) {
    // A new account (or one re-created after deletion) starts with a fresh session
    // cutoff, so a cookie left over from a deleted account with the same Google id
    // can't come back to life. A suspension outlives deletion (suspended_users).
    const record = await db.collection(SUSPENDED_COLLECTION).doc(sub).get();
    const kept = record.exists ? record.data() || {} : null;
    const carried = kept ? { suspended: true, suspendedAt: kept.suspendedAt ?? null, suspendedBy: kept.suspendedBy ?? null } : {};
    await userRef.set({ ...base, ...carried, sessionsValidAfter: Date.now(), ...serverTimestamps() }, { merge: true });
    const savedSnap = await userRef.get();
    return { created: true, user: savedSnap.data() || null, sub };
  }

  // Only write if a claim field has actually changed — avoids a Firestore write on every GET /me
  const existing = snap.data() || {};
  const existingCustomized = existing?.displayNameCustomized === true;
  if (existingCustomized) {
    base.displayName = existing.displayName;
  }
  const changed =
    existing.email !== base.email ||
    (!existingCustomized && existing.displayName !== base.displayName) ||
    existing.picture !== base.picture ||
    existing.emailVerified !== base.emailVerified;

  if (changed) {
    await userRef.set({ ...base, ...updatedTimestamp() }, { merge: true });
  }

  return { created: false, user: changed ? (await userRef.get()).data() || null : existing, sub };
}

/**
 * Returns up to `limit` reviews authored by `userId`, ordered by most recently updated.
 * @param {{ userId: string, limit?: number }} options - limit capped at 100
 * @returns {Promise<object[]>}
 */
async function listMyReviews({ userId, limit = 50 }) {
  const uid = String(userId || "").trim();
  if (!uid) throw new AppError("Missing user identity", { status: 401, code: "UNAUTHENTICATED" });

  const safeLimit = Math.min(Number(limit) || 50, 100);

  const snap = await db
    .collection("reviews")
    .where("userId", "==", uid)
    .orderBy("updatedAt", "desc")
    .limit(safeLimit)
    .get();

  return snap.docs.map((d) => {
    const data = d.data() || {};
    return {
      id: d.id,
      cityId: data.cityId,
      ratings: data.ratings,
      comment: data.comment ?? null,
      isEdited: data.isEdited ?? false,
      createdAt: tsToIso(data.createdAt),
      updatedAt: tsToIso(data.updatedAt),
    };
  });
}

/** Deletes every doc returned by `query`, in batches of up to 500 writes. */
async function deleteQueryResults(query) {
  const snap = await query.get();
  for (let i = 0; i < snap.docs.length; i += 500) {
    const batch = db.batch();
    snap.docs.slice(i, i + 500).forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }
  return snap.docs.length;
}

/**
 * Runs best-effort cleanup steps. Each step's failure is logged and never
 * blocks the others (sync throws are caught too, via the async wrapper).
 */
async function bestEffort(uid, steps) {
  const results = await Promise.allSettled(Object.values(steps).map((fn) => (async () => fn())()));
  Object.keys(steps).forEach((name, i) => {
    if (results[i].status === "rejected") {
      console.error(`[deleteAccount] ${name} cleanup failed for uid=${uid}:`, results[i].reason?.message);
    }
  });
}

/**
 * Permanently deletes the user's account and everything tied to it:
 * reviews (through `deleteMyReviewForCity`, so city stats stay correct),
 * favorites, the reactions they left, their questions and answers to locals, their AI
 * sessions and AI quota doc.
 * @param {{ userId: string }} options
 * @returns {Promise<{ deleted: true }>}
 */
async function deleteAccount({ userId }) {
  const uid = String(userId || "").trim();
  if (!uid) throw new AppError("Missing user identity", { status: 401, code: "UNAUTHENTICATED" });

  const snap = await db.collection("reviews").where("userId", "==", uid).limit(5000).get();

  // Parallel, and allSettled so one transient failure doesn't block the rest.
  // NOT_FOUND means the review is already gone — safe to ignore.
  const results = await Promise.allSettled(
    snap.docs
      .map((doc) => doc.data()?.cityId)
      .filter(Boolean)
      .map((cityId) => deleteMyReviewForCity({ cityId, userId: uid })),
  );

  const failures = results.filter(
    (r) => r.status === "rejected" && r.reason?.code !== "NOT_FOUND",
  );
  if (failures.length > 0) {
    console.error(
      `[deleteAccount] ${failures.length} review deletion(s) failed for uid=${uid}:`,
      failures.map((f) => f.reason?.message ?? String(f.reason)),
    );
  }

  const userRef = db.collection("users").doc(uid);

  await bestEffort(uid, {
    // Firestore doesn't cascade-delete subcollections.
    favorites: async () => {
      const favSnap = await userRef.collection("favorites").get();
      await Promise.allSettled(favSnap.docs.map((doc) => doc.ref.delete()));
    },
    reactions: () => deleteQueryResults(db.collection("review_reactions").where("userId", "==", uid)),
    reports: () => deleteQueryResults(db.collection("review_reports").where("userId", "==", uid)),
    questionReports: () => deleteQueryResults(db.collection("question_reports").where("userId", "==", uid)),
    questions: () => deleteUserQuestions(uid),
    aiSessions: () => deleteQueryResults(db.collection("ai_sessions").where("userId", "==", uid)),
    // The audit log of their questions goes too (logs from before Dec 2026 carry no userId).
    aiLogs: () => deleteQueryResults(db.collection("ai_logs").where("userId", "==", uid)),
    aiQuota: () => db.collection("aiQuota").doc(uid).delete(),
    // Reviews an admin hid are kept aside in hidden_reviews; they go with the account.
    hiddenReviews: () => deleteQueryResults(db.collection("hidden_reviews").where("userId", "==", uid)),
    // Signed-out session records name the account; its sessions all end with the user doc anyway.
    signedOutSessions: () => deleteQueryResults(db.collection("revoked_sessions").where("uid", "==", uid)),
    movePlans: () => deleteUserPlans(uid),
    planQuota: () => db.collection("planQuota").doc(uid).delete(),
  });

  // Delete the user document regardless — a partially cleaned up account is
  // far better than a permanently blocked deletion.
  await userRef.delete();
  // Their reactions are gone, so cached reaction counts are wrong now.
  invalidateReviewLists();
  // With the doc gone, the account's session cookies are rejected everywhere.
  forgetUser(uid);
  forgetAskContext(uid);

  return { deleted: true };
}

/**
 * Returns all cities favorited by `userId`, ordered by most recently added.
 * @param {{ userId: string }} options
 * @returns {Promise<{ cityId: string, createdAt: string|null, savedAs: object|null }[]>}
 */
async function listMyFavorites({ userId }) {
  const uid = String(userId || "").trim();
  if (!uid) throw new AppError("Missing user identity", { status: 401, code: "UNAUTHENTICATED" });

  const snap = await db
    .collection("users")
    .doc(uid)
    .collection("favorites")
    .orderBy("createdAt", "desc")
    .limit(500)
    .get();

  return snap.docs.map((d) => ({
    cityId: d.id,
    createdAt: tsToIso(d.data()?.createdAt),
    savedAs: d.data()?.savedAs ?? null,
  }));
}

/**
 * Whether one city is in the user's favorites: a single read, for the city page.
 * @param {{ userId: string, citySlug: string }} options
 * @returns {Promise<{ cityId: string, favorited: boolean }>}
 */
async function isFavorite({ userId, citySlug }) {
  const uid = String(userId || "").trim();
  const slug = String(citySlug || "").trim();
  if (!uid) throw new AppError("Missing user identity", { status: 401, code: "UNAUTHENTICATED" });
  const snap = await db.collection("users").doc(uid).collection("favorites").doc(slug).get();
  return { cityId: slug, favorited: snap.exists };
}

/**
 * Adds a city to the user's favorites (idempotent).
 * @param {{ userId: string, citySlug: string }} options
 * @returns {Promise<{ cityId: string }>}
 */
async function addFavorite({ userId, citySlug }) {
  const uid = String(userId || "").trim();
  const slug = String(citySlug || "").trim();
  if (!uid) throw new AppError("Missing user identity", { status: 401, code: "UNAUTHENTICATED" });
  if (!slug) throw new AppError("Missing city slug", { status: 400, code: "INVALID_INPUT" });

  const citySnap = await db.collection("cities").doc(slug).get();
  if (!citySnap.exists) throw new AppError("City not found", { status: 404, code: "CITY_NOT_FOUND" });

  const ref = db.collection("users").doc(uid).collection("favorites").doc(slug);
  const snap = await ref.get();
  if (!snap.exists) {
    // What the city looked like when saved, so Account can say what's changed since.
    const row = (await fetchAllCityRows()).find((r) => r.id === slug);
    const savedAs = row ? { reviewCount: row.reviewCount ?? 0, medianRent: row.medianRent ?? null } : null;
    await ref.set({ cityId: slug, savedAs, ...serverTimestamps() });
  }
  return { cityId: slug };
}

/**
 * Removes a city from the user's favorites (idempotent).
 * @param {{ userId: string, citySlug: string }} options
 * @returns {Promise<{ deleted: true }>}
 */
async function removeFavorite({ userId, citySlug }) {
  const uid = String(userId || "").trim();
  const slug = String(citySlug || "").trim();
  if (!uid) throw new AppError("Missing user identity", { status: 401, code: "UNAUTHENTICATED" });
  if (!slug) throw new AppError("Missing city slug", { status: 400, code: "INVALID_INPUT" });

  await db.collection("users").doc(uid).collection("favorites").doc(slug).delete();
  return { deleted: true };
}

/**
 * Updates the user's display name, marking it as customized so Google sync won't overwrite it.
 * @param {{ userId: string, displayName: string }} options
 * @returns {Promise<{ user: object }>}
 */
async function updateProfile({ userId, displayName }) {
  const uid = String(userId || "").trim();
  if (!uid) throw new AppError("Missing user identity", { status: 401, code: "UNAUTHENTICATED" });
  const name = cleanUserText(String(displayName || "")).replace(/[<>&"'\\]/g, "");
  if (!name || name.length > 50) throw new AppError("Display name must be 1–50 characters", { status: 400, code: "INVALID_INPUT" });
  if (hasBlockedWordsInName(name)) throw new AppError(BLOCKED_TEXT_MESSAGE, { status: 400, code: "TEXT_NOT_ALLOWED" });
  const ref = db.collection("users").doc(uid);
  const patch = { displayName: name, displayNameCustomized: true, ...updatedTimestamp() };
  // update(), not set(): if the account was deleted mid-request, don't bring the doc
  // back (a recreated doc without a session cutoff would revive old cookies).
  try {
    await ref.update(patch);
  } catch (err) {
    if (err?.code === 5 || err?.code === "not-found") {
      throw new AppError("This session has ended. Please sign in again.", { status: 401, code: "UNAUTHENTICATED" });
    }
    throw err;
  }
  // Return the known update shape rather than re-reading from Firestore, which
  // avoids an extra RPC and prevents an unwrapped Firestore error on the re-read.
  return { user: { displayName: name, displayNameCustomized: true } };
}

/**
 * Saves (or with `weights: null`, clears) the user's livability priorities.
 * Returns what's stored now: the weights, or null for the site's balanced score.
 */
async function setLivabilityWeights({ userId, weights }) {
  const uid = String(userId || "").trim();
  if (!uid) throw new AppError("Missing user identity", { status: 401, code: "UNAUTHENTICATED" });
  const value = weights == null ? null : parseLivabilityWeights(weights);
  const patch = {
    livabilityWeights: value ?? admin.firestore.FieldValue.delete(),
    ...updatedTimestamp(),
  };
  try {
    await db.collection("users").doc(uid).update(patch);
  } catch (err) {
    if (err?.code === 5 || err?.code === "not-found") {
      throw new AppError("This session has ended. Please sign in again.", { status: 401, code: "UNAUTHENTICATED" });
    }
    throw err;
  }
  return value;
}

module.exports = {
  upsertMeFromAuthClaims,
  listMyReviews,
  deleteAccount,
  listMyFavorites,
  isFavorite,
  addFavorite,
  removeFavorite,
  updateProfile,
  setLivabilityWeights,
};
