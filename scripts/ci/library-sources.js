#!/usr/bin/env node
/**
 * The library's text sources (.github/workflows/build-library.yml, scripts/ci/fetch-library-sources.sh):
 *
 *   Otzaria/otzaria-library   Otzaria's book collections, one folder per source: `<Source>/ספרים/אוצריא/<category>/...`
 *                             + `<Source>/links/*_links.json` (Dicta: `DictaToOtzaria/ערוך/...`). Which folders Otzaria
 *                             ships, and in which order (a later one replaces an earlier one's file at the same path), is
 *                             read from the repository itself: BOOK_ROOTS of manual_links_packaging.py + the `links_roots`
 *                             of manual_links_sync.json. Its own release zip is NOT used: it merges every folder, the
 *                             excluded ones included, into one `אוצריא/`.
 *   Otzaria/SefariaExport     the Sefaria books (Tanakh, Mishnah, Talmud, Rambam, Shulchan Aruch and their commentaries):
 *                             a raw Sefaria export converted to Otzaria `.txt` by Otzaria's own converter
 *                             (otzaria-library `sefariaToOtzaria/סקריפטים/from_export`), placed in the slot of
 *                             `sefariaToOtzaria/sefaria_export/ספרים/אוצריא` of BOOK_ROOTS.
 *   ExtraBooks (optional)     `extraBooks/אוצריא/...` of Sivan22/otzaria-library + their `links/<book>_links.json`, only
 *                             with the workflow's include_extrabooks checkbox.
 *
 * config/excluded_folders.txt (shared/excludedFolders.js) applies everywhere: a folder with one of those names, at any
 * depth, case-insensitive, is never checked out (the sparse checkout lists exactly the allowed files), never merged,
 * never indexed (build-db.js), and `audit` fails the build when a book from one of them reaches the database.
 *
 *   node scripts/ci/library-sources.js plan  --repo=<otzaria-library clone> --excluded=<file> --out=<plan.json> --patterns=<file>
 *   node scripts/ci/library-sources.js plan-extra --repo=<Sivan22 clone> --excluded=<file> --out=<plan.json> --patterns=<file>
 *   node scripts/ci/library-sources.js merge --plan=<plan.json> --repo=<clone> --sefaria=<converted dir> [--extra-plan= --extra-repo=]
 *                                            --excluded=<file> --dest=<dir> --report=<library-sources.json>
 *   node scripts/ci/library-sources.js audit --db=<full_library.db> --report=<library-sources.json> --excluded=<file>
 *                                            --include-extra=<0|1> [--summary=<markdown file>]
 *
 * Git is only run by `plan` / `plan-extra` (ls-tree / show on a blob-less, no-checkout clone: names only, no book
 * content). Every path is relative, `/`-separated.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadExcluded, excludedMatcher } = require('../../shared/excludedFolders');

const BOOKS_DIR = 'אוצריא';
const SEFARIA_SLOT = 'sefariaToOtzaria/sefaria_export/ספרים/אוצריא';
const SEFARIA_SOURCE = 'SefariaExport';
const EXTRA_SOURCE = 'ExtraBooks';
const CONVERTER_DIR = 'sefariaToOtzaria/סקריפטים';
/** Sefaria's converter files the Talmud under תלמוד/בבלי and תלמוד/ירושלמי; every other source and the app use these. */
const FOLDER_RENAMES = [
  ['תלמוד/בבלי', 'תלמוד בבלי'],
  ['תלמוד/ירושלמי', 'תלמוד ירושלמי'],
];

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers (self-tested)
// ---------------------------------------------------------------------------------------------------------------------

