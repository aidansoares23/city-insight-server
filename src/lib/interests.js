/**
 * What people can say they like (Account > Interests). A fixed list, so the client can
 * match cities against data it already has: distances to parks, ski areas and theme
 * parks, miles to the ocean, walkability, climate normals and population.
 */
const INTEREST_KEYS = [
  "coast",
  "nationalParks",
  "skiing",
  "themeParks",
  "walkable",
  "warm",
  "mild",
  "smallTown",
  "bigCity",
];

/** The valid, distinct keys in list order; 400-worthy input returns null. */
function parseInterests(value) {
  if (!Array.isArray(value)) return null;
  if (value.some((k) => !INTEREST_KEYS.includes(k))) return null;
  return INTEREST_KEYS.filter((k) => value.includes(k));
}

module.exports = { INTEREST_KEYS, parseInterests };
