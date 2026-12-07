/**
 * Quoting commentary ("פרשנות מצטטת") vs direct commentary ("מפרשים"), shared by the app and scripts/selftest.js.
 * Pure: no database access (shared/commentary.js gathers the facts, this module decides).
 *
 * Otzaria / Sefaria link files carry a `quoting commentary` connection type: a commentary on ANOTHER passage that cites
 * the one being read (reading בראשית לט:ז, רש"י on לז:ב quotes "ותשא אשת אדניו את עיניה"). Until the build kept that
 * type (indexer.KEPT_LINK_TYPES), such rows either never reached the library or arrived typed as plain `commentary`, so
 * the drawer cannot rely on the type alone. The rules, in order:
 *
 *   1. the linked book is the BASE of the paragraph being read (reading a commentary, its source text): never quoting;
 *   2. the link row is explicitly typed quoting (`quoting commentary`): quoting;
 *   3. the linked commentary line has its own aligned unit(s) (`ref_links`, its innermost unit per base book):
 *        - a unit on the book being read whose base range CONTAINS the line -> direct (a chapter-level אונקלוס / פרק לט
 *          unit holds פסוק ז: the false-positive guard);
 *        - a unit on the book being read that does not contain it -> quoting only when its reference labels CONFLICT with
 *          the passage's (פרק לז vs פרק לט, פסוק ב vs פסוק ז, דף / עמוד / סימן / הלכה ...); otherwise direct;
 *        - units on a RELATED book (a commentary of the book being read, or its own base): quoting only on a label conflict;
 *        - units on an unrelated base book only (רש"י על שמות linked from בראשית): quoting;
 *   4. no unit at all:
 *        - a book that is not a commentary (shared/linkCategories.js isCommentaryBook: מדרש, the Talmud quoting a verse,
 *          a halacha / responsa / reference work, another Tanakh book ...): a cross-reference (`reference`), grouped by
 *          its category in the drawer; a row typed `targum` stays a direct translation;
 *        - a commentary on ANOTHER corpus (`sameCorpus` false, linkCategories.sameCorpus) that is not aligned with this
 *          book: quoting (reason 'corpus', Sefaria's rule: a commentary that is not on this book);
 *        - else its toc_path labels vs the passage's, quoting only on a conflict.
 * Positional labels (`שורה N`: the N-th paragraph of an amud, an alignment artifact) and untyped labels never decide.
 */
'use strict';

const { unitLabels, labelsFromRefKey } = require('./refAlign');
const { linkTypeFamily } = require('./linkCategories');

/** Link types that mark a quoting commentary (compared lower-case, trimmed). */
const QUOTING_LINK_TYPES = Object.freeze(['quoting commentary']);
const QUOTING_TYPE_RE = /^quoting(?:[\s_-]*commentary)?$/;

/** The drawer's own type of a quoting entry / group. */
const QUOTING = 'quoting';

/** Hebrew name of the section, the badge and the preference. */
const QUOTING_LABEL = 'פרשנות מצטטת';

/** True for `quoting commentary` (any case / spacing), `quoting`, and the drawer's own `quoting`. */
function isQuotingType(t) {
  return t != null && QUOTING_TYPE_RE.test(String(t).trim().toLowerCase());
}

/** Labels that never decide a conflict: unknown types and positional paragraph numbers. */
const NEUTRAL_TYPES = new Set(['', 'שורה']);

/** Reference labels of a breadcrumb ("פרק לז > פסוק ב" -> [{ type: 'פרק', key: 'לז' }, { type: 'פסוק', key: 'ב' }]). */
function tocLabels(tocPath) {
  if (!tocPath) return [];
  return String(tocPath)
    .split(' > ')
    .map((seg) => seg.trim())
    .filter(Boolean)
    .flatMap((seg) => unitLabels(seg));
}

/** Labels of a ref_key ("פרק לז|פסוק ב"). */
const refKeyLabels = (refKey) => labelsFromRefKey(refKey || '');

/** Concatenation keeping the FIRST label of each type (the more precise source first). */
function mergeLabels(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const l of list || []) {
      if (!l || seen.has(l.type)) continue;
      seen.add(l.type);
      out.push(l);
    }
  }
  return out;
}

/**
 * True when two reference paths name DIFFERENT passages: some type both have (פרק, פסוק, דף, עמוד, סימן, סעיף, הלכה,
 * משנה ...) with different keys. Nothing comparable = no conflict (never a guess).
 */
