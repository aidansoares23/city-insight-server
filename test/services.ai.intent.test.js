// Tests the real intent-detection and prompt helpers used by the AI agent.
// (These used to be tested against a copy pasted into the test file, which had
// already drifted from the source.)
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  detectRankingMetric,
  detectRankingOrder,
  mentionsKnownCity,
  detectStateFilter,
} = require("../src/services/ai/intent");
const { sanitizeCityLine, cityLinesFromRows, buildSystemPrompt } = require("../src/services/ai/prompt");

// ─── detectRankingMetric ──────────────────────────────────────────────────────

test("detectRankingMetric: no ranking word → null", () => {
  assert.equal(detectRankingMetric("tell me about Portland"), null);
  assert.equal(detectRankingMetric("compare two cities"), null);
  assert.equal(detectRankingMetric("what is the population of Austin"), null);
});

test("detectRankingMetric: 'which' does NOT trigger ranking", () => {
  assert.equal(detectRankingMetric("which city is walkable"), null);
  assert.equal(detectRankingMetric("which neighborhoods are safe in Austin"), null);
});

test("detectRankingMetric: 'safest' maps to safetyScore", () => {
  assert.equal(detectRankingMetric("what is the safest city"), "safetyScore");
});

test("detectRankingMetric: 'most affordable' maps to affordability", () => {
  assert.equal(detectRankingMetric("most affordable cities"), "affordability");
  assert.equal(detectRankingMetric("most affordable rent"), "affordability");
  // 'cheapest' alone has no gate word — null by design
  assert.equal(detectRankingMetric("cheapest city"), null);
});

test("detectRankingMetric: 'best livability' maps to livabilityScore", () => {
  assert.equal(detectRankingMetric("best livability score"), "livabilityScore");
});

test("detectRankingMetric: 'most walkable' maps to walkabilityAvg", () => {
  assert.equal(detectRankingMetric("most walkable city"), "walkabilityAvg");
});

test("detectRankingMetric: 'cleanest' needs a gate word", () => {
  assert.equal(detectRankingMetric("top cleanest city in California"), "cleanlinessAvg");
  assert.equal(detectRankingMetric("cleanest city in California"), null);
});

test("detectRankingMetric: 'top rated' maps to overallAvg", () => {
  assert.equal(detectRankingMetric("top rated cities"), "overallAvg");
  assert.equal(detectRankingMetric("highest rated"), "overallAvg");
});

test("detectRankingMetric: 'most reviews' maps to reviewCount", () => {
  assert.equal(detectRankingMetric("most reviews"), "reviewCount");
  assert.equal(detectRankingMetric("most rated city"), "reviewCount");
});

test("detectRankingMetric: 'least' is a gate word", () => {
  assert.equal(detectRankingMetric("least walkable city"), "walkabilityAvg");
});

// ─── detectRankingOrder ───────────────────────────────────────────────────────

test("detectRankingOrder: worst/least/lowest/bottom → asc, otherwise desc", () => {
  assert.equal(detectRankingOrder("worst safety"), "asc");
  assert.equal(detectRankingOrder("least livable"), "asc");
  assert.equal(detectRankingOrder("lowest rent"), "asc");
  assert.equal(detectRankingOrder("bottom 5"), "asc");
  assert.equal(detectRankingOrder("best city"), "desc");
});

// ─── detectStateFilter ────────────────────────────────────────────────────────

test("detectStateFilter: full state name → abbreviation", () => {
  assert.equal(detectStateFilter("safest cities in california"), "CA");
  assert.equal(detectStateFilter("Cities in Oregon"), "OR");
  assert.equal(detectStateFilter("texas cities"), "TX");
});

test("detectStateFilter: abbreviation with 'in' context", () => {
  assert.equal(detectStateFilter("safest city in TX"), "TX");
  assert.equal(detectStateFilter("best cities in OR"), "OR");
});

test("detectStateFilter: abbreviation with 'cities' suffix", () => {
  assert.equal(detectStateFilter("CA cities"), "CA");
});

