// test/lib.textFilter.test.js
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { hasBlockedWords, hasBlockedWordsInName } = require("../src/lib/textFilter");
const { cities } = require("../src/scripts/data/cityCounties.json");

describe("hasBlockedWords", () => {
  it("blocks slurs, including look-alike spellings", () => {
    for (const text of ["n1gger", "you fag", "faggot", "kike", "spic", "go home wetback", "gooks", "coon"]) {
      assert.equal(hasBlockedWords(text), true, text);
    }
  });

  it("blocks sexual terms and insults aimed at people", () => {
    for (const text of ["what a b1tch", "whore", "slut", "cunt", "porn"]) {
      assert.equal(hasBlockedWords(text), true, text);
    }
  });

  it("allows everyday swearing about things", () => {
    for (const text of ["the traffic is fucking awful", "shit parking downtown", "pain in the ass to get to"]) {
      assert.equal(hasBlockedWords(text), false, text);
    }
  });

  it("allows real places and ordinary words that contain a listed word", () => {
    const fine = [
      "Middlesex", "Sussex County", "Essex", "Scunthorpe", "Cumberland", "Intercourse, PA",
      "Dickinson, ND", "Fort Dick, CA", "Hooker Oak park in Chico", "Rio Negro", "Penistone",
      "Rapelje, MT", "Cumming, GA", "Coxsackie", "Titusville", "Hancock", "Spokane", "Anaheim",
      "analysis", "assessment", "therapist", "grapes", "scattered", "title", "raccoons in the yard",
      "a tycoon", "flame retardant", "spice market", "Japanese garden",
    ];
    for (const text of fine) assert.equal(hasBlockedWords(text), false, text);
  });

  it("allows every city and county the site covers", () => {
    for (const [slug, county] of Object.entries(cities)) {
      const name = slug.replace(/-[a-z]{2}$/, "").replace(/-/g, " ");
      assert.equal(hasBlockedWords(name), false, name);
      assert.equal(hasBlockedWords(county), false, county);
    }
  });

  it("ignores non-strings", () => {
    assert.equal(hasBlockedWords(null), false);
    assert.equal(hasBlockedWords(undefined), false);
    assert.equal(hasBlockedWords(42), false);
  });
});

describe("hasBlockedWordsInName", () => {
  it("also blocks everyday swearing", () => {
    assert.equal(hasBlockedWordsInName("FuckThisTown"), true);
    assert.equal(hasBlockedWordsInName("shithead"), true);
  });

  it("allows ordinary names", () => {
    for (const name of ["Dick Johnson", "Cassidy", "Pat Hooker", "Sasha", "Glasscock", "Cummings", "E. E. Cummings"]) {
      assert.equal(hasBlockedWordsInName(name), false, name);
    }
  });
});
