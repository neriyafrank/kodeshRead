/**
 * Incremental (delta) library updates: shared by the CI pipeline (scripts/library-delta.js, scripts/cloud-release.js),
 * the app (src/services/cloudLibrary.ts) and scripts/selftest.js. Pure JS, no dependencies (SHA-256 is injected, or the
 * pure-JS one of shared/starterPacks.js).
 *
 * Why a LOGICAL (row-level) delta and not a binary diff of the database file: every cloud build re-indexes the whole
 * Otzaria tree into a fresh, VACUUMed file, so one inserted book moves every page after it. A delta is therefore a small
 * SQLite database holding, per package (core / extended), the rows of the books that changed (or were added) plus the
 * ids of the books to drop. Applied to a COPY of the installed database it yields a database whose rows are identical
 * to the published full package. That only works because ids are STABLE between builds:
 *
 *   planLayout()  (CI, `library-delta.js stabilize`) gives every category / book the id it had in the previous release
 *                 (matched by path / file_path; new ones above the high-water mark, never reusing an id), and every
 *                 book a reserved block of paragraph / TOC row ids with slack (`slackOf`): an edited book keeps its
 *                 block while it fits (search results stay in library order), else it moves above the high-water mark.
 *                 links / ref_links ids carry no meaning (never stabilized, never compared).
 *
 * Integrity on the device (applyDelta):
 *   1. the delta's parts + whole zip are SHA-256 verified by the normal download pipeline (shared/multipart.js);
 *   2. `baseFingerprint`: the installed database must be EXACTLY the release the delta was cut from;
 *   3. the delta is applied in ONE transaction to a copy (the active database is never touched);
 *   4. `targetFingerprint` = fingerprint() of the published full package, recomputed on the result; then PRAGMA
 *      quick_check (src/services/cloudLibrary.ts validateStagedCloud). Any mismatch -> the full package is downloaded.
 *
 * fingerprint() is a logical checksum that is cheap on a phone: meta + categories + books rows in full, and per table
 * COUNT / SUM of the id and key columns read from covering indexes (exact integers rendered as TEXT: node:sqlite
 * refuses integers above 2^53, expo-sqlite would round them).
 */
'use strict';

