const { db } = require("../../config/firebase");
const { readChanges } = require("../../lib/history");

const fmt = (v) => (v && typeof v === "object" ? JSON.stringify(v) : String(v));

/** "safetyScore 8.8 -> 5.6, crimeIndexPer100k 301.32 -> 1092.36" (changed fields only). */
function diffLine(prev = {}, next = {}) {
  return Object.keys(next)
    .filter((k) => fmt(prev[k]) !== fmt(next[k]))
    .map((k) => `${k} ${fmt(prev[k] ?? null)} -> ${fmt(next[k])}`)
    .join(", ");
}

const countPlaces = (categories) =>
  categories ? Object.values(categories).reduce((n, list) => n + (list?.length ?? 0), 0) : 0;

/**
 * Prints a city's recent data history: the last few metric and livability changes
 * (timestamped, before -> after), and the current and previous things to do and AI
 * summary. Read-only.
 */
async function taskHistory({ city }) {
  const id = String(city || "").trim().toLowerCase();
  if (!id) throw new Error("history requires --city <slug>");

  const [metrics, livability, attractionsSnap, summarySnap] = await Promise.all([
    readChanges(db.collection("city_metrics").doc(id), { name: "snapshots" }),
    readChanges(db.collection("city_stats").doc(id)),
    db.collection("city_attractions").doc(id).get(),
    db.collection("city_summaries").doc(id).get(),
  ]);

  console.log(`=== ${id}: recent data changes (newest first) ===`);
  console.log("\nMetrics (Census, FBI, air):");
  if (!metrics.length) console.log("  none recorded");
  for (const m of metrics) console.log(`  ${m.syncedAt}  ${m.pipeline}: ${diffLine(m.prevValues, m.newValues) || "(no change)"}`);

  console.log("\nLivability:");
  if (!livability.length) console.log("  none recorded");
  for (const l of livability) console.log(`  ${l.syncedAt}  ${diffLine(l.prevValues, l.newValues)}`);

  const a = attractionsSnap.exists ? attractionsSnap.data() : null;
  console.log("\nThings to do:");
  console.log(a ? `  now:      ${a.syncedAtIso} (${countPlaces(a.categories)} places)` : "  none");
  if (a?.previous) console.log(`  previous: ${a.previous.syncedAtIso} (${countPlaces(a.previous.categories)} places)`);

  const s = summarySnap.exists ? summarySnap.data() : null;
  const when = (ts) => ts?.toDate?.()?.toISOString?.() ?? ts ?? "unknown";
  console.log("\nAI summary:");
  console.log(s ? `  now (${when(s.generatedAt)}): ${s.summary.slice(0, 140)}…` : "  none");
  if (s?.previous) console.log(`  previous (${when(s.previous.generatedAt)}): ${s.previous.summary.slice(0, 140)}…`);
}

module.exports = { taskHistory, diffLine };
