/**
 * Ask's tools beyond the city profile: what locals have answered, things to do, weather
 * by month, and drive times. Cities are resolved from the cached list rows (names,
 * slugs and aliases), so resolving costs no Firestore read.
 */
const { fetchAllCityRows, getCityDetails, getCityAttractions } = require("../cityService");
const { listQuestions } = require("../questionService");
const { timesFrom } = require("../driveTimeService");
const { searchCities } = require("../../lib/citySearch");
const climate = require("../../scripts/data/cityClimate.json");

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MAX_QA = 8;
const MAX_ANSWER_CHARS = 400;
const ATTRACTION_CATEGORIES = ["attractions", "restaurants", "outdoors", "nightlife"];

/**
 * One city from what was typed: `{ row }`, or `{ error }` with `found: false` (and
 * the candidates when an alias names several cities).
 */
async function resolveCity(name) {
  const rows = await fetchAllCityRows();
  const matches = searchCities(rows, String(name ?? "").slice(0, 100));
  if (matches.length === 0) return { error: { found: false, message: `No city found matching "${name}".` } };
  const best = matches.filter((m) => m.score === matches[0].score);
  if (best.length > 1 && best.every((m) => m.matchedAlias)) {
    return {
      error: {
        found: false,
        ambiguous: true,
        candidates: best.map((m) => `${m.row.name}, ${m.row.state}`),
        message: `"${name}" could mean ${best.map((m) => m.row.name).join(", ")}.`,
      },
    };
  }
  return { row: best[0].row, rows };
}

const cityRef = (row) => ({ slug: row.id, name: row.name, state: row.state });

const clip = (text, max) => {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/**
 * What locals have said beyond ratings: answered Ask-a-local questions (newest first,
 * up to 8) and the tags reviewers pick most. Public text, untrusted.
 */
async function getLocalKnowledge(name) {
  const { row, error } = await resolveCity(name);
  if (error) return error;
  const [questions, details] = await Promise.all([
    listQuestions(row.id),
    getCityDetails(row.id).catch(() => null),
  ]);
  const answered = questions
    .filter((q) => q.answers.length > 0)
    .slice(0, MAX_QA)
    .map((q) => ({
      question: clip(q.text, 300),
      answers: q.answers.slice(-3).map((a) => ({ text: clip(a.text, MAX_ANSWER_CHARS), from: a.connection })),
    }));
  return {
    found: true,
    city: cityRef(row),
    answeredQuestions: answered,
    openQuestions: questions.length - questions.filter((q) => q.answers.length > 0).length,
    topTags: details?.stats?.topTags ?? [],
    reviewCount: row.reviewCount ?? 0,
  };
}

/** Places to go from the weekly OpenStreetMap sync: up to 5 per category, or one category. */
async function getThingsToDo(name, category) {
  const { row, error } = await resolveCity(name);
  if (error) return error;
  const data = await getCityAttractions(row.id);
  const wanted = ATTRACTION_CATEGORIES.includes(category) ? [category] : ATTRACTION_CATEGORIES;
  const categories = Object.fromEntries(
    wanted.map((key) => [
      key,
      (data.categories?.[key] ?? []).slice(0, 5).map((p) => ({
        name: p.name,
        kind: p.categories?.[0] ?? null,
        address: p.address ?? null,
      })),
    ]),
  );
  return { found: true, city: cityRef(row), categories, source: data.source ?? "OpenStreetMap" };
}

/** Typical weather by month (NOAA 1991–2020 normals): high, low, rainy days. One month or all twelve. */
async function getWeatherByMonth(name, month) {
  const { row, error } = await resolveCity(name);
  if (error) return error;
  const months = climate.cities?.[row.id]?.months;
  if (!Array.isArray(months) || months.length !== 12) {
    return { found: true, city: cityRef(row), months: [], message: "No monthly weather for this city." };
  }
  const index = Number.isInteger(month) && month >= 1 && month <= 12 ? month - 1 : null;
  const pick = index == null ? months.map((m, i) => [i, m]) : [[index, months[index]]];
  return {
    found: true,
    city: cityRef(row),
    period: climate.meta?.period ?? "1991–2020",
    months: pick.map(([i, [highF, lowF, rainyDays]]) => ({ month: MONTHS[i], highF, lowF, rainyDays })),
  };
}

/** Driving minutes and miles from one city to up to 6 others (OSRM; `estimated` when it fell back). */
async function driveTimes(from, to) {
  const origin = await resolveCity(from);
  if (origin.error) return { ...origin.error, which: "from" };
  const names = (Array.isArray(to) ? to : [to]).filter(Boolean).slice(0, 6);
  const { times, estimated } = await timesFrom(origin.row, origin.rows);
  const results = [];
  for (const n of names) {
    const dest = await resolveCity(n);
    if (dest.error) {
      results.push({ query: n, ...dest.error });
    } else if (dest.row.id === origin.row.id) {
      results.push({ ...cityRef(dest.row), minutes: 0, miles: 0 });
    } else {
      const t = times[dest.row.id];
      results.push(t ? { ...cityRef(dest.row), ...t } : { ...cityRef(dest.row), minutes: null, miles: null });
    }
  }
  return {
    found: true,
    from: cityRef(origin.row),
    estimated,
    note: estimated
      ? "Estimated from straight-line distance; the routing service was unavailable."
      : "Typical driving time without traffic (OpenStreetMap routing); rush hour can add a lot.",
    to: results,
  };
}

module.exports = { resolveCity, getLocalKnowledge, getThingsToDo, getWeatherByMonth, driveTimes };
