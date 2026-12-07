/**
 * Empty TOC headings (Otzaria `<h2></h2>` lines, e.g. extraBooks' אורות התשובה): a heading whose title is empty or
 * whitespace / bidi marks only is NOT a TOC entry. Its sub-headings are promoted to its place (its parent, its level) and
 * the empty row is dropped. Applied at query time to the rows of existing databases (no rebuild) and mirrored by the
 * build (shared/indexer.js createBookParser never writes such a row).
 *
 *   isBlankTitle(title)          empty / whitespace / bidi marks only
 *   normalizeTocNodes(nodes)     flat toc_nodes rows -> rows without empty headings, children promoted (parent_id + level,
 *                                descendants shifted by the same amount), document order kept, start lines untouched
 *   sqlBlank(column)             the same test in SQL (counts / probes over toc_nodes)
 *   tocCrumbs(tocPath)           "פרק א > פסוק ב" -> ['פרק א', 'פסוק ב'] (empty segments of older builds dropped)
 *   formatCrumbs(tocPath, sep)   the crumbs joined by `sep` (default ' › '): never a leading / doubled separator
 */
'use strict';

const BLANK_RE = /[\s​-‏‪-‮⁦-⁩﻿]+/g;

/** Empty, whitespace-only or bidi-marks-only title. */
const isBlankTitle = (t) => !String(t == null ? '' : t).replace(BLANK_RE, '');

const normalized = new WeakSet(); // arrays this module returned (idempotent fast path)

/**
 * Rows without empty headings. A kept row's new level: a root keeps its level; a child of a kept row keeps its distance
 * to it; a child of an empty row takes the empty row's (new) level. Chained empty rows collapse the same way, a leaf empty
 * row simply goes. Returns the input array itself when it has no empty heading.
 * @template {{ id: number, parent_id: number|null, level: number, title: string, start_line: number }} T
 * @param {T[]} nodes
 * @returns {T[]}
 */
function normalizeTocNodes(nodes) {
  const list = nodes || [];
  if (normalized.has(list) || !list.some((n) => n && isBlankTitle(n.title))) return list;
  const order = list.slice().sort((a, b) => a.start_line - b.start_line || a.level - b.level || a.id - b.id);
  const ids = new Set(order.map((n) => n.id));
  const kids = new Map();
  for (const n of order) {
    const p = n.parent_id != null && ids.has(n.parent_id) && n.parent_id !== n.id ? n.parent_id : null;
    const l = kids.get(p) || [];
    l.push(n);
    kids.set(p, l);
  }
  const out = new Map(); // id -> normalized copy
  const seen = new Set();
  // `target(n)` = the level n takes; `parent` = its nearest kept ancestor's id.
  const walk = (parentKey, parent, targetOf) => {
    for (const n of kids.get(parentKey) || []) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      const level = targetOf(n);
      if (isBlankTitle(n.title)) {
        walk(n.id, parent, () => level);
      } else {
        out.set(n.id, Object.assign({}, n, { parent_id: parent, level }));
        walk(n.id, n.id, (c) => level + Math.max(1, c.level - n.level));
      }
    }
  };
  walk(null, null, (n) => n.level);
  const res = order.filter((n) => out.has(n.id)).map((n) => out.get(n.id));
  normalized.add(res);
  return res;
}

/** SQL twin of isBlankTitle for a column (`trim` of whitespace / bidi marks leaves nothing). */
const SQL_BLANK_CHARS = 'char(32, 9, 10, 13, 160, 8203, 8204, 8205, 8206, 8207, 8234, 8235, 8236, 8237, 8238, 8294, 8295, 8296, 8297, 65279)';
const sqlBlank = (col) => `trim(coalesce(${col}, ''), ${SQL_BLANK_CHARS}) = ''`;

/** Breadcrumb segments of a paragraph's toc_path, empty ones dropped. */
function tocCrumbs(tocPath) {
  if (!tocPath) return [];
  return String(tocPath)
    .split('>')
    .map((s) => s.trim())
    .filter((s) => !isBlankTitle(s));
}

/** "פרק א › פסוק ב" (or another separator). */
const formatCrumbs = (tocPath, sep) => tocCrumbs(tocPath).join(sep == null ? ' › ' : sep);

module.exports = { isBlankTitle, sqlBlank, normalizeTocNodes, tocCrumbs, formatCrumbs };
