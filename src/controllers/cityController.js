const { withIsoTimestamps } = require("../lib/firestore");
const cityService = require("../services/cityService");
const { getOrGenerateSummary } = require("../services/aiSummaryService");
const { setPublicCache } = require("../lib/cacheHeaders");


/** GET /api/cities — filtered, sorted list; accepts `limit`, `q` (search) and `sort`. */
async function listCities(req, res) {
  const result = await cityService.listCities({
    limit: req.query.limit,
    q: req.query.q,
    sort: req.query.sort,
  });
  setPublicCache(res, "short");
  res.json(result);
}

/** GET /api/cities/:slug — the raw city document with ISO timestamps; 404 if missing. */
async function getCityBySlug(req, res) {
  const cityDoc = await cityService.getCityBySlug(req.params.slug);
  setPublicCache(res, "short");
  res.json({ city: withIsoTimestamps({ id: cityDoc.id, ...cityDoc.data }) });
}

/** GET /api/cities/:slug/details — stats, metrics and livability. */
async function getCityDetails(req, res) {
  const result = await cityService.getCityDetails(req.params.slug);
  setPublicCache(res, "short");
  res.json(result);
}

/** GET /api/cities/:slug/attractions — things to do, bucketed by category. */
async function getCityAttractions(req, res) {
  const result = await cityService.getCityAttractions(req.params.slug);
  setPublicCache(res, "long");
  res.json(result);
}

/** GET /api/cities/:slug/summary — cached AI snapshot, regenerated when stale. */
async function getCitySummary(req, res) {
  const result = await getOrGenerateSummary(req.params.slug);
  // An empty answer may fill in soon (AI back on, or a retry works): don't keep it long.
  setPublicCache(res, result.summary ? "long" : "short");
  res.json(result);
}

module.exports = {
  listCities,
  getCityBySlug,
  getCityDetails,
  getCityAttractions,
  getCitySummary,
};
