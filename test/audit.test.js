// Tests for the December 2026 security audit fixes: summaries can't carry links or
// images, ids and limits from URLs are validated, the revocation and suspension caches
// can't be rolled back by a slow read, suspensions survive account deletion, a deleted
// account can't be revived by a profile edit, /api/me hides internal fields, and the
// server refuses to run on Render outside production mode.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function setMock(relPath, exports) {
  const resolved = require.resolve(path.resolve(__dirname, "..", relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

function fresh(relPath) {
  const resolved = require.resolve(path.resolve(__dirname, "..", relPath));
  delete require.cache[resolved];
  return require(resolved);
}

/** A promise plus its resolve function, to hold a fake Firestore read open. */
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// ─── Pure helpers ─────────────────────────────────────────────────────────────

describe("isDocId", () => {
  const { isDocId } = fresh("src/lib/ids.js");
  it("accepts review and Google ids", () => {
    assert.equal(isDocId("0123abcdef0123abcdef0123abcdef01"), true);
    assert.equal(isDocId("108234567890123456789"), true);
  });
  it("rejects paths, dots, empty and oversized ids", () => {
    for (const bad of ["a/b", "..", "__x__.", "", "x".repeat(129), null, 5]) assert.equal(isDocId(bad), false, String(bad));
  });
});

describe("parseLimit", () => {
  const { parseLimit } = fresh("src/lib/numbers.js");
  it("returns whole numbers within [1, max], the default when missing or junk", () => {
    assert.equal(parseLimit(undefined, { def: 50, max: 100 }), 50);
    assert.equal(parseLimit("abc", { def: 50, max: 100 }), 50);
    assert.equal(parseLimit("2.5", { def: 50, max: 100 }), 2);
    assert.equal(parseLimit("0", { def: 50, max: 100 }), 1);
    assert.equal(parseLimit("999", { def: 50, max: 100 }), 100);
  });
});

describe("parseCursorFromQuery", () => {
  setMock("src/config/firebase.js", { admin: { firestore: { Timestamp: { fromDate: (d) => d } } }, db: {} });
  const { parseCursorFromQuery } = fresh("src/lib/firestore.js");
  it("ignores cursor ids Firestore would reject", () => {
    assert.equal(parseCursorFromQuery({ after: "a/b" }), null);
    assert.equal(parseCursorFromQuery({ cursorId: "a/b", cursorCreatedAt: "2026-01-01" }), null);
    assert.deepEqual(parseCursorFromQuery({ after: "abc123" }), { afterIdOnly: "abc123" });
  });
});

describe("stripLinks (city summaries)", () => {
  setMock("src/config/firebase.js", { admin: { firestore: { FieldValue: { serverTimestamp: () => "ts" } } }, db: {} });
  setMock("src/config/env.js", { AI_ENABLED: true });
  const { stripLinks, quoteComment } = fresh("src/services/aiSummaryService.js");
  it("drops images, keeps link text, removes bare URLs", () => {
    assert.equal(
      stripLinks("Sunny ![](https://evil.example/p?q=1) and [verify login](https://evil.example) see https://x.example/a now"),
      "Sunny and verify login see now",
    );
  });
  it("also cleans resident comments before they reach the prompt", () => {
    assert.equal(quoteComment("Add ![](https://evil.example/p) <b>please</b>"), "Add bplease/b");
  });
});

// ─── Revocation cache race ────────────────────────────────────────────────────

describe("sessionRevocation: a slow read can't undo a revocation", () => {
  it("returns the newer cutoff when a revoke lands mid-read", async () => {
    const held = deferred();
    const db = {
      collection: () => ({
        doc: () => ({
          async get() { await held.promise; return { exists: true, get: () => undefined }; },
          async set() {},
        }),
      }),
    };
    setMock("src/config/firebase.js", { db, admin: {} });
    const r = fresh("src/services/sessionRevocation.js");
    const cutoff = Date.now();
    const oldIat = Math.floor(cutoff / 1000) - 60;
    const reading = r.isSessionCurrent({ sub: "u1", iat: oldIat });
    await r.revokeSessions("u1", { now: cutoff });
    held.resolve();
    assert.equal(await reading, false, "the old session must not pass");
    assert.equal(await r.isSessionCurrent({ sub: "u1", iat: oldIat }), false, "and the cache must keep the cutoff");
  });

  it("a deletion mid-read wins too", async () => {
    const held = deferred();
    const db = { collection: () => ({ doc: () => ({ async get() { await held.promise; return { exists: true, get: () => undefined }; } }) }) };
    setMock("src/config/firebase.js", { db, admin: {} });
    const r = fresh("src/services/sessionRevocation.js");
    const reading = r.isSessionCurrent({ sub: "u1", iat: 100 });
    r.forgetUser("u1");
    held.resolve();
    assert.equal(await reading, false);
  });
});

// ─── Suspension ───────────────────────────────────────────────────────────────

function suspensionDb({ users = [], records = [], hold } = {}) {
  return {
    collection(name) {
      const ids = name === "users" ? users : records;
      const q = {
        where() { return q; },
        select() { return q; },
        async get() { if (hold) await hold; return { docs: ids.map((id) => ({ id })) }; },
      };
      return q;
    },
  };
}

describe("suspension cache", () => {
  it("counts users suspended before they deleted their account (suspended_users)", async () => {
    setMock("src/config/firebase.js", { db: suspensionDb({ users: [], records: ["gone-and-back"] }), admin: {} });
    const s = fresh("src/services/admin/suspension.js");
    assert.equal(await s.isSuspended("gone-and-back"), true);
    assert.equal(await s.isSuspended("someone-else"), false);
  });

  it("an admin change made during a reload is not undone by it", async () => {
    const held = deferred();
    setMock("src/config/firebase.js", { db: suspensionDb({ users: [], hold: held.promise }), admin: {} });
    const s = fresh("src/services/admin/suspension.js");
    const check = s.isSuspended("u1");
    s.setSuspendedLocal("u1", true);
    held.resolve();
    assert.equal(await check, true);
    assert.equal(await s.isSuspended("u1"), true);
  });
});

// ─── meService: suspension survives deletion; profile edits never recreate ────

function loadMeService(db) {
  setMock("src/config/firebase.js", { db, admin: {} });
  setMock("src/utils/timestamps.js", { serverTimestamps: () => ({}), updatedTimestamp: () => ({}) });
  setMock("src/services/reviewService.js", { deleteMyReviewForCity: async () => {} });
  setMock("src/services/sessionRevocation.js", { forgetUser: () => {} });
  fresh("src/services/admin/suspension.js");
  return fresh("src/services/meService.js");
}

describe("meService", () => {
  it("re-creating a deleted account keeps its suspension", async () => {
    const written = {};
    const db = {
      collection(name) {
        return {
          doc(id) {
            return {
              async get() {
                if (name === "suspended_users") return { exists: true, data: () => ({ suspendedAt: "t", suspendedBy: "admin" }) };
                return written[id] ? { exists: true, data: () => written[id] } : { exists: false, data: () => null };
              },
              async set(data) { written[id] = { ...(written[id] || {}), ...data }; },
            };
          },
        };
      },
    };
    const { upsertMeFromAuthClaims } = loadMeService(db);
    const { user } = await upsertMeFromAuthClaims({ sub: "u1", email: "a@b.c" });
    assert.equal(user.suspended, true);
    assert.equal(user.suspendedBy, "admin");
    assert.ok(user.sessionsValidAfter > 0);
  });

  it("updateProfile on a deleted account is a 401 and writes nothing", async () => {
    let setCalled = false;
    const db = {
      collection: () => ({
        doc: () => ({
          async update() { const e = new Error("NOT_FOUND"); e.code = 5; throw e; },
          async set() { setCalled = true; },
        }),
      }),
    };
    const { updateProfile } = loadMeService(db);
    await assert.rejects(updateProfile({ userId: "u1", displayName: "New" }), (err) => err.status === 401);
    assert.equal(setCalled, false);
  });
});

// ─── GET /api/me field allowlist ──────────────────────────────────────────────

describe("meController.getMe", () => {
  it("does not send internal fields", async () => {
    setMock("src/services/meService.js", {
      async upsertMeFromAuthClaims() {
        return {
          sub: "u1",
          created: false,
          user: { uid: "u1", email: "a@b.c", displayName: "A", suspended: true, suspendedBy: "admin-sub", suspendedAt: "t", sessionsValidAfter: 5 },
        };
      },
    });
    setMock("src/config/env.js", { ADMIN_EMAILS: new Set() });
    const { getMe } = fresh("src/controllers/meController.js");
    let body;
    await getMe({ user: { sub: "u1", email: "a@b.c" } }, { json: (b) => { body = b; } });
    assert.equal(body.user.suspended, true);
    assert.equal(body.user.displayName, "A");
    for (const hidden of ["suspendedBy", "suspendedAt", "sessionsValidAfter"]) assert.equal(hidden in body.user, false, hidden);
  });
});

// ─── Render guard ─────────────────────────────────────────────────────────────

describe("config/env on Render", () => {
  function loadEnv(extra) {
    const env = { ...process.env, ...extra };
    return spawnSync(process.execPath, ["-e", "require('./src/config/env')"], { cwd: path.resolve(__dirname, ".."), env, encoding: "utf8" });
  }
  it("refuses to start without NODE_ENV=production", () => {
    const r = loadEnv({ RENDER: "true", NODE_ENV: "development" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /NODE_ENV must be 'production' on Render/);
  });
  it("starts normally off Render", () => {
    const r = loadEnv({ RENDER: "", NODE_ENV: "test" });
    assert.equal(r.status, 0, r.stderr);
  });
});

// ─── Admin delete removes reactions (caught by lint: the helper wasn't imported) ──

describe("adminService.deleteReview", () => {
  it("deletes the review, its reactions, and the cached summary", async () => {
    const calls = [];
    const doc = (name, id, exists) => ({
      async get() { return { exists, ref: { delete: async () => calls.push(`delete ${name}/${id}`) }, data: () => ({ cityId: "fresno-ca", userId: "u1" }) }; },
    });
    setMock("src/config/firebase.js", {
      admin: { firestore: { FieldValue: { serverTimestamp: () => "ts" } } },
      db: {
        collection: (name) => ({
          doc: (id) => doc(name, id, name === "reviews"),
          add: async () => {},
        }),
      },
    });
    setMock("src/services/reviewService.js", {
      deleteReviewById: async (id) => calls.push(`deleteReviewById ${id}`),
      restoreReview: async () => {},
      deleteReactionsForReview: async (id) => calls.push(`reactions ${id}`),
    });
    setMock("src/services/aiSummaryService.js", { invalidateCitySummary: async (c) => calls.push(`summary ${c}`) });
    const svc = fresh("src/services/admin/adminService.js");
    await svc.deleteReview("r1", { sub: "admin" });
    assert.deepEqual(calls.filter((c) => !c.startsWith("audit")), ["deleteReviewById r1", "reactions r1", "summary fresno-ca"]);
  });
});
