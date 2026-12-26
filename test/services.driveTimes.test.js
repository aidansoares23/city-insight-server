// Drive times: OSRM table parsing, the Firestore/memory cache, the straight-line fallback.
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

const ROWS = [
  { id: "davis-ca", name: "Davis", lat: 38.5449, lng: -121.7405 },
  { id: "sacramento-ca", name: "Sacramento", lat: 38.5816, lng: -121.4944 },
  { id: "fresno-ca", name: "Fresno", lat: 36.7378, lng: -119.7871 },
  { id: "nowhere-ca", name: "Nowhere", lat: null, lng: null },
];

let store;
let writes;
function load() {
  store = {};
  writes = [];
  setMock("src/config/firebase.js", {
    db: {
      collection: (name) => ({
        doc: (id) => ({
          async get() {
            const data = store[`${name}/${id}`];
            return { exists: !!data, data: () => data };
          },
          async set(data) {
            writes.push(`${name}/${id}`);
            store[`${name}/${id}`] = data;
          },
        }),
      }),
    },
  });
  const svc = fresh("src/services/driveTimeService.js");
  svc.clearDriveTimeMemory();
  return svc;
}

const osrmOk = (calls) => async (url, opts) => {
  calls.push({ url, opts });
  return {
    ok: true,
    json: async () => ({ code: "Ok", durations: [[0, 1320, 10800]], distances: [[0, 24000, 270000]] }),
  };
};

describe("driveTimeService", () => {
  beforeEach(() => load());

  it("parses a one-source OSRM table into minutes and miles per city", () => {
    const { parseTable } = load();
    const out = parseTable({ code: "Ok", durations: [[0, 600, null]], distances: [[0, 16093, null]] }, [{ id: "a" }, { id: "b" }]);
    assert.deepEqual(out, { a: { minutes: 10, miles: 10 } });
    assert.throws(() => parseTable({ code: "NoRoute" }, []), /OSRM/);
  });

  it("asks OSRM once with every city that has coordinates, stores it, then serves from memory", async () => {
    const { timesFrom } = load();
    const calls = [];
    const r = await timesFrom(ROWS[0], ROWS, { fetchImpl: osrmOk(calls) });
    assert.equal(r.estimated, false);
    assert.deepEqual(r.times["sacramento-ca"], { minutes: 22, miles: 15 });
    assert.deepEqual(r.times["fresno-ca"], { minutes: 180, miles: 168 });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/table\/v1\/driving\/-121\.74050,38\.54490;-121\.49440,38\.58160;-119\.78710,36\.73780\?sources=0/);
    assert.match(calls[0].opts.headers["User-Agent"], /CityInsight/);
    assert.deepEqual(writes, ["drive_times/davis-ca"]);

    await timesFrom(ROWS[0], ROWS, { fetchImpl: osrmOk(calls) });
    assert.equal(calls.length, 1, "second call is served from memory");
  });

  it("uses a stored result before calling OSRM, unless it's older than six months", async () => {
    const svc = load();
    const now = Date.now();
    store["drive_times/davis-ca"] = { times: { "fresno-ca": { minutes: 170, miles: 160 } }, fetchedAtMs: now - 1000 };
    const calls = [];
    const r = await svc.timesFrom(ROWS[0], ROWS, { fetchImpl: osrmOk(calls), now });
    assert.equal(r.times["fresno-ca"].minutes, 170);
    assert.equal(calls.length, 0);

    svc.clearDriveTimeMemory();
    store["drive_times/davis-ca"].fetchedAtMs = now - 200 * 24 * 3600 * 1000;
    await svc.timesFrom(ROWS[0], ROWS, { fetchImpl: osrmOk(calls), now });
    assert.equal(calls.length, 1);
  });

  it("falls back to a straight-line estimate when OSRM fails, and doesn't store it", async () => {
    const { timesFrom } = load();
    const r = await timesFrom(ROWS[0], ROWS, { fetchImpl: async () => ({ ok: false, status: 503 }) });
    assert.equal(r.estimated, true);
    const sac = r.times["sacramento-ca"];
    assert.ok(sac.miles >= 15 && sac.miles <= 20, `miles ${sac.miles}`);
    assert.ok(sac.minutes > 15 && sac.minutes < 40, `minutes ${sac.minutes}`);
    assert.ok(!("nowhere-ca" in r.times));
    assert.deepEqual(writes, []);
  });

  it("returns nothing for an origin without coordinates or a bad id", async () => {
    const { timesFrom } = load();
    assert.deepEqual(await timesFrom(ROWS[3], ROWS), { times: {}, estimated: true });
    assert.deepEqual(await timesFrom({ id: "../x", lat: 1, lng: 1 }, ROWS), { times: {}, estimated: true });
  });
});
