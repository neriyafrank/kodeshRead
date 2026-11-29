/**
 * Coalescing JSON storage for zustand `persist` (pure JS, io injected; shared by the app and scripts/selftest.js).
 *
 * `createJSONStorage` serializes the whole persisted state and writes it to AsyncStorage on EVERY state change. For a
 * store that changes per keystroke (the search query, whose state also holds a books scope of up to thousands of ids)
 * that is a JSON.stringify + a native write per key press. This storage keeps the latest value in memory and writes it
 * once the changes pause for `delayMs` (trailing debounce), or at once on `flush()` (the app going to the background).
 *
 *   const storage = createDeferredStorage(AsyncStorage, { delayMs: 300 });
 *   persist(..., { storage })            // zustand PersistStorage: getItem / setItem / removeItem
 *   storage.flush()                      // write what is pending now (AppState background)
 *
 *  - getItem returns the pending value when there is one (never a stale stored copy).
 *  - removeItem drops the pending value first (a cleared store is never re-written by a late timer).
 *  - A failing backend write is reported to `onError` and never throws into the store.
 */
'use strict';

function createDeferredStorage(backend, opts) {
  const delayMs = opts && opts.delayMs != null ? opts.delayMs : 300;
  const setTimer = (opts && opts.setTimeout) || setTimeout;
  const clearTimer = (opts && opts.clearTimeout) || clearTimeout;
  const onError = (opts && opts.onError) || (() => undefined);
  /** name -> latest StorageValue not yet written */
  const pending = new Map();
  const timers = new Map();
  const stats = { sets: 0, writes: 0 };

  const write = (name) => {
    const t = timers.get(name);
    if (t != null) clearTimer(t);
    timers.delete(name);
    if (!pending.has(name)) return Promise.resolve();
    const value = pending.get(name);
    pending.delete(name);
    stats.writes++;
    let text;
    try {
      text = JSON.stringify(value);
    } catch (e) {
      onError(e);
      return Promise.resolve();
    }
    // Started synchronously: a flush from a background / unload handler reaches the backend before the handler returns.
    try {
      return Promise.resolve(backend.setItem(name, text)).catch(onError);
    } catch (e) {
      onError(e);
      return Promise.resolve();
    }
  };

  return {
    getItem(name) {
      if (pending.has(name)) return pending.get(name);
      return Promise.resolve(backend.getItem(name)).then((text) => (text == null ? null : JSON.parse(text)));
    },
    setItem(name, value) {
      stats.sets++;
      pending.set(name, value);
      const t = timers.get(name);
      if (t != null) clearTimer(t);
      timers.set(
        name,
        setTimer(() => void write(name), delayMs),
      );
    },
    removeItem(name) {
      const t = timers.get(name);
      if (t != null) clearTimer(t);
      timers.delete(name);
      pending.delete(name);
      return backend.removeItem(name);
    },
    /** Writes every pending value now. */
    flush() {
      return Promise.all([...pending.keys()].map(write)).then(() => undefined);
    },
    get pendingCount() {
      return pending.size;
    },
    stats,
  };
}

module.exports = { createDeferredStorage };
