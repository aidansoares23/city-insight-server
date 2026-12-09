const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

const db = {};
setMock("src/config/firebase", { db, admin: { firestore: { FieldValue: { serverTimestamp: () => "ts" } } } });
const { recordChange, noteRunChange, flushRun, KEEP_CHANGES, KEEP_RUNS } = require("../src/lib/history");

const emptyPrune = { orderBy() { return { offset() { return { async get() { return { empty: true, docs: [] }; } }; } }; } };

describe("recordChange", () => {
  it("adds a timestamped entry and deletes everything past the newest few", async () => {
    const added = [];
    const deleted = [];
    let offsetUsed = null;
    const docRef = {
      collection(name) {
        assert.equal(name, "snapshots");
        return {
          async add(data) { added.push(data); },
          orderBy(field, dir) {
            assert.deepEqual([field, dir], ["syncedAt", "desc"]);
            return {
              offset(n) {
                offsetUsed = n;
                const docs = ["old1", "old2"].map((id) => ({ ref: { delete: async () => deleted.push(id) } }));
                return { async get() { return { empty: false, docs }; } };
              },
            };
          },
        };
      },
    };
    await recordChange(docRef, { pipeline: "safetySync", prevValues: { a: 1 }, newValues: { a: 2 } }, { name: "snapshots" });
    assert.deepEqual(added, [{ pipeline: "safetySync", prevValues: { a: 1 }, newValues: { a: 2 }, syncedAt: "ts" }]);
    assert.equal(offsetUsed, KEEP_CHANGES);
    assert.deepEqual(deleted, ["old1", "old2"]);
  });

  it("groups a sync's changes into one run entry, then starts fresh", async () => {
    const runs = [];
    let offsetUsed = null;
    db.collection = (name) => {
      assert.equal(name, "data_runs");
      return {
        async add(data) { runs.push(data); return { id: "run1" }; },
        orderBy() { return { offset(n) { offsetUsed = n; return { async get() { return { empty: true, docs: [] }; } }; } }; },
      };
    };
    await flushRun("leftover from the first test"); // recordChange above noted one change
    runs.length = 0;
    assert.equal(await flushRun("nothing"), null, "no changes, no entry");
    noteRunChange({ cityId: "redding-ca", kind: "safetySync", prev: { safetyScore: 8.8 }, next: { safetyScore: 5.6 } });
    await recordChange({ id: "fresno-ca", collection: () => ({ ...emptyPrune, async add() {} }) }, { pipeline: "livability", prevValues: { score: 54 }, newValues: { score: 59 } });
    assert.equal(await flushRun("cli: safety-api"), "run1");
    assert.equal(runs.length, 1);
    assert.equal(runs[0].source, "cli: safety-api");
    assert.equal(runs[0].changeCount, 2);
    assert.equal(runs[0].cityCount, 2);
    assert.deepEqual(runs[0].changes[1], { cityId: "fresno-ca", kind: "livability", prev: { score: 54 }, next: { score: 59 } });
    assert.equal(offsetUsed, KEEP_RUNS);
    assert.equal(await flushRun("again"), null);
  });
});
