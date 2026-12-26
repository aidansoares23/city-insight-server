const { toOptionalNumOrNull } = require("../lib/numbers");
const { CENSUS_API_KEY } = require("../config/env");
const { censusNameToStateSlug } = require("../lib/slugs");

const RETRIES = 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** ACS marks missing estimates with large negative codes (e.g. -666666666). */
const acsNumber = (value) => {
  const num = toOptionalNumOrNull(value);
  return num != null && num >= 0 ? num : null;
};

const ACS_YEAR = "2024";
const ACS_BASE = `https://api.census.gov/data/${ACS_YEAR}/acs/acs5`;

// B01003_001E = total population, B25064_001E = median gross rent,
// B19013_001E = median household income, B19113_001E = median family income,
// B25077_001E = median value of owner-occupied homes
// (families only: leaves out students and roommates sharing a place, who make college
// towns look poorer than their working residents are)
const ACS_VARS = ["B01003_001E", "B25064_001E", "B19013_001E", "B19113_001E", "B25077_001E", "NAME"];

/** Maps 2-letter state abbreviation to Census FIPS code. */
const STATE_FIPS = {
  AL: "01", AK: "02", AZ: "04", AR: "05", CA: "06",
  CO: "08", CT: "09", DE: "10", FL: "12", GA: "13",
  HI: "15", ID: "16", IL: "17", IN: "18", IA: "19",
  KS: "20", KY: "21", LA: "22", ME: "23", MD: "24",
  MA: "25", MI: "26", MN: "27", MS: "28", MO: "29",
  MT: "30", NE: "31", NV: "32", NH: "33", NJ: "34",
  NM: "35", NY: "36", NC: "37", ND: "38", OH: "39",
  OK: "40", OR: "41", PA: "42", RI: "44", SC: "45",
  SD: "46", TN: "47", TX: "48", UT: "49", VT: "50",
  VA: "51", WA: "53", WV: "54", WI: "55", WY: "56",
};

/**
 * Fetches ACS 5-year population and median rent for all incorporated places in a state.
 * Requires Node.js 18+ for the global `fetch` API.
 * @param {string} stateAbbr - 2-letter abbreviation, e.g. "OR"
 * @returns {Promise<Array<{ name: string, population: number|null, medianRent: number|null, medianIncome: number|null }>>}
 */
async function fetchAcsPlacesByState(stateAbbr) {
  if (typeof globalThis.fetch !== "function") {
    throw new Error("Global fetch is unavailable. Use Node.js 18+.");
  }

  const fips = STATE_FIPS[stateAbbr.toUpperCase()];
  if (!fips) throw new Error(`Unknown state abbreviation: ${stateAbbr}`);

  if (!CENSUS_API_KEY) throw new Error("CENSUS_API_KEY is not set; the Census API requires a key.");
  const url = `${ACS_BASE}?get=${ACS_VARS.join(",")}&for=place:*&in=state:${fips}&key=${encodeURIComponent(CENSUS_API_KEY)}`;

  // A new key can be refused for a while, and the API rate-limits bursts:
  // retry with growing pauses (2s, 4s, 8s) before giving up.
  let rows;
  for (let attempt = 0; ; attempt++) {
    const res = await globalThis.fetch(url, { redirect: "manual" });
    const isJson = res.ok && String(res.headers.get("content-type") || "").includes("json");
    if (isJson) {
      rows = await res.json();
      break;
    }
    // Without a valid key the API redirects to an HTML "missing/invalid key" page.
    const why = res.status >= 300 && res.status < 400 ? "key refused (redirected)" : `HTTP ${res.status}`;
    if (attempt >= RETRIES) throw new Error(`ACS API failed (${stateAbbr}): ${why}`);
    await sleep(2000 * 2 ** attempt);
  }

  const header = rows[0];
  const idxPop  = header.indexOf("B01003_001E");
  const idxRent = header.indexOf("B25064_001E");
  const idxIncome = header.indexOf("B19013_001E");
  const idxFamilyIncome = header.indexOf("B19113_001E");
  const idxHomeValue = header.indexOf("B25077_001E");
  const idxName = header.indexOf("NAME");

  if (idxPop < 0 || idxRent < 0 || idxIncome < 0 || idxFamilyIncome < 0 || idxHomeValue < 0 || idxName < 0) {
    throw new Error(`Unexpected ACS response shape for state ${stateAbbr}`);
  }

  return rows.slice(1).map((r) => ({
    name:       r[idxName],
    population: acsNumber(r[idxPop]),
    medianRent: acsNumber(r[idxRent]),
    medianIncome: acsNumber(r[idxIncome]),
    medianFamilyIncome: acsNumber(r[idxFamilyIncome]),
    medianHomeValue: acsNumber(r[idxHomeValue]),
  }));
}

/** Census-designated places are unincorporated areas, not cities. */
const isCdp = (name) => /\sCDP\s*,/i.test(String(name));

/**
 * Maps ACS rows to city slugs. Names can collide ("Burbank city" and the much
 * smaller "Burbank CDP" both become burbank-ca): an incorporated place beats a CDP.
 * @returns {Map<string, { name: string, population: number|null, medianRent: number|null, medianIncome: number|null }>}
 */
function indexPlacesBySlug(rows, stateAbbr) {
  const bySlug = new Map();
  for (const row of rows) {
    const slug = censusNameToStateSlug(row.name, stateAbbr);
    const existing = bySlug.get(slug);
    if (!existing || (isCdp(existing.name) && !isCdp(row.name))) bySlug.set(slug, row);
  }
  return bySlug;
}

module.exports = { fetchAcsPlacesByState, indexPlacesBySlug, acsNumber, ACS_YEAR };
