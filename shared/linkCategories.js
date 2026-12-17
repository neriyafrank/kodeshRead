/**
 * Link types and linked-book categories of the commentary drawer (pure JS, no database access). Shared by the build
 * (shared/indexer.js indexLinks: which Otzaria rows are kept), the drawer (shared/commentary.js, shared/commentaryRank.js,
 * CommentaryPane) and scripts/selftest.js.
 *
 * Grounded in Sivan22/otzaria-library `links/` (5,941 `<Book>_links.json` files, 5,259,783 rows; `Conection Type`):
 *   commentary 3,723,415 · untyped (null) 1,069,964 · ein mishpat / ner mitsvah 127,568 · mesorat hashas 73,228 ·
 *   targum 69,450 · super_commentary 29,502 · related passage 24,768 · quotation_auto 23,814 · quotation_auto_tanakh
 *   22,454 · related 22,042 · midrash 20,356 · ein mishpat 14,600 · sifrei mitzvot 13,684 · quotation 5,742 ·
 *   parshanut 3,924 · none 3,612 · dibur_hamatchil 3,434 · reference 2,918 · mishnah in talmud 2,058 · footnotes 1,810 ·
 *   allusion 1,424 · liturgy 12 · explication 2 · summary 2. There is no `quoting commentary` row at all.
 *
 * The TYPE does not say what the linked book is: `commentary` also joins a verse to בראשית רבה / מדרש שכל טוב (מדרש),
 * אגרות צפון (מחשבת ישראל), באר מים חיים (חסידות), אוצר לעזי רש"י (ספרות עזר) or the טור, and the untyped rows are
 * citations from every genre (חסידות, מוסר, קבלה, שו"ת, the Talmud quoting a verse ...). So the drawer decides by the
 * linked BOOK, as Sefaria's connections panel does: a commentary on the book being read (מפרשים), a commentary on another
 * work / passage (פרשנות מצטטת, shared/quotingCommentary.js), or a work of its own, grouped by its category (תנ"ך, משנה,
 * תלמוד, מדרש, הלכה, שו"ת, ... מילונים וספרי יעץ). The type only marks translations (targum) and explicit quoting
 * commentary. This works on every published library (link_type commentary / targum / NULL) and on future builds.
 *
 * Commentaries are recognised by what the library itself says (no guessing by name similarity):
 *  - aligned as a commentary (`ref_links`, shared/pairing.js), or
 *  - a "X על Y" title, a translation title (תרגום / אונקלוס / תפסיר), or
 *  - Otzaria's commentary shelves (shared/bookRoles.js commentaryContext): a `מפרשים` / `תרגומים` folder anywhere
 *    (הלכה/שולחן ערוך/מפרשים/משנה ברורה, הלכה/משנה תורה/מפרשים/כסף משנה), or the era folders ראשונים / אחרונים /
 *    מחברי זמננו of the scripture corpora (תנך/ראשונים/חזקוני, תנך/אחרונים/שפתי חכמים, תלמוד בבלי/ראשונים/...).
 *    A halacha / machshava book in an era folder (הלכה/אחרונים/חפץ חיים) is a work of its own.
 * A commentary counts as a direct commentator (מפרשים) only inside the corpus of the book being read (same top folder,
 * under הלכה the same work: the nosei kelim of שולחן ערוך / משנה תורה, the Torah commentators of בראשית); a commentary
 * on another work quotes this passage (Sefaria's "Quoting Commentary": a commentary that is not on this book).
 */
'use strict';

const { aliasKey } = require('./hebrew');
const pairing = require('./pairing');

// ---------------------------------------------------------------------------
// Link types
// ---------------------------------------------------------------------------

/**
 * Every connection type of Otzaria's links/ folder (lower-case), by family:
 *   commentary  a commentary on the linked text (super_commentary = the nosei kelim of שולחן ערוך: מחצית השקל, פרי מגדים;
 *               footnotes = הערות על שו"ת ...; parshanut = משך חכמה on the Tanakh);
 *   targum      a translation;
 *   quoting     a commentary on another passage citing this one (Sefaria's type; none in the current data);
 *   reference   a cross-reference between works (מסורת הש"ס, עין משפט / נר מצוה, ספרי מצוות, a midrash on a verse,
 *               a quotation, a related / parallel passage, the Mishnah inside the Talmud ...).
 */
