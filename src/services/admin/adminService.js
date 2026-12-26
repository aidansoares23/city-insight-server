/**
 * Admin tools: site overview, review moderation, data maintenance, and users.
 * Every change an admin makes is recorded in `admin_actions`.
 */
const { db, admin } = require("../../config/firebase");
const { ADMIN_EMAILS } = require("../../config/env");
const { getAiSettings, setAiSettings: saveAiSettings, isAiFeatureEnabled } = require("../aiSettings");
const { isAdminUser } = require("../../lib/adminAccess");
const { revokeSessions } = require("../sessionRevocation");
const { invalidateCitySummary, generateCitySummary, saveSummary, clearSummaryCache } = require("../aiSummaryService");
const { invalidateReviewLists } = require("../reviewListCache");
const { badRequest, notFound, forbidden, serviceUnavailable } = require("../../lib/errors");
const { tsToIso } = require("../../lib/firestore");
const { deleteReviewById, restoreReview, deleteReactionsForReview } = require("../reviewService");
const { deleteReportsForReview, listReportsByReview } = require("../reportService");
const { listReportsByPost, deleteReportsForPost } = require("../questionReportService");
const { COLLECTION: QUESTIONS_COLLECTION, removePost } = require("../questionService");
const { previewAllLivability, refreshAllLivability } = require("../livabilityRefresh");
const { invalidateCityListCache, invalidateCityDetailsCache, invalidateCityAttractionsCache, clearAllCityCaches } = require("../cityService");
const { upsertCityMetrics } = require("../cityMetrics");
const {
  recomputeCityLivability,
  computeAveragesFromStats,
  computeAverages,
  normalizeFlatCityMetrics,
  computeLivability,
} = require("../cityStats");
const { setSuspendedLocal, SUSPENDED_COLLECTION } = require("./suspension");
const { dayKey } = require("../ai/usage");
const { parseLimit } = require("../../lib/numbers");
const { isValidSlug } = require("../../lib/slugs");
const { refreshCityIndexRow } = require("../cityIndex");
const { flushRun } = require("../../lib/history");

const DAY_MS = 24 * 60 * 60 * 1000;
const SERIES_DAYS = 14;
const SPEND_DAYS = 30;

const serverTime = () => admin.firestore.FieldValue.serverTimestamp();
const toDate = (ts) => (typeof ts?.toDate === "function" ? ts.toDate() : ts instanceof Date ? ts : null);

// ─── Pure helpers (exported for tests) ──────────────────────────────────────