const DELTA_FORMAT = 1;
const FINGERPRINT_VERSION = 1;
/** A delta is published only when its zip is at most this fraction of the full package's zip. */
const MAX_DELTA_RATIO = 0.6;
const VERSION_RE = /^[0-9A-Za-z_-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_PART_BYTES = 2 * 1024 * 1024 * 1024 - 1;
const KINDS = ['core', 'extended'];

/** `core_library.delta.<from>.db.zip` (+ `.part-NN`). */
const deltaZipName = (kind, fromVersion) => `${kind}_library.delta.${fromVersion}.db.zip`;
const deltaPartName = (kind, fromVersion, n) => `${deltaZipName(kind, fromVersion)}.part-${String(n).padStart(2, '0')}`;
/** The delta database as cut on CI (`core_library.delta.<from>.db`). */
const deltaDbFileName = (kind, fromVersion) => `${kind}_library.delta.${fromVersion}.db`;
/** Staging name of a downloaded delta on the device (next to the staging DB, SQLite/). */
const deltaStagingName = (kind) => `${kind}_library.delta.db`;
const DELTA_PART_RE = /^(core|extended)_library\.delta\.([0-9A-Za-z_-]{1,64})\.db\.zip\.part-(\d{2,})$/;
/** Published snapshot of a release (the input of the next build's stabilize + delta steps). */
const snapshotName = (version) => `library-snapshot-${version}.json.gz`;
const SNAPSHOT_RE = /^library-snapshot-([0-9A-Za-z_-]{1,64})\.json\.gz$/;

class DeltaError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DeltaError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------------------------------------------------

/**
 * `manifest.deltas` -> the usable entries (pure). Invalid entries are DROPPED, never thrown: a broken delta must not make
 * the full library undownloadable (older apps ignore the field altogether).
 * @returns {{ deltas: object[], dropped: { index: number, reason: string }[] }}
 */
function validateDeltas(list, manifestVersion) {
  const out = [];
  const dropped = [];
  if (!Array.isArray(list)) return { deltas: out, dropped };
  const seen = new Set();
  list.forEach((d, index) => {
    try {
      out.push(validateDelta(d, manifestVersion, seen));
    } catch (e) {
      dropped.push({ index, reason: e.message });
    }
  });
  return { deltas: out, dropped };
}

function validateDelta(d, manifestVersion, seen) {
  if (!d || typeof d !== 'object') throw new Error('not an object');
  if (!KINDS.includes(d.kind)) throw new Error(`unknown kind "${d.kind}"`);
  if (Number(d.format) !== DELTA_FORMAT) throw new Error(`unsupported format ${d.format}`);
  const fromVersion = String(d.fromVersion || '');
  const toVersion = String(d.toVersion || '');
  if (!VERSION_RE.test(fromVersion)) throw new Error('bad fromVersion');
  if (toVersion !== manifestVersion) throw new Error(`toVersion ${toVersion} is not the manifest version ${manifestVersion}`);
  if (fromVersion === toVersion) throw new Error('fromVersion == toVersion');
  const key = `${d.kind}:${fromVersion}`;
  if (seen.has(key)) throw new Error(`duplicate delta ${key}`);
  const int = (k) => {
    const v = Number(d[k]);
    if (!Number.isInteger(v) || v < 0) throw new Error(`"${k}" is not a non-negative integer`);
    return v;
  };
  const hex = (k) => {
    const v = String(d[k] || '').toLowerCase();
    if (!HEX64.test(v)) throw new Error(`"${k}" is not a SHA-256`);
    return v;
  };
  if (!Array.isArray(d.parts) || !d.parts.length) throw new Error('no parts');
  const parts = d.parts.map((p, i) => {
    const m = DELTA_PART_RE.exec(String((p && p.name) || ''));
    if (!m || m[1] !== d.kind || m[2] !== fromVersion || Number(m[3]) !== i + 1) throw new Error(`unexpected part name "${p && p.name}"`);
    const sizeBytes = Number(p.sizeBytes);
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_PART_BYTES) throw new Error(`part "${p.name}" has an invalid size`);
    const sha256 = String(p.sha256 || '').toLowerCase();
    if (!HEX64.test(sha256)) throw new Error(`part "${p.name}" has no valid SHA-256`);
    return { name: p.name, sizeBytes, sha256 };
  });
  const totalZipBytes = int('totalZipBytes');
  if (parts.reduce((a, p) => a + p.sizeBytes, 0) !== totalZipBytes) throw new Error('part sizes do not add up to totalZipBytes');
  seen.add(key);
  return {
    kind: d.kind,
    format: DELTA_FORMAT,
    fromVersion,
    toVersion,
    schemaVersion: int('schemaVersion'),
    baseFingerprint: hex('baseFingerprint'),
    targetFingerprint: hex('targetFingerprint'),
    changedBooks: int('changedBooks'),
    removedBooks: int('removedBooks'),
    targetDbBytes: int('targetDbBytes'),
    uncompressedDbBytes: int('uncompressedDbBytes'),
    totalZipBytes,
    fullZipSha256: hex('fullZipSha256'),
    parts,
  };
}

/** The `meta.part` a package's database carries (a one-database release has none). */
const expectedPart = (manifest, kind) => (kind === 'extended' ? 'extended' : manifest.extended ? 'core' : null);

/**
 * Which delta (if any) upgrades the installed database of `kind` to the manifest's version (pure).
 * `installed` = the installed database's info ({ version, part, scriptVersion, source }) or null.
 * `failed` = deltaKey()s that already failed in this flow (skipped).
 * @returns {{ delta: object|null, reason: string }}  reason: ok | no-deltas | not-installed | local-build | part | version | schema | not-smaller
 */
