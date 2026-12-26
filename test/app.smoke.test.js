const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { setMock } = require("./helpers");

process.env.NODE_ENV = "development";
process.env.DEV_AUTH_BYPASS = "true";
process.env.SESSION_JWT_SECRET = "test-session-secret";
process.env.REVIEW_ID_SALT = "test-review-salt";
process.env.GOOGLE_CLIENT_ID = "test-google-client-id";


function fixedTs() {
  return {
    toDate() {
      return new Date("2026-01-01T00:00:00.000Z");
    },
  };
}

setMock("src/config/firebase.js", {
  admin: {
    firestore: {
      Timestamp: {
        fromDate(date) {
          return {
            toDate() {
              return date;
            },
          };
        },
      },
      FieldPath: {
        documentId() {
          return "__name__";
        },
      },
    },
  },
  db: {},
});

const { AppError } = require("../src/lib/errors");

setMock("src/services/cityService.js", {
  async listCities({ limit, q, sort }) {
    return {
      cities: [
        {
          id: "san-francisco-ca",
          slug: "san-francisco-ca",
          name: "San Francisco",
          state: "CA",
          reviewCount: 3,
          livabilityScore: 78,
          safetyScore: 6.5,
          medianRent: 3400,
          crimeIndexPer100k: 2350,
        },
      ],
      meta: { limit, q: q || null, sort },
    };
  },
  async getCityBySlug() {
    throw new AppError("City not found", { status: 404, code: "NOT_FOUND" });
  },
  async getCityDetails() {
    return { city: null, stats: null, metrics: null, livability: null, reviews: [] };
  },
  async warmCityListCache() {},
});

setMock("src/services/reviewService.js", {
  async upsertMyReviewForCity({ cityId, userId, ratings, comment }) {
    return {
      created: true,
      reviewId: "review-123",
      review: {
        cityId,
        userId,
        ratings,
        comment,
        createdAt: fixedTs(),
        updatedAt: fixedTs(),
      },
    };
  },
  async getMyReviewForCity() {
    return { reviewId: "review-123", review: null };
  },
  async deleteMyReviewForCity() {
    return { deleted: true };
  },
  async listReviewsForCity() {
    return [];
  },
  async getReviewByIdForCity() {
    return null;
  },
});

setMock("src/services/meService.js", {
  async upsertMeFromAuthClaims(claims) {
    return { sub: claims?.sub || "dev-user", created: false, user: {} };
  },
  async listMyReviews() {
    return [];
  },
  async deleteAccount() {
    return { deleted: true };
  },
});

const suspension = require("../src/services/admin/suspension");
suspension._setForTest(["dev-user-suspended"]);

const app = require("../src/app");

let server;
let baseUrl;

test.before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

test.after(async () => {
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
});

async function requestJson(urlPath, { method = "GET", headers = {}, body } = {}) {
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      "Origin": "http://localhost:5173",
      ...headers,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const payload = await response.json();
  return { response, payload };
}

test("GET /health returns API status", async () => {
  const { response, payload } = await requestJson("/health");
  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.service, "city-insight-api");
});

test("POST /api/auth/login requires csrf-lite header", async () => {
  const { response, payload } = await requestJson("/api/auth/login", {
    method: "POST",
    body: {},
  });
  assert.equal(response.status, 403);
  assert.equal(payload.error.code, "CSRF");
});

test("GET /api/cities returns list payload", async () => {
  const { response, payload } = await requestJson(
    "/api/cities?limit=5&sort=name_asc",
  );
  assert.equal(response.status, 200);
  assert.equal(Array.isArray(payload.cities), true);
  assert.equal(payload.cities.length, 1);
  assert.equal(payload.cities[0].slug, "san-francisco-ca");
});

test("GET /api/cities/climate/monthly returns 12 months per city, with no database read", async () => {
  const { response, payload } = await requestJson("/api/cities/climate/monthly");
  assert.equal(response.status, 200);
  const slo = payload.cities["san-luis-obispo-ca"];
  assert.equal(slo.length, 12);
  assert.equal(slo[0].length, 3);
  assert.match(response.headers.get("cache-control") ?? "", /public/);
});

test("POST /api/cities/:slug/reviews rejects invalid review body", async () => {
  const { response, payload } = await requestJson(
    "/api/cities/san-francisco-ca/reviews",
    {
      method: "POST",
      headers: { "x-dev-user": "dev-user-1" },
      body: {
        ratings: {
          safety: 0,
          affordability: 11,
          walkability: 5,
          cleanliness: 5,
          overall: 5,
        },
        comment: "bad ratings",
      },
    },
  );

  assert.equal(response.status, 400);
  assert.equal(payload.error.code, "VALIDATION_ERROR");
});

test("POST /api/cities/:slug/reviews accepts valid body", async () => {
  const { response, payload } = await requestJson(
    "/api/cities/san-francisco-ca/reviews",
    {
      method: "POST",
      headers: { "x-dev-user": "dev-user-2" },
      body: {
        ratings: {
          safety: 7,
          affordability: 4,
          walkability: 5,
          cleanliness: 6,
          overall: 6,
        },
        comment: "Great city with tradeoffs.",
      },
    },
  );

  assert.equal(response.status, 201);
  assert.equal(payload.ok, true);
  assert.equal(payload.created, true);
  assert.equal(payload.review.cityId, "san-francisco-ca");
  assert.equal(payload.review.userId, "dev-user-2");
});

