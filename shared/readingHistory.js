/**
 * Reading history ("היסטוריה"): the sources the reader opened, most recent first.
 * Pure helpers shared by src/state/historyStore.ts, the history sheet and scripts/selftest.js.
 *
 * An entry is { bookId, bookTitle, line, tocPath, ts }: the book plus its exact location
 * (heading path + line index). Rules:
 *  - newest first; capped to MAX_HISTORY;
 *  - opening the SAME source again (same book + same line) moves it to the top, refreshing the time
 *    instead of adding a duplicate, so consecutive identical opens collapse into one;
 *  - a different location in the same book is a new entry (an explicit jump);
 *  - reading on (scrolling) only refines the newest entry's location (`refineTop`), never adds one.
 */
'use strict';

const MAX_HISTORY = 40;

function sanitize(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || !Number.isFinite(e.bookId) || typeof e.bookTitle !== 'string' || !Number.isFinite(e.line)) continue;
    out.push({ bookId: e.bookId, bookTitle: e.bookTitle, line: Math.max(1, Math.floor(e.line)), tocPath: typeof e.tocPath === 'string' ? e.tocPath : null, ts: Number.isFinite(e.ts) ? e.ts : 0 });
  }
  return out.slice(0, MAX_HISTORY);
}

/** Records an opened source; returns a new list (the input is not mutated). */
function recordSource(list, source, now = Date.now()) {
  const entry = {
    bookId: source.bookId,
    bookTitle: source.bookTitle,
    line: Math.max(1, Math.floor(source.line || 1)),
    tocPath: source.tocPath ?? null,
    ts: now,
  };
  const rest = (list || []).filter((e) => !(e.bookId === entry.bookId && e.line === entry.line));
  return [entry, ...rest].slice(0, MAX_HISTORY);
}

/** Updates the newest entry's location when the user keeps reading the same book. */
function refineTop(list, bookId, line, tocPath) {
  const top = list && list[0];
  if (!top || top.bookId !== bookId) return list;
  const ln = Math.max(1, Math.floor(line || 1));
  if (top.line === ln && top.tocPath === (tocPath ?? null)) return list;
  // Do not create a duplicate of an older entry for the same spot.
  const rest = list.slice(1).filter((e) => !(e.bookId === bookId && e.line === ln));
  return [{ ...top, line: ln, tocPath: tocPath ?? null }, ...rest];
}

/** Removes one entry (book + line). */
function removeEntry(list, bookId, line) {
  return (list || []).filter((e) => !(e.bookId === bookId && e.line === line));
}

/** "לפני 5 דק׳" style label. */
function relativeTimeHe(ts, now = Date.now()) {
  const sec = Math.max(0, Math.round((now - ts) / 1000));
  if (sec < 60) return 'הרגע';
  const min = Math.floor(sec / 60);
  if (min < 60) return `לפני ${min} דק׳`;
  const h = Math.floor(min / 60);
  if (h < 24) return h === 1 ? 'לפני שעה' : `לפני ${h} שעות`;
  const d = Math.floor(h / 24);
  return d === 1 ? 'אתמול' : `לפני ${d} ימים`;
}

module.exports = { MAX_HISTORY, sanitize, recordSource, refineTop, removeEntry, relativeTimeHe };
