const { setMock } = require("./helpers");
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

// Not "test": the limiters are switched off there, and this checks a real one.
setMock("src/config/env", { NODE_ENV: "development" });
setMock("src/config/firebase", { db: {}, admin: {} });
const { aiLimiter } = require("../src/middleware/rateLimiter");

describe("aiLimiter", () => {
  let server;
  let base;
  before(async () => {
    const app = express();
    app.use("/api/ai", aiLimiter);
    app.use((_req, res) => res.json({ ok: true }));
    await new Promise((resolve) => (server = app.listen(0, "127.0.0.1", resolve)));
    base = `http://127.0.0.1:${server.address().port}/api/ai`;
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  const statuses = async (n, path, method) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push((await fetch(base + path, { method })).status);
    return out;
  };

  it("page loads checking the AI status never use up the question limit", async () => {
    assert.ok((await statuses(30, "/status", "GET")).every((s) => s === 200));
    const asks = await statuses(21, "/query", "POST");
    assert.deepEqual(asks.slice(0, 20), Array(20).fill(200));
    assert.equal(asks[20], 429);
    assert.deepEqual(await statuses(1, "/status", "GET"), [200]);
    assert.deepEqual(await statuses(1, "/status", "POST"), [429]);
  });
});
