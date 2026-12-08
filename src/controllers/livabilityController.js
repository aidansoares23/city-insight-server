const { getLivabilityNorms } = require("../services/livabilityRefresh");

/** GET /api/livability/norms: the ranges every livability score is measured against. */
async function getNorms(req, res) {
  const norms = await getLivabilityNorms();
  res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
  res.json({ norms });
}

module.exports = { getNorms };
