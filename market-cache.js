'use strict';

// Public market data only. One instance per page or Node process.
const MarketCache = (() => {
  const ttl = Object.freeze({ quote: 30000, wallets: 60000, catalog: 300000, history: 900000 });

  function create({ now = () => Date.now(), maxEntries = 256 } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError('缓存容量无效');
    const entries = new Map();
    const pending = new Map();
    const counts = { hits: 0, misses: 0, joined: 0, evicted: 0 };

    function subscribe(key, job, signal) {
      job.readers++;
      return new Promise((resolve, reject) => {
        function cancel() {
          if (--job.readers === 0 && pending.get(key) === job) {
            pending.delete(key);
            job.controller.abort();
          }
          reject(signal.reason);
        }
        signal?.addEventListener('abort', cancel, { once: true });
        job.promise.then(resolve, reject).finally(() => signal?.removeEventListener('abort', cancel));
      });
    }

    async function get(key, lifetime, load, { signal, force = false, cacheable } = {}) {
      signal?.throwIfAborted();
      const start = now();
      const saved = entries.get(key);
      if (saved) {
        entries.delete(key);
        if (!force && start >= saved.start && start < saved.expires) {
          counts.hits++;
          entries.set(key, saved);
          return structuredClone(saved.value);
        }
      }

      let job = pending.get(key);
      if (job) {
        counts.joined++;
      } else {
        counts.misses++;
        job = { controller: new AbortController(), readers: 0 };
        pending.set(key, job);
        job.promise = Promise.resolve().then(async () => {
          job.controller.signal.throwIfAborted();
          const value = await load(job.controller.signal);
          // A cancelled, slow or superseded request must never repopulate the cache.
          const expires = start + lifetime;
          if (pending.get(key) === job && now() < expires && (!cacheable || cacheable(value))) {
            if (entries.size >= maxEntries) {
              entries.delete(entries.keys().next().value);
              counts.evicted++;
            }
            entries.set(key, { value, start, expires });
          }
          return value;
        }).finally(() => {
          if (pending.get(key) === job) pending.delete(key);
        });
      }
      return structuredClone(await subscribe(key, job, signal));
    }

    return { get, stats: () => ({ ...counts, size: entries.size, pending: pending.size }) };
  }

  return { ttl, create, shared: create() };
})();

if (typeof module !== 'undefined') module.exports = MarketCache;
