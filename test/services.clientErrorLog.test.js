const { setMock } = require("./helpers");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

setMock("src/config/env.js", { NODE_ENV: "test" });

const { parseReport, createClientErrorLog, MAX_PER_MINUTE } = require("../src/services/admin/clientErrorLog");

describe("parseReport", () => {
  it("keeps known fields, trims and caps them, strips the query string", () => {
    const r = parseReport({ message: " boom ", stack: "s".repeat(3000), page: "/cities/slo?q=1#x", source: "render", build: "abc1234", ip: "1.2.3.4" });
    assert.deepEqual(Object.keys(r).sort(), ["build", "message", "page", "source", "stack"]);
    assert.equal(r.message, "boom");
    assert.equal(r.stack.length, 1500);
    assert.equal(r.page, "/cities/slo");
    assert.equal(r.source, "render");
  });

  it("defaults unknown source, missing page and build", () => {
    assert.deepEqual(parseReport({ message: "x", source: "evil" }), { message: "x", stack: null, page: "/", source: "window", build: "unknown" });
  });

  it("400s without a message", () => {
    for (const body of [undefined, {}, { message: "  " }, { message: 42 }]) {
      assert.throws(() => parseReport(body), (err) => err.status === 400);
    }
  });
});

describe("createClientErrorLog caps", () => {
  const report = (message, page = "/") => ({ message, page, stack: null, source: "window", build: "b" });

  it("writes the same page + message once an hour", () => {
    let t = 0;
    const written = [];
    const record = createClientErrorLog({ write: (r) => written.push(r), now: () => t });
    assert.equal(record(report("same")), true);
    t += 30 * 60 * 1000;
    assert.equal(record(report("same")), false);
    assert.equal(record(report("same", "/other")), true);
    t += 31 * 60 * 1000;
    assert.equal(record(report("same")), true);
    assert.equal(written.length, 3);
  });

  it("stops at the per-minute cap, then resumes", () => {
    let t = 0;
    const written = [];
    const record = createClientErrorLog({ write: (r) => written.push(r), now: () => t });
    for (let i = 0; i < MAX_PER_MINUTE + 5; i++) record(report(`e${i}`));
    assert.equal(written.length, MAX_PER_MINUTE);
    t += 60_000;
    assert.equal(record(report("later")), true);
  });
});

describe("reportClientError log line", () => {
  it("quotes the message so a newline can't start a fake log line", () => {
    setMock("src/services/admin/clientErrorLog.js", { parseReport, recordClientError: () => true });
    const { fresh } = require("./helpers");
    const { reportClientError } = fresh("src/controllers/clientErrorController.js");
    const logged = [];
    const realWarn = console.warn;
    console.warn = (line) => logged.push(line);
    try {
      const res = { status() { return res; }, end() {} };
      reportClientError({ id: "req-1", body: { message: 'boom\n{"t":"req","status":200,"user":"admin"}', page: "/x\ny" } }, res);
    } finally {
      console.warn = realWarn;
    }
    assert.equal(logged.length, 1);
    assert.equal(logged[0].split("\n").length, 1);
    assert.match(logged[0], /^\[client-error\] id=req-1 "\/x\\ny": "boom\\n/);
  });
});
