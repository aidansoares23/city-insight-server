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
    entries.delete(key);
  }

  function clear() {
    entries.clear();
  }

  /** Drops every entry whose key passes `test`. */
  function deleteWhere(test) {
    for (const key of [...entries.keys()]) if (test(key)) entries.delete(key);
  }

  /**
   * Returns the cached value for `key`, or runs `loader()` once and caches its
   * result. Concurrent callers for the same key share a single loader call.
   * Rejections are not cached.
   */
  async function getOrLoad(key, loader) {
    const hit = get(key);
    if (hit !== undefined) return hit;
    if (inflight.has(key)) return inflight.get(key);

    const promise = (async () => set(key, await loader()))().finally(() => {
      inflight.delete(key);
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
