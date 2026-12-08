// ─── Intent detection ─────────────────────────────────────────────────────────
// Before entering the agentic loop we try to identify ranking intent so the
// correct tool can be pre-executed. This guarantees the model receives
// objectively correct data instead of guessing city names itself.
// Pure functions — no I/O — so they are unit-tested directly.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Maps a natural-language query to one of the rankCities metric names, or
 * returns null if the query does not appear to be a ranking question.
 */
function detectRankingMetric(query) {
  const lowerQuery = String(query).toLowerCase();

  const containsRankingWord = /\b(best|worst|safest|most|highest|lowest|top|least)\b/.test(lowerQuery);
  if (!containsRankingWord) return null;

  if (/\blivab(ility|le)?\b/.test(lowerQuery))                                       return "livabilityScore";
  if (/\b(safe(ty|st)?|unsafe|crime)\b/.test(lowerQuery))                            return "safetyScore";
  if (/\b(afford(able|ability)?|cheap(est)?|rent|expensive|cost)\b/.test(lowerQuery)) return "affordability";
  if (/\b(review(s|ed|count)?|most rated|most ratings)\b/.test(lowerQuery))          return "reviewCount";
  if (/\bwalk(able|ability)\b/.test(lowerQuery))                                     return "walkabilityAvg";
  if (/\bclean(est|liness)?\b/.test(lowerQuery))                                     return "cleanlinessAvg";
  if (/\b(overall|highest.rated|top.rated)\b/.test(lowerQuery))                      return "overallAvg";

  return null;
}

/**
 * Returns "asc" when the query asks for the bad end of a ranking, "desc" for the good end.
 *
 * Most metrics read best/most/highest as the good end. Two need their own reading,
 * because their words point the other way: for rent, "lowest rent" and "cheapest" are
 * the good end and "most expensive" the bad; for safety, "lowest crime" is the good end
 * and "most crime" / "dangerous" the bad.
 */
function detectRankingOrder(query, metric = null) {
  const q = String(query).toLowerCase();

  if (metric === "affordability") {
    return /\b(most|more|highest|high)\s+(expensive|costly|pricey|rent)\b|\b(priciest|costliest)\b|\b(least|less|worst|lowest)\s+affordab/.test(q)
      ? "asc"
      : "desc";
  }
  if (metric === "safetyScore") {
    if (/\b(lowest|least|less|low|fewest)\s+crime\b/.test(q)) return "desc";
    return /\b(unsafe|dangerous|most crime|highest crime|more crime|least safe|worst)\b/.test(q) ? "asc" : "desc";
  }
  return /\b(worst|least|lowest|bottom)\b/.test(q) ? "asc" : "desc";
}

/**
 * True when the query names one of our cities ("Is Fresno the safest?").
 * Such questions are about that city, not a ranked list, so they skip the
 * ranking shortcut and go to the model with tools.
 */
function mentionsKnownCity(query, rows = []) {
  const q = ` ${String(query).toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ")} `;
  return rows.some((row) => {
    const name = String(row?.name || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
    return name.length > 2 && q.includes(` ${name} `);
  });
}

// Full state name → two-letter USPS abbreviation.
const STATE_NAMES = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
  colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS",
  missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV",
  "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK",
  oregon: "OR", pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC",
  "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT",
  vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV",
  wisconsin: "WI", wyoming: "WY",
};

const STATE_ABBREVIATIONS = new Set(Object.values(STATE_NAMES));

/**
 * Returns a two-letter state abbreviation if the query clearly mentions a US
 * state, otherwise null.
 *
 * Full state names (e.g. "california") are matched unconditionally.
 * Bare two-letter uppercase tokens are only matched with explicit state
 * context — "in/from/of TX", "TX cities/state", or ", TX" — to avoid false
 * positives on abbreviations like "AI", "UI", or "ID".
 */
function detectStateFilter(query) {
  const text = String(query);
  const lowerQuery = text.toLowerCase();

  for (const [stateName, abbreviation] of Object.entries(STATE_NAMES)) {
    if (lowerQuery.includes(stateName)) return abbreviation;
  }

  const abbrevWithContext = text.match(
    /(?:(?:in|from|of)\s+([A-Z]{2})\b|\b([A-Z]{2})\s+(?:cities|state)\b|,\s*([A-Z]{2})\b)/,
  );
  if (abbrevWithContext) {
    const token = abbrevWithContext[1] ?? abbrevWithContext[2] ?? abbrevWithContext[3];
    if (STATE_ABBREVIATIONS.has(token)) return token;
  }

  return null;
}

module.exports = { detectRankingMetric, detectRankingOrder, detectStateFilter, mentionsKnownCity, STATE_NAMES };
