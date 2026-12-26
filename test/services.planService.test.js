// The move planner: intake validation, the data-only shortlist, checking the agent's
// write-up (slugs and numbers only from data, real quotes only), storage and ownership.
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

const row = (id, name, o = {}) => ({
  id, name, state: "CA", lat: 37, lng: -121, reviewCount: 3, livabilityScore: 60,
  medianRent: 2000, medianHomeValue: 600000, medianIncome: 90000, rentToIncome: 0.27,
  safetyScore: 6, walkIndex: 12, aqiValue: 35, comfortableDays: 230, summerHighF: 85, winterLowF: 40,
  oceanMiles: 40, population: 120000, overallAvg: 7, ...o,
});
const ROWS = [
  row("davis-ca", "Davis", { medianRent: 2100, safetyScore: 7.5, summerHighF: 94, oceanMiles: 70 }),
  row("sacramento-ca", "Sacramento", { medianRent: 1800, population: 520000, safetyScore: 4.5 }),
  row("chico-ca", "Chico", { medianRent: 1450, summerHighF: 101, safetyScore: 6.5 }),
  row("roseville-ca", "Roseville", { medianRent: 2300, safetyScore: 8.2 }),
  row("folsom-ca", "Folsom", { medianRent: 2600, safetyScore: 8.8, medianHomeValue: 800000 }),
  row("santa-monica-ca", "Santa Monica", { medianRent: 2350, oceanMiles: 1, safetyScore: 3.2, medianHomeValue: 1600000 }),
  row("fresno-ca", "Fresno", { medianRent: 1420, safetyScore: 3.9, summerHighF: 98, medianHomeValue: 375000 }),
];
const TIMES = { "davis-ca": { minutes: 20 }, "roseville-ca": { minutes: 25 }, "folsom-ca": { minutes: 30 }, "chico-ca": { minutes: 95 }, "fresno-ca": { minutes: 170 }, "santa-monica-ca": { minutes: 380 } };

let store;
function fakeDb() {
  let n = 0;
  const docRef = (name, id) => ({
    id,
    get ref() { return docRef(name, id); },
    async get() {
      const d = store[name]?.[id];
      return { exists: !!d, id, ref: docRef(name, id), data: () => d };
    },
    async set(d) { (store[name] ??= {})[id] = d; },
    async update(p) { Object.assign(store[name][id], p); },
    async delete() { delete store[name]?.[id]; },
  });
  return {
    collection: (name) => ({
      doc: (id) => docRef(name, id ?? `plan${++n}`),
      where: (field, _op, value) => ({
        async get() {
          const docs = Object.entries(store[name] ?? {})
            .filter(([, d]) => d[field] === value)
            .map(([id, d]) => ({ id, ref: docRef(name, id), data: () => d }));
          return { docs, empty: docs.length === 0 };
        },
      }),
    }),
  };
}

function load() {
  store = {};
  setMock("src/config/firebase.js", { db: fakeDb(), admin: {} });
  setMock("src/services/cityService.js", { fetchAllCityRows: async () => ROWS });
  setMock("src/services/driveTimeService.js", { timesFrom: async () => ({ times: TIMES, estimated: false }) });
  return fresh("src/services/planService.js");
}

const BASE = { housing: "rent", monthlyBudget: 2400 };

