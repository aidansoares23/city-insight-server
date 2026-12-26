// Ask's newer tools: local knowledge, things to do, weather by month, drive times.
// Cities resolve from cached rows (names, slugs, aliases); services are faked.
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

const ROWS = [
  { id: "davis-ca", name: "Davis", state: "CA", lat: 38.54, lng: -121.74, reviewCount: 4, aliases: [] },
  { id: "sacramento-ca", name: "Sacramento", state: "CA", lat: 38.58, lng: -121.49, reviewCount: 9, aliases: ["sac", "sacto"] },
  { id: "santa-monica-ca", name: "Santa Monica", state: "CA", lat: 34.02, lng: -118.49, aliases: ["sm"] },
  { id: "san-mateo-ca", name: "San Mateo", state: "CA", lat: 37.56, lng: -122.32, aliases: ["sm"] },
];

let questions;
let timesCalls;
function load({ times = { "sacramento-ca": { minutes: 22, miles: 15 } }, estimated = false } = {}) {
  timesCalls = [];
  setMock("src/services/cityService.js", {
    fetchAllCityRows: async () => ROWS,
    getCityDetails: async (id) => ({ stats: { topTags: id === "davis-ca" ? [{ tag: "bike-friendly", count: 3 }] : [] } }),
    getCityAttractions: async () => ({
      source: "OpenStreetMap",
      categories: {
        attractions: Array.from({ length: 7 }, (_, i) => ({ name: `Place ${i}`, categories: ["Museum"], address: "1 Main St", lat: 1, fsqId: "x" })),
        restaurants: [{ name: "Burgers", categories: ["Burger"] }],
        outdoors: [],
        nightlife: [],
      },
    }),
  });
  setMock("src/services/questionService.js", { listQuestions: async () => questions });
  setMock("src/services/driveTimeService.js", {
    timesFrom: async (origin) => {
      timesCalls.push(origin.id);
      return { times, estimated };
    },
  });
  return fresh("src/services/ai/moreTools.js");
}

beforeEach(() => {
  questions = [
    { id: "q1", text: "Is it hard to find a rental near campus?", answers: [] },
    { id: "q2", text: "How are the bike lanes?", answers: [{ text: "Great, bike everywhere.", connection: "live" }] },
    { id: "q3", text: "Best neighborhood for families?", answers: [{ text: "x".repeat(900), connection: "lived" }] },
  ];
});

describe("resolveCity", () => {
  it("resolves names, slugs and aliases from the cached rows", async () => {
    const { resolveCity } = load();
    assert.equal((await resolveCity("Sacto")).row.id, "sacramento-ca");
    assert.equal((await resolveCity("davis-ca")).row.id, "davis-ca");
    assert.equal((await resolveCity("Atlantis")).error.found, false);
  });

  it("an alias several cities share is ambiguous, with the candidates", async () => {
    const { resolveCity } = load();
    const { error } = await resolveCity("SM");
    assert.equal(error.ambiguous, true);
    assert.deepEqual(error.candidates.sort(), ["San Mateo, CA", "Santa Monica, CA"]);
  });
});

describe("getLocalKnowledge", () => {
  it("returns answered questions with where the answerer stands, open count and top tags", async () => {
    const { getLocalKnowledge } = load();
    const r = await getLocalKnowledge("Davis");
    assert.equal(r.found, true);
    assert.deepEqual(r.city, { slug: "davis-ca", name: "Davis", state: "CA" });
    assert.equal(r.answeredQuestions.length, 2);
    assert.equal(r.answeredQuestions[0].answers[0].from, "live");
    assert.equal(r.openQuestions, 1);
    assert.deepEqual(r.topTags, [{ tag: "bike-friendly", count: 3 }]);
  });

  it("clips long answers and never includes user ids", async () => {
    questions[2].answers[0].userId = "secret-uid";
    const { getLocalKnowledge } = load();
    const r = await getLocalKnowledge("Davis");
    assert.ok(r.answeredQuestions[1].answers[0].text.length <= 400);
    assert.ok(!JSON.stringify(r).includes("secret-uid"));
  });

  it("passes not-found through", async () => {
    const { getLocalKnowledge } = load();
    assert.equal((await getLocalKnowledge("Gotham")).found, false);
  });
});

describe("getThingsToDo", () => {
  it("returns up to 5 per category with just name, kind and address", async () => {
    const { getThingsToDo } = load();
    const r = await getThingsToDo("Davis");
    assert.equal(r.categories.attractions.length, 5);
    assert.deepEqual(r.categories.attractions[0], { name: "Place 0", kind: "Museum", address: "1 Main St" });
    assert.deepEqual(Object.keys(r.categories), ["attractions", "restaurants", "outdoors", "nightlife"]);
  });

  it("narrows to one category, and ignores an unknown one", async () => {
    const { getThingsToDo } = load();
    assert.deepEqual(Object.keys((await getThingsToDo("Davis", "restaurants")).categories), ["restaurants"]);
    assert.equal(Object.keys((await getThingsToDo("Davis", "casinos")).categories).length, 4);
  });
});

describe("getWeatherByMonth", () => {
  it("returns all twelve months from the NOAA file, or one", async () => {
    const { getWeatherByMonth } = load();
    const all = await getWeatherByMonth("Sacramento");
    assert.equal(all.months.length, 12);
    assert.equal(all.months[0].month, "January");
    const aug = await getWeatherByMonth("Sacramento", 8);
    assert.equal(aug.months.length, 1);
    assert.equal(aug.months[0].month, "August");
    assert.ok(aug.months[0].highF > aug.months[0].lowF);
  });

  it("an out-of-range month means all twelve", async () => {
    const { getWeatherByMonth } = load();
    assert.equal((await getWeatherByMonth("Sacramento", 13)).months.length, 12);
  });
});

describe("driveTimes", () => {
  it("looks up times once from the origin and resolves each destination", async () => {
    const { driveTimes } = load();
    const r = await driveTimes("Davis", ["sacto", "Davis", "Gotham", "Santa Monica"]);
    assert.deepEqual(timesCalls, ["davis-ca"]);
    assert.equal(r.estimated, false);
    assert.deepEqual(r.to[0], { slug: "sacramento-ca", name: "Sacramento", state: "CA", minutes: 22, miles: 15 });
    assert.equal(r.to[1].minutes, 0);
    assert.equal(r.to[2].found, false);
    assert.equal(r.to[3].minutes, null);
  });

  it("says when times are estimated", async () => {
    const { driveTimes } = load({ estimated: true });
    const r = await driveTimes("Davis", ["Sacramento"]);
    assert.equal(r.estimated, true);
    assert.match(r.note, /Estimated/);
  });

  it("caps destinations at 6, and reports an unknown origin", async () => {
    const { driveTimes } = load();
    const r = await driveTimes("Davis", Array(9).fill("Sacramento"));
    assert.equal(r.to.length, 6);
    assert.equal((await driveTimes("Gotham", ["Davis"])).which, "from");
  });
});
