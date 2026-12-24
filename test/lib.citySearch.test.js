// Finding cities by what people type: names, slugs and aliases ("SLO", "S.L.O.", "sm").
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeQuery, searchCities, mentionsCity } = require("../src/lib/citySearch");
const { NICKNAMES, aliasesFor } = require("../src/lib/cityAliases");
const counties = require("../src/scripts/data/cityCounties.json");

const COVERED = Object.keys(counties.cities ?? counties);
const nameOf = (slug) => slug.replace(/-ca$/, "").split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
const ROWS = COVERED.map((id) => ({ id, slug: id, name: nameOf(id), state: "CA", aliases: aliasesFor(id, nameOf(id)) }));
const names = (q) => searchCities(ROWS, q).map((m) => m.row.name);

describe("normalizeQuery", () => {
  it("lowercases, drops periods and a trailing state", () => {
    assert.equal(normalizeQuery("S.L.O."), "slo");
    assert.equal(normalizeQuery("  L.A., CA "), "la");
    assert.equal(normalizeQuery("Santa Monica, California"), "santa monica");
    assert.equal(normalizeQuery("san-luis_obispo"), "san luis obispo");
  });
});

describe("searchCities", () => {
  it("finds San Luis Obispo from SLO, slo, S.L.O. and SLO town", () => {
    for (const q of ["SLO", "slo", "S.L.O.", "SLO Town", "slo, ca"]) assert.equal(names(q)[0], "San Luis Obispo", q);
  });

  it("returns every city an alias could mean, marked as an alias match", () => {
    const top = searchCities(ROWS, "sm").filter((m) => m.matchedAlias === "sm").map((m) => m.row.name);
    assert.deepEqual(top.sort(), ["San Marcos", "San Mateo", "Santa Maria", "Santa Monica"]);
  });

  it("knows the big nicknames", () => {
    assert.equal(names("LA")[0], "Los Angeles");
    assert.equal(names("SF")[0], "San Francisco");
    assert.equal(names("sacto")[0], "Sacramento");
    assert.equal(names("frisco")[0], "San Francisco");
    assert.equal(names("HB")[0], "Huntington Beach");
  });

  it("ranks an exact slug, then an exact name, above prefixes and contains", () => {
    assert.equal(names("san-jose-ca")[0], "San Jose");
    assert.equal(names("san jose")[0], "San Jose");
    const santa = names("santa");
    assert.ok(santa.length >= 6 && santa.every((n) => n.toLowerCase().includes("santa")));
    assert.equal(names("vista")[0], "Vista");
    assert.ok(names("vista").includes("Chula Vista"));
  });

  it("doesn't match short fragments inside words, or nothing", () => {
    assert.equal(names("").length, 0);
    assert.ok(!names("an").includes("Fresno"));
    assert.deepEqual(names("zzzz"), []);
  });
});

describe("mentionsCity", () => {
  it("spots names and distinctive aliases as whole words", () => {
    assert.equal(mentionsCity("Is SLO walkable?", ROWS), true);
    assert.equal(mentionsCity("rent in sacto vs sf", ROWS), true);
    assert.equal(mentionsCity("is San Jose safe", ROWS), true);
    assert.equal(mentionsCity("safest cities to live", ROWS), false, '"to" is Thousand Oaks only in a search box');
    assert.equal(mentionsCity("slowest commute", ROWS), false);
  });
});

describe("alias data", () => {
  it("every hand-written alias belongs to a city we cover", () => {
    for (const slug of Object.keys(NICKNAMES)) assert.ok(COVERED.includes(slug), slug);
  });

  it("aliases are stored normalized and never repeat the city's own name", () => {
    for (const row of ROWS) {
      for (const a of row.aliases) {
        assert.equal(a, normalizeQuery(a), `${row.id}: ${a}`);
        assert.notEqual(a, normalizeQuery(row.name));
      }
    }
  });

  it("generates initials and the run-together name for multi-word cities only", () => {
    assert.deepEqual(aliasesFor("santa-monica-ca", "Santa Monica"), ["sm", "santamonica"]);
    assert.deepEqual(aliasesFor("fresno-ca", "Fresno"), []);
  });
});
