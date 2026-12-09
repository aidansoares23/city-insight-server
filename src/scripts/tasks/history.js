const { getCityHistory } = require("../../services/admin/dataHistory");

const fmt = (v) => (v && typeof v === "object" ? JSON.stringify(v) : String(v));

/** "safetyScore 8.8 -> 5.6, crimeIndexPer100k 301.32 -> 1092.36" (changed fields only). */
function diffLine(prev = {}, next = {}) {
  return Object.keys(next || {})
    .filter((k) => fmt(prev?.[k]) !== fmt(next[k]))
    .map((k) => `${k} ${fmt(prev?.[k] ?? null)} -> ${fmt(next[k])}`)
    .join(", ");
}

/** Prints a city's recent data history (same data as the admin page). Read-only. */
async function taskHistory({ city }) {
  const h = await getCityHistory(city);
  console.log(`=== ${h.cityId}: recent data changes (newest first) ===`);
  console.log("\nMetrics (Census, FBI, air):");
  if (!h.metrics.length) console.log("  none recorded");
  for (const m of h.metrics) console.log(`  ${m.syncedAt}  ${m.pipeline}: ${diffLine(m.prevValues, m.newValues) || "(no change)"}`);
  console.log("\nLivability:");
  if (!h.livability.length) console.log("  none recorded");
  for (const l of h.livability) console.log(`  ${l.syncedAt}  ${diffLine(l.prevValues, l.newValues)}`);
  console.log("\nThings to do:");
  console.log(h.attractions ? `  now:      ${h.attractions.now.syncedAt} (${h.attractions.now.places} places)` : "  none");
  if (h.attractions?.previous) console.log(`  previous: ${h.attractions.previous.syncedAt} (${h.attractions.previous.places} places)`);
  console.log("\nAI summary:");
  console.log(h.summary ? `  now (${h.summary.now.generatedAt}): ${h.summary.now.text.slice(0, 140)}…` : "  none");
  if (h.summary?.previous) console.log(`  previous (${h.summary.previous.generatedAt}): ${h.summary.previous.text.slice(0, 140)}…`);
}

module.exports = { taskHistory, diffLine };
