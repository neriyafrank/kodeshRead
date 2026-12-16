/**
 * Cold-start rules (pure JS, self-tested): what the first frame waits for, and which startup work is pushed behind it.
 *
 *  - `bootReady`: the root layout renders the app shell as soon as the RTL check and the persisted stores (theme, tabs,
 *    settings) are in. Fonts are NOT on this path (src/fonts.ts loads them in the background) and neither is the library:
 *    the shell (src/components/BootShell.tsx) paints while the databases open.
 *  - `BOOT_SPLASH_MAX_MS`: the native splash never outlives this, whatever hangs.
 *  - `indexRefreshDelay`: with a cached cloud book index on the device the tree paints from it and the network refresh
 *    waits until the first screen is idle (it downloads and parses ~2.4 MB); without a cache, or when forced
 *    (בדוק עדכונים, a stale index during a download), it runs at once.
 *  - `reuseIndexText`: a refresh whose text equals the cached text keeps the parsed index object (no JSON.parse, no
 *    validation, no rewrite of the cache file, no re-render of everything that depends on the index).
 */
'use strict';

const BOOT_SPLASH_MAX_MS = 2500;
const INDEX_REFRESH_DELAY_MS = 1500;

/** @param {{ rtl: 'loading' | 'reloading' | 'ready', storesHydrated: boolean, fontsLoaded?: boolean }} s */
function bootReady(s) {
  return s.rtl === 'ready' && !!s.storesHydrated;
}

/** Milliseconds to wait before refreshing the cloud book index from the network. */
function indexRefreshDelay({ cached, force }) {
  return cached && !force ? INDEX_REFRESH_DELAY_MS : 0;
}

/**
 * The index to publish after a network refresh: the cached object when the text is identical (`changed: false`),
 * else `parse(text)` (JSON + validation; throws on a broken index).
 * @template T
 * @param {{ text: string | null, index: T | null }} prev
 * @param {string} text
 * @param {(text: string) => T} parse
 * @returns {{ index: T, changed: boolean }}
 */
function reuseIndexText(prev, text, parse) {
  if (prev && prev.index && prev.text != null && prev.text.length === text.length && prev.text === text) return { index: prev.index, changed: false };
  return { index: parse(text), changed: true };
}

module.exports = { BOOT_SPLASH_MAX_MS, INDEX_REFRESH_DELAY_MS, bootReady, indexRefreshDelay, reuseIndexText };
