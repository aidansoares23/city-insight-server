const { db } = require("../../config/firebase");
const { readChanges, readRuns } = require("../../lib/history");
const { badRequest } = require("../../lib/errors");
const { isValidSlug } = require("../../lib/slugs");

const when = (ts) => ts?.toDate?.()?.toISOString?.() ?? (typeof ts === "string" ? ts : null);
const countPlaces = (categories) =>
  categories ? Object.values(categories).reduce((n, list) => n + (list?.length ?? 0), 0) : 0;

/**
 * One city's recent data history: the last few metric and livability changes
 * (before -> after) and the current and previous things to do and AI summary.
 * About a dozen reads.
 */
async function getCityHistory(cityId) {
  const id = String(cityId || "").trim().toLowerCase();
  if (!isValidSlug(id)) throw badRequest("Pick a city.", "INVALID_INPUT");
  const [metrics, livability, attractionsSnap, summarySnap] = await Promise.all([
    readChanges(db.collection("city_metrics").doc(id), { name: "snapshots" }),
    readChanges(db.collection("city_stats").doc(id)),
    db.collection("city_attractions").doc(id).get(),
    db.collection("city_summaries").doc(id).get(),
  ]);
  const a = attractionsSnap.exists ? attractionsSnap.data() : null;
  const s = summarySnap.exists ? summarySnap.data() : null;
  const strip = ({ pipeline, prevValues, newValues, syncedAt }) => ({ pipeline, prevValues, newValues, syncedAt });
  return {
    cityId: id,
    metrics: metrics.map(strip),
    livability: livability.map(strip),
    attractions: a
      ? {
          now: { syncedAt: a.syncedAtIso ?? null, places: countPlaces(a.categories) },
          previous: a.previous ? { syncedAt: a.previous.syncedAtIso ?? null, places: countPlaces(a.previous.categories) } : null,
        }
      : null,
    summary: s
      ? {
          now: { generatedAt: when(s.generatedAt), text: s.summary ?? "" },
          previous: s.previous ? { generatedAt: when(s.previous.generatedAt), text: s.previous.summary ?? "" } : null,
        }
      : null,
  };
}

/** The last sync runs (newest first), each with the changes it made. */
async function listDataRuns() {
  return readRuns();
}

module.exports = { getCityHistory, listDataRuns };
