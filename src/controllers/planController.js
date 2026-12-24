const { recordServerError } = require("../services/admin/errorLog");
const { AppError } = require("../lib/errors");
const { takeAiQuota, refundAiQuota } = require("../services/ai/quota");
const plans = require("../services/planService");
const { AI_TOOLS } = require("../services/ai/tools");
const { createRun, runAgenticLoop, RefusalStop } = require("../services/ai/agent");

const QUOTA = { collection: "planQuota", limit: plans.PLANS_PER_DAY };

/** Runs the planner agent: Ask's tools plus submitPlan, research a few rounds, no streamed text. */
function agentRunner({ onStatus, signal }) {
  return async (systemPrompt, message) => {
    const run = createRun(
      [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
      {
        tools: [...AI_TOOLS, plans.SUBMIT_PLAN_TOOL],
        feature: "plan",
        streamText: false,
        finalTool: plans.SUBMIT_PLAN_TOOL.name,
        maxTurns: 6,
        signal,
        onEvent: (e) => {
          if (e.type === "status") onStatus(e.text);
        },
      },
    );
    onStatus("Researching your best options");
    try {
      await runAgenticLoop([{ role: "user", content: message }], run);
    } catch (err) {
      if (!(err instanceof RefusalStop)) throw err;
    }
    if (run.finalInput) onStatus("Writing your plan");
    return { input: run.finalInput, trace: run.toolCallTrace, usage: run.usage };
  };
}

/**
 * POST /api/plans: validates the intake, takes one of today's plans, builds and saves
 * the plan. With `Accept: application/x-ndjson` it streams status lines, then
 * `{type:"done", plan}` (or `{type:"error"}`). A failed build gives the plan back.
 */
async function createPlan(req, res) {
  const userId = req.user.sub;
  const intake = await plans.parseIntake(req.body);
  await plans.assertRoomForPlan(userId);

  const left = await takeAiQuota(userId, QUOTA);
  if (left < 0) {
    throw new AppError(`You can make ${plans.PLANS_PER_DAY} plans a day. Try again after midnight UTC.`, { status: 429, code: "DAILY_PLAN_LIMIT" });
  }
  const refund = () => refundAiQuota(userId, { collection: QUOTA.collection }).catch(() => {});

  const wantsStream = String(req.headers.accept || "").includes("application/x-ndjson");
  if (!wantsStream) {
    try {
      const result = await plans.buildPlan(intake, { runAgent: agentRunner({ onStatus: () => {} }) });
      const plan = await plans.savePlan(userId, intake, result);
      return res.status(201).json({ plan });
    } catch (err) {
      await refund();
      throw err;
    }
  }

  res.status(200);
  res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });
  const send = (event) => {
    if (!res.writableEnded && !abort.signal.aborted) res.write(`${JSON.stringify(event)}\n`);
  };
  const onStatus = (text) => send({ type: "status", text });

  try {
    const result = await plans.buildPlan(intake, { runAgent: agentRunner({ onStatus, signal: abort.signal }), onStatus });
    // Saved even if they left: they paid for it, and it'll be on Account.
    const plan = await plans.savePlan(userId, intake, result);
    send({ type: "done", plan });
  } catch (err) {
    await refund();
    const code = err?.code || "PLAN_ERROR";
    if (!err?.status || err.status >= 500) {
      console.error(`[plans] build failed id=${req.id ?? "-"} user=${userId}:`, err?.message);
      recordServerError({ method: req.method, path: req.originalUrl, status: err?.status || 500, code, message: err?.message, requestId: req.id, userId });
    }
    send({
      type: "error",
      code,
      message: err?.status ? err.message : "Something went wrong on our end. Please try again.",
      ...(req.id ? { requestId: req.id } : {}),
    });
  } finally {
    if (!res.writableEnded) res.end();
  }
}

/** GET /api/plans: the signed-in user's plans, newest first. */
async function listPlans(req, res) {
  res.set("Cache-Control", "private, no-store");
  res.json({ plans: await plans.listPlans(req.user.sub) });
}

/** GET /api/plans/:planId */
async function getPlan(req, res) {
  res.set("Cache-Control", "private, no-store");
  res.json({ plan: await plans.getPlan(req.user.sub, req.params.planId) });
}

/** PATCH /api/plans/:planId `{ checklistDone: number[] }` */
async function updatePlan(req, res) {
  const checklistDone = await plans.setChecklistDone(req.user.sub, req.params.planId, req.body?.checklistDone);
  res.json({ checklistDone });
}

/** DELETE /api/plans/:planId */
async function deletePlan(req, res) {
  await plans.deletePlan(req.user.sub, req.params.planId);
  res.status(204).end();
}

module.exports = { createPlan, listPlans, getPlan, updatePlan, deletePlan, agentRunner };
