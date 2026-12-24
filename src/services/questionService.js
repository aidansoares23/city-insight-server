const { db, admin } = require("../config/firebase");
const { AppError } = require("../lib/errors");
const { createTtlCache } = require("../lib/ttlCache");
const { CONNECTIONS } = require("../lib/reviews");
const { hasBlockedWords, BLOCKED_TEXT_MESSAGE } = require("../lib/textFilter");
const { cleanUserText } = require("../lib/userText");

/**
 * "Ask a local": people thinking about a city ask short questions; people who live
 * there answer. All of a city's questions live in one document, `city_questions/{cityId}`,
 * so a city page costs one read (and usually none, behind the cache below and the CDN).
 *
 * Caps keep that document far under Firestore's 1 MB limit: 50 questions × 10 answers
 * × 500 characters is about 250 KB at worst.
 */
const COLLECTION = "city_questions";
const QUESTION_MAX = 200;
const ANSWER_MAX = 500;
const MAX_QUESTIONS_PER_CITY = 50;
const MAX_OPEN_QUESTIONS_PER_USER = 3;
const MAX_ANSWERS_PER_QUESTION = 10;
const MAX_YEARS = 99;

/** Public question lists by city; writes in this process clear their city. */
const questionCache = createTtlCache({ ttlMs: 6 * 60 * 60 * 1000, maxEntries: 500 });

const invalid = (message) => new AppError(message, { status: 400, code: "VALIDATION_ERROR" });

/** Trimmed text with runs of blank lines collapsed, or a 400 when empty, too long or containing a blocked word. */
function cleanText(value, max, what) {
  const text = cleanUserText(value).replace(/\n{3,}/g, "\n\n");
  if (!text) throw invalid(`${what} is required`);
  if (text.length > max) throw invalid(`${what} must be ${max} characters or fewer`);
  if (hasBlockedWords(text)) throw new AppError(BLOCKED_TEXT_MESSAGE, { status: 400, code: "TEXT_NOT_ALLOWED" });
  return text;
}

/** `{ kind, years }` from the request, `null` when absent, 400 when malformed. */
function cleanConnection(value) {
  if (value == null) return null;
  if (typeof value !== "object" || !CONNECTIONS.includes(value.kind)) {
    throw invalid(`connection.kind must be one of: ${CONNECTIONS.join(", ")}`);
  }
  if (value.kind === "visited" || value.years == null) return { kind: value.kind, years: null };
  if (!Number.isInteger(value.years) || value.years < 0 || value.years > MAX_YEARS) {
    throw invalid(`connection.years must be a whole number from 0 to ${MAX_YEARS}`);
  }
  return { kind: value.kind, years: value.years };
}

const newId = () => db.collection(COLLECTION).doc().id;

/** A question without user ids, newest answers last. */
function toPublicQuestion(q) {
  return {
    id: q.id,
    text: q.text,
    createdAt: new Date(q.createdAtMs).toISOString(),
    answers: (q.answers ?? []).map((a) => ({
      id: a.id,
      text: a.text,
      connection: a.connection ?? null,
      createdAt: new Date(a.createdAtMs).toISOString(),
    })),
  };
}

/** Unanswered questions first (oldest first, so nobody waits forever), then the rest newest first. */
function sortQuestions(questions) {
  const open = questions.filter((q) => !q.answers?.length).sort((a, b) => a.createdAtMs - b.createdAtMs);
  const answered = questions.filter((q) => q.answers?.length).sort((a, b) => b.createdAtMs - a.createdAtMs);
  return [...open, ...answered];
}

/** The public question list for a city (cached). */
async function listQuestions(cityId) {
  const hit = questionCache.get(cityId);
  if (hit) return hit;
  const snap = await db.collection(COLLECTION).doc(cityId).get();
  const questions = snap.exists ? snap.data()?.questions ?? [] : [];
  return questionCache.set(cityId, sortQuestions(questions).map(toPublicQuestion));
}

/** Distinct user ids with a question or answer in `questions`. */
function participantsOf(questions) {
  const ids = new Set();
  for (const q of questions) {
    ids.add(q.userId);
    for (const a of q.answers ?? []) ids.add(a.userId);
  }
  return [...ids];
}

/**
 * Runs `mutate(questions)` on the city's list in a transaction and writes the result.
 * 404 when the city doesn't exist. Returns whatever `mutate` returns.
 */
