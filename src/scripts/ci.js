#!/usr/bin/env node
const { Command } = require("commander");
const { initAdmin } = require("./lib/initAdmin");

// Tasks
const { taskMetrics } = require("./tasks/metrics");
const { taskSafetyApi } = require("./tasks/safetyApi");
const { taskStats } = require("./tasks/stats");
const { taskLivability } = require("./tasks/livability");
const { taskCityUpsert, taskCityUpsertBatch } = require("./tasks/cities");
const { taskAttractions } = require("./tasks/attractions");
const { taskSummaries } = require("./tasks/summaries");
const { taskAirQuality } = require("./tasks/airQuality");
const { taskPublicData } = require("./tasks/publicData");
const { taskUserCounts } = require("./tasks/userCounts");
const { taskRun, WEEKLY_STEPS } = require("./tasks/run");
const { taskHistory } = require("./tasks/history");

/** Parses a comma-separated city slug string into a lowercase array, or `null` if empty. */
function parseCities(val) {
  if (!val) return null;
  return String(val)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Initializes Firebase Admin then runs `fn()`; used to wrap each CLI command action.
 * Any city a task reports in `failed` (a source it couldn't reach) makes the CLI exit
 * non-zero, so a scheduled run can't fail quietly.
 */
async function withAdmin(fn) {
  initAdmin();
  const result = await fn();
  const failed = result?.failed ?? [];
  if (failed.length || result?.fail > 0) {
    process.exitCode = 1;
    if (failed.length) console.error(`❌ ${failed.length} failed: ${failed.join(", ")}`);
  }
  return result;
}

const program = new Command();

program
  .name("ci")
  .description("City Insight admin scripts (safe CLI)")
  .showHelpAfterError()
  .configureHelp({ sortSubcommands: true })
  .option("--dry-run", "log what would happen, write nothing", false)
  .option("--verbose", "more logs", false);

// Commands that change what the city list shows. After one finishes (not a dry
// run), rebuild the city index so the list reflects it (services/cityIndex.js).
const CHANGES_CITY_LIST = new Set([
  "metrics", "safety-api", "air-quality", "public-data", "stats", "livability",
  "city-upsert", "city-upsert-batch", "run", "weekly-refresh",
]);
let commandStartedAt = 0;
program.hook("preAction", () => {
  commandStartedAt = Date.now();
});

program.hook("postAction", async (thisCommand, actionCommand) => {
  // Whatever the command changed becomes one entry in the admin's data history.
  const { flushRun } = require("../lib/history");
  await flushRun(`cli: ${actionCommand.name()}`);
  if (!CHANGES_CITY_LIST.has(actionCommand.name()) || thisCommand.opts().dryRun) return;
  const { rebuildCityIndex, lastRebuiltAt } = require("../services/cityIndex");
  // A full livability run already rebuilt it after its last write; don't pay ~320 reads twice.
  if (lastRebuiltAt() >= commandStartedAt) return;
  const rows = await rebuildCityIndex();
  console.log(`[city_index] rebuilt (${rows.length} cities)`);
});

program
  .command("metrics")
  .description("Sync objective metrics (ACS population/rent)")
  .option("--cities <slugs>", "comma-separated city ids")
  .action((opts, cmd) =>
    withAdmin(() =>
      taskMetrics({
        cities: parseCities(opts.cities),
        dryRun: cmd.parent.opts().dryRun,
        verbose: cmd.parent.opts().verbose,
      }),
    ),
  );

program
  .command("safety-api")
  .description("Sync safety scores from FBI Crime Data Explorer API")
  .option("--cities <slugs>", "comma-separated city ids")
  .action((opts, cmd) =>
    withAdmin(() =>
      taskSafetyApi({
        cities: parseCities(opts.cities),
        dryRun: cmd.parent.opts().dryRun,
        verbose: cmd.parent.opts().verbose,
      }),
    ),
  );

program
  .command("stats")
  .description("Recompute city_stats from reviews (source of truth)")
  .option("--all", "recompute for all cities", false)
  .option("--city <slug>", "single city id")
  .action((opts, cmd) =>
    withAdmin(() =>
      taskStats({
        all: !!opts.all,
        city: opts.city ? String(opts.city).trim().toLowerCase() : null,
        dryRun: cmd.parent.opts().dryRun,
        verbose: cmd.parent.opts().verbose,
      }),
    ),
  );

program
  .command("livability")
  .description("Recompute livability only (from stats+metrics)")
  .option("--all", "recompute for all cities", false)
  .option("--city <slug>", "single city id")
  .action((opts, cmd) =>
    withAdmin(() =>
      taskLivability({
        all: !!opts.all,
        city: opts.city ? String(opts.city).trim().toLowerCase() : null,
        dryRun: cmd.parent.opts().dryRun,
        verbose: cmd.parent.opts().verbose,
      }),
    ),
  );

program
  .command("city-upsert-batch")
  .description("Batch create/update cities from a JSON file")
  .requiredOption(
    "--file <path>",
    "path to JSON file containing array of city objects",
  )
  .action((opts, cmd) =>
    withAdmin(() =>
      taskCityUpsertBatch({
        file: opts.file,
        dryRun: cmd.parent.opts().dryRun,
      }),
    ),
  );

program
  .command("city-upsert")
  .description("Create or update a single city doc (non-destructive)")
  .requiredOption("--slug <slug>", "city slug/doc id, e.g. san-luis-obispo-ca")
  .requiredOption("--name <name>", "display name, e.g. San Luis Obispo")
  .requiredOption("--state <state>", "2-letter state, e.g. CA")
  .option("--lat <lat>", "latitude")
  .option("--lng <lng>", "longitude")
  .option("--tagline <tagline>", "short city tagline")
  .option("--description <description>", "long city description")
  .option(
    "--highlights <items>",
    "comma-separated highlights, e.g. Beaches,Walkability,Weather",
  )
  .action((opts, cmd) =>
    withAdmin(() =>
      taskCityUpsert({
        slug: opts.slug,
        name: opts.name,
        state: opts.state,
        lat: opts.lat,
        lng: opts.lng,
        tagline: opts.tagline,
        description: opts.description,
        highlights: opts.highlights,
        dryRun: cmd.parent.opts().dryRun,
      }),
    ),
  );

program
  .command("attractions")
  .description("Sync things-to-do attractions from OpenStreetMap (Overpass API)")
  .option("--cities <slugs>", "comma-separated city ids")
  .action((opts, cmd) =>
    withAdmin(() =>
      taskAttractions({
        cities: parseCities(opts.cities),
        dryRun: cmd.parent.opts().dryRun,
        verbose: cmd.parent.opts().verbose,
      }),
    ),
  );

program
  .command("history")
  .description("Show a city's recent data changes (read-only)")
  .requiredOption("--city <slug>", "city id, e.g. redding-ca")
  .action((opts) => withAdmin(() => taskHistory({ city: opts.city })));

program
  .command("summaries")
  .description(
    "Generate AI city snapshot summaries (city_summaries collection)",
  )
  .option("--cities <slugs>", "comma-separated city ids")
  .option("--force", "regenerate even if a summary already exists", false)
  .action((opts, cmd) =>
    withAdmin(() =>
      taskSummaries({
        cities: parseCities(opts.cities),
        force: !!opts.force,
        dryRun: cmd.parent.opts().dryRun,
        verbose: cmd.parent.opts().verbose,
      }),
    ),
  );

program
  .command("air-quality")
  .description(
    "Sync air quality data (PM2.5 → AQI) from OpenAQ into city_metrics",
  )
  .option("--cities <slugs>", "comma-separated city ids")
  .action((opts, cmd) =>
    withAdmin(() =>
      taskAirQuality({
        cities: parseCities(opts.cities),
        dryRun: cmd.parent.opts().dryRun,
        verbose: cmd.parent.opts().verbose,
      }),
    ),
  );

program
  .command("user-counts")
  .description("Rebuild each user's reviewCount from the reviews (one read per review)")
  .action((opts, cmd) => withAdmin(() => taskUserCounts({ dryRun: cmd.parent.opts().dryRun })));

program
  .command("public-data")
  .description("Write climate, walkability, distance to the ocean and county (committed fixtures) into city_metrics")
  .option("--cities <slugs>", "comma-separated city ids")
  .action((opts, cmd) =>
    withAdmin(() =>
      taskPublicData({
        cities: parseCities(opts.cities),
        dryRun: cmd.parent.opts().dryRun,
      }),
    ),
  );

program
  .command("run")
  .description("Run an explicit pipeline (requires --steps)")
  .requiredOption(
    "--steps <list>",
    "comma-separated steps: metrics,safety-api,air-quality,stats,livability",
  )
  .option(
    "--cities <slugs>",
    "comma-separated city ids (for metrics/livability)",
  )
  .option("--all", "all cities (for stats/livability)", false)
  .option("--city <slug>", "single city (for stats/livability)")
  .action((opts, cmd) =>
    withAdmin(() =>
      taskRun({
        steps: String(opts.steps)
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
        cities: parseCities(opts.cities),
        all: !!opts.all,
        city: opts.city ? String(opts.city).trim().toLowerCase() : null,
        dryRun: cmd.parent.opts().dryRun,
        verbose: cmd.parent.opts().verbose,
      }),
    ),
  );

program
  .command("weekly-refresh")
  .description(
    "Run the standard weekly pipeline: metrics -> safety-api -> air-quality -> stats -> livability",
  )
  .action((opts, cmd) =>
    withAdmin(() =>
      taskRun({
        steps: WEEKLY_STEPS,
        all: true,
        dryRun: cmd.parent.opts().dryRun,
        verbose: cmd.parent.opts().verbose,
      }),
    ),
  );

if (process.argv.length <= 2) {
  program.help(); // prints + exits
}

program.parseAsync(process.argv).catch((e) => {
  console.error("❌ Script failed:", e?.stack || e);
  process.exitCode = 1;
});
