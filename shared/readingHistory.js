/**
 * Reading history ("היסטוריה"): the sources the reader opened, most recent first.
 * Pure helpers shared by src/state/historyStore.ts, the history sheet and scripts/selftest.js.
 *
 * An entry is { bookId, bookTitle, bookPath, line, tocPath, ts }: the book plus its exact location
 * (heading path + line index). `bookId` is only valid for the library it was recorded in (ids are assigned per build:
 * a core update / starter -> full install renumbers them), so the entry also keeps the book's stable identity, its
 * title + folder path (`bookPath`), and `resolveEntryBook` / `remapHistory` find it again by that identity. Rules:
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
    out.push({
      bookId: e.bookId,
      bookTitle: e.bookTitle,
      bookPath: typeof e.bookPath === 'string' ? e.bookPath : null,
      line: Math.max(1, Math.floor(e.line)),
      tocPath: typeof e.tocPath === 'string' ? e.tocPath : null,
      ts: Number.isFinite(e.ts) ? e.ts : 0,
    });
  }
  return out.slice(0, MAX_HISTORY);
}

/** Records an opened source; returns a new list (the input is not mutated). */
function recordSource(list, source, now = Date.now()) {
  const entry = {
    bookId: source.bookId,
    bookTitle: source.bookTitle,
    bookPath: typeof source.bookPath === 'string' ? source.bookPath : null,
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

/**
 * The CURRENT id of an entry's book in `books` (Map id -> { id, title, categoryPath }: quickJump's bookIndex.books), or
 * null when the book is gone. Never another book: the stored id is kept only while it still names the same title (+
 * folder, when recorded); otherwise the book is found by title + folder, then by title alone, and only when exactly one
 * book matches (an ambiguous title is "gone" rather than a guess).
 */
function resolveEntryBook(entry, books) {
  if (!entry || !books) return null;
  const samePath = (b) => !entry.bookPath || b.categoryPath === entry.bookPath;
  const cur = books.get(entry.bookId);
  if (cur && cur.title === entry.bookTitle && samePath(cur)) return cur.id;
  let exact = null;
  let exactCount = 0;
  let byTitle = null;
  let titleCount = 0;
  for (const b of books.values()) {
    if (b.title !== entry.bookTitle) continue;
    titleCount++;
    byTitle = b;
    if (entry.bookPath && b.categoryPath === entry.bookPath) {
      exactCount++;
      exact = b;
    }
  }
  if (exactCount === 1) return exact.id;
  if (exactCount === 0 && titleCount === 1) return byTitle.id;
  return null;
}

/**
 * Re-points every entry at its book's id in `books` (after a library install / update renumbered them) and fills the
 * folder path of older entries. An entry whose book is gone is KEPT unchanged (the history sheet shows it as missing
 * and never opens it). Returns the input list itself when nothing changed.
 */
function remapHistory(list, books) {
  if (!Array.isArray(list) || !books) return list;
  let changed = false;
  const out = list.map((e) => {
    const id = resolveEntryBook(e, books);
    if (id == null) return e;
    const path = books.get(id).categoryPath ?? null;
    if (id === e.bookId && (e.bookPath ?? null) === path) return e;
    changed = true;
    return { ...e, bookId: id, bookPath: path };
  });
  if (!changed) return list;
  // Two entries can land on the same book + line after a remap: keep the newer one (the list is newest first).
  const seen = new Set();
  return out.filter((e) => {
    const k = `${e.bookId}:${e.line}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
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

module.exports = { MAX_HISTORY, sanitize, recordSource, refineTop, removeEntry, resolveEntryBook, remapHistory, relativeTimeHe };
