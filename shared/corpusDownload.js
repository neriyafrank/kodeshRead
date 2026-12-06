/**
 * "הורדה לפי מאגרים" (library manager): the cloud library grouped into corpora the user can tick and download in one go.
 *
 * Two kinds of groups, both built from the library catalog (the on-demand catalog = books-index.json + pairing):
 *   preset   the canonical base corpora of search (shared/corpora.js: תנ"ך, משנה, בבלי, ירושלמי, משנה תורה, שולחן ערוך):
 *            exactly the base books the search presets select (never a commentary).
 *   shelf    every top-level section of the library (shared/linkCategories.js LINK_CATEGORIES: תנ"ך, משנה, תוספתא, תלמוד,
 *            מדרש, הלכה, שו"ת, קבלה, חסידות, ...): together they cover every cloud book.
 * The commentary level is the tree's (ללא / עיקריים / הכל, shared/bookPack.js expandWithCommentaries):
 *   none = the group's base books; main = + the top commentaries of each (canonical rank); all = + every paired
 *   commentary, and for a shelf also every other book stored in it (its unpaired commentary folders).
 * Pure JS: the self-tests run it over the sample index.
 */
'use strict';

const { CORPORA, resolveCorpusBooks } = require('./corpora');
const { LINK_CATEGORIES, categoryOf } = require('./linkCategories');
const { expandWithCommentaries } = require('./bookPack');

const USER_ID_BASE = 1000000000;
const LEVELS = ['none', 'main', 'all'];

/**
 * The groups of a catalog (`catalog.bookInfos`, `isCommentary`, `commentariesOf`), restricted to the cloud books
 * (`inCloud(id)`, default: every non-personal book). Empty groups are left out.
 * -> [{ id, label, kind: 'preset' | 'shelf', baseIds, shelfIds }]
 */
function corpusGroups(catalog, o) {
  const inCloud = (o && o.inCloud) || (() => true);
  const books = (catalog.bookInfos || []).filter((b) => b.id < USER_ID_BASE && !b.personal && inCloud(b.id));
  const isCommentary = (id) => !!(catalog.isCommentary && catalog.isCommentary(id));
  const out = [];
  for (const c of CORPORA) {
    if (!c.base) continue;
    const ids = resolveCorpusBooks(books, [c.id], { isCommentary });
    if (ids.length) out.push({ id: `preset:${c.id}`, label: c.label, kind: 'preset', baseIds: ids, shelfIds: ids });
  }
  const byShelf = new Map();
  for (const b of books) {
    const cat = categoryOf(b.categoryPath);
    let list = byShelf.get(cat.id);
    if (!list) byShelf.set(cat.id, (list = []));
    list.push(b.id);
  }
  for (const cat of LINK_CATEGORIES) {
    const shelf = byShelf.get(cat.id);
    if (!shelf || !shelf.length) continue;
    const base = shelf.filter((id) => !isCommentary(id));
    out.push({ id: `shelf:${cat.id}`, label: cat.label, kind: 'shelf', baseIds: base, shelfIds: shelf });
  }
  return out;
}

/** App ids a group brings at a commentary level (base books first, no duplicates, only cloud books). */
function groupBookIds(catalog, group, level, o) {
  const inCloud = (o && o.inCloud) || (() => true);
  const lvl = LEVELS.includes(level) ? level : 'main';
  const ids = expandWithCommentaries(catalog, group.baseIds, lvl);
  if (lvl === 'all') {
    const seen = new Set(ids);
    for (const id of group.shelfIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids.filter((id) => id < USER_ID_BASE && inCloud(id));
}

/** Union of the selected groups' ids at a level (selection order, no duplicates). */
function selectionBookIds(catalog, groups, selected, level, o) {
  const want = new Set(selected || []);
  const out = [];
  const seen = new Set();
  for (const g of groups) {
    if (!want.has(g.id)) continue;
    for (const id of groupBookIds(catalog, g, level, o)) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * What the device holds of a set of ids: `total`, `installed`, `missing` (ids), `missingBytes` (compressed slices,
 * from `sizeOf(id)`), and `state`: 'installed' (every book) | 'partial' | 'none' | 'empty' (no book).
 */
function groupStatus(ids, o) {
  const installed = (o && o.installed) || { has: () => false };
  const sizeOf = (o && o.sizeOf) || (() => 0);
  let have = 0;
  let missingBytes = 0;
  const missing = [];
  for (const id of ids) {
    if (installed.has(id)) have++;
    else {
      missing.push(id);
      missingBytes += sizeOf(id) || 0;
    }
  }
  const total = ids.length;
  const state = total === 0 ? 'empty' : have === total ? 'installed' : have > 0 ? 'partial' : 'none';
  return { total, installed: have, missing, missingBytes, state };
}

/** Hebrew status line of a group: "✓ במכשיר (37 ספרים)" / "12 מתוך 37 במכשיר · חסרים 4.2 MB" / "37 ספרים · 12 MB". */
function statusText(st, fmtBytes) {
  const fmt = fmtBytes || ((n) => `${(n / 1048576).toFixed(1)} MB`);
  const books = (n) => (n === 1 ? 'ספר אחד' : `${n.toLocaleString('he-IL')} ספרים`);
  if (st.state === 'empty') return 'אין ספרים';
  if (st.state === 'installed') return `✓ במכשיר (${books(st.total)})`;
  if (st.state === 'partial') return `${st.installed.toLocaleString('he-IL')} מתוך ${books(st.total)} במכשיר · חסרים ${fmt(st.missingBytes)}`;
  return `${books(st.total)} · ${fmt(st.missingBytes)}`;
}

module.exports = { LEVELS, corpusGroups, groupBookIds, selectionBookIds, groupStatus, statusText };