function labelsConflict(a, b) {
  const mine = new Map();
  for (const l of a || []) if (l && !NEUTRAL_TYPES.has(l.type) && !mine.has(l.type)) mine.set(l.type, l.key);
  if (!mine.size) return false;
  const theirs = new Set();
  for (const l of b || []) {
    if (!l || NEUTRAL_TYPES.has(l.type) || theirs.has(l.type)) continue;
    theirs.add(l.type);
    const k = mine.get(l.type);
    if (k != null && k !== l.key) return true;
  }
  return false;
}

/** "פרק לז · פסוק ב" for labels (untyped labels keep their text). */
function formatLabels(labels) {
  return (labels || [])
    .filter((l) => l && l.key)
    .map((l) => (l.type ? `${l.type} ${l.key}` : l.key))
    .join(' · ');
}

/** The commentary's own location: its unit's ref_key, else its breadcrumb. */
function quoteLocation(refKey, tocPath) {
  const fromKey = formatLabels(refKeyLabels(refKey));
  if (fromKey) return fromKey;
  // Empty headings of older builds leave empty breadcrumb segments (" > פרק ג"): never a leading " · ".
  return tocPath
    ? String(tocPath)
        .split(' > ')
        .map((seg) => seg.trim())
        .filter(Boolean)
        .join(' · ')
    : '';
}

/** Base book named by a commentary title: "רש"י על שמות" -> "שמות" ('' without " על "). */
function baseTitleOf(title) {
  const t = String(title || '').trim();
  const i = t.lastIndexOf(' על ');
  return i > 0 ? t.slice(i + 4).trim() : '';
}

/**
 * Classifies one explicitly linked line (shared/commentary.js planLinkedEntries).
 * @param ref { bookId, linkType, ownUnits?: [{ baseBookId, baseStart, baseEnd, refKey }] (innermost per base book),
 *              tocPath?, isCommentary?, sameCorpus? (false = the linked book is in another corpus) }
 * @param ctx { bookId, line, labels (the passage's reference labels), isOwnBase(id), isRelated(id) }
 * @returns { quoting: boolean, reason: string, refKey?: string, otherBase?: boolean, reference?: true }
 */
function classifyLinkedRef(ref, ctx) {
  const r = ref || {};
  const c = ctx || {};
  const direct = (reason) => ({ quoting: false, reason });
  if (c.isOwnBase && c.isOwnBase(r.bookId)) return direct('source');
  const units = r.ownUnits || [];
  const firstKey = units.length ? units[0].refKey || '' : '';
  if (isQuotingType(r.linkType)) {
    const same = units.find((u) => u.baseBookId === c.bookId);
    return { quoting: true, reason: 'type', refKey: same ? same.refKey || '' : firstKey, otherBase: units.length > 0 && !same };
  }
  const passage = c.labels || [];
  if (units.length) {
    const same = units.filter((u) => u.baseBookId === c.bookId);
    if (same.length) {
      if (same.some((u) => c.line >= u.baseStart && c.line <= u.baseEnd)) return direct('contains');
      return same.every((u) => labelsConflict(refKeyLabels(u.refKey), passage))
        ? { quoting: true, reason: 'passage', refKey: same[0].refKey || '', otherBase: false }
        : direct('same-passage');
    }
    const related = units.filter((u) => c.isRelated && c.isRelated(u.baseBookId));
    if (related.length) {
      return related.every((u) => labelsConflict(refKeyLabels(u.refKey), passage))
        ? { quoting: true, reason: 'passage', refKey: related[0].refKey || '', otherBase: false }
        : direct('related');
    }
    return { quoting: true, reason: 'book', refKey: firstKey, otherBase: true };
  }
  if (!r.isCommentary) {
    // A work of its own: a cross-reference, unless the row says it is a translation.
    return linkTypeFamily(r.linkType) === 'targum' ? direct('targum') : { quoting: false, reason: 'work', reference: true };
  }
  if (r.sameCorpus === false && !(c.isRelated && c.isRelated(r.bookId))) return { quoting: true, reason: 'corpus', refKey: '', otherBase: true };
  return labelsConflict(tocLabels(r.tocPath), passage) ? { quoting: true, reason: 'toc', refKey: '', otherBase: false } : direct('toc');
}

module.exports = {
  QUOTING,
  QUOTING_LABEL,
  QUOTING_LINK_TYPES,
  isQuotingType,
  tocLabels,
  refKeyLabels,
  mergeLabels,
  labelsConflict,
  formatLabels,
  quoteLocation,
  baseTitleOf,
  classifyLinkedRef,
};
