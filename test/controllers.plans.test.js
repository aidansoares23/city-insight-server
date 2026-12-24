// POST /api/plans and friends: daily limit, refund on failure, streaming, ownership.
const { setMock } = require("./helpers");
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const ROWS = ["davis-ca", "roseville-ca", "folsom-ca", "chico-ca"].map((id, i) => ({
  id, name: id.split("-")[0], state: "CA", medianRent: 1800 + i * 100, safetyScore: 6 + i, livabilityScore: 60, reviewCount: 1,
}));

let store;
let quotaLeft;
let refunds;
let agentImpl;
const errors = [];

setMock("src/config/env", { AI_ENABLED: true, NODE_ENV: "production" });
setMock("src/services/admin/errorLog", { recordServerError: (e) => errors.push(e) });
setMock("src/services/cityService", { fetchAllCityRows: async () => ROWS });
setMock("src/services/driveTimeService", { timesFrom: async () => ({ times: {}, estimated: false }) });
setMock("src/services/ai/quota", {
  async takeAiQuota(uid, opts) {
    assert.deepEqual(opts, { collection: "planQuota", limit: 3 });
    return quotaLeft--;
  },
  async refundAiQuota(uid, opts) { refunds.push([uid, opts.collection]); return true; },
});
setMock("src/services/ai/agent", {
  RefusalStop: class extends Error {},
  createRun: (system, opts) => ({ system, ...opts, finalInput: null, toolCallTrace: [], usage: {} }),
  runAgenticLoop: async (messages, run) => agentImpl(messages, run),
});
setMock("src/config/firebase", {
  admin: {},
  db: {
    collection: (name) => ({
      doc: (id = `p${Object.keys(store[name] ?? {}).length + 1}`) => ({
        id,
        async get() { const d = store[name]?.[id]; return { exists: !!d, id, data: () => d, ref: this }; },
        async set(d) { (store[name] ??= {})[id] = d; },
        async update(p) { Object.assign(store[name][id], p); },
        async delete() { delete store[name][id]; },
      }),
      where: (f, _op, v) => ({
        async get() {
          return { docs: Object.entries(store[name] ?? {}).filter(([, d]) => d[f] === v).map(([id, d]) => ({ id, data: () => d, ref: {} })) };
        },
      }),
    }),
  },
});

const ctrl = require("../src/controllers/planController");

function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, {
    headers: {}, chunks: [], statusCode: 200, writableEnded: false,
    status(c) { this.statusCode = c; return this; },
    set(h, v) { if (typeof h === "string") this.headers[h] = v; else Object.assign(this.headers, h); return this; },
    flushHeaders() {},
    write(c) { this.chunks.push(c); },
    end() { this.writableEnded = true; },
    json(b) { this.body = b; this.writableEnded = true; },
  });
  return res;
}
const lines = (res) => res.chunks.join("").trim().split("\n").map((l) => JSON.parse(l));
const INTAKE = { housing: "rent", monthlyBudget: 2500 };
const goodAgent = async (_m, run) => {
  run.onEvent({ type: "status", text: "Reading what locals answered about Davis" });
  run.finalInput = {
    summary: "Two good fits.",
    shortlist: [
      { slug: "davis-ca", why: "w", tradeoffs: "t", askLocals: "q" },
      { slug: "folsom-ca", why: "w", tradeoffs: "t", askLocals: "q" },
      { slug: "roseville-ca", why: "w", tradeoffs: "t", askLocals: "q" },
    ],
    checklist: [{ when: "now", task: "Visit" }],
  };
};

beforeEach(() => {
  store = {};
  quotaLeft = 2;
  refunds = [];
  errors.length = 0;
  agentImpl = goodAgent;
});

