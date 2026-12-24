const { db } = require("../config/firebase");
const { serverTimestamps } = require("../lib/timestamps");
const { AppError } = require("../lib/errors");
const { cleanUserText } = require("../lib/userText");
const { REASONS, MAX_NOTE } = require("./reportService");
const { findPost } = require("./questionService");

/**
 * Reports on "Ask a local" questions and answers, stored in `question_reports` and
 * listed in the admin Reviews tab next to review reports. Same rules as review reports
 * (reportService.js): one per person per post, and nothing is hidden until an admin
 * decides. A post is `{ cityId, questionId, answerId }`; `answerId` is null for a question.
 */
const COLLECTION = "question_reports";

const reportDocId = (userId, { cityId, questionId, answerId }) =>
  `${userId}:${cityId}:${questionId}:${answerId ?? "q"}`;

const postKey = ({ cityId, questionId, answerId }) => `${cityId}/${questionId}/${answerId ?? ""}`;

/** Files or updates the caller's report. 404 if the post is gone; 403 on your own. */
async function reportPost({ userId, cityId, questionId, answerId = null, reason, note }) {
  if (!REASONS.includes(reason)) {
    throw new AppError(`reason must be one of: ${REASONS.join(", ")}`, { status: 400, code: "VALIDATION_ERROR" });
  }
  const text = cleanUserText(note).slice(0, MAX_NOTE);
  const post = await findPost({ cityId, questionId, answerId });
  if (!post) throw new AppError(answerId ? "Answer not found" : "Question not found", { status: 404, code: "NOT_FOUND" });
  if (post.userId === userId) {
    throw new AppError("You can't report your own post", { status: 403, code: "CANNOT_REPORT_OWN_POST" });
  }

  const target = { cityId, questionId, answerId };
  await db.collection(COLLECTION).doc(reportDocId(userId, target)).set({
    ...target,
    userId,
    reason,
    note: text || null,
    ...serverTimestamps(),
  });
  return { reported: true };
}

/**
 * Clears reports on a post. For a question (`answerId` null) that includes reports on
 * its answers, since removing a question removes them too. Returns how many went.
 */
async function deleteReportsForPost({ cityId, questionId, answerId = null }) {
  const snap = await db.collection(COLLECTION).where("cityId", "==", cityId).where("questionId", "==", questionId).get();
  const docs = answerId ? snap.docs.filter((d) => d.get("answerId") === answerId) : snap.docs;
  await Promise.allSettled(docs.map((d) => d.ref.delete()));
  return docs.length;
}

/**
 * Open reports grouped by post, most reported first: `[{ cityId, questionId, answerId,
 * count, reasons, notes, lastAt }]`. Admin only; reads every report (they're cleared once handled).
 */
async function listReportsByPost({ limit = 500 } = {}) {
  const snap = await db.collection(COLLECTION).limit(limit).get();
  const byPost = new Map();
  for (const doc of snap.docs) {
    const r = doc.data();
    const target = { cityId: r.cityId, questionId: r.questionId, answerId: r.answerId ?? null };
    const key = postKey(target);
    const entry = byPost.get(key) ?? { ...target, count: 0, reasons: {}, notes: [], lastAt: null };
    entry.count += 1;
    entry.reasons[r.reason] = (entry.reasons[r.reason] ?? 0) + 1;
    if (r.note) entry.notes.push(r.note);
    const at = r.createdAt?.toMillis?.() ?? null;
    if (at != null && (entry.lastAt == null || at > entry.lastAt)) entry.lastAt = at;
    byPost.set(key, entry);
  }
  return [...byPost.values()].sort((a, b) => b.count - a.count || (b.lastAt ?? 0) - (a.lastAt ?? 0));
}

module.exports = { COLLECTION, reportPost, deleteReportsForPost, listReportsByPost, reportDocId };