/** UTC midnight `days - 1` days before `now`: the start of a `days`-long window ending today. */
function windowStart(days, now = Date.now()) {
  const d = new Date(now - (days - 1) * DAY_MS);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/** Counts dates per UTC day over the last `days` days (oldest first, zeros included). */
function bucketByDay(dates, days, now = Date.now()) {
  const start = windowStart(days, now);
  const buckets = Array.from({ length: days }, (_, i) => ({
    day: dayKey(new Date(start.getTime() + i * DAY_MS)),
    count: 0,
  }));
  const index = new Map(buckets.map((b, i) => [b.day, i]));
  for (const date of dates) {
    const i = index.get(dayKey(date));
    if (i != null) buckets[i].count += 1;
  }
  return buckets;
}

const SOURCES = [
  { key: "census", label: "Census (population, rent, income)", path: ["metricsSync", "syncedAtIso"] },
  { key: "fbi", label: "FBI crime (safety)", path: ["safetySync", "syncedAt"] },
  { key: "openaq", label: "OpenAQ (air quality)", path: ["airQualitySync", "syncedAtIso"] },
];

/** Newest and oldest sync time per data source across city_metrics docs. */
function summarizeFreshness(metricsDocs) {
  return SOURCES.map(({ key, label, path }) => {
    const times = metricsDocs
      .map((doc) => Date.parse(doc?.meta?.[path[0]]?.[path[1]] ?? ""))
      .filter(Number.isFinite);
    return {
      key,
      label,
      cities: times.length,
      newest: times.length ? new Date(Math.max(...times)).toISOString() : null,
      oldest: times.length ? new Date(Math.min(...times)).toISOString() : null,
    };
  });
}

/** The fields whose value a patch would change: [{ field, before, after }]. */
function metricDiff(before, patch, fields) {
  return fields
    .filter((f) => patch[f] !== undefined && patch[f] !== null && patch[f] !== (before?.[f] ?? null))
    .map((f) => ({ field: f, before: before?.[f] ?? null, after: patch[f] }));
}

/** Case-insensitive match of a search string against a review row's text, city and author. */
function matchesReviewQuery(row, q) {
  const needle = String(q || "").trim().toLowerCase();
  if (!needle) return true;
  return [row.comment, ...Object.values(row.answers || {}), row.cityName, row.cityId, row.author?.name, row.author?.email]
    .some((v) => String(v || "").toLowerCase().includes(needle));
}

// ─── Shared lookups ─────────────────────────────────────────────────────────

async function audit(actor, action, target, details = {}) {
  await db
    .collection("admin_actions")
    .add({ action, target, details, by: actor?.sub ?? null, at: serverTime() })
    .catch((err) => console.error("[admin_actions] write failed:", err.message));
}

async function cityNames() {
  const snap = await db.collection("cities").select("name").get();
  return new Map(snap.docs.map((d) => [d.id, d.get("name") || d.id]));
}

async function usersById(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const snaps = await db.getAll(...unique.map((id) => db.collection("users").doc(id)));
  return new Map(snaps.filter((s) => s.exists).map((s) => [s.id, s.data()]));
}

function reviewRow(id, data, names, users, extra = {}) {
  const user = users.get(data.userId);
  return {
    id,
    cityId: data.cityId,
    cityName: names.get(data.cityId) || data.cityId,
    userId: data.userId,
    author: user ? { name: user.displayName || null, email: user.email || null, suspended: user.suspended === true } : null,
    ratings: data.ratings || {},
    comment: data.comment || "",
    answers: data.answers || null,
    connection: data.connection || null,
    tags: data.tags || [],
    lifeStage: data.lifeStage || null,
    createdAt: tsToIso(data.createdAt),
    isEdited: data.isEdited === true,
    ...extra,
  };
}

// ─── Overview ───────────────────────────────────────────────────────────────

async function datesSince(collection, since) {
  const snap = await db
    .collection(collection)
    .where("createdAt", ">=", admin.firestore.Timestamp.fromDate(since))
    .select("createdAt")
    .get();
  return snap.docs.map((d) => toDate(d.get("createdAt"))).filter(Boolean);
}

async function countOf(collection) {
  return (await db.collection(collection).count().get()).data().count;
}

async function getOverview({ now = Date.now() } = {}) {
  const since = windowStart(SERIES_DAYS, now);
  const spendSince = dayKey(windowStart(SPEND_DAYS, now));

  const [
    totals,
    userDates,
    reviewDates,
    askDates,
    usageSnap,
    metricsSnap,
    normsSnap,
    errorsSnap,
    clientErrorsSnap,
    actionsSnap,
    feedbackSnap,
  ] = await Promise.all([
    Promise.all(["users", "reviews", "ai_logs", "hidden_reviews", "review_reports"].map(countOf)),
    datesSince("users", since),
    datesSince("reviews", since),
    datesSince("ai_logs", since),
    db.collection("ai_usage_daily").where("day", ">=", spendSince).get(),
    db.collection("city_metrics").select("meta").get(),
    db.collection("livability_config").doc("norms").get(),
    db.collection("error_logs").orderBy("createdAt", "desc").limit(20).get(),
    db.collection("client_errors").orderBy("createdAt", "desc").limit(20).get(),
    db.collection("admin_actions").orderBy("at", "desc").limit(10).get(),
    db.collection("feedback").orderBy("createdAt", "desc").limit(20).get(),
  ]);

  const usageDays = usageSnap.docs.map((d) => d.data());
  const sum = (key) => usageDays.reduce((acc, d) => acc + (Number(d[key]) || 0), 0);
  const byFeature = {};
  for (const d of usageDays) {
    for (const [feature, v] of Object.entries(d.byFeature || {})) {
      byFeature[feature] ??= { calls: 0, costUsd: 0 };
      byFeature[feature].calls += Number(v?.calls) || 0;
      byFeature[feature].costUsd += Number(v?.costUsd) || 0;
    }
  }
  const today = usageDays.find((d) => d.day === dayKey(new Date(now)));

  return {
    totals: { users: totals[0], reviews: totals[1], asks: totals[2], hiddenReviews: totals[3], reports: totals[4] },
    perDay: {
      users: bucketByDay(userDates, SERIES_DAYS, now),
      reviews: bucketByDay(reviewDates, SERIES_DAYS, now),
      asks: bucketByDay(askDates, SERIES_DAYS, now),
    },
    aiSpend: {
      days: SPEND_DAYS,
      // Tracking started when this shipped; earlier calls aren't counted.
      trackedSince: usageDays.map((d) => d.day).sort()[0] ?? null,
      calls: sum("calls"),
      inputTokens: sum("inputTokens"),
      outputTokens: sum("outputTokens"),
      costUsd: sum("costUsd"),
      todayUsd: Number(today?.costUsd) || 0,
      byFeature,
    },
    freshness: {
      livabilityNorms: tsToIso(normsSnap.exists ? normsSnap.data()?.updatedAt : null),
      sources: summarizeFreshness(metricsSnap.docs.map((d) => d.data())),
    },
    recentErrors: errorsSnap.docs.map((d) => {
      const e = d.data();
      return { id: d.id, method: e.method, path: e.path, status: e.status, code: e.code, message: e.message, at: tsToIso(e.createdAt) };
    }),
    recentClientErrors: clientErrorsSnap.docs.map((d) => {
      const e = d.data();
      return { id: d.id, page: e.page, message: e.message, stack: e.stack ?? null, source: e.source, build: e.build, at: tsToIso(e.createdAt) };
    }),
    recentFeedback: feedbackSnap.docs.map((d) => {
      const f = d.data();
      return {
        id: d.id,
        message: f.message,
        page: f.page,
        contact: f.contact,
        kind: f.kind ?? null,
        impact: f.impact ?? null,
        steps: f.steps ?? null,
        device: f.device ?? null,
        signedIn: f.signedIn === true || Boolean(f.userId),
        at: tsToIso(f.createdAt),
      };
    }),
    recentActions: actionsSnap.docs.map((d) => {
      const a = d.data();
      return { id: d.id, action: a.action, target: a.target, details: a.details || {}, at: tsToIso(a.at) };
    }),
  };
}

// ─── Reviews ────────────────────────────────────────────────────────────────

async function listReviews({ q = "", cityId = "", limit = 50 } = {}) {
  const pageSize = parseLimit(limit, { def: 50, max: 200 });
  let query = db.collection("reviews");
  query = cityId
    ? query.where("cityId", "==", cityId).orderBy("createdAt", "desc").orderBy(admin.firestore.FieldPath.documentId(), "desc")
    : query.orderBy("createdAt", "desc");
  // Searching scans further back, then filters in memory (fine at this site's size).
  const [snap, hiddenSnap, names] = await Promise.all([
    query.limit(q ? 1000 : pageSize).get(),
    db.collection("hidden_reviews").orderBy("hiddenAt", "desc").limit(100).get(),
    cityNames(),
  ]);
  const users = await usersById([...snap.docs, ...hiddenSnap.docs].map((d) => d.get("userId")));

  const reviews = snap.docs
    .map((d) => reviewRow(d.id, d.data(), names, users))
    .filter((r) => matchesReviewQuery(r, q))
    .slice(0, pageSize);
  const hidden = hiddenSnap.docs
    .map((d) => reviewRow(d.id, d.data(), names, users, { hiddenAt: tsToIso(d.get("hiddenAt")) }))
    .filter((r) => (!cityId || r.cityId === cityId) && matchesReviewQuery(r, q));

  return { reviews, hidden };
}

/** Takes a review off the site (stats and livability update) but keeps a copy to restore. */
async function hideReview(reviewId, actor) {
  const snap = await db.collection("reviews").doc(reviewId).get();
  if (!snap.exists) throw notFound("Review not found");
  const data = snap.data();
  const hiddenRef = db.collection("hidden_reviews").doc(reviewId);
  await hiddenRef.set({ ...data, hiddenAt: serverTime(), hiddenBy: actor?.sub ?? null });
  try {
    await deleteReviewById(reviewId);
  } catch (err) {
    await hiddenRef.delete().catch(() => {});
    throw err;
  }
  // Handled: its reports are done with.
  await deleteReportsForReview(reviewId);
  // The city's summary may quote this review: write a new one on the next visit.
  await invalidateCitySummary(data.cityId);
  await audit(actor, "review.hide", reviewId, { cityId: data.cityId, userId: data.userId });
  return { hidden: true };
}

async function unhideReview(reviewId, actor) {
  const hiddenRef = db.collection("hidden_reviews").doc(reviewId);
  const snap = await hiddenRef.get();
  if (!snap.exists) throw notFound("Hidden review not found");
  const { hiddenAt, hiddenBy, ...data } = snap.data();
  await restoreReview(reviewId, data);
  await hiddenRef.delete();
  await audit(actor, "review.unhide", reviewId, { cityId: data.cityId, userId: data.userId });
  return { restored: true };
}

/** Removes a review for good: live or hidden copy, plus its reactions. */
async function deleteReview(reviewId, actor) {
  const [liveSnap, hiddenSnap] = await Promise.all([
    db.collection("reviews").doc(reviewId).get(),
    db.collection("hidden_reviews").doc(reviewId).get(),
  ]);
  if (!liveSnap.exists && !hiddenSnap.exists) throw notFound("Review not found");
  const data = (liveSnap.exists ? liveSnap : hiddenSnap).data();
  if (liveSnap.exists) await deleteReviewById(reviewId);
  if (hiddenSnap.exists) await hiddenSnap.ref.delete();
  await deleteReactionsForReview(reviewId);
  await deleteReportsForReview(reviewId);
  await invalidateCitySummary(data.cityId);
  await audit(actor, "review.delete", reviewId, { cityId: data.cityId, userId: data.userId });
  return { deleted: true };
}

/**
 * Reported reviews, most reported first, each with the review as it stands (live or
 * already hidden) or `review: null` when its author deleted it since.
 */
async function listReports() {
  const groups = await listReportsByReview();
  if (!groups.length) return { reports: [] };
  const ids = groups.map((g) => g.reviewId);
  const [liveSnaps, hiddenSnaps, names] = await Promise.all([
    db.getAll(...ids.map((id) => db.collection("reviews").doc(id))),
    db.getAll(...ids.map((id) => db.collection("hidden_reviews").doc(id))),
    cityNames(),
  ]);
  const users = await usersById([...liveSnaps, ...hiddenSnaps].filter((s) => s.exists).map((s) => s.get("userId")));
  const reports = groups.map((g, i) => {
    const snap = liveSnaps[i].exists ? liveSnaps[i] : hiddenSnaps[i].exists ? hiddenSnaps[i] : null;
    return {
      reviewId: g.reviewId,
      cityId: g.cityId,
      cityName: names.get(g.cityId) || g.cityId,
      count: g.count,
      reasons: g.reasons,
      notes: g.notes,
      lastAt: g.lastAt != null ? new Date(g.lastAt).toISOString() : null,
      hidden: !liveSnaps[i].exists && hiddenSnaps[i].exists,
      review: snap ? reviewRow(snap.id, snap.data(), names, users) : null,
    };
  });
  return { reports };
}

/** Clears a review's reports without changing the review ("looked at it, it's fine"). */
async function dismissReports(reviewId, actor) {
  const cleared = await deleteReportsForReview(reviewId);
  await audit(actor, "reports.dismiss", reviewId, { cleared });
  return { dismissed: true, cleared };
}

// ─── Ask a local moderation ──────────────────────────────────────────────────

/**
 * Reported questions and answers, most reported first, each with the post as it
 * stands (`post: null` once it's gone) and, for an answer, the question it answers.
 * One read per city with a report.
 */
async function listQuestionReports() {
  const groups = await listReportsByPost();
  if (!groups.length) return { reports: [] };
  const cityIds = [...new Set(groups.map((g) => g.cityId))];
  const [snaps, names] = await Promise.all([
    db.getAll(...cityIds.map((id) => db.collection(QUESTIONS_COLLECTION).doc(id))),
    cityNames(),
  ]);
  const questionsByCity = new Map(snaps.map((s) => [s.id, s.exists ? s.data()?.questions ?? [] : []]));
  const found = groups.map((g) => {
    const q = questionsByCity.get(g.cityId)?.find((x) => x.id === g.questionId) ?? null;
    const post = g.answerId ? (q?.answers ?? []).find((a) => a.id === g.answerId) ?? null : q;
    return { q, post };
  });
  const users = await usersById(found.map((f) => f.post?.userId));
  const reports = groups.map((g, i) => {
    const { q, post } = found[i];
    const user = post ? users.get(post.userId) : null;
    return {
      cityId: g.cityId,
      cityName: names.get(g.cityId) || g.cityId,
      questionId: g.questionId,
      answerId: g.answerId,
      count: g.count,
      reasons: g.reasons,
      notes: g.notes,
      lastAt: g.lastAt != null ? new Date(g.lastAt).toISOString() : null,
      question: g.answerId && q ? q.text : null,
      post: post
        ? {
            text: post.text,
            userId: post.userId,
            author: user ? { name: user.displayName || null, email: user.email || null, suspended: user.suspended === true } : null,
            createdAt: new Date(post.createdAtMs).toISOString(),
          }
        : null,
    };
  });
  return { reports };
}

/** Removes a reported question (with its answers) or answer, and clears its reports. */
async function removeQuestionPost(target, actor) {
  const removed = await removePost(target);
  const cleared = await deleteReportsForPost(target);
  await audit(actor, target.answerId ? "answer.remove" : "question.remove", target.answerId ?? target.questionId, {
    ...target,
    userId: removed?.userId ?? null,
    cleared,
  });
  return { removed: true, cleared };
}

/** Clears a post's reports and leaves it up. */
async function dismissQuestionReports(target, actor) {
  const cleared = await deleteReportsForPost(target);
  await audit(actor, "questionReports.dismiss", target.answerId ?? target.questionId, { ...target, cleared });
  return { dismissed: true, cleared };
}

// ─── Data tools ─────────────────────────────────────────────────────────────

/** Rescore every city against fresh ranges. Dry run lists what would change. */
async function runLivability({ dryRun = true } = {}, actor) {
  if (dryRun) {
    const { cities, norms } = await previewAllLivability();
    const changes = cities
      .filter((c) => c.before !== c.after)
      .map((c) => ({ ...c, delta: c.after != null && c.before != null ? c.after - c.before : null }))
      .sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0));
    return { dryRun: true, cities: cities.length, changed: changes.length, changes, norms };
  }
  const { cityIds } = await refreshAllLivability();
  await audit(actor, "data.livability", "all", { cities: cityIds.length });
  return { dryRun: false, cities: cityIds.length };
}

