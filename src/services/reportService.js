const { db } = require("../config/firebase");
const { serverTimestamps } = require("../lib/timestamps");
const { AppError } = require("../lib/errors");
const { cleanUserText } = require("../lib/userText");

/**
 * Reports on reviews ("Report" on a review card), stored in `review_reports` and
 * listed in the admin Reviews tab. One report per person per review (`{uid}:{reviewId}`),
 * so reporting again only updates the reason. Reports never hide anything by
 * themselves: an admin decides, so a group can't take down a review they dislike.
 */
const COLLECTION = "review_reports";
const REASONS = ["spam", "offensive", "personalInfo", "notAboutCity", "other"];
const MAX_NOTE = 300;

const reportDocId = (userId, reviewId) => `${userId}:${reviewId}`;

/** Files or updates the caller's report. 404 if the review isn't in this city; 403 on your own. */
async function reportReview({ userId, reviewId, cityId, reason, note }) {
  if (!REASONS.includes(reason)) {
    throw new AppError(`reason must be one of: ${REASONS.join(", ")}`, { status: 400, code: "VALIDATION_ERROR" });
  }
  const text = cleanUserText(note).slice(0, MAX_NOTE);

  const reviewSnap = await db.collection("reviews").doc(reviewId).get();
  if (!reviewSnap.exists || reviewSnap.data()?.cityId !== cityId) {
    throw new AppError("Review not found", { status: 404, code: "NOT_FOUND" });
  }
  if (reviewSnap.data()?.userId === userId) {
    throw new AppError("You can't report your own review", { status: 403, code: "CANNOT_REPORT_OWN_REVIEW" });
  }

  await db.collection(COLLECTION).doc(reportDocId(userId, reviewId)).set({
    reviewId,
    cityId,
    userId,
    reason,
    note: text || null,
    ...serverTimestamps(),
  });
  return { reported: true };
}

/** Every report on a review. Best effort: a failure is logged, not thrown. */
async function deleteReportsForReview(reviewId) {
  try {
    const snap = await db.collection(COLLECTION).where("reviewId", "==", reviewId).get();
    await Promise.allSettled(snap.docs.map((d) => d.ref.delete()));
    return snap.size;
  } catch (err) {
    console.error(`[reports] could not delete reports for ${reviewId}:`, err.message);
    return 0;
  }
}

/**
 * Open reports grouped by review, most reported first: `[{ reviewId, cityId, count,
 * reasons: { spam: 2 }, notes: [...], lastAt }]`. Admin only; reads every report, which
 * is fine while reports are few (each is cleared once handled).
 */
async function listReportsByReview({ limit = 500 } = {}) {
  const snap = await db.collection(COLLECTION).limit(limit).get();
  const byReview = new Map();
  for (const doc of snap.docs) {
    const r = doc.data();
    const entry = byReview.get(r.reviewId) ?? { reviewId: r.reviewId, cityId: r.cityId, count: 0, reasons: {}, notes: [], lastAt: null };
    entry.count += 1;
    entry.reasons[r.reason] = (entry.reasons[r.reason] ?? 0) + 1;
    if (r.note) entry.notes.push(r.note);
    const at = r.createdAt?.toMillis?.() ?? null;
    if (at != null && (entry.lastAt == null || at > entry.lastAt)) entry.lastAt = at;
    byReview.set(r.reviewId, entry);
  }
  return [...byReview.values()].sort((a, b) => b.count - a.count || (b.lastAt ?? 0) - (a.lastAt ?? 0));
}

module.exports = { REASONS, MAX_NOTE, reportReview, deleteReportsForReview, listReportsByReview, reportDocId };
