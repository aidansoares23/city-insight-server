/**
 * Fetches nearby places using the OpenStreetMap Overpass API.
 * No API key required — free public service.
 * Data © OpenStreetMap contributors (ODbL); the client credits it wherever places appear.
 *
 * Uses a single combined query per city to minimize API calls.
 * Includes retry logic with exponential backoff for 429/504 responses.
 */

const OVERPASS_URL = "https://overpass-api.de/api/interpreter";
// Overpass refuses Node's default client identity (it answers 200 with an "error"
// body), so requests say what they are.
const USER_AGENT = "osm-places-sync/1.0 (+https://wiki.openstreetmap.org/wiki/Overpass_API)";
const RADIUS_METERS = 10000;       // 10 km — smaller radius = lighter queries, fewer timeouts
const RESULTS_PER_CATEGORY = 5;
// Overpass returns elements in storage order, not by importance, so fetch a wider
// pool and rank it (notabilityScore) instead of keeping whatever came first.
const TOTAL_FETCH_LIMIT = 300;

const MAX_RETRIES = 3;
const RETRY_DELAYS_MS = [15_000, 30_000, 60_000]; // 15s, 30s, 60s

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Regex tests used to bucket raw OSM elements into category buckets after fetching
const CATEGORY_MATCHERS = [
  {
    key: "restaurants",
    test: (tags) => /^(restaurant|cafe|bakery|food_court|ice_cream)$/.test(tags.amenity ?? ""),
  },
  {
    key: "nightlife",
    test: (tags) => /^(bar|nightclub|pub|casino|theatre|cinema)$/.test(tags.amenity ?? ""),
  },
  {
    key: "attractions",
    test: (tags) =>
      /^(museum|attraction|gallery|viewpoint|zoo|aquarium|theme_park|artwork)$/.test(tags.tourism ?? "") ||
      /^(monument|memorial|castle|ruins|archaeological_site|landmark)$/.test(tags.historic ?? ""),
  },
  {
    key: "outdoors",
    test: (tags) =>
      /^(park|nature_reserve|garden|beach_resort|golf_course|stadium)$/.test(tags.leisure ?? "") ||
      /^(beach|cliff|peak|spring|waterfall)$/.test(tags.natural ?? ""),
  },
];

const CATEGORY_LABELS = {
  attractions: "Attraction",
  restaurants: "Restaurant",
  outdoors:    "Outdoors",
  nightlife:   "Nightlife",
};

function classifyElement(el) {
  const tags = el.tags || {};
  for (const { key, test } of CATEGORY_MATCHERS) {
    if (test(tags)) return key;
  }
  return null;
}

/**
 * How notable a place looks from its OSM tags: a Wikipedia/Wikidata entry is the
 * strongest sign, then a website or heritage status. Chain outlets (a `brand` tag)
 * rank last, so a city's list isn't three Starbucks.
 */
function notabilityScore(tags = {}) {
  let score = 0;
  if (tags.wikipedia || tags.wikidata) score += 5;
  if (tags.website || tags["contact:website"]) score += 2;
  if (tags.heritage || tags["heritage:operator"]) score += 2;
  if (tags.tourism === "attraction" || tags.tourism === "museum") score += 1;
  if (tags.brand || tags["brand:wikidata"]) score -= 6;
  return score + Math.min(Object.keys(tags).length, 20) / 20; // more detail, slightly higher
}

/** Ranked, de-duplicated buckets of at most `limit` places each. */
function bucketPlaces(elements, limit) {
  const buckets = { attractions: [], restaurants: [], outdoors: [], nightlife: [] };
  const ranked = elements
    .filter((el) => (el.tags?.name ?? "").trim().length >= 3)
    .map((el) => ({ el, key: classifyElement(el), score: notabilityScore(el.tags) }))
    .filter((x) => x.key)
    .sort((a, b) => b.score - a.score);
  const seen = new Set();
  for (const { el, key } of ranked) {
    const name = el.tags.name.trim().toLowerCase();
    if (seen.has(name) || buckets[key].length >= limit) continue;
    seen.add(name);
    buckets[key].push(normalizeOsmPlace(el, key));
  }
  return buckets;
}

