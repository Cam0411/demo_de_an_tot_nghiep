'use strict';

// Short in-memory cache in front of the analytics service. Meant for the BigQuery source: every call there
// is a query job (1-3 s even on tiny tables) and a dashboard page fires 15-25 of them, so the same page
// opened again, by another department, or reloaded by the live feed, would pay that again. BigQuery only
// changes when the MySQL -> BigQuery sync runs, so a minute of staleness costs nothing.
//
// Concurrent identical calls share one promise (no stampede); failures are not cached.

function withCache(service, { ttlMs = 60_000, maxEntries = 500, now = Date.now } = {}) {
  if (!ttlMs || ttlMs <= 0) return service;
  const store = new Map(); // key -> { at, promise }
  const cached = {};
  for (const [name, fn] of Object.entries(service)) {
    if (typeof fn !== 'function') {
      cached[name] = fn;
      continue;
    }
    cached[name] = (...args) => {
      const key = `${name}:${JSON.stringify(args)}`;
      const hit = store.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.promise;
      const promise = Promise.resolve()
        .then(() => fn.apply(service, args))
        .catch((err) => {
          if (store.get(key) && store.get(key).promise === promise) store.delete(key);
          throw err;
        });
      store.set(key, { at: now(), promise });
      if (store.size > maxEntries) store.delete(store.keys().next().value); // oldest first
      return promise;
    };
  }
  cached.clearCache = () => store.clear();
  cached.cacheSize = () => store.size;
  return cached;
}

module.exports = { withCache };
