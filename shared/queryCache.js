/**
 * Small bounded async cache for hot, immutable-per-library reads (pure JS; shared by the app and scripts/selftest.js).
 *
 *   const toc = createQueryCache({ maxEntries: 24 });
 *   toc.get(owner, key, () => loadToc(...))   -> Promise (cached value, the in-flight load, or a new load)
 *   toc.peek(owner, key)                      -> the settled value, or undefined (sync: first render without a spinner)
 *
 *  - `owner` is the library the value was read from (the router of one library generation). A different owner
 *    drops everything first, so a value of a replaced library (new core, import, removal) is never served.
 *  - Concurrent `get`s of one key share ONE load (rapid re-taps, two components mounting together).
 *  - A failed load is not cached: the next `get` retries (no permanently broken entry, no stuck spinner).
 *  - Least recently used entries are evicted beyond `maxEntries` (bounded memory).
 */
'use strict';

function createQueryCache(opts) {
  const maxEntries = Math.max(1, (opts && opts.maxEntries) || 32);
  let owner;
  let hasOwner = false;
  /** key -> { promise, done, value } (Map insertion order = recency) */
  const map = new Map();
  const stats = { hits: 0, misses: 0, shared: 0, evictions: 0, failures: 0 };

  const own = (o) => {
    if (!hasOwner || o !== owner) {
      map.clear();
      owner = o;
      hasOwner = true;
    }
  };
  const touch = (key, entry) => {
    map.delete(key);
    map.set(key, entry);
  };
  const trim = () => {
    while (map.size > maxEntries) {
      map.delete(map.keys().next().value);
      stats.evictions++;
    }
  };

  return {
    get(o, key, load) {
      own(o);
      const hit = map.get(key);
      if (hit) {
        touch(key, hit);
        if (hit.done) stats.hits++;
        else stats.shared++;
        return hit.promise;
      }
      stats.misses++;
      const entry = { done: false, value: undefined, promise: null };
      entry.promise = Promise.resolve()
        .then(load)
        .then(
          (value) => {
            entry.done = true;
            entry.value = value;
            return value;
          },
          (e) => {
            stats.failures++;
            // Only this exact entry: a newer load of the same key (after a clear) stays.
            if (map.get(key) === entry) map.delete(key);
            throw e;
          },
        );
      map.set(key, entry);
      trim();
      return entry.promise;
    },
    peek(o, key) {
      if (!hasOwner || o !== owner) return undefined;
      const hit = map.get(key);
      return hit && hit.done ? hit.value : undefined;
    },
    has(o, key) {
      return hasOwner && o === owner && map.has(key);
    },
    delete(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
      hasOwner = false;
      owner = undefined;
    },
    get size() {
      return map.size;
    },
    stats,
  };
}

/**
 * Monotonic "latest request wins" guard: `const id = latest.next()`, then after an await `if (!latest.is(id)) return`.
 * `cancel()` makes every outstanding id stale (unmount / a reset), so a slow older result never overwrites a newer one.
 */
function createLatest() {
  let current = 0;
  return {
    next: () => ++current,
    is: (id) => id === current,
    cancel: () => {
      current++;
    },
    get current() {
      return current;
    },
  };
}

/**
 * Tap guard for actions that must not run twice from one burst of taps (opening a screen / a book, starting a download):
 * `guard.run(key, fn)` runs `fn` unless the same key ran less than `windowMs` ago (returns false then). Keys are
 * independent, so a different action right after is never swallowed. `now` is injectable for tests.
 */
function createTapGuard(opts) {
  const windowMs = (opts && opts.windowMs) || 450;
  const now = (opts && opts.now) || (() => Date.now());
  const last = new Map();
  return {
    run(key, fn) {
      const t = now();
      const prev = last.get(key);
      if (prev != null && t - prev < windowMs && t >= prev) return false;
      last.set(key, t);
      if (last.size > 64) last.delete(last.keys().next().value);
      fn();
      return true;
    },
    reset: () => last.clear(),
  };
}

module.exports = { createQueryCache, createLatest, createTapGuard };
