const { db } = require("../config/firebase");
const { updatedTimestamp } = require("../lib/timestamps");
const {
  toNumOrNull,
  toOptionalNumOrNull,
  medianRentToAffordability10,
  normalizeSafetyTo10,
} = require("../lib/numbers");
const { isPlainObject } = require("../lib/objects");
const { buildNamespacedMetaUpdate } = require("../lib/meta");
const { recordChange } = require("../lib/history");

// Each pipeline owns a specific set of fields — prevents cross-pipeline overwrites.
const OWNERS = {
  metricsSync:     new Set(["population", "medianRent", "medianIncome", "medianFamilyIncome", "medianHomeValue"]),
  safetySync:      new Set(["safetyScore", "crimeIndexPer100k"]),
  airQualitySync:  new Set(["aqiValue", "pm25Avg"]),
  publicDataSync:  new Set([
    "walkIndex", "oceanMiles", "countyName",
    "summerHighF", "winterLowF", "comfortableDays", "warmDays", "hotDays", "rainyDays",
  ]),
};

/** A trimmed non-empty string, or null. */
const toTextOrNull = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

// toOptionalNumOrNull keeps a missing value null, so the null-guard below can protect existing data.
const METRIC_FIELDS = [
  { key: "medianRent",         normalize: toOptionalNumOrNull },
  { key: "population",         normalize: toOptionalNumOrNull },
  { key: "medianIncome",       normalize: toOptionalNumOrNull },
  { key: "medianFamilyIncome", normalize: toOptionalNumOrNull },
  { key: "medianHomeValue",    normalize: toOptionalNumOrNull },
  { key: "safetyScore",        normalize: normalizeSafetyTo10 },
  { key: "crimeIndexPer100k",  normalize: toOptionalNumOrNull },
  { key: "aqiValue",           normalize: toOptionalNumOrNull },
  { key: "pm25Avg",            normalize: toOptionalNumOrNull },
  { key: "walkIndex",          normalize: toOptionalNumOrNull },
  { key: "oceanMiles",         normalize: toOptionalNumOrNull },
  { key: "countyName",         normalize: toTextOrNull },
  { key: "summerHighF",        normalize: toOptionalNumOrNull },
  { key: "winterLowF",         normalize: toOptionalNumOrNull },
  { key: "comfortableDays",    normalize: toOptionalNumOrNull },
  { key: "warmDays",           normalize: toOptionalNumOrNull },
  { key: "hotDays",            normalize: toOptionalNumOrNull },
  { key: "rainyDays",          normalize: toOptionalNumOrNull },
];

/** Filters `patch` to only include fields in `allowedSet`, plus `meta` if present (always passed through). */
function pickOwnedFields(patch, allowedSet) {
  const ownedFields = {};
  for (const key of allowedSet) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) ownedFields[key] = patch[key];
  }
  // meta is passed through and namespaced separately during the write
  if (Object.prototype.hasOwnProperty.call(patch, "meta")) ownedFields.meta = patch.meta;
  return ownedFields;
}


/**
 * Upserts a `city_metrics` document for `cityId`.
 * When `options.owner` is set, only that pipeline's owned fields are written (enforced via `OWNERS` map),
 * null values won't overwrite existing data (null-guard), and a snapshot is recorded for audit.
 * Namespaced `meta` updates use dotted field paths to avoid cross-pipeline collisions.
 */
async function upsertCityMetrics(cityId, patch, options = {}) {
  const ref = db.collection("city_metrics").doc(cityId);
  const safePatch = isPlainObject(patch) ? patch : {};

  const owner = options?.owner ? String(options.owner) : null;
  const allowSet = owner && OWNERS[owner] ? OWNERS[owner] : null;
  const ownedOnly = allowSet ? pickOwnedFields(safePatch, allowSet) : safePatch;

  let prevData = {};
  if (owner) {
    const snap = await ref.get();
    prevData = snap.exists ? snap.data() : {};
  }

  const docPatch = { cityId, ...updatedTimestamp() };
  const prevValues = {};
  const newValues = {};

  for (const { key, normalize } of METRIC_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(ownedOnly, key)) continue;
    const newVal = normalize(ownedOnly[key]);
    const prevVal = owner ? normalize(prevData[key]) : null;
    if (owner && newVal === null && prevVal !== null) {
      console.warn(`[metrics] null-guard: skipping ${key} for ${cityId} (new=null, keeping existing=${prevVal})`);
      continue;
    }
    docPatch[key] = newVal;
    if (owner) {
      prevValues[key] = prevVal;
      newValues[key] = newVal;
    }
  }

  await ref.set(docPatch, { merge: true });

  // Namespaced meta write — dotted paths leave other pipeline namespaces untouched.
  if (owner && Object.prototype.hasOwnProperty.call(ownedOnly, "meta")) {
    const metaUpdate = buildNamespacedMetaUpdate(owner, ownedOnly.meta);
    if (metaUpdate) await ref.update(metaUpdate);
  } else if (!owner && Object.prototype.hasOwnProperty.call(ownedOnly, "meta")) {
    await ref.set({ meta: ownedOnly.meta }, { merge: true });
  }

  // Only real changes go in the history (the last few per city, see lib/history);
  // when a sync last ran is in meta.
  const changed = owner && Object.keys(newValues).some((key) => newValues[key] !== prevValues[key]);
  if (changed) {
    await recordChange(
      ref,
      {
        pipeline: owner,
        prevValues,
        newValues,
        changed: true,
        ...(isPlainObject(ownedOnly.meta) ? { meta: ownedOnly.meta } : {}),
      },
      { name: "snapshots" },
    );
  }

  return docPatch;
}

/**
 * Fetches and normalizes the `city_metrics` document for `cityId`.
 * Returns a null-filled object (including a derived `costScore`) if the document doesn't exist.
 */
/** The public-data fields (climate, walkability, ocean, county) for the city page; null when missing. */
function publicFields(data = {}) {
  return Object.fromEntries(
    METRIC_FIELDS.filter((f) => OWNERS.publicDataSync.has(f.key)).map((f) => [f.key, f.normalize(data[f.key]) ?? null]),
  );
}

async function getCityMetrics(cityId) {
  const snap = await db.collection("city_metrics").doc(cityId).get();
  if (!snap.exists) {
    return {
      cityId,
      medianRent: null,
      costScore: null,
      population: null,
      medianIncome: null,
      medianFamilyIncome: null,
      medianHomeValue: null,
      safetyScore: null,
      crimeIndexPer100k: null,
      ...publicFields(),
      meta: null,
    };
  }

  const metricsData = snap.data() || {};
  const medianRent = toNumOrNull(metricsData.medianRent);
  return {
    cityId,
    medianRent,
    costScore:         medianRentToAffordability10(medianRent),
    population:        toNumOrNull(metricsData.population),
    medianIncome:      toOptionalNumOrNull(metricsData.medianIncome),
    medianFamilyIncome: toOptionalNumOrNull(metricsData.medianFamilyIncome),
    medianHomeValue:   toOptionalNumOrNull(metricsData.medianHomeValue),
    safetyScore:       normalizeSafetyTo10(metricsData.safetyScore),
    crimeIndexPer100k: toNumOrNull(metricsData.crimeIndexPer100k),
    aqiValue:          toNumOrNull(metricsData.aqiValue),
    pm25Avg:           toNumOrNull(metricsData.pm25Avg),
    ...publicFields(metricsData),
    meta:              isPlainObject(metricsData.meta) ? metricsData.meta : null,
  };
}

module.exports = { upsertCityMetrics, getCityMetrics };
