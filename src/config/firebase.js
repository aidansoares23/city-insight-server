const path = require("node:path");
const { initializeApp, getApps, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp, FieldPath } = require("firebase-admin/firestore");

/**
 * Initializes Firebase Admin SDK once (idempotent).
 * Reads `FIREBASE_SERVICE_ACCOUNT_PATH` from env; resolves relative paths against `cwd()`.
 * When `FIRESTORE_EMULATOR_HOST` is set the Admin SDK automatically routes all
 * Firestore traffic to the local emulator — no real quota is consumed.
 * Throws if the env var is missing.
 */
function initFirebaseAdmin() {
  if (getApps().length) return;

  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;

  if (!serviceAccountPath) {
    throw new Error(
      "Missing FIREBASE_SERVICE_ACCOUNT_PATH in .env (absolute path to your serviceAccountKey.json)"
    );
  }

  const absolutePath = path.isAbsolute(serviceAccountPath)
    ? serviceAccountPath
    : path.join(process.cwd(), serviceAccountPath);

  initializeApp({ credential: cert(require(absolutePath)) });

  if (process.env.FIRESTORE_EMULATOR_HOST) {
    console.log(
      `[firebase] Firestore → emulator at ${process.env.FIRESTORE_EMULATOR_HOST}`
    );
  } else if (!["production", "test"].includes(process.env.NODE_ENV)) {
    console.warn(
      "[firebase] Firestore → PRODUCTION database. Anything you post or edit here is live. " +
        "Use `npm run dev` for the local emulator."
    );
  }
}

initFirebaseAdmin();

const db = getFirestore();

/**
 * firebase-admin 13+ dropped the namespaced `admin.firestore.*` API. The app's code uses
 * `admin.firestore.FieldValue` / `Timestamp` / `FieldPath` from here, so this keeps that
 * shape on top of the modular exports.
 */
const admin = { firestore: { FieldValue, Timestamp, FieldPath } };

module.exports = { admin, db };
