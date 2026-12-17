#!/usr/bin/env node
/**
 * Build-time ingestion: Otzaria folders -> core library DB (SQLite + FTS5), plus an
 * optional compressed release artifact for GitHub Releases.
 *
 *   node scripts/build-db.js --source=sample        # raw_library/sample (tracked in git)
 *   node scripts/build-db.js --source=full          # raw_library/full   (git-ignored)
 *   node scripts/build-db.js --source=sample --if-missing   # no-op when the DB already exists
 *   node scripts/build-db.js --source=full --release        # + dist/core_library.db.gz + dist/manifest.json
 *
 * Options:
 *   --out=<path>        output DB (default assets/db/library.db; used by the web preview and
 *                       the self-tests. The APK does NOT bundle it any more: the app downloads
 *                       the release artifact, or indexes books on the device.)
 *   --links=<dir|auto|none>  line-exact link files (Otzaria `links/*_links.json`, or CSV) -> the `links`
 *                       table (commentary + targum + quoting commentary rows only, validated: shared/indexer.js indexLinks;
 *                       quoting commentary keeps its own type for the drawer's "פרשנות מצטטת" section).
 *                       `auto` finds the `links/` folder of an Otzaria checkout (next to `אוצריא`, as in
 *                       Sivan22/otzaria-library). Default: raw_links/sample for --source=sample, `auto` for
 *                       --scope builds (the cloud library), none otherwise. Heading alignment
 *                       (book_units -> ref_links) runs either way.
 *   --untyped-links=<all|paired|none>  link rows without a connection type: `all` (default), `paired` = only between
 *                       a commentary and its base book (the ref_links pairing; the cloud build: Sefaria's export brings
 *                       millions of untyped auto-citations), `none`. Typed rows are never affected.
 *   --release[=<dir>]   also write <dir>/core_library.db.gz and <dir>/manifest.json
 *                       (default dir: dist/). Upload both files to a GitHub Release.
 *   --release-url=<url> absolute download URL of the .gz to put in the manifest (optional;
 *                       by default the app resolves "file" relative to the manifest URL)
 *   --scope=<name>      classical_full | all. Walks the books of an Otzaria checkout (the `אוצריא`
 *                       folder is found below --source; `links/` is never walked as books); classical_full
 *                       also drops every `מחברי זמננו` (contemporary authors) folder. Used by the
 *                       cloud build (.github/workflows/build-library.yml).
 *   --extra-books=<auto|none|dir>  Otzaria's extra books (`extraBooks/אוצריא/...` next to `אוצריא` in
 *                       Sivan22/otzaria-library; also `extra books` / `extra_books`). `auto` (default) finds every
 *                       extra-books folder (shared/libraryScope.js findExtraBooksRoots) and walks it as an OVERLAY of
 *                       the books folder: same category paths, books appended after the main ones (existing ids
 *                       unchanged), a relative path the main tree already holds is skipped. The scope filter applies
 *                       to it too. Missing folder = nothing added. `none` = main books only. Logged as `extra books:`,
 *                       counted in meta `extra_books`.
 *   --excluded-folders=<file|none>  folders that must never enter the library (default config/excluded_folders.txt,
 *                       shared/excludedFolders.js): a folder with one of these names is never walked, at any depth, in the
 *                       books tree, the extra-books overlay and the links folder (case-insensitive). Logged as
 *                       `excluded folders:` (per name: folders + .txt files left out), stored in meta `excluded_folders` /
 *                       `excluded_books`. The cloud fetch never downloads them in the first place; this is the safety net.
 *   --lean              strip the ingestion-only tables (book_units, import_queue) before VACUUM, as
 *                       --release does, but without writing the .gz (the cloud build zips and splits
 *                       the DB itself: scripts/cloud-release.js).
 *
 * The parsing / indexing logic lives in shared/indexer.js and is the same code the app
 * runs on the device (src/services/localIndexer.ts).
 *
 * Requires Node >= 22.13 (built-in `node:sqlite`, which ships with FTS5). If
 * `better-sqlite3` is installed it is used as a fallback on older Node versions.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const indexer = require('../shared/indexer');
const { aliasKey } = require('../shared/hebrew');
const libraryScope = require('../shared/libraryScope');
const excludedFolders = require('../shared/excludedFolders');

const { SCHEMA_VERSION } = indexer;
const ROOT = path.resolve(__dirname, '..');
const RELEASE_DB_NAME = 'core_library.db';
const MANIFEST_FORMAT = 1;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = { source: 'sample', out: path.join(ROOT, 'assets/db/library.db'), links: undefined, ifMissing: false, release: null, releaseUrl: null, scope: null, lean: false, extraBooks: 'auto', untypedLinks: 'all', excludedFolders: path.join(ROOT, excludedFolders.DEFAULT_FILE) };
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (!m) continue;
    const [, k, v] = m;
    if (k === 'source') args.source = v;
    else if (k === 'out') args.out = path.resolve(v);
    else if (k === 'links') args.links = v === 'auto' || v === 'none' ? v : path.resolve(v);
    else if (k === 'if-missing') args.ifMissing = true;
    else if (k === 'release') args.release = path.resolve(v || path.join(ROOT, 'dist'));
    else if (k === 'release-url') args.releaseUrl = v;
    else if (k === 'scope') args.scope = libraryScope.assertScope(v);
    else if (k === 'lean') args.lean = true;
    else if (k === 'extra-books') args.extraBooks = v === 'auto' || v === 'none' || v === undefined ? v || 'auto' : path.resolve(v);
    else if (k === 'untyped-links') {
      if (!indexer.UNTYPED_LINK_MODES.includes(v)) throw new Error(`--untyped-links must be one of ${indexer.UNTYPED_LINK_MODES.join(' / ')} (got "${v}")`);
      args.untypedLinks = v;
    } else if (k === 'excluded-folders') args.excludedFolders = v === 'none' ? null : path.resolve(v);
    else if (k === 'help') args.help = true;
    else throw new Error(`Unknown option --${k}`);
  }
  if (!['sample', 'full'].includes(args.source) && !fs.existsSync(path.resolve(args.source))) {
    throw new Error(`--source must be "sample", "full" or a folder path (got "${args.source}")`);
  }
  const named = ['sample', 'full'].includes(args.source);
  args.sourceDir = named ? path.join(ROOT, 'raw_library', args.source) : path.resolve(args.source);
  // Sample: the regression fixture. Cloud (--scope) builds: the checkout's own links/ folder.
  if (args.links === undefined) args.links = args.source === 'sample' ? path.join(ROOT, 'raw_links', 'sample') : args.scope ? 'auto' : null;
  if (args.links === 'none') args.links = null;
  return args;
}

/**
 * The `links/` folder of an Otzaria checkout: next to the books folder (`<repo>/אוצריא` + `<repo>/links`, as in
 * Sivan22/otzaria-library), else the first `links` folder holding .json / .csv files up to 3 levels below `sourceDir`.
 * null when there is none.
 */