async function updateCityQuestions(cityId, mutate) {
  const docRef = db.collection(COLLECTION).doc(cityId);
  const cityRef = db.collection("cities").doc(cityId);
  const result = await db.runTransaction(async (tx) => {
    const [citySnap, snap] = await Promise.all([tx.get(cityRef), tx.get(docRef)]);
    if (!citySnap.exists) throw new AppError("City not found", { status: 404, code: "CITY_NOT_FOUND" });
    const questions = snap.exists ? structuredClone(snap.data()?.questions ?? []) : [];
    // `mutate` may read more inside the transaction, and may queue writes after its reads.
    const out = await mutate(questions, tx);
    tx.set(docRef, {
      cityId,
      questions,
      // Everyone with a question or answer here, so deleting an account finds their posts.
      participants: participantsOf(questions),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return out;
  });
  questionCache.delete(cityId);
  return result;
}

/** Adds a question. 409 when the city's list is full or the asker has too many open. */
async function askQuestion({ cityId, userId, text }) {
  const clean = cleanText(text, QUESTION_MAX, "Question");
  return updateCityQuestions(cityId, (questions) => {
    if (questions.length >= MAX_QUESTIONS_PER_CITY) {
      throw new AppError("This city has as many open questions as it can hold for now", { status: 409, code: "QUESTIONS_FULL" });
    }
    const open = questions.filter((q) => q.userId === userId && !q.answers?.length).length;
    if (open >= MAX_OPEN_QUESTIONS_PER_USER) {
      throw new AppError(`You can have ${MAX_OPEN_QUESTIONS_PER_USER} unanswered questions per city`, { status: 409, code: "TOO_MANY_OPEN" });
    }
    const q = { id: newId(), text: clean, userId, createdAtMs: Date.now(), answers: [] };
    questions.push(q);
    return toPublicQuestion(q);
  });
}

/**
 * Adds or replaces the caller's answer to a question (one per person). 404 unknown
 * question, 403 on your own question, 409 when the question has all the answers it takes.
 */
async function answerQuestion({ cityId, questionId, userId, text, connection }) {
  const clean = cleanText(text, ANSWER_MAX, "Answer");
  const conn = cleanConnection(connection);
  return updateCityQuestions(cityId, async (questions, tx) => {
    const q = questions.find((x) => x.id === questionId);
    if (!q) throw new AppError("Question not found", { status: 404, code: "NOT_FOUND" });
    if (q.userId === userId) {
      throw new AppError("You can't answer your own question", { status: 403, code: "CANNOT_ANSWER_OWN" });
    }
    q.answers = q.answers ?? [];
    const existing = q.answers.find((a) => a.userId === userId);
    if (existing) {
      Object.assign(existing, { text: clean, connection: conn });
    } else {
      if (q.answers.length >= MAX_ANSWERS_PER_QUESTION) {
        throw new AppError("This question has all the answers it can take", { status: 409, code: "ANSWERS_FULL" });
      }
      // Tell the asker: their account shows a "new answers" marker. Only an existing
      // user doc is updated (a deleted account's doc must not come back).
      const askerSnap = q.userId ? await tx.get(db.collection("users").doc(String(q.userId))) : null;
      q.answers.push({ id: newId(), text: clean, connection: conn, userId, createdAtMs: Date.now() });
      if (askerSnap?.exists) tx.update(askerSnap.ref, { unreadAnswers: admin.firestore.FieldValue.increment(1) });
    }
    return toPublicQuestion(q);
  });
}

/**
 * The user's own questions (with all their answers) and the answers they wrote to
 * others, newest first, across every city: one read per city they've posted in.
 */
async function listUserQuestions(userId) {
  const snap = await db.collection(COLLECTION).where("participants", "array-contains", userId).get();
  const asked = [];
  const answered = [];
  for (const doc of snap.docs) {
    const cityId = doc.id;
    for (const q of doc.data()?.questions ?? []) {
      if (q.userId === userId) asked.push({ cityId, ...toPublicQuestion(q), sortMs: q.createdAtMs });
      const mine = (q.answers ?? []).find((a) => a.userId === userId);
      if (mine) {
        answered.push({
          cityId,
          questionId: q.id,
          question: q.text,
          answer: mine.text,
          otherAnswers: (q.answers?.length ?? 1) - 1,
          createdAt: new Date(mine.createdAtMs).toISOString(),
          sortMs: mine.createdAtMs,
        });
      }
    }
  }
  const newest = (a, b) => b.sortMs - a.sortMs;
  const strip = ({ sortMs: _sortMs, ...rest }) => rest;
  return { asked: asked.sort(newest).map(strip), answered: answered.sort(newest).map(strip) };
}

/**
 * A question, or one answer under it when `answerId` is given, as stored (with its
 * author's user id), or null. One uncached read: for reports and admin, which are rare.
 */
async function findPost({ cityId, questionId, answerId = null }) {
  const snap = await db.collection(COLLECTION).doc(cityId).get();
  const q = (snap.exists ? snap.data()?.questions ?? [] : []).find((x) => x.id === questionId);
  if (!q) return null;
  if (!answerId) return q;
  return (q.answers ?? []).find((a) => a.id === answerId) ?? null;
}

/**
 * Removes a question (with every answer under it) or, with `answerId`, one answer.
 * Admin moderation. 404 when it's already gone. Returns the removed post as stored.
 */
async function removePost({ cityId, questionId, answerId = null }) {
  return updateCityQuestions(cityId, (questions) => {
    const qi = questions.findIndex((x) => x.id === questionId);
    if (qi === -1) throw new AppError("Question not found", { status: 404, code: "NOT_FOUND" });
    if (!answerId) return questions.splice(qi, 1)[0];
    const answers = questions[qi].answers ?? [];
    const ai = answers.findIndex((a) => a.id === answerId);
    if (ai === -1) throw new AppError("Answer not found", { status: 404, code: "NOT_FOUND" });
    return answers.splice(ai, 1)[0];
  });
}

/**
 * Deletes everything a user posted (for account deletion): their questions, with the
 * answers under them, and their answers to other people's questions.
 */
async function deleteUserQuestions(userId) {
  const snap = await db.collection(COLLECTION).where("participants", "array-contains", userId).get();
  await Promise.all(
    snap.docs.map((doc) =>
      updateCityQuestions(doc.id, (questions) => {
        const kept = questions
          .filter((q) => q.userId !== userId)
          .map((q) => ({ ...q, answers: (q.answers ?? []).filter((a) => a.userId !== userId) }));
        questions.splice(0, questions.length, ...kept);
      }),
    ),
  );
  return snap.size;
}

module.exports = {
  COLLECTION,
  QUESTION_MAX,
  ANSWER_MAX,
  MAX_QUESTIONS_PER_CITY,
  MAX_OPEN_QUESTIONS_PER_USER,
  MAX_ANSWERS_PER_QUESTION,
  listQuestions,
  askQuestion,
  answerQuestion,
  deleteUserQuestions,
  findPost,
  removePost,
  listUserQuestions,
  participantsOf,
  questionCache,
};
