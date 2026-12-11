const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

function snap(data) {
  return { exists: data != null, data: () => data };
}

/**
 * Loads aiSummaryService with an in-memory Firestore and a counting model stub.
 * `docs` maps "collection/id" → data.
 */
function load({ docs = {}, aiEnabled = true, modelImpl, rows = [] } = {}) {
  const writes = [];
  const calls = { model: 0, reads: {} };

  setMock("src/config/firebase.js", {
    admin: { firestore: { FieldValue: { serverTimestamp: () => "server-ts" } } },
    db: {
      collection(name) {
        return {
          doc(id) {
            return {
              async get() {
                calls.reads[name] = (calls.reads[name] ?? 0) + 1;
                return snap(docs[`${name}/${id}`] ?? null);
              },
              async set(data) { writes.push({ path: `${name}/${id}`, data }); },
            };
          },
        };
      },
    },
  });
  setMock("src/config/env.js", { AI_ENABLED: true });
  setMock("src/services/aiSettings.js", { isAiFeatureEnabled: async (f) => f === "summaries" && aiEnabled });
  setMock("src/services/ai/model.js", {
    AI_MODEL: "test-model",
    firstText: (r) => String(r.text ?? "").trim(),
    isRefusal: (r) => r?.stop_reason === "refusal",
    async createMessage(req) {
      calls.model += 1;
      if (modelImpl) return modelImpl(req);
      await new Promise((r) => setTimeout(r, 5));
      return { text: " A fine city. " };
    },
  });
  // Real list rows carry each city's review count; take it from the test's city_stats doc.
  const withCounts = rows.map((r) => ({ reviewCount: docs[`city_stats/${r.id}`]?.count ?? 0, ...r }));
  setMock("src/services/cityService.js", { fetchAllCityRows: async () => withCounts });
  setMock("src/services/ai/queryService.js", {
    async getCity(name) {
      // Fuzzy, like the real thing: "sa" would match San Jose.
      return {
        found: true,
        cities: [{ slug: "san-jose-ca", name: "San Jose", state: "CA", stats: { reviewCount: 3 }, metrics: {} }],
        query: name,
      };
    },
    async aggregateReviews() {
      return { found: true, city: { slug: "san-jose-ca" }, recentReviews: [] };
    },
  });

  const p = require.resolve("../src/services/aiSummaryService");
  delete require.cache[p];
  return { svc: require("../src/services/aiSummaryService"), writes, calls };
}

const SJ_ROW = { id: "san-jose-ca", livabilityScore: 60, safetyScore: 7, medianRent: 2800, population: 970000 };
const OTHERS = [
  { id: "a-ca", livabilityScore: 50, safetyScore: 5, medianRent: 1500, population: 40000 },
  { id: "b-ca", livabilityScore: 70, safetyScore: 8, medianRent: 2000, population: 120000 },
  { id: "c-ca", livabilityScore: 55, safetyScore: 6, medianRent: 3200, population: 300000 },
];
const ROWS = [SJ_ROW, ...OTHERS];
const DAY = 24 * 60 * 60 * 1000;
const at = (msAgo) => ({ toMillis: () => Date.now() - msAgo });

