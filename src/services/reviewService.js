const { db, admin } = require("../config/firebase");
const { updatedTimestamp } = require("../lib/timestamps");
const { invalidateCityListCache, invalidateCityDetailsCache } = require("./cityService");
const { maybeRefreshLivability } = require("./livabilityRefresh");
const {
  normalizeRatings,
  addRatings,
  subRatings,
  assertSumsNonNegative,
  computeAverages,
  normalizeFlatCityMetrics,
  computeLivability,
  applyTagDelta,
} = require("./cityStats");

const { makeReviewId } = require("../lib/reviews");
const { AppError } = require("../lib/errors");
const { refreshCityIndexRow } = require("./cityIndex");
const { invalidateReviewLists } = require("./reviewListCache");
const { deleteReportsForReview } = require("./reportService");

/** Firestore refs touched by a review write for one city. */
function refsFor(cityId, reviewId) {
  return {
    cityRef: db.collection("cities").doc(cityId),
    reviewRef: db.collection("reviews").doc(reviewId),
    statsRef: db.collection("city_stats").doc(cityId),
    metricsRef: db.collection("city_metrics").doc(cityId),
    normsRef: db.collection("livability_config").doc("norms"),
  };
}

/**
 * Adds `delta` to the author's `reviewCount` (the admin Users tab reads it instead of
 * every review). Only an existing user doc is updated: recreating a deleted account's
 * doc would drop its session cutoff (see meService). `userSnap` must be read in the
 * transaction before any write.
 */
function bumpReviewCount(tx, userSnap, delta) {
  if (!userSnap?.exists) return;
  tx.update(userSnap.ref, { reviewCount: admin.firestore.FieldValue.increment(delta) });
}

const userRefFor = (uid) => db.collection("users").doc(String(uid));

/**
 * Applies a review delta to the running city_stats and recomputes livability.
 * Pure: takes the snapshots read inside the transaction, returns the stats patch.
 * `addedTags` / `removedTags` move the per-city tag counts the same way.
 */
function nextStatsPatch({ cityId, statsSnap, metricsSnap, normsSnap, deltaCount, applySums, addedTags = [], removedTags = [] }) {
  const prevStats = statsSnap.exists ? statsSnap.data() || {} : {};
  const nextCount = Math.max(0, Number(prevStats.count ?? 0) + deltaCount);
  const nextSums = applySums(normalizeRatings(prevStats.sums));

  assertSumsNonNegative({ cityId, sums: nextSums });

  const averages = computeAverages(nextCount, nextSums);
  const metrics = normalizeFlatCityMetrics(cityId, metricsSnap.exists ? metricsSnap.data() || {} : {});
  const norms = normsSnap.exists ? normsSnap.data() : null;

  return {
    cityId,
    count: nextCount,
    sums: nextSums,
    tagCounts: applyTagDelta(prevStats.tagCounts, addedTags, removedTags),
    livability: computeLivability({ averages, metrics, norms, count: nextCount }),
    ...updatedTimestamp(),
  };
}

/**
 * Refuses a new review while a moderator's hidden copy of the author's last one exists:
 * otherwise hiding would last only until the author posted again (same review id).
 * An admin unhides or deletes the hidden copy to lift it; deleting the account clears it.
 */
function reviewTakenDown() {
  return new AppError(
    "A moderator took down your review of this city, so you can't post a new one here for now. If you think that's a mistake, send us feedback from the link at the bottom of the page.",
    { status: 403, code: "REVIEW_TAKEN_DOWN" },
  );
}

/** Throws the 404 used when a review targets a city that doesn't exist. */
function cityNotFound() {
  return new AppError("City not found", { status: 404, code: "CITY_NOT_FOUND" });
}

/*
 * Atomically create or update a review and recompute city_stats + livability
 * in a single Firestore transaction. The review document ID is deterministic
 * (SHA-256 of userId:cityId:salt), so submitting again is always an upsert.
 *
 * Transaction reads (all must precede any writes per Firestore rules):
 *   1. cities/{cityId}        — existence check
 *   2. reviews/{reviewId}     — detect create vs. update, fetch previous ratings
 *   3. city_stats/{cityId}    — current aggregate sums
 *   4. city_metrics/{cityId}  — safety/rent signals for livability formula
 *
 * Then computes the rating delta, applies it to the running sums, recalculates
 * livability, and writes the review + stats docs in the same transaction.
 */
