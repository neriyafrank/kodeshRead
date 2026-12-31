/**
 * Background preload of the commentary drawer while a book is read (the drawer is closed): the paragraphs the user is
 * most likely to open next get their drawer session (shared/commentaryLoad.js) ready ahead of time, so a tap on a
 * paragraph opens the drawer on a ready frame (no SQL, no spinner). Pure JS, shared by BookReader and the self-test /
 * perf:commentary.
 *
 * What is preloaded (`preloadTargets`): only paragraphs with links, in this order
 *   1. the reading line's paragraph (the first linked row at / after it: what follow mode would show),
 *   2. the rest of the screen, in the reading direction (a tap is always on a visible paragraph),
 *   3. a few paragraphs past the screen in the reading direction (where the user is scrolling to),
 *   4. one paragraph behind (a step back).
 * at most `max` (8). The first `full` (2) are read completely (every commentator), the others only up to their first
 * frame (every header + the top open cards' text): a few KB each, so the budget stays small on a busy page.
 *
 * When (`createCommentaryPreloader`): one paragraph at a time, each after `idle()` (the app: the user has not scrolled
 * for a moment and the frame has painted). New targets (the user scrolled on) replace the old ones at once: a session
 * that is no longer a target pauses at its next SQL statement (`live`), keeps what it read (the drawer's LRU cache), and
 * resumes if it becomes a target again. Nothing runs while `enabled` is false (the drawer is open: it loads its own
 * paragraph and ‹ › neighbours).
 */
'use strict';

/** Paragraphs preloaded around the reading line, at most. */
const MAX_TARGETS = 8;
/** Of those, the nearest ones read completely (the rest: first frame only). */
const FULL_TARGETS = 2;
/** Linked paragraphs past the screen, in the reading direction. */
const AHEAD = 3;
/** Linked paragraphs behind the reading line (against the reading direction). */
const BEHIND = 1;

const linked = (r) => !!r && !r.is_heading && r.link_count > 0;

/**
 * Lines to preload, nearest-first (see the header).
 * @param rows   the reader's loaded window (line_index, link_count, is_heading), in book order
 * @param o      { anchor: index of the reading line's row, last?: index of the last visible row (default anchor),
 *                 direction?: 1 forward (default) | -1 backward, max?, ahead?, behind? }
 */
function preloadTargets(rows, o) {
  const n = rows ? rows.length : 0;
  if (!n) return [];
  const anchor = Math.max(0, Math.min(n - 1, o.anchor | 0));
  const last = Math.max(anchor, Math.min(n - 1, o.last != null ? o.last : anchor));
  const dir = o.direction === -1 ? -1 : 1;
  const max = Math.max(0, o.max != null ? o.max : MAX_TARGETS);
  const ahead = Math.max(0, o.ahead != null ? o.ahead : AHEAD);
  const behind = Math.max(0, o.behind != null ? o.behind : BEHIND);
  const out = [];
  const add = (i) => {
    if (out.length < max && linked(rows[i]) && !out.includes(rows[i].line_index)) out.push(rows[i].line_index);
  };
  // 1 + 2: the screen, from the reading line in the reading direction (backward: from the bottom up).
  if (dir === 1) for (let i = anchor; i <= last; i++) add(i);
  else for (let i = last; i >= anchor; i--) add(i);
  // The reading line's paragraph has no links but the next one does (follow mode would show it): it is still first.
  if (dir === 1 && !out.length) {
    for (let i = last + 1; i < n && !out.length; i++) add(i);
  }
  // 3: past the screen, in the reading direction.
  let k = 0;
  for (let i = dir === 1 ? last + 1 : anchor - 1; i >= 0 && i < n && k < ahead; i += dir) {
    if (linked(rows[i]) && !out.includes(rows[i].line_index)) {
      add(i);
      k++;
    }
  }
  // 4: behind.
  k = 0;
  for (let i = dir === 1 ? anchor - 1 : last + 1; i >= 0 && i < n && k < behind; i -= dir) {
    if (linked(rows[i]) && !out.includes(rows[i].line_index)) {
      add(i);
      k++;
    }
  }
  return out;
}

/**
 * @param o { live: LiveKeys (commentaryLoad.createLiveKeys), owner?: any, keyOf: (line) => string,
 *            session: (line) => CommentaryLoad, idle?: () => Promise, full?: number, onDone?: (stats) => void }
 */
function createCommentaryPreloader(o) {
  const owner = o.owner || {};
  const full = o.full != null ? o.full : FULL_TARGETS;
  const idle = o.idle || (() => Promise.resolve());
  let targets = [];
  let enabled = true;
  let gen = 0;
  let running = null;
  const stats = { runs: 0, started: 0, completed: 0, firstFrames: 0, interrupted: 0 };

  const publish = () => o.live.set(owner, enabled ? targets.map(o.keyOf) : []);

  async function loop(g) {
    stats.runs++;
    for (let i = 0; i < targets.length; i++) {
      await idle();
      if (g !== gen || !enabled) return void stats.interrupted++;
      const line = targets[i];
      const s = o.session(line);
      const firstOnly = i >= full;
      const before = s.snapshot();
      if (before.complete || (firstOnly && before.ready)) continue; // already there (an earlier pass, the drawer)
      stats.started++;
      try {
        await s.start(firstOnly ? { firstOnly: true } : undefined);
      } catch {
        /* a failed load is replaced by the cache on the next ensure */
      }
      if (g !== gen || !enabled) return void stats.interrupted++;
      const snap = s.snapshot();
      if (snap.complete) stats.completed++;
      else if (snap.ready) stats.firstFrames++;
    }
    if (o.onDone) o.onDone({ ...stats });
  }

  function kick() {
    const g = ++gen;
    if (!enabled || !targets.length) return Promise.resolve();
    const p = (running = loop(g).finally(() => {
      if (running === p) running = null;
    }));
    return p;
  }

  return {
    /** New paragraphs to preload (nearest-first). The same list again is a no-op; another list restarts. */
    update(lines) {
      const next = (lines || []).filter((l) => l != null);
      if (next.length === targets.length && next.every((l, i) => l === targets[i]) && (running || !enabled)) return running || Promise.resolve();
      targets = next;
      publish();
      return kick();
    },
    /** false: stop (the drawer is open, the reader is covered); true: pick the current targets up again. */
    setEnabled(on) {
      if (on === enabled) return;
      enabled = on;
      publish();
      if (on) kick();
      else gen++;
    },
    /** The reader closed: nothing is wanted any more. */
    stop() {
      gen++;
      targets = [];
      o.live.clear(owner);
    },
    get targets() {
      return targets.slice();
    },
    /** Settles when the current pass is over (tests / perf). */
    idle: () => running || Promise.resolve(),
    stats: () => ({ ...stats }),
  };
}

module.exports = { MAX_TARGETS, FULL_TARGETS, AHEAD, BEHIND, preloadTargets, createCommentaryPreloader };