const LINK_TYPE_FAMILIES = Object.freeze({
  commentary: 'commentary',
  super_commentary: 'commentary',
  footnotes: 'commentary',
  // Otzaria/otzaria-library's own link files (KSK, Dicta, Torat Emet ...): a book line -> the line of its source text
  // (השלמה על עבודה זרה -> עבודה זרה, a commentary -> its base). ~90% of those rows.
  source: 'commentary',
  parshanut: 'commentary',
  targum: 'targum',
  'quoting commentary': 'quoting',
  'ein mishpat / ner mitsvah': 'reference',
  'mesorat hashas': 'reference',
  'related passage': 'reference',
  quotation_auto: 'reference',
  quotation_auto_tanakh: 'reference',
  related: 'reference',
  midrash: 'reference',
  'ein mishpat': 'reference',
  'sifrei mitzvot': 'reference',
  quotation: 'reference',
  dibur_hamatchil: 'reference',
  reference: 'reference',
  'mishnah in talmud': 'reference',
  allusion: 'reference',
  liturgy: 'reference',
  explication: 'reference',
  summary: 'reference',
});

/** Values that mean "no type" (Otzaria writes `null`, and 3,612 rows say `none`). */
const UNTYPED = new Set(['', 'none', 'null', 'undefined']);

/** Normalized link type: lower-case, trimmed, single spaces; '' for an untyped row. */
function normalizeLinkType(t) {
  if (t == null) return '';
  const s = String(t).trim().toLowerCase().replace(/\s+/g, ' ');
  return UNTYPED.has(s) ? '' : s;
}

/** 'commentary' | 'targum' | 'quoting' | 'reference' of a type, '' for an untyped row, null for an unknown type. */
function linkTypeFamily(t) {
  const s = normalizeLinkType(t);
  if (!s) return '';
  if (LINK_TYPE_FAMILIES[s]) return LINK_TYPE_FAMILIES[s];
  if (/^quoting(?:[\s_-]*commentary)?$/.test(s)) return 'quoting';
  return null;
}

/** Preference when one pair of lines is typed several ways (the build keeps one row): a direct commentary first. */
const FAMILY_RANK = Object.freeze({ commentary: 0, targum: 1, quoting: 2, reference: 3, '': 4 });

/** Rank of a type for that choice (untyped / unknown last). */
function linkTypeRank(t) {
  const f = linkTypeFamily(t);
  return f != null && FAMILY_RANK[f] !== undefined ? FAMILY_RANK[f] : 5;
}

/** Types the build keeps (every family; untyped rows are kept too, unknown types are skipped and counted). */
const KEPT_LINK_TYPES = Object.freeze(Object.keys(LINK_TYPE_FAMILIES));

// ---------------------------------------------------------------------------
// Book categories (the drawer's cross-reference sections)
// ---------------------------------------------------------------------------

/**
 * Sefaria-style categories, in display order, with the top-level Otzaria folders that hold them. Otzaria's own folders
 * already use Sefaria's Hebrew names (מחשבת ישראל, ספרי מוסר, סדר התפילה); `תלמוד בבלי` / `תלמוד ירושלמי` are
 * Sefaria's תלמוד, `ספרות עזר` its מילונים וספרי יעץ. Any other folder (a personal import, לימוד יומי) = ספרים נוספים.
 */
const LINK_CATEGORIES = Object.freeze(
  [
    ['tanach', 'תנ"ך', ['תנך', 'מקרא']],
    ['mishna', 'משנה', ['משנה']],
    ['tosefta', 'תוספתא', ['תוספתא']],
    ['talmud', 'תלמוד', ['תלמוד בבלי', 'תלמוד ירושלמי', 'בבלי', 'ירושלמי', 'תלמוד']],
    ['midrash', 'מדרש', ['מדרש']],
    ['halacha', 'הלכה', ['הלכה']],
    ['responsa', 'שו"ת', ['שות']],
    ['kabbalah', 'קבלה', ['קבלה']],
    ['chasidut', 'חסידות', ['חסידות']],
    ['thought', 'מחשבת ישראל', ['מחשבת ישראל', 'מחשבה']],
    ['musar', 'ספרי מוסר', ['ספרי מוסר', 'מוסר']],
    ['liturgy', 'סדר התפילה', ['סדר התפילה', 'תפילה']],
    ['dictionaries', 'מילונים וספרי יעץ', ['ספרות עזר', 'מילונים וספרי יעץ', 'מילונים']],
    ['other', 'ספרים נוספים', []],
  ].map(([id, label, roots], order) => Object.freeze({ id, label, order, roots: Object.freeze(roots) })),
);
const OTHER = LINK_CATEGORIES[LINK_CATEGORIES.length - 1];
const BY_ID = new Map(LINK_CATEGORIES.map((c) => [c.id, c]));
const BY_ROOT = new Map();
for (const c of LINK_CATEGORIES) for (const r of c.roots) BY_ROOT.set(aliasKey(r), c);

