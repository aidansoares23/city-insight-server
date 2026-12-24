/**
 * Small in-memory TTL cache with optional size cap and in-flight de-duplication.
 *
 * Replaces the hand-rolled `{ data, loadedAt }` maps that used to live in each
 * service. Per-process only: it resets on restart and is not shared between
 * instances, which is fine for a single Render dyno.
 *
 * @param {object} options
 * @param {number} options.ttlMs - how long an entry stays fresh
 * @param {number} [options.maxEntries=Infinity] - oldest entry is evicted past this size
 */
function createTtlCache({ ttlMs, maxEntries = Infinity }) {
  const entries = new Map(); // key -> { value, expiresAt }
  const inflight = new Map(); // key -> Promise
  // Bumped by every delete/clear. A load that started before one may have read the data
  // the write just replaced, so it returns its value but doesn't cache it.
  let epoch = 0;

  function get(key) {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  function set(key, value) {
    entries.delete(key); // re-insert so Map order tracks recency of writes
    entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value);
    }
    return value;
  }

  function del(key) {
    epoch += 1;
    entries.delete(key);
    inflight.delete(key);
  }

  function clear() {
    epoch += 1;
    entries.clear();
    inflight.clear();
  }

  /** Drops every entry whose key passes `test`. */
  function deleteWhere(test) {
    epoch += 1;
    for (const key of [...entries.keys()]) if (test(key)) entries.delete(key);
    for (const key of [...inflight.keys()]) if (test(key)) inflight.delete(key);
  }

  /**
   * Returns the cached value for `key`, or runs `loader()` once and caches its
   * result. Concurrent callers for the same key share a single loader call.
   * Rejections are not cached, and neither is a result whose load overlapped an
   * invalidation (it may predate the write that caused it).
   */
  async function getOrLoad(key, loader) {
    const hit = get(key);
    if (hit !== undefined) return hit;
    if (inflight.has(key)) return inflight.get(key);

    const startedAt = epoch;
    const promise = (async () => {
      const value = await loader();
      return epoch === startedAt ? set(key, value) : value;
    })().finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key);
    });
    inflight.set(key, promise);
    return promise;
  }

  return {
    get,
    set,
    delete: del,
    clear,
    deleteWhere,
    getOrLoad,
    get size() {
      return entries.size;
    },
  };
}

module.exports = { createTtlCache };
