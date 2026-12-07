/**
 * The Library's level-1 table of contents: the expand button next to a book row (LibraryColumns) lists the first level of
 * the book's TOC right inside the Library; tapping an entry opens the reader at its line.
 *
 *   tocPresence(router, ids)          Set of the ids that have a TOC worth expanding (>= 2 titled TOC rows); one batched query per
 *                                     database (a scalar `LIMIT 1 OFFSET 1` probe per book, covering index), cached per
 *                                     library generation (the router object), only unknown ids are queried
 *   fetchLevel1(router, book, part?)  [{ id, title, line }] = bookParts.level1Nodes of the book's TOC rows (of one Tur part:
 *                                     that part's own top level); one query on first expand, LRU-cached per generation
 *   hasLevel1(entries)                whether the entries are worth showing (a lone redundant root / one entry = no)
 *
 * Nothing runs before the user scrolls a column into view / taps the button: the Library stays fast across thousands of
 * books. Pure JS over the database adapters (shared/sources.js); no schema change.
 */
'use strict';

const { level1Nodes, partsFromNodes, partByTitle } = require('./bookParts');
const { sqlBlank } = require('./tocNormalize');

const CHUNK = 400;
const LEVEL1_CACHE = 200;

const presenceMemo = new WeakMap(); // router -> Map(bookId -> boolean)
const level1Memo = new WeakMap(); // router -> Map(key -> Promise<entries>)

const memoOf = (store, router) => {
  if (!router || typeof router !== 'object') return new Map();
  let m = store.get(router);
  if (!m) store.set(router, (m = new Map()));
  return m;
};

function adapterOf(router, bookId) {
  const { adapterForBook } = require('./sources'); // lazy: keeps this module light for pure callers
  return adapterForBook(router, bookId);
}

/** Synchronous view of the presence cache: true / false, or undefined when not probed yet. */
function knownPresence(router, bookId) {
  const m = router && typeof router === 'object' ? presenceMemo.get(router) : null;
  return m ? m.get(bookId) : undefined;
}

/**
 * Which of `ids` have at least two TOC rows (a book with one heading, or none, has nothing to expand). Ids are grouped by
 * the database that owns them; each group is probed in chunks with one statement.
 * @returns {Promise<Set<number>>}
 */
async function tocPresence(router, ids) {
  const memo = memoOf(presenceMemo, router);
  const todo = [...new Set((ids || []).map(Number).filter((id) => Number.isFinite(id) && !memo.has(id)))];
  if (todo.length) {
    const groups = new Map();
    for (const id of todo) {
      const a = adapterOf(router, id);
      const list = groups.get(a) || [];
      list.push(id);
      groups.set(a, list);
    }
    for (const [a, list] of groups) {
      for (let i = 0; i < list.length; i += CHUNK) {
        const chunk = list.slice(i, i + CHUNK);
        const sql =
          `SELECT b.id AS id FROM books b WHERE b.id IN (${chunk.map(() => '?').join(',')}) ` +
          // Empty headings (`<h2></h2>`) are no entries (shared/tocNormalize.js): only titled rows count.
          `AND (SELECT t.id FROM toc_nodes t WHERE t.book_id = b.id AND NOT ${sqlBlank('t.title')} LIMIT 1 OFFSET 1) IS NOT NULL`;
        const rows = await a.all(sql, chunk);
        const yes = new Set(rows.map((r) => Number(r.id)));
        for (const id of chunk) memo.set(id, yes.has(id));
      }
    }
  }
  const out = new Set();
  for (const id of ids || []) if (memo.get(Number(id))) out.add(Number(id));
  return out;
}

/** Entries worth an expand button: two or more (a single entry is the book's own redundant root). */
const hasLevel1 = (entries) => Array.isArray(entries) && entries.length >= 2;

/**
 * Level-1 entries of a book ({ id, totalLines }) or of one part of the one-book Tur (`part` = its title, see
 * shared/bookParts.js). Failures are not cached.
 */
function fetchLevel1(router, book, part) {
  const memo = memoOf(level1Memo, router);
  const key = `${book.id}|${part || ''}`;
  const hit = memo.get(key);
  if (hit) {
    memo.delete(key);
    memo.set(key, hit); // LRU: most recent last
    return hit;
  }
  const p = adapterOf(router, book.id)
    .all('SELECT id, parent_id, level, title, start_line FROM toc_nodes WHERE book_id = ? ORDER BY start_line, level', [book.id])
    .then((nodes) => {
      const scope = part ? partByTitle(partsFromNodes(nodes, book.totalLines || 0), part) : null;
      if (part && !scope) return [];
      return level1Nodes(nodes, scope);
    })
    .catch((e) => {
      memo.delete(key);
      throw e;
    });
  memo.set(key, p);
  while (memo.size > LEVEL1_CACHE) memo.delete(memo.keys().next().value);
  return p;
}

module.exports = { tocPresence, knownPresence, fetchLevel1, hasLevel1 };
