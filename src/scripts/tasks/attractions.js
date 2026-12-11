const { db, admin } = require("../../config/firebase");
const { fetchAllCategoryPlaces } = require("../../services/overpassService");
const { noteRunChange } = require("../../lib/history");

const SLEEP_MS = 5000; // 5s between cities — Overpass is a shared free service, be polite

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const count = (cats) => Object.values(cats || {}).reduce((n, l) => n + (l?.length ?? 0), 0);
const countsByCategory = (cats) => Object.fromEntries(Object.entries(cats || {}).map(([k, v]) => [k, v?.length ?? 0]));

/**
 * Fetches one city's places from Overpass and (unless `dryRun`) writes `city_attractions/{id}`,
 * keeping the version it replaces. Throws if the fetch fails.
 * @param {{ id: string, lat: number|null, lng: number|null }} city
 * @returns {Promise<{ skipped: boolean, before: object|null, after: object|null }>} per-category counts
 */
async function syncCityAttractions(city, { dryRun = false, verbose = false, syncedAtIso = new Date().toISOString() } = {}) {
  if (city.lat == null || city.lng == null) {
    console.log(`[attractions] skip (no lat/lng): ${city.id}`);
    return { skipped: true, before: null, after: null };
  }

  const categories = await fetchAllCategoryPlaces(city.lat, city.lng, { limit: 5 });
  if (verbose) {
    console.log(`[attractions] ${city.id}: ${Object.entries(countsByCategory(categories)).map(([k, n]) => `${k}=${n}`).join(" ")}`);
  }

  // Keep the version this replaces (one back), so a bad sync can be compared or undone.
  const ref = db.collection("city_attractions").doc(city.id);
  const prior = await ref.get();
  const prev = prior.exists ? prior.data() : null;
  const before = prev?.categories ? countsByCategory(prev.categories) : null;
  const after = countsByCategory(categories);

  if (dryRun) {
    console.log(`[dry-run][attractions] would write ${city.id}: ${Object.entries(after).map(([k, n]) => `${k}=${n}`).join(" ")}`);
    return { skipped: false, before, after };
  }

  await ref.set({
    cityId: city.id,
    syncedAtIso,
    source: "overpass:v2",
    categories,
    previous: prev?.categories ? { syncedAtIso: prev.syncedAtIso ?? null, source: prev.source ?? null, categories: prev.categories } : null,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  const names = (cats) => Object.values(cats || {}).flat().map((p) => p?.name).sort().join("|");
  if (names(prev?.categories) !== names(categories)) {
    noteRunChange({ cityId: city.id, kind: "attractions", prev: { places: count(prev?.categories) }, next: { places: count(categories) } });
  }
  return { skipped: false, before, after };
}

/**
 * Syncs "things to do" attractions from the Overpass (OpenStreetMap) API into `city_attractions`.
 * Each city gets up to 5 attractions per category bucket: attractions, restaurants, outdoors, nightlife.
 * Run this once to populate; re-run to refresh.
 * @param {{ cities?: string[]|null, dryRun?: boolean, verbose?: boolean }} [options]
 * @returns {Promise<{ touchedCityIds: string[] }>}
 */
async function taskAttractions({ cities, dryRun = false, verbose = false } = {}) {
  console.log("=== attractions (Overpass / OpenStreetMap) ===");

  const snap = await db.collection("cities").get();
  const allCityDocs = snap.docs.map((doc) => ({
    id:  doc.id,
    lat: doc.data()?.lat ?? null,
    lng: doc.data()?.lng ?? null,
  }));

  const targetIds = cities ? new Set(cities) : null;
  const cityDocs  = targetIds
    ? allCityDocs.filter((c) => targetIds.has(c.id))
    : allCityDocs;

  const syncedAtIso = new Date().toISOString();
  const touchedCityIds = [];

  for (const [i, city] of cityDocs.entries()) {
    if (i > 0) await sleep(SLEEP_MS);
    try {
      const { skipped } = await syncCityAttractions(city, { dryRun, verbose, syncedAtIso });
      if (skipped) continue;
    } catch (err) {
      console.error(`[attractions] fetch failed (${city.id}):`, err.message);
      continue;
    }
    touchedCityIds.push(city.id);
    console.log(`[ok] ${city.id}`);
  }

  console.log(`✅ attractions done. Updated ${touchedCityIds.length}/${cityDocs.length} cities.`);
  return { touchedCityIds };
}

module.exports = { taskAttractions, syncCityAttractions };
