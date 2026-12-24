const { setMock } = require("./helpers");
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

let answerImpl;
let sessions;
const saved = [];
setMock("src/config/env", { AI_ENABLED: true, NODE_ENV: "production" });
setMock("src/services/ai/agent", { answerQuery: (args) => answerImpl(args) });
const refunds = [];
setMock("src/services/personalService", { getAskContext: async () => ({ homeCity: null, interests: [] }) });
setMock("src/services/ai/quota", { async refundAiQuota(uid) { refunds.push(uid); return true; } });
setMock("src/services/ai/sessionStore", {
  SESSION_ID_RE: /^[0-9a-f-]{36}$/,
  async getSession(id) { return sessions[id] ?? null; },
  async saveSessionMessages(id, messages, userId, opts = {}) { saved.push({ id, messages, userId, title: opts.title ?? null }); },
  async writeAuditLog() {},
  async listUserSessions(uid) { return Object.entries(sessions).filter(([, v]) => v.userId === uid).map(([id]) => ({ sessionId: id })); },
  async deleteSession(id) { delete sessions[id]; },
  titleFrom: (t) => String(t).slice(0, 80),
});

const { runAiQuery, listAiSessions, deleteAiSession } = require("../src/controllers/aiController");

/** A minimal Express-like response that records what was written. */
function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, {
    locals: { aiRemaining: 7 },
    headers: {},
    chunks: [],
    statusCode: 200,
    writableEnded: false,
    status(code) { this.statusCode = code; return this; },
    set(h) { Object.assign(this.headers, h); return this; },
    flushHeaders() {},
    write(chunk) { this.chunks.push(chunk); },
    end() { this.writableEnded = true; },
    json(body) { this.body = body; this.writableEnded = true; },
  });
  return res;
}
const lines = (res) => res.chunks.join("").trim().split("\n").map((l) => JSON.parse(l));
const OWN = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  saved.length = 0;
  refunds.length = 0;
  sessions = { [OWN]: { userId: "me", messages: [{ role: "user", content: "earlier" }] } };
  answerImpl = async ({ onEvent }) => {
    onEvent?.({ type: "status", text: "Looking up Fresno" });
    onEvent?.({ type: "text", text: "Hi" });
    return { response: "Hi", toolCallTrace: [], cities: [{ slug: "fresno-ca" }], compare: null };
  };
});

describe("POST /api/ai/query streaming", () => {
  it("writes status, text and a done line with the payload", async () => {
    const res = fakeRes();
    await runAiQuery({ body: { query: "hi" }, headers: { accept: "application/x-ndjson" }, user: { sub: "me" } }, res);
    const out = lines(res);
    assert.equal(res.headers["Content-Type"], "application/x-ndjson; charset=utf-8");
    assert.deepEqual(out.map((e) => e.type), ["status", "text", "done"]);
    assert.equal(out[2].response, "Hi");
    assert.equal(out[2].remainingToday, 7);
    assert.equal(out[2].toolCallTrace, undefined);
    assert.ok(res.writableEnded);
  });

  it("reports a failure as an error line", async () => {
    answerImpl = async () => { throw Object.assign(new Error("The AI assistant is temporarily unavailable."), { status: 503, code: "AI_UNAVAILABLE" }); };
    const res = fakeRes();
    await runAiQuery({ body: { query: "hi" }, headers: { accept: "application/x-ndjson" }, user: { sub: "me" } }, res);
    assert.deepEqual(lines(res), [{ type: "error", code: "AI_UNAVAILABLE", message: "The AI assistant is temporarily unavailable." }]);
  });

  it("without the stream header, replies with JSON", async () => {
    const res = fakeRes();
    await runAiQuery({ body: { query: "hi" }, headers: {}, user: { sub: "me" } }, res);
    assert.equal(res.body.response, "Hi");
    assert.equal(res.chunks.length, 0);
  });

  it("continues only your own conversation", async () => {
    let seenHistory;
    answerImpl = async ({ history }) => { seenHistory = history; return { response: "ok", toolCallTrace: [], cities: [], compare: null }; };

    await runAiQuery({ body: { query: "hi", sessionId: OWN }, headers: {}, user: { sub: "me" } }, fakeRes());
    assert.equal(seenHistory.length, 1);

    const res = fakeRes();
    await runAiQuery({ body: { query: "hi", sessionId: OWN }, headers: {}, user: { sub: "someone-else" } }, res);
    assert.equal(seenHistory.length, 0);
    assert.notEqual(res.body.sessionId, OWN);
  });
});

