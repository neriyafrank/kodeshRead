'use strict';
/**
 * Tap feedback rules (pure, no React Native): every pressable in the app (`src/components/Pressable.tsx`) shows that a tap
 * was received, and a tap whose handler returns a Promise stays visibly busy until the work ends.
 *
 * - A pressable whose `style` is NOT a function gets the default pressed look (`PRESSED_OPACITY`). A style function
 *   (`({ pressed }) => ...`) draws its own pressed look and is left alone; `feedback="none"` opts out (backdrops).
 * - `onPress` returning a thenable = busy: the pressed look is held (the style function is called with
 *   `pressed: true`), `aria-busy` is set, further taps are ignored (no double submit), and a small spinner
 *   appears only after `SPINNER_DELAY_MS` (quick work never flickers).
 */

const PRESSED_OPACITY = 0.55;
const BUSY_OPACITY = 0.6;
const SPINNER_DELAY_MS = 150;

function isThenable(value) {
  return value != null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

/**
 * The state handed to the caller's style / children functions: pressed while the finger is down OR while busy.
 * @param {{ pressed: boolean, hovered?: boolean }} state
 * @param {boolean} busy
 */
function effectiveState(state, busy) {
  return busy && !state.pressed ? { ...state, pressed: true } : state;
}

/**
 * The extra style the wrapper adds on top of the caller's style (null = nothing).
 * @param {{ pressed: boolean, busy: boolean, custom: boolean, feedback?: 'auto' | 'none' }} p
 *   custom = the caller's style is a function (it draws its own pressed look).
 */
function feedbackStyle({ pressed, busy, custom, feedback }) {
  if (feedback === 'none') return null;
  if (busy) return custom ? null : { opacity: BUSY_OPACITY };
  if (pressed && !custom) return { opacity: PRESSED_OPACITY };
  return null;
}

/**
 * Runs a tap: ignores it while busy, calls the handler, and reports busy start / end when it returns a thenable.
 * Returns true when the tap started async work.
 * @param {{ busy: boolean, handler?: ((...a: any[]) => unknown) | null, args?: unknown[], setBusy: (b: boolean) => void, alive?: () => boolean }} p
 */
function runTap({ busy, handler, args = [], setBusy, alive = () => true }) {
  if (busy || typeof handler !== 'function') return false;
  const result = handler(...args);
  if (!isThenable(result)) return false;
  setBusy(true);
  const done = () => {
    if (alive()) setBusy(false);
  };
  Promise.resolve(result).then(done, done);
  return true;
}

module.exports = { PRESSED_OPACITY, BUSY_OPACITY, SPINNER_DELAY_MS, isThenable, effectiveState, feedbackStyle, runTap };