/** BOOK_ROOTS of Otzaria's manual_links_packaging.py (the folders its release ships, in order). Throws when absent. */
function parseBookRoots(py) {
  const m = /^BOOK_ROOTS\s*=\s*\(([\s\S]*?)^\)/m.exec(String(py));
  if (!m) throw new Error('BOOK_ROOTS not found in manual_links_packaging.py: the Otzaria repository layout changed');
  const roots = [...m[1].matchAll(/^\s*(["'])(.+?)\1\s*,?\s*$/gm)].map((x) => x[2].replace(/\/+$/, ''));
  if (!roots.length) throw new Error('BOOK_ROOTS of manual_links_packaging.py is empty');
  return roots;
}

/** The links folders manual_links_sync.json marks `present`. */
function parseLinksRoots(json) {
  const cfg = typeof json === 'string' ? JSON.parse(json) : json;
  if (!cfg || !Array.isArray(cfg.links_roots)) throw new Error('manual_links_sync.json has no links_roots');
  return cfg.links_roots.filter((r) => r && r.expected_state === 'present').map((r) => String(r.path).replace(/\/+$/, ''));
}

/** The source folder a root belongs to: its first segment (`DictaToOtzaria/ערוך/ספרים/אוצריא` -> DictaToOtzaria). */
const sourceOf = (root) => String(root).split('/')[0];

/** `x` with Sefaria's Talmud folders renamed (`תלמוד/בבלי/...` -> `תלמוד בבלי/...`). */
function renameFolders(rel) {
  for (const [from, to] of FOLDER_RENAMES) if (rel === from || rel.startsWith(from + '/')) return to + rel.slice(from.length);
  return rel;
}

/** A path as a git non-cone sparse-checkout pattern that matches exactly that path (leading `/`, specials escaped). */
function sparsePattern(p) {
  return '/' + String(p).replace(/[\\*?[\]!#]/g, (c) => '\\' + c).replace(/ $/, '\\ ');
}

/**
 * The download plan of an otzaria-library tree listing: per BOOK_ROOTS / links root, the allowed files (only `.txt`
 * books / `.json` links) and how many were left out because of an excluded folder (the whole root, or a folder inside).
 */
function planLibrary({ files, bookRoots, linksRoots, excluded }) {
  const all = files.map((f) => String(f));
  const under = (root, ext) => {
    const pre = root + '/';
    return all.filter((f) => f.startsWith(pre) && f.toLowerCase().endsWith(ext)).map((f) => f.slice(pre.length));
  };
  const entry = (root, kind) => {
    const ext = kind === 'books' ? '.txt' : '.json';
    const rels = under(root, ext);
    const rootHit = excluded.path(root);
    if (rootHit) return { root, source: sourceOf(root), kind, excluded: rootHit, files: [], excludedFiles: rels.length, excludedInside: {} };
    const keep = [];
    const inside = {};
    for (const rel of rels) {
      const hit = excluded.path(path.posix.dirname(rel));
      if (hit) inside[hit] = (inside[hit] || 0) + 1;
      else keep.push(rel);
    }
    return { root, source: sourceOf(root), kind, excluded: null, files: keep, excludedFiles: 0, excludedInside: inside };
  };
  const roots = [];
  let sefariaSlot = -1;
  for (const r of bookRoots) {
    if (r === SEFARIA_SLOT) sefariaSlot = roots.length;
    if (r.startsWith('sefariaToOtzaria/')) continue; // converted from Otzaria/SefariaExport instead (not committed)
    roots.push(entry(r, 'books'));
  }
  if (sefariaSlot < 0) throw new Error(`${SEFARIA_SLOT} is not in BOOK_ROOTS: the Otzaria packaging changed`);
  const links = linksRoots.filter((r) => !r.startsWith('sefariaToOtzaria/')).map((r) => entry(r, 'links'));
  const converter = all.filter((f) => f.startsWith(CONVERTER_DIR + '/'));
  if (!converter.some((f) => f.endsWith('/from_export/export.py'))) throw new Error(`${CONVERTER_DIR}/from_export/export.py is missing: Otzaria's Sefaria converter moved`);
  const allowedBooks = roots.reduce((n, r) => n + r.files.length, 0);
  if (!allowedBooks) throw new Error('no allowed .txt book in any BOOK_ROOTS folder');
  return { kind: 'otzaria-library', roots, links, sefariaSlot, converter, excludedNames: excluded.names };
}

/** The ExtraBooks plan of a Sivan22/otzaria-library listing: `extraBooks/אוצריא/**.txt` + the `links/<title>_links.json` of those books. */
function planExtra({ files, excluded }) {
  const root = `extraBooks/${BOOKS_DIR}`;
  const books = files.filter((f) => f.startsWith(root + '/') && f.toLowerCase().endsWith('.txt')).map((f) => f.slice(root.length + 1));
  const inside = {};
  const keep = [];
  for (const rel of books) {
    const hit = excluded.path(path.posix.dirname(rel));
    if (hit) inside[hit] = (inside[hit] || 0) + 1;
    else keep.push(rel);
  }
  if (!keep.length) throw new Error(`no book under ${root} of the ExtraBooks repository`);
  const titles = new Set(keep.map((rel) => path.posix.basename(rel, '.txt')));
  const linkFiles = files.filter((f) => /^links\/[^/]+_links\.json$/.test(f) && titles.has(path.posix.basename(f).replace(/_links\.json$/, ''))).map((f) => f.slice('links/'.length));
  return {
    kind: 'extrabooks',
    roots: [{ root, source: EXTRA_SOURCE, kind: 'books', excluded: null, files: keep, excludedFiles: 0, excludedInside: inside }],
    links: [{ root: 'links', source: EXTRA_SOURCE, kind: 'links', excluded: null, files: linkFiles, excludedFiles: 0, excludedInside: {} }],
    excludedNames: excluded.names,
  };
}

/** Every repository path a plan checks out (books, links, converter). */
function planPaths(plan) {
  const out = [];
  for (const r of [...plan.roots, ...plan.links]) for (const rel of r.files) out.push(`${r.root}/${rel}`);
  for (const f of plan.converter || []) out.push(f);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Merge: the sources -> <dest>/אוצריא + <dest>/links (+ <dest>/extraBooks/אוצריא), with provenance
// ---------------------------------------------------------------------------------------------------------------------

function walkFiles(dir, ext, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, ext, base, out);
    else if (e.isFile() && e.name.toLowerCase().endsWith(ext)) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

/** Moves a file (keep = hard link, else copy: the source folder stays intact, e.g. a converted Sefaria folder given as input). */
function moveFile(from, to, keep) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (fs.existsSync(to)) fs.rmSync(to);
  if (keep) {
    try {
      fs.linkSync(from, to);
    } catch {
      fs.copyFileSync(from, to);
    }
    return;
  }
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(from, to);
    fs.rmSync(from);
  }
}

/**
 * Merges the planned sources into `dest`. Books: BOOK_ROOTS order, the Sefaria books in their slot, a later source
 * REPLACES an earlier one's file at the same path (Otzaria's own packaging rule). Links: same order, one folder.
 * ExtraBooks: `<dest>/extraBooks/אוצריא` (build-db.js overlays it), except a path the main tree already holds (the main copy
 * wins, counted as `shadowed`); their links only where none exists.
 * Returns the report (written by the CLI): counts per source and excluded folder + provenance of every book.
 */
function mergeSources({ plan, repo, sefariaDir, sefariaTag, keepSefaria, extraPlan, extraRepo, excluded, dest }) {
  const booksOut = path.join(dest, BOOKS_DIR);
  const linksOut = path.join(dest, 'links');
  const provenance = {};
  const sources = new Map();
  const excludedCount = Object.fromEntries(excluded.names.map((n) => [n, { books: 0, links: 0 }]));
  const stat = (source) => {
    if (!sources.has(source)) sources.set(source, { source, books: 0, links: 0, replaced: 0, excludedBooks: 0, excludedLinks: 0 });
    return sources.get(source);
  };
  const exclude = (name, kind, n) => {
    if (!n) return;
    excludedCount[name] = excludedCount[name] || { books: 0, links: 0 };
    excludedCount[name][kind] += n;
  };
  const sefaria = sefariaDir ? { books: walkFiles(path.join(sefariaDir, BOOKS_DIR), '.txt'), links: walkFiles(path.join(sefariaDir, 'links'), '.json') } : null;
  const renamed = { books: 0 };

  const keepOf = (source) => source === SEFARIA_SOURCE && Boolean(keepSefaria);
  const addBook = (source, fromAbs, rel) => {
    const hit = excluded.path(path.posix.dirname(rel));
    if (hit) {
      exclude(hit, 'books', 1);
      stat(source).excludedBooks++;
      return;
    }
    const prev = provenance[rel];
    if (prev) stat(prev).books--, stat(prev).replaced++;
    moveFile(fromAbs, path.join(booksOut, rel), keepOf(source));
    provenance[rel] = source;
    stat(source).books++;
  };
  const addLink = (source, fromAbs, name, keepExisting) => {
    const to = path.join(linksOut, name);
    if (keepExisting && fs.existsSync(to)) return;
    moveFile(fromAbs, to, keepOf(source));
    stat(source).links++;
  };

  // Book roots in BOOK_ROOTS order, the Sefaria books in their slot.
  const rootsInOrder = plan.roots.slice();
  rootsInOrder.splice(plan.sefariaSlot, 0, { sefaria: true });
  for (const r of rootsInOrder) {
    if (r.sefaria) {
      if (!sefaria) continue;
      stat(SEFARIA_SOURCE);
      for (const rel of sefaria.books) {
        const to = renameFolders(rel);
        if (to !== rel) renamed.books++;
        addBook(SEFARIA_SOURCE, path.join(sefariaDir, BOOKS_DIR, rel), to);
      }
      continue;
    }
    const s = stat(r.source);
    if (r.excluded) {
      exclude(r.excluded, 'books', r.excludedFiles);
      s.excludedBooks += r.excludedFiles;
      s.excludedRoot = r.excluded;
      continue;
    }
    for (const [name, n] of Object.entries(r.excludedInside || {})) exclude(name, 'books', n), (s.excludedBooks += n);
    for (const rel of r.files) addBook(r.source, path.join(repo, r.root, rel), rel);
  }
  // Links: Sefaria's (its slot is the BOOK_ROOTS one, before MoreBooks / KSK ...), then the planned roots in order.
  const linkRoots = plan.links.slice();
  const firstAfter = linkRoots.findIndex((l) => plan.roots.findIndex((r) => r.source === l.source) >= plan.sefariaSlot);
  linkRoots.splice(firstAfter < 0 ? linkRoots.length : firstAfter, 0, { sefaria: true });
  for (const l of linkRoots) {
    if (l.sefaria) {
      if (sefaria) for (const name of sefaria.links) addLink(SEFARIA_SOURCE, path.join(sefariaDir, 'links', name), path.posix.basename(name));
      continue;
    }
    const s = stat(l.source);
    if (l.excluded) {
      exclude(l.excluded, 'links', l.excludedFiles);
      s.excludedLinks += l.excludedFiles;
      continue;
    }
    for (const [name, n] of Object.entries(l.excludedInside || {})) exclude(name, 'links', n), (s.excludedLinks += n);
    for (const rel of l.files) addLink(l.source, path.join(repo, l.root, rel), path.posix.basename(rel));
  }
  // ExtraBooks: their own tree (build-db.js --extra-books overlays it after the main books).
  const extraProvenance = {};
  if (extraPlan) {
    const s = stat(EXTRA_SOURCE);
    const r = extraPlan.roots[0];
    for (const [name, n] of Object.entries(r.excludedInside || {})) exclude(name, 'books', n), (s.excludedBooks += n);
    for (const rel of r.files) {
      if (excluded.path(path.posix.dirname(rel))) continue;
      // The main tree holds this path: its copy wins (build-db.js --extra-books does the same), so this one is not shipped.
      if (provenance[rel]) {
        s.shadowed = (s.shadowed || 0) + 1;
        continue;
      }
      moveFile(path.join(extraRepo, r.root, rel), path.join(dest, 'extraBooks', BOOKS_DIR, rel));
      extraProvenance[rel] = EXTRA_SOURCE;
      s.books++;
    }
    for (const rel of extraPlan.links[0].files) addLink(EXTRA_SOURCE, path.join(extraRepo, 'links', rel), rel, true);
  }
  return {
    format: 1,
    sefariaTag: sefariaTag || null,
    includeExtraBooks: Boolean(extraPlan),
    excludedFolders: excluded.names,
    sources: [...sources.values()],
    excluded: excludedCount,
    renamedSefariaBooks: renamed.books,
    books: Object.keys(provenance).length,
    extraBooks: Object.keys(extraProvenance).length,
    provenance,
    extraProvenance,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Audit: the built database against the exclusion list and the fetch report
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Checks the books of the built database (rows `{ id, file_path, category }` + meta `extra_books`) and returns
 * `{ errors, perSource, extraBooks }`:
 *   - no book path / category with an excluded folder name (any depth, any case);
 *   - every book comes from an allowed source of the fetch report (provenance), never from an excluded one;
 *   - without include_extrabooks: no extra book in the database (meta) and none in the report.
 */
function auditBooks({ books, metaExtraBooks, report, excluded, includeExtra }) {
  const errors = [];
  const perSource = {};
  const banned = new Set(report.sources.filter((s) => s.excludedRoot).map((s) => s.source.toLowerCase()));
  let extraBooks = 0;
  for (const b of books) {
    const where = `${b.file_path} (book ${b.id})`;
    const hit = excluded.path(b.file_path) || excluded.path(b.category || '');
    if (hit) errors.push(`book from the excluded folder "${hit}": ${where}`);
    let source = report.provenance[b.file_path];
    if (!source && report.extraProvenance[b.file_path]) {
      source = EXTRA_SOURCE;
      extraBooks++;
    }
    if (!source) errors.push(`book with no allowed source in the fetch report: ${where}`);
    else if (banned.has(source.toLowerCase()) || excluded.name(source)) errors.push(`book from the excluded source "${source}": ${where}`);
    else perSource[source] = (perSource[source] || 0) + 1;
  }
  if (!includeExtra) {
    if (Number(metaExtraBooks) > 0) errors.push(`${metaExtraBooks} ExtraBooks book(s) in the database, but include_extrabooks is off`);
    if (report.includeExtraBooks || report.extraBooks > 0) errors.push('the fetch report contains ExtraBooks, but include_extrabooks is off');
    if (extraBooks) errors.push(`${extraBooks} book(s) from ExtraBooks in the database, but include_extrabooks is off`);
  }
  if (includeExtra && Number(metaExtraBooks || 0) !== extraBooks) errors.push(`ExtraBooks: build-db merged ${Number(metaExtraBooks || 0)} book(s), ${extraBooks} in the database come from ExtraBooks`);
  return { errors, perSource, extraBooks };
}

/** The end-of-run summary (plain text lines; markdown table when `md`). */
function summaryLines({ report, perSource, extraBooks, includeExtra, md }) {
  const lines = [];
  const row = (cells) => (md ? `| ${cells.join(' | ')} |` : cells.join('  ·  '));
  lines.push(md ? '#### Library sources' : 'library sources:');
  if (md) lines.push('| folder | books included | books excluded |', '|---|---:|---:|');
  for (const s of report.sources) {
    if (s.excludedRoot) continue;
    const inc = perSource ? perSource[s.source] || 0 : s.books;
    lines.push(row([s.source, String(inc), String(s.excludedBooks || 0)]));
  }
  for (const [name, c] of Object.entries(report.excluded)) lines.push(row([`${name} (excluded)`, '0', String(c.books)]));
  const total = perSource ? Object.values(perSource).reduce((a, b) => a + b, 0) : report.books + report.extraBooks;
  const excludedTotal = Object.values(report.excluded).reduce((a, c) => a + c.books, 0);
  lines.push(row(['total', String(total), String(excludedTotal)]));
  lines.push(`ExtraBooks: ${includeExtra ? `included, ${extraBooks} book(s) added` : 'not included'}`);
  const shadowed = (report.sources.find((s) => s.source === EXTRA_SOURCE) || {}).shadowed;
  if (includeExtra && shadowed) lines.push(`ExtraBooks: ${shadowed} book(s) not added (the same path exists in the main library, which wins)`);
  if (report.sefariaTag) lines.push(`Sefaria books: Otzaria/SefariaExport release ${report.sefariaTag}`);
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------------

function args(argv) {
  const out = {};
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (m) out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}

const git = (repo, ...a) => execFileSync('git', ['-C', repo, ...a], { maxBuffer: 1 << 30 });
const listTree = (repo) => git(repo, '-c', 'core.quotepath=off', 'ls-tree', '-r', '-z', '--name-only', 'HEAD').toString('utf8').split('\0').filter(Boolean);

function writePlan(plan, a) {
  fs.writeFileSync(a.out, JSON.stringify(plan));
  fs.writeFileSync(a.patterns, planPaths(plan).map(sparsePattern).join('\n') + '\n');
  for (const r of [...plan.roots, ...plan.links]) {
    const inside = Object.entries(r.excludedInside || {}).map(([n, c]) => `${n}: ${c}`).join(', ');
    console.log(`plan: ${r.kind.padEnd(5)} ${r.root}: ${r.excluded ? `EXCLUDED (${r.excluded}), ${r.excludedFiles} file(s) not downloaded` : `${r.files.length} file(s)${inside ? `, left out: ${inside}` : ''}`}`);
  }
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = args(rest);
  const excluded = excludedMatcher(loadExcluded(fs, a.excluded || path.join(__dirname, '../../config/excluded_folders.txt')));
  if (cmd === 'plan') {
    const files = listTree(a.repo);
    const bookRoots = parseBookRoots(git(a.repo, 'show', 'HEAD:manual_links_packaging.py').toString('utf8'));
    const linksRoots = parseLinksRoots(git(a.repo, 'show', 'HEAD:manual_links_sync.json').toString('utf8'));
    writePlan(planLibrary({ files, bookRoots, linksRoots, excluded }), a);
  } else if (cmd === 'plan-extra') {
    writePlan(planExtra({ files: listTree(a.repo), excluded }), a);
  } else if (cmd === 'merge') {
    const plan = JSON.parse(fs.readFileSync(a.plan, 'utf8'));
    const extraPlan = a['extra-plan'] ? JSON.parse(fs.readFileSync(a['extra-plan'], 'utf8')) : null;
    const report = mergeSources({ plan, repo: a.repo, sefariaDir: a.sefaria || null, sefariaTag: a['sefaria-tag'], keepSefaria: Boolean(a['keep-sefaria']), extraPlan, extraRepo: a['extra-repo'], excluded, dest: a.dest });
    fs.mkdirSync(path.dirname(path.resolve(a.report)), { recursive: true });
    fs.writeFileSync(a.report, JSON.stringify(report));
    for (const l of summaryLines({ report, includeExtra: report.includeExtraBooks, extraBooks: report.extraBooks })) console.log(l);
    if (report.renamedSefariaBooks) console.log(`renamed: ${report.renamedSefariaBooks} Sefaria book(s) from תלמוד/בבלי, תלמוד/ירושלמי to תלמוד בבלי, תלמוד ירושלמי`);
  } else if (cmd === 'audit') {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(a.db, { readOnly: true });
    const books = db.prepare('SELECT b.id, b.file_path, c.path AS category FROM books b LEFT JOIN categories c ON c.id = b.category_id').all();
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'extra_books'").get();
    db.close();
    const report = JSON.parse(fs.readFileSync(a.report, 'utf8'));
    const includeExtra = a['include-extra'] === '1' || a['include-extra'] === 'true';
    const res = auditBooks({ books, metaExtraBooks: meta ? meta.value : 0, report, excluded, includeExtra });
    for (const l of summaryLines({ report, perSource: res.perSource, extraBooks: res.extraBooks, includeExtra })) console.log(l);
    if (a.summary) fs.appendFileSync(a.summary, summaryLines({ report, perSource: res.perSource, extraBooks: res.extraBooks, includeExtra, md: true }).join('\n') + '\n');
    if (res.errors.length) {
      for (const e of res.errors.slice(0, 50)) console.error(`::error::${e}`);
      console.error(`audit FAILED: ${res.errors.length} problem(s)`);
      process.exit(1);
    }
    console.log(`audit passed: ${books.length} book(s), none from an excluded folder${includeExtra ? '' : ', no ExtraBooks'}`);
  } else {
    console.error('usage: library-sources.js plan | plan-extra | merge | audit (see the header)');
    process.exit(2);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`library-sources: ${e.message}`);
    process.exit(1);
  }
}

module.exports = { BOOKS_DIR, SEFARIA_SLOT, SEFARIA_SOURCE, EXTRA_SOURCE, FOLDER_RENAMES, parseBookRoots, parseLinksRoots, renameFolders, sparsePattern, planLibrary, planExtra, planPaths, mergeSources, auditBooks, summaryLines };
