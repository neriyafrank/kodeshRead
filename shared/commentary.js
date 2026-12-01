/**
 * Parallel commentaries & links (Otzaria-style), shared by the app and scripts/selftest.js.
 *
 * Two sources are merged:
 *  1. `links` (explicit Otzaria link files): one row per (book, line) pair, stored once in
 *     either orientation, so every lookup checks both sides — each has its own index.
 *  2. `ref_links` (schema v4, heading-based reference alignment, shared/refAlign.js): a
 *     commentary unit (every דיבור המתחיל under "פרק א" > "פסוק א") linked to the base
 *     unit with the same ref_key, as two line ranges. Selecting any line of a verse shows
 *     the whole commentary block of that verse, for every commentator; selecting a line of a
 *     commentary shows the base text of its unit.
 * Explicit links that point into a block already shown are dropped (no duplicates); a commentary whose explicit
 * links point at this exact line shows those lines instead of its COARSE block (chapter / siman / amud level).
 * A parent-level row (chapter intro, siman lead) of a commentary that also has finer rows under it is shown only
 * on the parent's heading / first base line, never "bleeding" onto sibling verses without a note.
 * Databases built before schema v4 have no ref_links table: lookups then use `links` only.
 *
 * Two-stage library (shared/coreLibrary.js): a commentary of the extended database can comment on a base book of the
 * core database (and vice versa). The links of a book are therefore looked up in EVERY installed database ("holders":
 * the rows live with their commentary book), and the text of each linked block is read from the database that owns the
 * linked book. With one database (or a plain adapter) this is exactly the single-database lookup.
 */
'use strict';

const { adapterForBook, sourcesOf } = require('./sources');
const { paragraphNumber, unitLabels, labelsFromRefKey } = require('./refAlign');
const { normalizeHebrew } = require('./hebrew');

/** Longest commentary / base block rendered in the drawer (a whole chapter at most). */
const MAX_BLOCK_LINES = 400;

const noTable = (e) => /no such table/i.test(String((e && e.message) || e));

// --- ref_links helpers ------------------------------------------------------------

const SIDES = {
  base: { self: 'base_book_id', other: 'comm_book_id', start: 'base_start', end: 'base_end', oStart: 'comm_start', oEnd: 'comm_end' },
  comm: { self: 'comm_book_id', other: 'base_book_id', start: 'comm_start', end: 'comm_end', oStart: 'base_start', oEnd: 'base_end' },
};

const partnerCache = new WeakMap();

/**
 * Books aligned with `bookId` on one side (its commentaries for 'base', its base books for
 * 'comm'), via an index skip-scan (one seek per partner). Cached per adapter.
 */
async function refPartners(a, side, bookId) {
  let cache = partnerCache.get(a);
  if (!cache) {
    cache = new Map();
    partnerCache.set(a, cache);
  }
  const key = side + ':' + bookId;
  if (cache.has(key)) return cache.get(key);
  const S = SIDES[side];
  let ids = [];
  try {
    const rows = await a.all(
      `WITH RECURSIVE s(p) AS (
         SELECT MIN(${S.other}) FROM ref_links WHERE ${S.self} = ?
         UNION ALL
         SELECT (SELECT MIN(${S.other}) FROM ref_links WHERE ${S.self} = ? AND ${S.other} > s.p) FROM s WHERE s.p IS NOT NULL
       ) SELECT p FROM s WHERE p IS NOT NULL`,
      [bookId, bookId],
    );
    ids = rows.map((r) => r.p);
  } catch (e) {
    if (!noTable(e)) throw e;
  }
  if (cache.size > 200) cache.clear();
  cache.set(key, ids);
  return ids;
}

/** Every database that can hold link rows of a book (a plain adapter is its own single holder). */
const holdersOf = (db) => sourcesOf(db).map((s) => s.adapter);

/** Forget cached partners (after an import changed the links). */
function clearRefCache(db) {
  if (!db) return;
  partnerCache.delete(db);
  for (const h of holdersOf(db)) partnerCache.delete(h);
}

