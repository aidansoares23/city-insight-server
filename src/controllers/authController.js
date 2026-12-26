const jwt = require("jsonwebtoken");
const { randomUUID } = require("node:crypto");
const { OAuth2Client } = require("google-auth-library");
const { GOOGLE_CLIENT_ID, SESSION_JWT_SECRET, NODE_ENV } = require("../config/env");
const { SESSION_COOKIE, userFromSessionToken } = require("../middleware/authHelpers");
const { AppError, badRequest, unauthorized } = require("../lib/errors");
const { upsertMeFromAuthClaims } = require("../services/meService");
const { revokeSessions, revokeToken } = require("../services/sessionRevocation");

const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

/**
 * Cookie options for the session cookie.
 *
 * `sameSite: "lax"` everywhere: the browser only ever calls the API through the
 * site's own origin (Vercel rewrites /api/* to Render), so the cookie is always
 * first-party and never needs to travel cross-site. Lax also keeps it off
 * cross-site POSTs, a second CSRF defense behind the X-Requested-With check.
 */
function cookieOptions() {
  const isProd = NODE_ENV === "production";
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_MS,
  };
}

/** Verifies a Google ID token and returns its payload, or throws 401. */
async function verifyGoogleIdToken(idToken) {
  try {
    const ticket = await googleClient.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    if (!payload?.sub) throw new Error("token has no subject");
    return payload;
  } catch {
    // Expired, wrong audience, malformed... all mean "not signed in", not a server fault.
    throw unauthorized("Google sign-in could not be verified. Please try again.", "INVALID_ID_TOKEN");
  }
}

/**
 * POST /api/auth/login — verifies a Google ID token, sets the 7-day `ci_session`
 * httpOnly cookie, and returns the user.
 */
async function login(req, res) {
  const idToken = String(req.body?.idToken || "").trim();
  if (!idToken) throw badRequest("Missing idToken");
  if (!GOOGLE_CLIENT_ID) {
    throw new AppError("Server configuration error", { status: 500, code: "SERVER_MISCONFIG" });
  }

  const google = await verifyGoogleIdToken(idToken);
  const user = {
    sub: google.sub,
    email: google.email || null,
    name: google.name || null,
    picture: google.picture || null,
    emailVerified: google.email_verified ?? false,
  };

  // Make sure the user doc exists before issuing a session: the revocation check
  // treats a session with no user doc as belonging to a deleted account.
  await upsertMeFromAuthClaims(user);

  // The id (jti) lets signing out end this one session without touching other devices.
  const sessionToken = jwt.sign(user, SESSION_JWT_SECRET, { algorithm: "HS256", expiresIn: "7d", jwtid: randomUUID() });
  res.cookie(SESSION_COOKIE, sessionToken, cookieOptions());
  res.json({ ok: true, user });
}

/**
 * POST /api/auth/logout — ends this session: the token is recorded as signed out, so
 * a copy of the cookie stops working too, and the cookie is cleared. Other devices
 * stay signed in (that's logout-all). Signing out never fails for the user: a failed
 * write is logged, and the cookie is cleared either way.
 */
async function logout(req, res) {
  const session = userFromSessionToken(req.cookies?.[SESSION_COOKIE]);
  if (session?.jti) {
    try {
      await revokeToken({ jti: session.jti, uid: session.sub, expMs: Number(session.exp) * 1000 });
    } catch (err) {
      console.error("[auth] could not record sign-out:", err.message);
    }
  }
  res.clearCookie(SESSION_COOKIE, { ...cookieOptions(), maxAge: 0 });
  res.json({ ok: true });
}

/**
 * POST /api/auth/logout-all — ends every session for this account, on every device
 * (including this one), and clears the cookie here.
 */
async function logoutAll(req, res) {
  await revokeSessions(req.user.sub);
  res.clearCookie(SESSION_COOKIE, { ...cookieOptions(), maxAge: 0 });
  res.json({ ok: true });
}

module.exports = { login, logout, logoutAll };
