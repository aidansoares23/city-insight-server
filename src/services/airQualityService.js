/**
 * Air quality data from OpenAQ API v3 (https://api.openaq.org/v3/).
 * Requires a free API key from https://explore.openaq.org/register (set OPENAQ_API_KEY env var).
 * Fetches PM2.5 readings for city monitoring stations and converts to the EPA AQI scale (0–500).
 */

const { OPENAQ_API_KEY } = require("../config/env");
const OPENAQ_BASE = "https://api.openaq.org/v3";
const FETCH_TIMEOUT_MS = 8000;

// ---------------------------------------------------------------------------
// EPA PM2.5 → AQI breakpoints, as revised in 2024 (effective May 6, 2024):
// "Good" now ends at 9.0 µg/m³ (was 12.0). https://www.epa.gov/aqi
// ---------------------------------------------------------------------------
const AQI_BREAKPOINTS = [
  { pmLow:   0.0, pmHigh:   9.0, aqiLow:   0, aqiHigh:  50 },
  { pmLow:   9.1, pmHigh:  35.4, aqiLow:  51, aqiHigh: 100 },
  { pmLow:  35.5, pmHigh:  55.4, aqiLow: 101, aqiHigh: 150 },
  { pmLow:  55.5, pmHigh: 125.4, aqiLow: 151, aqiHigh: 200 },
  { pmLow: 125.5, pmHigh: 225.4, aqiLow: 201, aqiHigh: 300 },
  { pmLow: 225.5, pmHigh: 325.4, aqiLow: 301, aqiHigh: 500 },
];

/**
 * Converts a PM2.5 concentration (µg/m³) to an AQI value using EPA breakpoints.
 * Returns null if the value is out of range or non-finite.
 * @param {number} pm25
 * @returns {number|null}
 */
function pm25ToAqi(pm25) {
  if (!Number.isFinite(pm25) || pm25 < 0) return null;
  const bp = AQI_BREAKPOINTS.find((b) => pm25 >= b.pmLow && pm25 <= b.pmHigh);
  if (!bp) return pm25 > 325.4 ? 500 : null;
  return Math.round(
    ((bp.aqiHigh - bp.aqiLow) / (bp.pmHigh - bp.pmLow)) * (pm25 - bp.pmLow) + bp.aqiLow,
  );
}

// ---------------------------------------------------------------------------
// OpenAQ helpers
// ---------------------------------------------------------------------------

// The free tier allows 60 requests a minute: one request every ~1.1 s stays under it.
const REQUEST_GAP_MS = 1100;
const RETRY_DELAYS_MS = [5000, 15000, 30000];
const MAX_SENSORS = 8; // per city; more adds requests, not accuracy
const MIN_COVERAGE_PCT = 75; // a year needs most of its hours reported to count
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let lastRequestAt = 0;

/** GET from OpenAQ, paced under the rate limit, retrying 429/5xx and timeouts. */
async function openaqFetch(path) {
  const url = `${OPENAQ_BASE}${path}`;
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1]);
    const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const headers = { Accept: "application/json" };
      if (OPENAQ_API_KEY) headers["X-API-Key"] = OPENAQ_API_KEY;
      const res = await fetch(url, { signal: controller.signal, headers });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`OpenAQ ${path} → HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) throw Object.assign(new Error(`OpenAQ ${path} → HTTP ${res.status}`), { final: true });
      return await res.json();
    } catch (err) {
      if (err.final) throw err;
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/**
 * The yearly PM2.5 averages for one sensor: { year: { value, coverage } }.
 * OpenAQ's /years gives one row per calendar year with how much of it was reported.
 */
async function sensorYears(sensorId) {
  const data = await openaqFetch(`/sensors/${sensorId}/years`);
  const out = {};
  for (const r of data?.results ?? []) {
    const year = Number(String(r.period?.datetimeFrom?.utc ?? "").slice(0, 4));
    const value = Number(r.value);
    if (!year || !Number.isFinite(value) || value < 0) continue;
    out[year] = { value, coverage: Number(r.coverage?.percentComplete) || 0 };
  }
  return out;
}

/**
 * Picks the most recent complete year that some sensors cover (>= MIN_COVERAGE_PCT)
 * and averages those sensors' PM2.5 for it. Pure, for testing.
 * @param {Array<Record<number, {value: number, coverage: number}>>} perSensor
 * @param {number} lastFullYear the latest year that can be complete (last year)
 * @returns {{ year: number, pm25Avg: number, sensors: number } | null}
 */
function pickYearlyAverage(perSensor, lastFullYear) {
  for (let year = lastFullYear; year >= lastFullYear - 2; year--) {
    const values = perSensor
      .map((years) => years?.[year])
      .filter((y) => y && y.coverage >= MIN_COVERAGE_PCT)
      .map((y) => y.value);
    if (values.length) {
      const avg = values.reduce((a, b) => a + b, 0) / values.length;
      return { year, pm25Avg: Math.round(avg * 10) / 10, sensors: values.length };
    }
  }
  return null;
}

/**
 * A city's air quality: the average yearly PM2.5 (µg/m³) across monitoring stations
 * within 25 km, for the most recent complete year, and its EPA AQI. Yearly averages,
 * not the latest hour, so one smoky or unusually clean day can't set the score.
 * Returns null without enough data.
 * @returns {Promise<{ pm25Avg: number, aqiValue: number, year: number, sensors: number }|null>}
 */
async function fetchCityAirQuality(lat, lng, { now = new Date() } = {}) {
  let locData;
  try {
    locData = await openaqFetch(`/locations?coordinates=${lat},${lng}&radius=25000&limit=20`);
  } catch (err) {
    throw new Error(`OpenAQ locations fetch failed at (${lat},${lng}): ${err.message}`);
  }
  const sensorIds = (locData?.results ?? [])
    .flatMap((loc) => loc.sensors ?? [])
    .filter((s) => String(s.parameter?.name ?? "").toLowerCase() === "pm25" && s.id)
    .map((s) => s.id)
    .slice(0, MAX_SENSORS);
  if (sensorIds.length === 0) return null;

  const perSensor = [];
  for (const id of sensorIds) {
    try {
      perSensor.push(await sensorYears(id));
    } catch {
      perSensor.push(null);
    }
  }
  const picked = pickYearlyAverage(perSensor, now.getUTCFullYear() - 1);
  if (!picked) return null;
  const aqiValue = pm25ToAqi(picked.pm25Avg);
  if (aqiValue == null) return null;
  return { ...picked, aqiValue };
}

module.exports = { fetchCityAirQuality, pickYearlyAverage, pm25ToAqi };