function chooseDelta({ manifest, kind, installed, schemaVersion, fullZipBytes, failed }) {
  const skip = new Set(failed || []);
  const list = (manifest && Array.isArray(manifest.deltas) && manifest.deltas.filter((d) => d.kind === kind && !skip.has(deltaKey(d)))) || [];
  if (!list.length) return { delta: null, reason: 'no-deltas' };
  if (!installed || !installed.version) return { delta: null, reason: 'not-installed' };
  if (installed.source && /^local:/.test(String(installed.source))) return { delta: null, reason: 'local-build' };
  if ((installed.part || null) !== expectedPart(manifest, kind)) return { delta: null, reason: 'part' };
  if (installed.version === manifest.version) return { delta: null, reason: 'version' };
  const d = list.find((x) => x.fromVersion === installed.version && x.toVersion === manifest.version);
  if (!d) return { delta: null, reason: 'version' };
  if (schemaVersion != null && d.schemaVersion > schemaVersion) return { delta: null, reason: 'schema' };
  if (installed.scriptVersion != null && Number(installed.scriptVersion) !== d.schemaVersion) return { delta: null, reason: 'schema' };
  if (fullZipBytes != null && d.totalZipBytes >= fullZipBytes) return { delta: null, reason: 'not-smaller' };
  return { delta: d, reason: 'ok' };
}

/** A delta as the download pipeline sees a package (shared/multipart.js stageCloudLibrary / the streaming specs). */
function deltaPackageOf(manifest, delta) {
  return {
    kind: delta.kind,
    version: manifest.version,
    delta: true,
    fromVersion: delta.fromVersion,
    parts: delta.parts,
    totalZipBytes: delta.totalZipBytes,
    fullZipSha256: delta.fullZipSha256,
    uncompressedDbBytes: delta.uncompressedDbBytes,
    bookCount: delta.changedBooks,
    paragraphCount: 0,
    zipName: `${deltaStagingName(delta.kind)}.zip`,
    dbName: deltaStagingName(delta.kind),
  };
}

/**
 * Download bytes of a package for the progress bar of a flow: the delta's zip when one applies, else the full zip.
 * `choose(kind)` = chooseDelta(...) for that kind.
 */
function flowBytesOf(pkg, choose) {
  const c = choose ? choose(pkg.kind) : null;
  return c && c.delta ? c.delta.totalZipBytes : pkg.totalZipBytes;
}

/** Key of a delta in the download state's `deltaFailed` list: a delta that failed once is not tried again for that flow. */
const deltaKey = (d) => `${d.kind}:${d.fromVersion}:${d.toVersion}`;

/**
 * One package of a cloud flow, delta first (pure orchestration; the app passes the I/O, scripts/selftest.js fakes it):
 *   delta              the chosen delta (chooseDelta) or null
 *   viaDelta(d, win)   downloads + verifies the delta, applies it to a copy of the installed database, verifies the result
 *                      into the staging database (throws on any failure)
 *   viaFull(win)       the normal full download into the staging database
 *   isAbort(e)         cancel / pause: never a fallback, rethrown as is
 *   onFallback(e, d)   cleanup (delta bytes, half-applied copy) + recording (the flow will not try this delta again)
 * The progress window of a fallback is re-scaled to the full package (runStagedFlow re-scales the rest of the flow).
 * @returns {Promise<{ via: 'delta'|'full', bytes: number, fallback?: Error }>}
 */
