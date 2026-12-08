const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const resolved = require.resolve(path.resolve(__dirname, "../src/config/firebase.js"));
require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: { db: {}, admin: {} } };

const { summarizeSession, titleFrom } = require("../src/services/ai/sessionStore");

describe("past chat summaries", () => {
  it("titleFrom collapses whitespace and trims long questions", () => {
    assert.equal(titleFrom("  safest\n city   in CA "), "safest city in CA");
    const long = titleFrom("x".repeat(200));
    assert.equal(long.length, 80);
    assert.ok(long.endsWith("…"));
  });

  it("uses the stored title, else the first question (older sessions)", () => {
    const ts = { toMillis: () => 0, toDate: () => new Date("2026-12-08T10:00:00Z") };
    assert.equal(summarizeSession("a", { title: "Stored", messages: [] }).title, "Stored");
    const old = summarizeSession("b", {
      messages: [{ role: "user", content: "Compare Irvine and Fresno" }, { role: "assistant", content: "…" }],
      lastActiveAt: ts,
    });
    assert.deepEqual(old, { sessionId: "b", title: "Compare Irvine and Fresno", lastActiveAt: "2026-12-08T10:00:00.000Z", turns: 1 });
    assert.equal(summarizeSession("c", {}).title, "Untitled chat");
  });
});
