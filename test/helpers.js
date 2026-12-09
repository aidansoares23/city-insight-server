// Shared test helpers. Firestore, Anthropic and config are faked by putting a module
// object straight into require.cache before the code under test requires it.
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

/** Makes `require(<repo-relative path>)` return `exports` until the cache entry is replaced. */
function setMock(relPath, exports) {
  const resolved = require.resolve(path.resolve(ROOT, relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

/** Requires a repo-relative module from scratch, so it picks up the current mocks. */
function fresh(relPath) {
  const resolved = require.resolve(path.resolve(ROOT, relPath));
  delete require.cache[resolved];
  return require(resolved);
}

module.exports = { setMock, fresh, ROOT };