async function stageWithFallback({ pkg, delta, window, viaDelta, viaFull, isAbort, onFallback }) {
  if (!delta) {
    await viaFull(window);
    return { via: 'full', bytes: pkg.totalZipBytes };
  }
  try {
    await viaDelta(delta, window);
    return { via: 'delta', bytes: delta.totalZipBytes };
  } catch (e) {
    if (isAbort && isAbort(e)) throw e;
    if (onFallback) await onFallback(e, delta);
    const win = window ? { ...window, total: window.total - delta.totalZipBytes + pkg.totalZipBytes } : window;
    await viaFull(win);
    return { via: 'full', bytes: pkg.totalZipBytes, fallback: e };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Stable id layout (CI)
// ---------------------------------------------------------------------------------------------------------------------

/** Reserved spare ids after a book's paragraph / TOC block: ~12.5% + 16, so a typical edit keeps the book in place. */
const slackOf = (span) => (span > 0 ? Math.ceil(span / 8) + 16 : 0);

/**
 * The stable layout of a fresh build (pure).
 *   categories  [{ id, path }]                 as built
 *   books       [{ id, filePath, p: [min, max] | null, t: [min, max] | null }]  as built, in build order
 *   prev        the previous release's snapshot layout (or null: first stable build)
 *   limit       ids must stay below it (EXTENDED_ID_BASE: extended ids are shifted by it)
 * @returns {{ categoryIds: Map<number, number>, books: { oldId, id, pDelta, tDelta, moved: boolean }[], layout, stats }}
 *   new row id = old row id + pDelta / tDelta (rows of a book are contiguous in a fresh build: one book per transaction).
 */
function planLayout({ categories, books, prev, limit }) {
  const lim = limit || Number.MAX_SAFE_INTEGER;
  const prevCat = new Map(prev ? prev.categories : []);
  const prevBook = new Map((prev ? prev.books : []).map((r) => [r[0], r]));
  const hw = prev ? { ...prev.hw } : { book: 0, category: 0, paragraph: 0, toc: 0 };
  if (!prev) {
    for (const c of categories) hw.category = Math.max(hw.category, c.id);
    for (const b of books) hw.book = Math.max(hw.book, b.id);
  }
  const categoryIds = new Map();
  const layoutCats = [];
  for (const c of categories) {
    let id = prev ? prevCat.get(c.path) : c.id;
    if (id == null) id = ++hw.category;
    categoryIds.set(c.id, id);
    layoutCats.push([c.path, id]);
  }
  const stats = { kept: 0, added: 0, moved: 0, removed: 0 };
  const alloc = (key, old, span) => {
    if (old && span <= old.cap) return { start: old.start, cap: old.cap, moved: false };
    if (!span) return { start: hw[key] + 1, cap: 0, moved: !!old };
    const start = hw[key] + 1;
    const cap = span + slackOf(span);
    hw[key] += cap;
    return { start, cap, moved: !!old };
  };
  const outBooks = [];
  const layoutBooks = [];
  const seen = new Set();
  for (const b of books) {
    const old = prevBook.get(b.filePath);
    seen.add(b.filePath);
    let id = prev ? (old ? old[1] : null) : b.id;
    if (id == null) id = ++hw.book;
    const pSpan = b.p ? b.p[1] - b.p[0] + 1 : 0;
    const tSpan = b.t ? b.t[1] - b.t[0] + 1 : 0;
    const p = alloc('paragraph', old ? { start: old[2], cap: old[3] } : null, pSpan);
    const t = alloc('toc', old ? { start: old[4], cap: old[5] } : null, tSpan);
    if (!old) stats.added++;
    else if (p.moved || t.moved) stats.moved++;
    else stats.kept++;
    outBooks.push({ oldId: b.id, id, pDelta: b.p ? p.start - b.p[0] : 0, tDelta: b.t ? t.start - b.t[0] : 0, moved: p.moved || t.moved });
    layoutBooks.push([b.filePath, id, p.start, p.cap, t.start, t.cap]);
  }
  for (const k of prevBook.keys()) if (!seen.has(k)) stats.removed++;
  for (const [k, v] of Object.entries(hw)) if (v >= lim) throw new Error(`stable layout: ${k} ids reached ${v} (limit ${lim})`);
  // Ids must stay unique (a duplicate file_path / path in the previous snapshot would break that).
  if (new Set(outBooks.map((b) => b.id)).size !== outBooks.length) throw new Error('stable layout: duplicate book id');
  if (new Set(layoutCats.map((c) => c[1])).size !== layoutCats.length) throw new Error('stable layout: duplicate category id');
  return { categoryIds, books: outBooks, layout: { hw, categories: layoutCats, books: layoutBooks }, stats };
}

// ---------------------------------------------------------------------------------------------------------------------
// Fingerprint (CI + device)
// ---------------------------------------------------------------------------------------------------------------------

const str = (col) => `CAST(COALESCE(SUM(${col}), 0) AS TEXT)`;
/** Each query reads one covering index (or a tiny table): seconds on a phone even for the full library. */
const AGG_QUERIES = [
  ['paragraphs', `SELECT COUNT(*) AS n, ${str('id')} AS ids, ${str('book_id')} AS books, ${str('line_index')} AS lines, CAST(COALESCE(MIN(id), 0) AS TEXT) AS lo, CAST(COALESCE(MAX(id), 0) AS TEXT) AS hi FROM paragraphs`],
  ['toc', `SELECT COUNT(*) AS n, ${str('id')} AS ids, ${str('book_id')} AS books, ${str('start_line')} AS lines, ${str('level')} AS levels FROM toc_nodes`],
  ['links_a', `SELECT COUNT(*) AS n, ${str('book_a_id')} AS books, ${str('line_a')} AS lines FROM links`],
  ['links_b', `SELECT ${str('book_b_id')} AS books, ${str('line_b')} AS lines FROM links`],
  ['ref_base', `SELECT COUNT(*) AS n, ${str('base_book_id')} AS base, ${str('comm_book_id')} AS comm, ${str('base_start')} AS bs, ${str('base_end')} AS be FROM ref_links`],
  ['ref_comm', `SELECT ${str('comm_start')} AS cs, ${str('comm_end')} AS ce FROM ref_links`],
];

const rowValues = (r, cols) => cols.map((c) => (r[c] == null ? null : typeof r[c] === 'bigint' ? String(r[c]) : r[c]));

async function defaultHash(text) {
  const { sha256Hex } = require('./starterPacks');
  return sha256Hex(new TextEncoder().encode(text));
}

/**
 * Logical checksum of a library database. `db.all(sql, params)` (async). `hash(text)` -> hex SHA-256 (default: WebCrypto /
 * pure JS). The FTS index is represented by its row count (paragraphs_fts_docsize).
 * @returns {Promise<{ sha256: string, books: number, paragraphs: number }>}
 */
async function fingerprint(db, opts) {
  const o = opts || {};
  const hash = o.hash || defaultHash;
  const has = async (name) => (await db.all('SELECT 1 AS ok FROM sqlite_master WHERE name = ?', [name])).length > 0;
  const meta = (await db.all('SELECT key, value FROM meta ORDER BY key', [])).map((r) => [r.key, r.value]);
  const categories = (await db.all('SELECT id, parent_id, name, path FROM categories ORDER BY id', [])).map((r) => rowValues(r, ['id', 'parent_id', 'name', 'path']));
  const BOOK_COLS = ['id', 'category_id', 'title', 'aliases', 'file_path', 'total_lines', 'is_complete'];
  const books = (await db.all(`SELECT ${BOOK_COLS.join(', ')} FROM books ORDER BY id`, [])).map((r) => rowValues(r, BOOK_COLS));
  const agg = {};
  for (const [name, sql] of AGG_QUERIES) {
    if (name.startsWith('ref') && !(await has('ref_links'))) continue;
    const r = (await db.all(sql, []))[0] || {};
    agg[name] = Object.keys(r)
      .sort()
      .map((k) => [k, r[k] == null ? null : String(r[k])]);
  }
  if (await has('paragraphs_fts_docsize')) agg.fts = String((await db.all('SELECT COUNT(*) AS n FROM paragraphs_fts_docsize', []))[0].n);
  const doc = JSON.stringify({ v: FINGERPRINT_VERSION, meta, categories, books, agg });
  const paragraphs = Number((agg.paragraphs || []).find((x) => x[0] === 'n')?.[1] || 0);
  return { sha256: String(await hash(doc)).toLowerCase(), books: books.length, paragraphs };
}

// ---------------------------------------------------------------------------------------------------------------------
// Delta database: shape (CI writes it, the device reads it)
// ---------------------------------------------------------------------------------------------------------------------

const DELTA_SCHEMA = `
CREATE TABLE delta_info (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE categories (id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT NOT NULL, path TEXT NOT NULL);
CREATE TABLE removed_books (id INTEGER PRIMARY KEY);
CREATE TABLE books (id INTEGER PRIMARY KEY, category_id INTEGER, title TEXT NOT NULL, aliases TEXT NOT NULL, file_path TEXT NOT NULL, total_lines INTEGER NOT NULL, is_complete INTEGER NOT NULL DEFAULT 1);
CREATE TABLE toc_nodes (id INTEGER PRIMARY KEY, book_id INTEGER, parent_id INTEGER, level INTEGER NOT NULL, title TEXT NOT NULL, ref_key TEXT NOT NULL, start_line INTEGER NOT NULL);
CREATE TABLE paragraphs (id INTEGER PRIMARY KEY, book_id INTEGER, line_index INTEGER NOT NULL, toc_path TEXT, display_text TEXT NOT NULL, clean_text TEXT NOT NULL, is_heading INTEGER DEFAULT 0);
CREATE TABLE links (book_a_id INTEGER NOT NULL, line_a INTEGER NOT NULL, book_b_id INTEGER NOT NULL, line_b INTEGER NOT NULL, link_type TEXT);
CREATE TABLE ref_links (base_book_id INTEGER NOT NULL, base_start INTEGER NOT NULL, base_end INTEGER NOT NULL, comm_book_id INTEGER NOT NULL, comm_start INTEGER NOT NULL, comm_end INTEGER NOT NULL, ref_key TEXT NOT NULL, link_type TEXT);
`;

/** Statements that turn the base database into the target (the delta attached as `a`). Order matters (see comments). */
function applyStatements(a, { fts, refLinks }) {
  const gone = `(SELECT id FROM ${a}.removed_books)`;
  const steps = [];
  // FTS rows go first, read through the content view while the paragraphs (and their category path) still exist.
  if (fts) steps.push(['fts-delete', `INSERT INTO paragraphs_fts(paragraphs_fts, rowid, clean_text, book_id, category_path, line_index) SELECT 'delete', id, clean_text, book_id, category_path, line_index FROM paragraphs_fts_source WHERE book_id IN ${gone}`]);
  steps.push(
    ['paragraphs-delete', `DELETE FROM paragraphs WHERE book_id IN ${gone}`],
    ['toc-delete', `DELETE FROM toc_nodes WHERE book_id IN ${gone}`],
    ['links-delete', `DELETE FROM links WHERE book_a_id IN ${gone}`],
  );
  if (refLinks) steps.push(['ref-links-delete', `DELETE FROM ref_links WHERE comm_book_id IN ${gone}`]);
  steps.push(
    ['books-delete', `DELETE FROM books WHERE id IN ${gone}`],
    ['categories', `DELETE FROM categories; INSERT INTO categories (id, parent_id, name, path) SELECT id, parent_id, name, path FROM ${a}.categories ORDER BY id`],
    ['books-insert', `INSERT INTO books (id, category_id, title, aliases, file_path, total_lines, is_complete) SELECT id, category_id, title, aliases, file_path, total_lines, is_complete FROM ${a}.books ORDER BY id`],
    ['toc-insert', `INSERT INTO toc_nodes (id, book_id, parent_id, level, title, ref_key, start_line) SELECT id, book_id, parent_id, level, title, ref_key, start_line FROM ${a}.toc_nodes ORDER BY id`],
    ['paragraphs-insert', `INSERT INTO paragraphs (id, book_id, line_index, toc_path, display_text, clean_text, is_heading) SELECT id, book_id, line_index, toc_path, display_text, clean_text, is_heading FROM ${a}.paragraphs ORDER BY id`],
    ['links-insert', `INSERT INTO links (book_a_id, line_a, book_b_id, line_b, link_type) SELECT book_a_id, line_a, book_b_id, line_b, link_type FROM ${a}.links ORDER BY rowid`],
  );
  if (refLinks) steps.push(['ref-links-insert', `INSERT INTO ref_links (base_book_id, base_start, base_end, comm_book_id, comm_start, comm_end, ref_key, link_type) SELECT base_book_id, base_start, base_end, comm_book_id, comm_start, comm_end, ref_key, link_type FROM ${a}.ref_links ORDER BY rowid`]);
  if (fts) steps.push(['fts-insert', `INSERT INTO paragraphs_fts(rowid, clean_text, book_id, category_path, line_index) SELECT id, clean_text, book_id, category_path, line_index FROM paragraphs_fts_source WHERE book_id IN (SELECT id FROM ${a}.books)`]);
  steps.push(['meta', `DELETE FROM meta; INSERT INTO meta (key, value) SELECT key, value FROM ${a}.meta`]);
  return steps;
}

/** The delta's `delta_info` as an object (numbers left as strings). */
async function readDeltaInfo(db, alias) {
  return Object.fromEntries((await db.all(`SELECT key, value FROM ${alias}.delta_info`, [])).map((r) => [r.key, r.value]));
}

/**
 * Applies an ATTACHED delta (`alias`) to `db` (a writable COPY of the installed database). `db` = { all(sql, params),
 * exec(sql) } (async). `expect` = the manifest's delta entry: format / kind / versions / both fingerprints must agree with
 * the delta's own info. Throws DeltaError (code: info | base | apply | target | cancelled); the copy is then useless and
 * the caller deletes it. Returns { changedBooks, removedBooks, ms }.
 */
async function applyDelta(db, opts) {
  const o = opts || {};
  const alias = o.alias || 'delta';
  const expect = o.expect || {};
  const step = o.onStep || (() => undefined);
  const cancelled = () => !!(o.isCancelled && o.isCancelled());
  const t0 = Date.now();
  let info;
  try {
    info = await readDeltaInfo(db, alias);
  } catch (e) {
    throw new DeltaError('info', `קובץ העדכון אינו תקין: ${e.message}`);
  }
  const mismatch = (k, want) => want != null && String(info[k] ?? '') !== String(want);
  if (Number(info.format) !== DELTA_FORMAT) throw new DeltaError('info', `פורמט עדכון לא נתמך (${info.format})`);
  for (const [k, want] of [['kind', expect.kind], ['fromVersion', expect.fromVersion], ['toVersion', expect.toVersion], ['baseFingerprint', expect.baseFingerprint], ['targetFingerprint', expect.targetFingerprint]]) {
    if (mismatch(k, want)) throw new DeltaError('info', `קובץ העדכון אינו תואם ל-manifest (${k})`);
  }
  step('base');
  const base = await fingerprint(db, { hash: o.hash });
  if (base.sha256 !== info.baseFingerprint) throw new DeltaError('base', 'הספרייה המותקנת שונה מהגרסה שהעדכון נבנה עבורה');
  if (cancelled()) throw new DeltaError('cancelled', 'cancelled');
  const has = async (name) => (await db.all('SELECT 1 AS ok FROM sqlite_master WHERE name = ?', [name])).length > 0;
  const steps = applyStatements(alias, { fts: await has('paragraphs_fts'), refLinks: await has('ref_links') });
  // Categories are replaced wholesale and books / rows reference each other: the package databases never enforce foreign
  // keys (node:sqlite turns them on by default).
  await db.exec('PRAGMA foreign_keys = OFF');
  await db.exec('BEGIN');
  try {
    for (const [name, sql] of steps) {
      if (cancelled()) throw new DeltaError('cancelled', 'cancelled');
      step(name);
      await db.exec(sql);
    }
    await db.exec('COMMIT');
  } catch (e) {
    try {
      await db.exec('ROLLBACK');
    } catch {
      // the transaction may already be gone
    }
    if (e instanceof DeltaError) throw e;
    throw new DeltaError('apply', `החלת העדכון נכשלה: ${e.message}`);
  }
  step('target');
  const target = await fingerprint(db, { hash: o.hash });
  if (target.sha256 !== info.targetFingerprint) throw new DeltaError('target', 'בדיקת השלמות לאחר העדכון נכשלה');
  return { changedBooks: Number(info.changedBooks || 0), removedBooks: Number(info.removedBooks || 0), ms: Date.now() - t0 };
}

// ---------------------------------------------------------------------------------------------------------------------
// Snapshots (CI)
// ---------------------------------------------------------------------------------------------------------------------

/** Validates a parsed library snapshot (throws). */
function validateSnapshot(s) {
  if (!s || typeof s !== 'object' || s.format !== DELTA_FORMAT) throw new Error('not a library snapshot (format)');
  if (!VERSION_RE.test(String(s.version || ''))) throw new Error('snapshot has no valid version');
  const L = s.layout;
  if (!L || !L.hw || !Array.isArray(L.categories) || !Array.isArray(L.books)) throw new Error('snapshot has no layout');
  for (const k of ['book', 'category', 'paragraph', 'toc']) if (!Number.isInteger(L.hw[k])) throw new Error(`snapshot layout hw.${k} missing`);
  for (const [kind, p] of Object.entries(s.packages || {})) {
    if (!KINDS.includes(kind)) throw new Error(`snapshot package "${kind}"`);
    if (!HEX64.test(String(p.fingerprint || ''))) throw new Error(`snapshot ${kind} has no fingerprint`);
    if (!Array.isArray(p.books)) throw new Error(`snapshot ${kind} has no books`);
  }
  return s;
}

/**
 * Which books a delta from `prevBooks` ([[id, hash]]) to `nextBooks` (Map id -> hash) must carry (pure):
 * changed = new or different hash; removed = every base id whose rows must go (gone + changed).
 */
function diffBooks(prevBooks, nextBooks) {
  const prev = new Map(prevBooks);
  const changed = [];
  const removed = [];
  for (const [id, h] of nextBooks) {
    if (prev.get(id) !== h) {
      changed.push(id);
      if (prev.has(id)) removed.push(id);
    }
  }
  for (const id of prev.keys()) if (!nextBooks.has(id)) removed.push(id);
  return { changed: changed.sort((a, b) => a - b), removed: removed.sort((a, b) => a - b) };
}

module.exports = {
  DELTA_FORMAT,
  FINGERPRINT_VERSION,
  MAX_DELTA_RATIO,
  DELTA_SCHEMA,
  DELTA_PART_RE,
  SNAPSHOT_RE,
  DeltaError,
  deltaZipName,
  deltaPartName,
  deltaDbFileName,
  deltaStagingName,
  snapshotName,
  validateDeltas,
  chooseDelta,
  deltaKey,
  stageWithFallback,
  expectedPart,
  deltaPackageOf,
  flowBytesOf,
  slackOf,
  planLayout,
  fingerprint,
  applyStatements,
  readDeltaInfo,
  applyDelta,
  validateSnapshot,
  diffBooks,
};