/**
 * ref_links rows of one side of `bookId` (base: its commentaries, comm: its base books) whose range in `bookId`
 * overlaps lines [from, to] (`end >= from AND start <= to`, index-assisted on (book, partner, start)).
 * Base side only: `finer` = 1 when the SAME commentary also has a strictly narrower row inside this row's base range
 * (a chapter intro next to verse notes, a siman lead next to seif notes): such a "parent" row is shown only at its
 * own start line (the parent unit's heading / first base line), never on sibling lines that have no note of their own.
 */
async function overlapRows(a, side, bookId, from, to) {
  const partners = await refPartners(a, side, bookId);
  if (!partners.length) return [];
  const S = SIDES[side];
  const finer =
    side === 'base'
      ? `(r.base_end > r.base_start AND EXISTS (
           SELECT 1 FROM ref_links f
            WHERE f.base_book_id = r.base_book_id AND f.comm_book_id = r.comm_book_id
              AND f.base_start BETWEEN r.base_start AND r.base_end AND f.base_end <= r.base_end
              AND (f.base_start > r.base_start OR f.base_end < r.base_end)))`
      : '0';
  return a.all(
    `SELECT r.${S.other} AS other_id, r.ref_key, r.${S.start} AS s, r.${S.end} AS e, r.${S.oStart} AS os, r.${S.oEnd} AS oe, r.link_type, ${finer} AS finer
       FROM ref_links r
      WHERE r.${S.self} = ? AND r.${S.other} IN (${partners.map(() => '?').join(', ')}) AND r.${S.start} <= ? AND r.${S.end} >= ?`,
    [bookId, ...partners, to, from],
  );
}

/**
 * Which rows are SHOWN on each line of [from, to] (the one rule behind both the drawer and the reader's link counts):
 * per partner book, the innermost covering row(s) (largest start; rows with an equal range are all kept), except that a
 * parent row with finer rows of its own commentary (`finer`) is never "innermost": it is shown only on its own start
 * line (the parent's heading / first base line), next to whatever finer note starts there. A commentary with ONLY a parent-level row keeps it on every covered line
 * (a coarse link, labelled in the drawer).
 * `emit(line, row)` is called once per shown (line, row).
 */
function forEachVisible(rows, from, to, emit) {
  const byPartner = new Map();
  for (const r of rows) {
    let list = byPartner.get(r.other_id);
    if (!list) byPartner.set(r.other_id, (list = []));
    list.push(r);
  }
  const span = to - from + 1;
  for (const list of byPartner.values()) {
    const best = new Array(span).fill(-Infinity); // largest start of a covering non-parent row, per line
    for (const r of list) {
      if (r.finer) continue;
      for (let l = Math.max(r.s, from); l <= Math.min(r.e, to); l++) if (r.s > best[l - from]) best[l - from] = r.s;
    }
    for (const r of list) {
      if (r.finer) {
        if (r.s >= from && r.s <= to) emit(r.s, r);
        continue;
      }
      for (let l = Math.max(r.s, from); l <= Math.min(r.e, to); l++) if (best[l - from] === r.s) emit(l, r);
    }
  }
}

/**
 * Aligned units shown for `line` of `bookId`, on both sides (for each partner book the innermost unit covering the
 * line: a seif's note, or where the seif has none, its siman's note; a parent intro only on its own start line):
 *   [{ role: 'base' | 'comm', otherBookId, refKey, start, end, otherStart, otherEnd, link_type }]
 * role 'base': bookId is the base book, the other side is a commentary block (and vice versa).
 */
async function fetchUnitLinks(db, bookId, line) {
  const out = [];
  for (const a of holdersOf(db)) {
    for (const side of ['base', 'comm']) {
      const rows = await overlapRows(a, side, bookId, line, line);
      if (!rows.length) continue;
      const shown = [];
      forEachVisible(rows, line, line, (_l, r) => shown.push(r));
      shown.sort((x, y) => x.other_id - y.other_id || x.os - y.os || x.oe - y.oe);
      for (const r of shown) {
        out.push({ role: side, otherBookId: r.other_id, refKey: r.ref_key, start: r.s, end: r.e, otherStart: r.os, otherEnd: r.oe, link_type: r.link_type });
      }
    }
  }
  return out;
}