test("POST /api/cities/:slug/reviews returns 403 for a suspended user", async () => {
  const { response, payload } = await requestJson("/api/cities/san-francisco-ca/reviews", {
    method: "POST",
    headers: { "x-dev-user": "dev-user-suspended" },
    body: { ratings: { safety: 7, affordability: 4, walkability: 5, cleanliness: 6, overall: 6 } },
  });
  assert.equal(response.status, 403);
  assert.equal(payload.error.code, "ACCOUNT_SUSPENDED");
  assert.ok(payload.error.requestId, "error carries the request id");
});

test("GET /api/cities/:slug returns 404 for unknown city", async () => {
  const { response, payload } = await requestJson("/api/cities/nonexistent-city-ca");
  assert.equal(response.status, 404);
  assert.equal(payload.error.code, "NOT_FOUND");
});

test("DELETE /api/cities/:slug/reviews/me deletes review with dev auth", async () => {
  const { response, payload } = await requestJson(
    "/api/cities/san-francisco-ca/reviews/me",
    {
      method: "DELETE",
      headers: { "x-dev-user": "dev-user-3" },
    },
  );
  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.deleted, true);
});

test("GET /api/cities/:slug/reviews requires no auth and returns list shape", async () => {
  const { response, payload } = await requestJson(
    "/api/cities/san-francisco-ca/reviews",
  );
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(payload.reviews));
  assert.ok("pageSize" in payload);
  assert.ok("nextCursor" in payload);
});

test("DELETE /api/me deletes account with dev auth", async () => {
  const { response, payload } = await requestJson("/api/me", {
    method: "DELETE",
    headers: { "x-dev-user": "dev-user-delete" },
  });
  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.deleted, true);
});

test("DELETE /api/me requires auth — no header returns 401", async () => {
  // CSRF header sent so this reaches the session check (dev bypass falls back to it without x-dev-user).
  const { response } = await requestJson("/api/me", { method: "DELETE", headers: { "X-Requested-With": "XMLHttpRequest" } });
  assert.equal(response.status, 401);
});

test("POST /api/cities/:slug/reviews with no auth returns 401", async () => {
  // No x-dev-user and no session cookie: rejected with 401.
  const { response } = await requestJson(
    "/api/cities/san-francisco-ca/reviews",
    {
      method: "POST",
      headers: { "X-Requested-With": "XMLHttpRequest" },
      body: {
        ratings: { safety: 7, affordability: 4, walkability: 5, cleanliness: 6, overall: 6 },
      },
    },
  );
  assert.equal(response.status, 401);
});

test("POST /api/auth/logout without X-Requested-With returns 403", async () => {
  // The auth routes enforce CSRF-lite independent of DEV_AUTH_BYPASS.
  // A state-changing request missing X-Requested-With must be blocked with 403.
  const { response, payload } = await requestJson("/api/auth/logout", {
    method: "POST",
    body: {},
  });
  assert.equal(response.status, 403);
  assert.equal(payload.error.code, "CSRF");
});

test("GET /api/health is reachable through the /api prefix and never cached", async () => {
  const { response, payload } = await requestJson("/api/health");
  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(typeof payload.uptimeS, "number");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("public city data may be shared by Vercel's CDN; per-viewer and error responses may not", async () => {
  const details = await requestJson("/api/cities/san-francisco-ca/details");
  assert.equal(details.response.status, 200);
  assert.match(details.response.headers.get("vercel-cdn-cache-control") ?? "", /max-age=\d+/);
  assert.equal(details.response.headers.get("set-cookie"), null);

  // Includes the signed-in viewer's own reactions, so never shared.
  const reviews = await requestJson("/api/cities/san-francisco-ca/reviews");
  assert.equal(reviews.response.headers.get("vercel-cdn-cache-control"), null);

  const missing = await requestJson("/api/cities/x/summary");
  assert.equal(missing.response.status, 404);
  assert.equal(missing.response.headers.get("vercel-cdn-cache-control"), null);
});

test("malformed city slugs 404 before reaching services", async () => {
  for (const slug of ["x", "a".repeat(60), "bad_slug!"]) {
    const { response, payload } = await requestJson(`/api/cities/${encodeURIComponent(slug)}/summary`);
    assert.equal(response.status, 404, slug);
    assert.equal(payload.error.code, "NOT_FOUND");
  }
});

test("city slugs are normalized to lowercase", async () => {
  const { response, payload } = await requestJson("/api/cities/SAN-FRANCISCO-CA/reviews");
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(payload.reviews));
});

test("unknown /api routes return the JSON 404 shape", async () => {
  const { response, payload } = await requestJson("/api/nope");
  assert.equal(response.status, 404);
  assert.equal(payload.error.code, "NOT_FOUND");
});

test("disallowed origins get a 403 CORS error", async () => {
  const { response, payload } = await requestJson("/api/cities", {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(response.status, 403);
  assert.equal(payload.error.code, "CORS");
});

test("POST /api/client-errors: CSRF header required, 400 without a message, 204 otherwise", async () => {
  const body = { message: "boom", page: "/cities/x" };
  const noHeader = await fetch(`${baseUrl}/api/client-errors`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(noHeader.status, 403);

  const bad = await requestJson("/api/client-errors", { method: "POST", headers: { "X-Requested-With": "XMLHttpRequest" }, body: {} });
  assert.equal(bad.response.status, 400);

  const ok = await fetch(`${baseUrl}/api/client-errors`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
    body: JSON.stringify(body),
  });
  assert.equal(ok.status, 204);
});
