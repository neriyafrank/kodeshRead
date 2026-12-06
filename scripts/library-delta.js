#!/usr/bin/env node
/**
 * Incremental library updates on CI (.github/workflows/build-library.yml) and in scripts/selftest.js. Node built-ins only.
 * The model and the device side are in shared/libraryDelta.js.
 *
 *   node scripts/library-delta.js stabilize --db=full_library.db [--snapshots-dir=prev] [--layout-out=layout.json]
 *       Rewrites a FRESH full build with ids that are stable against the newest previous snapshot in --snapshots-dir
 *       (categories by path, books by file_path, every book's paragraph / TOC rows in its reserved block). Without a
 *       snapshot (first stable build) book / category ids stay as built and the row blocks are laid out with slack.
 *       The database is replaced in place (a copy is built next to it, then renamed). Writes the layout (--layout-out).
 *
 *   node scripts/library-delta.js release --core=core_library.db [--extended=extended_library.db] --layout=layout.json
 *       [--snapshots-dir=prev] --out-dir=delta [--stats=deltas.json] [--history=3]
 *       After the split: per package the book hashes + fingerprint -> `library-snapshot-<version>.json.gz` (the input of
 *       the NEXT build), and for every previous snapshot (newest --history) a delta database per package
 *       (`<kind>_library.delta.<from>.db`) when it is at most MAX_DELTA_RATIO of the full database. --stats lists them
 *       for `cloud-release.js manifest --deltas=`.
 *
 *   node scripts/library-delta.js apply --base=old.db --delta=x.delta.db --out=new.db
 *       Applies a delta to a copy of a base database exactly like the app (local checks, self-tests).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const indexer = require('../shared/indexer');
const libraryDelta = require('../shared/libraryDelta');
const { openDb, writerAdapter } = require('./build-db');

const rm = (f) => {
  for (const x of [f, f + '-journal', f + '-wal', f + '-shm']) if (fs.existsSync(x)) fs.unlinkSync(x);
};
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const asyncDb = (db) => ({ all: async (sql, params = []) => db.prepare(sql).all(...params), exec: async (sql) => db.exec(sql) });

// ---------------------------------------------------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------------------------------------------------

function readSnapshotFile(file) {
  const raw = fs.readFileSync(file);
  const text = file.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  return libraryDelta.validateSnapshot(JSON.parse(text));
}

/** Every valid snapshot of a directory, newest first (by builtAt). Unreadable files are skipped with a warning. */
function readSnapshots(dir, log = console.warn) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!libraryDelta.SNAPSHOT_RE.test(name)) continue;
    try {
      out.push({ name, snapshot: readSnapshotFile(path.join(dir, name)) });
    } catch (e) {
      log(`[library-delta] WARNING: ${name} is not a usable snapshot (${e.message})`);
    }
  }
  return out.sort((a, b) => String(b.snapshot.builtAt || '').localeCompare(String(a.snapshot.builtAt || '')));
}

// ---------------------------------------------------------------------------------------------------------------------
// stabilize
// ---------------------------------------------------------------------------------------------------------------------

/**
 * @param {{ db: string, prev?: object|null, out?: string }} o  prev = a previous snapshot's layout (or null)
 * @returns {Promise<{ layout: object, stats: object }>}
 */
