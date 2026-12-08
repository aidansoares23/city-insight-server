/**
 * Firestore document ids we accept from URLs: review ids are hex HMACs, user ids are
 * Google subject ids. Anything else (a `/` from `%2F`, `..`, `__x__`, huge strings)
 * would make Firestore throw, turning a typo into a 500 and an error_logs entry.
 */
const DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether `id` is safe to use as a single Firestore document id. */
function isDocId(id) {
  return typeof id === "string" && DOC_ID_RE.test(id);
}

module.exports = { DOC_ID_RE, isDocId };
