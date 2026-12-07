/**
 * Books whose PARTS are surfaced as books of their own: the ארבעה טורים.
 *
 * Otzaria ships the Tur as ONE book (`הלכה/טור/טור.txt`): its four parts are its top-level headings (`<h2>אורח חיים</h2>`,
 * `<h2>יורה דעה</h2>`, `<h2>אבן העזר</h2>`, `<h2>חושן משפט</h2>`), each followed by an empty `<h3></h3>` over its simanim. The
 * Library shows `טור אורח חיים` / `טור יורה דעה` / `טור אבן העזר` / `טור חושן משפט` instead (libraryCatalog.homeSections), and a
 * tab opened on one of them (`tab.part`) reads ONLY that part: the reader's window and its TOC are scoped to the part's line
 * range. Book id and line numbers are the real ones, so links, ref_links, commentaries, search results, Quick Jump, history
 * and tab reconciliation are unchanged; no schema change, no rebuild. A library whose Tur is already split into four books
 * keeps them as they are (they are ordinary books, ordered by part).
 *
 *   isCombinedTur(title, categoryPath)      the one-book Tur (not a part book, not a commentary)
 *   partIndexOf(text)                       0..3 for a part heading / a "טור <part>" title, else -1
 *   partsFromNodes(nodes, totalLines)       [{ index, title, heading, nodeId, start, end }] from the book's TOC rows
 *   partForLine(parts, line) / partByTitle  the part holding a line (before the first part: the first) / named part
 *   partBookTitle(bookTitle, part)          "טור אורח חיים"
 *   scopeTocNodes(nodes, part)              the part's TOC rows only, the part heading removed, empty wrappers promoted
 *   level1Nodes(nodes, part?)               the rows the Library's level-1 TOC shows (empty wrappers / a lone root skipped)
 *   fetchBookParts(router, book)            parts of a combined Tur (one query, cached per library generation)
 */
'use strict';

const { aliasKey } = require('./hebrew');
const { isUndividedSimanBook, TUR_PARTS } = require('./undividedSiman');
const { normalizeTocNodes, isBlankTitle, sqlBlank } = require('./tocNormalize');

/** The four parts in their canonical order (display titles). */
const PART_TITLES = TUR_PARTS.map((p) => p.title);
const PART_KEYS = PART_TITLES.map((t) => aliasKey(t));
const PART_ALT = new Map([[aliasKey('חשן משפט'), 3], [aliasKey('אבן עזר'), 2]]);

/** 0..3 when `text` (a heading, or a title such as "טור, יורה דעה" / "טור יורה דעה") names a part of the Tur, else -1. */
function partIndexOf(text) {
  const k = aliasKey(String(text == null ? '' : text).replace(/[,.:;\-–]/g, ' '))
    .replace(/^(?:ספר |חלק )/, '')
    .trim();
  if (!k) return -1;
  for (let i = 0; i < PART_KEYS.length; i++) if (k === PART_KEYS[i] || k.endsWith(' ' + PART_KEYS[i])) return i;
  for (const [alt, i] of PART_ALT) if (k === alt || k.endsWith(' ' + alt)) return i;
  return -1;
}

/** The one-book Tur: the Tur's own title / folder (shared/undividedSiman.js) and no part in its title. */
function isCombinedTur(title, categoryPath) {
  return isUndividedSimanBook(title, categoryPath) && partIndexOf(title) < 0;
}

/** "טור אורח חיים" (a title of the Tur followed by the part). */
function partBookTitle(bookTitle, part) {
  if (!part) return String(bookTitle || '');
  const t = String(bookTitle || '').trim();
  return `${!t || /^ארבעה טורים/.test(t) ? 'טור' : t} ${part}`;
}

const isBlank = isBlankTitle;

/**
 * The parts of a book from its TOC rows ({ id, parent_id, level, title, start_line }): top-level rows named after a part,
 * in book order, each running to the line before the next part (the last to `totalLines`). [] when fewer than two parts.
 */
function partsFromNodes(nodes, totalLines) {
  // An empty root heading above the parts is no level (shared/tocNormalize.js): its children are the roots.
  const list = normalizeTocNodes(nodes || []).filter((n) => n.parent_id == null).slice().sort((a, b) => a.start_line - b.start_line);
  const out = [];
  for (const n of list) {
    const i = partIndexOf(n.title);
    if (i < 0 || out.some((p) => p.index === i)) continue;
    out.push({ index: i, title: PART_TITLES[i], heading: n.title, nodeId: n.id, start: n.start_line, end: 0 });
  }
  if (out.length < 2) return [];
  for (let i = 0; i < out.length; i++) out[i].end = i + 1 < out.length ? out[i + 1].start - 1 : Math.max(out[i].start, totalLines | 0);
  return out;
}

/** The part holding `line` (a line before the first part belongs to the first one); null without parts. */
function partForLine(parts, line) {
  if (!parts || !parts.length) return null;
  const l = Number(line) || 1;
  for (const p of parts) if (l >= p.start && l <= p.end) return p;
  return l < parts[0].start ? parts[0] : parts[parts.length - 1];
}

