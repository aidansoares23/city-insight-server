const { createTtlCache } = require("../lib/ttlCache");

/**
 * The first page of each city's public review list (reviews plus reaction counts,
 * without the viewer's own reaction). It is the most-read uncached query on the
 * site, and prod runs on Firestore's free read quota.
 *
 * Every review or reaction write clears the whole cache, so it never shows stale
 * data from this process. The TTL only bounds staleness from writes made elsewhere
 * (the admin CLI).
 */
const reviewListCache = createTtlCache({ ttlMs: 5 * 60 * 1000, maxEntries: 500 });

/** Drops every cached review page. Call after any review or reaction write. */
function invalidateReviewLists() {
  reviewListCache.clear();
}

module.exports = { reviewListCache, invalidateReviewLists };
