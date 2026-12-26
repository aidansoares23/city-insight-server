const { test } = require("node:test");
const assert = require("node:assert/strict");
const { cleanUserText } = require("../src/lib/userText");

test("cleanUserText removes invisible and direction-changing characters", () => {
  assert.equal(cleanUserText("a\u200Bb\u202Ec\u2066d\uFEFFe\u0007f\u00ADg"), "abcdefg");
});

test("cleanUserText keeps newlines, tabs, emoji sequences and joiners", () => {
  assert.equal(cleanUserText("one\r\ntwo\tthree"), "one\ntwo\tthree");
  assert.equal(cleanUserText("family 👨\u200D👩\u200D👧"), "family 👨\u200D👩\u200D👧");
  assert.equal(cleanUserText("می\u200Cخواهم"), "می\u200Cخواهم");
});

test("cleanUserText trims, normalizes and ignores non-strings", () => {
  assert.equal(cleanUserText("  cafe\u0301  "), "café");
  assert.equal(cleanUserText(null), "");
  assert.equal(cleanUserText(42), "");
  assert.equal(cleanUserText("\u200B \u200B"), "");
});
