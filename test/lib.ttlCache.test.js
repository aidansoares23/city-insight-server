const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { createTtlCache } = require("../src/lib/ttlCache");

const realNow = Date.now;
afterEach(() => { Date.now = realNow; });

describe("createTtlCache", () => {
  it("returns stored values until they expire", () => {
    let now = 1000;
    Date.now = () => now;
    const cache = createTtlCache({ ttlMs: 100 });
    cache.set("a", 1);
    assert.equal(cache.get("a"), 1);
    now = 1099;
    assert.equal(cache.get("a"), 1);
    now = 1100;
    assert.equal(cache.get("a"), undefined);
  });

  it("evicts the oldest entry past maxEntries", () => {
    const cache = createTtlCache({ ttlMs: 10_000, maxEntries: 2 });
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("b"), 2);
    assert.equal(cache.get("c"), 3);
    assert.equal(cache.size, 2);
  });

  it("getOrLoad shares one loader call between concurrent callers", async () => {
    const cache = createTtlCache({ ttlMs: 10_000 });
    let calls = 0;
    const loader = async () => { calls += 1; return "v"; };
    const results = await Promise.all([cache.getOrLoad("k", loader), cache.getOrLoad("k", loader)]);
    assert.deepEqual(results, ["v", "v"]);
    assert.equal(calls, 1);
    assert.equal(await cache.getOrLoad("k", loader), "v");
    assert.equal(calls, 1);
  });

  it("getOrLoad does not cache rejections", async () => {
    const cache = createTtlCache({ ttlMs: 10_000 });
    await assert.rejects(cache.getOrLoad("k", async () => { throw new Error("boom"); }), /boom/);
    assert.equal(await cache.getOrLoad("k", async () => "ok"), "ok");
  });

  it("delete and clear drop entries", () => {
    const cache = createTtlCache({ ttlMs: 10_000 });
    cache.set("a", 1);
    cache.set("b", 2);
    cache.delete("a");
    assert.equal(cache.get("a"), undefined);
    cache.clear();
    assert.equal(cache.get("b"), undefined);
  });
});

describe("createTtlCache: invalidation during a load", () => {
  it("does not cache a load that overlapped a delete, and the next call reloads", async () => {
    const cache = createTtlCache({ ttlMs: 60_000 });
    let release;
    let calls = 0;
    const slow = () => {
      calls += 1;
      return new Promise((r) => (release = r));
    };
    const first = cache.getOrLoad("k", slow);
    cache.delete("k"); // a write lands while the read is in flight
    release("old");
    assert.equal(await first, "old");
    assert.equal(cache.get("k"), undefined);
    assert.equal(await cache.getOrLoad("k", async () => "new"), "new");
    assert.equal(calls, 1);
  });

  it("deleteWhere and clear also stop an in-flight load from caching", async () => {
    for (const invalidate of [(c) => c.deleteWhere((k) => k.startsWith("city:")), (c) => c.clear()]) {
      const cache = createTtlCache({ ttlMs: 60_000 });
      let release;
      const p = cache.getOrLoad("city:1", () => new Promise((r) => (release = r)));
      invalidate(cache);
      release("old");
      await p;
      assert.equal(cache.get("city:1"), undefined);
    }
  });

  it("still caches loads that finish without an invalidation", async () => {
    const cache = createTtlCache({ ttlMs: 60_000 });
    assert.equal(await cache.getOrLoad("k", async () => 1), 1);
    assert.equal(cache.get("k"), 1);
  });
});
