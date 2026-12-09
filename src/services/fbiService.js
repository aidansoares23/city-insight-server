const { FBI_API_KEY } = require("../config/env");

const FBI_BASE = "https://api.usa.gov/crime/fbi/cde";

/** Common request headers for all FBI CDE API calls. */
function fbiFetchHeaders() {
  return FBI_API_KEY ? { "X-API-Key": FBI_API_KEY } : {};
}

const RETRY_DELAYS_MS = [2000, 5000, 10000];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * GETs JSON from the FBI API, retrying network errors, 429/5xx and the gateway's
 * non-JSON error pages (it sometimes answers "upstream connect error ...").
 */
async function fbiGetJson(url, label) {
  if (typeof globalThis.fetch !== "function") {
    throw new Error("Global fetch is unavailable. Use Node.js 18+.");
  }
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1]);
    try {
      const res = await globalThis.fetch(url, { headers: fbiFetchHeaders() });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`FBI API failed (${label}): HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) throw Object.assign(new Error(`FBI API failed (${label}): HTTP ${res.status}`), { final: true });
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        lastErr = new Error(`FBI API returned non-JSON (${label}): ${text.slice(0, 80)}`);
      }
    } catch (err) {
      if (err.final) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * Fetches and flattens all law enforcement agencies for a given state.
 * The FBI API returns { [county]: [agency, ...] }; this flattens it to a plain array.
 * Each agency includes: { ori, agency_name, agency_type_name, state_abbr, is_nibrs, ... }.
 * @param {string} stateAbbr - 2-letter state abbreviation, e.g. "OR"
 * @returns {Promise<Array<{ ori: string, agency_name: string, agency_type_name: string }>>}
 */
async function fetchAgenciesByState(stateAbbr) {
  const url = `${FBI_BASE}/agency/byStateAbbr/${encodeURIComponent(stateAbbr)}`;
  const data = await fbiGetJson(url, `agencies ${stateAbbr}`);

  // Response shape: { "COUNTY_NAME": [agency, ...], ... } — flatten to a single array.
  return Object.values(data).flat();
}

/**
 * Fetches monthly offense rates per 100k for a specific agency ORI and offense type.
 * The FBI API returns rates keyed by month ("MM-YYYY") under the agency's name.
 *
 * Response shape:
 *   { offenses: { rates: { "{Agency Name} Offenses": { "01-2020": 45.2, ... }, ... } } }
 *
 * Returns the agency's own monthly rate map (not state/national averages).
 * Returns null if the agency key can't be found in the response.
 *
 * @param {string} ori - FBI ORI code, e.g. "OR0260200"
 * @param {"violent-crime"|"property-crime"} offenseType
 * @param {string} agencyName - full agency name used to locate the right key in the response
 * @param {number} [fromYear=2020]
 * @param {number} [toYear=2023]
 * @returns {Promise<Record<string, number>|null>} map of "MM-YYYY" -> rate per 100k
 */
async function fetchOffenseRates(ori, offenseType, agencyName, fromYear = 2020, toYear = 2023) {
  const from = `01-${fromYear}`;
  const to   = `12-${toYear}`;
  const url  = `${FBI_BASE}/summarized/agency/${encodeURIComponent(ori)}/${encodeURIComponent(offenseType)}?from=${from}&to=${to}`;

  const body = await fbiGetJson(url, `${ori} / ${offenseType}`);

  const rates = body?.offenses?.rates;
  if (!rates || typeof rates !== "object") return null;

  // The agency's key is always "{agency_name} Offenses".
  const agencyKey = `${agencyName} Offenses`;
  return rates[agencyKey] ?? null;
}

module.exports = { fetchAgenciesByState, fetchOffenseRates };