/**
 * Number of links per line for lines [from, to] of a book: explicit line links + every line on which an aligned
 * unit is SHOWN (every covered line of a block, not only its first; a parent intro only on its start line, exactly
 * as fetchUnitLinks decides). One overlap query per side + per-line aggregation in JS (cheap for a reader window).
 * @returns {Promise<Map<number, number>>} line_index -> count (lines without links are absent)
 */
async function fetchLinkCounts(db, bookId, from, to) {
  const out = new Map();
  const add = (line, n) => out.set(line, (out.get(line) || 0) + n);
  for (const a of holdersOf(db)) {
    const rows = await a.all(
      `SELECT line, COUNT(*) AS n FROM (
         SELECT line_a AS line FROM links WHERE book_a_id = ? AND line_a BETWEEN ? AND ?
         UNION ALL
         SELECT line_b AS line FROM links WHERE book_b_id = ? AND line_b BETWEEN ? AND ?
       ) GROUP BY line`,
      [bookId, from, to, bookId, from, to],
    );
    for (const r of rows) add(r.line, r.n);
    for (const side of ['base', 'comm']) {
      const units = await overlapRows(a, side, bookId, from, to);
      if (!units.length) continue;
      forEachVisible(units, from, to, (l) => add(l, 1));
    }
  }
  return out;
}

/** Rows with `line_index` get `link_count` (0 when the line has no links). */
function attachLinkCounts(rows, counts) {
  return rows.map((r) => ({ ...r, link_count: counts.get(r.line_index) || 0 }));
}

const ENTRY_COLUMNS = `b.title AS book_title, c.path AS category_path`;

/**
 * Does the base range [start, end] hold MORE than `n` body (non-heading) paragraphs? A verse / seif unit is its heading
 * + its one paragraph (not wider than the tapped line); a chapter / siman / amud holds many. LIMIT-bounded seek.
 */
async function bodyLinesOver(db, bookId, start, end, n) {
  const rows = await adapterForBook(db, bookId).all(
    'SELECT COUNT(*) AS n FROM (SELECT 1 FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ? AND is_heading = 0 LIMIT ?)',
    [bookId, start, end, n + 1],
  );
  return rows.length > 0 && rows[0].n > n;
}

/** "ברמת ה…" wording per canonical unit kind (shared/refAlign.js UNIT_TYPES). */
const SCOPE_WORDS = {
  פרק: 'הפרק',
  פסוק: 'הפסוק',
  דף: 'הדף',
  עמוד: 'העמוד',
  סימן: 'הסימן',
  סעיף: 'הסעיף',
  'סעיף קטן': 'הסעיף הקטן',
  משנה: 'המשנה',
  הלכה: 'ההלכה',
  שורה: 'הפסקה',
  אות: 'האות',
  כלל: 'הכלל',
  מאמר: 'המאמר',
  שער: 'השער',
  פרשה: 'הפרשה',
  מזמור: 'המזמור',
};

/** Badge of a coarse link: "ברמת הפרק" / "ברמת הסימן" / "ברמת העמוד" ..., "ברמת היחידה" for an unknown kind. */
function scopeLabel(kind) {
  return 'ברמת ' + (SCOPE_WORDS[kind] || 'היחידה');
}

/**
 * Unit kind of a coarse ref_links row (its range in the base book): the kind of the base heading the range starts at
 * when the range is that whole heading unit (a chapter / siman / amud), else the leaf of the row's ref_key (an inline
 * seif / mishna spanning several paragraphs), else '' (unknown).
 */
async function coarseKind(db, baseBookId, start, end, refKey) {
  const a = adapterForBook(db, baseBookId);
  const leafOfKey = () => {
    const labels = labelsFromRefKey(refKey);
    return labels.length ? labels[labels.length - 1].type : '';
  };
  try {
    const head = await a.all('SELECT title, level FROM toc_nodes WHERE book_id = ? AND start_line = ? ORDER BY level DESC LIMIT 1', [baseBookId, start]);
    if (head.length) {
      const next = await a.all('SELECT start_line FROM toc_nodes WHERE book_id = ? AND start_line > ? AND level <= ? ORDER BY start_line LIMIT 1', [baseBookId, start, head[0].level]);
      // No later heading of that level: the unit runs to the end of the book.
      const wholeUnit = !next.length || end >= next[0].start_line - 1;
      const labels = unitLabels(head[0].title);
      const kind = labels.length ? labels[labels.length - 1].type : '';
      if (kind && (wholeUnit || !leafOfKey())) return kind;
    }
  } catch (e) {
    if (!noTable(e)) throw e;
  }
  return leafOfKey();
}

