# Security

What has been checked, what was fixed, and what is accepted risk. Covers both repos (this server and `city-insight-client`). Update this file when you change auth, rate limits, logging or what data is stored.

Last reviewed 2026-12-11 (round 2). Round 1 (2026-12-09/10) covered user input and the proxy secret.

## How the pieces fit

- The browser only talks to the site's own origin. Vercel's edge middleware (`city-insight-client/middleware.js`) forwards `/api/*` to Render and adds `X-CI-Proxy-Secret`, so the session cookie is always first-party.
- The server is the only thing that touches Firestore (Admin SDK). `firestore.rules` denies every client read and write.
- Sign-in: Google ID token -> server verifies it (audience pinned to `GOOGLE_CLIENT_ID`) -> server sets its own `ci_session` JWT cookie.

## Checked and in place

### Sessions and auth

| Check | State | Where |
|---|---|---|
| Session cookie flags | `HttpOnly`, `Secure` in production, `SameSite=Lax`, 7-day expiry | `controllers/authController.js` |
| JWT algorithm pinned | Verify accepts HS256 only; tested with a token signed another way | `middleware/authHelpers.js`, `test/security.test.js` |
| Google token checks | Audience checked by `google-auth-library` (also issuer, expiry, signature); failures are a fixed 401 message | `authController.js` |
| Sign out everywhere / suspension / deleted account | A per-user cutoff rejects older sessions; checked on every authed request | `services/sessionRevocation.js` |
| Dev auth bypass | Refuses to start in production with `DEV_AUTH_BYPASS=true`; outside production only from localhost with no forwarding header | `config/env.js`, `authHelpers.js` |
| Production misconfig | Refuses to start on Render without `NODE_ENV=production`, or without `SESSION_JWT_SECRET` / `REVIEW_ID_SALT` | `config/env.js` |

### CSRF and CORS

