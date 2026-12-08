// Rebuilds the local emulator copy from JSON backups in ../backups/ without reading
// production (useful when the production read quota is spent). Run through:
//   firebase emulators:exec --only firestore --project city-insight-59eb8 \
//     --export-on-exit .emulator-data.new "node src/scripts/restoreEmulatorFromBackups.js"
// Keeps only real (Google id) users and their reviews, reactions and favorites,
// then rescores livability inside the emulator.
require("dotenv").config({ quiet: true });
if (!/^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")) {
  console.error("restoreEmulatorFromBackups: run inside `firebase emulators:exec` (needs a local FIRESTORE_EMULATOR_HOST).");
  process.exit(1);
}
const path = require("node:path");
const { db } = require("../config/firebase");
const { Timestamp } = require("firebase-admin/firestore");

const BACKUPS = path.resolve(__dirname, "../../../backups");
const load = (name) => require(path.join(BACKUPS, name));

/** Backups store timestamps as { _ts: iso } or { _seconds, _nanoseconds }; turn them back into Timestamps. */
function revive(value) {
  if (Array.isArray(value)) return value.map(revive);
  if (value && typeof value === "object") {
    if (typeof value._ts === "string") return Timestamp.fromDate(new Date(value._ts));
    if (typeof value._seconds === "number") return new Timestamp(value._seconds, value._nanoseconds || 0);
    // Some backups flattened timestamps to ISO strings; fields named *At were Timestamps.
    const isIso = (v) => typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v);
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, /At$/.test(k) && isIso(v) ? Timestamp.fromDate(new Date(v)) : revive(v)]),
    );
  }
  return value;
}

/** Accepts { id: data } or [{ id, ...data }]. */
function entries(coll) {
  if (Array.isArray(coll)) return coll.map(({ id, ...data }) => [id, data]);
  return Object.entries(coll || {});
}

async function writeAll(name, pairs) {
  for (let i = 0; i < pairs.length; i += 400) {
    const batch = db.batch();
    for (const [id, data] of pairs.slice(i, i + 400)) batch.set(db.collection(name).doc(id), revive(data));
    await batch.commit();
  }
  console.log(`  ${name}: ${pairs.length}`);
}

(async () => {
  const v2 = load("2026-12-08-after-v2.json");
  const v3 = load("2026-12-08-before-v3.json");
  const full = load("2026-12-08-before-seed-removal.json").collections;

  const realUser = (id) => /^\d{10,}$/.test(id);
  const users = entries(full.users).filter(([id]) => realUser(id));
  const userIds = new Set(users.map(([id]) => id));
  const reviews = entries(full.reviews).filter(([, r]) => userIds.has(r.userId));
  const reviewIds = new Set(reviews.map(([id]) => id));
  const reactions = entries(full.review_reactions).filter(([, r]) => userIds.has(r.userId) && reviewIds.has(r.reviewId));

  await writeAll("cities", entries(v2.cities));
  await writeAll("city_metrics", entries(v2.city_metrics));
  await writeAll("city_stats", entries(v3.city_stats));
  await writeAll("livability_config", [["norms", v3.norms]]);
  await writeAll("users", users);
  await writeAll("reviews", reviews);
  await writeAll("review_reactions", reactions);
  // Saved as { uid: { favoriteId: data } } (or an array of { id, ...data }).
  let favoriteCount = 0;
  for (const [uid, favs] of entries(full["users/*/favorites"]).filter(([uid]) => userIds.has(uid))) {
    for (const [favId, data] of entries(favs)) {
      await db.collection("users").doc(uid).collection("favorites").doc(favId).set(revive(data));
      favoriteCount += 1;
    }
  }
  console.log(`  users/*/favorites: ${favoriteCount}`);

  const { refreshAllLivability } = require("../services/livabilityRefresh");
  const { cityIds } = await refreshAllLivability();
  console.log(`Rescored ${cityIds.length} cities in the emulator.`);
  process.exit(0);
})().catch((err) => {
  console.error("restore failed:", err);
  process.exit(1);
});
