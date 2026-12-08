const { withIsoTimestamps } = require("../lib/firestore");
const cityService = require("../services/cityService");
const { getOrGenerateSummary } = require("../services/aiSummaryService");

// City data changes rarely (reviews invalidate the server cache), so let
// browsers and the Vercel edge reuse responses briefly.
const SHORT_CACHE = "public, max-age=60, stale-while-revalidate=120";
const LONG_CACHE = "public, max-age=300, stale-while-revalidate=600";

/** GET /api/cities — filtered, sorted list; accepts `limit`, `q` (search) and `sort`. */
async function listCities(req, res) {
  const result = await cityService.listCities({
    limit: req.query.limit,
    q: req.query.q,
    sort: req.query.sort,
  });
  res.set("Cache-Control", SHORT_CACHE);
  res.json(result);
}

/** GET /api/cities/:slug — the raw city document with ISO timestamps; 404 if missing. */
async function getCityBySlug(req, res) {
  const cityDoc = await cityService.getCityBySlug(req.params.slug);
  res.set("Cache-Control", SHORT_CACHE);
  res.json({ city: withIsoTimestamps({ id: cityDoc.id, ...cityDoc.data }) });
}

/** GET /api/cities/:slug/details — stats, metrics, livability and recent reviews. */
async function getCityDetails(req, res) {
  const result = await cityService.getCityDetails(req.params.slug);
  res.set("Cache-Control", SHORT_CACHE);
  res.json(result);
}

/** GET /api/cities/:slug/attractions — things to do, bucketed by category. */
async function getCityAttractions(req, res) {
  const result = await cityService.getCityAttractions(req.params.slug);
  res.set("Cache-Control", LONG_CACHE);
  res.json(result);
}

/** GET /api/cities/:slug/summary — cached AI snapshot, regenerated when stale. */
async function getCitySummary(req, res) {
  const result = await getOrGenerateSummary(req.params.slug);
  res.set("Cache-Control", LONG_CACHE);
  res.json(result);
}

/**
 * POST /api/cities/recommend — top 5 cities for a set of preference weights.
 * Body: { weights: { safety, affordability, walkability, cleanliness, environment, state?, sizePreference? } }
 * Weights are 0–10; the service normalizes them to sum to 1.
 */
async function recommendCities(req, res) {
  const raw = req.body?.weights ?? {};
  const stateFilter = raw.state ? String(raw.state).trim().toUpperCase() : null;
  const sizeFilter = raw.sizePreference ? String(raw.sizePreference).trim().toLowerCase() : null;

  const result = await cityService.recommendCities({ rawWeights: raw, stateFilter, sizeFilter });
  res.json(result);
}

module.exports = {
  listCities,
  getCityBySlug,
  getCityDetails,
  getCityAttractions,
  getCitySummary,
  recommendCities,
};
