const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

function setMock(relPath, exports) {
  const abs = path.resolve(__dirname, "..", relPath);
  const resolved = require.resolve(abs);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

setMock("src/config/env", { NODE_ENV: "test" });
setMock("src/config/firebase", { db: {}, admin: {} });
const { clientIp } = require("../src/middleware/rateLimiter");

describe("clientIp", () => {
  it("via Vercel: first X-Forwarded-For entry, not the proxies after it", () => {
    const req = { ip: "10.0.0.1", headers: { "x-vercel-id": "sfo1::abc", "x-forwarded-for": "203.0.113.7, 76.76.21.1, 172.70.1.1", "cf-connecting-ip": "76.76.21.1" } };
    assert.equal(clientIp(req), "203.0.113.7");
  });

  it("direct to Render: CF-Connecting-IP, ignoring a forged X-Forwarded-For", () => {
    const req = { ip: "10.0.0.1", headers: { "x-forwarded-for": "9.9.9.9, 198.51.100.4", "cf-connecting-ip": "198.51.100.4" } };
    assert.equal(clientIp(req), "198.51.100.4");
  });

  it("no proxy headers: falls back to req.ip", () => {
    assert.equal(clientIp({ ip: "127.0.0.1", headers: {} }), "127.0.0.1");
  });

  it("Vercel header with empty X-Forwarded-For: falls through", () => {
    const req = { ip: "10.0.0.1", headers: { "x-vercel-id": "x", "cf-connecting-ip": "198.51.100.4" } };
    assert.equal(clientIp(req), "198.51.100.4");
  });
});