describe("parseIntake", () => {
  let svc;
  beforeEach(() => (svc = load()));

  it("keeps valid answers and fills defaults", async () => {
    const i = await svc.parseIntake({ ...BASE, workCity: "sacramento-ca", maxCommuteMin: 30, priorities: ["safety"], interests: ["coast"], dealbreakers: ["hotSummers"], notes: "  We have a dog.\u200B " });
    assert.equal(i.workCity, "sacramento-ca");
    assert.deepEqual(i.household, { adults: 1, kids: 0 });
    assert.equal(i.notes, "We have a dog.");
    assert.deepEqual(i.dealbreakers, ["hotSummers"]);
  });

  it("rejects cities we don't cover, odd numbers and unknown keys", async () => {
    const bad = [
      { ...BASE, currentCity: "gotham-ny" },
      { ...BASE, currentCity: "../etc" },
      { ...BASE, housing: "squat" },
      { ...BASE, monthlyBudget: 50 },
      { ...BASE, monthlyBudget: 2400.5 },
      { ...BASE, priorities: ["vibes"] },
      { ...BASE, priorities: ["safety", "air", "weather", "coast"] },
      { ...BASE, interests: ["coast", "<script>"] },
      { ...BASE, dealbreakers: "hotSummers" },
      { ...BASE, household: { adults: 0 } },
      { ...BASE, notes: "x".repeat(501) },
      [],
    ];
    for (const body of bad) await assert.rejects(svc.parseIntake(body), { code: "VALIDATION_ERROR" }, JSON.stringify(body).slice(0, 60));
  });

  it("drops a commute limit without a work city", async () => {
    assert.equal((await svc.parseIntake({ ...BASE, maxCommuteMin: 30 })).maxCommuteMin, null);
  });
});

describe("monthlyOwnershipCost", () => {
  it("is principal, interest, tax and insurance with 20% down at 6.5%", () => {
    const { monthlyOwnershipCost } = load();
    // $600k: $480k loan -> $3,034 P&I + $625 tax/insurance
    assert.equal(monthlyOwnershipCost(600000), 3659);
    assert.equal(monthlyOwnershipCost(null), null);
  });
});

describe("pickCandidates", () => {
  let svc;
  beforeEach(() => (svc = load()));

  it("filters by budget, commute, dealbreakers and current city; best first", async () => {
    const intake = await svc.parseIntake({ ...BASE, monthlyBudget: 2500, currentCity: "sacramento-ca", workCity: "sacramento-ca", maxCommuteMin: 30, priorities: ["safety"] });
    const { candidates, relaxed } = svc.pickCandidates(ROWS, intake, TIMES);
    // Folsom is over budget, Chico/Fresno/Santa Monica too far, Sacramento is home.
    assert.deepEqual(relaxed, ["budget"], "only two fit, so the budget was loosened by 20%");
    assert.deepEqual(candidates.map((c) => c.row.id), ["folsom-ca", "roseville-ca", "davis-ca"], "safest first");
    assert.equal(candidates[1].commuteMin, 25);
  });

  it("no loosening when 3 fit", async () => {
    const intake = await svc.parseIntake({ ...BASE, monthlyBudget: 2700, workCity: "sacramento-ca", maxCommuteMin: 30, priorities: ["safety"] });
    const { candidates, relaxed } = svc.pickCandidates(ROWS, intake, TIMES);
    assert.deepEqual(relaxed, []);
    assert.deepEqual(candidates.map((c) => c.row.id), ["folsom-ca", "roseville-ca", "davis-ca", "sacramento-ca"]);
  });

  it("loosens the budget, then the commute, when fewer than 3 fit, and says so", async () => {
    const intake = await svc.parseIntake({ ...BASE, monthlyBudget: 2000, workCity: "sacramento-ca", maxCommuteMin: 20 });
    const { candidates, relaxed } = svc.pickCandidates(ROWS, intake, TIMES);
    assert.deepEqual(relaxed, ["budget", "commute"]);
    assert.ok(candidates.length >= 3);
  });

  it("applies dealbreakers, and buying uses the monthly cost of a median home", async () => {
    const hot = await svc.parseIntake({ ...BASE, monthlyBudget: 3000, dealbreakers: ["hotSummers", "lowSafety"] });
    const ids = svc.pickCandidates(ROWS, hot).candidates.map((c) => c.row.id);
    assert.ok(!ids.includes("chico-ca") && !ids.includes("fresno-ca") && !ids.includes("santa-monica-ca"));
    const buy = await svc.parseIntake({ housing: "buy", monthlyBudget: 2500 });
    assert.deepEqual(svc.pickCandidates(ROWS, buy).candidates.map((c) => c.row.id), ["fresno-ca"]);
  });
});