async function upsertMyReviewForCity({
  cityId,
  userId,
  ratings,
  comment,
  answers = null,
  connection = null,
  tags = [],
  lifeStage = null,
}) {
  const uid = String(userId).trim();
  const reviewId = makeReviewId(uid, cityId);

  const { cityRef, reviewRef, statsRef, metricsRef, normsRef } = refsFor(cityId, reviewId);

  const txResult = await db.runTransaction(async (tx) => {
    // 1. City must exist before accepting a review, and the author's last one mustn't be taken down.
    const [citySnap, hiddenSnap] = await Promise.all([
      tx.get(cityRef),
      tx.get(db.collection("hidden_reviews").doc(reviewId)),
    ]);
    if (!citySnap.exists) throw cityNotFound();
    if (hiddenSnap.exists) throw reviewTakenDown();

    // 2. Create vs. update, and previous ratings for the delta.
    const reviewSnap = await tx.get(reviewRef);
    const isNew = !reviewSnap.exists;
    const prevData = isNew ? {} : reviewSnap.data() || {};
    const prevRatings = normalizeRatings(prevData.ratings);

    // 3–5. Aggregate state, metrics, and distribution norms.
    const [statsSnap, metricsSnap, normsSnap, userSnap] = await Promise.all([
      tx.get(statsRef),
      tx.get(metricsRef),
      tx.get(normsRef),
      isNew ? tx.get(userRefFor(uid)) : null,
    ]);

    // On create: add the full ratings. On update: add (new − old).
    const normalizedRatings = normalizeRatings(ratings);
    const deltaRatings = isNew ? normalizedRatings : subRatings(normalizedRatings, prevRatings);

    const statsPatch = nextStatsPatch({
      cityId,
      statsSnap,
      metricsSnap,
      normsSnap,
      deltaCount: isNew ? 1 : 0,
      applySums: (sums) => addRatings(sums, deltaRatings),
      addedTags: tags,
      removedTags: prevData.tags ?? [],
    });

    const now = admin.firestore.Timestamp.now();
    const reviewPatch = {
      userId: uid,
      cityId,
      ratings: normalizedRatings,
      comment,
      answers,
      connection,
      tags,
      lifeStage,
      ...(isNew
        ? { createdAt: now, updatedAt: now, isEdited: false }
        : { updatedAt: now, isEdited: true }),
    };

    tx.set(reviewRef, reviewPatch, { merge: true });
    tx.set(statsRef, statsPatch, { merge: true });
    if (isNew) bumpReviewCount(tx, userSnap, 1);

    // Response data built locally to avoid a post-transaction read.
    // createdAt is preserved from the existing doc on updates.
    const reviewData = {
      userId: uid,
      cityId,
      ratings: normalizedRatings,
      comment,
      answers,
      connection,
      tags,
      lifeStage,
      createdAt: isNew ? now : (prevData.createdAt ?? now),
      updatedAt: now,
      isEdited: !isNew,
    };

    return { isNew, reviewData };
  });

  await refreshCityIndexRow(cityId);
  invalidateCityListCache();
  invalidateCityDetailsCache(cityId);
  invalidateReviewLists(cityId);
  // Reviews shift the dataset-wide ranges; rescore everyone if they're over a day old.
  maybeRefreshLivability();

  return {
    created: txResult.isNew,
    reviewId,
    review: txResult.reviewData,
  };
}

/** The caller's review of a city, or `review: null`; `takenDown` when a moderator hid their last one. */
async function getMyReviewForCity({ cityId, userId }) {
  const reviewId = makeReviewId(String(userId).trim(), cityId);
  const snap = await db.collection("reviews").doc(reviewId).get();
  if (snap.exists) return { reviewId, review: snap.data(), takenDown: false };
  const hidden = await db.collection("hidden_reviews").doc(reviewId).get();
  return { reviewId, review: null, takenDown: hidden.exists };
}

// Same atomicity guarantee as upsert: subtract the deleted review's ratings
// from the running sums and recompute livability in one transaction.
async function deleteMyReviewForCity({ cityId, userId }) {
  const reviewId = makeReviewId(String(userId).trim(), cityId);
  const result = await deleteReviewDoc({ cityId, reviewId });
  // Review ids are fixed per author and city, so a later review would inherit these.
  await deleteReactionsForReview(reviewId);
  await deleteReportsForReview(reviewId);
  return result;
}

/** Removes every reaction on a review. Best effort: a failure is logged, not thrown. */
async function deleteReactionsForReview(reviewId) {
  try {
    const snap = await db.collection("review_reactions").where("reviewId", "==", reviewId).get();
    await Promise.allSettled(snap.docs.map((d) => d.ref.delete()));
  } catch (err) {
    console.error(`[reviews] could not delete reactions for ${reviewId}:`, err.message);
  }
  invalidateReviewLists();
}

/** Admin: deletes any review by id, with the same stats + livability update as deleting your own. */
async function deleteReviewById(reviewId) {
  const snap = await db.collection("reviews").doc(reviewId).get();
  if (!snap.exists) throw new AppError("Review not found", { status: 404, code: "NOT_FOUND" });
  return deleteReviewDoc({ cityId: snap.data()?.cityId, reviewId });
}

/**
 * Admin: puts a previously removed review back exactly as it was (same id, dates
 * and text), adding its ratings to the city's stats. Fails if the author has
 * since written a new review for that city.
 */
