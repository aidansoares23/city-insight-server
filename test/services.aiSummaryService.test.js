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
  const calls = { model: 0 };

  setMock("src/config/firebase.js", {
    admin: { firestore: { FieldValue: { serverTimestamp: () => "server-ts" } } },
    db: {
      collection(name) {
        return {
          doc(id) {
            return {
              async get() { return snap(docs[`${name}/${id}`] ?? null); },
              async set(data) { writes.push({ path: `${name}/${id}`, data }); },
            };
          },
        };
      },
    },
  });
  setMock("src/config/env.js", { AI_ENABLED: aiEnabled });
  setMock("src/services/ai/model.js", {
    AI_MODEL: "test-model",
    firstText: (r) => String(r.text ?? "").trim(),
    isRefusal: (r) => r?.stop_reason === "refusal",
    async createMessage() {
      calls.model += 1;
      if (modelImpl) return modelImpl();
      await new Promise((r) => setTimeout(r, 5));
      return { text: " A fine city. " };
    },
  });
  setMock("src/services/cityService.js", { fetchAllCityRows: async () => rows });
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

const SJ_INPUTS = { livability: 60, safety: 7, rent: 2800, population: 970000 };
const SJ_ROW = { id: "san-jose-ca", livabilityScore: 60, safetyScore: 7, medianRent: 2800, population: 970000 };

describe("aiSummaryService.getOrGenerateSummary", () => {
  it("404s for a city that doesn't exist, without calling the model", async () => {
    const { svc, calls, writes } = load({ docs: {} });
    await assert.rejects(svc.getOrGenerateSummary("sa-ca"), (err) => err.status === 404);
    assert.equal(calls.model, 0);
    assert.equal(writes.length, 0);
  });

  it("returns a fresh-enough cached summary without calling the model", async () => {
    const { svc, calls } = load({
      docs: {
        "cities/san-jose-ca": { name: "San Jose" },
        "city_summaries/san-jose-ca": { summary: "Cached.", reviewCountAtGeneration: 10, inputs: SJ_INPUTS },
        "city_stats/san-jose-ca": { count: 12 },
      },
      rows: [SJ_ROW],
    });
    const result = await svc.getOrGenerateSummary("san-jose-ca");
    assert.equal(result.summary, "Cached.");
    assert.equal(result.fresh, false);
    assert.equal(calls.model, 0);
  });

  it("rewrites a summary when a number it quotes has moved (a data refresh)", async () => {
    const { svc, calls } = load({
      docs: {
        "cities/san-jose-ca": { name: "San Jose" },
        "city_summaries/san-jose-ca": { summary: "Cached.", reviewCountAtGeneration: 10, inputs: SJ_INPUTS },
        "city_stats/san-jose-ca": { count: 10 },
      },
      rows: [{ ...SJ_ROW, safetyScore: 5.6 }],
    });
    const result = await svc.getOrGenerateSummary("san-jose-ca");
    assert.equal(result.summary, "A fine city.");
    assert.equal(calls.model, 1);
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
    await assert.rejects(svc.getOrGenerateSummary("san-mateo-ca"), (err) => err.status === 404);
    assert.equal(calls.model, 0);
    assert.equal(writes.length, 0);
  });

  it("with AI disabled: serves the stale cache, or 503 when there is none", async () => {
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
    await assert.rejects(empty.svc.getOrGenerateSummary("san-jose-ca"), (err) => err.status === 503);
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
