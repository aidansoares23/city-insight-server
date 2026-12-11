const { getLivabilityNorms } = require("../services/livabilityRefresh");
const { setPublicCache } = require("../lib/cacheHeaders");

/** GET /api/livability/norms: the ranges every livability score is measured against. */
async function getNorms(req, res) {
  const norms = await getLivabilityNorms();
  setPublicCache(res, "long");
  res.json({ norms });
}

module.exports = { getNorms };
