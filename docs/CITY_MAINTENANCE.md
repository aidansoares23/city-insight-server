# City maintenance

How Claude (or anyone) turns a plain request into the right commands. Find the request, follow its steps, report back as described. Command details are in the README under [Admin CLI](../README.md#admin-cli).

| You say | Go to |
|---|---|
| "Add Paso Robles" | [Add a city](#add-a-city) |
| "Refresh the data" | [Refresh everything](#refresh-everything) |
| "Fresno's rent looks wrong" | [Fix one number](#fix-one-number) |
| "What changed for Fresno?" | [See what changed](#see-what-changed) |
| "Rewrite Fresno's summary" | [Rewrite a summary](#rewrite-a-summary) |
| "Update things to do in Fresno" | [Refresh things to do](#refresh-things-to-do) |
| "Change Fresno's photo" | [Change a photo](#change-a-photo) |
| "Recalculate the scores" | [Recalculate scores](#recalculate-scores) |
| "Change Fresno's tagline" | [Edit a city's text](#edit-a-citys-text) |

Reviews, reports, users and the AI switches are handled on the Admin page, not here.

## Rules

1. **Commands write to production** unless `FIRESTORE_EMULATOR_HOST` is set. Run them from the main server checkout, which has the `.env`; worktrees don't.
2. **Dry run, show, ask, then write.** `--dry-run` goes before the command: `npm run admin -- --dry-run livability --all`. Show before → after and get a yes before any production write. A yes covers that run only.
3. **Mind the free quota:** 50,000 reads and 20,000 writes a day, shared with the live site. A pass over every city is about 3 reads per city, dry runs included. A full refresh is a few thousand. Try things on the emulator first, and use `--cities` when only a few changed.
4. **Data sources:** Census, FBI, OpenAQ, NOAA, EPA, OpenStreetMap (`overpass-api.de`) and Wikimedia Commons. Ask before using any other site or a mirror. If one is down, wait and retry.
5. **Rescore after new data.** After `metrics`, `safety-api`, `air-quality` or `public-data`, run `livability --all`. `weekly-refresh` already does.
6. **Finish with Reload data.** The live server keeps city data for up to 6 hours. Ask the owner to press **Reload data** on the Admin page's Data tab (it needs their sign-in). Vercel's copy can lag another hour.
7. **Report plainly:** what changed (before → after), what failed or had no data, and what's left to do.

## Add a city

Example: Paso Robles, `paso-robles-ca`. Ids are lowercase with dashes and end in the state.

**1. Build its fixtures** (server branch). Put the city's center in a scratch file, `new.json`:

```json
{ "cities": { "paso-robles-ca": { "lat": 35.6266, "lng": -120.6910 } } }
```

```bash
node src/scripts/buildPlaceFixtures.js new.json --dry-run   # then without --dry-run; keeps other cities
node src/scripts/buildClimateFixture.js new.json --out climate-new.json
```

> **`buildClimateFixture.js` replaces its whole output file.** Always pass `--out` when building one city, then merge that city in:

```bash
node -e '
const fs = require("fs"), file = "src/scripts/data/cityClimate.json";
const all = JSON.parse(fs.readFileSync(file)), add = JSON.parse(fs.readFileSync("climate-new.json"));
Object.assign(all.cities, add.cities);
all.cities = Object.fromEntries(Object.entries(all.cities).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync(file, JSON.stringify(all, null, 1) + "\n");'
git diff --stat   # additions for the new city only
```

Check that the county and place name are right, and that the weather station is close and at a similar height. If the county isn't in the client's `src/lib/regions.js`, add it, or the city won't appear under a region. Delete the scratch files.

Rehearse step 2 on the emulator from this branch, then open the server PR and get it merged. Pull `main` in the main checkout before going on: the live commands run from there and need the new fixtures.

**2. Load the data.** Dry run each, ask once for the set, then run in order:

```bash
npm run admin -- city-upsert --slug paso-robles-ca --name "Paso Robles" --state CA --lat 35.6266 --lng -120.6910
npm run admin -- metrics --cities paso-robles-ca
npm run admin -- safety-api --cities paso-robles-ca
npm run admin -- air-quality --cities paso-robles-ca
npm run admin -- public-data --cities paso-robles-ca
npm run admin -- attractions --cities paso-robles-ca
npm run admin -- livability --all
npm run admin -- summaries --cities paso-robles-ca        # last: it's written from the data above
```

Until `city-upsert` has run, dry runs of the rest find nothing, which is why the rehearsal is on the emulator. **Check the Census match.** `metrics` finds a city by its Census name, and skips it with "not found in ACS" when the names differ. A city skipped this way still gets a livability score, just without rent. Paso Robles is one: the Census calls it "El Paso de Robles (Paso Robles)" (`buildPlaceFixtures.js` prints the Census name). Add the Census name beside the existing entry in `src/lib/slugs.js`, with a test, in step 1's branch. Don't ship the city without rent and population.

Check that the FBI agency matched is the city's own police department. "No FBI city agency" or no air monitor nearby is a gap to report, not an error.

**3. Add photos** (client branch), from Wikimedia Commons with a license that allows reuse. Look at each one: right city, no watermark. In `public/city-photos/<id>/`:

- `commons-1600.webp` and `commons-640.webp`: the lead photo at 1600 and 640px wide, 4:3.
- `g1.webp`, `g2.webp`…: four to six gallery photos, about 1280px wide.
- `npm run banner-photos` makes `commons-1000.webp`.
- Add the lead and gallery credits (artist, license, source) to `src/lib/city-photo-manifest.json`.

**4. Update the city list.** After **Reload data**, run `npm run sync-cities` in the client. The new city should be the only change; if it's missing, the cached list hasn't expired yet.

**5. Open the client PR.** Once it's merged, check the live city page, its map pins, Explore and the sitemap.

## Refresh everything

Worth doing when a source publishes: Census each December, FBI each fall, OpenAQ after New Year.

```bash
npm run admin -- --dry-run weekly-refresh
npm run admin -- weekly-refresh
```

Report the biggest score moves and every city that failed. Question any large jump before writing it. This doesn't touch things to do, climate or summaries.

## Fix one number

1. `npm run admin -- history --city fresno-ca` shows when it changed and from what.
2. Look the value up at its source and compare. Rent is the Census median for all renters, so it's usually below current listings; that isn't a bug.
3. If ours is out of date, dry run and then run only that source with `--cities fresno-ca`: `metrics` (rent, income, population), `safety-api` (crime) or `air-quality`.
4. `npm run admin -- livability --all`.

If the source itself is wrong, say so. Don't type a number in by hand: the next sync would overwrite it.

## See what changed

```bash
npm run admin -- history --city fresno-ca
```

Read-only. Covers metrics, livability, things to do and the summary.

## Rewrite a summary

```bash
npm run admin -- summaries --cities fresno-ca --force
```

A paid call, about $0.0003 each. Without `--force` it only fills in missing or stale ones. Show the old and new text (`history` has both). If the summary is wrong because the data is wrong, fix the data first.

## Refresh things to do

```bash
npm run admin -- --dry-run attractions --cities fresno-ca
npm run admin -- attractions --cities fresno-ca
```

All cities takes about 15 minutes because of the pauses OpenStreetMap asks for.

## Change a photo

Client only. Replace the files under the same names, update the credit in `src/lib/city-photo-manifest.json`, and after replacing a lead photo run `npm run banner-photos -- --all` and commit only that city's files. Returning visitors may see the old photo for a week or more.

## Recalculate scores

```bash
npm run admin -- --dry-run livability --all   # prints before → after
npm run admin -- livability --all
```

Only cities whose score changed are written. Reviews don't need this: each one rescores its own city.

## Edit a city's text

> **`city-upsert` blanks every field you leave out**, coordinates included. Read the current record first and pass all of it back: `--name --state --lat --lng --tagline --description --highlights`.

```bash
npm run admin -- --dry-run city-upsert --slug fresno-ca --name Fresno --state CA --lat … --lng … --tagline "…" --description "…" --highlights "…"
```

Compare the dry run's output with the current record before writing.

## Try it on the emulator

`npm run dev` starts a local Firestore with a copy of the data. In another terminal, put the address in front of any command:

```bash
FIRESTORE_EMULATOR_HOST=localhost:8080 npm run admin -- --dry-run livability --all
```

Check that it prints `Firestore → emulator`. If it doesn't, stop: it's production. `summaries` still makes a paid call.
