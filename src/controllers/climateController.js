const climate = require("../scripts/data/cityClimate.json");
const { setPublicCache } = require("../lib/cacheHeaders");

/** Built once: `{ [cityId]: [[high, low, rainyDays] × 12] }` from the NOAA fixture. */
const MONTHLY = Object.fromEntries(
  Object.entries(climate.cities ?? {})
    .filter(([, c]) => Array.isArray(c.months) && c.months.length === 12)
    .map(([cityId, c]) => [cityId, c.months]),
);

/**
 * GET /api/cities/climate/monthly: typical weather by month for every city, from a
 * committed file (no database read). Changes only when the fixture is rebuilt.
 */
function getMonthlyClimate(req, res) {
  setPublicCache(res, "long");
  res.json({ source: climate.meta?.source ?? null, period: climate.meta?.period ?? null, cities: MONTHLY });
}

module.exports = { getMonthlyClimate };