test("detectStateFilter: city-state pair pattern", () => {
  assert.equal(detectStateFilter("Portland, OR"), "OR");
  assert.equal(detectStateFilter("San Francisco, CA"), "CA");
});

test("detectStateFilter: bare two-letter token without context → null", () => {
  assert.equal(detectStateFilter("AI is interesting"), null);
  assert.equal(detectStateFilter("UI design"), null);
});

test("detectStateFilter: no state mention → null", () => {
  assert.equal(detectStateFilter("what is the safest city"), null);
  assert.equal(detectStateFilter("best walkable places"), null);
});

// ─── prompt helpers ───────────────────────────────────────────────────────────

test("sanitizeCityLine: strips prompt-injection characters", () => {
  assert.equal(sanitizeCityLine('San Francisco<script>alert("x")</script>'), "San Franciscoscriptalert(x)script");
  assert.equal(sanitizeCityLine("Portland; DROP TABLE cities;"), "Portland DROP TABLE cities");
  assert.equal(sanitizeCityLine("Città di Roma"), "Citt di Roma");
});

test("sanitizeCityLine: preserves normal city names", () => {
  assert.equal(sanitizeCityLine("San Francisco, CA"), "San Francisco, CA");
});

test("sanitizeCityLine: truncates at 100 characters", () => {
  assert.equal(sanitizeCityLine("A".repeat(150)).length, 100);
});

test("sanitizeCityLine: handles non-string input", () => {
  assert.equal(sanitizeCityLine(null), "null");
  assert.equal(sanitizeCityLine(42), "42");
});

test("cityLinesFromRows: sorted so the prompt prefix is stable for caching", () => {
  const lines = cityLinesFromRows([
    { name: "San Jose", state: "CA" },
    { name: "Fresno", state: "CA" },
  ]);
  assert.deepEqual(lines, ["Fresno, CA", "San Jose, CA"]);
});

test("buildSystemPrompt: one cacheable block listing every city", () => {
  const [block, ...rest] = buildSystemPrompt(["Fresno, CA", "San Jose, CA"]);
  assert.equal(rest.length, 0);
  assert.deepEqual(block.cache_control, { type: "ephemeral" });
  assert.match(block.text, /\(2\)/);
  assert.match(block.text, /Fresno, CA\nSan Jose, CA/);
});

test("detectRankingOrder: rent and crime words read the right way", () => {
  assert.equal(detectRankingOrder("lowest rent", "affordability"), "desc");
  assert.equal(detectRankingOrder("cheapest city", "affordability"), "desc");
  assert.equal(detectRankingOrder("least expensive city", "affordability"), "desc");
  assert.equal(detectRankingOrder("most expensive city", "affordability"), "asc");
  assert.equal(detectRankingOrder("highest rent", "affordability"), "asc");
  assert.equal(detectRankingOrder("least affordable", "affordability"), "asc");
  assert.equal(detectRankingOrder("lowest crime", "safetyScore"), "desc");
  assert.equal(detectRankingOrder("most crime", "safetyScore"), "asc");
  assert.equal(detectRankingOrder("most dangerous city", "safetyScore"), "asc");
  assert.equal(detectRankingOrder("safest city", "safetyScore"), "desc");
});

test("mentionsKnownCity: whole names only", () => {
  const rows = [{ name: "San Jose" }, { name: "Irvine" }];
  assert.equal(mentionsKnownCity("Is San Jose safe?", rows), true);
  assert.equal(mentionsKnownCity("irvine vs others", rows), true);
  assert.equal(mentionsKnownCity("safest city", rows), false);
  assert.equal(mentionsKnownCity("San Joseph", rows), false);
  const withAlias = [{ name: "San Luis Obispo", aliases: ["slo", "to"] }];
  assert.equal(mentionsKnownCity("is SLO walkable", withAlias), true);
  assert.equal(mentionsKnownCity("best places to live", withAlias), false);
});
