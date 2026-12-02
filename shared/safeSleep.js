/**
 * Background-safe sleep (pure, injected). React Native drives JS timers (`setTimeout` / `setInterval`) from the
 * Choreographer: once the Activity is paused (app in the background, screen off) they stop firing, even while a
 * foreground service keeps the process running. A step that merely WAITS on a timer therefore hangs until the user
 * returns to the app — this is what held the library swap at `finalize:close_db` (shared/coreFinalize.js `installFile`
 * settle pause) with the notification stuck on the last stage.
 *
 * `createSafeSleep({ native, timer })`:
 *   native()  -> a function `(ms) => Promise` backed by a NATIVE thread (modules/streaming-download `sleep`; its result
 *               comes back through the module's promise, which does not depend on frames), or null where unavailable
 *   timer     -> setTimeout-like, the fallback (web, iOS, Expo Go: there the app is not expected to run backgrounded)
 * Never rejects. Without either it resolves at once (a microtask hop).
 */
'use strict';

function createSafeSleep(o) {
  const opts = o || {};
  const timer = opts.timer || ((fn, ms) => setTimeout(fn, ms));
  return (ms) => {
    const wait = Number(ms) > 0 ? Math.min(Number(ms), 60000) : 0;
    if (!wait) return Promise.resolve();
    const native = typeof opts.native === 'function' ? opts.native() : null;
    if (native) return Promise.resolve(native(wait)).then(() => undefined, () => undefined);
    return new Promise((resolve) => timer(resolve, wait));
  };
}

module.exports = { createSafeSleep };
