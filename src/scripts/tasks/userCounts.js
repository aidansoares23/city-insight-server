const { db } = require("../../config/firebase");

/**
 * Rebuilds `users/{uid}.reviewCount` from the reviews collection. The review write
 * path keeps it current; run this once to fill it in, or if it ever drifts.
 * Only existing user docs are written (a deleted account's doc is never recreated).
 *
 * @param {{ dryRun?: boolean }} [options]
 * @returns {Promise<{ users: number, changed: string[] }>}
 */
async function taskUserCounts({ dryRun = false } = {}) {
  const [reviewsSnap, usersSnap] = await Promise.all([
    db.collection("reviews").select("userId").get(),
    db.collection("users").select("reviewCount").get(),
  ]);
  const counts = new Map();
  for (const d of reviewsSnap.docs) {
    const uid = d.get("userId");
    if (uid) counts.set(uid, (counts.get(uid) || 0) + 1);
  }

  const changed = [];
  for (const u of usersSnap.docs) {
    const want = counts.get(u.id) || 0;
    if (u.get("reviewCount") === want) continue;
    changed.push(u.id);
    console.log(`${dryRun ? "[dry-run] " : ""}[user-counts] ${u.id}: ${u.get("reviewCount") ?? "unset"} → ${want}`);
    if (!dryRun) await u.ref.update({ reviewCount: want });
  }
  console.log(`✅ user-counts: ${changed.length} of ${usersSnap.size} users ${dryRun ? "would change" : "updated"} (${reviewsSnap.size} reviews).`);
  return { users: usersSnap.size, changed };
}

module.exports = { taskUserCounts };
