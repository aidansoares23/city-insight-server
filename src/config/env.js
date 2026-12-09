/** Converts a string env var to a boolean; returns `true` only when the trimmed lowercase value equals `"true"`. */
function parseBool(val) {
  return String(val || "").trim().toLowerCase() === "true";
}

const NODE_ENV = process.env.NODE_ENV || "development";

// Render sets RENDER=true on every service. Running there without NODE_ENV=production
// would drop the Secure cookie flag, trust-proxy and the secret checks below.
if (process.env.RENDER && NODE_ENV !== "production") {
  throw new Error("NODE_ENV must be 'production' on Render (it is '" + NODE_ENV + "').");
}
const DEV_AUTH_BYPASS = parseBool(process.env.DEV_AUTH_BYPASS);

const GOOGLE_CLIENT_ID = String(process.env.GOOGLE_CLIENT_ID || "").trim();
if (!GOOGLE_CLIENT_ID) {
  console.warn("GOOGLE_CLIENT_ID is not set. Google auth will fail");
}

const REVIEW_ID_SALT = String(process.env.REVIEW_ID_SALT || "").trim();
if (!REVIEW_ID_SALT) {
  if (NODE_ENV === "production") {
    throw new Error("REVIEW_ID_SALT is required in production. Set this env var before starting.");
  }
  console.warn("REVIEW_ID_SALT is not set. Review ID generation will fail at runtime.");
}

const SESSION_JWT_SECRET = String(process.env.SESSION_JWT_SECRET || "").trim();
if (!SESSION_JWT_SECRET) {
  if (NODE_ENV === "production") {
    throw new Error("SESSION_JWT_SECRET is required in production. Set this env var before starting.");
  }
  console.warn("SESSION_JWT_SECRET is not set. Authentication will fail at runtime.");
}

// Fail closed: never allow bypass outside dev
if (NODE_ENV === "production" && DEV_AUTH_BYPASS) {
  throw new Error(
    "SECURITY: DEV_AUTH_BYPASS=true is not allowed in production. Set DEV_AUTH_BYPASS=false."
  );
}

const CENSUS_API_KEY = String(process.env.CENSUS_API_KEY || "").trim();

// Comma-separated emails allowed into /api/admin. Empty means nobody is an admin.
const ADMIN_EMAILS = new Set(
  String(process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);

const FBI_API_KEY = String(process.env.FBI_API_KEY || "").trim();
if (!FBI_API_KEY) {
  console.warn("FBI_API_KEY is not set. FBI crime data sync will fail.");
}

const ANTHROPIC_API_KEY = String(process.env.ANTHROPIC_API_KEY || "").trim();
if (!ANTHROPIC_API_KEY) {
  console.warn("ANTHROPIC_API_KEY is not set. AI query endpoint will fail.");
}

const AI_ENABLED = parseBool(process.env.AI_ENABLED ?? "true");

/** Questions one signed-in user can ask per UTC day. */
const AI_DAILY_USER_LIMIT = Math.max(1, Number.parseInt(process.env.AI_DAILY_USER_LIMIT ?? "10", 10) || 10);

/**
 * Site-wide ceiling on estimated Claude spend per UTC day, in USD. Once today's
 * recorded spend reaches it, Ask and summary generation pause until midnight UTC.
 * 0 turns the ceiling off.
 */
const AI_DAILY_BUDGET_USD = Math.max(0, Number.parseFloat(process.env.AI_DAILY_BUDGET_USD ?? "2") || 0);

const OPENAQ_API_KEY = String(process.env.OPENAQ_API_KEY || "").trim();
if (!OPENAQ_API_KEY) {
  console.warn("OPENAQ_API_KEY is not set. Air quality sync will fail.");
}

const CLIENT_ORIGINS = String(process.env.CLIENT_ORIGINS || "http://localhost:5173")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
if (!process.env.CLIENT_ORIGINS && NODE_ENV === "production") {
  console.warn("CLIENT_ORIGINS is not set. CORS will only allow http://localhost:5173.");
}

// Proxies in front of the app in production (Render's load balancer = 1).
// Raise to 2 if requests arrive via the Vercel /api rewrite and req.ip should be
// the visitor rather than Vercel — but only if Render never receives direct
// traffic, since a higher value lets direct callers spoof X-Forwarded-For.
const PORT = Number(process.env.PORT) || 3000;

// Shared secret the Vercel edge middleware sends as X-CI-Proxy-Secret. When set, the
// rate limiters only believe Vercel's X-Forwarded-For on requests that carry it, so a
// direct caller can't forge headers to rotate their rate-limit key. Unset = old behavior.
const PROXY_SECRET = String(process.env.PROXY_SECRET || "").trim();
if (!PROXY_SECRET && NODE_ENV === "production") {
  console.warn("PROXY_SECRET is not set. Direct callers can forge proxy headers to dodge rate limits.");
}

const TRUST_PROXY_HOPS = Math.max(0, Number.parseInt(process.env.TRUST_PROXY_HOPS ?? "1", 10) || 0);

module.exports = {
  ADMIN_EMAILS,
  NODE_ENV,
  DEV_AUTH_BYPASS,
  GOOGLE_CLIENT_ID,
  SESSION_JWT_SECRET,
  FBI_API_KEY,
  CENSUS_API_KEY,
  ANTHROPIC_API_KEY,
  AI_ENABLED,
  AI_DAILY_USER_LIMIT,
  AI_DAILY_BUDGET_USD,
  OPENAQ_API_KEY,
  CLIENT_ORIGINS,
  TRUST_PROXY_HOPS,
  PROXY_SECRET,
  PORT,
};