describe("aiSummaryService.getOrGenerateSummary", () => {
  it("404s for a city that doesn't exist, without calling the model", async () => {
    const { svc, calls, writes } = load({ docs: {} });
    await assert.rejects(svc.getOrGenerateSummary("sa-ca"), (err) => err.status === 404);
    assert.equal(calls.model, 0);
    assert.equal(writes.length, 0);
  });

  it("returns a fresh-enough cached summary without calling the model", async () => {
    const { svc } = load();
    const inputs = svc.summaryInputs(SJ_ROW, ROWS);
    const { svc: svc2, calls } = load({
      docs: {
        "cities/san-jose-ca": { name: "San Jose" },
        "city_summaries/san-jose-ca": { summary: "Cached.", reviewCountAtGeneration: 10, inputs, generatedAt: at(30 * DAY) },
        "city_stats/san-jose-ca": { count: 12 },
      },
      rows: ROWS,
    });
    const result = await svc2.getOrGenerateSummary("san-jose-ca");
    assert.equal(result.summary, "Cached.");
    assert.equal(result.fresh, false);
    assert.equal(calls.model, 0);
  });

  it("serves repeat visits from memory: no reads for a city in the list", async () => {
    const { svc } = load();
    const inputs = svc.summaryInputs(SJ_ROW, ROWS);
    const { svc: svc2, calls } = load({
      docs: {
        "cities/san-jose-ca": { name: "San Jose" },
        "city_summaries/san-jose-ca": { summary: "Cached.", reviewCountAtGeneration: 10, inputs, generatedAt: at(30 * DAY) },
        "city_stats/san-jose-ca": { count: 10 },
      },
      rows: ROWS,
    });
    await svc2.getOrGenerateSummary("san-jose-ca");
    await svc2.getOrGenerateSummary("san-jose-ca");
    assert.deepEqual(calls.reads, { city_summaries: 1 });
  });

  it("reads the saved summary again after a rewrite or a drop", async () => {
    const { svc, calls } = load({ docs: { "cities/san-jose-ca": {} }, rows: ROWS });
    await svc.getOrGenerateSummary("san-jose-ca");
    assert.equal(calls.reads.city_summaries, 1);
    await svc.getOrGenerateSummary("san-jose-ca");
    assert.equal(calls.reads.city_summaries, 2, "a save clears the cached doc");
  });

  it("replaces a summary written in the old number-quoting style once", async () => {
    const { svc, calls } = load({
      docs: {
        "cities/san-jose-ca": { name: "San Jose" },
        "city_summaries/san-jose-ca": {
          summary: "Old style.",
          reviewCountAtGeneration: 10,
          inputs: { livability: 60, safety: 7, rent: 2800, population: 970000 },
          generatedAt: at(DAY),
        },
        "city_stats/san-jose-ca": { count: 10 },
      },
      rows: ROWS,
    });
    const result = await svc.getOrGenerateSummary("san-jose-ca");
    assert.equal(result.summary, "A fine city.");
    assert.equal(calls.model, 1);
  });

  it("rewrites once a city changes band, but not before the summary is 14 days old", async () => {
    const { svc } = load();
    const inputs = svc.summaryInputs(SJ_ROW, ROWS);
    // Every other city now safer than San Jose: it drops from the middle to the bottom third.
    const saferElsewhere = ROWS.map((r) => (r.id === "san-jose-ca" ? r : { ...r, safetyScore: 9 + Math.random() / 2 }));
    assert.notDeepEqual(svc.summaryInputs(SJ_ROW, saferElsewhere), inputs);

    const fresh = load({
      docs: {
        "cities/san-jose-ca": {},
        "city_summaries/san-jose-ca": { summary: "Cached.", reviewCountAtGeneration: 10, inputs, generatedAt: at(3 * DAY) },
        "city_stats/san-jose-ca": { count: 10 },
      },
      rows: saferElsewhere,
    });
    assert.equal((await fresh.svc.getOrGenerateSummary("san-jose-ca")).summary, "Cached.");
    assert.equal(fresh.calls.model, 0);

    const old = load({
      docs: {
        "cities/san-jose-ca": {},
        "city_summaries/san-jose-ca": { summary: "Cached.", reviewCountAtGeneration: 10, inputs, generatedAt: at(20 * DAY) },
        "city_stats/san-jose-ca": { count: 10 },
      },
      rows: saferElsewhere,
    });
    assert.equal((await old.svc.getOrGenerateSummary("san-jose-ca")).summary, "A fine city.");
    assert.equal(old.calls.model, 1);
  });

  it("ignores small data moves that keep the city in the same band", async () => {
    const { svc } = load();
    const nudged = ROWS.map((r) => (r.id === "san-jose-ca" ? { ...r, safetyScore: 7.2, medianRent: 2850 } : r));
    assert.deepEqual(svc.summaryInputs(nudged[0], nudged), svc.summaryInputs(SJ_ROW, ROWS));
  });

  it("rewrites at once when reviews were removed, even if recent", async () => {
    const { svc } = load();
    const cached = { reviewCountAtGeneration: 10, inputs: svc.summaryInputs(SJ_ROW, ROWS), generatedAt: at(DAY) };
    assert.equal(svc.shouldRegenerate(cached, 9), true);
    assert.equal(svc.shouldRegenerate(cached, 14), false); // new reviews wait for the 14 days
    assert.equal(svc.shouldRegenerate({ ...cached, generatedAt: at(15 * DAY) }, 15), true);
  });

  it("asks the model for words, not numbers", async () => {
    let prompt = "";
    const { svc } = load({
      rows: ROWS,
      modelImpl: (req) => ((prompt = req.messages[0].content), { text: "Calm." }),
    });
    await svc.generateCitySummary("san-jose-ca");
    assert.match(prompt, /Do not include any numbers/);
    assert.match(prompt, /safer than most|about average for safety|less safe than most/);
    assert.doesNotMatch(prompt, /2,800|970,000|\/100/);
  });

  it("generates, trims and saves when nothing is cached", async () => {
    const { svc, calls, writes } = load({ docs: { "cities/san-jose-ca": { name: "San Jose" } } });
    const result = await svc.getOrGenerateSummary("san-jose-ca");
    assert.equal(result.summary, "A fine city.");
    assert.equal(result.fresh, true);
    assert.equal(calls.model, 1);
    assert.equal(writes[0].path, "city_summaries/san-jose-ca");
  });

  it("concurrent requests for the same city share one generation", async () => {
    const { svc, calls } = load({ docs: { "cities/san-jose-ca": { name: "San Jose" } } });
    await Promise.all([svc.getOrGenerateSummary("san-jose-ca"), svc.getOrGenerateSummary("san-jose-ca")]);
    assert.equal(calls.model, 1);
  });

  it("never summarizes a fuzzy match under a different id", async () => {
    // City doc exists for this id, but getCity only finds san-jose-ca.
    const { svc, calls, writes } = load({ docs: { "cities/san-mateo-ca": { name: "San Mateo" } } });
    const original = console.warn;
    console.warn = () => {};
    try {
      assert.equal((await svc.getOrGenerateSummary("san-mateo-ca")).summary, null);
    } finally {
      console.warn = original;
    }
    assert.equal(calls.model, 0);
    assert.equal(writes.length, 0);
  });

  it("with summaries off: serves the stale cache, or no summary when there is none", async () => {
    const stale = load({
      aiEnabled: false,
      docs: {
        "cities/san-jose-ca": {},
        "city_summaries/san-jose-ca": { summary: "Old.", reviewCountAtGeneration: 0 },
        "city_stats/san-jose-ca": { count: 500 },
      },
    });
    const result = await stale.svc.getOrGenerateSummary("san-jose-ca");
    assert.deepEqual([result.summary, result.stale], ["Old.", true]);
    assert.equal(stale.calls.model, 0);

    const empty = load({ aiEnabled: false, docs: { "cities/san-jose-ca": {} } });
    const none = await empty.svc.getOrGenerateSummary("san-jose-ca");
    assert.equal(none.summary, null);
    assert.equal(empty.calls.model, 0);
  });

  it("returns no summary, not an error, when generation fails with nothing cached", async () => {
    const { svc, writes } = load({
      modelImpl: () => { throw Object.assign(new Error("down"), { status: 503 }); },
      docs: { "cities/san-jose-ca": {} },
    });
    const original = console.warn;
    console.warn = () => {};
    try {
      const result = await svc.getOrGenerateSummary("san-jose-ca");
      assert.equal(result.summary, null);
      assert.equal(writes.length, 0);
    } finally {
      console.warn = original;
    }
  });

  it("falls back to the stale cache when generation fails", async () => {
    const { svc } = load({
      modelImpl: () => { throw Object.assign(new Error("down"), { status: 503 }); },
      docs: {
        "cities/san-jose-ca": {},
        "city_summaries/san-jose-ca": { summary: "Old.", reviewCountAtGeneration: 0 },
        "city_stats/san-jose-ca": { count: 500 },
      },
    });
    const original = console.warn;
    console.warn = () => {};
    try {
      const result = await svc.getOrGenerateSummary("san-jose-ca");
      assert.deepEqual([result.summary, result.stale], ["Old.", true]);
    } finally {
      console.warn = original;
    }
  });
});
