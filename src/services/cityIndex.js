const { db } = require("../config/firebase");
const { computeAveragesFromStats } = require("./cityStats");
const { toNumOrNull } = require("../lib/numbers");

/**
 * The city index: one document (`city_index/rows`) holding the list row of every
 * city, so the city list costs 1 Firestore read instead of ~3 per city (cities +
 * city_stats + city_metrics). Production runs on the free tier (50k reads a day)
 * and the full read was ~321 reads per cache miss.
 *
 * Kept current by:
 *   - refreshCityIndexRow(cityId) after a review or admin change to one city (~4 reads)
 *   - rebuildCityIndex() after the livability refresh and after CLI data jobs
 * If the document is missing, the next list load rebuilds it.
 */
const INDEX_REF = () => db.collection("city_index").doc("rows");
const INDEX_VERSION = 3; // 2: City Match fields (walkIndex, oceanMiles, climate, county); 3: income, home value

/** A year of median rent as a share of median household income (0.32 = 32%), or null. */
function rentShareOfIncome(medianRent, medianIncome) {
  const rent = toNumOrNull(medianRent);
  const income = toNumOrNull(medianIncome);
  return rent > 0 && income > 0 ? Math.round(((rent * 12) / income) * 1000) / 1000 : null;
}

/** One list row from a city's three documents. */
function buildCityRow(id, cityDoc = {}, statsDoc = {}, metricsDoc = {}) {
  const { averages } = computeAveragesFromStats(statsDoc);
  return {
    id,
    slug: cityDoc.slug ?? id,
    name: cityDoc.name ?? null,
    state: cityDoc.state ?? null,
    lat: cityDoc.lat ?? null,
    lng: cityDoc.lng ?? null,
    reviewCount: Number(statsDoc?.count ?? 0),
    livabilityScore: statsDoc?.livability?.score ?? null,
    livabilityParts: statsDoc?.livability?.parts ?? null,
    safetyScore: metricsDoc?.safetyScore ?? null,
    medianRent: metricsDoc?.medianRent ?? null,
    aqiValue: metricsDoc?.aqiValue ?? null,
    population: toNumOrNull(metricsDoc?.population),
    // Census: household income and owner-occupied home value.
    medianIncome: toNumOrNull(metricsDoc?.medianIncome),
    medianHomeValue: toNumOrNull(metricsDoc?.medianHomeValue),
    rentToIncome: rentShareOfIncome(metricsDoc?.medianRent, metricsDoc?.medianIncome),
    // What a place is like (City Match): from the public-data task.
    walkIndex: toNumOrNull(metricsDoc?.walkIndex),
    oceanMiles: toNumOrNull(metricsDoc?.oceanMiles),
    countyName: metricsDoc?.countyName ?? null,
    summerHighF: toNumOrNull(metricsDoc?.summerHighF),
    winterLowF: toNumOrNull(metricsDoc?.winterLowF),
    comfortableDays: toNumOrNull(metricsDoc?.comfortableDays),
    warmDays: toNumOrNull(metricsDoc?.warmDays),
    hotDays: toNumOrNull(metricsDoc?.hotDays),
    walkabilityAvg: averages.walkability ?? null,
    cleanlinessAvg: averages.cleanliness ?? null,
    overallAvg: averages.overall ?? null,
  };
}

const byName = (a, b) => String(a.name ?? "").localeCompare(String(b.name ?? ""));

/** Reads every city's three documents and builds all rows (the expensive path). */
async function buildAllRows() {
  const snap = await db.collection("cities").get();
  if (snap.empty) return [];
  const ids = snap.docs.map((d) => d.id);
  const [stats, metrics] = await Promise.all([
    db.getAll(...ids.map((id) => db.collection("city_stats").doc(id))),
    db.getAll(...ids.map((id) => db.collection("city_metrics").doc(id))),
  ]);
  return snap.docs
    .map((doc, i) =>
      buildCityRow(
        doc.id,
        doc.data() || {},
        stats[i]?.exists ? stats[i].data() || {} : {},
        metrics[i]?.exists ? metrics[i].data() || {} : {},
      ),
    )
    .sort(byName);
}

let lastRebuilt = 0;

/** Rebuilds the whole index from the source collections and returns the rows. */
async function rebuildCityIndex() {
  const rows = await buildAllRows();
  await INDEX_REF().set({ version: INDEX_VERSION, rows, builtAt: new Date().toISOString() });
  lastRebuilt = Date.now();
  return rows;
}

/** When this process last rebuilt the index (ms), or 0. Lets the CLI skip a second rebuild. */
function lastRebuiltAt() {
  return lastRebuilt;
}

/** The stored rows, or null when there's no usable index yet. */
async function readCityIndex() {
  const snap = await INDEX_REF().get();
  const data = snap.exists ? snap.data() : null;
  return data?.version === INDEX_VERSION && Array.isArray(data.rows) ? data.rows : null;
}

/** Rows for the city list: the index, rebuilt first if it's missing. */
async function loadCityRows() {
  return (await readCityIndex()) ?? rebuildCityIndex();
}

/**
 * Re-reads one city and replaces (or adds, or removes) its row in the index.
 * If that fails the index is deleted, so the next list load rebuilds it rather
 * than serving a stale row. Never throws.
 */
async function refreshCityIndexRow(cityId) {
  if (!cityId) return;
  try {
    const [city, stats, metrics] = await db.getAll(
      db.collection("cities").doc(cityId),
      db.collection("city_stats").doc(cityId),
      db.collection("city_metrics").doc(cityId),
    );
    const row = city.exists
      ? buildCityRow(cityId, city.data() || {}, stats.exists ? stats.data() || {} : {}, metrics.exists ? metrics.data() || {} : {})
      : null;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(INDEX_REF());
      const data = snap.exists ? snap.data() : null;
      if (data?.version !== INDEX_VERSION || !Array.isArray(data.rows)) return; // next load rebuilds
      const rows = data.rows.filter((r) => r.id !== cityId);
      if (row) rows.push(row);
      tx.set(INDEX_REF(), { ...data, rows: rows.sort(byName), updatedAt: new Date().toISOString() });
    });
  } catch (err) {
    console.error(`[city_index] row refresh failed for ${cityId}, dropping index:`, err.message);
    await INDEX_REF().delete().catch(() => {});
  }
}

module.exports = { rentShareOfIncome, buildCityRow, buildAllRows, rebuildCityIndex, lastRebuiltAt, readCityIndex, loadCityRows, refreshCityIndexRow };
