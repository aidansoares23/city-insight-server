// Copies production data into the local Firestore emulator, so `npm run dev` works
// on real cities, scores and reviews without being able to change production.
//
// Run: npm run dev:seed   (starts the emulator, runs this, saves to .emulator-data/)
//
// Reads production with the service account in FIREBASE_SERVICE_ACCOUNT_PATH and
// writes ONLY to the emulator. Skipped on purpose: AI logs, chats, quotas and usage.

require("dotenv").config({ quiet: true });

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
if (!emulatorHost || !/^(localhost|127\.0\.0\.1):\d+$/.test(emulatorHost)) {
  console.error("seedEmulator: run through `npm run dev:seed` (needs a local FIRESTORE_EMULATOR_HOST).");
  process.exit(1);
}
// The Admin SDK sends every Firestore client to FIRESTORE_EMULATOR_HOST while it is set.
// Unset it so the production client really reads production; the emulator client below
// is pointed at the emulator explicitly.
delete process.env.FIRESTORE_EMULATOR_HOST;

const fs = require("node:fs");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

const COLLECTIONS = [
  "cities",
  "city_attractions",
  "city_metrics",
  "city_stats",
  "city_summaries",
  "livability_config",
  "reviews",
  "review_reactions",
  "users",
];

const serviceAccount = JSON.parse(fs.readFileSync(process.env.FIREBASE_SERVICE_ACCOUNT_PATH, "utf8"));
const prodApp = initializeApp({ credential: cert(serviceAccount) }, "prod-read");
const emuApp = initializeApp({ projectId: serviceAccount.project_id }, "emulator");

const prod = getFirestore(prodApp);
const emu = getFirestore(emuApp);
emu.settings({ host: emulatorHost, ssl: false });

/** Copies one collection, and every subcollection under its documents, into the emulator. */
async function copyCollection(prodRef, emuRef) {
  const snap = await prodRef.get();
  let copied = 0;
  for (let i = 0; i < snap.docs.length; i += 400) {
    const batch = emu.batch();
    for (const doc of snap.docs.slice(i, i + 400)) batch.set(emuRef.doc(doc.id), doc.data());
    await batch.commit();
  }
  copied += snap.size;
  for (const doc of snap.docs) {
    for (const sub of await doc.ref.listCollections()) {
      copied += await copyCollection(sub, emuRef.doc(doc.id).collection(sub.id));
    }
  }
  return copied;
}

(async () => {
  for (const name of COLLECTIONS) {
    const n = await copyCollection(prod.collection(name), emu.collection(name));
    console.log(`  ${name}: ${n} docs`);
  }
  console.log("Copied production data into the emulator. Saved to .emulator-data/ on exit.");
  process.exit(0);
})().catch((err) => {
  console.error("seedEmulator failed:", err.message);
  process.exit(1);
});
