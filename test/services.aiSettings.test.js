const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

/** Loads aiSettings with a one-doc fake Firestore. `stored` is the settings/ai doc (null for none). */
function load({ stored = null, envEnabled = true, failReads = false } = {}) {
  const state = { stored, reads: 0, writes: [] };
  setMock("src/config/env.js", { AI_ENABLED: envEnabled });
  setMock("src/config/firebase.js", {
    db: {
      collection: () => ({
        doc: () => ({
          async get() {
            state.reads += 1;
            if (failReads) throw new Error("unreachable");
            return { exists: state.stored != null, data: () => state.stored };
          },
          async set(data) {
            state.writes.push(data);
            state.stored = { ...state.stored, ...data };
          },
        }),
      }),
    },
  });
  return { svc: fresh("src/services/aiSettings.js"), state };
}

describe("aiSettings", () => {
  let restore;
  beforeEach(() => {
    const original = console.error;
    console.error = () => {};
    restore = () => (console.error = original);
  });

  it("defaults both switches on when nothing is saved", async () => {
    const { svc } = load();
    assert.deepEqual(await svc.getAiSettings(), { ask: true, summaries: true });
    restore();
  });

  it("reads the saved switches once, then serves them from memory", async () => {
    const { svc, state } = load({ stored: { ask: false } });
    assert.equal(await svc.isAiFeatureEnabled("ask"), false);
    assert.equal(await svc.isAiFeatureEnabled("summaries"), true);
    assert.equal(state.reads, 1);
    restore();
  });

  it("the env flag turns everything off whatever is saved", async () => {
    const { svc } = load({ stored: { ask: true, summaries: true }, envEnabled: false });
    assert.deepEqual(await svc.getAiSettings({ withSaved: true }), {
      ask: false,
      summaries: false,
      saved: { ask: true, summaries: true },
      envEnabled: false,
    });
    restore();
  });

  it("an admin change applies at once and is saved", async () => {
    const { svc, state } = load();
    await svc.getAiSettings();
    await svc.setAiSettings({ summaries: false });
    assert.equal(await svc.isAiFeatureEnabled("summaries"), false);
    // Only the change is written, so another instance's change to `ask` survives.
    assert.deepEqual(state.writes, [{ summaries: false }]);
    restore();
  });

  it("refuses unknown keys, non-booleans and empty changes", async () => {
    const { svc, state } = load();
    await assert.rejects(svc.setAiSettings({ chat: false }), (e) => e.status === 400);
    await assert.rejects(svc.setAiSettings({ ask: "no" }), (e) => e.status === 400);
    await assert.rejects(svc.setAiSettings({}), (e) => e.status === 400);
    assert.equal(state.writes.length, 0);
    restore();
  });

  it("stays on when Firestore can't be read, and doesn't retry every request", async () => {
    const { svc, state } = load({ failReads: true });
    assert.deepEqual(await svc.getAiSettings(), { ask: true, summaries: true });
    await svc.getAiSettings();
    assert.equal(state.reads, 1);
    restore();
  });
});
