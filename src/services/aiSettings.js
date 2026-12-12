/**
 * Admin switches for the AI features, saved in `settings/ai`:
 *   ask        Ask (the chat)
 *   summaries  writing city summaries (saved ones are still shown when off)
 *
 * The env flag AI_ENABLED=false turns both off whatever the switches say.
 *
 * Cached in memory and reloaded every 5 minutes, so a check costs no Firestore read
 * per request (a few hundred a day on the free tier). An admin change applies to
 * this instance at once. If Firestore can't be read, the last known values stay
 * (on, before the first load): the daily budget still caps spend.
 */
const { AI_ENABLED } = require("../config/env");
const { badRequest } = require("../lib/errors");

const FEATURES = ["ask", "summaries"];
const REFRESH_MS = 5 * 60_000;
const DEFAULTS = Object.freeze({ ask: true, summaries: true });

let saved = { ...DEFAULTS };
let loadedAt = 0;
let loading = null;
/** Bumped on every admin change, so a load that started before it can't undo it. */
let changeCount = 0;

const settingsDoc = () => require("../config/firebase").db.collection("settings").doc("ai");

/** Only the known switches, as booleans; anything missing keeps its default. */
function clean(data) {
  const out = { ...DEFAULTS };
  for (const key of FEATURES) if (typeof data?.[key] === "boolean") out[key] = data[key];
  return out;
}

async function load() {
  const before = changeCount;
  const snap = await settingsDoc().get();
  if (changeCount === before) saved = clean(snap.exists ? snap.data() : null);
  loadedAt = Date.now();
}

async function refreshIfStale() {
  if (Date.now() - loadedAt <= REFRESH_MS) return;
  loading ??= load()
    .catch((err) => {
      console.error("[aiSettings] load failed:", err.message);
      // Don't retry on every request while Firestore is down.
      loadedAt = Date.now();
    })
    .finally(() => {
      loading = null;
    });
  await loading;
}

/**
 * What's on right now: `{ ask, summaries }`, each false when the env flag is off.
 * With `{ withSaved: true }` also returns the switches as saved and the env flag,
 * for the admin page.
 */
async function getAiSettings({ withSaved = false } = {}) {
  await refreshIfStale();
  const effective = { ask: AI_ENABLED && saved.ask, summaries: AI_ENABLED && saved.summaries };
  return withSaved ? { ...effective, saved: { ...saved }, envEnabled: AI_ENABLED } : effective;
}

/** Whether one feature ("ask" or "summaries") is on. */
async function isAiFeatureEnabled(feature) {
  return (await getAiSettings())[feature] === true;
}

/**
 * Saves a change to one or more switches, e.g. `{ ask: false }`. Unknown keys and
 * non-boolean values are refused. Returns the new saved switches.
 */
async function setAiSettings(patch) {
  const keys = Object.keys(patch ?? {});
  if (!keys.length) throw badRequest("Nothing to change.", "BAD_SETTINGS");
  for (const key of keys) {
    if (!FEATURES.includes(key)) throw badRequest(`Unknown setting: ${key}`, "BAD_SETTINGS");
    if (typeof patch[key] !== "boolean") throw badRequest(`${key} must be true or false`, "BAD_SETTINGS");
  }
  // Write only what changed, so a stale copy here can't undo a change made elsewhere.
  await settingsDoc().set(patch, { merge: true });
  changeCount += 1;
  saved = { ...saved, ...patch };
  return { ...saved };
}

/** For tests: set the saved switches and mark them fresh. */
function _setForTest(values) {
  saved = clean(values);
  loadedAt = Date.now();
}

module.exports = { getAiSettings, isAiFeatureEnabled, setAiSettings, FEATURES, _setForTest };
