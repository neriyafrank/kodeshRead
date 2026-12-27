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
 * Quoting commentary (shared/quotingCommentary.js): an explicit link whose commentary line belongs to ANOTHER passage (רש"י
 * on לז:ב quoting לט:ז) is classified in the plan (its own ref_links unit / type / breadcrumb vs this passage), becomes its
 * own `quoting` entries / group (never merged into the same commentator's direct card) and never counts as an exact link
 * that replaces the commentator's coarse direct block.
 *
 * Cross-references (shared/linkCategories.js): an explicit link to a book that is NOT a commentary (a midrash on the verse,
 * the Talmud / a halacha work / a responsum citing it, מסורת הש"ס / עין משפט, another Tanakh book, a dictionary ...) is
 * a `reference` entry, grouped apart under the linked book's category (תנ"ך, משנה, תלמוד, מדרש, הלכה, שו"ת, ...,
 * מילונים וספרי יעץ): never a commentator card, never in the commentator dropdown. A commentary on ANOTHER corpus that is not
 * aligned with this book is quoting commentary. Decided by the linked book (its folder, title and alignment), so the published
 * libraries (types commentary / targum / NULL only) and future builds (every Otzaria type) are read alike.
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
const quotingLib = require('./quotingCommentary');
const linkCategories = require('./linkCategories');

/** link_type of a cross-reference entry / group (a linked book that is not a commentary). */
const REFERENCE = 'reference';

/** Longest commentary / base block rendered in the drawer (a whole chapter at most). */
const MAX_BLOCK_LINES = 400;

const noTable = (e) => /no such table/i.test(String((e && e.message) || e));

// --- ref_links helpers ------------------------------------------------------------

const SIDES = {
  base: { self: 'base_book_id', other: 'comm_book_id', start: 'base_start', end: 'base_end', oStart: 'comm_start', oEnd: 'comm_end' },
  comm: { self: 'comm_book_id', other: 'base_book_id', start: 'comm_start', end: 'comm_end', oStart: 'base_start', oEnd: 'base_end' },
};

/** Statement parameter budget of one batched (VALUES ...) query (well under SQLite's variable limit). */
const MAX_BATCH_PARAMS = 480;

// --- stale-load guard -----------------------------------------------------------------

/** Thrown by a lookup whose `opts.isStale()` turned true: the drawer moved on, the rest of the work is skipped. */
class StaleLoadError extends Error {
  constructor() {
    super('stale commentary load');
    this.name = 'StaleLoadError';
    this.stale = true;
  }
}
const isStaleError = (e) => !!(e && e.stale === true && e.name === 'StaleLoadError');
/** Checkpoint between statements: a superseded load stops before queueing more SQLite work. */
function checkpoint(opts) {
  if (opts && typeof opts.isStale === 'function' && opts.isStale()) throw new StaleLoadError();
}

/** Splits `items` so that each chunk binds at most MAX_BATCH_PARAMS parameters (`per` per item). */
function chunked(items, per) {
  const size = Math.max(1, Math.floor(MAX_BATCH_PARAMS / per));
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
const valuesClause = (n, per) => Array.from({ length: n }, () => '(' + Array(per).fill('?').join(', ') + ')').join(', ');

/** Groups items by the adapter owning `bookOf(item)` (Map insertion order = first appearance). */
function byOwner(db, items, bookOf) {
  const out = new Map();
  for (const it of items) {
    const a = adapterForBook(db, bookOf(it));
    let list = out.get(a);
    if (!list) out.set(a, (list = []));
    list.push(it);
  }
  return out;
}

/** Bounded per-adapter memo (adapter -> Map), cleared when it grows past `max` (immutable per library generation). */
function adapterMemo(max) {
  const memo = new WeakMap();
  return {
    of(a) {
      let m = memo.get(a);
      if (!m) memo.set(a, (m = new Map()));
      if (m.size > max) m.clear();
      return m;
    },
    drop(a) {
      memo.delete(a);
    },
  };
}

const partnerCache = adapterMemo(200);
// Heading facts per (book, start line): a busy siman of the full library alone has ~1,000 coarse ranges.
const kindCache = adapterMemo(20000);

/**
 * Books aligned with `bookId` on one side (its commentaries for 'base', its base books for 'comm'), each with the
 * widest range it has in `bookId` (`span` = MAX(end - start)): [{ id, span }]. One covering-index pass over the book's
 * rows (index order, no sort), cached per adapter (a library generation is immutable). The span bounds every overlap
 * lookup from below (a row covering line L starts at >= L - span), so a lookup deep in a book never walks every
 * earlier unit of every commentator.
 */
async function refPartners(a, side, bookId) {
  const cache = partnerCache.of(a);
  const key = side + ':' + bookId;
  if (cache.has(key)) return cache.get(key);
  const S = SIDES[side];
  const load = a
    .all(`SELECT ${S.other} AS p, MAX(${S.end} - ${S.start}) AS span FROM ref_links WHERE ${S.self} = ? GROUP BY ${S.other}`, [bookId])
    .then(
      (rows) => rows.map((r) => ({ id: r.p, span: Math.max(0, Number(r.span) || 0) })),
      (e) => {
        if (!noTable(e)) {
          cache.delete(key);
          throw e;
        }
        return [];
      },
    );
  cache.set(key, load); // concurrent lookups of one book share the pass
  return load;
}

/** Every database that can hold link rows of a book (a plain adapter is its own single holder). */
const holdersOf = (db) => sourcesOf(db).map((s) => s.adapter);

/** Forget cached partners (after an import changed the links). */
function clearRefCache(db) {
  if (!db) return;
  for (const a of [db, ...holdersOf(db)]) {
    partnerCache.drop(a);
    kindCache.drop(a);
  }
}

/**
 * ref_links rows of one side of `bookId` (base: its commentaries, comm: its base books) whose range in `bookId`
 * overlaps lines [from, to] (`end >= from AND start <= to`). One statement per holder (a VALUES list of partners,
 * each seeking idx_ref_links_*_v5 on (book, partner, start BETWEEN from - span AND to)).
 * Base side only: `finer` = 1 when the SAME commentary also has a strictly narrower row inside this row's base range
 * (a chapter intro next to verse notes, a siman lead next to seif notes): such a "parent" row is shown only at its
 * own start line (the parent unit's heading / first base line), never on sibling lines that have no note of their own.
 * `lean` (link counts): only other_id / s / e / finer, all read from the covering index (no table row per unit).
 */
async function overlapRows(a, side, bookId, from, to, lean) {
  const partners = await refPartners(a, side, bookId);
  if (!partners.length) return [];
  const S = SIDES[side];
  const finer =
    side === 'base'
      ? // Two index seeks instead of one range walk: a finer row starts at r's start and ends earlier, OR starts later
        // inside r's range (and ends inside it). One walk over [start, end] also visited every row with r's exact range
        // (a commentator with dozens of notes on one seif: n² per window, ~230 ms on שולחן ערוך אורח חיים).
        `(r.base_end > r.base_start AND (
           EXISTS (SELECT 1 FROM ref_links f
                    WHERE f.base_book_id = r.base_book_id AND f.comm_book_id = r.comm_book_id
                      AND f.base_start = r.base_start AND f.base_end < r.base_end)
           OR EXISTS (SELECT 1 FROM ref_links f
                    WHERE f.base_book_id = r.base_book_id AND f.comm_book_id = r.comm_book_id
                      AND f.base_start > r.base_start AND f.base_start <= r.base_end AND f.base_end <= r.base_end)))`
      : '0';
  const out = [];
  for (const part of chunked(partners, 2)) {
    const rows = await a.all(
      `SELECT r.${S.other} AS other_id, r.${S.start} AS s, r.${S.end} AS e, ${lean ? '' : `r.ref_key, r.${S.oStart} AS os, r.${S.oEnd} AS oe, r.link_type, `}${finer} AS finer
         FROM (VALUES ${valuesClause(part.length, 2)}) v CROSS JOIN ref_links r
        WHERE r.${S.self} = ? AND r.${S.other} = v.column1 AND r.${S.start} BETWEEN v.column2 AND ? AND r.${S.end} >= ?`,
      [...part.flatMap((p) => [p.id, from - p.span]), bookId, to, from],
    );
    for (const r of rows) out.push(r);
  }
  return out;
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
 * Every holder / side is queried at once (results kept in holder, side order).
 */
async function fetchUnitLinks(db, bookId, line, opts) {
  checkpoint(opts);
  const jobs = [];
  for (const a of holdersOf(db)) for (const side of ['base', 'comm']) jobs.push(overlapRows(a, side, bookId, line, line).then((rows) => ({ side, rows })));
  const out = [];
  for (const { side, rows } of await Promise.all(jobs)) {
    if (!rows.length) continue;
    const shown = [];
    forEachVisible(rows, line, line, (_l, r) => shown.push(r));
    shown.sort((x, y) => x.other_id - y.other_id || x.os - y.os || x.oe - y.oe);
    for (const r of shown) {
      out.push({ role: side, otherBookId: r.other_id, refKey: r.ref_key, start: r.s, end: r.e, otherStart: r.os, otherEnd: r.oe, link_type: r.link_type });
    }
  }
  return out;
}

/**
 * Number of links per line for lines [from, to] of a book: explicit line links + every line on which an aligned
 * unit is SHOWN (every covered line of a block, not only its first; a parent intro only on its start line, exactly
 * as fetchUnitLinks decides). One count query + one overlap query per side and holder (all issued at once) +
 * per-line aggregation in JS (cheap for a reader window).
 * @returns {Promise<Map<number, number>>} line_index -> count (lines without links are absent)
 */
async function fetchLinkCounts(db, bookId, from, to) {
  const out = new Map();
  const add = (line, n) => out.set(line, (out.get(line) || 0) + n);
  const jobs = [];
  for (const a of holdersOf(db)) {
    jobs.push(
      a.all(
        `SELECT line, COUNT(*) AS n FROM (
           SELECT line_a AS line FROM links WHERE book_a_id = ? AND line_a BETWEEN ? AND ?
           UNION ALL
           SELECT line_b AS line FROM links WHERE book_b_id = ? AND line_b BETWEEN ? AND ?
         ) GROUP BY line`,
        [bookId, from, to, bookId, from, to],
      ).then((rows) => {
        for (const r of rows) add(r.line, r.n);
      }),
    );
    for (const side of ['base', 'comm']) {
      jobs.push(
        overlapRows(a, side, bookId, from, to, true).then((units) => {
          if (units.length) forEachVisible(units, from, to, (l) => add(l, 1));
        }),
      );
    }
  }
  await Promise.all(jobs);
  return out;
}

/** Rows with `line_index` get `link_count` (0 when the line has no links). */
function attachLinkCounts(rows, counts) {
  return rows.map((r) => ({ ...r, link_count: counts.get(r.line_index) || 0 }));
}

/**
 * Which base ranges [start, end] hold MORE than one body (non-heading) paragraph? A verse / seif unit is its heading +
 * its one paragraph (not wider than the tapped line); a chapter / siman / amud holds many. One statement per owning
 * database: per range, the 2nd body paragraph (LIMIT 1 OFFSET 1, an index seek).
 * `ranges`: [{ key, bookId, start, end }] -> Set of the keys that are coarse.
 */
async function coarseRanges(db, ranges, opts) {
  const coarse = new Set();
  checkpoint(opts);
  const jobs = [];
  for (const [a, list] of byOwner(db, ranges, (r) => r.bookId)) {
    for (const part of chunked(list, 4)) {
      jobs.push(
        a
          .all(
            `SELECT v.column1 AS k, (SELECT p.line_index FROM paragraphs p
                     WHERE p.book_id = v.column2 AND p.line_index BETWEEN v.column3 AND v.column4 AND p.is_heading = 0
                     ORDER BY p.line_index LIMIT 1 OFFSET 1) AS second
               FROM (VALUES ${valuesClause(part.length, 4)}) v`,
            part.flatMap((r) => [r.key, r.bookId, r.start, r.end]),
          )
          .then((rows) => {
            for (const r of rows) if (r.second != null) coarse.add(r.k);
          }),
      );
    }
  }
  await Promise.all(jobs);
  return coarse;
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
 * `items`: [{ bookId, start, end, refKey }] -> kinds in the same order. The heading facts (innermost heading starting
 * at `start`, the next heading of its level or above) are read in ONE batched statement per owning database for every
 * start not seen yet (was two statements per range: ~2,200 per paragraph on שולחן ערוך אורח חיים of the full library),
 * memoized per database (the TOC of a library generation never changes).
 */
async function coarseKinds(db, items, opts) {
  checkpoint(opts); // before any shared (memoized) load starts: a stale load never rejects another caller's lookup
  const facts = new Map(); // item index -> heading facts promise
  const missing = new Map(); // adapter -> Map(key -> { bookId, start })
  const keyOf = (it) => `${it.bookId}|${it.start}`;
  items.forEach((it, i) => {
    const a = adapterForBook(db, it.bookId);
    const memo = kindCache.of(a);
    const key = keyOf(it);
    if (memo.has(key)) facts.set(i, memo.get(key));
    else {
      let m = missing.get(a);
      if (!m) missing.set(a, (m = new Map()));
      if (!m.has(key)) m.set(key, { key, bookId: it.bookId, start: it.start });
    }
  });
  const loads = [];
  for (const [a, m] of missing) {
    const memo = kindCache.of(a);
    for (const part of chunked([...m.values()], 3)) {
      const load = headingFacts(a, part);
      part.forEach((h) => {
        const one = load.then((byKey) => byKey.get(h.key) || null);
        memo.set(h.key, one);
        one.catch(() => memo.get(h.key) === one && memo.delete(h.key));
      });
      loads.push(load);
    }
    items.forEach((it, i) => {
      if (!facts.has(i) && adapterForBook(db, it.bookId) === a) facts.set(i, memo.get(keyOf(it)));
    });
  }
  const resolved = await Promise.all(items.map((_it, i) => facts.get(i)));
  return items.map((it, i) => kindFromFacts(resolved[i], it.end, it.refKey));
}

/** Heading facts of starts [{ key, bookId, start }] in one statement: Map key -> { title, level, next } (no heading = absent). */
async function headingFacts(a, part) {
  const out = new Map();
  try {
    const rows = await a.all(
      `SELECT x.k AS k, h.title AS title, h.level AS level,
              (SELECT MIN(n.start_line) FROM toc_nodes n WHERE n.book_id = x.b AND n.start_line > x.s AND n.level <= h.level) AS next
         FROM (SELECT v.column1 AS k, v.column2 AS b, v.column3 AS s,
                      (SELECT t.id FROM toc_nodes t WHERE t.book_id = v.column2 AND t.start_line = v.column3 ORDER BY t.level DESC LIMIT 1) AS hid
                 FROM (VALUES ${valuesClause(part.length, 3)}) v) x
         JOIN toc_nodes h ON h.id = x.hid`,
      part.flatMap((h) => [h.key, h.bookId, h.start]),
    );
    for (const r of rows) out.set(r.k, { title: r.title, level: r.level, next: r.next == null ? null : Number(r.next) });
  } catch (e) {
    if (!noTable(e)) throw e;
  }
  return out;
}

function kindFromFacts(head, end, refKey) {
  const leafOfKey = () => {
    const labels = labelsFromRefKey(refKey);
    return labels.length ? labels[labels.length - 1].type : '';
  };
  if (head) {
    // No later heading of that level: the unit runs to the end of the book.
    const wholeUnit = head.next == null || end >= head.next - 1;
    const labels = unitLabels(head.title);
    const kind = labels.length ? labels[labels.length - 1].type : '';
    if (kind && (wholeUnit || !leafOfKey())) return kind;
  }
  return leafOfKey();
}

/** One range's kind (coarseKinds of a single item). */
async function coarseKind(db, baseBookId, start, end, refKey) {
  return (await coarseKinds(db, [{ bookId: baseBookId, start, end, refKey }]))[0];
}

/** Explicit link rows of one line, from every holder (rows live with one of their books), in holder order. */
async function explicitLinkRows(db, bookId, line) {
  const per = await Promise.all(
    holdersOf(db).map((h) =>
      h.all(
        `SELECT book_b_id AS book_id, line_b AS line, link_type FROM links WHERE book_a_id = ? AND line_a = ?
         UNION ALL
         SELECT book_a_id AS book_id, line_a AS line, link_type FROM links WHERE book_b_id = ? AND line_b = ?`,
        [bookId, line, bookId, line],
      ),
    ),
  );
  return per.flat();
}

/**
 * Text + book of explicitly linked paragraphs, batched: ONE statement per owning database (a VALUES list of
 * (book, line) pairs; index seeks), instead of one query per link. A pair whose book is missing is dropped; a missing
 * paragraph keeps its book (null text), exactly like the per-link lookup.
 */
async function explicitLinkTexts(db, refs, opts) {
  const found = new Map(); // "book:line" -> row
  checkpoint(opts);
  const jobs = [];
  for (const [a, list] of byOwner(db, refs, (r) => r.book_id)) {
    for (const part of chunked(list, 2)) {
      jobs.push(
        a
          .all(
            `SELECT v.column1 AS book_id, v.column2 AS line, b.title AS book_title, c.path AS category_path, p.display_text, p.toc_path
               FROM (VALUES ${valuesClause(part.length, 2)}) v
               JOIN books b ON b.id = v.column1
               LEFT JOIN categories c ON c.id = b.category_id
               LEFT JOIN paragraphs p ON p.book_id = b.id AND p.line_index = v.column2`,
            part.flatMap((r) => [r.book_id, r.line]),
          )
          .then((rows) => {
            for (const r of rows) if (!found.has(r.book_id + ':' + r.line)) found.set(r.book_id + ':' + r.line, r);
          }),
      );
    }
  }
  await Promise.all(jobs);
  return found;
}

/**
 * Paragraphs of aligned blocks, batched: ONE statement per owning database for all blocks it holds (a VALUES list of
 * (unit, book, start, end); an index range seek each). `units`: [{ u, bookId, start, end }] -> Map u -> rows in line
 * order (body paragraphs + the block's own first line when it is a heading).
 */
async function blockRows(db, units, opts) {
  const out = new Map(units.map((x) => [x.u, []]));
  checkpoint(opts);
  const jobs = [];
  for (const [a, list] of byOwner(db, units, (x) => x.bookId)) {
    for (const part of chunked(list, 4)) {
      jobs.push(
        a
          .all(
            `SELECT v.column1 AS u, p.book_id, b.title AS book_title, c.path AS category_path, p.line_index AS line, p.display_text, p.toc_path,
                    p.is_heading, t.title AS heading_title
               FROM (VALUES ${valuesClause(part.length, 4)}) v
               CROSS JOIN paragraphs p
               JOIN books b ON b.id = p.book_id
               LEFT JOIN categories c ON c.id = b.category_id
               LEFT JOIN toc_nodes t ON p.is_heading <> 0 AND t.book_id = p.book_id AND t.start_line = p.line_index
              WHERE p.book_id = v.column2 AND p.line_index BETWEEN v.column3 AND v.column4 AND (p.is_heading = 0 OR p.line_index = v.column3)`,
            part.flatMap((x) => [x.u, x.bookId, x.start, x.end]),
          )
          .then((rows) => {
            for (const { u, ...r } of rows) out.get(u).push(r);
          }),
      );
    }
  }
  await Promise.all(jobs);
  for (const rows of out.values()) rows.sort((x, y) => x.line - y.line);
  return out;
}

/** A block's rows as drawer entries: a bare heading is never an entry; a heading line's text after its title is. */
function blockEntries(found) {
  return found.flatMap(({ is_heading, heading_title, ...r }) => {
    if (!is_heading) return [r];
    // The unit's own heading line, "<h2>סימן א</h2>(א) יתגבר ...": its text after the title is the
    // first paragraph (seif 1) of the unit; a bare heading is never an entry.
    const title = String(heading_title || '').trim();
    const text = String(r.display_text || '');
    const rest = title && text.startsWith(title) ? text.slice(title.length).trim() : '';
    return rest ? [{ ...r, display_text: rest }] : [];
  });
}

/**
 * Comm-side partners (base books + widest range) of many commentary books at once: ONE statement per holder for the
 * books not cached yet (the per-book cache of refPartners is filled), then cache hits. -> Map id -> [{ id, span }].
 */
async function commPartnersMany(a, ids) {
  const cache = partnerCache.of(a);
  const missing = ids.filter((id) => !cache.has('comm:' + id));
  if (missing.length) {
    const load = (async () => {
      const by = new Map(missing.map((id) => [id, []]));
      try {
        for (const part of chunked(missing, 1)) {
          const rows = await a.all(
            `SELECT comm_book_id AS b, base_book_id AS p, MAX(comm_end - comm_start) AS span FROM ref_links
              WHERE comm_book_id IN (${part.map(() => '?').join(', ')}) GROUP BY comm_book_id, base_book_id`,
            part,
          );
          for (const r of rows) by.get(r.b).push({ id: r.p, span: Math.max(0, Number(r.span) || 0) });
        }
      } catch (e) {
        if (!noTable(e)) throw e;
      }
      return by;
    })();
    for (const id of missing) {
      const one = load.then((by) => by.get(id) || []);
      one.catch(() => cache.get('comm:' + id) === one && cache.delete('comm:' + id));
      cache.set('comm:' + id, one);
    }
  }
  const lists = await Promise.all(ids.map((id) => cache.get('comm:' + id) || refPartners(a, 'comm', id)));
  return new Map(ids.map((id, i) => [id, lists[i]]));
}

/**
 * The commentary's OWN aligned unit of linked lines (quoting detection): per (book, line) the innermost ref_links unit
 * covering the line on each base book it is aligned with. One seek statement per holder (a VALUES list of line x partner,
 * each bounded by the partner's span) after the batched partner lookup.
 * -> { units: Map "book:line" -> [{ baseBookId, baseStart, baseEnd, refKey }], aligned: Set of books aligned as a commentary }.
 */
async function ownUnitsOf(db, refs, opts) {
  const best = new Map(); // "book:line" -> Map base -> row
  const aligned = new Set();
  checkpoint(opts);
  const books = [...new Set(refs.map((r) => r.book_id))];
  await Promise.all(
    holdersOf(db).map(async (a) => {
      const partners = await commPartnersMany(a, books);
      const items = [];
      for (const r of refs) {
        const list = partners.get(r.book_id) || [];
        if (list.length) aligned.add(r.book_id);
        for (const p of list) items.push([r.book_id + ':' + r.line, r.book_id, p.id, r.line - p.span, r.line]);
      }
      if (!items.length) return;
      checkpoint(opts);
      await Promise.all(
        chunked(items, 5).map((part) =>
          a
            .all(
              `SELECT v.column1 AS k, r.base_book_id AS p, r.base_start AS bs, r.base_end AS be, r.comm_start AS cs, r.comm_end AS ce, r.ref_key
                 FROM (VALUES ${valuesClause(part.length, 5)}) v CROSS JOIN ref_links r
                WHERE r.comm_book_id = v.column2 AND r.base_book_id = v.column3 AND r.comm_start BETWEEN v.column4 AND v.column5 AND r.comm_end >= v.column5`,
              part.flat(),
            )
            .then((rows) => {
              for (const row of rows) {
                let per = best.get(row.k);
                if (!per) best.set(row.k, (per = new Map()));
                const cur = per.get(row.p);
                // Innermost: the latest start, then the shortest commentary range, then the narrowest base range.
                const better = !cur || row.cs > cur.cs || (row.cs === cur.cs && (row.ce < cur.ce || (row.ce === cur.ce && row.be - row.bs < cur.be - cur.bs)));
                if (better) per.set(row.p, row);
              }
            }),
        ),
      );
    }),
  );
  const units = new Map();
  for (const [k, per] of best) {
    units.set(
      k,
      [...per.values()].sort((x, y) => x.p - y.p).map((r) => ({ baseBookId: r.p, baseStart: r.bs, baseEnd: r.be, refKey: r.ref_key || '' })),
    );
  }
  return { units, aligned };
}

/** Title, folder + breadcrumb of lines, batched (one statement per owning database). -> Map "book:line" -> { title, category_path, toc_path }. */
async function lineInfo(db, items, opts) {
  const out = new Map();
  checkpoint(opts);
  const jobs = [];
  for (const [a, list] of byOwner(db, items, (r) => r.book_id)) {
    for (const part of chunked(list, 2)) {
      jobs.push(
        a
          .all(
            `SELECT v.column1 AS book_id, v.column2 AS line, b.title, c.path AS category_path, p.toc_path
               FROM (VALUES ${valuesClause(part.length, 2)}) v
               JOIN books b ON b.id = v.column1
               LEFT JOIN categories c ON c.id = b.category_id
               LEFT JOIN paragraphs p ON p.book_id = b.id AND p.line_index = v.column2`,
            part.flatMap((r) => [r.book_id, r.line]),
          )
          .then((rows) => {
            for (const r of rows) out.set(r.book_id + ':' + r.line, { title: r.title, category_path: r.category_path, toc_path: r.toc_path });
          }),
      );
    }
  }
  await Promise.all(jobs);
  return out;
}

/**
 * Which explicit link rows of one paragraph are QUOTING commentary or a CROSS-REFERENCE (shared/quotingCommentary.js
 * classifyLinkedRef). A link to the paragraph's own base text, or into a unit already aligned with this paragraph, is
 * direct without a lookup (the common case: no statement at all); the others are checked against their commentary line's
 * own unit (batched), or, without one, the linked book (commentary or a work of its own, same corpus or not) and its
 * breadcrumb. -> Map "book:line" -> { quoting: { refKey, otherBase } } | { reference: { category, label } }.
 */
async function classifyRefs(db, bookId, line, refs, units, opts) {
  const out = new Map();
  if (!refs.length) return out;
  const ownBases = new Set(units.filter((u) => u.role === 'comm').map((u) => u.otherBookId));
  const inUnit = (r) => units.some((u) => u.otherBookId === r.book_id && r.line >= u.otherStart && r.line <= u.otherEnd);
  const todo = refs.filter((r) => !ownBases.has(r.book_id) && !inUnit(r));
  if (!todo.length) return out;
  const key = (r) => r.book_id + ':' + r.line;
  const own = await ownUnitsOf(db, todo, opts);
  const bare = todo.filter((r) => !own.units.has(key(r)));
  // The passage: the narrowest unit shown for it ("פרק לט|פסוק ז"), completed by its own breadcrumb when needed.
  let narrow = null;
  for (const u of units) if (u.refKey && (!narrow || u.end - u.start < narrow.end - narrow.start)) narrow = u;
  let labels = quotingLib.refKeyLabels(narrow ? narrow.refKey : '');
  let info = new Map();
  const comparable = labels.some((l) => l.type && l.type !== 'שורה');
  if (bare.length || !comparable) {
    info = await lineInfo(db, [...bare, { book_id: bookId, line }], opts);
    const own = info.get(bookId + ':' + line);
    labels = quotingLib.mergeLabels(labels, quotingLib.tocLabels(own && own.toc_path));
  }
  const self = info.get(bookId + ':' + line);
  // A book linked by a `targum` row is a translation, whatever its other rows of this paragraph say.
  const targum = new Set(todo.filter((r) => linkCategories.linkTypeFamily(r.link_type) === 'targum').map((r) => r.book_id));
  // Related books: this book's commentaries and its own base books (partner lists cached by fetchUnitLinks).
  const related = new Set();
  for (const a of holdersOf(db)) for (const side of ['base', 'comm']) for (const p of await refPartners(a, side, bookId)) related.add(p.id);
  const ctx = { bookId, line, labels, isOwnBase: (id) => ownBases.has(id), isRelated: (id) => related.has(id) };
  for (const r of todo) {
    const k = key(r);
    const inf = info.get(k);
    const res = quotingLib.classifyLinkedRef(
      {
        bookId: r.book_id,
        linkType: r.link_type,
        ownUnits: own.units.get(k),
        tocPath: inf ? inf.toc_path : null,
        isCommentary:
          own.aligned.has(r.book_id) || targum.has(r.book_id) || (!!inf && linkCategories.isCommentaryBook({ title: inf.title, categoryPath: inf.category_path })),
        // Unknown folders (a personal import at the root) never decide.
        sameCorpus: inf && self && inf.category_path && self.category_path ? linkCategories.sameCorpus(inf.category_path, self.category_path) : undefined,
      },
      ctx,
    );
    if (res.quoting) out.set(k, { quoting: { refKey: res.refKey || '', otherBase: !!res.otherBase } });
    else if (res.reference) out.set(k, { reference: linkCategories.referenceOf(inf ? inf.category_path : null) });
  }
  return out;
}

/**
 * Step 1 of fetchLinkedEntries (no paragraph text is read): which commentary / base books are linked to one paragraph,
 * with their aligned units, coarse checks and scope kinds, and the explicit links outside every kept block.
 * `opts.meta` (progressive drawer, shared/commentaryLoad.js): also read each linked book's title + folder (one
 * statement per owning database), so the chip bar and the card headers can be drawn before any text is loaded.
 *
 * The plan is the whole decision of what is shown; `loadPlanEntries(db, plan, bookIds)` then reads the text of any
 * subset of its books. Every rule (exact links beat a coarse block, a line shown once per book, an explicit link inside
 * a kept block is marked `direct` there) works within ONE book, so loading the books in any partition yields, per book,
 * exactly the entries of a single full load.
 */
async function planLinkedEntries(db, bookId, line, opts) {
  checkpoint(opts);
  // Explicit link rows live in the database of one of their books (any installed database may hold them); the
  // linked paragraph is read from the database that owns the OTHER book. Units are looked up at the same time.
  const [raw, units] = await Promise.all([explicitLinkRows(db, bookId, line), fetchUnitLinks(db, bookId, line, opts)]);
  const refs = [];
  const rawSeen = new Set();
  for (const r of raw) {
    const k = r.book_id + ':' + r.line;
    if (rawSeen.has(k)) continue; // the same pair stored twice (both orientations / two databases)
    rawSeen.add(k);
    refs.push(r);
  }
  // The base range of each unit (in this book for role 'base', in the other book for role 'comm').
  const ranges = units.map((u, i) => {
    const baseBook = u.role === 'base' ? bookId : u.otherBookId;
    const [bs, be] = u.role === 'base' ? [u.start, u.end] : [u.otherStart, u.otherEnd];
    return { key: i, bookId: baseBook, start: bs, end: be };
  });
  const [coarseSet, classified] = await Promise.all([coarseRanges(db, ranges.filter((r) => r.end > r.start), opts), classifyRefs(db, bookId, line, refs, units, opts)]);
  // Quoting commentary (a note on ANOTHER passage citing this one) and cross-references (a work of its own) are marked
  // and kept apart from the direct links.
  if (classified.size) {
    for (let n = 0; n < refs.length; n++) {
      const c = classified.get(refs[n].book_id + ':' + refs[n].line);
      if (c && c.quoting) refs[n] = { ...refs[n], quoting: true, quote: c.quoting };
      else if (c && c.reference) refs[n] = { ...refs[n], reference: c.reference };
    }
  }
  const isDirect = (r) => !r.quoting && !r.reference;
  // Exact links win over a coarse block of the same commentary: such blocks are never read. (A link row whose book is
  // missing cannot change the result: that book has no paragraphs to show either way.) A quoting link never does: it
  // is about another passage, the commentator's own (coarse) note on this one stays.
  const exactBooks = new Set(refs.filter(isDirect).map((r) => r.book_id));
  const kept = [];
  units.forEach((u, i) => {
    const coarse = coarseSet.has(i);
    if (coarse && exactBooks.has(u.otherBookId)) return;
    kept.push({ u, i, coarse, end: Math.min(u.otherEnd, u.otherStart + MAX_BLOCK_LINES - 1), kind: null });
  });
  // An explicit link inside a kept block of its book is shown by that block (marked `direct`): only the others need
  // their own text.
  const inKeptBlock = (r) => kept.some(({ u }) => u.otherBookId === r.book_id && r.line >= u.otherStart && r.line <= u.otherEnd);
  const loose = refs.filter((r) => !inKeptBlock(r));
  const ids = [];
  const idSeen = new Set();
  for (const id of [...kept.map((k) => k.u.otherBookId), ...loose.map((r) => r.book_id)]) {
    if (idSeen.has(id)) continue;
    idSeen.add(id);
    ids.push(id);
  }
  const [kinds, meta] = await Promise.all([
    coarseKinds(db, kept.filter((k) => k.coarse).map((k) => ({ bookId: ranges[k.i].bookId, start: ranges[k.i].start, end: ranges[k.i].end, refKey: k.u.refKey })), opts),
    opts && opts.meta ? bookMeta(db, ids, opts) : null,
  ]);
  let nk = 0;
  for (const k of kept) k.kind = k.coarse ? kinds[nk++] : null;
  return { bookId, line, refs, kept, loose, ids, meta, explicit: new Set(refs.filter(isDirect).map((r) => r.book_id + ':' + r.line)) };
}

/** Title + folder of linked books, batched: one statement per owning database. -> Map id -> { book_title, category_path }. */
async function bookMeta(db, ids, opts) {
  const out = new Map();
  checkpoint(opts);
  const jobs = [];
  for (const [a, list] of byOwner(db, ids, (id) => id)) {
    for (const part of chunked(list, 1)) {
      jobs.push(
        a
          .all(
            `SELECT b.id AS id, b.title AS book_title, c.path AS category_path FROM books b LEFT JOIN categories c ON c.id = b.category_id
              WHERE b.id IN (${part.map(() => '?').join(', ')})`,
            part,
          )
          .then((rows) => {
            for (const r of rows) out.set(r.id, { book_title: r.book_title, category_path: r.category_path });
          }),
      );
    }
  }
  await Promise.all(jobs);
  return out;
}

/**
 * Step 2 of fetchLinkedEntries: the entries of the plan's books in `want` (Set / array of book ids; all of them when
 * omitted), in the order a full load lists them. Batched: one block statement + one explicit-link statement per owning
 * database for the whole subset.
 */
async function loadPlanEntries(db, plan, want, opts) {
  const wantSet = want == null ? null : want instanceof Set ? want : new Set(want);
  const keptW = wantSet ? plan.kept.filter((k) => wantSet.has(k.u.otherBookId)) : plan.kept;
  const looseW = wantSet ? plan.loose.filter((r) => wantSet.has(r.book_id)) : plan.loose;
  if (!keptW.length && !looseW.length) return [];
  const [rowsByUnit, texts] = await Promise.all([
    blockRows(db, keptW.map((k) => ({ u: k.i, bookId: k.u.otherBookId, start: k.u.otherStart, end: k.end })), opts),
    looseW.length ? explicitLinkTexts(db, looseW, opts) : new Map(),
  ]);
  const explicit = plan.explicit;
  const lineLinks = [];
  for (const r of looseW) {
    const t = texts.get(r.book_id + ':' + r.line);
    if (!t) continue;
    const e = { book_id: r.book_id, book_title: t.book_title, category_path: t.category_path, display_text: t.display_text, toc_path: t.toc_path, line: r.line, link_type: r.link_type };
    if (r.quoting) {
      // Its own group (shared/quotingCommentary.js): labelled with the passage the commentary is really on.
      e.link_type = quotingLib.QUOTING;
      e.quoting = true;
      e.quote = { refKey: r.quote.refKey, otherBase: r.quote.otherBase, location: quotingLib.quoteLocation(r.quote.refKey, t.toc_path) };
    } else if (r.reference) {
      // A work of its own (shared/linkCategories.js): grouped under its category, never a commentator.
      e.link_type = REFERENCE;
      e.reference = { category: r.reference.category, label: r.reference.label };
    }
    lineLinks.push(e);
  }
  lineLinks.sort((x, y) => x.book_id - y.book_id || x.line - y.line);
  checkpoint(opts);
  const out = [];
  const seen = new Set();
  const blocks = [];
  for (const { u, i, coarse, end, kind } of keptW) {
    const rows = blockEntries(rowsByUnit.get(i) || []);
    const block = blockOf(u, coarse, end, kind);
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

/** The `block` of a kept unit's entries (coarse scope, truncation). */
function blockOf(u, coarse, end, kind) {
  const block = { refKey: u.refKey, start: u.otherStart, end: u.otherEnd, role: u.role };
  if (coarse) {
    block.coarse = true;
    block.scope = scopeLabel(kind);
  }
  if (u.otherEnd > end) Object.assign(block, { truncated: true, continueBookId: u.otherBookId, continueLine: end + 1 });
  return block;
}

/**
 * Header-only groups of a plan's books (no text read yet; needs a plan made with `opts.meta`): `pending: true`,
 * `entries: []`, the name / folder / link type / rank / block a loaded group of that book will most likely have (the
 * loaded group is authoritative: a book whose block turns out empty has no group at all). `except`: book ids already
 * loaded (skipped).
 */
function pendingGroups(plan, except) {
  const out = [];
  if (!plan || !plan.meta) return out;
  for (const id of plan.ids) {
    if (except && except.has(id)) continue;
    const m = plan.meta.get(id);
    if (!m) continue; // a missing book has nothing to show
    const head = { bookId: id, bookTitle: m.book_title, name: commentatorName(m.book_title), categoryPath: m.category_path || null };
    const quoting = plan.loose.filter((r) => r.book_id === id && r.quoting);
    if (quoting.length) {
      out.push({
        ...head,
        linkType: quotingLib.QUOTING,
        rank: typeRank(quotingLib.QUOTING),
        entries: [],
        block: null,
        quoting: true,
        quote: { refKey: quoting[0].quote.refKey, otherBase: quoting[0].quote.otherBase, location: quotingLib.quoteLocation(quoting[0].quote.refKey, null) },
        pending: true,
      });
    }
    const reference = plan.loose.find((r) => r.book_id === id && r.reference);
    if (reference) {
      const { category, label } = reference.reference;
      out.push({ ...head, linkType: REFERENCE, rank: typeRank(REFERENCE), entries: [], block: null, reference: { category, label }, pending: true });
    }
    if (!plan.kept.some((k) => k.u.otherBookId === id) && !plan.loose.some((r) => r.book_id === id && !r.quoting && !r.reference)) continue;
    let linkType;
    let rank = Infinity;
    let block = null;
    for (const k of plan.kept) {
      if (k.u.otherBookId !== id) continue;
      const t = k.u.role === 'base' ? k.u.link_type || 'commentary' : 'source';
      if (linkType === undefined) linkType = t;
      rank = Math.min(rank, typeRank(t));
      if (!block) {
        const { refKey, start, end, coarse, scope, truncated, continueBookId, continueLine } = blockOf(k.u, k.coarse, k.end, k.kind);
        block = { refKey, start, end };
        if (coarse) Object.assign(block, { coarse, scope });
        if (truncated) Object.assign(block, { truncated, continueBookId, continueLine });
      }
    }
    for (const r of plan.loose) {
      if (r.book_id !== id || r.quoting || r.reference) continue;
      if (linkType === undefined) linkType = r.link_type;
      rank = Math.min(rank, typeRank(r.link_type));
    }
    out.push({ ...head, linkType: linkType || null, rank, entries: [], block, pending: true });
  }
  return out;
}

/**
 * Every entry linked to one paragraph, with the linked paragraph's text and book:
 *  - the aligned blocks (all paragraphs of the unit, `block` set), at most MAX_BLOCK_LINES lines each: a longer block
 *    carries `block.truncated` + `continueBookId` / `continueLine` (the drawer's "המשך בספר");
 *  - a COARSE block (its base range holds more than one body paragraph: a chapter / siman / amud) is marked `block.coarse` with
 *    `block.scope` ("ברמת הפרק" ...). When the same commentary also has line-exact `links` rows for this paragraph,
 *    those exact lines are shown INSTEAD of its coarse block (exact links win);
 *  - then the explicit line links that are not already inside a (kept) block of the same book, once each.
 *
 * Batched: a constant number of statements per installed database (link rows, units, coarse checks, block texts,
 * explicit-link texts), independent of how many commentators a paragraph has. `opts.isStale()` (optional) is checked
 * between the steps: a load the drawer no longer wants rejects with a StaleLoadError (isStaleError) instead of
 * queueing more SQLite work. = planLinkedEntries + loadPlanEntries of every book (the drawer loads the books
 * progressively instead: shared/commentaryLoad.js).
 */
async function fetchLinkedEntries(db, bookId, line, opts) {
  const plan = await planLinkedEntries(db, bookId, line, opts && opts.meta ? { ...opts, meta: false } : opts);
  return loadPlanEntries(db, plan, null, opts);
}

/** Display order of link types: commentaries first, then translations, then the rest; parallel works, then cross-references last. */
const TYPE_RANK = { commentary: 0, targum: 1, translation: 1, source: 2, other: 4, quoting: 4.5, parallel: 5, reference: 6 };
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

/** Identity of a drawer group: its book, plus whether it holds the book's quoting commentary / its cross-references. */
const groupKey = (bookId, quoting, reference) => (quoting ? 'q:' : reference ? 'r:' : '') + bookId;

/**
 * Groups linked entries by commentator book (one group per book, entries by line),
 * commentaries before translations before cross-references, then in library order.
 * A group built from an aligned unit carries `block` ({ refKey, start, end }): the
 * whole range to open / highlight in the commentary book. The drawer re-orders groups by
 * commentator priority (shared/commentaryRank.js). `pending` (optional, pendingGroups): header-only groups of books
 * not loaded yet, merged in (a loaded group of the same book wins).
 */
function groupLinkedEntries(entries, pending) {
  const groups = new Map();
  for (const e of entries) {
    // A quoting commentary / a cross-reference is its own group, next to (never merged into) the same book's direct one.
    const gk = groupKey(e.book_id, !!e.quoting, !!e.reference);
    let g = groups.get(gk);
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
      if (e.quoting) {
        g.quoting = true;
        g.quote = e.quote || null;
      }
      if (e.reference) g.reference = { category: e.reference.category, label: e.reference.label };
      groups.set(gk, g);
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
  // Progressive drawer: header-only groups of books whose text is not loaded yet take their place in the same order.
  if (pending) for (const p of pending) if (!groups.has(groupKey(p.bookId, !!p.quoting, !!p.reference))) out.push(p);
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
 * Cheap on every ‹ › step: names are compared first, and the content (all the text of a card) is normalized only for
 * groups whose name occurs more than once (on a passage with 80 commentators, usually none).
 */
function dedupeCommentaryGroups(groups) {
  const list = groups || [];
  if (list.length < 2) return list;
  // A quoting group is never a duplicate of a direct one (same commentator, another passage); nor is a cross-reference.
  const names = list.map((g) => {
    const n = dupName(g.name || g.bookTitle);
    return n && g.quoting ? 'q:' + n : n && g.reference ? 'r:' + n : n;
  });
  const count = new Map();
  for (const n of names) if (n) count.set(n, (count.get(n) || 0) + 1);
  if (![...count.values()].some((n) => n > 1)) return list;
  const slot = new Map(); // fingerprint -> index in `kept`
  const kept = [];
  list.forEach((g, i) => {
    const name = names[i];
    if (!name || count.get(name) < 2) {
      kept.push(g);
      return;
    }
    const content = dupContent(g);
    if (!content) {
      kept.push(g);
      return;
    }
    const fp = name + '\u0000' + content;
    if (!slot.has(fp)) {
      slot.set(fp, kept.length);
      kept.push(g);
      return;
    }
    const at = slot.get(fp);
    const cur = kept[at];
    const better = richness(g) - richness(cur) || (cur.bookId || 0) - (g.bookId || 0);
    if (better > 0) kept[at] = g;
  });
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

module.exports = { explicitLinkRows, REFERENCE, groupKey, MAX_BLOCK_LINES, StaleLoadError, isStaleError, checkpoint, scopeLabel, parallelGroups, mergeParallelGroups, fetchUnitLinks, fetchLinkCounts, attachLinkCounts, fetchLinkedEntries, planLinkedEntries, loadPlanEntries, pendingGroups, commentatorName, groupLinkedEntries, dedupeCommentaryGroups, clearRefCache };
