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

module.exports = { hasNikud, hasTaamim, detectVocalization, scanBookVocalization, SCAN_CHUNK, SCAN_MAX_LINES };