async function restoreReview(reviewId, data) {
  const cityId = data?.cityId;
  const { cityRef, reviewRef, statsRef, metricsRef, normsRef } = refsFor(cityId, reviewId);

  await db.runTransaction(async (tx) => {
    const citySnap = await tx.get(cityRef);
    if (!citySnap.exists) throw cityNotFound();
    const reviewSnap = await tx.get(reviewRef);
    if (reviewSnap.exists) {
      throw new AppError("The author has posted a new review for this city since.", {
        status: 409,
        code: "REVIEW_EXISTS",
      });
    }
    const [statsSnap, metricsSnap, normsSnap, userSnap] = await Promise.all([
      tx.get(statsRef),
      tx.get(metricsRef),
      tx.get(normsRef),
      data.userId ? tx.get(userRefFor(data.userId)) : null,
    ]);
    const ratings = normalizeRatings(data.ratings);
    const statsPatch = nextStatsPatch({
      cityId,
      statsSnap,
      metricsSnap,
      normsSnap,
      deltaCount: 1,
      applySums: (sums) => addRatings(sums, ratings),
      addedTags: data.tags ?? [],
    });
    const {
      userId, comment = null, answers = null, connection = null, tags = [], lifeStage = null,
      createdAt = null, updatedAt = null, isEdited = false,
    } = data;
    const now = admin.firestore.Timestamp.now();
    tx.set(reviewRef, {
      userId,
      cityId,
      ratings,
      comment,
      answers,
      connection,
      tags,
      lifeStage,
      createdAt: createdAt ?? now,
      updatedAt: updatedAt ?? now,
      isEdited,
    });
    tx.set(statsRef, statsPatch, { merge: true });
    bumpReviewCount(tx, userSnap, 1);
  });

  await refreshCityIndexRow(cityId);
  invalidateCityListCache();
  invalidateCityDetailsCache(cityId);
  invalidateReviewLists(cityId);
  return { restored: true };
}

async function deleteReviewDoc({ cityId, reviewId }) {
  const { cityRef, reviewRef, statsRef, metricsRef, normsRef } = refsFor(cityId, reviewId);

  await db.runTransaction(async (tx) => {
    const citySnap = await tx.get(cityRef);
    if (!citySnap.exists) throw cityNotFound();

    const reviewSnap = await tx.get(reviewRef);
    if (!reviewSnap.exists) {
      throw new AppError("Review not found", { status: 404, code: "NOT_FOUND" });
    }
    const oldRatings = normalizeRatings(reviewSnap.data()?.ratings || {});
    const oldTags = reviewSnap.data()?.tags ?? [];
    const authorId = reviewSnap.data()?.userId;

    const [statsSnap, metricsSnap, normsSnap, userSnap] = await Promise.all([
      tx.get(statsRef),
      tx.get(metricsRef),
      tx.get(normsRef),
      authorId ? tx.get(userRefFor(authorId)) : null,
    ]);

    const statsPatch = nextStatsPatch({
      cityId,
      statsSnap,
      metricsSnap,
      normsSnap,
      deltaCount: -1,
      applySums: (sums) => subRatings(sums, oldRatings),
      removedTags: oldTags,
    });

    tx.delete(reviewRef);
    tx.set(statsRef, statsPatch, { merge: true });
    bumpReviewCount(tx, userSnap, -1);
  });

  await refreshCityIndexRow(cityId);
  invalidateCityListCache();
  invalidateCityDetailsCache(cityId);
  invalidateReviewLists(cityId);
  // Reviews shift the dataset-wide ranges; rescore everyone if they're over a day old.
  maybeRefreshLivability();

  return { deleted: true };
}

async function listReviewsForCity({ cityId, pageSize, cursor }) {
  let query = db
    .collection("reviews")
    .where("cityId", "==", cityId)
    .orderBy("createdAt", "desc")
    .orderBy(admin.firestore.FieldPath.documentId(), "desc")
    .limit(pageSize);

  if (cursor?.id && !cursor?.createdAt) {
    throw new AppError("Malformed cursor: id requires createdAt", {
      status: 400,
      code: "BAD_CURSOR",
    });
  }

  if (cursor?.createdAt && !cursor?.id) {
    throw new AppError("Malformed cursor: createdAt requires id", {
      status: 400,
      code: "BAD_CURSOR",
    });
  }

  // Preferred cursor: (createdAt, id)
  if (cursor?.id && cursor?.createdAt) {
    query = query.startAfter(cursor.createdAt, cursor.id);
  }

  // Back-compat cursor: after=<docId>
  if (!cursor?.id && cursor?.afterIdOnly) {
    const afterSnap = await db
      .collection("reviews")
      .doc(cursor.afterIdOnly)
      .get();
    if (afterSnap.exists) {
      const afterData = afterSnap.data() || {};
      if (afterData.cityId === cityId && afterData.createdAt) {
        query = query.startAfter(afterData.createdAt, afterSnap.id);
      }
    }
  }

  const snap = await query.get();
  return snap.docs;
}

async function getReviewByIdForCity({ cityId, reviewId }) {
  const snap = await db.collection("reviews").doc(reviewId).get();
  if (!snap.exists) return null;

  const data = snap.data() || {};
  if (data.cityId !== cityId) return null;

  return { id: snap.id, data };
}

module.exports = {
  deleteReviewById,
  restoreReview,
  upsertMyReviewForCity,
  getMyReviewForCity,
  deleteMyReviewForCity,
  deleteReactionsForReview,
  listReviewsForCity,
  getReviewByIdForCity,
};
