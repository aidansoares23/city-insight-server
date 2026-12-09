require("dotenv").config();

/**
 * Initializes the Firebase Admin SDK for the CLI (the same setup the server uses:
 * src/config/firebase.js, which reads FIREBASE_SERVICE_ACCOUNT_PATH). Idempotent.
 * @returns {{ admin: object, db: import("firebase-admin/firestore").Firestore }}
 */
function initAdmin() {
  return require("../../config/firebase");
}

module.exports = { initAdmin };
