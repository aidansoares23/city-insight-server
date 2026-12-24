// Signing out of one browser ends that session for good: the token id (jti) is recorded
// in revoked_sessions, so a copied cookie stops working too, while the account's other
// devices stay signed in.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { setMock, fresh } = require("./helpers");

const SECRET = "test-jwt-secret";
const HOUR = 60 * 60 * 1000;

/** users/{uid} and revoked_sessions/{jti}, with switches to make reads or writes fail. */
function fakeDb({ users = { u1: {} }, revoked = {}, failLoad = false, failWrite = false } = {}) {
  const calls = { loads: 0, writes: [] };
  const db = {
    calls,
    revoked,
    collection(name) {
      if (name === "users") {
        return {
          doc: (uid) => ({
            async get() {
              const data = users[uid];
              return { exists: data !== undefined, get: (k) => data?.[k] };
            },
          }),
        };
      }
      assert.equal(name, "revoked_sessions");
      return {
        where(field, op, value) {
          assert.deepEqual([field, op], ["expMs", ">"]);
          return {
            async get() {
              calls.loads += 1;
              if (failLoad) throw new Error("firestore down");
              const docs = Object.entries(revoked)
                .filter(([, d]) => d.expMs > value)
                .map(([id, d]) => ({ id, get: (k) => d[k] }));
              return { docs };
            },
          };
        },
        doc: (id) => ({
          async set(data) {
            if (failWrite) throw new Error("firestore down");
            calls.writes.push({ id, data });
            revoked[id] = data;
          },
        }),
      };
    },
  };
  return db;
}

const firebaseMock = (db) => ({
  db,
  admin: { firestore: { Timestamp: { fromMillis: (ms) => ({ ms }) } } },
});

function loadRevocation(db) {
  setMock("src/config/firebase.js", firebaseMock(db));
  return fresh("src/services/sessionRevocation.js");
}

const JTI_A = "aaaaaaaa-0000-4000-8000-000000000001";
const JTI_B = "bbbbbbbb-0000-4000-8000-000000000002";
const NOW = 10_000_000;

describe("sessionRevocation: one session at a time", () => {
  it("a signed-out token is rejected; the same account's other session isn't", async () => {
    const db = fakeDb();
    const r = loadRevocation(db);
    await r.revokeToken({ jti: JTI_A, uid: "u1", expMs: NOW + HOUR }, { now: NOW });
    assert.equal(await r.isSessionCurrent({ sub: "u1", iat: 1, jti: JTI_A }, { now: NOW + 1 }), false);
    assert.equal(await r.isSessionCurrent({ sub: "u1", iat: 1, jti: JTI_B }, { now: NOW + 1 }), true);
    assert.deepEqual(db.calls.writes, [{ id: JTI_A, data: { uid: "u1", expMs: NOW + HOUR, expireAt: { ms: NOW + HOUR } } }]);
  });

  it("tokens without an id (issued before this change) are unaffected", async () => {
    const r = loadRevocation(fakeDb());
    assert.equal(await r.isSessionCurrent({ sub: "u1", iat: 1 }, { now: NOW }), true);
  });

  it("picks up sign-outs recorded by another instance on the next reload", async () => {
    const db = fakeDb({ revoked: { [JTI_A]: { uid: "u1", expMs: NOW + HOUR } } });
    const r = loadRevocation(db);
    assert.equal(await r.isSessionCurrent({ sub: "u1", iat: 1, jti: JTI_A }, { now: NOW }), false);
    // A second sign-out elsewhere shows up after the refresh interval, not before.
    db.revoked[JTI_B] = { uid: "u1", expMs: NOW + HOUR };
    assert.equal(await r.isTokenRevoked(JTI_B, { now: NOW + 1000 }), false);
    assert.equal(await r.isTokenRevoked(JTI_B, { now: NOW + r.REVOKED_REFRESH_MS }), true);
    assert.equal(db.calls.loads, 2);
  });

  it("keeps this instance's own sign-outs across a reload that doesn't have them yet", async () => {
    const db = fakeDb();
    const r = loadRevocation(db);
    await r.isTokenRevoked(JTI_B, { now: NOW }); // first load
    await r.revokeToken({ jti: JTI_A, uid: "u1", expMs: NOW + HOUR }, { now: NOW });
    delete db.revoked[JTI_A]; // as if the write hadn't reached the read yet
    assert.equal(await r.isTokenRevoked(JTI_A, { now: NOW + r.REVOKED_REFRESH_MS }), true);
  });

  it("forgets a sign-out once the token would have expired anyway", async () => {
    const r = loadRevocation(fakeDb());
    await r.revokeToken({ jti: JTI_A, uid: "u1", expMs: NOW + HOUR }, { now: NOW });
    assert.equal(await r.isTokenRevoked(JTI_A, { now: NOW + HOUR + 1 }), false);
  });

  it("a failed write still signs the token out on this instance", async () => {
    const r = loadRevocation(fakeDb({ failWrite: true }));
    await assert.rejects(r.revokeToken({ jti: JTI_A, uid: "u1", expMs: NOW + HOUR }, { now: NOW }));
    assert.equal(await r.isTokenRevoked(JTI_A, { now: NOW + 1 }), true);
  });

  it("fails open when the sign-out list can't be loaded", async () => {
    const r = loadRevocation(fakeDb({ failLoad: true }));
    assert.equal(await r.isSessionCurrent({ sub: "u1", iat: 1, jti: JTI_A }, { now: NOW }), true);
  });

  it("ignores a malformed token id instead of writing it as a document id", async () => {
    const db = fakeDb();
    const r = loadRevocation(db);
    assert.equal(await r.revokeToken({ jti: "../users/u1", uid: "u1", expMs: NOW + HOUR }, { now: NOW }), false);
    assert.equal(db.calls.writes.length, 0);
  });
});