function humanizeTag(value) {
  if (!value) return null;
  const first = String(value).split(";")[0].trim();
  return first.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function normalizeOsmPlace(el, categoryKey) {
  const tags = el.tags || {};
  const lat = el.lat ?? el.center?.lat ?? null;
  const lng = el.lon ?? el.center?.lon ?? null;

  const street = tags["addr:street"] ?? null;
  const num    = tags["addr:housenumber"] ?? null;
  const city   = tags["addr:city"] ?? null;
  const addrParts = [num && street ? `${num} ${street}` : street, city].filter(Boolean);
  const address = addrParts.length > 0 ? addrParts.join(", ") : null;

  const rawLabel =
    humanizeTag(tags.cuisine)  ||
    humanizeTag(tags.tourism)  ||
    humanizeTag(tags.historic) ||
    humanizeTag(tags.leisure)  ||
    humanizeTag(tags.natural)  ||
    humanizeTag(tags.amenity)  ||
    CATEGORY_LABELS[categoryKey];

  return {
    fsqId:      `osm_${el.type}_${el.id}`,
    name:       tags.name ?? null,
    address,
    lat,
    lng,
    rating:     null,
    priceLevel: null,
    photoUrl:   null,
    categories: rawLabel ? [rawLabel] : [],
    website:    tags.website ?? tags["contact:website"] ?? null,
    distance:   null,
  };
}

/**
 * Builds a single combined Overpass QL query covering all 4 category buckets.
 * Restaurants and nightlife use node-only (they're rarely mapped as ways).
 * Attractions and outdoors use both node and way (parks, landmarks often are ways).
 */
function buildCombinedQuery(lat, lng, limit) {
  const ar = `(around:${RADIUS_METERS},${lat},${lng})`;

  const parts = [
    // Attractions
    `node["tourism"~"museum|attraction|gallery|viewpoint|zoo|aquarium|theme_park|artwork"]${ar}["name"];`,
    `way["tourism"~"museum|attraction|gallery|viewpoint|zoo|aquarium|theme_park"]${ar}["name"];`,
    `node["historic"~"monument|memorial|castle|ruins|landmark"]${ar}["name"];`,
    `way["historic"~"monument|memorial|castle|ruins|landmark"]${ar}["name"];`,
    // Restaurants (nodes only)
    `node["amenity"~"restaurant|cafe|bakery|food_court|ice_cream"]${ar}["name"];`,
    // Outdoors
    `node["leisure"~"park|nature_reserve|garden|golf_course"]${ar}["name"];`,
    `way["leisure"~"park|nature_reserve|garden"]${ar}["name"];`,
    `node["natural"~"beach|peak|waterfall"]${ar}["name"];`,
    `way["natural"~"beach"]${ar}["name"];`,
    // Nightlife (nodes only)
    `node["amenity"~"bar|nightclub|pub|casino|theatre|cinema"]${ar}["name"];`,
  ];

  return `[out:json][timeout:25];\n(\n  ${parts.join("\n  ")}\n);\nout center ${limit};`;
}

/**
 * Fetches all four category buckets for a city in a single Overpass API request.
 * Retries up to MAX_RETRIES times on 429/502/503/504 (busy or overloaded), with increasing delays.
 * @param {number} lat
 * @param {number} lng
 * @param {{ limit?: number }} [opts]
 * @returns {Promise<{ attractions: Array, restaurants: Array, outdoors: Array, nightlife: Array }>}
 */
async function fetchAllCategoryPlaces(lat, lng, { limit = RESULTS_PER_CATEGORY } = {}) {
  if (typeof globalThis.fetch !== "function") {
    throw new Error("Global fetch is unavailable. Use Node.js 18+.");
  }

  const query = buildCombinedQuery(lat, lng, TOTAL_FETCH_LIMIT);
  const body  = new URLSearchParams({ data: query }).toString();

  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      const wait = RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
      console.log(`[attractions] retry ${attempt}/${MAX_RETRIES} in ${wait / 1000}s…`);
      await sleep(wait);
    }

    const res = await globalThis.fetch(OVERPASS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
      body,
    });

    if ([429, 502, 503, 504].includes(res.status)) {
      lastErr = new Error(`Overpass API failed: HTTP ${res.status}`);
      continue; // retry
    }

    if (!res.ok) {
      throw new Error(`Overpass API failed: HTTP ${res.status}`);
    }

    const data = await res.json();
    // Refusals and query timeouts come back as 200 with an error/remark instead of
    // elements. Treat them as failures so an empty result never replaces real data.
    if (data.error || /error|timed out/i.test(data.remark ?? "")) {
      throw new Error(`Overpass API refused the query: ${String(data.error || data.remark).slice(0, 160)}`);
    }
    return bucketPlaces(data.elements ?? [], limit);
  }

  throw lastErr ?? new Error("Overpass API failed after retries");
}

module.exports = { fetchAllCategoryPlaces, bucketPlaces, notabilityScore };