async function stabilize(o) {
  const src = openDb(o.db);
  let plan;
  let hasRefLinks;
  try {
    const categories = src.prepare('SELECT id, path FROM categories ORDER BY id').all();
    const span = (table) => new Map(src.prepare(`SELECT book_id AS b, MIN(id) AS lo, MAX(id) AS hi FROM ${table} GROUP BY book_id`).all().map((r) => [r.b, [r.lo, r.hi]]));
    const p = span('paragraphs');
    const t = span('toc_nodes');
    const books = src.prepare('SELECT id, file_path AS filePath FROM books ORDER BY id').all().map((b) => ({ id: b.id, filePath: b.filePath, p: p.get(b.id) || null, t: t.get(b.id) || null }));
    plan = libraryDelta.planLayout({ categories, books, prev: o.prev || null, limit: indexer.EXTENDED_ID_BASE });
    hasRefLinks = src.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = 'ref_links'").all().length > 0;
  } finally {
    src.close();
  }
  const out = o.out || o.db + '.stable';
  rm(out);
  const raw = openDb(out);
  raw.exec('PRAGMA page_size = 4096; PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA foreign_keys = OFF; PRAGMA cache_size = -262144;');
  const db = writerAdapter(raw);
  await indexer.ensureSchema(db, { kind: 'core' });
  raw.exec('DELETE FROM meta');
  raw.prepare('ATTACH DATABASE ? AS src').run(path.resolve(o.db));
  raw.exec('CREATE TEMP TABLE cmap (old INTEGER PRIMARY KEY, new INTEGER NOT NULL); CREATE TEMP TABLE bmap (old INTEGER PRIMARY KEY, new INTEGER NOT NULL, pd INTEGER NOT NULL, td INTEGER NOT NULL);');
  raw.exec('BEGIN');
  const ic = raw.prepare('INSERT INTO cmap (old, new) VALUES (?, ?)');
  for (const [a, b] of plan.categoryIds) ic.run(a, b);
  const ib = raw.prepare('INSERT INTO bmap (old, new, pd, td) VALUES (?, ?, ?, ?)');
  for (const b of plan.books) ib.run(b.oldId, b.id, b.pDelta, b.tDelta);
  raw.exec(`
    INSERT INTO meta (key, value) SELECT key, value FROM src.meta;
    INSERT INTO categories (id, parent_id, name, path)
      SELECT m.new, pm.new, c.name, c.path FROM src.categories c JOIN cmap m ON m.old = c.id LEFT JOIN cmap pm ON pm.old = c.parent_id ORDER BY m.new;
    INSERT INTO books (id, category_id, title, aliases, file_path, total_lines, is_complete)
      SELECT m.new, cm.new, b.title, b.aliases, b.file_path, b.total_lines, b.is_complete FROM src.books b JOIN bmap m ON m.old = b.id LEFT JOIN cmap cm ON cm.old = b.category_id ORDER BY m.new;
    INSERT INTO links (book_a_id, line_a, book_b_id, line_b, link_type)
      SELECT a.new, l.line_a, b.new, l.line_b, l.link_type FROM src.links l JOIN bmap a ON a.old = l.book_a_id JOIN bmap b ON b.old = l.book_b_id ORDER BY l.id;`);
  // Paragraphs / TOC: one book at a time in the order of the NEW blocks (rows land in rowid order: no multi-GB temp sort).
  const tocIns = raw.prepare(`INSERT INTO toc_nodes (id, book_id, parent_id, level, title, ref_key, start_line)
      SELECT t.id + ?, ?, CASE WHEN t.parent_id IS NULL THEN NULL ELSE t.parent_id + ? END, t.level, t.title, t.ref_key, t.start_line
      FROM src.toc_nodes t WHERE t.book_id = ? ORDER BY t.id`);
  const parIns = raw.prepare(`INSERT INTO paragraphs (id, book_id, line_index, toc_path, display_text, clean_text, is_heading)
      SELECT p.id + ?, ?, p.line_index, p.toc_path, p.display_text, p.clean_text, p.is_heading FROM src.paragraphs p WHERE p.book_id = ? ORDER BY p.id`);
  const starts = new Map(plan.layout.books.map((r, i) => [plan.books[i].oldId, { p: r[2], t: r[4] }]));
  for (const b of [...plan.books].sort((x, y) => starts.get(x.oldId).t - starts.get(y.oldId).t)) tocIns.run(b.tDelta, b.id, b.tDelta, b.oldId);
  for (const b of [...plan.books].sort((x, y) => starts.get(x.oldId).p - starts.get(y.oldId).p)) parIns.run(b.pDelta, b.id, b.oldId);
  if (hasRefLinks) {
    raw.exec(`
    INSERT INTO ref_links (base_book_id, base_start, base_end, comm_book_id, comm_start, comm_end, ref_key, link_type)
      SELECT b.new, r.base_start, r.base_end, c.new, r.comm_start, r.comm_end, r.ref_key, r.link_type
      FROM src.ref_links r JOIN bmap b ON b.old = r.base_book_id JOIN bmap c ON c.old = r.comm_book_id ORDER BY r.id;`);
  }
  raw.exec('COMMIT');
  const counts = (schema) => ['books', 'paragraphs', 'toc_nodes', 'links', ...(hasRefLinks ? ['ref_links'] : [])].map((tb) => raw.prepare(`SELECT COUNT(*) AS n FROM ${schema}.${tb}`).get().n);
  const [before, after] = [counts('src'), counts('main')];
  raw.exec('DETACH DATABASE src');
  if (before.join() !== after.join()) {
    raw.close();
    rm(out);
    throw new Error(`stabilize lost rows: ${before.join('/')} -> ${after.join('/')}`);
  }
  if (raw.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = 'paragraphs_fts'").all().length) raw.exec("INSERT INTO paragraphs_fts(paragraphs_fts) VALUES('rebuild')");
  await indexer.finalizeIndex(db, { analyze: true });
  await indexer.writeMeta(db, { stable_ids: plan.layout.hw.paragraph, stable_from: o.prevVersion || '' });
  raw.exec('VACUUM');
  raw.close();
  if (!o.out) {
    rm(o.db);
    fs.renameSync(out, o.db);
  }
  return { layout: plan.layout, stats: plan.stats };
}

// ---------------------------------------------------------------------------------------------------------------------
// release: snapshot + deltas
// ---------------------------------------------------------------------------------------------------------------------

/** Content hash of every book of one package database (ids included: an unchanged book has identical ids). */
function bookHashes(db) {
  const books = db.prepare('SELECT b.id, b.category_id, c.path AS cpath, b.title, b.aliases, b.file_path, b.total_lines, b.is_complete FROM books b LEFT JOIN categories c ON c.id = b.category_id ORDER BY b.id').all();
  const hasRef = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = 'ref_links'").all().length > 0;
  const q = {
    p: db.prepare('SELECT id, line_index, toc_path, display_text, clean_text, is_heading FROM paragraphs WHERE book_id = ? ORDER BY line_index, id'),
    t: db.prepare('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ? ORDER BY id'),
    l: db.prepare('SELECT line_a, book_b_id, line_b, link_type FROM links WHERE book_a_id = ? ORDER BY line_a, book_b_id, line_b, link_type'),
    r: hasRef ? db.prepare('SELECT base_book_id, base_start, base_end, comm_start, comm_end, ref_key, link_type FROM ref_links WHERE comm_book_id = ? ORDER BY base_book_id, base_start, base_end, comm_start, comm_end, ref_key, link_type') : null,
  };
  const out = new Map();
  for (const b of books) {
    const h = crypto.createHash('sha256');
    h.update(JSON.stringify(Object.values(b)) + '\n');
    for (const [k, st] of Object.entries(q)) {
      if (!st) continue;
      h.update(`#${k}\n`);
      for (const r of st.iterate(b.id)) h.update(JSON.stringify(Object.values(r)) + '\n');
    }
    out.set(b.id, h.digest('hex').slice(0, 32));
  }
  return out;
}

function metaOf(db) {
  return Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((r) => [r.key, r.value]));
}

