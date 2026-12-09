const { admin } = require("../config/firebase");

/**
 * A short, timestamped change history kept under a document: the last KEEP_CHANGES
 * changes (older ones are deleted), so data refreshes can be checked and undone by
 * hand without the history growing forever.
 */
const KEEP_CHANGES = 5;

/**
 * Adds `entry` (with a server timestamp) to `docRef/<name>` and prunes to the newest
 * KEEP_CHANGES. Costs one write plus about KEEP_CHANGES reads.
 */
async function recordChange(docRef, entry, { name = "history", keep = KEEP_CHANGES } = {}) {
  const col = docRef.collection(name);
  await col.add({ ...entry, syncedAt: admin.firestore.FieldValue.serverTimestamp() });
  const old = await col.orderBy("syncedAt", "desc").offset(keep).get();
  if (!old.empty) await Promise.all(old.docs.map((d) => d.ref.delete()));
}

/** The newest entries, newest first, with ISO timestamps. */
async function readChanges(docRef, { name = "history", limit = KEEP_CHANGES } = {}) {
  const snap = await docRef.collection(name).orderBy("syncedAt", "desc").limit(limit).get();
  return snap.docs.map((d) => {
    const data = d.data();
    return { ...data, syncedAt: data.syncedAt?.toDate?.()?.toISOString?.() ?? null };
  });
}

module.exports = { recordChange, readChanges, KEEP_CHANGES };