/**
 * Drops this server's in-memory copies of city data (list, details, things to do,
 * summaries, review pages), so changes written outside it (the `ci` data CLI) show
 * up on the next request instead of within 6 hours. Costs nothing until pages are
 * visited again. Vercel's CDN may still serve its copy for up to an hour.
 */
async function reloadData(actor) {
  clearAllCityCaches();
  clearSummaryCache();
  invalidateReviewLists();
  await audit(actor, "data.reload", "all");
  return { ok: true, cleared: ["city list", "city details", "things to do", "summaries", "review pages"] };
}

const RESYNC = {
  census: {
    load: () => require("../../scripts/tasks/metrics").taskMetrics,
    owner: "metricsSync",
    fields: ["population", "medianRent", "medianIncome", "medianFamilyIncome", "medianHomeValue"],
  },
  fbi: {
    load: () => require("../../scripts/tasks/safetyApi").taskSafetyApi,
    owner: "safetySync",
    fields: ["safetyScore", "crimeIndexPer100k"],
  },
  air: {
    load: () => airQualityPatches,
    owner: "airQualitySync",
    fields: ["aqiValue", "pm25Avg"],
  },
};

/** Same `{ patches }` shape as the Census/FBI tasks' dry runs, for one city's OpenAQ air quality. */
async function airQualityPatches({ cities }) {
  const { fetchCityAirQuality } = require("../airQualityService");
  const patches = [];
  for (const cityId of cities) {
    const city = (await db.collection("cities").doc(cityId).get()).data() || {};
    if (!Number.isFinite(city.lat) || !Number.isFinite(city.lng)) continue;
    const result = await fetchCityAirQuality(city.lat, city.lng);
    if (!result) continue;
    patches.push({
      cityId,
      patch: {
        aqiValue: result.aqiValue,
        pm25Avg: result.pm25Avg,
        meta: { source: "openaq:v3-yearly", syncedAtIso: new Date().toISOString(), year: result.year, sensors: result.sensors },
      },
    });
  }
  return { patches };
}

