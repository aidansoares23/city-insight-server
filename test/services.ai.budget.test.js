const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

describe("AI daily budget", () => {
  let budget;
  beforeEach(() => {
    setMock("src/config/env", { NODE_ENV: "test", AI_DAILY_BUDGET_USD: 2 });
    budget = fresh("src/services/ai/budget.js");
  });

  const day = Date.parse("2026-12-09T12:00:00Z");

  it("allows calls under the budget and blocks at it", async () => {
    await budget.assertWithinBudget({ now: day, readStored: async () => 1.5 });
    budget.noteSpend(0.6, day);
    await assert.rejects(
      budget.assertWithinBudget({ now: day + 1000, readStored: async () => 1.5 }),
      (err) => err.status === 503 && err.code === "AI_BUDGET_REACHED",
    );
  });

  it("reads stored spend at most once a minute", async () => {
    let reads = 0;
    const readStored = async () => (reads += 1, 0);
    await budget.spentToday({ now: day, readStored });
    await budget.spentToday({ now: day + 30_000, readStored });
    assert.equal(reads, 1);
    await budget.spentToday({ now: day + 61_000, readStored });
    assert.equal(reads, 2);
  });

  it("starts fresh on a new UTC day", async () => {
    budget.noteSpend(5, day);
    const next = Date.parse("2026-12-10T00:00:01Z");
    assert.equal(await budget.spentToday({ now: next, readStored: async () => 0 }), 0);
  });

  it("fails open when the stored spend can't be read", async () => {
    await budget.assertWithinBudget({ now: day, readStored: async () => { throw new Error("quota"); } });
  });

  it("a budget of 0 turns the ceiling off", async () => {
    budget.noteSpend(1000, day);
    await budget.assertWithinBudget({ now: day, budget: 0 });
  });
});