/** The part named `title` ("יורה דעה", "טור יורה דעה", "יו״ד" is not a title), or null. */
function partByTitle(parts, title) {
  const i = partIndexOf(title);
  return (parts || []).find((p) => p.index === i) || null;
}

/** A line clamped into a part's range. */
function clampToPart(part, line) {
  if (!part) return line;
  return Math.min(Math.max(Number(line) || part.start, part.start), part.end);
}

/**
 * The TOC rows of one part: its descendants only, its own heading removed (its children become top level). Empty headings
 * (Otzaria's `<h3></h3>` over the simanim) are gone first (shared/tocNormalize.js: their children promoted). Rows are copies;
 * ids / lines are kept.
 */
function scopeTocNodes(nodes, part) {
  if (!part) return normalizeTocNodes(nodes || []);
  const all = normalizeTocNodes(nodes || []);
  const kids = new Map();
  for (const n of all) {
    const list = kids.get(n.parent_id) || [];
    list.push(n);
    kids.set(n.parent_id, list);
  }
  const out = [];
  const walk = (parentId, newParent) => {
    for (const n of kids.get(parentId) || []) {
      out.push(Object.assign({}, n, { parent_id: newParent }));
      walk(n.id, n.id);
    }
  };
  walk(part.nodeId, null);
  return out.sort((a, b) => a.start_line - b.start_line || a.level - b.level);
}

/**
 * Level-1 entries the Library shows under an expanded book: the top-level TOC rows (of a part: its own top level, see
 * scopeTocNodes), empty headings promoted away (shared/tocNormalize.js), a lone root replaced by its children. -> [{ id, title, line }]
 */
function level1Nodes(nodes, part) {
  const scoped = part ? scopeTocNodes(nodes, part) : normalizeTocNodes(nodes || []);
  const kids = new Map();
  for (const n of scoped) {
    const list = kids.get(n.parent_id == null ? null : n.parent_id) || [];
    list.push(n);
    kids.set(n.parent_id == null ? null : n.parent_id, list);
  }
  const byStart = (a, b) => a.start_line - b.start_line || a.level - b.level;
  const expand = (list) => {
    const out = [];
    for (const n of list.slice().sort(byStart)) {
      if (!isBlank(n.title)) out.push(n);
    }
    return out;
  };
  let top = expand(kids.get(null) || []);
  if (top.length === 1 && (kids.get(top[0].id) || []).length) top = expand(kids.get(top[0].id));
  return top.map((n) => ({ id: n.id, title: String(n.title).trim(), line: n.start_line }));
}

/** A book's top-level TOC rows, plus the children of empty root headings (promoted to the top by normalizeTocNodes). */
const PART_ROWS_SQL =
  'WITH RECURSIVE top(id, parent_id, level, title, start_line) AS (' +
  'SELECT id, parent_id, level, title, start_line FROM toc_nodes WHERE book_id = ? AND parent_id IS NULL ' +
  `UNION ALL SELECT t.id, t.parent_id, t.level, t.title, t.start_line FROM toc_nodes t JOIN top ON t.parent_id = top.id WHERE ${sqlBlank('top.title')}` +
  ') SELECT id, parent_id, level, title, start_line FROM top ORDER BY start_line';

const partsMemo = new WeakMap(); // router -> Map(bookId -> Promise<parts>)

/**
 * The parts of a combined Tur `book` ({ id, title, categoryPath, totalLines }), [] for any other book. One query for the
 * book's top-level TOC rows, cached per library generation (the router object).
 */
function fetchBookParts(router, book) {
  if (!book || !isCombinedTur(book.title, book.categoryPath)) return Promise.resolve([]);
  let m = router && typeof router === 'object' ? partsMemo.get(router) : null;
  if (router && typeof router === 'object' && !m) partsMemo.set(router, (m = new Map()));
  const hit = m && m.get(book.id);
  if (hit) return hit;
  const { adapterForBook } = require('./sources'); // lazy: the catalog uses this module without the database layer
  const p = adapterForBook(router, book.id)
    .all(PART_ROWS_SQL, [book.id])
    .then((rows) => {
      const parts = partsFromNodes(rows, book.totalLines);
      rememberParts(router, book.id, parts);
      return parts;
    })
    .catch((e) => {
      if (m) m.delete(book.id);
      throw e;
    });
  if (m) m.set(book.id, p);
  return p;
}

/** Synchronous view of what fetchBookParts already resolved for this router (null = not known yet). */
const resolved = new WeakMap(); // router -> Map(bookId -> parts)
function rememberParts(router, bookId, parts) {
  if (!router || typeof router !== 'object') return;
  let m = resolved.get(router);
  if (!m) resolved.set(router, (m = new Map()));
  m.set(bookId, parts);
}
function knownParts(router, bookId) {
  const m = router && typeof router === 'object' ? resolved.get(router) : null;
  return m && m.has(bookId) ? m.get(bookId) : null;
}

module.exports = {
  PART_TITLES,
  partIndexOf,
  isCombinedTur,
  partBookTitle,
  partsFromNodes,
  partForLine,
  partByTitle,
  clampToPart,
  scopeTocNodes,
  level1Nodes,
  fetchBookParts,
  rememberParts,
  knownParts,
};
