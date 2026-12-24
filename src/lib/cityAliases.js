/**
 * Short names people type for cities: "SLO", "SF", "Sacto". Used by city search and by
 * Ask, so "is SLO walkable?" finds San Luis Obispo.
 *
 * Two kinds:
 *  - generated, for every city whose name has two or more words: its initials
 *    ("Santa Monica" -> "sm") and the name run together ("santamonica");
 *  - NICKNAMES below, written by hand.
 *
 * An alias may name several cities ("sm": Santa Monica, San Mateo, Santa Maria and
 * San Marcos). Search returns all of them; Ask picks from context or asks.
 * Aliases are stored normalized (see normalizeQuery in citySearch.js): lowercase,
 * no periods, single spaces. Every slug here must be a city we cover (a test checks).
 */
const NICKNAMES = {
  "los-angeles-ca": ["la", "city of angels"],
  "san-francisco-ca": ["sf", "frisco", "san fran"],
  "san-diego-ca": ["sd"],
  "san-jose-ca": ["sj"],
  "sacramento-ca": ["sac", "sacto", "sactown", "sac town"],
  "san-luis-obispo-ca": ["slo", "slo town", "slotown"],
  "san-bernardino-ca": ["berdoo", "san berdoo"],
  "oakland-ca": ["oaktown", "the town"],
  "long-beach-ca": ["lb", "lbc"],
  "huntington-beach-ca": ["hb", "surf city"],
  "newport-beach-ca": ["newport"],
  "rancho-cucamonga-ca": ["rancho"],
  "thousand-oaks-ca": ["to"],
  "south-san-francisco-ca": ["ssf", "south city"],
  "west-sacramento-ca": ["west sac"],
  "santa-clarita-ca": ["scv"],
  "simi-valley-ca": ["simi"],
  "moreno-valley-ca": ["moval", "mo val"],
  "jurupa-valley-ca": ["jurupa"],
  "daly-city-ca": ["daly"],
  "ventura-ca": ["san buenaventura"],
  "mission-viejo-ca": ["viejo"],
};

/** Lowercase words of a city name, punctuation dropped. */
function nameWords(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\./g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** Generated aliases for one city name: initials and the run-together name, for 2+ words. */
function generatedAliases(name) {
  const words = nameWords(name);
  if (words.length < 2) return [];
  return [words.map((w) => w[0]).join(""), words.join("")];
}

/** Every alias for a city (normalized, de-duplicated), not including its own name. */
function aliasesFor(slug, name) {
  const own = nameWords(name).join(" ");
  const all = [...generatedAliases(name), ...(NICKNAMES[slug] ?? [])];
  return [...new Set(all)].filter((a) => a && a !== own);
}

module.exports = { NICKNAMES, aliasesFor, generatedAliases };