/**
 * Every entry linked to one paragraph, with the linked paragraph's text and book:
 *  - the aligned blocks (all paragraphs of the unit, `block` set), at most MAX_BLOCK_LINES lines each: a longer block
 *    carries `block.truncated` + `continueBookId` / `continueLine` (the drawer's "המשך בספר");
 *  - a COARSE block (its base range holds more than one body paragraph: a chapter / siman / amud) is marked `block.coarse` with
 *    `block.scope` ("ברמת הפרק" ...). When the same commentary also has line-exact `links` rows for this paragraph,
 *    those exact lines are shown INSTEAD of its coarse block (exact links win);
 *  - then the explicit line links that are not already inside a (kept) block of the same book, once each.
 */
async function fetchLinkedEntries(db, bookId, line) {
  // Explicit link rows live in the database of one of their books (any installed database may hold them); the
  // linked paragraph is read from the database that owns the OTHER book.
  const raw = [];
  for (const h of holdersOf(db)) {
    raw.push(
      ...(await h.all(
        `SELECT book_b_id AS book_id, line_b AS line, link_type FROM links WHERE book_a_id = ? AND line_a = ?
         UNION ALL
         SELECT book_a_id AS book_id, line_a AS line, link_type FROM links WHERE book_b_id = ? AND line_b = ?`,
        [bookId, line, bookId, line],
      )),
    );
  }
  const lineLinks = [];
  const rawSeen = new Set();
  for (const r of raw) {
    const k = r.book_id + ':' + r.line;
    if (rawSeen.has(k)) continue; // the same pair stored twice (both orientations / two databases)
    rawSeen.add(k);
    const found = await adapterForBook(db, r.book_id).all(
      `SELECT b.title AS book_title, c.path AS category_path, p.display_text, p.toc_path
         FROM books b
         LEFT JOIN categories c ON c.id = b.category_id
         LEFT JOIN paragraphs p ON p.book_id = b.id AND p.line_index = ?
        WHERE b.id = ?`,
      [r.line, r.book_id],
    );
    if (found.length) lineLinks.push({ book_id: r.book_id, ...found[0], line: r.line, link_type: r.link_type });
  }
  lineLinks.sort((x, y) => x.book_id - y.book_id || x.line - y.line);
  const explicit = new Set(lineLinks.map((r) => r.book_id + ':' + r.line));
  const exactBooks = new Set(lineLinks.map((r) => r.book_id));
  const out = [];
  const seen = new Set();
  const blocks = [];
  for (const u of await fetchUnitLinks(db, bookId, line)) {
    // The base range of the unit (in this book for role 'base', in the other book for role 'comm').
    const baseBook = u.role === 'base' ? bookId : u.otherBookId;
    const [bs, be] = u.role === 'base' ? [u.start, u.end] : [u.otherStart, u.otherEnd];
    const coarse = be > bs && (await bodyLinesOver(db, baseBook, bs, be, 1));
    if (coarse && exactBooks.has(u.otherBookId)) continue; // exact links win over a coarse block
    const end = Math.min(u.otherEnd, u.otherStart + MAX_BLOCK_LINES - 1);
    const rows = await adapterForBook(db, u.otherBookId).all(
      `SELECT p.book_id, ${ENTRY_COLUMNS}, p.line_index AS line, p.display_text, p.toc_path, p.is_heading, t.title AS heading_title
         FROM paragraphs p JOIN books b ON b.id = p.book_id LEFT JOIN categories c ON c.id = b.category_id
         LEFT JOIN toc_nodes t ON p.is_heading <> 0 AND t.book_id = p.book_id AND t.start_line = p.line_index
        WHERE p.book_id = ? AND p.line_index BETWEEN ? AND ? AND (p.is_heading = 0 OR p.line_index = ?)
        ORDER BY p.line_index`,
      [u.otherBookId, u.otherStart, end, u.otherStart],
    ).then((found) =>
      found.flatMap(({ is_heading, heading_title, ...r }) => {
        if (!is_heading) return [r];
        // The unit's own heading line, "<h2>סימן א</h2>(א) יתגבר ...": its text after the title is the
        // first paragraph (seif 1) of the unit; a bare heading is never an entry.
        const title = String(heading_title || '').trim();
        const text = String(r.display_text || '');
        const rest = title && text.startsWith(title) ? text.slice(title.length).trim() : '';
        return rest ? [{ ...r, display_text: rest }] : [];
      }),
    );
    const block = { refKey: u.refKey, start: u.otherStart, end: u.otherEnd, role: u.role };
    if (coarse) {
      block.coarse = true;
      block.scope = scopeLabel(await coarseKind(db, baseBook, bs, be, u.refKey));
    }
    if (u.otherEnd > end) Object.assign(block, { truncated: true, continueBookId: u.otherBookId, continueLine: end + 1 });
    blocks.push({ bookId: u.otherBookId, ...block });
    for (const r of rows) {
      const k = r.book_id + ':' + r.line;
      if (seen.has(k)) continue;
      seen.add(k);
      // A Bavli "שורה ה" marker stored as a plain paragraph (not a heading) is only a label.
      if (u.role === 'base' && paragraphNumber(r.display_text) != null) continue;
      // `direct`: an Otzaria link file also points at exactly this paragraph.
      out.push({ ...r, link_type: u.role === 'base' ? u.link_type || 'commentary' : 'source', block, direct: explicit.has(k) });
    }
  }
  for (const r of lineLinks) {
    const k = r.book_id + ':' + r.line;
    if (seen.has(k) || blocks.some((b) => b.bookId === r.book_id && r.line >= b.start && r.line <= b.end)) continue;
    seen.add(k);
    out.push({ ...r, direct: true });
  }
  return out;
}

