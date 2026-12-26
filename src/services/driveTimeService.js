const { db } = require("../config/firebase");
const { createTtlCache } = require("../lib/ttlCache");
const { isDocId } = require("../lib/ids");

/**
 * Driving times between the cities we cover, for Ask ("how long from Davis to
 * Sacramento?") and the move planner's commute filter.
 *
 * One OSRM `table` request gets the times from one city to every other (the public
 * router asks for at most 1 request a second), stored in `drive_times/{originId}` so
 * each origin is fetched about once; city-to-city only, so the set is finite (~108).
 * If OSRM fails, times are estimated from straight-line distance and marked
 * `estimated`; those aren't stored, so a later call tries OSRM again.
 */
const COLLECTION = "drive_times";
const OSRM_BASE = process.env.OSRM_BASE_URL || "https://router.project-osrm.org";
const USER_AGENT = "CityInsight/1.0 (drive times between California cities)";
const STORED_FOR_MS = 180 * 24 * 60 * 60 * 1000; // roads change slowly
const MIN_GAP_MS = 1100;
const TIMEOUT_MS = 8000;

// Straight-line fallback: roads run ~1.3x the crow-flies distance, at ~45 mph overall.
const ROAD_FACTOR = 1.3;
const FALLBACK_MPH = 45;

const memory = createTtlCache({ ttlMs: 24 * 60 * 60 * 1000, maxEntries: 200 });

/** Miles between two points (haversine). */
function milesBetween(a, b) {
  const R = 3958.8;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const hasPoint = (row) => Number.isFinite(row?.lat) && Number.isFinite(row?.lng);

/** `{ [cityId]: { minutes, miles } }` estimated from straight-line distance. */
function estimateFrom(origin, rows) {
  const out = {};
  for (const row of rows) {
    if (!hasPoint(row) || row.id === origin.id) continue;
    const miles = milesBetween(origin, row) * ROAD_FACTOR;
    out[row.id] = { minutes: Math.round((miles / FALLBACK_MPH) * 60), miles: Math.round(miles) };
  }
  return out;
}

let lastRequestAt = 0;
let queue = Promise.resolve();

/** Runs `fn` no sooner than MIN_GAP_MS after the previous OSRM request in this process. */
function politely(fn) {
  const run = queue.then(async () => {
    const wait = lastRequestAt + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
    return fn();
  });
  queue = run.catch(() => {});
  return run;
}

/** Parses an OSRM table response (one source) into `{ [cityId]: { minutes, miles } }`. */
function parseTable(json, destinations) {
  if (json?.code !== "Ok" || !Array.isArray(json.durations?.[0])) throw new Error(`OSRM: ${json?.code ?? "bad response"}`);
  const durations = json.durations[0];
  const distances = json.distances?.[0] ?? [];
  const out = {};
  destinations.forEach((row, i) => {
    const sec = durations[i + 1];
    if (!Number.isFinite(sec)) return;
    const meters = distances[i + 1];
    out[row.id] = { minutes: Math.round(sec / 60), miles: Number.isFinite(meters) ? Math.round(meters / 1609.34) : null };
  });
  return out;
}

/** Fetches drive times from `origin` to every row with coordinates, from OSRM. */
async function fetchFromOsrm(origin, rows, { fetchImpl = fetch } = {}) {
  const destinations = rows.filter((r) => hasPoint(r) && r.id !== origin.id);
  const coords = [origin, ...destinations].map((r) => `${r.lng.toFixed(5)},${r.lat.toFixed(5)}`).join(";");
  const url = `${OSRM_BASE}/table/v1/driving/${coords}?sources=0&annotations=duration,distance`;
  return politely(async () => {
    const res = await fetchImpl(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
    return parseTable(await res.json(), destinations);
  });
}

/**
 * Drive times from one city to all the others: `{ times, estimated }`.
 * Memory first, then Firestore, then OSRM (stored); straight-line estimate if OSRM fails.
 */
async function timesFrom(origin, rows, { fetchImpl, now = Date.now() } = {}) {
  if (!origin || !isDocId(origin.id) || !hasPoint(origin)) return { times: {}, estimated: true };
  const cached = memory.get(origin.id);
  if (cached) return cached;

  const ref = db.collection(COLLECTION).doc(origin.id);
  const snap = await ref.get().catch(() => null);
  const stored = snap?.exists ? snap.data() : null;
  if (stored?.times && now - Number(stored.fetchedAtMs ?? 0) < STORED_FOR_MS) {
    const result = { times: stored.times, estimated: false };
    memory.set(origin.id, result);
    return result;
  }

  try {
    const times = await fetchFromOsrm(origin, rows, { fetchImpl });
    await ref.set({ times, fetchedAtMs: now, source: "osrm" }).catch((err) => console.warn("[drive_times] store failed:", err.message));
    const result = { times, estimated: false };
    memory.set(origin.id, result);
    return result;
  } catch (err) {
    console.warn(`[drive_times] OSRM failed for ${origin.id}, estimating:`, err.message);
    return { times: estimateFrom(origin, rows), estimated: true };
  }
}

/** Drops this process's copies (tests). */
function clearDriveTimeMemory() {
  memory.clear();
  lastRequestAt = 0;
}

module.exports = { timesFrom, parseTable, estimateFrom, milesBetween, clearDriveTimeMemory };
