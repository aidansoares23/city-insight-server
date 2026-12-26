/**
 * Cleans free text people type for others to read (reviews, questions, answers, report
 * notes, display names) before it's checked and stored. React escapes it on display, so
 * this isn't about HTML: it removes characters that are invisible or change how text
 * around them is shown, so a post reads the way it's stored.
 *
 * Removed: control characters other than tab and newline, zero-width space and word
 * joiners, the byte-order mark, soft hyphens, and the bidirectional embedding, override
 * and isolate marks (U+202A–202E, U+2066–2069), which can flip a line to read backwards.
 * Kept: zero-width joiner and non-joiner (emoji sequences, Persian and Indic scripts).
 * Line endings become "\n" and the text is NFC-normalized and trimmed.
 */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/** The cleaned string, or "" for anything that isn't a string. */
function cleanUserText(value) {
  if (typeof value !== "string") return "";
  return value.normalize("NFC").replace(/\r\n?/g, "\n").replace(INVISIBLE, "").trim();
}

module.exports = { cleanUserText };
