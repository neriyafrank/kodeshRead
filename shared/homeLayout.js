/**
 * What the Library (home) screen shows, as one pure decision (src/app/index.tsx, scripts/selftest.js).
 *
 *   daily   the "לימוד יומי" bar: ALWAYS shown, first, above the library tree (in every state)
 *   tree    the library tree: the WHOLE cloud library (from the book index) with installed books marked and the rest one tap
 *           from download; with no index yet (offline first launch) it is whatever is on the device (personal books, an
 *           installed library). Always shown: there is no separate "starter books" section any more.
 *   notice  what to say above the tree when it cannot show the cloud library: 'index-error' (no index and none cached:
 *           offline first launch -> retry) | null
 */
'use strict';

/** @param {{ onDemand?: boolean, indexReady?: boolean, indexError?: boolean }} s */
function homeLayout(s) {
  const onDemand = s.onDemand !== false;
  return {
    daily: true,
    tree: true,
    order: ['daily', 'tree'],
    notice: onDemand && !s.indexReady && s.indexError ? 'index-error' : null,
  };
}

module.exports = { homeLayout };