describe("past chats", () => {
  const OWN = "11111111-1111-1111-1111-111111111111";
  const OTHER = "22222222-2222-2222-2222-222222222222";
  beforeEach(() => {
    sessions = { [OWN]: { userId: "me", messages: [] }, [OTHER]: { userId: "someone-else", messages: [] } };
  });

  it("lists only the caller's conversations", async () => {
    const res = fakeRes();
    await listAiSessions({ user: { sub: "me" } }, res);
    assert.deepEqual(res.body.sessions.map((s) => s.sessionId), [OWN]);
    assert.equal(res.headers["Cache-Control"], "no-store");
  });

  it("deletes your own conversation", async () => {
    const res = fakeRes();
    await deleteAiSession({ user: { sub: "me" }, params: { sessionId: OWN } }, res);
    assert.equal(res.body.deleted, true);
    assert.equal(sessions[OWN], undefined);
  });

  it("refuses to delete someone else's", async () => {
    await assert.rejects(
      deleteAiSession({ user: { sub: "me" }, params: { sessionId: OTHER } }, fakeRes()),
      (err) => err.status === 403,
    );
    assert.ok(sessions[OTHER]);
  });

  it("a new conversation's first turn is saved with a title", async () => {
    saved.length = 0;
    answerImpl = async () => ({ response: "ok", toolCallTrace: [], cities: [], compare: null });
    await runAiQuery({ body: { query: "Is Fresno affordable?" }, headers: {}, user: { sub: "me" } }, fakeRes());
    await new Promise((r) => setImmediate(r));
    assert.equal(saved.at(-1).title, "Is Fresno affordable?");
  });
});

describe("POST /api/ai/query input", () => {
  it("rejects a query that is only control characters", async () => {
    let called = false;
    answerImpl = async () => { called = true; return { response: "", toolCallTrace: [], cities: [], compare: null }; };
    await assert.rejects(
      runAiQuery({ body: { query: "\u0001\u0002 \u0007" }, headers: {}, user: { sub: "me" } }, fakeRes()),
      (e) => e.status === 400 && e.code === "MISSING_QUERY",
    );
    assert.equal(called, false);
  });
});

describe("POST /api/ai/query: a failed answer gives the question back", () => {
  const failing = async () => {
    throw Object.assign(new Error("Anthropic is down"), { status: 503, code: "AI_UNAVAILABLE" });
  };

  it("JSON: refunds once, then passes the error on", async () => {
    answerImpl = failing;
    const res = fakeRes();
    res.locals.aiQuotaTaken = true;
    await assert.rejects(runAiQuery({ body: { query: "hi" }, headers: {}, user: { sub: "me" } }, res), (e) => e.code === "AI_UNAVAILABLE");
    assert.deepEqual(refunds, ["me"]);
    assert.equal(res.locals.aiQuotaTaken, false);
  });

  it("stream: refunds and reports the error, with the restored count", async () => {
    answerImpl = failing;
    const res = fakeRes();
    res.locals.aiQuotaTaken = true;
    await runAiQuery({ body: { query: "hi" }, headers: { accept: "application/x-ndjson" }, user: { sub: "me" } }, res);
    assert.deepEqual(refunds, ["me"]);
    assert.equal(res.locals.aiRemaining, 8);
    assert.equal(lines(res).at(-1).type, "error");
  });

  it("doesn't refund an answered question, or one whose quota wasn't taken", async () => {
    const ok = fakeRes();
    ok.locals.aiQuotaTaken = true;
    await runAiQuery({ body: { query: "hi" }, headers: {}, user: { sub: "me" } }, ok);
    answerImpl = failing;
    const untaken = fakeRes();
    await assert.rejects(runAiQuery({ body: { query: "hi" }, headers: {}, user: { sub: "me" } }, untaken));
    assert.deepEqual(refunds, []);
  });

  it("doesn't refund when the person closed the stream mid-answer", async () => {
    const res = fakeRes();
    res.locals.aiQuotaTaken = true;
    answerImpl = async ({ signal }) => {
      res.emit("close");
      assert.equal(signal.aborted, true);
      throw new Error("aborted");
    };
    await runAiQuery({ body: { query: "hi" }, headers: { accept: "application/x-ndjson" }, user: { sub: "me" } }, res);
    assert.deepEqual(refunds, []);
  });
});