/** Writes one delta database (prev package -> the package `file`). */
function writeDelta({ file, kind, out, prevVersion, base, hashes, target, meta }) {
  const { changed, removed } = libraryDelta.diffBooks(base.books, hashes);
  rm(out);
  const raw = openDb(out);
  raw.exec('PRAGMA page_size = 4096; PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;');
  raw.exec(libraryDelta.DELTA_SCHEMA);
  raw.prepare('ATTACH DATABASE ? AS src').run(path.resolve(file));
  raw.exec('CREATE TEMP TABLE ch (id INTEGER PRIMARY KEY)');
  raw.exec('BEGIN');
  const ins = raw.prepare('INSERT INTO ch (id) VALUES (?)');
  for (const id of changed) ins.run(id);
  const insR = raw.prepare('INSERT INTO removed_books (id) VALUES (?)');
  for (const id of removed) insR.run(id);
  const hasRef = raw.prepare("SELECT 1 AS ok FROM src.sqlite_master WHERE name = 'ref_links'").all().length > 0;
  raw.exec(`
    INSERT INTO meta (key, value) SELECT key, value FROM src.meta;
    INSERT INTO categories (id, parent_id, name, path) SELECT id, parent_id, name, path FROM src.categories;
    INSERT INTO books (id, category_id, title, aliases, file_path, total_lines, is_complete) SELECT id, category_id, title, aliases, file_path, total_lines, is_complete FROM src.books WHERE id IN (SELECT id FROM ch);
    INSERT INTO toc_nodes SELECT id, book_id, parent_id, level, title, ref_key, start_line FROM src.toc_nodes WHERE book_id IN (SELECT id FROM ch);
    INSERT INTO paragraphs SELECT id, book_id, line_index, toc_path, display_text, clean_text, is_heading FROM src.paragraphs WHERE book_id IN (SELECT id FROM ch);
    INSERT INTO links SELECT book_a_id, line_a, book_b_id, line_b, link_type FROM src.links WHERE book_a_id IN (SELECT id FROM ch) ORDER BY id;
    ${hasRef ? 'INSERT INTO ref_links SELECT base_book_id, base_start, base_end, comm_book_id, comm_start, comm_end, ref_key, link_type FROM src.ref_links WHERE comm_book_id IN (SELECT id FROM ch) ORDER BY id;' : ''}`);
  const info = {
    format: libraryDelta.DELTA_FORMAT,
    kind,
    part: meta.part || '',
    fromVersion: prevVersion,
    toVersion: meta.db_version,
    schemaVersion: meta.script_version || indexer.SCHEMA_VERSION,
    baseFingerprint: base.fingerprint,
    targetFingerprint: target.sha256,
    changedBooks: changed.length,
    removedBooks: removed.length,
  };
  const ii = raw.prepare('INSERT INTO delta_info (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(info)) ii.run(k, String(v));
  raw.exec('COMMIT');
  raw.exec('DETACH DATABASE src');
  raw.exec('VACUUM');
  raw.close();
  return { ...info, schemaVersion: Number(info.schemaVersion), uncompressedDbBytes: fs.statSync(out).size };
}

/**
 * @param {{ packages: { kind: 'core'|'extended', file: string }[], layout: object, previous: { name, snapshot }[], outDir: string,
 *           history?: number, maxRatio?: number, log?: Function }} o
 * @returns {Promise<{ version, snapshot: string, keepSnapshots: string[], deltas: object[], skipped: object[] }>}
 */
async function release(o) {
  const log = o.log || console.log;
  fs.mkdirSync(o.outDir, { recursive: true });
  const history = o.history == null ? 3 : o.history;
  const maxRatio = o.maxRatio == null ? libraryDelta.MAX_DELTA_RATIO : o.maxRatio;
  const packages = {};
  const info = {};
  let version = null;
  let builtAt = null;
  for (const p of o.packages) {
    const db = openDb(p.file);
    try {
      const meta = metaOf(db);
      if (version && meta.db_version !== version) throw new Error(`${p.kind} (${meta.db_version}) and the other package (${version}) are different builds`);
      version = meta.db_version;
      builtAt = meta.built_at || builtAt;
      const hashes = bookHashes(db);
      const target = await libraryDelta.fingerprint(asyncDb(db), { hash: sha256 });
      packages[p.kind] = { part: meta.part || null, fingerprint: target.sha256, dbBytes: fs.statSync(p.file).size, books: [...hashes] };
      info[p.kind] = { meta, hashes, target };
    } finally {
      db.close();
    }
  }
  if (!version) throw new Error('no package database given');
  const snapshot = { format: libraryDelta.DELTA_FORMAT, version, builtAt: builtAt || new Date().toISOString(), schemaVersion: indexer.SCHEMA_VERSION, layout: o.layout, packages };
  const snapName = libraryDelta.snapshotName(version);
  fs.writeFileSync(path.join(o.outDir, snapName), zlib.gzipSync(JSON.stringify(snapshot), { level: 9 }));
  const previous = (o.previous || []).filter((x) => x.snapshot.version !== version).slice(0, Math.max(0, history));
  const deltas = [];
  const skipped = [];
  for (const prev of previous) {
    for (const p of o.packages) {
      const base = prev.snapshot.packages && prev.snapshot.packages[p.kind];
      if (!base) {
        skipped.push({ kind: p.kind, fromVersion: prev.snapshot.version, reason: 'no such package in that release' });
        continue;
      }
      const { meta, hashes, target } = info[p.kind];
      if ((base.part || null) !== (meta.part || null)) {
        skipped.push({ kind: p.kind, fromVersion: prev.snapshot.version, reason: 'part changed' });
        continue;
      }
      const name = libraryDelta.deltaDbFileName(p.kind, prev.snapshot.version);
      const out = path.join(o.outDir, name);
      const d = writeDelta({ file: p.file, kind: p.kind, out, prevVersion: prev.snapshot.version, base, hashes, target, meta });
      const targetDbBytes = fs.statSync(p.file).size;
      if (d.uncompressedDbBytes > targetDbBytes * maxRatio) {
        rm(out);
        skipped.push({ kind: p.kind, fromVersion: prev.snapshot.version, reason: `too large (${d.uncompressedDbBytes} of ${targetDbBytes} bytes)` });
        continue;
      }
      deltas.push({ ...d, targetDbBytes, file: name });
      log(`[library-delta] ${name}: ${d.changedBooks} changed / ${d.removedBooks} removed book(s), ${(d.uncompressedDbBytes / 1048576).toFixed(1)} MB (full ${(targetDbBytes / 1048576).toFixed(0)} MB)`);
    }
  }
  for (const s of skipped) log(`[library-delta] no ${s.kind} delta from ${s.fromVersion}: ${s.reason}`);
  // The next build cuts deltas from these: this one + the newest previous ones (history - 1).
  const keepSnapshots = [snapName, ...previous.slice(0, Math.max(0, history - 1)).map((x) => x.name)];
  return { version, snapshot: snapName, keepSnapshots, deltas, skipped };
}

// ---------------------------------------------------------------------------------------------------------------------
// apply (the device's algorithm over node:sqlite)
// ---------------------------------------------------------------------------------------------------------------------

async function applyFile({ base, delta, out, expect }) {
  rm(out);
  fs.copyFileSync(base, out);
  const db = openDb(out);
  let r;
  try {
    db.prepare('ATTACH DATABASE ? AS delta').run(path.resolve(delta));
    r = await libraryDelta.applyDelta(asyncDb(db), { alias: 'delta', expect, hash: sha256 });
    db.exec('DETACH DATABASE delta');
    const check = db.prepare('PRAGMA quick_check').all().map((x) => Object.values(x)[0]);
    if (check.length !== 1 || check[0] !== 'ok') throw new libraryDelta.DeltaError('target', `quick_check: ${check.slice(0, 3).join('; ')}`);
  } catch (e) {
    db.close();
    rm(out);
    throw e;
  }
  db.close();
  return r;
}

/** Fingerprint of a database file (node). */
async function fingerprintFile(file) {
  const db = openDb(file);
  try {
    return await libraryDelta.fingerprint(asyncDb(db), { hash: sha256 });
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { _: [] };
  for (const a of argv) {
    const m = /^--([^=]+)=(.*)$/.exec(a);
    if (m) out[m[1]] = m[2];
    else out._.push(a);
  }
  return out;
}

async function main() {
  const [cmd] = process.argv.slice(2);
  const args = parseArgs(process.argv.slice(3));
  if (cmd === 'stabilize') {
    const prev = readSnapshots(args['snapshots-dir'])[0] || null;
    console.log(`[library-delta] stabilize: ${prev ? `ids follow ${prev.name} (version ${prev.snapshot.version})` : 'no previous snapshot: first stable layout (book ids as built)'}`);
    const r = await stabilize({ db: path.resolve(args.db), prev: prev && prev.snapshot.layout, prevVersion: prev && prev.snapshot.version });
    const s = r.stats;
    console.log(`[library-delta] stabilize: ${s.kept} book(s) kept their ids + row blocks, ${s.moved} grew out of their block, ${s.added} new, ${s.removed} removed; high-water ${JSON.stringify(r.layout.hw)}`);
    if (args['layout-out']) fs.writeFileSync(path.resolve(args['layout-out']), JSON.stringify(r.layout));
  } else if (cmd === 'release') {
    const layout = JSON.parse(fs.readFileSync(path.resolve(args.layout), 'utf8'));
    const packages = [{ kind: 'core', file: path.resolve(args.core) }, ...(args.extended ? [{ kind: 'extended', file: path.resolve(args.extended) }] : [])];
    const r = await release({ packages, layout, previous: readSnapshots(args['snapshots-dir']), outDir: path.resolve(args['out-dir']), history: args.history != null ? Number(args.history) : 3 });
    console.log(`[library-delta] snapshot ${r.snapshot}; ${r.deltas.length} delta(s); keep ${r.keepSnapshots.join(', ')}`);
    if (args.stats) fs.writeFileSync(path.resolve(args.stats), JSON.stringify(r, null, 2) + '\n');
  } else if (cmd === 'apply') {
    const r = await applyFile({ base: path.resolve(args.base), delta: path.resolve(args.delta), out: path.resolve(args.out) });
    console.log(`[library-delta] applied: ${r.changedBooks} changed / ${r.removedBooks} removed book(s), fingerprint ok, quick_check ok (${r.ms} ms)`);
  } else {
    console.error('usage: library-delta.js stabilize --db=<full.db> [--snapshots-dir=<dir>] [--layout-out=<json>]\n' + '       library-delta.js release --core=<db> [--extended=<db>] --layout=<json> [--snapshots-dir=<dir>] --out-dir=<dir> [--stats=<json>] [--history=3]\n' + '       library-delta.js apply --base=<db> --delta=<db> --out=<db>');
    process.exit(2);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[library-delta] FAILED:', e.message);
    process.exit(1);
  });
}

module.exports = { stabilize, release, bookHashes, writeDelta, applyFile, fingerprintFile, readSnapshots, readSnapshotFile };
