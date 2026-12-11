const { taskMetrics } = require("./metrics");
const { taskSafetyApi } = require("./safetyApi");
const { taskAirQuality } = require("./airQuality");
const { taskStats } = require("./stats");
const { taskLivability } = require("./livability");

const STEP_MAP = {
  metrics: taskMetrics,
  "safety-api": taskSafetyApi,
  "air-quality": taskAirQuality,
  stats: taskStats,
  livability: taskLivability,
};

/** The standard refresh, in order: sources first, then the scores built from them. */
const WEEKLY_STEPS = ["metrics", "safety-api", "air-quality", "stats", "livability"];

// Steps that require --all or --city to be meaningful.
const STEPS_REQUIRING_SCOPE = new Set(["stats", "livability"]);

/**
 * Runs an ordered list of pipeline steps sequentially, passing all options through to each task.
 * Returns `{ failed }`: "step:cityId" for every city a step couldn't update.
 * Valid steps: the keys of STEP_MAP (`weekly-refresh` runs metrics, safety-api, air-quality, stats, livability).
 * Steps in `STEPS_REQUIRING_SCOPE` (stats, livability) require `opts.all` or `opts.city`.
 * @param {{ steps: string[], cities?: string[]|null, dir?: string|null, all?: boolean, city?: string|null, dryRun?: boolean, verbose?: boolean }} [opts]
 * @returns {Promise<void>}
 */
async function taskRun(opts = {}) {
  const { steps } = opts;
  if (!steps || steps.length === 0) throw new Error("run requires --steps");

  const failed = [];
  for (const step of steps) {
    const fn = STEP_MAP[step];
    if (!fn)
      throw new Error(
        `unknown step "${step}". allowed: ${Object.keys(STEP_MAP).join(", ")}`,
      );

    if (STEPS_REQUIRING_SCOPE.has(step) && !opts.all && !opts.city) {
      throw new Error(
        `step "${step}" requires --all or --city <slug>`,
      );
    }

    console.log(`\n=== step: ${step} ===`);
    // A step that fails for some cities doesn't stop the rest: later steps still use
    // whatever is in the database. The failures are collected and reported at the end.
    const result = await fn(opts);
    for (const id of result?.failed ?? []) failed.push(`${step}:${id}`);
  }

  console.log(failed.length ? `\n⚠️ run complete with ${failed.length} failures.` : "\n✅ run complete.");
  return { failed };
}

module.exports = { taskRun, STEP_MAP, WEEKLY_STEPS };