- Every POST/PUT/PATCH/DELETE needs `X-Requested-With: XMLHttpRequest` (a cross-site form can't send it; a cross-site fetch that adds it triggers a preflight the allowlist rejects). Login, logout and feedback check it without auth.
- `SameSite=Lax` keeps the cookie off cross-site POSTs as a second layer.
- CORS allows only `CLIENT_ORIGINS`, with credentials.

### Authorization

- `/api/admin`: `router.use(requireAdmin)` runs before every route: signed in, CSRF header on writes, email on `ADMIN_EMAILS` and not marked unverified by Google. A test fails if any admin route is registered before the guard (`test/admin.test.js`, "admin router").
- `/api/me`: `router.use(requireAuth)`; everything is keyed to `req.user.sub`, never to an id from the request.
- Reviews: the review id is derived from a salted hash of user and city, so a user can only write or delete their own; one review per city per user.
- Ask chats: reading or deleting a chat checks that it belongs to the caller.

### Rate limits and spend caps

Per visitor IP, per 15 minutes (`middleware/rateLimiter.js`):

| Route | Limit |
|---|---|
| All `/api` | 300 |
| `/api/auth/login` | 20 |
| `/api/ai` | 20 |
| `/api/cities/:slug/summary` (may trigger a paid AI call) | 60 |
| `/api/feedback` | 5, plus a 200/day site-wide ceiling |

Plus: 10 Ask questions per user per UTC day, and a site-wide AI spend ceiling (`AI_DAILY_BUDGET_USD`, default $2/day) that pauses Ask and summary generation. The visitor IP comes from Vercel's `X-Forwarded-For` only when the request carries the proxy secret; otherwise from Cloudflare's `CF-Connecting-IP`. IPv6 is grouped by /56.

### AI

- Tools are read-only queries over public city data; no tool writes, and none sees user records.
- Resident comments go into the summary prompt fenced as quoted data, with tags stripped so a comment can't close the fence (tested).
- AI answers are rendered with `react-markdown` without raw HTML, and with its default URL filter (no `javascript:` links).

### Input and output

Round 1: slug validation (`^[a-z0-9-]{3,50}$`), review id format check, `apiPath` tagged template for every client API path (blocks `../` traversal), JSON body limit 100 KB, length caps on comments (800), feedback (2,000) and display names (with `<>&"'\` stripped), generic 500 messages in production with the detail only in the server log.

Word filter (`src/lib/textFilter.js`, the `obscenity` list): review comments and short answers reject slurs, sexual terms and insults with a 400 `TEXT_NOT_ALLOWED`; everyday swearing is allowed. Display names use a stricter list that also blocks swearing. Tested against every city and county name the site covers plus known false positives (Dickinson, Cumming, Middlesex). Name-calling without a listed word is left to reports and admin removal. User text is never rendered as HTML (React escapes it) and Firestore has no query language to inject into, so the filter is about decency, not code injection.

### Browser side (`city-insight-client/vercel.json`)

CSP (`default-src 'self'`, scripts only from self and Google sign-in, `object-src 'none'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy` (no camera, mic, location). Vercel adds HSTS. The server adds helmet's defaults.

### Secrets and dependencies

- No secrets in either repo or its git history (scanned 2026-12-09 and 2026-12-10). Live JS bundle checked clean. `.env.*` ignored except the example.
- `npm audit` 2026-12-11: **0 production vulnerabilities in either repo.** Client dev tooling (never shipped to visitors): `npm audit fix` cleared `brace-expansion` in eslint's tree; `sharp` (image script) and the shadcn CLI's `minimatch`/`zod` still flag and need major upgrades, left for Dependabot (client PR #40).
- Dependabot: weekly grouped minor/patch PRs, security PRs as published (`.github/dependabot.yml`, both repos).
- CI runs lint and tests on every PR to `main`, with a read-only token.

## Fixed in round 2 (2026-12-11)

1. **Ask log vs. privacy page.** `ai_logs` stores the user id (used for per-user spend in Admin and deleted with the account), but the privacy page said it was "not linked to your account", and records never expired. Now each record gets `expireAt` 90 days out, and the privacy page says what's true. Needs the TTL policy turned on (below).
2. **Privacy page said "no analytics trackers"** while Vercel Web Analytics is installed. Now discloses the anonymous, cookieless visit counts (client PR #39).
3. Admin guard test, Dependabot (both repos), client dev-dependency audit fix (client PR #40), stale "free tier" comment on the health route.

## Needs a person (not code)

- [ ] **Turn on the Firestore TTL policy** for collections `ai_logs` and `client_errors` (server #28), field `expireAt` (Firebase console > Firestore > TTL, or `gcloud firestore fields ttls update expireAt --collection-group=ai_logs --enable-ttl`, then the same for `client_errors`). Free to set up; TTL deletes count as normal deletes. Older records have no `expireAt`; a one-off backfill (one write per record) would cover them.
- [ ] Decide: refuse to start in production when `SESSION_JWT_SECRET`, `REVIEW_ID_SALT` or `PROXY_SECRET` is shorter than 32 characters. Check the lengths on Render first, or the next deploy won't start.
- [ ] Prune local `backups/` files that contain real emails.
- [ ] Anonymity before posting publicly (repos public under a personal account, OAuth consent screen email): see LAUNCH_PLAN.

## Accepted risks

- **Session revocation fails open** if Firestore can't be reached, so an outage doesn't sign everyone out. A revoked session could work during that window.
- **Sessions last 7 days** and carry the email at sign-in; removing someone from `ADMIN_EMAILS` takes effect on restart, but a changed Google email doesn't until they sign in again.
- **IP rate limits are per instance and in memory.** A restart resets them, and they'd need a shared store with more than one instance.
- **Without `PROXY_SECRET`** the server trusts any request with `x-vercel-id`. Set in production since 2026-12-10; the startup check above would make that permanent.
- **Request logs** (Render, Vercel) contain IPs and paths, kept per the hosts' retention.
