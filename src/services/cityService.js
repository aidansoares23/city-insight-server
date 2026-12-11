const { db, admin } = require("../config/firebase");
const { computeAveragesFromStats } = require("./cityStats");
const { getCityMetrics } = require("./cityMetrics");
const { tsToIso, buildNextCursorFromDoc } = require("../lib/firestore");
const { parseLimit, toNumOrNull } = require("../lib/numbers");
const { notFound } = require("../lib/errors");
const { normalizeSlug: normalizeId } = require("../lib/slugs");
const { createTtlCache } = require("../lib/ttlCache");
const { loadCityRows } = require("./cityIndex");

/**
 * Descending comparator that sorts `null` values to the end.
 * Ensures cities with no data for a metric don't crowd the top of sorted lists.
 */
function cmpNullLastDesc(a, b) {
  const aNum = toNumOrNull(a);
  const bNum = toNumOrNull(b);
  if (aNum == null && bNum == null) return 0;
  if (aNum == null) return 1;
  if (bNum == null) return -1;
  return bNum - aNum;
}

/** Ascending comparator that sorts `null` values to the end. */
function cmpNullLastAsc(a, b) {
  const aNum = toNumOrNull(a);
  const bNum = toNumOrNull(b);
  if (aNum == null && bNum == null) return 0;
  if (aNum == null) return 1;
  if (bNum == null) return -1;
  return aNum - bNum;
}

// ---------------------------------------------------------------------------
// Caches (per-process, in-memory — see lib/ttlCache.js)
//
// cityRows:    list rows for every city, read from the city index (one document,
//              see cityIndex.js), warmed on startup and shared by the list,
//              and AI tools.
// details:     per-city detail payloads; invalidated on every review write.
// attractions: per-city things-to-do; only changes during the weekly sync
//              (which runs as a separate CLI process, so it expires by TTL).
//
// TTLs are long on purpose: production runs on Firestore's free tier (50k reads a
// day), and a 15-minute list TTL alone could spend ~30k of that. Everything the
// server itself changes (reviews, admin tools, livability refresh) invalidates these
// caches at once; only the weekly CLI pipeline waits for the TTL.
// ---------------------------------------------------------------------------
const ALL_ROWS_KEY = "all";
const HOUR_MS = 60 * 60 * 1000;
const cityRowsCache = createTtlCache({ ttlMs: 6 * HOUR_MS });
const cityDetailsCache = createTtlCache({ ttlMs: HOUR_MS, maxEntries: 500 });
const cityAttractionsCache = createTtlCache({ ttlMs: 24 * HOUR_MS, maxEntries: 500 });

/** Clears the city list cache. Call after any write that changes city data. */
function invalidateCityListCache() {
  cityRowsCache.clear();
}

/** Clears one city's cached things-to-do. Call after an admin attractions refresh. */
function invalidateCityAttractionsCache(slug) {
  cityAttractionsCache.delete(normalizeId(slug));
}

/** Clears the city details cache for a specific city. Call after any review write. */
function invalidateCityDetailsCache(cityId) {
  if (cityId) cityDetailsCache.delete(normalizeId(cityId));
}

/** Warms the city list cache (e.g. on server startup). No-op if already fresh. */
async function warmCityListCache() {
  await fetchAllCityRows();
}

/** Throws the standard 404 for a missing city. */
function cityNotFound() {
  return notFound("City not found");
}

/**
 * Returns merged rows for all cities from the cache, loading them on a miss.
 * Concurrent misses share one Firestore read. Callers must not mutate the array.
 */
function fetchAllCityRows() {
  return cityRowsCache.getOrLoad(ALL_ROWS_KEY, loadCityRows);
}

/**
 * Returns a filtered, sorted, and paginated list of cities with stats and metrics.
 * Uses an in-memory cache to avoid re-fetching all Firestore data on every request.
 * @param {object} [options]
 * @param {number|string} [options.limit=50] - max results (the client asks for 200 to get every city)
 * @param {string} [options.q] - search string matched against name, state, and slug
 * @param {string} [options.sort="name_asc"] - sort key: `name_asc`, `livability_desc`, `safety_desc`, `rent_asc`, `rent_desc`, `reviews_desc`
 * @returns {Promise<{ cities: object[], meta: object }>}
 */
async function listCities({ limit, q, sort } = {}) {
  const safeLimit = parseLimit(limit, { def: 50, max: 500 });
  const search = String(q || "")
    .trim()
    .toLowerCase();
  const sortKey = String(sort || "name_asc")
    .trim()
    .toLowerCase();

  // Pull from cache (or Firestore on cache miss) — search/sort/limit applied in memory
  let cities = await fetchAllCityRows();

  if (search) {
    cities = cities.filter((city) => {
      const searchTarget =
        `${city.name || ""} ${city.state || ""} ${city.slug || ""}`.toLowerCase();
      return searchTarget.includes(search);
    });
  }

  // Sort on a copy so we don't mutate the cached array
  cities = [...cities];

  switch (sortKey) {
    case "livability_desc":
      cities.sort((a, b) =>
        cmpNullLastDesc(a.livabilityScore, b.livabilityScore),
      );
      break;
    case "safety_desc":
      cities.sort((a, b) => cmpNullLastDesc(a.safetyScore, b.safetyScore));
      break;
    case "rent_asc":
      cities.sort((a, b) => cmpNullLastAsc(a.medianRent, b.medianRent));
      break;
    case "rent_desc":
      cities.sort((a, b) => cmpNullLastDesc(a.medianRent, b.medianRent));
      break;
    case "reviews_desc":
      cities.sort((a, b) => cmpNullLastDesc(a.reviewCount, b.reviewCount));
      break;
    case "name_asc":
    default:
      cities.sort((a, b) =>
        String(a.name || "").localeCompare(String(b.name || "")),
      );
      break;
  }

  cities = cities.slice(0, safeLimit);

  return {
    cities,
    meta: { limit: safeLimit, q: search || null, sort: sortKey },
  };
}