function findLinksDir(sourceDir, booksDir) {
  const hasLinkFiles = (d) => {
    try {
      return fs.statSync(d).isDirectory() && fs.readdirSync(d).some((n) => /\.(json|csv)$/i.test(n));
    } catch {
      return false;
    }
  };
  for (const d of [path.join(path.dirname(booksDir), 'links'), path.join(booksDir, 'links'), path.join(sourceDir, 'links')]) if (hasLinkFiles(d)) return d;
  let level = [sourceDir];
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const next = [];
    for (const dir of level) {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const full = path.join(dir, e.name);
        if (e.name === 'links' && hasLinkFiles(full)) return full;
        next.push(full);
      }
    }
    level = next;
  }
  return null;
}

/** The extra-books roots this build merges (--extra-books): [] for `none`, the given folder, or the ones found below the source. */
function findExtraRoots(args, booksDir) {
  if (args.extraBooks === 'none') return [];
  if (args.extraBooks !== 'auto') {
    if (!fs.existsSync(args.extraBooks)) throw new Error(`--extra-books folder not found: ${args.extraBooks}`);
    const inner = path.join(args.extraBooks, 'אוצריא');
    return [fs.existsSync(inner) ? inner : args.extraBooks];
  }
  return libraryScope.findExtraBooksRoots(fs, path, args.sourceDir, booksDir);
}

