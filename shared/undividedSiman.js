/**
 * Undivided simanim (ארבעה טורים): no redundant "סעיף א".
 *
 * Otzaria's Tur (`הלכה/טור/טור.txt`, Sivan22/otzaria-library) is ONE book: `<h2>` = the four parts (אורח חיים / יורה דעה /
 * אבן העזר / חושן משפט), an empty `<h3></h3>`, then `<h4>סימן N</h4>`, and 1,312 of its 1,704 simanim are a single paragraph
 * that opens with "(א)". The Tur has no se'ifim: that "(א)" only numbers the paragraph. Read generically, it became a lone
 * `סעיף א` everywhere: the TOC's inline-unit column (a סימן without sub-headings lists its "(א)" lines as סעיף, see
 * refAlign.inlineUnitWord), the reader's margin letter, Quick Jump's "(א)" marker and a seif label in the commentary drawer.
 *
 * Here: which books read their simanim this way (`isUndividedSimanBook`), and the display rules every surface uses:
 *   - `tocInlineUnits`      the TOC drops a siman's only inline unit `(א)` (tapping the siman jumps straight to its text)
 *   - `redundantSeifLines`  the reader shows no margin letter / "(א)" on the only paragraph of a siman
 *   - `soleSeifMarker`      Quick Jump: `טור או"ח א:א` lands on the siman's text without a `(א)` label
 *   - `stripSoleSeif`       labels (ref keys / breadcrumbs) lose a trailing `סעיף א`
 *   - `dropSoleSeifNodes`   the build drops an explicit sole `סעיף א` heading under a סימן from `toc_nodes`
 *   - `turPartKey`          `או"ח` / `יו"ד` / `אה"ע` / `חו"מ` (and the full names) -> the part heading's ref_key
 * A siman of the Tur with several paragraphs ((א), (ב), ...) keeps its units; the Shulchan Aruch (and every other book)
 * keeps `סעיף א`, even on a siman with a single se'if. Display / navigation only: no row, line index, link or ref_links key
 * of an existing database changes.
 */
'use strict';

const { normalizeHebrew, extractRefKey } = require('./hebrew');

const norm = (s) => normalizeHebrew(String(s == null ? '' : s), { keepPunctuation: false }).replace(/[,.]/g, ' ').replace(/\s+/g, ' ').trim();

/** `טור`, `טור, אורח חיים`, `טור אורח חיים`, `ארבעה טורים ...`; never `טורי זהב` / `X על הטור` / a commentary. */
const TUR_TITLE_RE = /^(?:טור|ארבעה טורימ)(?: |$)/;

/**
 * Whether a book's simanim are undivided (the Tur): its title is the Tur's own (`טור`, `טור אורח חיים`, `ארבעה טורים`),
 * or its folder is `.../טור` / `.../ארבעה טורים` and the title is no commentary (`X על Y`); never a book in a commentary
 * folder (`הלכה/טור/מפרשים/בית יוסף` keeps its own units).
 */
function isUndividedSimanBook(title, categoryPath) {
  const t = norm(title);
  if (!t) return false;
  const folders = String(categoryPath || '').split('/').map(norm).filter(Boolean);
  if (folders.some((f) => f === 'מפרשימ' || f === 'נושאי כלימ')) return false;
  if (/ על /.test(` ${t} `)) return false;
  if (TUR_TITLE_RE.test(t)) return true;
  const leaf = folders[folders.length - 1] || '';
  return (leaf === 'טור' || leaf === 'ארבעה טורימ') && !/^טורי /.test(t);
}

/** A book record of any shape ({ title, categoryPath } / { title, category_path }). */
const isUndivided = (book) => !!book && isUndividedSimanBook(book.title != null ? book.title : book.bookTitle, book.categoryPath != null ? book.categoryPath : book.category_path);

/** Inline units [{ key }] that are only the paragraph number of an undivided siman: exactly one, and it is `א`. */
function isSoleSeif(units) {
  return Array.isArray(units) && units.length === 1 && String(units[0] && units[0].key) === 'א';
}

/** The TOC's inline units of a leaf siman, without a redundant lone `(א)` in an undivided-siman book. */
function tocInlineUnits(units, book) {
  return isUndivided(book) && isSoleSeif(units) ? [] : units;
}

const TAGS_RE = /<[^>]*>/g;
const LEAD_SEIF_RE = /^[\s‎‏]*[([]\s*א\s*[)\]]/;
/** A row's text opens with "(א)" (display_text or clean_text, tags / bidi marks ignored). */
const opensWithAlef = (text) => LEAD_SEIF_RE.test(String(text || '').replace(TAGS_RE, ' ').replace(/&nbsp;/g, ' '));

/**
 * Lines of `rows` (one reader window, line order: { line_index, is_heading, display_text | clean_text }) whose "(א)" is
 * the redundant paragraph number of an undivided siman: a body row opening with "(א)" that is the only body row between
 * its heading and the next heading (or the end of the book). When the next row is outside the window and the book goes on,
 * the row keeps its marker (never guess).
 * @returns {Set<number>}
 */