/** Display order of link types: commentaries first, then translations, then the rest; parallel works last. */
const TYPE_RANK = { commentary: 0, targum: 1, translation: 1, source: 2, reference: 3, other: 4, parallel: 5 };
const typeRank = (t) => (t && TYPE_RANK[t] !== undefined ? TYPE_RANK[t] : 3);

/**
 * Short commentator name for a group header: "רש"י על שבת" -> "רש"י",
 * "תוספות על שבת" -> "תוספות"; notes on a commentary keep their parent ("הערות על רשי על
 * בראשית" -> "הערות על רשי"); titles without " על " are kept whole.
 */
function commentatorName(title) {
  const t = String(title || '').trim();
  const i = t.lastIndexOf(' על ');
  return i > 0 ? t.slice(0, i) : t;
}

/**
 * Groups linked entries by commentator book (one group per book, entries by line),
 * commentaries before translations before cross-references, then in library order.
 * A group built from an aligned unit carries `block` ({ refKey, start, end }): the
 * whole range to open / highlight in the commentary book. The drawer re-orders groups by
 * commentator priority (shared/commentaryRank.js).
 */
function groupLinkedEntries(entries) {
  const groups = new Map();
  for (const e of entries) {
    let g = groups.get(e.book_id);
    if (!g) {
      g = {
        bookId: e.book_id,
        bookTitle: e.book_title,
        name: commentatorName(e.book_title),
        categoryPath: e.category_path || null,
        linkType: e.link_type || null,
        rank: typeRank(e.link_type),
        entries: [],
        block: null,
      };
      groups.set(e.book_id, g);
    }
    g.rank = Math.min(g.rank, typeRank(e.link_type));
    if (e.block && !g.block) {
      const { refKey, start, end, coarse, scope, truncated, continueBookId, continueLine } = e.block;
      g.block = { refKey, start, end };
      if (coarse) Object.assign(g.block, { coarse, scope });
      if (truncated) Object.assign(g.block, { truncated, continueBookId, continueLine });
    }
    g.entries.push(e);
  }
  const out = [...groups.values()];
  for (const g of out) g.entries.sort((a, b) => a.line - b.line);
  out.sort((a, b) => a.rank - b.rank || a.bookId - b.bookId);
  return dedupeCommentaryGroups(out);
}

