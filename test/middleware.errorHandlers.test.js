const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

function setMock(relPath, exports) {
  const resolved = require.resolve(path.resolve(__dirname, "..", relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

function loadErrorHandler(NODE_ENV) {
  setMock("src/config/env.js", { NODE_ENV });
  const p = require.resolve("../src/middleware/errorHandlers");
  delete require.cache[p];
  return require("../src/middleware/errorHandlers").errorHandler;
}

function run(errorHandler, err) {
  const res = {
    headersSent: false,
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const original = console.error;
  console.error = () => {};
  try {
    errorHandler(err, { method: "GET", originalUrl: "/x" }, res, () => {});
  } finally {
    console.error = original;
  }
  return res;
}

const { AppError } = require("../src/lib/errors");

describe("errorHandler", () => {
  it("returns AppError status, code, message and details", () => {
    const handler = loadErrorHandler("production");
    const res = run(handler, new AppError("Bad", { status: 400, code: "VALIDATION_ERROR", details: { errors: ["x"] } }));
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { error: { code: "VALIDATION_ERROR", message: "Bad", details: { errors: ["x"] } } });
  });

  it("hides unexpected 5xx messages in production", () => {
    const handler = loadErrorHandler("production");
    const res = run(handler, new Error("Missing REVIEW_ID_SALT in env"));
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: { code: "INTERNAL", message: "Internal server error" } });
  });

  it("keeps unexpected 5xx messages outside production for debugging", () => {
    const handler = loadErrorHandler("development");
    const res = run(handler, new Error("boom"));
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error.message, "boom");
  });

  it("keeps AppError 5xx messages in production (they are ours)", () => {
    const handler = loadErrorHandler("production");
    const res = run(handler, new AppError("AI down", { status: 503, code: "AI_UNAVAILABLE" }));
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { error: { code: "AI_UNAVAILABLE", message: "AI down" } });
  });

  it("does not leak non-AppError string codes on 5xx", () => {
    const handler = loadErrorHandler("production");
    const res = run(handler, Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
    assert.equal(res.body.error.code, "INTERNAL");
  });

  it("uses statusCode from body-parser style errors", () => {
    const handler = loadErrorHandler("production");
    const res = run(handler, Object.assign(new Error("Unexpected token"), { statusCode: 400, type: "entity.parse.failed" }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error.code, "ERROR");
  });

  it("ignores out-of-range statuses", () => {
    const handler = loadErrorHandler("production");
    const res = run(handler, Object.assign(new Error("weird"), { status: 200 }));
    assert.equal(res.statusCode, 500);
  });
});
