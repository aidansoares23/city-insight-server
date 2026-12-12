#!/usr/bin/env node
/**
 * Rebuilds src/scripts/data/cityClimate.json from NOAA's 1991–2020 U.S. Climate Normals
 * (public domain). Run by hand when the city list changes; the app never calls NOAA.
 *
 *   node src/scripts/buildClimateFixture.js <cities.json> [--out <path>]
 *
 * <cities.json> is any file shaped like `{ cities: { [cityId]: { lat, lng } } }`, such as
 * a backup snapshot. Each city gets the nearest station (within MAX_KM) that publishes
 * monthly temperature and precipitation day counts. Downloads are cached in
 * .cache/noaa/ (gitignored), so a rerun costs nothing.
 */
const fs = require("node:fs");
const path = require("node:path");

const BASE = "https://www.ncei.noaa.gov/data/normals-monthly/1991-2020";
const CACHE = path.join(__dirname, "../../.cache/noaa");
const OUT_DEFAULT = path.join(__dirname, "data/cityClimate.json");
const MAX_KM = 40;
const MAX_RAIN_ELEV_DIFF_M = 150;
const MAX_TRIES = 15; // stations to try per city before giving up
const DAYS_IN_MONTH = [31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const TEMP_KEYS = [
  "MLY-TMAX-NORMAL", "MLY-TMIN-NORMAL",
  "MLY-TMAX-AVGNDS-GRTH060", "MLY-TMAX-AVGNDS-GRTH080", "MLY-TMAX-AVGNDS-GRTH090",
];
const RAIN_KEYS = ["MLY-PRCP-NORMAL", "MLY-PRCP-AVGNDS-GE010HI"];

/**
 * Cities whose nearest full station describes a different climate, checked by hand
 * against nearby stations. Several stations are averaged when the city sits between
 * them. Each reason ends up in the fixture.
 */
const OVERRIDES = {
  "santa-monica-ca": { stations: ["USW00093197"], reason: "The pier station sits on the water; the city airport is more typical of the city." },
  "thousand-oaks-ca": { stations: ["USW00023136", "USC00049785"], reason: "No station in the Conejo Valley; averages coastal Camarillo and inland Woodland Hills." },
  "temecula-ca": { stations: ["USW00053151", "USC00042805"], reason: "Sits between Fallbrook (cooler) and Lake Elsinore (hotter)." },
  "murrieta-ca": { stations: ["USW00053151", "USC00042805"], reason: "Sits between Fallbrook (cooler) and Lake Elsinore (hotter)." },
  "folsom-ca": { stations: ["USW00023271", "USC00040383"], reason: "The nearby Represa station has no temperature normals; averages Sacramento and Auburn." },
  "roseville-ca": { stations: ["USW00093225"], reason: "Nearest valley-floor station with full normals." },
  "west-covina-ca": { stations: ["USC00047785", "USC00047050"], reason: "The Covina station has no temperature normals; averages San Gabriel and Pomona." },
  "baldwin-park-ca": { stations: ["USC00047785", "USC00047050"], reason: "Averages San Gabriel and Pomona, the nearest stations with temperature normals." },
};

async function cached(name, url) {
  const file = path.join(CACHE, name);
  if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  const res = await fetch(url);
  if (res.status === 404) {
    fs.writeFileSync(file, "");
    return "";
  }
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const text = await res.text();
  fs.writeFileSync(file, text);
  await new Promise((r) => setTimeout(r, 250)); // be polite to NCEI
  return text;
}

/** California stations from the normals inventory: { id, lat, lng, elevM, name }. */
function parseInventory(text) {
  return text
    .split("\n")
    // US1… stations are volunteer rain gauges with no temperature normals.
    .filter((line) => line.slice(38, 40) === "CA" && !line.startsWith("US1"))
    .map((line) => ({
      id: line.slice(0, 11).trim(),
      lat: Number(line.slice(12, 20)),
      lng: Number(line.slice(21, 30)),
      elevM: Number(line.slice(31, 37)),
      name: line.slice(41, 71).trim(),
    }));
}

/** Minimal CSV parser for NCEI's quoted rows. */
function parseCsv(text) {
  const rows = text.trim().split("\n").map((line) => {
    const out = [];
    let cur = "";
    let quoted = false;
    for (const ch of line) {
      if (ch === '"') quoted = !quoted;
      else if (ch === "," && !quoted) { out.push(cur); cur = ""; }
      else cur += ch;
    }
    out.push(cur.trim());
    return out;
  });
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

function km(aLat, aLng, bLat, bLng) {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLng = (bLng - aLng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const num = (v) => {
  const n = Number(v);
  return v === "" || v == null || !Number.isFinite(n) || n <= -7777 ? null : n;
};
const round1 = (n) => Math.round(n * 10) / 10;

/** 12 monthly rows with the given keys, or null if any month lacks one. */
function monthTable(rows, keys) {
  const months = rows
    .map((r) => ({ month: Number(r.month), ...Object.fromEntries(keys.map((k) => [k, num(r[k])])) }))
    .filter((r) => r.month >= 1 && r.month <= 12)
    .sort((a, b) => a.month - b.month);
  if (months.length !== 12 || months.some((m) => keys.some((k) => m[k] == null))) return null;
  return months;
}

/** Averages month tables from several stations, key by key. */
function averageTables(tables) {
  return tables[0].map((m, i) => {
    const out = { month: m.month };
    for (const k of Object.keys(m)) if (k !== "month") out[k] = tables.reduce((a, t) => a + t[i][k], 0) / tables.length;
    return out;
  });
}

/** The climate summary from monthly temperature and rain tables. */
function summarize(temp, rain) {
  const months = temp.map((m, i) => ({ ...m, ...rain[i] }));
  const sum = (fn) => months.reduce((a, m) => a + fn(m), 0);
  const at = (n) => months[n - 1];
  return {
    summerHighF: round1((at(7)["MLY-TMAX-NORMAL"] + at(8)["MLY-TMAX-NORMAL"]) / 2),
    winterLowF: round1((at(12)["MLY-TMIN-NORMAL"] + at(1)["MLY-TMIN-NORMAL"]) / 2),
    // Days with a high of 60–89°F, less the share of them that are rainy (rain is
    // treated as independent of temperature within a month).
    comfortableDays: Math.round(sum((m) => {
      const mild = Math.max(0, m["MLY-TMAX-AVGNDS-GRTH060"] - m["MLY-TMAX-AVGNDS-GRTH090"]);
      const dryShare = 1 - Math.min(1, m["MLY-PRCP-AVGNDS-GE010HI"] / DAYS_IN_MONTH[m.month - 1]);
      return mild * dryShare;
    })),
    warmDays: Math.round(sum((m) => m["MLY-TMAX-AVGNDS-GRTH080"])),
    hotDays: Math.round(sum((m) => m["MLY-TMAX-AVGNDS-GRTH090"])),
    rainyDays: Math.round(sum((m) => m["MLY-PRCP-AVGNDS-GE010HI"])),
    annualRainIn: round1(sum((m) => m["MLY-PRCP-NORMAL"])),
    // Jan..Dec: [average high °F, average low °F, rainy days], for "this month" views.
    months: months.map((m) => [
      Math.round(m["MLY-TMAX-NORMAL"]),
      Math.round(m["MLY-TMIN-NORMAL"]),
      round1(m["MLY-PRCP-AVGNDS-GE010HI"]),
    ]),
  };
}

/** Station rows by id (cached download), or null when NOAA has no file. */
async function stationRows(id) {
  const text = await cached(`${id}.csv`, `${BASE}/access/${id}.csv`);
  return text ? parseCsv(text) : null;
}

/** The nearest station within MAX_KM whose rows give a full table for `keys`. */
async function nearestTable(near, keys) {
  for (const s of near.slice(0, MAX_TRIES)) {
    const rows = await stationRows(s.id);
    const table = rows && monthTable(rows, keys);
    if (table) return { s, table };
  }
  return null;
}

const stationRef = (s) => ({ id: s.id, name: s.name, km: round1(s.km), elevFt: Math.round(s.elevM * 3.28084) });

async function main() {
  const args = process.argv.slice(2);
  const citiesPath = args.find((a) => !a.startsWith("--"));
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : OUT_DEFAULT;
  if (!citiesPath) {
    console.error("usage: node src/scripts/buildClimateFixture.js <cities.json> [--out <path>]");
    process.exit(1);
  }
  fs.mkdirSync(CACHE, { recursive: true });
  const cities = JSON.parse(fs.readFileSync(citiesPath, "utf8")).cities;
  const stations = parseInventory(await cached("inventory_30yr.txt", `${BASE}/doc/inventory_30yr.txt`));

  const out = {};
  for (const [cityId, city] of Object.entries(cities).sort(([a], [b]) => a.localeCompare(b))) {
    const lat = Number(city.lat);
    const lng = Number(city.lng);
    const near = stations
      .map((s) => ({ ...s, km: km(lat, lng, s.lat, s.lng) }))
      .filter((s) => s.km <= MAX_KM)
      .sort((a, b) => a.km - b.km);
    const override = OVERRIDES[cityId];
    let temp;
    let rain;
    let tempStations;
    let rainStation;
    if (override) {
      const picks = override.stations.map((id) => {
        const s = stations.find((x) => x.id === id);
        if (!s) throw new Error(`${cityId}: override station ${id} is not in the inventory`);
        return { ...s, km: km(lat, lng, s.lat, s.lng) };
      });
      const tables = [];
      for (const s of picks) {
        const rows = await stationRows(s.id);
        const t = rows && monthTable(rows, [...TEMP_KEYS, ...RAIN_KEYS]);
        if (!t) throw new Error(`${cityId}: override station ${s.id} lacks full normals`);
        tables.push(t);
      }
      temp = rain = averageTables(tables);
      tempStations = picks;
      rainStation = null;
    } else {
      const t = await nearestTable(near, TEMP_KEYS);
      // Rain from the same station when it has the day counts, else the nearest that does.
      const ownRain = t && monthTable(await stationRows(t.s.id), RAIN_KEYS);
      // Borrowed rain stays within MAX_RAIN_ELEV_DIFF_M of the temperature station's height:
      // a foothill gauge is far wetter than the valley town below it.
      const level = t && near.filter((s) => Math.abs(s.elevM - t.s.elevM) <= MAX_RAIN_ELEV_DIFF_M);
      const r = t && (ownRain ? { s: t.s, table: ownRain } : await nearestTable(level, RAIN_KEYS));
      if (!t || !r) {
        console.warn(`${cityId}: no station with ${t ? "rain" : "temperature"} normals within ${MAX_KM} km`);
        continue;
      }
      temp = t.table;
      rain = r.table;
      tempStations = [t.s];
      rainStation = r.s.id === t.s.id ? null : r.s;
    }
    const summary = summarize(temp, rain);
    out[cityId] = {
      ...summary,
      stations: tempStations.map(stationRef),
      ...(rainStation ? { rainStation: stationRef(rainStation) } : {}),
      ...(override ? { note: override.reason } : {}),
    };
    console.log(`${cityId}: ${tempStations.map((s) => `${s.name} (${round1(s.km)} km)`).join(" + ")}${rainStation ? ` / rain ${rainStation.name}` : ""} comfy=${summary.comfortableDays} hot=${summary.hotDays} summer=${summary.summerHighF}`);
  }

  const fixture = {
    meta: {
      source: "NOAA NCEI U.S. Climate Normals, monthly, 1991–2020 (nearest station; hand-checked overrides noted per city)",
      period: "1991–2020",
      definitions: {
        summerHighF: "Average daily high, July–August",
        winterLowF: "Average daily low, December–January",
        comfortableDays: "Days per year with a high of 60–89°F and under 0.10 in of rain (estimated from monthly counts)",
        warmDays: "Days per year with a high of 80°F or more",
        hotDays: "Days per year with a high of 90°F or more",
        rainyDays: "Days per year with at least 0.10 in of rain",
        annualRainIn: "Average yearly precipitation, inches",
        months: "January to December: [average daily high °F, average daily low °F, days with at least 0.10 in of rain]",
      },
      url: "https://www.ncei.noaa.gov/products/land-based-station/us-climate-normals",
      license: "Public domain (U.S. Government work)",
      maxStationKm: MAX_KM,
      builtAt: new Date().toISOString(),
    },
    cities: out,
  };
  fs.writeFileSync(outPath, JSON.stringify(fixture, null, 1) + "\n");
  console.log(`wrote ${Object.keys(out).length} of ${Object.keys(cities).length} cities to ${outPath}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { summarize, monthTable, averageTables, parseInventory, parseCsv, OVERRIDES };