// --- Duplicate safeguard: same name AND same content -> shown once ------------------------------------

/** Comparison form of a commentary name: tags / niqqud / quotes / geresh / gershayim / punctuation / spacing / final letters. */
const dupName = (s) => normalizeHebrew(s, { keepPunctuation: false });

/**
 * Comparison form of a group's content (its already-loaded entries; no queries): HTML, niqqud + te'amim,
 * punctuation and whitespace are ignored. '' when the group has no text (never deduplicated).
 */
function dupContent(g) {
  let s = '';
  for (const e of g.entries || []) s += ' ' + (e.display_text || '');
  return normalizeHebrew(s, { keepPunctuation: false });
}

/** How richly a group is formatted (niqqud / te'amim + inline tags): the richer duplicate wins. */
function richness(g) {
  let n = 0;
  for (const e of g.entries || []) {
    const t = String(e.display_text || '');
    n += (t.match(/[\u0591-\u05C7]/g) || []).length + (t.match(/<[^>]+>/g) || []).length;
  }
  return n;
}

/**
 * Collapses groups that have BOTH the same normalized name AND the same normalized content (two copies of one
 * commentary, e.g. one per edition folder). Different names OR different content are never touched ("תוספות" vs
 * "תוספות רבי יהודה החסיד"). The winner is the richer-formatted copy, then the lower (canonical) book id, then
 * the first; it takes the position of the first copy. Works on loaded text only.
 */
function dedupeCommentaryGroups(groups) {
  const list = groups || [];
  if (list.length < 2) return list;
  const slot = new Map(); // fingerprint -> index in `kept`
  const kept = [];
  for (const g of list) {
    const content = dupContent(g);
    const name = dupName(g.name || g.bookTitle);
    if (!content || !name) {
      kept.push(g);
      continue;
    }
    const fp = name + '\u0000' + content;
    if (!slot.has(fp)) {
      slot.set(fp, kept.length);
      kept.push(g);
      continue;
    }
    const i = slot.get(fp);
    const cur = kept[i];
    const better = richness(g) - richness(cur) || (cur.bookId || 0) - (g.bookId || 0);
    if (better > 0) kept[i] = g;
  }
  return kept;
}

/**
 * Drawer groups for parallel works (shared/parallelWorks.js findParallels result): one card per
 * parallel book, `linkType: 'parallel'`, whose block is the parallel סימן / פרק / פרשה (open
 * target) and whose entries are its opening paragraphs (the overview shown in the card).
 */
function parallelGroups(result) {
  const list = (result && result.parallels) || [];
  return list.map((p) => {
    const block = { refKey: p.label, start: p.start, end: p.end, role: 'parallel' };
    return {
      bookId: p.bookId,
      bookTitle: p.bookTitle,
      name: p.name,
      categoryPath: p.categoryPath || null,
      linkType: 'parallel',
      rank: TYPE_RANK.parallel,
      block,
      parallel: { family: p.family, work: p.work, label: p.label, order: p.order },
      entries: (p.preview || []).map((r) => ({
        book_id: p.bookId,
        book_title: p.bookTitle,
        line: r.line,
        link_type: 'parallel',
        display_text: r.display_text,
        toc_path: r.toc_path,
        category_path: p.categoryPath || null,
        block,
      })),
    };
  });
}

/**
 * Commentary groups + parallel groups. A parallel book that is ALSO aligned through `ref_links`
 * (a halachic sibling such as the רא"ש, paired with the Bavli by title at import) is shown once,
 * as a parallel work.
 */
function mergeParallelGroups(groups, parallels) {
  const ids = new Set((parallels || []).map((g) => g.bookId));
  return [...(groups || []).filter((g) => !ids.has(g.bookId)), ...(parallels || [])];
}

module.exports = { MAX_BLOCK_LINES, scopeLabel, parallelGroups, mergeParallelGroups, fetchUnitLinks, fetchLinkCounts, attachLinkCounts, fetchLinkedEntries, commentatorName, groupLinkedEntries, dedupeCommentaryGroups, clearRefCache };
