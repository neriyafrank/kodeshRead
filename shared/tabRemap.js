/**
 * Open reader tabs across library changes (pure; src/db/LibraryContext.tsx publish(), self-tested in scripts/selftest.js).
 *
 * A tab stores a book id + title. When the library changes (a full / delta update, core -> core + extended, on-demand -> full
 * library, a book renamed or moved by an update) a tab:
 *   - keeps its id when the new library has that id with the same title (the common case: cloud builds keep ids stable,
 *     shared/libraryDelta.js);
 *   - else follows its book by title + folder (the folder from the previous library), or by title alone when the folder is
 *     unknown and the title is unique;
 *   - else is PARKED: hidden, kept in memory with its folder, and restored as soon as a library publishes that book again.
 *     That covers the window of an update where the new core is installed and the old expansion is already gone while
 *     the new expansion is being installed: its tabs come back instead of being lost.
 * Reading positions (line, toc path) are kept as they are: an id-stable update never moves a line.
 */
'use strict';

const MAX_PARKED = 24;
const keyOf = (title, path) => `${title}\u0000${path || ''}`;

function indexBooks(books) {
  const byKey = new Map();
  const byTitle = new Map();
  if (!books) return { byKey, byTitle };
  for (const b of books.values()) {
    const k = keyOf(b.title, b.categoryPath);
    byKey.set(k, byKey.has(k) ? null : b.id);
    byTitle.set(b.title, byTitle.has(b.title) ? null : b.id);
  }
  return { byKey, byTitle };
}

/** The id of a book in `next` (null: gone or ambiguous). `path` undefined = unknown folder. */
function resolve(idx, title, path) {
  if (path !== undefined) {
    const id = idx.byKey.get(keyOf(title, path));
    if (id != null) return id;
    if (idx.byKey.has(keyOf(title, path))) return null; // ambiguous in that folder
  }
  const id = idx.byTitle.get(title);
  return id == null ? null : id;
}

/**
 * @param {{ tabs: { tabId: string, bookId: number, bookTitle: string }[], parked?: { tab: object, path?: string }[],
 *           prevBooks?: Map<number, { id, title, categoryPath }>|null, nextBooks: Map<number, { id, title, categoryPath }> }} a
 * @returns {{ tabs: object[], parked: { tab: object, path?: string }[], changed: boolean, remapped: number, parkedNow: number, restored: number }}
 */
function reconcileTabs({ tabs, parked, prevBooks, nextBooks }) {
  const idx = indexBooks(nextBooks);
  const out = [];
  const nextParked = [];
  let changed = false;
  let remapped = 0;
  let parkedNow = 0;
  let restored = 0;
  for (const t of tabs || []) {
    const same = nextBooks.get(t.bookId);
    if (same && same.title === t.bookTitle) {
      out.push(t);
      continue;
    }
    const old = prevBooks && prevBooks.get(t.bookId);
    const path = old && old.title === t.bookTitle ? old.categoryPath || '' : undefined;
    const id = resolve(idx, t.bookTitle, path);
    changed = true;
    if (id != null) {
      out.push({ ...t, bookId: id });
      remapped++;
    } else {
      nextParked.push({ tab: t, path });
      parkedNow++;
    }
  }
  const open = new Set(out.map((t) => t.tabId));
  for (const p of parked || []) {
    if (open.has(p.tab.tabId)) continue;
    const id = resolve(idx, p.tab.bookTitle, p.path);
    if (id != null) {
      out.push({ ...p.tab, bookId: id });
      open.add(p.tab.tabId);
      restored++;
      changed = true;
    } else nextParked.push(p);
  }
  return { tabs: out, parked: nextParked.slice(0, MAX_PARKED), changed, remapped, parkedNow, restored };
}

module.exports = { MAX_PARKED, reconcileTabs };