/** Livability for a city if its metrics were `metricsDoc` (current stats and ranges). */
async function scoreWith(cityId, metricsDoc) {
  const [statsSnap, normsSnap] = await Promise.all([
    db.collection("city_stats").doc(cityId).get(),
    db.collection("livability_config").doc("norms").get(),
  ]);
  const { count, sums } = computeAveragesFromStats(statsSnap.exists ? statsSnap.data() || {} : {});
  return computeLivability({
    averages: computeAverages(count, sums),
    metrics: normalizeFlatCityMetrics(cityId, metricsDoc),
    norms: normsSnap.exists ? normsSnap.data() : null,
    count,
  }).score ?? null;
}

/** The trimmed slug if that city exists; otherwise 404. */
async function existingCitySlug(cityId) {
  const slug = String(cityId || "").trim();
  if (!isValidSlug(slug) || !(await db.collection("cities").doc(slug).get()).exists) throw notFound("City not found");
  return slug;
}

/**
 * Re-fetches one city from Census or the FBI. A dry run shows the changes and the
 * livability score they'd produce; otherwise writes them and rescores the city.
 */
async function resyncCity({ source, cityId, dryRun = true } = {}, actor) {
  const spec = RESYNC[source];
  if (!spec) throw badRequest("source must be census, fbi or air", "BAD_SOURCE");
  const slug = await existingCitySlug(cityId);

  const metricsRef = db.collection("city_metrics").doc(slug);
  const current = (await metricsRef.get()).data() || {};
  // Always fetch as a dry run first; the write below uses this same patch.
  const { patches } = await spec.load()({ cities: [slug], dryRun: true });
  const patch = patches?.[0]?.patch;
  if (!patch) {
    return { source, cityId: slug, found: false, dryRun, changes: [] };
  }

  const changes = metricDiff(current, patch, spec.fields);
  const before = await scoreWith(slug, current);
  if (dryRun) {
    return { source, cityId: slug, found: true, dryRun: true, changes, livability: { before, after: await scoreWith(slug, { ...current, ...patch }) } };
  }

  await upsertCityMetrics(slug, patch, { owner: spec.owner });
  const livability = await recomputeCityLivability(slug);
  await flushRun(`admin resync (${source})`);
  await refreshCityIndexRow(slug);
  invalidateCityListCache();
  invalidateCityDetailsCache(slug);
  await audit(actor, `data.resync.${source}`, slug, { changes });
  return { source, cityId: slug, found: true, dryRun: false, changes, livability: { before, after: livability?.score ?? null } };
}

