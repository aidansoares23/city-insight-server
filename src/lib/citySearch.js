/**
 * One way to find cities from what someone typed, for site search (GET /api/cities?q=)
 * and Ask's city lookup: names, slugs and aliases ("SLO", "S.L.O.", "sm").
 * The client's matchCities (src/lib/browse.js) follows the same order.
 */

/** Lowercase, periods dropped ("L.A." -> "la"), other punctuation as spaces, trailing ", CA" removed. */
function normalizeQuery(raw) {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/\./g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+(ca|california)$/, "")
    .trim();
}

// Exact slug, exact name or alias, name starts with it, a name word starts with it, contains it.
const SCORE = { slug: 5, exact: 4, prefix: 3, wordPrefix: 2, contains: 1 };

/** How well `row` matches the normalized query `q`, and which alias matched; null for no match. */
function scoreRow(row, q) {
  const name = normalizeQuery(row.name);
  const slug = String(row.id ?? row.slug ?? "");
  if (slug === q.replace(/ /g, "-") || slug === `${q.replace(/ /g, "-")}-ca`) return { score: SCORE.slug };
  if (name === q) return { score: SCORE.exact };
  const alias = (row.aliases ?? []).find((a) => a === q);
  if (alias) return { score: SCORE.exact, matchedAlias: alias };
  if (name.startsWith(q)) return { score: SCORE.prefix };
  if (name.split(" ").some((w) => w.startsWith(q))) return { score: SCORE.wordPrefix };
  if (q.length >= 3 && (name.includes(q) || slug.includes(q.replace(/ /g, "-")))) return { score: SCORE.contains };
  return null;
}

/**
 * Cities matching `query`, best first (ties by name): `[{ row, score, matchedAlias? }]`.
 * An alias shared by several cities returns all of them with the same score.
 */
function searchCities(rows, query) {
  const q = normalizeQuery(query);
  if (!q) return [];
  return (rows ?? [])
    .map((row) => ({ row, ...scoreRow(row, q) }))
    .filter((m) => m.score)
    .sort((a, b) => b.score - a.score || String(a.row.name).localeCompare(String(b.row.name)));
}

// Short aliases that are also everyday words: they still work in a search box, but don't
// count as "the question names a city" when found inside a sentence.
const COMMON_WORDS = new Set(["to", "so", "me", "my", "by", "of", "on", "or", "an", "as", "at", "be", "do", "go", "he", "hi", "if", "in", "is", "it", "no", "ok", "up", "us", "we", "ca", "cv", "the town"]);

/** Whether a sentence names one of `rows` by name or by a distinctive alias (whole words only). */
function mentionsCity(sentence, rows) {
  const text = ` ${normalizeQuery(sentence)} `;
  return (rows ?? []).some((row) => {
    const name = normalizeQuery(row.name);
    if (name.length > 2 && text.includes(` ${name} `)) return true;
    return (row.aliases ?? []).some((a) => a.length >= 2 && !COMMON_WORDS.has(a) && text.includes(` ${a} `));
  });
}

module.exports = { normalizeQuery, searchCities, mentionsCity, SCORE };