/** Counts the .txt files under every folder the exclusion list kept out of the walk and logs one line per configured name. */
function reportExcluded(excluded, dirs) {
  const per = new Map(excluded.names.map((n) => [n, { folders: 0, books: 0 }]));
  const countTxt = (dir) => {
    let n = 0;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) n += countTxt(path.join(dir, e.name));
      else if (e.isFile() && /\.txt$/i.test(e.name)) n++;
    }
    return n;
  };
  let books = 0;
  for (const d of dirs) {
    const r = per.get(d.name);
    r.folders++;
    const n = countTxt(d.handle);
    r.books += n;
    books += n;
  }
  if (excluded.size) {
    console.log(`[build-db] excluded folders: ${[...per].map(([n, r]) => `${n} ${r.folders} folder(s) / ${r.books} book(s)`).join(' · ')} left out`);
  }
  return { books, per };
}

function reportExtraBooks(args, roots, extra) {
  if (args.extraBooks === 'none') return console.log('[build-db] extra books: skipped (--extra-books=none)');
  if (!roots.length) return console.log('[build-db] extra books: no extra-books folder (main books only)');
  const where = roots.map((r) => path.relative(args.sourceDir, r) || r).join(', ');
  console.log(`[build-db] extra books: ${where} -> ${extra.books} book file(s) merged into the library tree (${extra.newDirs} new folder(s))`);
  if (extra.duplicates.length) {
    console.warn(`[build-db] WARNING: ${extra.duplicates.length} extra book(s) already in the main tree, kept the main copy: ${extra.duplicates.slice(0, 5).join(', ')}${extra.duplicates.length > 5 ? ', ...' : ''}`);
  }
}

// ---------------------------------------------------------------------------
// SQLite driver (node:sqlite, or better-sqlite3 as fallback) + async adapters
// ---------------------------------------------------------------------------
function openDb(file) {
  try {
    // Silence the one-line ExperimentalWarning printed by some Node 22 builds.
    const origEmit = process.emitWarning;
    process.emitWarning = (w, ...rest) => (String(w).includes('SQLite') ? undefined : origEmit.call(process, w, ...rest));
    const { DatabaseSync } = require('node:sqlite');
    process.emitWarning = origEmit;
    return new DatabaseSync(file);
  } catch (e) {
    try {
      const Better = require('better-sqlite3');
      return new Better(file);
    } catch {
      throw new Error('No SQLite driver: use Node >= 22.13 (node:sqlite) or `npm i -D better-sqlite3`.\n' + e.message);
    }
  }
}

/** shared/indexer.js writer adapter over a synchronous node:sqlite connection. */
function writerAdapter(db) {
  const stmts = new Map();
  const prep = (sql) => {
    let st = stmts.get(sql);
    if (!st) {
      st = db.prepare(sql);
      if (stmts.size > 64) stmts.clear();
      stmts.set(sql, st);
    }
    return st;
  };
  return {
    exec: async (sql) => db.exec(sql),
    run: async (sql, params) => prep(sql).run(...params),
    all: async (sql, params) => prep(sql).all(...params),
  };
}

/** shared/indexer.js file adapter over node fs (handles are absolute paths). */
const nodeFs = {
  list: async (dir) =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isFile())
      .map((e) => ({ name: e.name, isDir: e.isDirectory(), handle: path.join(dir, e.name) })),
  readText: async (file) => fs.readFileSync(file, 'utf8'),
};