/**
 * Fetches a single city document by slug; throws a 404 `AppError` if not found.
 * @param {string} slug
 * @returns {Promise<{ id: string, data: object }>}
 */
async function getCityBySlug(slug) {
  const cityId = normalizeId(slug);
  const snap = await db.collection("cities").doc(cityId).get();
  if (!snap.exists) throw cityNotFound();
  return { id: snap.id, data: snap.data() || {} };
}

/**
 * Returns full city detail: city fields, computed rating averages, external metrics,
 * livability score, and the most recent 10 reviews with a pagination cursor.
 * Throws a 404 `AppError` if the city does not exist.
 * @param {string} slug
 * @returns {Promise<{ city: object, stats: object, metrics: object, livability: object, reviews: object[], reviewsPage: object }>}
 */
async function getCityDetails(slug) {
  const cityId = normalizeId(slug);
  return cityDetailsCache.getOrLoad(cityId, () => loadCityDetails(cityId));
}

async function loadCityDetails(cityId) {
  const citySnap = await db.collection("cities").doc(cityId).get();
  if (!citySnap.exists) throw cityNotFound();

  const pageSize = 10;
  const [statsSnap, metrics, reviewsSnap] = await Promise.all([
    db.collection("city_stats").doc(cityId).get(),
    getCityMetrics(cityId),
    db
      .collection("reviews")
      .where("cityId", "==", cityId)
      .orderBy("createdAt", "desc")
      .orderBy(admin.firestore.FieldPath.documentId(), "desc")
      .limit(pageSize)
      .get(),
  ]);

  const statsDoc = statsSnap.exists
    ? statsSnap.data() || {}
    : {
        cityId,
        count: 0,
        sums: {},
        livability: { score: null, version: "uncomputed" },
      };

  const stats = computeAveragesFromStats(statsDoc);

  const livability =
    statsDoc?.livability && typeof statsDoc.livability === "object"
      ? statsDoc.livability
      : { score: null, version: "uncomputed" };

  const previewLen = 160;
  const reviews = reviewsSnap.docs.map((doc) => {
    const data = doc.data() || {};
    const comment = typeof data.comment === "string" ? data.comment : "";

    return {
      ratings: {
        overall: data?.ratings?.overall ?? null,
        safety: data?.ratings?.safety ?? null,
        affordability: data?.ratings?.affordability ?? null,
        walkability: data?.ratings?.walkability ?? null,
        cleanliness: data?.ratings?.cleanliness ?? null,
      },
      commentPreview: comment
        ? comment.slice(0, previewLen) +
          (comment.length > previewLen ? "…" : "")
        : null,
      createdAt: tsToIso(data.createdAt),
    };
  });

  const nextCursor = reviewsSnap.docs.length
    ? buildNextCursorFromDoc(reviewsSnap.docs[reviewsSnap.docs.length - 1])
    : null;

  const cityData = citySnap.data() || {};
  const city = {
    id: citySnap.id,
    slug: cityData.slug ?? citySnap.id,
    name: cityData.name ?? null,
    state: cityData.state ?? null,
    lat: cityData.lat ?? null,
    lng: cityData.lng ?? null,
    tagline: cityData.tagline ?? null,
    description: cityData.description ?? null,
    highlights: Array.isArray(cityData.highlights) ? cityData.highlights : [],
    createdAt: tsToIso(cityData.createdAt),
    updatedAt: tsToIso(cityData.updatedAt),
  };

  return {
    city,
    stats,
    metrics,
    livability,
    reviews,
    reviewsPage: { pageSize, nextCursor },
  };
}

const EMPTY_CATEGORIES = { attractions: [], restaurants: [], outdoors: [], nightlife: [] };

/**
 * Returns cached "things to do" attractions for a city from `city_attractions`.
 * Cached for 10 minutes since attractions only change during the weekly sync.
 * Returns empty category arrays gracefully if no sync has been run yet.
 * Throws a 404 `AppError` if the city itself does not exist.
 * @param {string} slug
 * @returns {Promise<{ cityId: string, categories: object, syncedAtIso: string|null, source: string|null }>}
 */
async function getCityAttractions(slug) {
  const cityId = normalizeId(slug);
  return cityAttractionsCache.getOrLoad(cityId, () => loadCityAttractions(cityId));
}

async function loadCityAttractions(cityId) {
  const [citySnap, attractionsSnap] = await Promise.all([
    db.collection("cities").doc(cityId).get(),
    db.collection("city_attractions").doc(cityId).get(),
  ]);

  if (!citySnap.exists) throw cityNotFound();

  const data = attractionsSnap.exists ? attractionsSnap.data() || {} : {};
  return {
    cityId,
    categories: data.categories ?? EMPTY_CATEGORIES,
    syncedAtIso: data.syncedAtIso ?? null,
    source: data.source ?? null,
  };
}

module.exports = {
  listCities,
  getCityBySlug,
  getCityDetails,
  getCityAttractions,
  fetchAllCityRows,
  invalidateCityListCache,
  invalidateCityDetailsCache,
  invalidateCityAttractionsCache,
  warmCityListCache,
};