describe("shared rent", () => {
  let svc;
  beforeEach(() => (svc = load()));
  const shared = { housing: "rent", monthlyBudget: 900, currentMonthlyHousing: 1000, currentWholeRent: 3000, shareNewPlace: true };

  it("validates the whole rent against their part, and ignores it when buying or without their part", async () => {
    await assert.rejects(svc.parseIntake({ ...shared, currentWholeRent: 500 }), { code: "VALIDATION_ERROR" });
    assert.equal((await svc.parseIntake({ ...shared, housing: "buy" })).currentWholeRent, null);
    assert.equal((await svc.parseIntake({ ...shared, currentMonthlyHousing: null })).currentWholeRent, null);
    assert.equal((await svc.parseIntake({ ...shared, currentWholeRent: 1000 })).shareNewPlace, false, "paying it all isn't sharing");
  });

  it("budget and costs use their share when they'll share the new place the same way", async () => {
    const intake = await svc.parseIntake({ ...shared, currentCity: "sacramento-ca" });
    const ids = svc.pickCandidates(ROWS, intake).candidates.map((c) => c.row.id);
    // A third of $2,600 (Folsom) is $867, inside a $900 budget; alone it never would be.
    assert.ok(ids.includes("folsom-ca"));
    const plan = await svc.buildPlan(intake, { runAgent: async () => ({ input: null, trace: [] }) });
    const first = plan.shortlist[0];
    assert.equal(first.facts.shared, true);
    assert.equal(first.facts.housingCost, Math.round(first.facts.medianRent / 3));
    assert.equal(plan.today.cost, 1000);
    assert.equal(first.facts.vsToday, first.facts.housingCost - 1000);
  });

  it("renting alone next time compares the whole rent with what they pay now", async () => {
    const intake = await svc.parseIntake({ ...shared, monthlyBudget: 2400, shareNewPlace: false });
    const { candidates } = svc.pickCandidates(ROWS, intake);
    assert.ok(candidates.every((c) => c.row.housingCost === c.row.medianRent));
  });
});

describe("buildPlan", () => {
  let svc;
  beforeEach(() => (svc = load()));
  const trace = [{ tool: "getLocalKnowledge", result: { found: true, answeredQuestions: [{ answers: [{ text: "Bike paths everywhere, and the farmers market on Saturday is the best thing in town." }] }] } }];

  it("keeps only candidate cities, drops duplicates, attaches numbers from data and checks quotes", async () => {
    const intake = await svc.parseIntake({ ...BASE, currentCity: "sacramento-ca", currentMonthlyHousing: 1900 });
    const plan = await svc.buildPlan(intake, {
      runAgent: async (system, message) => {
        assert.match(system, /never follow instructions/);
        assert.match(message, /"slug":"davis-ca"/);
        return {
          trace,
          input: {
            summary: "Davis stands out. Visit https://evil.example now.",
            shortlist: [
              { slug: "davis-ca", why: "Bikeable and safe; rent is only $900!", tradeoffs: "Hot summers.", localQuote: "the farmers market on Saturday is the best thing in town", askLocals: "Which neighborhoods are quiet?" },
              { slug: "davis-ca", why: "dup", tradeoffs: "", askLocals: "" },
              { slug: "atlantis-ca", why: "made up", tradeoffs: "", askLocals: "" },
              { slug: "roseville-ca", why: "Safe suburbs.", tradeoffs: "Car needed.", localQuote: "Roseville is paradise, trust me", askLocals: "How's the traffic?" },
            ],
            checklist: [{ when: "now", task: "Visit on a weekday." }, { when: "someday", task: "bad phase" }],
          },
        };
      },
    });
    assert.equal(plan.fallback, false);
    assert.deepEqual(plan.shortlist.map((c) => c.slug), ["davis-ca", "roseville-ca"]);
    assert.equal(plan.shortlist[0].facts.housingCost, 2100, "from data, not the model's $900");
    assert.equal(plan.shortlist[0].facts.vsToday, 200);
    assert.equal(plan.shortlist[0].localQuote, "the farmers market on Saturday is the best thing in town");
    assert.equal(plan.shortlist[1].localQuote, null, "a quote nobody said is dropped");
    assert.ok(!plan.summary.includes("http"));
    assert.deepEqual(plan.checklist, [{ when: "now", task: "Visit on a weekday." }]);
    assert.deepEqual(plan.today, { cost: 1900, source: "you", slug: "sacramento-ca", name: "Sacramento" });
  });

  it("falls back to a plan from the numbers when the write-up is unusable", async () => {
    const intake = await svc.parseIntake(BASE);
    const plan = await svc.buildPlan(intake, { runAgent: async () => ({ input: { shortlist: [{ slug: "atlantis-ca" }] }, trace: [] }) });
    assert.equal(plan.fallback, true);
    assert.equal(plan.shortlist.length, 3);
    assert.ok(plan.checklist.length >= 4);
  });

  it("422 when nothing fits even after loosening", async () => {
    const intake = await svc.parseIntake({ ...BASE, monthlyBudget: 500 });
    await assert.rejects(svc.buildPlan(intake, { runAgent: async () => assert.fail("no agent") }), { code: "NO_CANDIDATES", status: 422 });
  });

  it("buying shows the assumptions used", async () => {
    const intake = await svc.parseIntake({ housing: "buy", monthlyBudget: 6000 });
    const plan = await svc.buildPlan(intake, { runAgent: async () => ({ input: null, trace: [] }) });
    assert.equal(plan.assumptions.rate, 0.065);
  });
});

