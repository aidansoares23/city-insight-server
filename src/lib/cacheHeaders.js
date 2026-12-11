/**
 * Cache headers for public, same-for-everyone GETs (never anything that depends on
 * the signed-in user, and never a response that sets a cookie).
 *
 * `Cache-Control` is for browsers. `Vercel-CDN-Cache-Control` is read only by
 * Vercel's CDN in front of /api (it is not passed on to browsers), so a city's data
 * is fetched from here about once per CDN period instead of once per visitor.
 * That protects the free Firestore read quota under a traffic spike.
 * See docs/SCALING_PLAN.md.
 */
const CACHE = {
  // Changes with reviews: keep the shared copy short.
  short: {
    browser: "public, max-age=60, stale-while-revalidate=120",
    cdn: "max-age=60, stale-while-revalidate=300",
  },
  // Things to do, summaries, livability ranges: change weekly at most.
  long: {
    browser: "public, max-age=300, stale-while-revalidate=600",
    cdn: "max-age=3600, stale-while-revalidate=86400",
  },
};

/** Sets browser and CDN cache headers; `kind` is "short" or "long". */
function setPublicCache(res, kind) {
  const { browser, cdn } = CACHE[kind];
  res.set("Cache-Control", browser);
  res.set("Vercel-CDN-Cache-Control", cdn);
}

module.exports = { setPublicCache, CACHE };
