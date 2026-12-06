/**
 * Books linked to a paragraph that are NOT on the device but can be downloaded (the commentary drawer's "available to
 * download" section). Pure: the link rows come from commentary.js (aligned units + explicit links, every holder database),
 * the cloud book index says what exists, `installed` says what is already readable.
 *
 * Link rows of an installed book keep pointing at books that are not installed (the importer keeps them), so a verse of
 * בראשית downloaded alone still knows its רש"י / רמב"ן units: those books are offered here, one tap each, or the
 * top MAIN_COMMENTARIES as "מפרשים עיקריים" in one go.
 */
'use strict';

const commentary = require('./commentary');

/** How many commentaries the quick "הורד מפרשים עיקריים" button brings. */
const MAIN_COMMENTARIES = 3;

/**
 * @param {object} db     router (or adapter)
 * @param {number} bookId book being read
 * @param {number} line   paragraph
 * @param {{ cloud: { get(id: number): any }, installed: { has(id: number): boolean }, rank?: (id: number) => number }} o
 *   rank: smaller = more important (the catalog's commentary order for this book); unranked books come last, by title.
 * @returns {Promise<{ commentaries: { bookId: number, title: string, bytes: number }[], others: { bookId: number, title: string, bytes: number }[], main: number[] }>}
 */
async function findMissingPartners(db, bookId, line, o, opts) {
  const units = await commentary.fetchUnitLinks(db, bookId, line, opts);
  const explicit = await commentary.explicitLinkRows(db, bookId, line);
  const comm = new Set();
  const other = new Set();
  for (const u of units) comm.add(u.otherBookId);
  for (const r of explicit) if (!comm.has(r.book_id)) other.add(r.book_id);
  const entryOf = (id) => {
    if (id === bookId || o.installed.has(id)) return null;
    const e = o.cloud.get(id);
    return e ? { bookId: id, title: e.title, bytes: e.length } : null;
  };
  const rankOf = o.rank || (() => Number.MAX_SAFE_INTEGER);
  const order = (a, b) => rankOf(a.bookId) - rankOf(b.bookId) || a.title.localeCompare(b.title, 'he');
  const commentaries = [...comm].map(entryOf).filter(Boolean).sort(order);
  const others = [...other].map(entryOf).filter(Boolean).sort(order);
  return { commentaries, others, main: commentaries.slice(0, MAIN_COMMENTARIES).map((x) => x.bookId) };
}

module.exports = { MAIN_COMMENTARIES, findMissingPartners };