describe("POST /api/plans", () => {
  it("streams status lines, then the saved plan", async () => {
    const res = fakeRes();
    await ctrl.createPlan({ body: INTAKE, headers: { accept: "application/x-ndjson" }, user: { sub: "u1" } }, res);
    const out = lines(res);
    assert.equal(out.at(-1).type, "done");
    assert.ok(out.some((e) => e.text === "Reading what locals answered about Davis"));
    assert.ok(out.some((e) => e.text === "Writing your plan"));
    const plan = out.at(-1).plan;
    assert.deepEqual(plan.result.shortlist.map((c) => c.slug), ["davis-ca", "folsom-ca", "roseville-ca"]);
    assert.equal(Object.values(store.move_plans)[0].userId, "u1");
    assert.deepEqual(refunds, []);
  });

  it("the agent runs with Ask's tools plus submitPlan, its own budget line, and no streamed text", async () => {
    let seen;
    agentImpl = async (m, run) => { seen = run; return goodAgent(m, run); };
    await ctrl.createPlan({ body: INTAKE, headers: {}, user: { sub: "u1" } }, fakeRes());
    assert.equal(seen.feature, "plan");
    assert.equal(seen.streamText, false);
    assert.equal(seen.finalTool, "submitPlan");
    assert.ok(seen.tools.some((t) => t.name === "getLocalKnowledge"));
    assert.ok(seen.tools.some((t) => t.name === "submitPlan"));
  });

  it("refuses a 4th plan in a day without running anything", async () => {
    quotaLeft = -1;
    agentImpl = async () => assert.fail("must not run");
    await assert.rejects(ctrl.createPlan({ body: INTAKE, headers: {}, user: { sub: "u1" } }, fakeRes()), { code: "DAILY_PLAN_LIMIT", status: 429 });
  });

  it("validates before taking a plan from the day's count", async () => {
    quotaLeft = 99;
    await assert.rejects(ctrl.createPlan({ body: { housing: "rent" }, headers: {}, user: { sub: "u1" } }, fakeRes()), { code: "VALIDATION_ERROR" });
    assert.equal(quotaLeft, 99);
  });

  it("gives the plan back when building fails (JSON and stream)", async () => {
    agentImpl = async () => { throw Object.assign(new Error("down"), { status: 503, code: "AI_UNAVAILABLE" }); };
    await assert.rejects(ctrl.createPlan({ body: INTAKE, headers: {}, user: { sub: "u1" } }, fakeRes()), { code: "AI_UNAVAILABLE" });
    const res = fakeRes();
    await ctrl.createPlan({ body: INTAKE, headers: { accept: "application/x-ndjson" }, user: { sub: "u1" } }, res);
    assert.deepEqual(lines(res).at(-1), { type: "error", code: "AI_UNAVAILABLE", message: "down" });
    assert.deepEqual(refunds, [["u1", "planQuota"], ["u1", "planQuota"]]);
    assert.equal(store.move_plans, undefined);
  });

  it("an unexpected error streams a generic message and is logged", async () => {
    agentImpl = async () => { throw new Error("secret internals"); };
    const res = fakeRes();
    await ctrl.createPlan({ body: INTAKE, headers: { accept: "application/x-ndjson" }, user: { sub: "u1" } }, res);
    assert.match(lines(res).at(-1).message, /Something went wrong/);
    assert.equal(errors.length, 1);
  });
});

describe("GET/PATCH/DELETE /api/plans/:planId", () => {
  it("owner can read, tick and delete; others get 404", async () => {
    const res = fakeRes();
    await ctrl.createPlan({ body: INTAKE, headers: {}, user: { sub: "u1" } }, res);
    const id = res.body.plan.id;

    const got = fakeRes();
    await ctrl.getPlan({ params: { planId: id }, user: { sub: "u1" } }, got);
    assert.equal(got.body.plan.id, id);
    assert.equal(got.headers["Cache-Control"], "private, no-store");
    await assert.rejects(ctrl.getPlan({ params: { planId: id }, user: { sub: "u2" } }, fakeRes()), { status: 404 });

    const patched = fakeRes();
    await ctrl.updatePlan({ params: { planId: id }, body: { checklistDone: [0] }, user: { sub: "u1" } }, patched);
    assert.deepEqual(patched.body, { checklistDone: [0] });

    const list = fakeRes();
    await ctrl.listPlans({ user: { sub: "u1" } }, list);
    assert.equal(list.body.plans[0].checklistDone, 1);

    await assert.rejects(ctrl.deletePlan({ params: { planId: id }, user: { sub: "u2" } }, fakeRes()), { status: 404 });
    const del = fakeRes();
    await ctrl.deletePlan({ params: { planId: id }, user: { sub: "u1" } }, del);
    assert.equal(del.statusCode, 204);
  });
});
