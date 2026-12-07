/**
 * "הורדה לפי מאגרים" (library manager): the cloud library as ONE list of corpora the user can tick and download in one go.
 *
 * The list never overlaps: every cloud book belongs to exactly one corpus (a "leaf"), by its folder:
 *   - every top-level section of the library (shared/linkCategories.js LINK_CATEGORIES: תנ"ך, משנה, תוספתא, מדרש, שו"ת, קבלה,
 *     חסידות, ...) is one corpus;
 *   - תלמוד is two corpora, by its top folder: תלמוד בבלי | תלמוד ירושלמי;
 *   - הלכה is a parent row over its works (corpusOf: הלכה/<work>): משנה תורה | שולחן ערוך | טור | שאר ספרי הלכה. Ticking the
 *     parent ticks all of them (the selection is always a set of leaves).
 * The commentary level is the tree's (ללא / עיקריים / הכל, shared/bookPack.js expandWithCommentaries):
 *   none = the corpus's base books; main = + the top commentaries of each (canonical rank); all = + every paired commentary
 *   (wherever it is stored) and every other book stored in the corpus (its commentary folders).
 * Pure JS: the self-tests run it over the sample index and the full library map.
 */
'use strict';

const { aliasKey } = require('./hebrew');
const { LINK_CATEGORIES, categoryOf, rootOf, corpusOf } = require('./linkCategories');
const { expandWithCommentaries } = require('./bookPack');

const USER_ID_BASE = 1000000000;
const LEVELS = ['none', 'main', 'all'];
const K = (s) => aliasKey(s);

/** Sub-corpora of the הלכה section, by the work folder under it; anything else = שאר ספרי הלכה. */
const HALACHA_WORKS = [
  ['rambam', 'משנה תורה', ['משנה תורה', 'רמבם']],
  ['shulchan-aruch', 'שולחן ערוך', ['שולחן ערוך']],
  ['tur', 'טור', ['טור', 'ארבעה טורים']],
].map(([id, label, dirs]) => ({ id, label, dirs: new Set(dirs.map(K)) }));
const HALACHA_OTHER = { id: 'halacha-other', label: 'שאר ספרי הלכה' };
const YERUSHALMI_ROOTS = new Set(['תלמוד ירושלמי', 'ירושלמי'].map(K));

/** The rows in display order: leaves `{ id, label }` and the הלכה parent `{ id, label, children: [leaf ids] }`. */
const ROWS = (() => {
  const out = [];
  for (const c of LINK_CATEGORIES) {
    if (c.id === 'talmud') {
      out.push({ id: 'bavli', label: 'תלמוד בבלי' }, { id: 'yerushalmi', label: 'תלמוד ירושלמי' });
    } else if (c.id === 'halacha') {
      const kids = [...HALACHA_WORKS, HALACHA_OTHER].map((w) => ({ id: w.id, label: w.label, parent: 'halacha' }));
      out.push({ id: 'halacha', label: 'הלכה', children: kids.map((k) => k.id) }, ...kids);
    } else out.push({ id: c.id, label: c.label });
  }
  return out;
})();

/** The one corpus (leaf id) a book belongs to, by its folder. */
function leafOf(categoryPath) {
  const cat = categoryOf(categoryPath);
  if (cat.id === 'talmud') return YERUSHALMI_ROOTS.has(rootOf(categoryPath)) ? 'yerushalmi' : 'bavli';
  if (cat.id === 'halacha') {
    const work = String(corpusOf(categoryPath) || '').split('/')[1] || '';
    const hit = HALACHA_WORKS.find((w) => w.dirs.has(work));
    return hit ? hit.id : HALACHA_OTHER.id;
  }
  return cat.id;
}

/**
 * The rows of a catalog (`catalog.bookInfos`, `isCommentary`, `commentariesOf`), restricted to the cloud books (`inCloud(id)`,
 * default: every non-personal book). Empty corpora (and a parent without corpora) are left out.
 * -> [{ id, label, parent?, children?, baseIds, shelfIds }]   (a parent's ids = the union of its children's)
 */