/**
 * Rewrites one city's AI snapshot now (one model call), keeping the old one as
 * `previous`. Returns both texts so the admin can compare.
 */
async function regenerateSummary({ cityId } = {}, actor) {
  const slug = await existingCitySlug(cityId);
  if (!(await isAiFeatureEnabled("summaries"))) {
    throw serviceUnavailable("City summaries are switched off. Turn them on in Overview first.", "AI_DISABLED");
  }
  const cachedSnap = await db.collection("city_summaries").doc(slug).get();
  const cached = cachedSnap.exists ? cachedSnap.data() : null;
  const result = await generateCitySummary(slug);
  await saveSummary(slug, result, cached);
  await audit(actor, "data.summary", slug);
  return { cityId: slug, before: cached?.summary ?? null, after: result.summary };
}

/** The AI switches as saved, what's on now, and whether the env flag overrides them. */
async function getAiSettingsForAdmin() {
  return getAiSettings({ withSaved: true });
}

/** Turns Ask and/or city summaries on or off, e.g. `{ ask: false }`. */
async function setAiSettings(patch, actor) {
  await saveAiSettings(patch);
  await audit(actor, "settings.ai", "ai", patch);
  return getAiSettings({ withSaved: true });
}

/** Re-fetches one city's things to do from OpenStreetMap and saves them. Returns per-category counts. */
async function refreshAttractions({ cityId } = {}, actor) {
  const slug = await existingCitySlug(cityId);
  const { syncCityAttractions } = require("../../scripts/tasks/attractions");
  const city = (await db.collection("cities").doc(slug).get()).data() || {};
  const { skipped, before, after } = await syncCityAttractions({ id: slug, lat: city.lat ?? null, lng: city.lng ?? null });
  if (skipped) throw badRequest("This city has no coordinates to search around.", "NO_COORDINATES");
  await flushRun("admin attractions");
  invalidateCityAttractionsCache(slug);
  await audit(actor, "data.attractions", slug, { before, after });
  return { cityId: slug, before, after };
}

