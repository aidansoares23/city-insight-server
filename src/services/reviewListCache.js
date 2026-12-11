const { createTtlCache } = require("../lib/ttlCache");

/**
 * The first page of each city's public review list (reviews plus reaction counts,
 * without the viewer's own reaction), keyed "cityId:pageSize". Every city visit
 * loads it, and prod runs on Firestore's free read quota.
 *
 * Review and reaction writes in this process clear the city they touch, so it never
 * shows stale data from here. The TTL only bounds staleness from writes made
 * elsewhere (the admin CLI scripts).
 */
const reviewListCache = createTtlCache({ ttlMs: 6 * 60 * 60 * 1000, maxEntries: 500 });

/**
 * Drops a city's cached review pages, or every city's when `cityId` is omitted
 * (for writes that don't know their city, such as deleting an account).
 */
function invalidateReviewLists(cityId) {
  if (!cityId) return reviewListCache.clear();
  const prefix = `${cityId}:`;
  reviewListCache.deleteWhere((key) => key.startsWith(prefix));
}

module.exports = { reviewListCache, invalidateReviewLists };
