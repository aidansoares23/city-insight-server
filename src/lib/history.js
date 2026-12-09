const { admin, db } = require("../config/firebase");

/**
 * A short, timestamped change history kept under a document: the last KEEP_CHANGES
 * changes (older ones are deleted), so data refreshes can be checked and undone by
 * hand without the history growing forever.
 */
const KEEP_CHANGES = 5;
/** Sync runs kept in `data_runs` (one document per run, listing what it changed). */
const KEEP_RUNS = 20;
const MAX_CHANGES_PER_RUN = 400; // keeps a run document far under Firestore's 1 MB

// Changes recorded since the last flushRun, so a whole sync shows up as one entry.
let pending = [];

/** Adds one city's change to the current run (recordChange does this itself). */
function noteRunChange({ cityId, kind, prev = null, next = null }) {
  pending.push({ cityId, kind, prev, next });
}

/**
 * Writes the changes noted since the last flush as one `data_runs` entry (if there
 * were any) and prunes to the newest KEEP_RUNS. Called at the end of each CLI
 * command and each server-side bulk job.
 */
async function flushRun(source) {
  if (!pending.length) return null;
  const changes = pending;
  pending = [];
  const col = db.collection("data_runs");
  const ref = await col.add({
    source,
    at: admin.firestore.FieldValue.serverTimestamp(),
    changeCount: changes.length,
    cityCount: new Set(changes.map((c) => c.cityId)).size,
    truncated: changes.length > MAX_CHANGES_PER_RUN,
    changes: changes.slice(0, MAX_CHANGES_PER_RUN),
  });
  const old = await col.orderBy("at", "desc").offset(KEEP_RUNS).get();
  if (!old.empty) await Promise.all(old.docs.map((d) => d.ref.delete()));
  return ref.id;
}

/** The newest sync runs, newest first, with ISO timestamps. */
async function readRuns(limit = KEEP_RUNS) {
  const snap = await db.collection("data_runs").orderBy("at", "desc").limit(limit).get();
  return snap.docs.map((d) => {
    const data = d.data();
    return { id: d.id, ...data, at: data.at?.toDate?.()?.toISOString?.() ?? null };
  });
}

/**
 * Adds `entry` (with a server timestamp) to `docRef/<name>` and prunes to the newest
 * KEEP_CHANGES. Costs one write plus about KEEP_CHANGES reads.
 */
async function recordChange(docRef, entry, { name = "history", keep = KEEP_CHANGES } = {}) {
  const col = docRef.collection(name);
  await col.add({ ...entry, syncedAt: admin.firestore.FieldValue.serverTimestamp() });
  noteRunChange({ cityId: docRef.id, kind: entry.pipeline ?? name, prev: entry.prevValues ?? null, next: entry.newValues ?? null });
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

module.exports = { recordChange, readChanges, noteRunChange, flushRun, readRuns, KEEP_CHANGES, KEEP_RUNS };