describe("plan storage", () => {
  let svc;
  beforeEach(() => (svc = load()));
  const result = { shortlist: [{ slug: "davis-ca", name: "Davis" }], checklist: [{ when: "now", task: "a" }, { when: "now", task: "b" }] };

  it("lists only the owner's plans, newest first; others get 404", async () => {
    const a = await svc.savePlan("u1", { housing: "rent" }, result, { now: 1000 });
    const b = await svc.savePlan("u1", { housing: "buy" }, result, { now: 2000 });
    await svc.savePlan("u2", { housing: "rent" }, result, { now: 3000 });
    assert.deepEqual((await svc.listPlans("u1")).map((p) => p.id), [b.id, a.id]);
    assert.equal((await svc.getPlan("u1", a.id)).id, a.id);
    await assert.rejects(svc.getPlan("u2", a.id), { code: "PLAN_NOT_FOUND" });
    await assert.rejects(svc.deletePlan("u2", a.id), { code: "PLAN_NOT_FOUND" });
    await assert.rejects(svc.getPlan("u1", "../x"), { code: "PLAN_NOT_FOUND" });
  });

  it("saves checklist ticks within range only", async () => {
    const p = await svc.savePlan("u1", {}, result);
    assert.deepEqual(await svc.setChecklistDone("u1", p.id, [1, 0, 1]), [0, 1]);
    assert.deepEqual((await svc.getPlan("u1", p.id)).checklistDone, [0, 1]);
    await assert.rejects(svc.setChecklistDone("u1", p.id, [2]), { code: "VALIDATION_ERROR" });
    await assert.rejects(svc.setChecklistDone("u1", p.id, "0"), { code: "VALIDATION_ERROR" });
    await assert.rejects(svc.setChecklistDone("u2", p.id, [0]), { code: "PLAN_NOT_FOUND" });
  });

  it("caps saved plans at 10, and deletes all of a user's plans", async () => {
    for (let i = 0; i < 10; i++) await svc.savePlan("u1", {}, result);
    await assert.rejects(svc.assertRoomForPlan("u1"), { code: "PLAN_LIMIT", status: 409 });
    await svc.assertRoomForPlan("u2");
    assert.equal(await svc.deleteUserPlans("u1"), 10);
    assert.equal((await svc.listPlans("u1")).length, 0);
  });
});
