/** City slugs look like "san-luis-obispo-ca": lowercase letters, digits and dashes. */
const SLUG_RE = /^[a-z0-9-]{3,50}$/;

/** Trims and lowercases a raw slug / city id for consistent Firestore doc lookups. */
function normalizeSlug(raw) {
  return String(raw ?? "").trim().toLowerCase();
}

/** Returns true when `slug` (already normalized) is a well-formed city slug. */
function isValidSlug(slug) {
  return SLUG_RE.test(slug);
}

// Census NAME values that don't match the city's common name.
// Key: normalized Census place name (lowercase, no state suffix), Value: slug city name segment
const CENSUS_NAME_OVERRIDES = {
  "san buenaventura (ventura)": "ventura",
};

/**
 * Converts a Census "NAME" field and 2-letter state abbreviation into a slug.
 * Strips the place type suffix (city, town, village, CDP) and state name.
 * Example: ("Portland city, Oregon", "OR") -> "portland-or"
 * @param {string} name - Census NAME field value
 * @param {string} stateAbbr - 2-letter state abbreviation, e.g. "OR"
 * @returns {string}
 */
function censusNameToStateSlug(name, stateAbbr) {
  const abbr = String(stateAbbr).trim().toLowerCase();
  const withoutSuffix = String(name)
    .trim()
    .replace(/\s+(city|town|village|CDP)\s*,\s*[^,]+$/i, "")
    .replace(/\s*,\s*[^,]+$/, ""); // strip ", StateName"

  const normalized = withoutSuffix.toLowerCase();
  const cityName = CENSUS_NAME_OVERRIDES[normalized] ?? normalized.replace(/\s+/g, "-");
  return cityName + "-" + abbr;
}

module.exports = { SLUG_RE, normalizeSlug, isValidSlug, censusNameToStateSlug };
