/**
 * Reader jumps: the pure rules behind every navigation INTO a BookReader (Quick Jump, TOC, daily study, search
 * results, history, commentary "פתח בספר", the drawer's ‹ ›), shared by src/state/tabsStore.ts,
 * src/components/reader/BookReader.tsx and scripts/selftest.js.
 *
 *  - Requests (`openBookState` / `requestJumpState`): every request carries a fresh, strictly increasing nonce, so
 *    a jump to the book that is already open, or to the very same line after scrolling away, is always a new
 *    request. A tab that already exists has its saved line preset to the target (lineOffset 0): the tab subtitle,
 *    the TOC highlight and a reader that mounts before it may consume the request all start from the target,
 *    never from the stale reading position.
 *  - Plan (`planJump`): scroll inside the loaded window only when the target row can actually reach the reading
 *    line there (enough rows below it, or the window ends at the book's end, whose footer leaves room); otherwise
 *    re-centre the window on the target (a fresh list mounted at the target index).
 *  - Landing (`landingDelta` / `isLanded`): the target's top must sit on the reading line (within a few px), not
 *    merely somewhere on screen; the reader re-aligns a bounded number of times after layout (variable-height rows,
 *    FlashList estimates).
 *  - Controller (`createJumpController`): one per reader. `begin()` returns a monotonic token; only the latest token
 *    may commit a window, scroll, verify or set a highlight (a slow far load never lands over a newer jump, an old
 *    verification never scrolls back to an old target). While a jump is loading / settling, scroll events do not
 *    move the saved position (the jump records the landed line itself). On refocus, the saved-position restore runs
 *    only when no jump is pending for the tab and none is still loading (`shouldRestore`); it restores the position
 *    held at refocus, which a jump that landed while the reader was covered has already moved to its target.
 */
'use strict';

/** Rows the window must hold after the target for an in-window scroll to put it on the reading line. */
const JUMP_ROOM_BELOW = 40;
/** Rows before the target (unless the window starts at line 1): a backward extend right after the jump never shifts it. */
const JUMP_ROOM_ABOVE = 2;
/** A target whose top is within this many px of the reading line has landed. */
const LAND_TOLERANCE_PX = 3;
/** After a window commit / scroll: how long scroll events are treated as the jump's own (verification window). */
const JUMP_SETTLE_MS = 700;
/** Re-alignment passes after layout (a list mounted at the book's end may need a few until its footer is measured). */
const VERIFY_ATTEMPTS = 6;
/** A jump whose window never arrives (a hung query) stops holding back scroll tracking after this long. */
const LOAD_GUARD_MS = 8000;

const clampLine = (line, total) => {
  const n = Math.floor(Number(line));
  const t = Number.isFinite(total) && total > 0 ? Math.floor(total) : Infinity;
  return Math.min(Math.max(1, Number.isFinite(n) ? n : 1), t);
};

/** Index of the first row with line_index >= line (-1 when none): the reader lands on the next real paragraph. */
function rowIndexAtOrAfter(rows, line) {
  let lo = 0;
  let hi = rows.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].line_index >= line) {
      ans = mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return ans;
}

/**
 * How to reach `line`: `{ kind: 'scroll', target, index, line }` (inside the loaded window, `line` = the row it lands
 * on) or `{ kind: 'load', target }` (re-centre the window on `target`).
 */
function planJump({ line, total, first = 1, rows, range, recenter = false, listReady = true, roomBelow = JUMP_ROOM_BELOW, roomAbove = JUMP_ROOM_ABOVE }) {
  // `first`: a scoped reader's first line (one part of the one-book Tur); targets are clamped into [first, total].
  const target = Math.max(first, clampLine(line, total));
  const load = { kind: 'load', target };
  if (recenter || !listReady || !Array.isArray(rows) || !rows.length || !range) return load;
  if (target < range.from || target > range.to) return load;
  const index = rowIndexAtOrAfter(rows, target);
  if (index < 0) return load;
  const atBookEnd = Number.isFinite(total) && range.to >= total;
  if (rows.length - 1 - index < roomBelow && !atBookEnd) return load;
  if (index < roomAbove && range.from > first) return load;
  return { kind: 'scroll', target, index, line: rows[index].line_index };
}

/** Signed px between the row's top and where it should be (reading line minus the wanted offset into the row). */
function landingDelta({ rowY, firstItemOffset = 0, scrollY, anchor, lineOffset = 0 }) {
  return rowY + firstItemOffset - scrollY - (anchor - lineOffset);
}

const isLanded = (delta, tolerance = LAND_TOLERANCE_PX) => Number.isFinite(delta) && Math.abs(delta) <= tolerance;

/**
 * Per-reader jump state. Phases: idle -> loading (window query / scroll in progress) -> settling (laid out, being
 * verified) -> idle. A newer `begin()` supersedes everything older.
 */