/** Folders above the library tree in imported / source paths ("אוצריא/תנך/..."). */
const WRAPPERS = new Set(['אוצריא', 'otzaria', 'otzaria-library', 'library', 'books', 'raw_library', 'full', 'sample'].map((w) => aliasKey(w)));

/** Normalized top-level folder of a category path (wrapper folders skipped): "תנך/ראשונים/חזקוני" -> "תנכ". */
function rootOf(categoryPath) {
  const dirs = String(categoryPath || '').replace(/\\/g, '/').split('/').map((d) => aliasKey(d)).filter(Boolean);
  let i = 0;
  while (i < dirs.length - 1 && WRAPPERS.has(dirs[i])) i++;
  return dirs[i] || '';
}

/** Category of a book by its folder: { id, label, order }. */
function categoryOf(categoryPath) {
  return BY_ROOT.get(rootOf(categoryPath)) || OTHER;
}

/** Category by id (unknown ids = ספרים נוספים). */
function categoryById(id) {
  return BY_ID.get(id) || OTHER;
}

/** Top-level folders whose sub-folders are separate works with their own nosei kelim (הלכה/משנה תורה, הלכה/שולחן ערוך, הלכה/טור). */
const SPLIT_ROOTS = new Set(['הלכה'].map((r) => aliasKey(r)));

/**
 * Corpus of a book by its folder: the top-level folder ("תנך", "תלמוד בבלי", "משנה"), and under הלכה the work's own
 * folder ("הלכה/שולחן ערוך": משנה ברורה / ט"ז live in הלכה/שולחן ערוך/מפרשים, כסף משנה in הלכה/משנה תורה/מפרשים,
 * בית יוסף in הלכה/טור/מפרשים).
 */
function corpusOf(categoryPath) {
  const dirs = String(categoryPath || '').replace(/\\/g, '/').split('/').map((d) => aliasKey(d)).filter(Boolean);
  let i = 0;
  while (i < dirs.length - 1 && WRAPPERS.has(dirs[i])) i++;
  if (!dirs[i]) return '';
  return SPLIT_ROOTS.has(dirs[i]) && dirs[i + 1] ? dirs[i] + '/' + dirs[i + 1] : dirs[i];
}

/** Both books live in the same corpus (corpusOf): the only place a commentary is a direct commentator. */
function sameCorpus(pathA, pathB) {
  const a = corpusOf(pathA);
  return !!a && a === corpusOf(pathB);
}

// ---------------------------------------------------------------------------
// Commentary books
// ---------------------------------------------------------------------------

const TARGUM_TITLE_RE = /^(?:תרגום|אונקלוס|תפסיר)(?:\s|$)/;
const shelfMemo = new Map();

/** On one of Otzaria's commentary shelves (shared/bookRoles.js commentaryContext; see the file header). */
function isCommentaryShelf(categoryPath) {
  const k = String(categoryPath || '');
  let v = shelfMemo.get(k);
  if (v === undefined) {
    // Lazy: bookRoles -> parallelWorks -> sources -> indexer, which itself requires this module.
    const { commentaryContext } = require('./bookRoles');
    v = !!k && commentaryContext(pairing.placeOf(k.replace(/\\/g, '/')));
    if (shelfMemo.size > 4000) shelfMemo.clear();
    shelfMemo.set(k, v);
  }
  return v;
}

/**
 * Is the linked book a commentary / translation of SOME work? `{ title, categoryPath, aligned }` (aligned = it has
 * `ref_links` rows as a commentary).
 */
function isCommentaryBook(book) {
  const b = book || {};
  if (b.aligned) return true;
  const t = String(b.title || '').trim();
  if (pairing.isCommentaryTitle(t) || TARGUM_TITLE_RE.test(t)) return true;
  return isCommentaryShelf(b.categoryPath);
}

/** The drawer's cross-reference info of a linked book: { category, label } (shared/commentary.js entries). */
function referenceOf(categoryPath) {
  const c = categoryOf(categoryPath);
  return { category: c.id, label: c.label };
}

module.exports = {
  LINK_TYPE_FAMILIES,
  KEPT_LINK_TYPES,
  normalizeLinkType,
  linkTypeFamily,
  linkTypeRank,
  LINK_CATEGORIES,
  rootOf,
  corpusOf,
  categoryOf,
  categoryById,
  sameCorpus,
  isCommentaryShelf,
  isCommentaryBook,
  referenceOf,
};