function redundantSeifLines(rows, book, totalLines) {
  const out = new Set();
  if (!isUndivided(book) || !Array.isArray(rows)) return out;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r.is_heading || !opensWithAlef(r.display_text != null ? r.display_text : r.clean_text)) continue;
    const prev = rows[i - 1];
    // The row right before must be the siman's heading (a row before it in the same siman means a multi-paragraph siman).
    if (!prev || !prev.is_heading) continue;
    const next = rows[i + 1];
    if (next ? !next.is_heading : !(totalLines > 0 && r.line_index >= totalLines)) continue;
    out.add(r.line_index);
  }
  return out;
}

/**
 * Quick Jump: a resolved "(א)" marker inside a siman of an undivided book is dropped from the label when it is the
 * siman's only unit (`טור או"ח א:א` = `טור או"ח א`, landing on the siman's text). `units` = the siman's inline units.
 */
function soleSeifMarker(marker, units, book) {
  return marker === 'א' && isUndivided(book) && isSoleSeif(units) ? null : marker;
}

const SOLE_SEIF_TAIL_RE = /\s*(?:\||>|›|·)\s*סעי[פף]\s*(?:א|\(א\))\s*$/;

/** A label / ref key / breadcrumb without a trailing `סעיף א` segment, for undivided-siman books only. */
function stripSoleSeif(label, book) {
  const s = String(label == null ? '' : label);
  return isUndivided(book) ? s.replace(SOLE_SEIF_TAIL_RE, '') : s;
}

const SIMAN_RE = /^סימנ?(?: |$)/;
const SEIF_ALEF_RE = /^סעיפ? א$/;

/**
 * Build side: parsed TOC rows ({ parentIdx, level, title, ... }, parse order) without an explicit `סעיף א` heading that is
 * the only child of a `סימן` in an undivided-siman book; its children move up to the siman and every parentIdx is remapped.
 * Other books are returned unchanged (same array).
 */
function dropSoleSeifNodes(toc, book) {
  if (!isUndivided(book) || !Array.isArray(toc) || !toc.length) return toc;
  const kids = new Map();
  toc.forEach((n, i) => {
    const list = kids.get(n.parentIdx) || [];
    list.push(i);
    kids.set(n.parentIdx, list);
  });
  const drop = new Set();
  toc.forEach((n, i) => {
    if (!SIMAN_RE.test(norm(n.title))) return;
    const children = kids.get(i) || [];
    if (children.length === 1 && SEIF_ALEF_RE.test(norm(toc[children[0]].title))) drop.add(children[0]);
  });
  if (!drop.size) return toc;
  const newIdx = new Map();
  const out = [];
  toc.forEach((n, i) => {
    if (drop.has(i)) return;
    newIdx.set(i, out.length);
    out.push(n);
  });
  const parentOf = (p) => {
    while (p != null && drop.has(p)) p = toc[p].parentIdx;
    return p == null ? null : newIdx.get(p);
  };
  return out.map((n) => (n.parentIdx == null ? n : Object.assign({}, n, { parentIdx: parentOf(n.parentIdx) })));
}

/** The four parts of the Tur and the ways they are typed (normalized: no gershayim, final letters folded). */
const TUR_PARTS = [
  { title: 'אורח חיים', names: ['אורח חיים', 'או"ח', 'א"ח', 'אוח'] },
  { title: 'יורה דעה', names: ['יורה דעה', 'יו"ד', 'י"ד', 'יוד'] },
  { title: 'אבן העזר', names: ['אבן העזר', 'אה"ע', 'אבה"ע', 'אבן עזר', 'אהע'] },
  { title: 'חושן משפט', names: ['חושן משפט', 'חו"מ', 'ח"מ', 'חשן משפט', 'חומ'] },
].map((p) => ({ title: p.title, refKey: extractRefKey(p.title), alt: p.title === 'חושן משפט' ? [extractRefKey('חשן משפט')] : [], names: new Set(p.names.map(norm)) }));

/**
 * The Tur part named by the leading location token(s) (normalized keys, e.g. ['אוח', 'א'] or ['אורח', 'חיימ', 'א']):
 * { refKeys, consume } or null. Two-word names are tried first.
 */
function turPartKey(keys) {
  if (!Array.isArray(keys) || !keys.length) return null;
  for (const n of [2, 1]) {
    if (keys.length < n) continue;
    const typed = norm(keys.slice(0, n).join(' '));
    const part = TUR_PARTS.find((p) => p.names.has(typed));
    if (part) return { title: part.title, refKeys: [part.refKey, ...part.alt], consume: n };
  }
  return null;
}

module.exports = {
  isUndividedSimanBook,
  isSoleSeif,
  tocInlineUnits,
  redundantSeifLines,
  soleSeifMarker,
  stripSoleSeif,
  dropSoleSeifNodes,
  turPartKey,
  TUR_PARTS,
};