// ─── Users ──────────────────────────────────────────────────────────────────

async function listUsers({ now = Date.now() } = {}) {
  const since = admin.firestore.Timestamp.fromDate(windowStart(SPEND_DAYS, now));
  // Live review counts come from each user's `reviewCount` (kept by reviewService;
  // `ci user-counts` rebuilds them). Hidden reviews are few, so they're tallied here.
  const [usersSnap, hiddenSnap, quotaSnap, logsSnap] = await Promise.all([
    db.collection("users").limit(2000).get(),
    db.collection("hidden_reviews").select("userId").get(),
    db.collection("aiQuota").get(),
    db.collection("ai_logs").where("createdAt", ">=", since).select("userId", "usage").get(),
  ]);

  const tally = (docs) => {
    const m = new Map();
    for (const d of docs) {
      const id = d.get("userId");
      if (id) m.set(id, (m.get(id) || 0) + 1);
    }
    return m;
  };
  const hiddenCounts = tally(hiddenSnap.docs);
  const asks = new Map();
  for (const d of logsSnap.docs) {
    const id = d.get("userId");
    if (!id) continue;
    const a = asks.get(id) || { count: 0, costUsd: 0 };
    a.count += 1;
    a.costUsd += Number(d.get("usage")?.costUsd) || 0;
    asks.set(id, a);
  }
  const quota = new Map(quotaSnap.docs.map((d) => [d.id, d.data()]));

  const users = usersSnap.docs.map((d) => {
    const u = d.data();
    const q = quota.get(d.id);
    return {
      uid: d.id,
      name: u.displayName || null,
      email: u.email || null,
      picture: u.picture || null,
      createdAt: tsToIso(u.createdAt),
      reviews: Math.max(0, Number(u.reviewCount) || 0),
      hiddenReviews: hiddenCounts.get(d.id) || 0,
      asksToday: q && now < Number(q.resetAt) ? Number(q.count) || 0 : 0,
      asks30: asks.get(d.id)?.count || 0,
      askCost30: asks.get(d.id)?.costUsd || 0,
      suspended: u.suspended === true,
      isAdmin: isAdminUser({ email: u.email, emailVerified: u.emailVerified }, ADMIN_EMAILS),
    };
  });
  users.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return { users };
}