function createJumpController({ now = Date.now, settleMs = JUMP_SETTLE_MS } = {}) {
  let seq = 0;
  let phase = 'idle';
  let deadline = 0;
  /** Bumped whenever a jump commits its target (window or scroll): a cover snapshot older than it is stale. */
  let applied = 0;
  const current = (t) => t === seq;
  return {
    /** A new jump (or a restore load): returns its token; any older token is stale from now on. */
    begin() {
      seq += 1;
      phase = 'loading';
      deadline = now() + LOAD_GUARD_MS;
      return seq;
    },
    isCurrent: current,
    /** The window holding the target is committed / the scroll was issued: verification starts. */
    landed(t) {
      if (!current(t)) return false;
      applied += 1;
      phase = 'settling';
      deadline = now() + settleMs;
      return true;
    },
    /** Verification of `t` may still act (scroll again). */
    verifying(t) {
      return current(t) && phase === 'settling' && now() <= deadline + settleMs;
    },
    /** Another verification pass scrolled: keep scroll events treated as the jump's own a little longer. */
    extend(t) {
      if (current(t) && phase === 'settling') deadline = now() + settleMs;
    },
    /** The jump is over (landed exactly, gave up re-aligning, or failed). */
    done(t) {
      if (current(t)) phase = 'idle';
    },
    /** The user dragged the list: stop verifying (never fight the user); a load in flight still lands. */
    userScroll() {
      if (phase === 'settling') phase = 'idle';
    },
    /** Programmatic scroll still in progress: scroll events must not move the saved position. */
    settling() {
      return phase !== 'idle' && now() <= deadline;
    },
    busy() {
      return phase !== 'idle';
    },
    /**
     * On refocus after being covered: may the reader put its reading position back on the reading line? Never while a
     * jump is pending for the tab (it runs instead) or still loading (it lands by itself). While covered, scroll events
     * never move the position, so the position to restore is the one held at refocus: the covered reading line, or the
     * target of a jump that landed while covered.
     */
    shouldRestore({ pendingForTab = false } = {}) {
      return !pendingForTab && !(phase === 'loading' && now() <= deadline);
    },
    /** Jumps that committed their target so far (diagnostics / tests). */
    get applied() {
      return applied;
    },
    get seq() {
      return seq;
    },
    get phase() {
      return phase;
    },
  };
}

/**
 * tabsStore.openBook: opens (or re-uses) the book's tab. Returns `{ tabs, activeTabId, pendingJump, tabId }`.
 * `ids` = `{ nonce, tabId, now }` (injected: the store keeps the counter, tests pass fixed values).
 */
function openBookState(state, book, opts, ids, maxTabs) {
  const o = opts || {};
  const tabs = state.tabs || [];
  const explicit = o.line != null;
  const line = Math.max(1, Math.floor(Number(o.line) || 1));
  // The Tur's parts (shared/bookParts.js) are tabs of their own; `book.part` undefined = any tab of the book.
  const wantPart = book.part === undefined ? undefined : book.part || null;
  const samePart = (t) => wantPart === undefined || (t.part || null) === wantPart;
  const existing = o.newTab ? undefined : tabs.find((t) => t.bookId === book.bookId && samePart(t));
  const tabId = existing ? existing.tabId : ids.tabId;
  const now = ids.now;
  let next;
  if (existing) {
    // An explicit target presets the saved line (the reader re-confirms the exact row + heading once it lands).
    next = tabs.map((t) => (t.tabId === tabId ? { ...t, lastUsed: now, ...(explicit ? { currentLineIndex: line, lineOffset: 0 } : null) } : t));
  } else {
    // A new tab of one Tur part opened without a target starts at the part (`book.startLine`).
    const startAt = explicit || !(book.startLine > 0) ? line : Math.floor(book.startLine);
    const tab = { tabId, bookId: book.bookId, bookTitle: book.bookTitle, currentLineIndex: startAt, tocPath: null, lineOffset: 0, lastUsed: now };
    if (wantPart) tab.part = wantPart;
    next = [...tabs, tab];
    if (maxTabs && next.length > maxTabs) {
      // Drop the least recently used inactive tab.
      const candidates = next.filter((t) => t.tabId !== state.activeTabId && t.tabId !== tabId);
      const drop = candidates.reduce((a, t) => (!a || (t.lastUsed || 0) < (a.lastUsed || 0) ? t : a), undefined);
      next = next.filter((t) => t !== drop);
    }
  }
  // Opening a book from the tree without a target restores where you left off.
  const keepPosition = !!existing && !explicit;
  const pendingJump = keepPosition
    ? null
    : {
        tabId,
        line: !existing && !explicit && book.startLine > 0 ? Math.floor(book.startLine) : line,
        highlight: !!o.highlight,
        highlightEnd: o.highlightEnd,
        terms: o.terms && o.terms.length ? o.terms : undefined,
        nonce: ids.nonce,
      };
  return { tabs: next, activeTabId: tabId, pendingJump, tabId };
}

/** tabsStore.requestJump (TOC, in-reader jumps): a fresh request + the tab's saved line preset to the target. */
function requestJumpState(state, tabId, line, highlight, nonce) {
  const target = Math.max(1, Math.floor(Number(line) || 1));
  const tabs = (state.tabs || []).map((t) => (t.tabId === tabId ? { ...t, currentLineIndex: target, lineOffset: 0 } : t));
  return { tabs, pendingJump: { tabId, line: target, highlight: highlight !== false, nonce } };
}

module.exports = {
  JUMP_ROOM_BELOW,
  JUMP_ROOM_ABOVE,
  LAND_TOLERANCE_PX,
  JUMP_SETTLE_MS,
  VERIFY_ATTEMPTS,
  LOAD_GUARD_MS,
  clampLine,
  rowIndexAtOrAfter,
  planJump,
  landingDelta,
  isLanded,
  createJumpController,
  openBookState,
  requestJumpState,
};