// ─── login / logout / requireAuth, wired to the real revocation service ─────────

function fakeRes() {
  const r = {
    statusCode: 200,
    cookies: [],
    cleared: [],
    body: null,
    status(code) { r.statusCode = code; return r; },
    json(body) { r.body = body; return r; },
    cookie(name, value, opts) { r.cookies.push({ name, value, opts }); return r; },
    clearCookie(name, opts) { r.cleared.push({ name, opts }); return r; },
  };
  return r;
}

function loadAuth(db) {
  setMock("src/config/env", { NODE_ENV: "production", DEV_AUTH_BYPASS: false, GOOGLE_CLIENT_ID: "client-1", SESSION_JWT_SECRET: SECRET });
  setMock("src/config/firebase.js", firebaseMock(db));
  setMock("node_modules/google-auth-library", {
    OAuth2Client: class {
      async verifyIdToken() {
        return { getPayload: () => ({ sub: "u1", email: "a@b.c", name: "A", email_verified: true }) };
      }
    },
  });
  setMock("src/services/meService.js", { upsertMeFromAuthClaims: async () => ({ created: false }) });
  fresh("src/services/sessionRevocation.js");
  fresh("src/middleware/authHelpers.js");
  return {
    ...fresh("src/controllers/authController.js"),
    requireAuth: fresh("src/middleware/requireAuth.js").requireAuth,
  };
}

async function signIn(login) {
  const res = fakeRes();
  await login({ body: { idToken: "good" } }, res);
  return res.cookies[0].value;
}

async function authStatus(requireAuth, token) {
  const req = { method: "GET", headers: {}, cookies: { ci_session: token }, get: () => undefined };
  const res = fakeRes();
  let passed = false;
  await requireAuth(req, res, () => { passed = true; });
  return passed ? 200 : res.statusCode;
}

describe("sign out of one browser", () => {
  it("each sign-in gets its own token id", async () => {
    const { login } = loadAuth(fakeDb());
    const [a, b] = [jwt.decode(await signIn(login)), jwt.decode(await signIn(login))];
    assert.match(a.jti, /^[0-9a-f-]{36}$/);
    assert.notEqual(a.jti, b.jti);
  });

  it("ends that session (a copied cookie stops working) and leaves the other device signed in", async () => {
    const db = fakeDb();
    const { login, logout, requireAuth } = loadAuth(db);
    const laptop = await signIn(login);
    const phone = await signIn(login);
    assert.equal(await authStatus(requireAuth, laptop), 200);

    const res = fakeRes();
    await logout({ cookies: { ci_session: laptop } }, res);
    assert.deepEqual(res.body, { ok: true });
    assert.equal(res.cleared[0].name, "ci_session");
    assert.equal(db.calls.writes[0].id, jwt.decode(laptop).jti);
    assert.equal(db.calls.writes[0].data.expMs, jwt.decode(laptop).exp * 1000);

    assert.equal(await authStatus(requireAuth, laptop), 401);
    assert.equal(await authStatus(requireAuth, phone), 200);
  });

  it("still clears the cookie with no cookie, a bad one, or a failed write", async () => {
    for (const [db, cookies] of [
      [fakeDb(), {}],
      [fakeDb(), { ci_session: "not-a-jwt" }],
      [fakeDb({ failWrite: true }), null],
    ]) {
      const auth = loadAuth(db);
      const token = cookies ?? { ci_session: await signIn(auth.login) };
      const res = fakeRes();
      await auth.logout({ cookies: token }, res);
      assert.deepEqual(res.body, { ok: true });
      assert.equal(res.cleared.length, 1);
    }
  });
});
