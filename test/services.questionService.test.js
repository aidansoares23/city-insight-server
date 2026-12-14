// Ask a local: one document of questions per city, unanswered first, user ids never
// public, one answer per person, caps on open questions, cleanup on account deletion.
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

/** Docs keyed by "collection/id", with just enough transaction support. */
function memoryDb(seed = {}) {
  const docs = new Map(Object.entries(seed));
  let autoId = 0;
  const ref = (path) => ({
    path,
    id: path.split("/")[1],
    async get() {
      return { id: path.split("/")[1], exists: docs.has(path), data: () => structuredClone(docs.get(path)), ref: ref(path) };
    },
  });
  return {
    docs,
    collection(name) {
      return {
        doc: (id) => ref(`${name}/${id ?? `auto${++autoId}`}`),
        where: (field, _op, value) => ({
          async get() {
            const found = [...docs.keys()].filter((p) => p.startsWith(`${name}/`) && docs.get(p)[field]?.includes(value));
            return { size: found.length, docs: found.map((p) => ({ id: p.split("/")[1], data: () => structuredClone(docs.get(p)) })) };
          },
        }),
      };
    },
    async runTransaction(fn) {
      const writes = [];
      const out = await fn({
        get: (r) => r.get(),
        set: (r, data) => writes.push([r.path, () => data]),
        update: (r, patch) => writes.push([r.path, () => {
          const cur = { ...docs.get(r.path) };
          for (const [k, v] of Object.entries(patch)) cur[k] = v?.increment != null ? (cur[k] ?? 0) + v.increment : v;
          return cur;
        }]),
      });
      for (const [path, make] of writes) docs.set(path, structuredClone(make()));
      return out;
    },
  };
}

let db;
let svc;
beforeEach(() => {
  db = memoryDb({ "cities/fresno-ca": { name: "Fresno" } });
  setMock("src/config/firebase.js", { db, admin: { firestore: { FieldValue: { serverTimestamp: () => "ts", increment: (n) => ({ increment: n }) } } } });
  svc = fresh("src/services/questionService.js");
  svc.questionCache.clear();
});

const ask = (userId, text = "Is it walkable downtown?") => svc.askQuestion({ cityId: "fresno-ca", userId, text });
const answer = (userId, questionId, text = "Yes, around the Tower District.", connection) =>
  svc.answerQuestion({ cityId: "fresno-ca", questionId, userId, text, connection });

describe("askQuestion", () => {
  it("stores the question and lists it without user ids", async () => {
    const q = await ask("asker", "  Is it walkable downtown?  ");
    assert.equal(q.text, "Is it walkable downtown?");
    const list = await svc.listQuestions("fresno-ca");
    assert.equal(list.length, 1);
    assert.equal(list[0].text, "Is it walkable downtown?");
    assert.equal(JSON.stringify(list).includes("asker"), false);
  });

  it("rejects empty and overlong text", async () => {
    await assert.rejects(ask("a", "   "), { code: "VALIDATION_ERROR" });
    await assert.rejects(ask("a", "x".repeat(svc.QUESTION_MAX + 1)), { code: "VALIDATION_ERROR" });
  });

  it("404s for a city that doesn't exist", async () => {
    await assert.rejects(svc.askQuestion({ cityId: "nowhere-ca", userId: "a", text: "Hi?" }), { status: 404 });
  });

  it("caps unanswered questions per person", async () => {
    for (let i = 0; i < svc.MAX_OPEN_QUESTIONS_PER_USER; i += 1) await ask("a", `Question ${i}?`);
    await assert.rejects(ask("a", "One more?"), { code: "TOO_MANY_OPEN" });
    await ask("b", "Someone else can still ask?");
  });
});

describe("answerQuestion", () => {
  it("adds an answer with the writer's connection; answering again replaces it", async () => {
    const q = await ask("asker");
    await answer("local", q.id, "Not really.", { kind: "live", years: 6 });
    const updated = await answer("local", q.id, "Parts of it are.", { kind: "live", years: 6 });
    assert.equal(updated.answers.length, 1);
    assert.equal(updated.answers[0].text, "Parts of it are.");
    assert.deepEqual(updated.answers[0].connection, { kind: "live", years: 6 });
  });

  it("refuses answers to your own question and unknown questions", async () => {
    const q = await ask("asker");
    await assert.rejects(answer("asker", q.id), { code: "CANNOT_ANSWER_OWN" });
    await assert.rejects(answer("local", "missing"), { status: 404 });
  });

  it("validates the connection", async () => {
    const q = await ask("asker");
    await assert.rejects(answer("local", q.id, "Yes.", { kind: "owner" }), { code: "VALIDATION_ERROR" });
    await assert.rejects(answer("local", q.id, "Yes.", { kind: "live", years: -1 }), { code: "VALIDATION_ERROR" });
    const ok = await answer("local", q.id, "Yes.", { kind: "visited", years: 4 });
    assert.deepEqual(ok.answers[0].connection, { kind: "visited", years: null });
  });

  it("lists unanswered questions first, and refreshes the cached list after a write", async () => {
    const first = await ask("a", "First?");
    await ask("b", "Second?");
    assert.deepEqual((await svc.listQuestions("fresno-ca")).map((q) => q.text), ["First?", "Second?"]);
    await answer("c", first.id);
    assert.deepEqual((await svc.listQuestions("fresno-ca")).map((q) => q.text), ["Second?", "First?"]);
  });
});