function loadAliasOverrides(sourceDir) {
  const objs = [];
  for (const f of [path.join(ROOT, 'raw_library', 'aliases.json'), path.join(sourceDir, 'aliases.json')]) {
    if (fs.existsSync(f)) objs.push(JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')));
  }
  return indexer.mergeAliasOverrides(objs);
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------
const MAX_LISTED_UNMATCHED = 40;

function reportLinks(stats, linksDir, bytes) {
  if (!linksDir) console.log('[build-db] links: path + heading alignment only (no link files)');
  else if (!fs.existsSync(linksDir)) console.log(`[build-db] links: ${path.relative(ROOT, linksDir) || linksDir} not found, building without line-exact links`);
  else for (const l of indexer.formatLinkStats(stats, bytes)) console.log('[build-db] ' + l);
  const { unmatched } = stats;
  if (unmatched.size) {
    const total = [...unmatched.values()].reduce((x, y) => x + y, 0);
    console.warn(`[build-db] WARNING: ${unmatched.size} unmatched book name(s) in links (${total} link(s) skipped):`);
    const sorted = [...unmatched].sort((x, y) => y[1] - x[1]);
    for (const [n, c] of sorted.slice(0, MAX_LISTED_UNMATCHED)) console.warn(`   - "${n}" (${c} link${c > 1 ? 's' : ''})`);
    if (sorted.length > MAX_LISTED_UNMATCHED) console.warn(`   ... and ${sorted.length - MAX_LISTED_UNMATCHED} more`);
  }
}

function reportAmbiguousAliases(db) {
  const rows = db.prepare('SELECT title, aliases FROM books').all();
  const owners = new Map();
  for (const r of rows) for (const a of String(r.aliases).split('|').filter(Boolean)) owners.set(a, (owners.get(a) || []).concat(r.title));
  const ambiguous = [...owners].filter(([, v]) => v.length > 1);
  if (ambiguous.length) {
    console.log(`[build-db] note: ${ambiguous.length} alias(es) shared by several books (Quick Jump shows all matches), e.g.:`);
    for (const [a, v] of ambiguous.slice(0, 8)) console.log(`   - "${a}": ${v.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// Release artifact (GitHub Releases)
// ---------------------------------------------------------------------------
async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

/**
 * dist/core_library.db.gz + dist/manifest.json. The app (src/services/coreLibrary.ts)
 * downloads the manifest, then the .gz; it checks size + SHA-256 of the download, the
 * decompressed size, and meta.db_version of the result before swapping it in.
 */
async function writeRelease(args, dbFile, meta) {
  fs.mkdirSync(args.release, { recursive: true });
  const gzName = RELEASE_DB_NAME + '.gz';
  const gzPath = path.join(args.release, gzName);
  const tmp = gzPath + '.tmp';
  await pipeline(fs.createReadStream(dbFile), zlib.createGzip({ level: 9 }), fs.createWriteStream(tmp));
  fs.renameSync(tmp, gzPath);
  const manifest = {
    format: MANIFEST_FORMAT,
    name: 'קרן זוית core library',
    version: meta.version,
    schemaVersion: SCHEMA_VERSION,
    builtAt: meta.builtAt,
    source: meta.source,
    books: meta.books,
    categories: meta.categories,
    paragraphs: meta.paragraphs,
    links: meta.links,
    tocNodes: meta.tocNodes,
    file: gzName,
    ...(args.releaseUrl ? { url: args.releaseUrl } : {}),
    compression: 'gzip',
    size: fs.statSync(gzPath).size,
    sha256: await sha256File(gzPath),
    dbSize: fs.statSync(dbFile).size,
    dbSha256: await sha256File(dbFile),
  };
  fs.writeFileSync(path.join(args.release, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const mb = (n) => (n / 1024 / 1024).toFixed(2);
  console.log(`[build-db] release: ${path.relative(ROOT, gzPath)} (${mb(manifest.size)} MB, from ${mb(manifest.dbSize)} MB), sha256=${manifest.sha256.slice(0, 16)}…`);
  console.log(`[build-db] release: ${path.relative(ROOT, path.join(args.release, 'manifest.json'))} (version ${manifest.version})`);
  return manifest;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
    return;
  }
  const versionFile = path.join(path.dirname(args.out), 'db-version.json');
  if (args.ifMissing && fs.existsSync(args.out) && fs.existsSync(versionFile)) {
    console.log(`[build-db] ${path.relative(ROOT, args.out)} exists, skipping (--if-missing).`);
    return;
  }
  if (!fs.existsSync(args.sourceDir)) throw new Error(`Source folder not found: ${args.sourceDir}`);

  const t0 = Date.now();
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  const tmp = args.out + '.tmp';
  for (const f of [tmp, tmp + '-journal', tmp + '-wal', tmp + '-shm']) if (fs.existsSync(f)) fs.unlinkSync(f);

  const raw = openDb(tmp);
  raw.exec('PRAGMA page_size = 4096; PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA foreign_keys = OFF;');
  const db = writerAdapter(raw);
  await indexer.ensureSchema(db, { kind: 'core' });

  const overrides = loadAliasOverrides(args.sourceDir);
  const hash = crypto.createHash('sha1').update(`v${SCHEMA_VERSION}|${args.source}|${args.scope || ''}|`);
  for (const f of ['shared/hebrew.js', 'shared/indexer.js', 'shared/refAlign.js', 'shared/pairing.js']) hash.update(fs.readFileSync(path.join(ROOT, f)));
  hash.update(fs.readFileSync(__filename));
  hash.update(JSON.stringify(overrides));

  // Cloud builds: walk only the books folder, minus the folders the scope leaves out. Extra-books folders are
  // never walked as categories of the main tree (scopedFs): they are merged in below as an overlay.
  const excluded = excludedFolders.excludedMatcher(args.excludedFolders ? excludedFolders.loadExcluded(fs, args.excludedFolders) : []);
  console.log(`[build-db] excluded folders: ${excluded.size ? excluded.names.join(', ') : 'none'}${args.excludedFolders ? ` (${path.relative(ROOT, args.excludedFolders) || args.excludedFolders})` : ''}`);
  const fsa = libraryScope.scopedFs(nodeFs, args.scope || null, { excluded });
  let booksDir = args.sourceDir;
  if (args.scope) {
    booksDir = libraryScope.findBooksRoot(fs, path, args.sourceDir);
    console.log(`[build-db] scope ${args.scope}: books folder ${path.relative(args.sourceDir, booksDir) || '.'}`);
  }
  const mainTree = await indexer.scanBooks(fsa, booksDir);
  if (args.scope) console.log(`[build-db] scope ${args.scope}: ${fsa.stats.excluded} folder(s) left out (${[...fsa.stats.excludedNames].slice(0, 8).join(', ') || 'none'}), ${mainTree.files.length} book file(s) kept`);
  const extraRoots = findExtraRoots(args, booksDir);
  const extraTrees = [];
  for (const r of extraRoots) extraTrees.push(await indexer.scanBooks(fsa, r));
  const tree = libraryScope.mergeExtraTrees(mainTree, extraTrees);
  const excludedReport = reportExcluded(excluded, fsa.stats.forbiddenDirs);
  hash.update(`excluded:${excluded.names.join('|')}|`);
  hash.update(`extra:${extraRoots.length ? tree.extra.books : 'none'}|`);
  reportExtraBooks(args, extraRoots, tree.extra);
  const bookStats = await indexer.indexBooks(db, fsa, {
    files: tree.files,
    dirs: tree.dirs,
    idBase: 0,
    aliasOverrides: overrides,
    booksPerTransaction: Number.MAX_SAFE_INTEGER, // one transaction: fastest on the PC
    onFileRead: (rel, text) => hash.update(rel).update(text),
    onBook: (b) => console.log(`[build-db] ${b.relPath}: ${b.lines} lines, ${b.tocNodes} TOC nodes`),
  });

  // Line-exact links (Otzaria links/): type-filtered, validated against the indexed books, de-duplicated.
  if (args.links === 'auto') {
    args.links = findLinksDir(args.sourceDir, booksDir);
    console.log(`[build-db] links: ${args.links ? 'using ' + (path.relative(args.sourceDir, args.links) || args.links) : 'no links/ folder found (line-exact links skipped)'}`);
  }
  const linkFs = libraryScope.scopedFs(nodeFs, null, { excluded });
  const linkFiles = args.links && fs.existsSync(args.links) ? await indexer.scanLinkFiles(linkFs, args.links) : [];
  if (linkFs.stats.forbidden.size) console.log(`[build-db] excluded folders: ${linkFs.stats.forbidden.size} folder name(s) left out of the links folder`);
  // The commentary <-> base pairing (ref_links), computed once: --untyped-links=paired keeps untyped rows only there.
  const refPlan = await indexer.refLinkJobs(db);
  const linkStats = await indexer.indexLinks(db, nodeFs, linkFiles, {
    untyped: args.untypedLinks,
    isPair: indexer.untypedPairTester(refPlan),
    onFileRead: (f, text) => hash.update(f.rel.join('/')).update(text),
    onError: (f, e) => console.warn(`[build-db] WARNING: could not parse ${f.rel.join('/')}: ${e.message}`),
  });
  // Otzaria reference alignment: commentary units <-> base units by canonical heading path.
  const refStats = await indexer.indexRefLinks(db, { plan: refPlan, booksPerTransaction: Number.MAX_SAFE_INTEGER });
  console.log(`[build-db] ref links: ${refStats.pairs} commentary/base pair(s), ${refStats.units} aligned unit(s)`);
  const heuristics = indexer.formatHeuristics(refStats.heuristics);
  console.log(`[build-db] ${heuristics || 'alignment heuristics: none used (no "שורה N" clamps, no verse aligned by line position)'}`);
  reportAmbiguousAliases(raw);

  await indexer.finalizeIndex(db, { analyze: true });
  const counts = await indexer.libraryCounts(db);

  const version = hash.digest('hex').slice(0, 12);
  const builtAt = new Date().toISOString();
  await indexer.writeMeta(db, {
    kind: 'core',
    db_version: version,
    built_at: builtAt,
    source: args.source === 'sample' || args.source === 'full' ? args.source : path.basename(args.sourceDir),
    script_version: SCHEMA_VERSION,
    scope: args.scope || '',
    books: counts.books,
    categories: counts.categories,
    paragraphs: counts.paragraphs,
    links: counts.links,
    toc_nodes: counts.tocNodes,
    extra_books: tree.extra.books,
    excluded_folders: excluded.names.join('\n'),
    excluded_books: excludedReport.books,
  });
  // book_units / import_queue only serve ingestion: the downloadable release ships without them.
  if (args.release || args.lean) raw.exec('DELETE FROM book_units; DELETE FROM import_queue;');
  raw.exec('PRAGMA optimize; VACUUM;');
  // Reported after VACUUM: the size the `links` table adds to the shipped database.
  reportLinks(linkStats, args.links, await indexer.linksTableBytes(db));
  raw.close();

  for (const f of [args.out, args.out + '-journal', args.out + '-wal', args.out + '-shm']) if (fs.existsSync(f)) fs.unlinkSync(f);
  fs.renameSync(tmp, args.out);
  const meta = { version, builtAt, source: args.source, ...counts };
  fs.writeFileSync(versionFile, JSON.stringify({ version, builtAt, source: args.source, books: counts.books, paragraphs: counts.paragraphs }, null, 2) + '\n');

  const size = (fs.statSync(args.out).size / 1024 / 1024).toFixed(2);
  console.log(`[build-db] done: ${counts.books} books, ${counts.categories} categories, ${counts.paragraphs} paragraphs, ${counts.links} links, ${counts.tocNodes} TOC nodes`);
  console.log(`[build-db] ${path.relative(ROOT, args.out)} (${size} MB), DB_VERSION=${version}, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (bookStats.books !== counts.books) console.warn(`[build-db] WARNING: indexed ${bookStats.books} files but the DB holds ${counts.books} books (duplicate file paths?)`);

  if (args.release) await writeRelease(args, args.out, meta);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[build-db] FAILED:', e.message);
    process.exit(1);
  });
}

// Re-exported for scripts/selftest.js and older imports.
module.exports = {
  parseBook: indexer.parseBook,
  sanitizeDisplay: indexer.sanitizeDisplay,
  makeBookMatcher: indexer.makeBookMatcher,
  findLinksDir,
  findExtraRoots,
  linkBookKey: indexer.linkBookKey,
  aliasKey,
  writerAdapter,
  nodeFs,
  openDb,
  RELEASE_DB_NAME,
};