function corpusGroups(catalog, o) {
  const inCloud = (o && o.inCloud) || (() => true);
  const isCommentary = (id) => !!(catalog.isCommentary && catalog.isCommentary(id));
  const shelf = new Map();
  for (const b of catalog.bookInfos || []) {
    if (b.id >= USER_ID_BASE || b.personal || !inCloud(b.id)) continue;
    const leaf = leafOf(b.categoryPath);
    let list = shelf.get(leaf);
    if (!list) shelf.set(leaf, (list = []));
    list.push(b.id);
  }
  const leaves = new Map();
  for (const r of ROWS) {
    if (r.children) continue;
    const ids = shelf.get(r.id);
    if (ids && ids.length) leaves.set(r.id, { ...r, baseIds: ids.filter((id) => !isCommentary(id)), shelfIds: ids });
  }
  const out = [];
  for (const r of ROWS) {
    if (!r.children) {
      if (leaves.has(r.id)) out.push(leaves.get(r.id));
      continue;
    }
    const kids = r.children.filter((id) => leaves.has(id));
    if (!kids.length) continue;
    out.push({ id: r.id, label: r.label, children: kids, baseIds: kids.flatMap((id) => leaves.get(id).baseIds), shelfIds: kids.flatMap((id) => leaves.get(id).shelfIds) });
  }
  return out;
}

/** App ids a row brings at a commentary level (base books first, no duplicates, only cloud books). */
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

/** Union of the selected corpora's ids at a level (`selected` = leaf ids; a parent id selects its children). */
function selectionBookIds(catalog, groups, selected, level, o) {
  const want = new Set(selected || []);
  const out = [];
  const seen = new Set();
  for (const g of groups) {
    if (g.children || !want.has(g.id)) continue;
    for (const id of groupBookIds(catalog, g, level, o)) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Leaf ids of a row (a parent = its children, a leaf = itself). */
const leafIds = (group) => (group.children ? group.children.slice() : [group.id]);

/** Next selection after tapping a row: a leaf toggles; a parent selects all its children, or clears them when all are. */
function toggleSelection(selected, group) {
  const cur = new Set(selected || []);
  const ids = leafIds(group);
  const all = ids.every((id) => cur.has(id));
  for (const id of ids) {
    if (all) cur.delete(id);
    else cur.add(id);
  }
  return [...cur];
}

/** 'on' | 'some' | 'off' for a row's checkbox. */
function checkState(selected, group) {
  const cur = new Set(selected || []);
  const ids = leafIds(group);
  const n = ids.filter((id) => cur.has(id)).length;
  return n === 0 ? 'off' : n === ids.length ? 'on' : 'some';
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

/** Hebrew status line of a row: "✓ במכשיר (37 ספרים)" / "12 מתוך 37 ספרים במכשיר · חסרים 4.2 MB" / "37 ספרים · 12 MB". */
function statusText(st, fmtBytes) {
  const fmt = fmtBytes || ((n) => `${(n / 1048576).toFixed(1)} MB`);
  const books = (n) => (n === 1 ? 'ספר אחד' : `${n.toLocaleString('he-IL')} ספרים`);
  if (st.state === 'empty') return 'אין ספרים';
  if (st.state === 'installed') return `✓ במכשיר (${books(st.total)})`;
  if (st.state === 'partial') return `${st.installed.toLocaleString('he-IL')} מתוך ${books(st.total)} במכשיר · חסרים ${fmt(st.missingBytes)}`;
  return `${books(st.total)} · ${fmt(st.missingBytes)}`;
}

module.exports = { LEVELS, ROWS, leafOf, corpusGroups, groupBookIds, selectionBookIds, toggleSelection, checkState, groupStatus, statusText };
