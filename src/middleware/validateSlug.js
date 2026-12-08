const { normalizeSlug, isValidSlug } = require("../lib/slugs");
const { notFound } = require("../lib/errors");

/**
 * `router.param("slug", validateSlugParam)` handler: normalizes `req.params.slug`
 * (trim + lowercase) and 404s malformed slugs before they reach Firestore.
 * A malformed slug can't name a real city, so 404 is the honest answer.
 */
function validateSlugParam(req, res, next, raw) {
  const slug = normalizeSlug(raw);
  if (!isValidSlug(slug)) return next(notFound("City not found"));
  req.params.slug = slug;
  return next();
}

module.exports = { validateSlugParam };