describe("deleteUserQuestions", () => {
  it("removes a user's questions and their answers elsewhere", async () => {
    const mine = await ask("gone", "Mine?");
    const theirs = await ask("stays", "Theirs?");
    await answer("stays", mine.id);
    await answer("gone", theirs.id);
    await svc.deleteUserQuestions("gone");
    const list = await svc.listQuestions("fresno-ca");
    assert.deepEqual(list.map((q) => q.text), ["Theirs?"]);
    assert.equal(list[0].answers.length, 0);
    assert.deepEqual(db.docs.get("city_questions/fresno-ca").participants, ["stays"]);
  });
});

describe("new answers for the asker", () => {
  it("counts new answers on the asker's account, not edits", async () => {
    db.docs.set("users/asker", { uid: "asker" });
    const q = await ask("asker");
    await answer("local", q.id, "First.");
    await answer("local", q.id, "Edited.");
    await answer("other", q.id, "Second.");
    assert.equal(db.docs.get("users/asker").unreadAnswers, 2);
  });

  it("doesn't recreate a deleted asker's user doc", async () => {
    const q = await ask("gone");
    await answer("local", q.id);
    assert.equal(db.docs.has("users/gone"), false);
  });
});

describe("listUserQuestions", () => {
  it("returns what a user asked and answered, with the city", async () => {
    const mine = await ask("me", "Mine?");
    const theirs = await ask("them", "Theirs?");
    await answer("them", mine.id, "Answer to mine.");
    await answer("me", theirs.id, "My answer.");
    const { asked, answered } = await svc.listUserQuestions("me");
    assert.equal(asked.length, 1);
    assert.equal(asked[0].cityId, "fresno-ca");
    assert.equal(asked[0].answers[0].text, "Answer to mine.");
    assert.deepEqual(answered.map((a) => [a.question, a.answer]), [["Theirs?", "My answer."]]);
  });
});

describe("word filter", () => {
  it("rejects questions and answers with a blocked word and stores nothing", async () => {
    await assert.rejects(ask("asker", "Are there a lot of f4gs downtown?"), { status: 400, code: "TEXT_NOT_ALLOWED" });
    const q = await ask("asker");
    await assert.rejects(answer("local", q.id, "only wh0res live there"), { status: 400, code: "TEXT_NOT_ALLOWED" });
    assert.equal((await svc.listQuestions("fresno-ca"))[0].answers.length, 0);
  });

  it("allows everyday swearing", async () => {
    const q = await ask("asker");
    const out = await answer("local", q.id, "Downtown is walkable, parking is shit.");
    assert.equal(out.answers.length, 1);
  });
});

describe("findPost / removePost", () => {
  it("finds a question or an answer with its author", async () => {
    const q = await ask("asker");
    const a = (await answer("local", q.id)).answers[0];
    assert.equal((await svc.findPost({ cityId: "fresno-ca", questionId: q.id })).userId, "asker");
    assert.equal((await svc.findPost({ cityId: "fresno-ca", questionId: q.id, answerId: a.id })).userId, "local");
    assert.equal(await svc.findPost({ cityId: "fresno-ca", questionId: "nope" }), null);
    assert.equal(await svc.findPost({ cityId: "fresno-ca", questionId: q.id, answerId: "nope" }), null);
  });

  it("removes one answer and keeps the question", async () => {
    const q = await ask("asker");
    await answer("local1", q.id, "Yes.");
    const a2 = (await answer("local2", q.id, "Mostly.")).answers[1];
    const removed = await svc.removePost({ cityId: "fresno-ca", questionId: q.id, answerId: a2.id });
    assert.equal(removed.userId, "local2");
    const [listed] = await svc.listQuestions("fresno-ca");
    assert.deepEqual(listed.answers.map((x) => x.text), ["Yes."]);
    assert.deepEqual(db.docs.get("city_questions/fresno-ca").participants.sort(), ["asker", "local1"]);
  });

  it("removes a question with its answers, and 404s when it's already gone", async () => {
    const q = await ask("asker");
    await answer("local", q.id);
    await svc.removePost({ cityId: "fresno-ca", questionId: q.id });
    assert.deepEqual(await svc.listQuestions("fresno-ca"), []);
    await assert.rejects(svc.removePost({ cityId: "fresno-ca", questionId: q.id }), { status: 404 });
  });
});