async function resetAskQuota(uid, actor) {
  await db.collection("aiQuota").doc(uid).delete();
  await audit(actor, "user.quota_reset", uid);
  return { reset: true };
}

async function setSuspended(uid, suspended, actor) {
  if (uid === actor?.sub) throw forbidden("You can't suspend yourself.", "SELF_SUSPEND");
  const ref = db.collection("users").doc(uid);
  const snap = await ref.get();
  if (!snap.exists) throw notFound("User not found");
  const u = snap.data();
  if (suspended && isAdminUser({ email: u.email, emailVerified: u.emailVerified }, ADMIN_EMAILS)) {
    throw forbidden("Admins can't be suspended. Remove them from ADMIN_EMAILS first.", "ADMIN_SUSPEND");
  }
  await ref.set(
    suspended
      ? { suspended: true, suspendedAt: serverTime(), suspendedBy: actor?.sub ?? null }
      : { suspended: false, suspendedAt: null, suspendedBy: null },
    { merge: true },
  );
  // Kept apart from the user doc so deleting the account doesn't lift the suspension.
  const record = db.collection(SUSPENDED_COLLECTION).doc(uid);
  if (suspended) await record.set({ suspendedAt: serverTime(), suspendedBy: actor?.sub ?? null });
  else await record.delete();
  setSuspendedLocal(uid, suspended);
  // Suspending also ends their current sessions (they can sign in again, read only).
  if (suspended) await revokeSessions(uid);
  await audit(actor, suspended ? "user.suspend" : "user.unsuspend", uid);
  return { suspended };
}

module.exports = {
  reloadData,
  // pure
  windowStart,
  bucketByDay,
  summarizeFreshness,
  metricDiff,
  matchesReviewQuery,
  // actions
  getOverview,
  listReviews,
  hideReview,
  unhideReview,
  deleteReview,
  listReports,
  dismissReports,
  listQuestionReports,
  removeQuestionPost,
  dismissQuestionReports,
  runLivability,
  resyncCity,
  regenerateSummary,
  getAiSettingsForAdmin,
  setAiSettings,
  refreshAttractions,
  listUsers,
  resetAskQuota,
  setSuspended,
};
