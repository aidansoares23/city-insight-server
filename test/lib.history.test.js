const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

setMock("src/config/firebase", { db: {}, admin: { firestore: { FieldValue: { serverTimestamp: () => "ts" } } } });
const { recordChange, KEEP_CHANGES } = require("../src/lib/history");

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
});
