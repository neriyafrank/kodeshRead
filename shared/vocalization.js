/**
 * Does a book carry nikud (vowel points) and / or taamim (cantillation)? Decides whether the reader shows the
 * "ניקוד" / "טעמים" toggles. Pure JS, db injected (`forBook(id).all` adapter like shared/reader.js); always run on
 * the RAW `display_text` (before any nikud / taamim stripping), so turning a display toggle off never hides the toggle.
 *
 *  - taamim:  U+0591-U+05AF
 *  - nikud:   U+05B0-U+05BD, U+05BF, U+05C1, U+05C2, U+05C4, U+05C5, U+05C7
 *    (NOT maqaf U+05BE, paseq U+05C0, sof pasuq U+05C3, nun hafukha U+05C6: punctuation, present in plain text)
 */
const TAAMIM_RE = /[֑-֯]/;
const NIKUD_RE = /[ְ-ׇֽֿׁׂׅׄ]/;

const hasTaamim = (text) => TAAMIM_RE.test(text || '');
const hasNikud = (text) => NIKUD_RE.test(text || '');

/** { hasNikud, hasTaamim } for an array / iterable of raw lines; exits as soon as both are found. */
function detectVocalization(lines) {
  let nikud = false;
  let taamim = false;
  for (const line of lines) {
    if (!nikud && NIKUD_RE.test(line)) nikud = true;
    if (!taamim && TAAMIM_RE.test(line)) taamim = true;
    if (nikud && taamim) break;
  }
  return { hasNikud: nikud, hasTaamim: taamim };
}

const SCAN_CHUNK = 400;
const SCAN_MAX_LINES = 40000;

/**
 * Chunked scan of a book (line_index ranges, so the (book_id, line_index) index is used and the UI never waits on a
 * whole book). Starts at line 1 and keeps going past unvocalized titles / intros until both kinds are found, the
 * book ends or `maxLines` were read. `onFound(partial)` fires whenever a flag turns true; `isCancelled()` aborts.
 */
async function scanBookVocalization(db, bookId, opts) {
  const o = opts || {};
  const chunk = o.chunk || SCAN_CHUNK;
  const maxLines = o.maxLines || SCAN_MAX_LINES;
  const result = { hasNikud: false, hasTaamim: false };
  for (let from = 1; from <= maxLines; from += chunk) {
    if (o.isCancelled && o.isCancelled()) return result;
    const rows = await db.forBook(bookId).all(
      'SELECT display_text FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ?',
      [bookId, from, from + chunk - 1],
    );
    if (!rows.length) break;
    const before = result.hasNikud + result.hasTaamim;
    const found = detectVocalization(rows.map((r) => r.display_text));
    result.hasNikud = result.hasNikud || found.hasNikud;
    result.hasTaamim = result.hasTaamim || found.hasTaamim;
    if (o.onFound && result.hasNikud + result.hasTaamim > before) o.onFound({ ...result });
    if (result.hasNikud && result.hasTaamim) break;
    if (o.yieldFn) await o.yieldFn();
  }
  return result;
}

/** GLOB patterns of the same two character sets (SQLite GLOB classes compare Unicode code points). */
const NIKUD_GLOB = '*[\u05B0-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7]*';
const TAAMIM_GLOB = '*[\u0591-\u05AF]*';
/** Either kind (one pass over an unvocalized range instead of two). */
const ANY_MARK_GLOB = '*[\u0591-\u05AF\u05B0-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7]*';
/** Lines per SQL probe: short statements, so a scan never holds the connection while the reader needs it. */
const SQL_SCAN_CHUNK = 2000;

/**
 * `scanBookVocalization` evaluated INSIDE SQLite: each probe asks "is there a line with nikud / taamim in this range"
 * (EXISTS + GLOB, stops at the first match), so no display_text crosses into JS. The old scan marshalled up to 40,000
 * whole lines of an unvocalized book into JS on every first open of a book (hundreds of ms on a phone, holding the
 * connection the reader's first window waits on). Same character sets, same line cap, same result; falls back to the
 * JS scan if the database refuses the statement.
 */
async function scanBookVocalizationSql(db, bookId, opts) {
  const o = opts || {};
  const chunk = o.chunk || SQL_SCAN_CHUNK;
  const maxLines = Math.min(o.maxLines || SCAN_MAX_LINES, o.totalLines > 0 ? o.totalLines : SCAN_MAX_LINES);
  const result = { hasNikud: false, hasTaamim: false };
  const a = db.forBook(bookId);
  for (let from = 1; from <= maxLines; from += chunk) {
    if (o.isCancelled && o.isCancelled()) return result;
    const to = Math.min(maxLines, from + chunk - 1);
    let row;
    try {
      if (!result.hasNikud && !result.hasTaamim) {
        // Nothing found yet (most of an unvocalized book): one combined probe; the per-kind probes only run on a hit.
        const [probe] = await a.all(
          `SELECT EXISTS(SELECT 1 FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ? AND display_text GLOB ?) AS m,
                  EXISTS(SELECT 1 FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ?) AS rows_here`,
          [bookId, from, to, ANY_MARK_GLOB, bookId, from, to],
        );
        if (!probe || !Number(probe.rows_here)) break;
        if (!Number(probe.m)) {
          if (o.yieldFn) await o.yieldFn();
          continue;
        }
      }
      [row] = await a.all(
        `SELECT
           (? = 0 AND EXISTS(SELECT 1 FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ? AND display_text GLOB ?)) AS n,
           (? = 0 AND EXISTS(SELECT 1 FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ? AND display_text GLOB ?)) AS t,
           EXISTS(SELECT 1 FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ?) AS rows_here`,
        [result.hasNikud ? 1 : 0, bookId, from, to, NIKUD_GLOB, result.hasTaamim ? 1 : 0, bookId, from, to, TAAMIM_GLOB, bookId, from, to],
      );
    } catch {
      return scanBookVocalization(db, bookId, o);
    }
    if (!row || !Number(row.rows_here)) break;
    const before = result.hasNikud + result.hasTaamim;
    result.hasNikud = result.hasNikud || !!Number(row.n);
    result.hasTaamim = result.hasTaamim || !!Number(row.t);
    if (o.onFound && result.hasNikud + result.hasTaamim > before) o.onFound({ ...result });
    if (result.hasNikud && result.hasTaamim) break;
    if (o.yieldFn) await o.yieldFn();
  }
  return result;
}

module.exports = { hasNikud, hasTaamim, detectVocalization, scanBookVocalization, scanBookVocalizationSql, SCAN_CHUNK, SQL_SCAN_CHUNK, SCAN_MAX_LINES, NIKUD_GLOB, TAAMIM_GLOB, ANY_MARK_GLOB };
