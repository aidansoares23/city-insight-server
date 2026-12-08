# City Insight — Server

REST API backend for City Insight, a platform where users discover cities, browse livability scores, and write reviews.

---

## Table of Contents

- [What it does](#what-it-does)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
  - [Project structure](#project-structure)
  - [Firestore collections](#firestore-collections)
  - [Request lifecycle](#request-lifecycle)
  - [Auth flow](#auth-flow)
  - [Adding a new metric pipeline](#adding-a-new-metric-pipeline)
- [Getting Started](#getting-started)
- [Environment Variables](#environment-variables)
- [Running the Server](#running-the-server)
- [Running Tests](#running-tests)
- [API Reference](#api-reference)
- [Admin CLI](#admin-cli)
- [Seeding Reviews](#seeding-reviews)
- [Scoring System](#scoring-system)

---

## What it does

- **City data** — serves California cities with livability scores, objective metrics (population, median rent, safety score, air quality), and search/sort/recommendation support
- **Reviews** — authenticated users create, update, and delete 1–10 ratings across safety, affordability, walkability, and cleanliness; livability scores recompute atomically on every write
- **Review reactions** — authenticated users can react to reviews with `helpful`, `agree`, or `disagree`; users cannot react to their own reviews
- **Favorites** — authenticated users can save cities to a personal favorites list
- **AI assistant (Ask)** — agentic query endpoint powered by Claude Haiku 5.5; answers natural-language questions about cities using live Firestore data via tool use; streams the answer as it is written; multi-turn conversations are saved per user and can be listed, reopened and deleted
- **City summaries** — AI-generated 3–4 sentence city snapshots, cached; regenerated after 50+ new reviews, when reviews are removed, or when an admin hides or deletes one; resident comments go into the prompt fenced as quoted data
- **Attractions** — per-city "things to do" data (restaurants, attractions, outdoors, nightlife) sourced from the OpenStreetMap Overpass API; synced via the `attractions` CLI task
- **Auth** — Google sign-in issues a signed JWT (HS256, pinned on verify) in an `httpOnly`, `SameSite=Lax` session cookie; no tokens in localStorage. Sessions can be revoked server-side: "sign out everywhere", suspension and account deletion end existing cookies
- **Data pipelines** — admin CLI syncs Census ACS metrics (population, rent, income), fetches crime data from the FBI Crime Data Explorer API into safety scores, syncs air quality data from OpenAQ, and recomputes livability across all cities; the server also refreshes livability ranges daily after review writes
- **Admin** — `/api/admin` for allowlisted accounts (`ADMIN_EMAILS`): site overview with AI spend and data freshness, review moderation (hide/restore/delete), dry-run-first data tools, and user management (Ask quota reset, suspension)
- **Rate limiting and CSRF** — per-IP rate limits on all routes and auth endpoints; a transactional per-user daily Ask quota; CSRF-lite via `X-Requested-With` header on state-changing requests
- **Request ids** — every response carries `X-Request-Id`; error bodies include it as `requestId`, and it is on the request's log line and its `error_logs` record

---

## Tech stack

| Layer         | Technology                            |
| ------------- | ------------------------------------- |
| Runtime       | Node.js 18+                           |
| Framework     | Express 5                             |
| Database      | Firestore (Firebase Admin SDK)        |
| Auth          | Google OAuth 2.0 + JWT session cookie |
| AI            | Anthropic SDK (Claude Haiku 5.5)      |
| Places data   | OpenStreetMap Overpass API            |
| Air quality   | OpenAQ API                            |
| Rate limiting | express-rate-limit                    |
| Admin CLI     | Commander.js                          |
| Testing       | Node.js built-in test runner          |
| Hosting       | Render                                |

---

## Architecture

### Project structure

```
src/
├── app.js                  # Express app: middleware, CORS, health, route mounting
├── index.js                # Entry point: binds port, graceful SIGTERM shutdown
├── config/
│   ├── anthropic.js        # Anthropic SDK client + model id
│   ├── env.js              # Env var validation and export
│   └── firebase.js         # Firebase Admin SDK init (emulator-aware)
├── routes/                 # URL → middleware → controller; validates :slug once via router.param
├── controllers/            # HTTP layer: parse/validate input, call a service, shape the response.
│                           # Async handlers just throw — Express 5 forwards rejections to errorHandler.
├── services/               # Business logic + Firestore reads/writes/transactions
│   ├── ai/
│   │   ├── agent.js        # answerQuery(): ranking fast path + model↔tool loop
│   │   ├── intent.js       # Pure: ranking metric / order / state detection
│   │   ├── model.js        # Anthropic call wrapper; upstream errors → 503 AI_UNAVAILABLE
│   │   ├── prompt.js       # System prompt + city-line sanitizing
│   │   ├── sessionStore.js # ai_sessions history (titles, list, delete) + ai_logs audit writes
│   │   └── usage.js        # Token usage → estimated cost; daily totals in ai_usage_daily
│   ├── admin/
│   │   ├── adminService.js # Overview, review moderation, data tools, users (all audited)
│   │   ├── errorLog.js     # Rate-capped 5xx log for the admin overview
│   │   └── suspension.js   # Cached suspended-user set + rejectSuspended middleware
│   ├── aiQueryService.js   # AI tool implementations (getCity, rankCities, filterCities, …)
│   ├── aiSummaryService.js # City snapshot generation + caching (exact-slug, deduped)
│   ├── cityService.js      # City list/search/sort, details, attractions, recommendations
│   ├── livabilityRefresh.js # Recompute ranges + rescore every city; daily refresh; norms read
│   ├── meService.js        # Profile, review history, favorites, account deletion
│   ├── reactionService.js  # Review reactions
│   ├── reviewService.js    # Review upsert/delete with atomic stats recomputation
│   ├── sessionRevocation.js # Per-user session cutoff (sign out everywhere, suspension, deleted accounts)
│   └── *Service.js         # External API clients used by the admin CLI (Census, FBI, OpenAQ, Overpass)
├── middleware/
│   ├── authHelpers.js      # Session cookie → req.user, dev-bypass helpers
│   ├── csrf.js             # CSRF-lite X-Requested-With check
│   ├── errorHandlers.js    # 404 handler + central error formatter (hides 5xx detail in prod)
│   ├── optionalAuth.js     # Sets req.user if signed in, never 401s
│   ├── rateLimiter.js      # Per-IP limiters + per-user daily AI quota (transactional)
│   ├── requestContext.js   # X-Request-Id + one JSON log line per request
│   ├── requireAdmin.js     # requireAuth + ADMIN_EMAILS allowlist
│   ├── requireAuth.js      # Session + revocation + CSRF-lite enforcement, dev bypass
│   └── validateSlug.js     # router.param handler: normalize :slug, 404 malformed ones
├── utils/
│   ├── cityMetrics.js      # Objective metrics with pipeline ownership model
│   ├── cityStats.js        # Aggregation math, livability formulas (v0 fallback, v1 legacy, v3), norms
│   └── timestamps.js       # serverTimestamps / updatedTimestamp helpers
├── lib/                    # Pure utilities
│   ├── adminAccess.js      # isAdminUser(user, allowlist)
│   ├── aiTools.js          # Anthropic tool definitions
│   ├── errors.js           # AppError + badRequest/notFound/… helpers
│   ├── firestore.js        # Timestamp + cursor helpers
│   ├── meta.js             # Namespaced metadata builder for metrics pipelines
│   ├── numbers.js          # toNumOrNull, clamp, rangeScore, …
│   ├── objects.js          # isPlainObject
│   ├── reviews.js          # Review validation, deterministic ID (HMAC-SHA-256)
│   ├── slugs.js            # Slug validation/normalization, Census name → slug
│   └── ttlCache.js         # In-memory TTL cache with size cap + in-flight dedupe
└── scripts/                # Admin CLI (`npm run admin -- <command>`) and one-off seeders
    ├── ci.js
    ├── devInit.js
    ├── seedMissingReviews.js
    └── tasks/              # metrics, safety(-api), air-quality, stats, livability, attractions, summaries, run

test/                       # Node built-in test runner; Firestore/Anthropic mocked via require.cache
```

### Firestore collections

| Collection                      | Key                                      | Contents                                                                                                       |
| ------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `cities`                        | slug                                     | Name, state, lat/lng, tagline, description, highlights                                                         |
| `city_stats`                    | slug                                     | Review count, rating sums, livability score                                                                    |
| `city_metrics`                  | slug                                     | Population, median rent, median household income, safety score, AQI value                                    |
| `city_metrics/{slug}/snapshots` | auto-id                                  | Immutable audit log written by each pipeline run: pipeline name, syncedAt, prevValues, newValues, changed flag |
| `city_attractions`              | slug                                     | Things-to-do data per city: attractions, restaurants, outdoors, nightlife; written by `attractions` task       |
| `city_summaries`                | slug                                     | Cached AI-generated city snapshots (3–4 sentences); regenerated after 50+ new reviews                         |
| `livability_config`             | `norms`                                  | Dataset-wide min/max per signal (reviewOverall, safetyScore, medianRent, rentToIncome, aqiValue) plus `reviewPrior` (site-wide mean rating); written by `livability --all` and the server's daily refresh, read by every review transaction |
| `hidden_reviews`                | review id                                | Reviews an admin hid: off the site and out of the stats, restorable. Deleted with the author's account |
| `admin_actions`                 | auto                                     | Audit log of every admin change (who, what, when)                                                              |
| `error_logs`                    | auto                                     | Recent 5xx errors for the admin overview (path, code, message, `requestId`, `userId`; at most 20 writes a minute)                     |
| `ai_usage_daily`                | `YYYY-MM-DD` (UTC)                       | Claude calls, tokens and estimated cost per day, split by feature (`ask`, `summary`)                          |
| `reviews`                       | HMAC-SHA-256(key=salt, msg=userId:cityId) | Ratings, comment, timestamps                                                                                   |
| `review_reactions`              | `{userId}:{reviewId}`                    | Reaction type (helpful/agree/disagree), reviewer and review IDs, timestamps                                    |
| `suspended_users`               | Google `sub`                             | `{ suspendedAt, suspendedBy }` for each suspended account. Kept when the account is deleted, so deleting and signing up again doesn't lift a suspension |
| `users`                         | Google `sub`                             | Profile data from Google; subcollection `favorites` stores saved city slugs; `sessionsValidAfter` (ms) ends sessions issued before it; `suspended` set by admins |
| `ai_sessions`                   | UUID                                     | A user's Ask conversation: `messages` (max 40, trimmed oldest first), `title` (first question), `userId`, `createdAt`, `lastActiveAt`, `turnCount` |
| `ai_logs`                       | auto-id                                  | Ask audit log: raw query, final response, tool call trace, `userId`, `model`, token `usage` + estimated cost, timestamp |

**Composite indexes** live in `firestore.indexes.json` (exported from the live project): reviews by city newest-first, and a user's reviews by last update. Everything else uses Firestore's automatic single-field indexes. To apply them to a new project: `firebase deploy --only firestore:indexes --project <id>`.

**Security rules** (`firestore.rules`) deny all direct access. Only the server's Admin SDK, which bypasses rules, reaches the database; browsers and the public REST API with the project id get nothing. Deploy with `firebase deploy --only firestore:rules --project <id>`.

### Request lifecycle

A request travels through four layers:

```
routes/        Declares the URL pattern and attaches middleware (requireAuth, optionalAuth)
controllers/   Parses + validates the HTTP request, calls a service, shapes the response
services/      Business logic, Firestore reads/writes, transactions
lib/           Pure functions — no I/O, fully unit-testable
utils/         Scoring math (pure) plus the Firestore helpers that apply it
```

**Adding a new endpoint:**

1. Add the route in the appropriate `routes/` file.
2. Write an async controller that validates input (throw `badRequest(...)` on bad input) and calls a service.
3. Write (or extend) the service function for the business logic.
4. Add unit tests in `test/` — mock the Firestore calls with the existing pattern.

### Auth flow

```
Client                        Server                       Google
  │── POST /api/auth/login ──▶ │                              │
  │   { idToken }              │── verifyIdToken() ─────────▶ │
  │                            │◀── verified claims ───────── │
  │                            │  upsert users/{sub}          │
  │                            │  sign session JWT (HS256, 7d)│
  │◀── Set-Cookie: ci_session ─│                              │
  │  (httpOnly, secure, Lax)   │                              │
  │                            │                              │
  │── GET /api/me ────────────▶│                              │
  │   Cookie: ci_session       │  jwt.verify(HS256 only)      │
  │                            │  iat ≥ sessionsValidAfter?   │
  │                            │  (cached 60 s per user)      │
  │                            │  req.user = { sub, ... }     │
  │◀── { user: {...} } ────────│                              │
```

### Adding a new metric pipeline

`city_metrics` uses an ownership model to prevent pipelines from clobbering each other's fields. Each pipeline declares which fields it owns; writes outside that set are silently dropped.

**To add a new pipeline (e.g. `walkabilitySync` that writes `walkabilityScore`):**

1. Register it in `utils/cityMetrics.js`:

```js
const OWNERS = {
  metricsSync: new Set(["population", "medianRent", "medianIncome"]),
  safetySync: new Set(["safetyScore", "crimeIndexPer100k"]),
  walkabilitySync: new Set(["walkabilityScore"]), // ← add this
};
```

2. Write a task in `src/scripts/tasks/` that calls `upsertCityMetrics(cityId, patch, { owner: "walkabilitySync" })`.

3. Wire the task into `src/scripts/tasks/run.js` and the CLI in `src/scripts/ci.js`.

4. If the new score should affect livability, update the formula in `utils/cityStats.js` and adjust the weights (they are renormalized automatically when signals are missing, so existing cities without the new data won't break). Run `livability --all` to recompute norms after adding the new signal.

Each pipeline run writes an immutable snapshot to `city_metrics/{slug}/snapshots` recording what changed, so you can audit or roll back individual pipeline updates.

---

## Getting Started

### Prerequisites

- Node.js 18+
- A Firebase project with Firestore enabled
- A Firebase service account JSON key
- A Google Cloud OAuth 2.0 client ID

### 1. Clone and install

```bash
git clone <repo-url>
cd city-insight-server
npm install
```

### 2. Get a Firebase service account key

In the Firebase Console: **Project Settings → Service Accounts → Generate new private key**

Save it somewhere safe (e.g. `~/.config/city-insight/serviceAccount.json`). **Do not commit it.**

### 3. Configure environment

Copy `.env.example` to `.env` in the project root and fill in your values:

```bash
cp .env.example .env
```

Generate the required secrets with:

```bash
openssl rand -hex 32   # use once for SESSION_JWT_SECRET, once for REVIEW_ID_SALT
```

> **Never change `REVIEW_ID_SALT` after launch** — it is used to derive all review document IDs. Changing it will orphan existing reviews.

---

## Environment Variables

| Variable                        | Required         | Description                                                                 |
| ------------------------------- | ---------------- | --------------------------------------------------------------------------- |
| `FIREBASE_SERVICE_ACCOUNT_PATH` | Yes              | Absolute path to your Firebase service account JSON key                     |
| `SESSION_JWT_SECRET`            | Yes              | Secret used to sign session JWTs. Generate with `openssl rand -hex 32`      |
| `REVIEW_ID_SALT`                | Yes              | Salt for deterministic review ID generation. **Never change after launch.** |
| `GOOGLE_CLIENT_ID`              | Yes              | OAuth 2.0 client ID from Google Cloud Console                               |
| `ANTHROPIC_API_KEY`             | Yes (AI)         | Anthropic API key. Required for the `/api/ai` endpoints                     |
| `AI_MODEL`                      | No               | Override the Claude model (default `claude-haiku-5-5`)                       |
| `FBI_API_KEY`                   | Yes (safety)     | FBI Crime Data Explorer API key. Required for the `safety-api` task         |
| `CENSUS_API_KEY`                | Yes (metrics)    | Census API key (free at api.census.gov). Required for the `metrics` task    |
| `OPENAQ_API_KEY`                | Yes (air quality)| OpenAQ API key. Required for the `air-quality` task                         |
| `ADMIN_EMAILS`                  | No               | Comma-separated Google emails allowed into `/api/admin`. Empty: no admins   |
| `FOURSQUARE_API_KEY`            | No               | Foursquare API key (currently unused; Overpass API is used instead)         |
| `PORT`                          | No (def 3000)    | Port the server listens on                                                  |
| `NODE_ENV`                      | No (def dev)     | `development` or `production`. Must be `production` on Render: the server refuses to start there otherwise |
| `CLIENT_ORIGINS`                | No               | Comma-separated allowed CORS origins (def `http://localhost:5173`)          |
| `DEV_AUTH_BYPASS`               | No               | `true` to skip Google auth locally. Localhost-only; hard-blocked in prod    |
| `AI_ENABLED`                    | No (def true)    | `false` to disable the `/api/ai` endpoints without removing the API key     |
| `FIRESTORE_EMULATOR_HOST`       | No               | Firestore emulator address; set for you by `npm run dev` (leave unset in `.env`) |
| `TRUST_PROXY_HOPS`              | No (def 1)       | Proxies in front of the app in prod; decides `req.ip` for rate limiting. See `config/env.js` before raising it |

---

## Running the Server

```bash
# Development: local Firestore emulator + auto-restart (needs Java and the Firebase CLI)
npm run dev

# Refresh the local copy of production data
npm run dev:seed

# Development against the PRODUCTION database (writes are live; avoid)
npm run dev:prod

# Production
npm start
```

The server starts at `http://localhost:3000` (or `$PORT`).

**Local data.** `npm run dev` runs the server inside the Firestore emulator. The first run copies production into it (`src/scripts/seedEmulator.js`: cities, metrics, stats, summaries, norms, reviews, reactions, users and their favorites; not AI logs, chats, quotas or usage). The copy lives in `.emulator-data/` (git-ignored) and changes made locally are saved back there on exit, never to production. Google sign-in works as normal and creates your user in the emulator. Ask still calls the real Anthropic API. Outside the emulator, a non-production server logs a warning that it is using the production database.

**Health check:**

```bash
curl http://localhost:3000/health      # Render's health check path
curl http://localhost:3000/api/health  # same handler, reachable through the Vercel /api rewrite
```

Both return `{ ok, service, ts, uptimeS }` with `Cache-Control: no-store`, touch no database, and skip rate limiting, so they answer as soon as the process is up.

### Render free tier: cold starts

Free Render instances sleep after ~15 minutes without traffic and take roughly 30–60 seconds to boot. The client handles this on every route: it pings `/api/health` as soon as the app loads, holds API requests until the server answers, shows a "waking up" notice only if that takes more than a couple of seconds, and sends a light heartbeat while a tab is visible so an active visitor doesn't hit a cold server mid-session. On the server side, startup is kept fast (Firestore work happens after `listen`), and the city list cache is warmed in the background.

In the Render dashboard, set **Health Check Path** to `/health`.

### Dev Auth Bypass

To skip Google sign-in locally, set `DEV_AUTH_BYPASS=true` in `.env`, then pass a fake user ID via header:

```bash
curl http://localhost:3000/api/me \
  -H "x-dev-user: test-user-123"
```

The bypass is localhost-only and hard-blocked in production.

---

## Running Tests

```bash
npm test
```

Uses Node.js's built-in test runner — no external framework needed. All Firestore calls are mocked, so no Firebase connection is required.

**327 tests** across 24 files:

| File                                      | Tests | What it covers |
| ----------------------------------------- | ----- | -------------- |
| `test/app.smoke.test.js`                  | 17    | HTTP routes, auth, CSRF, account deletion |
| `test/admin.test.js`                      | 12    | Admin allowlist + guard, AI cost estimates, overview/moderation helpers |
| `test/controllers.ai.stream.test.js`      | 8     | Streamed Ask replies, session ownership, past-chat list/delete, titles |
| `test/lib.numbers.test.js`                | 26    | Numeric utilities including `rangeScore` / `rangeScoreInverted` |
| `test/lib.reviews.test.js`                | 20    | Review validation + deterministic ID generation |
| `test/lib.ttlCache.test.js`               | 5     | TTL cache expiry, size cap, in-flight dedupe |
| `test/middleware.errorHandlers.test.js`   | 7     | Error formatting; 5xx details hidden in production |
| `test/middleware.rateLimiter.test.js`     | 4     | Client IP behind Vercel / Render proxies |
| `test/middleware.requireAuth.test.js`     | 16    | JWT validation, dev bypass, CSRF-lite |
| `test/security.test.js`                   | 29    | Request ids + access log, session revocation, HS256 pin, transactional AI quota, login (400/401/cookie), sign out everywhere, favorites 404, AI logs deleted with the account, summary prompt fencing and invalidation |
| `test/services.ai.agent.test.js`          | 16    | Ranking fast path, tool loop, refusals, upstream errors → 503 |
| `test/services.ai.intent.test.js`         | 25    | Ranking metric / order / state detection |
| `test/services.ai.sessionStore.test.js`   | 2     | Past-chat titles and summaries |
| `test/services.aiQueryService.test.js`    | 26    | `rankCities`, `filterCities`, `getCity`: metric routing, state filter, name match |
| `test/services.aiSummaryService.test.js`  | 7     | City summary caching, shared generation, stale fallback, AI-off behaviour |
| `test/services.censusService.test.js`     | 3     | ACS "no data" codes → null, city beats a same-named CDP |
| `test/services.cityService.test.js`       | 9     | City list: sort modes, search filter, 404s |
| `test/services.livabilityRefresh.test.js` | 6     | Full refresh, daily trigger, single-flight, never throws |
| `test/services.meService.test.js`         | 10    | Account deletion (partial failure recovery), profile, review list |
| `test/services.reactionService.test.js`   | 14    | Reaction upsert/delete, counts, per-user lookup |
| `test/services.reviewService.test.js`     | 7     | Cursor validation, review lookup |
| `test/tasks.safety.test.js`               | 15    | Safety score formula + CSV parsing |
| `test/utils.cityMetrics.test.js`          | 5     | Metrics upsert, null-guard, snapshot audit |
| `test/utils.cityStats.test.js`            | 38    | Aggregation math, livability v0/v1/v3, norms, review shrinkage on the 1–10 scale, rent/income |

CI runs `npm test` on every push and pull request to `main` via GitHub Actions.

---

## API Reference

### Common requirements

All state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) must include:

```
x-requested-with: XMLHttpRequest
```

Authenticated routes require a valid `ci_session` cookie (set automatically on login).

**Error response shape:**

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "City not found",
    "requestId": "3f1c9a2e-…"
  }
}
```

`requestId` matches the `X-Request-Id` response header (sent on every response). Quote it when reporting a problem: it is on the request's log line and, for 5xx, its `error_logs` record. A well-formed inbound `X-Request-Id` is reused.

Common codes: `NOT_FOUND`, `UNAUTHENTICATED`, `INVALID_ID_TOKEN`, `VALIDATION_ERROR`, `CSRF`, `CORS`, `RATE_LIMITED`, `DAILY_AI_LIMIT`, `AI_UNAVAILABLE`, `AI_DISABLED`, `BAD_CURSOR`, `FORBIDDEN`, `ACCOUNT_SUSPENDED`, `REVIEW_EXISTS`, `SESSION_NOT_FOUND`, `CITY_NOT_FOUND`, `INTERNAL`.

Malformed city slugs (anything not matching `^[a-z0-9-]{3,50}$` after lowercasing) return `404 NOT_FOUND`. In production, unexpected 5xx errors return a generic `"Internal server error"` message; the details go to the server log only.

**Rate limits:**

| Scope                                          | Limit                          | Response               |
| ---------------------------------------------- | ------------------------------ | ---------------------- |
| General API                                    | 300 req / 15 min per IP        | `429 RATE_LIMITED`     |
| Auth endpoints (`/api/auth/*`)                 | 20 req / 15 min per IP         | `429 RATE_LIMITED`     |
| AI endpoints (`/api/ai/*`)                     | 20 req / 15 min per IP         | `429 RATE_LIMITED`     |
| City AI summaries (`GET /api/cities/:slug/summary`) | 60 req / 15 min per IP    | `429 RATE_LIMITED`     |
| Per-user daily AI quota (`POST /api/ai/query`) | 50 queries / day (resets midnight UTC) | `429 DAILY_AI_LIMIT` |

Rate-limited responses include a `Retry-After` header (seconds). The client should back off and retry after that interval.

**For contributors — how errors propagate:**

Services and controllers signal errors by throwing an `AppError` (or one of the helpers) from `lib/errors.js`. The central error handler in `middleware/errorHandlers.js` formats the response. Express 5 forwards rejected promises from async handlers automatically, so controllers don't need `try/catch`:

```js
const { notFound } = require("../lib/errors");

async function getThing(req, res) {
  const thing = await thingService.get(req.params.id);
  if (!thing) throw notFound("Thing not found");
  res.json({ thing });
}
```

---

### Auth — `/api/auth`

| Method | Path               | Auth | Description                                      |
| ------ | ------------------ | ---- | ------------------------------------------------ |
| `POST` | `/api/auth/login`  | —    | Exchange a Google `idToken` for a session cookie |
| `POST` | `/api/auth/logout` | —    | Clear the session cookie                         |
| `POST` | `/api/auth/logout-all` | Required | End every session for this account (all devices) and clear the cookie |

**Login:**

```json
// Request body
{ "idToken": "<Google ID token from client>" }

// Response
{ "ok": true, "user": { "sub": "...", "email": "...", "name": "...", "picture": "..." } }
```

The session cookie (`ci_session`) is `httpOnly`, `secure` in production, `SameSite=Lax`, 7-day expiry. Lax works because the browser only calls the API through the site's own origin (Vercel rewrites `/api/*` to Render), so the cookie is always first-party.

Login creates `users/{sub}` if needed. On every authenticated request the session's `iat` is checked against the user's `sessionsValidAfter` (cached 60 s per user): `logout-all` and suspension set it to now, a new account starts with it set, and a deleted account has no doc, so older cookies get `401 UNAUTHENTICATED`.

---

### Cities — `/api/cities`

| Method | Path                            | Auth | Description                                                      |
| ------ | ------------------------------- | ---- | ---------------------------------------------------------------- |
| `GET`  | `/api/cities`                   | —    | List cities with scores                                          |
| `POST` | `/api/cities/recommend`         | —    | Recommend top cities by weighted preference scores               |
| `GET`  | `/api/cities/:slug`             | —    | Basic city info                                                  |
| `GET`  | `/api/cities/:slug/details`     | —    | Full details: stats, metrics, recent reviews                     |
| `GET`  | `/api/cities/:slug/attractions` | —    | Things to do: restaurants, attractions, outdoors, nightlife      |
| `GET`  | `/api/cities/:slug/summary`     | —    | AI-generated city snapshot (cached; regenerates after 50 reviews)|

**List query params:**

| Param   | Default    | Description                                                                                |
| ------- | ---------- | ------------------------------------------------------------------------------------------ |
| `limit` | `50`       | Max results (1–100)                                                                        |
| `q`     | —          | Search by name, state, or slug                                                             |
| `sort`  | `name_asc` | `name_asc` · `livability_desc` · `safety_desc` · `rent_asc` · `rent_desc` · `reviews_desc` |

**`POST /api/cities/recommend` request body:**

```json
{
  "weights": {
    "safety": 8,
    "affordability": 6,
    "walkability": 7,
    "cleanliness": 5,
    "environment": 4
  },
  "state": "CA"
}
```

Weights are 0–10; they are normalized internally so only relative values matter. `state` is an optional 2-letter filter. Returns the top 5 matching cities with a `matchScore` (0–1) and `matchPct` (0–100).

**`GET /api/cities/:slug/attractions` response shape:**

```json
{
  "cityId": "portland-or",
  "syncedAtIso": "2024-11-01T12:00:00.000Z",
  "source": "OpenStreetMap Overpass API",
  "categories": {
    "attractions": [{ "name": "...", "category": "landmark", "lat": 45.5, "lng": -122.6 }],
    "restaurants": [...],
    "outdoors": [...],
    "nightlife": [...]
  }
}
```

Returns empty arrays if the `attractions` sync has not yet run for the city. Cache-Control: `public, max-age=300, stale-while-revalidate=600`.

**`GET /api/cities/:slug/summary` response shape:**

```json
{
  "summary": "Portland is a vibrant Pacific Northwest city known for...",
  "generatedAt": "2024-03-20T10:30:00.000Z",
  "fresh": false
}
```

Cache-Control: `public, max-age=300, stale-while-revalidate=600`.

---

### Livability — `/api/livability`

**`GET /api/livability/norms`** (public, cached 5 minutes) returns the ranges every livability score is measured against:

```json
{
  "norms": {
    "reviewOverall": { "min": 6, "max": 6, "count": 4 },
    "safetyScore":   { "min": 0, "max": 9.2, "count": 107 },
    "medianRent":    { "min": 1323, "max": 3146, "count": 107 },
    "rentToIncome":  { "min": 0.196, "max": 0.343, "count": 107 },
    "aqiValue":      { "min": 6, "max": 71, "count": 103 },
    "reviewPrior":   { "mean": 6, "weight": 5 },
    "updatedAt": "2026-12-08T18:02:11.000Z"
  }
}
```

`norms` is `null` before the first `livability --all`.

### Reviews — `/api/cities/:slug/reviews`

| Method   | Path                                              | Auth     | Description                  |
| -------- | ------------------------------------------------- | -------- | ---------------------------- |
| `GET`    | `/api/cities/:slug/reviews`                       | Optional | Paginated review list        |
| `GET`    | `/api/cities/:slug/reviews/me`                    | Required | Current user's review        |
| `POST`   | `/api/cities/:slug/reviews`                       | Required | Create or update your review |
| `DELETE` | `/api/cities/:slug/reviews/me`                    | Required | Delete your review           |
| `GET`    | `/api/cities/:slug/reviews/:reviewId`             | —        | Single review by ID          |
| `PUT`    | `/api/cities/:slug/reviews/:reviewId/reactions/:type` | Required | Add or change a reaction |
| `DELETE` | `/api/cities/:slug/reviews/:reviewId/reactions`   | Required | Remove your reaction         |

**Review payload** (POST):

```json
{
  "ratings": {
    "overall": 8,
    "safety": 7,
    "affordability": 6,
    "walkability": 5,
    "cleanliness": 9
  },
  "comment": "Optional. Max 800 characters."
}
```

All five rating fields (`overall`, `safety`, `affordability`, `walkability`, `cleanliness`) are required integers from **1–10**.

When authenticated, the review list response includes a `myReaction` field on each review (`"helpful"`, `"agree"`, `"disagree"`, or `null`).

**Reactions:**

Valid `:type` values: `helpful`, `agree`, `disagree`. A user can only have one reaction per review — putting a new type replaces the old one. Users cannot react to their own reviews (403). Deleting a reaction is idempotent (200 even if no reaction exists).

**Pagination:**

Use `pageSize` (default 10, max 50). Each response includes a `nextCursor` object; pass its fields as query params on the next request to advance the page:

```bash
# First page
GET /api/cities/portland-or/reviews?pageSize=10

# Response includes:
# "nextCursor": { "id": "abc123", "createdAt": "2024-11-01T12:00:00.000Z" }

# Next page — pass both cursor fields
GET /api/cities/portland-or/reviews?pageSize=10&cursorId=abc123&cursorCreatedAt=2024-11-01T12:00:00.000Z
```

`nextCursor` is `null` when there are no more results. Both `cursorId` and `cursorCreatedAt` must be provided together — passing only one is a `400 BAD_CURSOR` error.

---

### Admin — `/api/admin`

Signed-in users whose verified email is on `ADMIN_EMAILS` only (everyone else gets `403 FORBIDDEN`); writes need the usual `X-Requested-With` header. `GET /api/me` returns `isAdmin` so the client can show its admin link. Responses are `Cache-Control: no-store`, and every change is written to `admin_actions`.

| Method & path                          | What it does |
| -------------------------------------- | ------------ |
| `GET /overview`                        | Totals, users/reviews/Ask per day (14 days), AI spend (30 days, estimated), data freshness per source, last 20 server errors, last 10 admin actions |
| `GET /reviews?q=&cityId=&limit=`       | Newest reviews (or a search over comment, city and author) with the author's name and email, plus hidden reviews |
| `POST /reviews/:id/hide`               | Takes a review off the site and out of the city's stats and livability; keeps a copy in `hidden_reviews` |
| `POST /reviews/:id/unhide`             | Restores a hidden review exactly as it was (`409 REVIEW_EXISTS` if the author has written a new one since) |
| `DELETE /reviews/:id`                  | Deletes a live or hidden review for good, with its reactions |
| `POST /data/livability` `{ dryRun }`   | Dry run (the default) lists every score that would change; `dryRun: false` refreshes the ranges and rescores all cities |
| `POST /data/resync` `{ source, cityId, dryRun }` | Re-fetches one city from `census` or `fbi`. Dry run (default) returns the field changes and the resulting livability; otherwise saves them and rescores the city |
| `GET /users`                           | Every user with review count, Ask questions today and in 30 days, Ask cost, suspended and admin flags |
| `POST /users/:uid/quota-reset`         | Clears the user's daily Ask count |
| `POST /users/:uid/suspend` `{ suspended }` | Suspending also ends the user's current sessions. Suspended users can sign in again and read but get `403 ACCOUNT_SUSPENDED` on reviews, reactions and Ask. Admins and yourself can't be suspended |

### Me — `/api/me`

| Method   | Path                      | Auth     | Description                                |
| -------- | ------------------------- | -------- | ------------------------------------------ |
| `GET`    | `/api/me`                 | Required | Current user profile                       |
| `PATCH`  | `/api/me`                 | Required | Update profile (display name)              |
| `DELETE` | `/api/me`                 | Required | Permanently delete the account: reviews, favorites, reactions, Ask chats and logs, quota, hidden reviews, profile |
| `GET`    | `/api/me/reviews`         | Required | All reviews by current user                |
| `GET`    | `/api/me/favorites`       | Required | List saved favorite cities                 |
| `PUT`    | `/api/me/favorites/:slug` | Required | Add a city to favorites (idempotent; `404 CITY_NOT_FOUND` for unknown cities) |
| `DELETE` | `/api/me/favorites/:slug` | Required | Remove a city from favorites (idempotent)  |

**`PATCH /api/me`** accepts `{ "displayName": "string" }` and returns `{ "ok": true, "user": { ... } }`.

**`GET /api/me/reviews` query params:**

| Param   | Default | Description                   |
| ------- | ------- | ----------------------------- |
| `limit` | `50`    | Max results to return (1–100) |

**`DELETE /api/me`** has no body and returns `{ ok: true, deleted: true }` on success. All of the user's reviews are deleted in parallel and city stats are recomputed per review; the user document is always removed even if individual review deletions encounter transient errors. This action is irreversible.

**`GET /api/me/favorites`** response shape:

```json
{
  "favorites": [
    { "cityId": "portland-or", "createdAt": "2024-11-01T12:00:00.000Z" }
  ]
}
```

---

### AI — `/api/ai`

| Method   | Path                         | Auth     | Description                                         |
| -------- | ---------------------------- | -------- | --------------------------------------------------- |
| `GET`    | `/api/ai/status`             | —        | Returns `{ enabled: boolean }`                      |
| `POST`   | `/api/ai/query`              | Required | Ask a natural-language question (JSON or streamed)  |
| `GET`    | `/api/ai/sessions`           | Required | Your past conversations, newest first (up to 30)    |
| `GET`    | `/api/ai/session/:sessionId` | Required | One of your conversations' messages                 |
| `DELETE` | `/api/ai/session/:sessionId` | Required | Delete one of your conversations                    |

**`POST /api/ai/query` request body:**

```json
{
  "query": "Which cities have the best safety scores in California?",
  "sessionId": "optional-uuid-to-continue-a-conversation"
}
```

`query` must be a non-empty string, max 1000 characters. Omit `sessionId` to start a new conversation (its first question becomes its title); include one of your own to continue it (up to 20 turns / 40 messages are kept). Suspended accounts get `403 ACCOUNT_SUSPENDED`.

**JSON response:**

```json
{
  "response": "**San Jose, CA** leads California with a safety score of **8.4/10**...",
  "cities": [{ "slug": "san-jose-ca", "name": "San Jose", "state": "CA" }],
  "compare": null,
  "sessionId": "uuid",
  "remainingToday": 42
}
```

`toolCallTrace` is added outside production only. **Streaming:** send `Accept: application/x-ndjson` and the reply is one JSON object per line: `{type:"status", text}` (progress, e.g. "Looking up Fresno"), `{type:"text", text}` (answer text as it's written), `{type:"reset"}` (clear text that turned out not to be the answer), then `{type:"done", ...same fields as above}` or `{type:"error", code, message}`. Closing the connection cancels the model call.

The endpoint runs an agentic tool-use loop on `claude-haiku-5-5` (override with `AI_MODEL`); ranking questions ("safest city…") pre-run `rankCities` and only ask the model to write the answer. Available tools:

| Tool               | Description                                                                 |
| ------------------ | --------------------------------------------------------------------------- |
| `getCity`          | Look up a city's profile, stats, metrics, and highlights by name            |
| `aggregateReviews` | Get review statistics and up to 8 recent review excerpts for a city         |
| `compareCities`    | Fetch data for 2–4 cities side-by-side                                      |
| `rankCities`       | Top N cities by a metric; supports optional `state` filter                  |
| `filterCities`     | Multi-constraint filter: `minSafetyScore`, `maxMedianRent`, `minLivabilityScore`, `minWalkabilityAvg`, `minCleanlinessAvg`, `maxAqiValue`, `state`, `limit` |

Requires `ANTHROPIC_API_KEY`. Returns `503 AI_DISABLED` if `AI_ENABLED=false`, and `503 AI_UNAVAILABLE` for any upstream model error (so a bad key never looks like an expired session).

Rate limit: **20 req / 15 min per IP** plus **50 questions a day per user**.

Every question is logged to `ai_logs` (with the asker's `userId` and token usage), and every model call, Ask or city summary, adds its tokens and estimated cost to `ai_usage_daily`, shown on the admin overview.

**Conversations:** `GET /api/ai/sessions` returns `{ sessions: [{ sessionId, title, lastActiveAt, turns }] }`. Only your own conversations are listed, opened (`403` otherwise) or deleted. They're also deleted with your account.

---

## Admin CLI

Manages cities, data pipelines, and score recomputation. Never writes to production unless your `FIREBASE_SERVICE_ACCOUNT_PATH` points there.

```bash
node src/scripts/ci.js [--dry-run] [--verbose] <command>
```

`--dry-run` logs what would happen without writing anything to Firestore.

---

### `city-upsert` — Create or update a single city

```bash
node src/scripts/ci.js city-upsert \
  --slug "portland-or" \
  --name "Portland" \
  --state "OR" \
  --lat 45.5051 \
  --lng -122.6750 \
  --tagline "City of Roses" \
  --highlights "Walkability,Food Scene,Parks"
```

---

### `city-upsert-batch` — Seed cities from a JSON file

```bash
node src/scripts/ci.js city-upsert-batch --file src/data/cities-ca-batch.json
```

The file must be a JSON array of city objects with the same fields as `city-upsert`. `src/data/cities-ca-batch.json` contains the full set of California cities. Use `--dry-run` to preview writes without committing.

---

### `metrics` — Sync population, median rent and median income from Census ACS API

```bash
# All cities
node src/scripts/ci.js metrics

# Specific cities
node src/scripts/ci.js metrics --cities "portland-or,seattle-wa"
```

Requires `CENSUS_API_KEY`. Reads ACS 5-year tables B01003 (population), B25064 (median gross rent) and B19013 (median household income) in one request per state, retrying refusals with backoff. When a city and a census-designated place share a name ("Burbank city" vs "Burbank CDP"), the city wins. Missing ACS values never overwrite existing data. Run `livability --all` afterwards.

---

### `safety-api` — Sync safety scores from FBI Crime Data Explorer API

```bash
# All cities
node src/scripts/ci.js safety-api

# Specific cities
node src/scripts/ci.js safety-api --cities "los-angeles-ca,san-francisco-ca"
```

Fetches crime rates from the [FBI Crime Data Explorer API](https://api.usa.gov/crime/fbi/cde) (`api.usa.gov`). Matches cities to FBI law enforcement agencies by name, pulls violent and property crime rates per 100k for the most recent years, and computes safety scores using the same weighted formula. No population data required — the FBI API returns rates already normalized per 100k residents. After updating scores, run `livability --all` to propagate the change.

Requires `FBI_API_KEY` in `.env`.

---

### `safety` — Parse crime CSVs into safety scores (legacy)

```bash
node src/scripts/ci.js safety
node src/scripts/ci.js safety --dir ./src/data
```

Legacy task. Expects one CSV per city named `<slug>.csv` in `src/data/` with violent and property crime counts by year. Superseded by `safety-api` for active use.

---

### `air-quality` — Sync AQI data from OpenAQ

```bash
# All cities
node src/scripts/ci.js air-quality

# Specific cities
node src/scripts/ci.js air-quality --cities "los-angeles-ca,fresno-ca"
```

Fetches air quality index values from the [OpenAQ API](https://openaq.org). Requires `OPENAQ_API_KEY` in `.env`. After updating AQI values, run `livability --all` to propagate the change.

---

### `stats` — Recompute review aggregates from source of truth

```bash
node src/scripts/ci.js stats --all
node src/scripts/ci.js stats --city "portland-or"
```

---

### `livability` — Recompute livability scores

```bash
node src/scripts/ci.js livability --all
node src/scripts/ci.js livability --city "portland-or"
```

`--all` also recomputes the dataset-wide norms stored in `livability_config/norms`. Run this after any data sync (metrics, safety, air quality) or when cities are added. Between syncs the server keeps the norms current itself: after a review is saved or deleted, if the norms are over a day old it reruns the same refresh in the background (`services/livabilityRefresh.js`).

---

### `attractions` — Sync things-to-do from OpenStreetMap

Fetches places near each city from the [OpenStreetMap Overpass API](https://overpass-api.de) and writes them to `city_attractions`. Covers four buckets: attractions, restaurants, outdoors, and nightlife. Uses a 5-second delay between cities to respect the free public API.

```bash
# All cities
node src/scripts/ci.js attractions

# Specific cities
node src/scripts/ci.js attractions --cities "portland-or,seattle-wa"
```

No API key needed — the Overpass API is free and public.

---

### `run` — Orchestrate multiple steps

```bash
node src/scripts/ci.js run --steps "metrics,safety-api,stats,livability" --all
```

Supported step names: `metrics`, `safety-api`, `safety` (legacy), `air-quality`, `stats`, `livability`, `attractions`.

---

### `weekly-refresh` — Full pipeline

Runs: metrics → safety-api → air-quality → stats → livability for all cities.

```bash
node src/scripts/ci.js weekly-refresh
node src/scripts/ci.js --dry-run weekly-refresh
```

---

## Seeding Reviews

`src/scripts/seedMissingReviews.js` seeds fake reviews for any city that has no reviews yet (`city_stats.count === 0`). It writes 5 synthetic reviews per unreviewed city using deterministic seed users, then recomputes `city_stats` for all affected cities. Already-reviewed cities are left untouched.

```bash
# Preview which cities would be seeded (no writes)
node src/scripts/seedMissingReviews.js --dry-run

# Seed reviews
node src/scripts/seedMissingReviews.js
```

Requires `REVIEW_ID_SALT` and a valid `FIREBASE_SERVICE_ACCOUNT_PATH` in `.env`.

---

## Scoring System

### Safety Score (0–10)

Derived from the [FBI Crime Data Explorer API](https://api.usa.gov/crime/fbi/cde). For each city, the matching law enforcement agency is looked up by name; monthly violent and property crime rates per 100k residents are fetched for the most recent available years (typically 2020–2023), annualized, and averaged. A weighted average is then mapped to a 0–10 scale:

```
weightedAvg       = (violent × 3 + property × 1) / 4   ← annual per-100k rate, averaged over available years
safetyScore       = 10 − (weightedAvg / 2,500) × 10    ← clamped to [0, 10]
```

The FBI API returns rates already normalized per 100k residents, so no local population lookup is needed. A city at 2,500+ crimes per 100k scores 0; a city at 0 crimes scores 10.

### Livability Score (0–100)

A weighted blend of four signals (v3 formula). Safety, affordability and air quality are scored **relative to all cities in the dataset**: each is ranked within its observed min/max range, so the best city on that metric scores 100 and the worst 0. The resident rating is scored on its own **1–10 scale**. Missing signals are dropped and the remaining weights renormalized: a city nobody has reviewed is scored on safety, rent and air quality alone.

| Signal             | Weight  | How it's derived                                                          |
| ------------------ | ------- | ------------------------------------------------------------------------- |
| Review overall     | **45%** | Shrunk average (below), then `(avg − 1) / 9 × 100` (1 → 0, 10 → 100)      |
| Safety score       | **30%** | `(safety − minSafety) / (maxSafety − minSafety) × 100`                   |
| Affordability      | **15%** | Average of a raw-rent score and a rent-to-income score (below)            |
| Air quality (AQI)  | **10%** | `(maxAqi − aqiValue) / (maxAqi − minAqi) × 100` (inverted — lower = better; AQI ≤ 0 counts as missing) |

**Review shrinkage.** Each city's overall rating is blended with the site-wide mean as if it had 5 extra reviews at that mean: `(n × avg + 5 × siteMean) / (n + 5)`. Cities with few reviews move toward the middle; well-reviewed ones keep their own average. The site mean is stored as `reviewPrior` in the norms.

**Why ratings use the fixed scale (v3).** Ratings already share one 1–10 scale, and ranking them across cities breaks down when there are few reviews: with every review at 6 the range is flat and reviews score nothing; with a 6.0–6.3 range one review would swing a city from 0 to 100 on reviews. On the fixed scale one review of 8 moves a city's review score from 56 to 59. `reviewOverall` is still computed for reference but no longer used in scoring.

**Affordability.** Half "what rent costs": `(maxRent − medianRent) / (maxRent − minRent) × 100`. Half "what locals can afford": rent as a share of income, `medianRent × 12 / medianIncome`, inverted against its own min/max. If income is unknown, raw rent alone is used.

The norms are computed from the live dataset and stored in `livability_config/norms`; `GET /api/livability/norms` returns them (the client's calculator uses it). Review transactions read the stored norms so individual score updates remain O(1) without a full dataset scan. Norms without `reviewPrior`/`rentToIncome` produce v1 scores (reviews ranked across cities, no shrinkage, raw rent only).

A v0 fallback formula (50% review overall / 35% safety / 15% rent, absolute thresholds instead of relative norms) is used when `livability_config/norms` has not yet been computed. Run `livability --all` after first deploy.

**Livability recalculates automatically** whenever a review is created, updated, or deleted — the stats update and livability recomputation happen atomically in the same Firestore transaction. Run `livability --all` after the first deploy, or any time the dataset composition changes significantly (new cities added, new metric sources synced), to refresh the norms.
