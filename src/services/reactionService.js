const { db } = require("../config/firebase");
const { serverTimestamps, updatedTimestamp } = require("../lib/timestamps");
const { AppError } = require("../lib/errors");
const { invalidateReviewLists } = require("./reviewListCache");

const COLLECTION = "review_reactions";

/** Returns the deterministic Firestore document ID for a user + review reaction. */
function reactionDocId(userId, reviewId) {
  return `${userId}:${reviewId}`;
}

/**
 * Creates or replaces the authenticated user's reaction on a review.
 * Validates that the review exists, belongs to the given city, and was not written by this user.
 * Throws AppError 404 if not found, 403 if the user tries to react to their own review.
 * If they previously reacted with a different type, the reaction is overwritten.
 */
async function upsertReaction({ userId, reviewId, cityId, type }) {
  // Validate review existence, city ownership, and self-reaction guard
  const reviewSnap = await db.collection("reviews").doc(reviewId).get();
  if (!reviewSnap.exists) {
    throw new AppError("Review not found", { status: 404, code: "NOT_FOUND" });
  }
  const reviewData = reviewSnap.data();
  if (reviewData.cityId !== cityId) {
    throw new AppError("Review not found for this city", { status: 404, code: "NOT_FOUND" });
  }
  if (reviewData.userId === userId) {
    throw new AppError("You cannot react to your own review", { status: 403, code: "CANNOT_REACT_TO_OWN_REVIEW" });
  }

  const docId = reactionDocId(userId, reviewId);
  const ref = db.collection(COLLECTION).doc(docId);

  const snap = await ref.get();
  if (snap.exists) {
    await ref.set(
      { userId, reviewId, cityId, type, ...updatedTimestamp() },
      { merge: true },
    );
  } else {
    await ref.set({
      userId,
      reviewId,
      cityId,
      type,
      ...serverTimestamps(),
    });
  }
  invalidateReviewLists(cityId);
}

/** Removes the authenticated user's reaction on a review, if it exists. */
async function deleteReaction({ userId, reviewId }) {
  const ref = db.collection(COLLECTION).doc(reactionDocId(userId, reviewId));
  const snap = await ref.get();
  if (!snap.exists) return;
  await ref.delete();
  invalidateReviewLists(snap.data()?.cityId);
}

/**
 * Returns reaction counts for every review in the list in a single query.
 * Returns a Map<reviewId, { helpful, agree, disagree }>.
 * Firestore `in` supports up to 30 values; the list is chunked accordingly.
 */
async function getReactionCountsForReviews(reviewIds) {
  if (!reviewIds.length) return new Map();

  const chunks = [];
  for (let i = 0; i < reviewIds.length; i += 30) chunks.push(reviewIds.slice(i, i + 30));

  const snaps = await Promise.all(
    chunks.map((chunk) => db.collection(COLLECTION).where("reviewId", "in", chunk).get()),
  );

  const counts = new Map();
  for (const snap of snaps) {
    snap.forEach((doc) => {
      const { reviewId, type } = doc.data();
      if (!counts.has(reviewId)) counts.set(reviewId, { helpful: 0, agree: 0, disagree: 0 });
      const entry = counts.get(reviewId);
      if (type in entry) entry[type]++;
    });
  }
  return counts;
}

/**
 * The user's reactions to the given reviews of one city, as reviewId → type.
 * One query on (userId, cityId) costs a read per reaction the user has left in
 * that city (at least one), instead of a read per review shown.
 * @param {{ userId: string, cityId: string, reviewIds: string[] }} options
 * @returns {Promise<Map<string, string>>}
 */
async function getMyReactionsForReviews({ userId, cityId, reviewIds }) {
  if (!reviewIds.length) return new Map();
  const wanted = new Set(reviewIds);

  const snap = await db.collection(COLLECTION).where("userId", "==", userId).where("cityId", "==", cityId).get();
  const result = new Map();
  snap.forEach((doc) => {
    const { reviewId, type } = doc.data();
    if (wanted.has(reviewId)) result.set(reviewId, type);
  });
  return result;
}

module.exports = {
  upsertReaction,
  deleteReaction,
  getReactionCountsForReviews,
  getMyReactionsForReviews,
};
