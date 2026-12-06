/**
 * scripts/selftest.js section 27: incremental (delta) library updates (shared/libraryDelta.js, scripts/library-delta.js,
 * scripts/cloud-release.js deltas, shared/tabRemap.js, the app wiring in src/services/cloudLibrary.ts).
 *
 * Two real sample builds: v1 = assets/db/library.db, v2 = the sample tree with one book edited (grows inside its slack),
 * one book grown past its block, one new book and one removed book. Both go through the CI chain (stabilize -> split ->
 * release); the deltas are applied like the app does and the result must be the published package row for row.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function nodeDb(file, readOnly) {
  const origEmit = process.emitWarning;
  process.emitWarning = (w, ...r) => (String(w).includes('SQLite') ? undefined : origEmit.call(process, w, ...r));
  const { DatabaseSync } = require('node:sqlite');
  process.emitWarning = origEmit;
  return new DatabaseSync(file, readOnly ? { readOnly: true } : {});
}

/** Every table that matters, in a canonical order (links / ref_links without their meaningless ids). */
function dump(file) {
  const db = nodeDb(file, true);
  try {
    const q = (sql) => JSON.stringify(db.prepare(sql).all());
    return {
      meta: q('SELECT key, value FROM meta ORDER BY key'),
      categories: q('SELECT * FROM categories ORDER BY id'),
      books: q('SELECT * FROM books ORDER BY id'),
      toc: q('SELECT * FROM toc_nodes ORDER BY id'),
      paragraphs: q('SELECT * FROM paragraphs ORDER BY id'),
      links: q('SELECT book_a_id, line_a, book_b_id, line_b, link_type FROM links ORDER BY 1, 2, 3, 4, 5'),
      refLinks: q('SELECT base_book_id, base_start, base_end, comm_book_id, comm_start, comm_end, ref_key, link_type FROM ref_links ORDER BY 1, 2, 3, 4, 5, 6, 7, 8'),
      fts: q("SELECT rowid FROM paragraphs_fts WHERE paragraphs_fts MATCH 'שורה OR בראשית OR שבת OR חדש' ORDER BY rowid"),
      ftsRows: q('SELECT COUNT(*) AS n FROM paragraphs_fts_docsize'),
    };
  } finally {
    db.close();
  }
}

async function libraryDeltaTests({ check, ROOT }) {
  const ld = require('../shared/libraryDelta');
  const LD = require('./library-delta');
  const { splitLibrary } = require('./split-library');
  const cloudRelease = require('./cloud-release');
  const mp = require('../shared/multipart');
  const releases = require('../shared/libraryRelease');
  const { reconcileTabs } = require('../shared/tabRemap');
  const indexer = require('../shared/indexer');
  const { zipSync } = require('fflate');
  const SAMPLE_DB = path.join(ROOT, 'assets/db/library.db');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-'));
  const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
  const quiet = () => undefined;

  // ---------------------------------------------------------------------------------------------------------------
  // Pure parts
  // ---------------------------------------------------------------------------------------------------------------
  await check('delta: planLayout keeps ids of unchanged books, reuses row blocks while they fit, never reuses ids', () => {
    const first = ld.planLayout({
      categories: [{ id: 1, path: 'א' }, { id: 2, path: 'א/ב' }],
      books: [
        { id: 1, filePath: 'א/x.txt', p: [1, 100], t: [1, 10] },
        { id: 2, filePath: 'א/ב/y.txt', p: [101, 140], t: [11, 12] },
        { id: 3, filePath: 'א/ב/z.txt', p: null, t: null },
      ],
      prev: null,
    });
    assert.deepStrictEqual(first.books.map((b) => b.id), [1, 2, 3], 'first stable build: book ids as built');
    assert.strictEqual(first.layout.hw.book, 3);
    const [x, y] = first.layout.books;
    assert.strictEqual(x[2], 1, 'paragraph block of the first book starts at 1');
    assert.strictEqual(x[3], 100 + ld.slackOf(100), 'block = span + slack');
    assert.strictEqual(y[2], x[2] + x[3], 'next block after the slack');
    // v2: x grows inside its slack, y grows past it, z removed, w new; ids from a fresh build (renumbered differently).
    const second = ld.planLayout({
      categories: [{ id: 7, path: 'א/ב' }, { id: 9, path: 'א' }, { id: 10, path: 'ג' }],
      books: [
        { id: 1, filePath: 'א/ב/w.txt', p: [1, 5], t: null },
        { id: 2, filePath: 'א/x.txt', p: [6, 110], t: [1, 10] },
        { id: 3, filePath: 'א/ב/y.txt', p: [111, 200], t: [11, 12] },
      ],
      prev: first.layout,
    });
    assert.deepStrictEqual([...second.categoryIds], [[7, 2], [9, 1], [10, 3]], 'categories by path, a new one above the high-water mark');
    const byPath = Object.fromEntries(second.books.map((b, i) => [second.layout.books[i][0], b]));
    assert.strictEqual(byPath['א/x.txt'].id, 1);
    assert.strictEqual(byPath['א/ב/y.txt'].id, 2);
    assert.strictEqual(byPath['א/ב/w.txt'].id, 4, 'a new book never takes the removed book\'s id 3');
    assert.strictEqual(byPath['א/x.txt'].moved, false, 'x grew inside its slack: same block');
    assert.strictEqual(6 + byPath['א/x.txt'].pDelta, 1, 'x keeps its first paragraph id');
    assert.strictEqual(byPath['א/ב/y.txt'].moved, true, 'y outgrew its block');
    assert.ok(111 + byPath['א/ב/y.txt'].pDelta > first.layout.hw.paragraph, 'a moved block goes above the high-water mark');
    assert.deepStrictEqual(second.stats, { kept: 1, added: 1, moved: 1, removed: 1 });
    assert.throws(() => ld.planLayout({ categories: [], books: [{ id: 1, filePath: 'a', p: [1, 50], t: null }], prev: null, limit: 40 }), /limit/);
  });

  await check('delta: chooseDelta picks only a delta from the installed version / part / schema, never a failed one', () => {
    const d = { kind: 'core', fromVersion: 'v1', toVersion: 'v2', schemaVersion: indexer.SCHEMA_VERSION, totalZipBytes: 10 };
    const m = { version: 'v2', extended: {}, deltas: [d, { ...d, kind: 'extended' }] };
    const inst = { version: 'v1', part: 'core', scriptVersion: indexer.SCHEMA_VERSION, source: 'all' };
    const pick = (o) => ld.chooseDelta({ manifest: m, kind: 'core', installed: inst, schemaVersion: indexer.SCHEMA_VERSION, fullZipBytes: 100, ...o });
    assert.strictEqual(pick().reason, 'ok');
    assert.strictEqual(pick().delta, d);
    assert.strictEqual(pick({ installed: null }).reason, 'not-installed');
    assert.strictEqual(pick({ installed: { ...inst, version: 'v0' } }).reason, 'version');
    assert.strictEqual(pick({ installed: { ...inst, version: 'v2' } }).reason, 'version');
    assert.strictEqual(pick({ installed: { ...inst, part: null } }).reason, 'part', 'a monolithic install has other ids');
    assert.strictEqual(pick({ installed: { ...inst, source: 'local:x' } }).reason, 'local-build');
    assert.strictEqual(pick({ installed: { ...inst, scriptVersion: 5 } }).reason, 'schema');
    assert.strictEqual(pick({ schemaVersion: indexer.SCHEMA_VERSION - 1 }).reason, 'schema', 'an app too old for the delta');
    assert.strictEqual(pick({ fullZipBytes: 10 }).reason, 'not-smaller');
    assert.strictEqual(pick({ failed: [ld.deltaKey(d)] }).reason, 'no-deltas', 'a delta that failed in this flow is not retried');
    assert.strictEqual(ld.chooseDelta({ manifest: { version: 'v2', deltas: [] }, kind: 'core', installed: inst }).reason, 'no-deltas');
  });

  await check('delta: stageWithFallback - delta first; any failure falls back to the full package (window re-scaled); cancel / pause never do', async () => {
    const pkg = { kind: 'core', totalZipBytes: 1000 };
    const delta = { kind: 'core', fromVersion: 'a', toVersion: 'b', totalZipBytes: 100 };
    const calls = [];
    const ok = await ld.stageWithFallback({ pkg, delta, window: { offset: 0, total: 100, label: 'x' }, viaDelta: async () => calls.push('delta'), viaFull: async () => calls.push('full') });
    assert.deepStrictEqual([ok.via, ok.bytes, calls], ['delta', 100, ['delta']]);
    calls.length = 0;
    let win = null;
    const fb = await ld.stageWithFallback({
      pkg,
      delta,
      window: { offset: 50, total: 150, label: 'x' },
      viaDelta: async () => {
        throw new ld.DeltaError('base', 'mismatch');
      },
      viaFull: async (w) => {
        win = w;
        calls.push('full');
      },
      onFallback: async (e) => calls.push(`fallback:${e.code}`),
    });
    assert.deepStrictEqual(calls, ['fallback:base', 'full']);
    assert.deepStrictEqual([fb.via, fb.bytes, win], ['full', 1000, { offset: 50, total: 1050, label: 'x' }]);
    const abort = Object.assign(new Error('paused'), { paused: true });
    await assert.rejects(
      () => ld.stageWithFallback({ pkg, delta, window: null, isAbort: (e) => e.paused, viaDelta: async () => { throw abort; }, viaFull: async () => assert.fail('no fallback on pause') }),
      /paused/,
    );
    const none = await ld.stageWithFallback({ pkg, delta: null, window: null, viaDelta: async () => assert.fail(), viaFull: async () => undefined });
    assert.deepStrictEqual([none.via, none.bytes], ['full', 1000]);
  });

  await check('delta: runStagedFlow - one bar over the delta sizes, re-scaled when a delta falls back', async () => {
    const manifest = { version: 'v2', totalZipBytes: 1000, bookCount: 5, parts: [], extended: { totalZipBytes: 4000, bookCount: 50, parts: [] } };
    const state = { stage: 'full', version: 'v1', legacy: false, extendedStale: false };
    const wins = [];
    const r = await releases.runStagedFlow({
      state,
      manifest,
      plan: 'full',
      bytesOf: (p) => (p.kind === 'core' ? 100 : 400),
      stage: async (p, w) => {
        wins.push({ ...w, kind: p.kind });
        return p.kind === 'core' ? { via: 'full', bytes: 1000 } : { via: 'delta', bytes: 400 };
      },
      install: async () => undefined,
    });
    assert.deepStrictEqual(wins.map((w) => [w.kind, w.offset, w.total]), [['core', 0, 500], ['extended', 1000, 1400]]);
    assert.deepStrictEqual(r.via, { core: 'full', extended: 'delta' });
    assert.strictEqual(r.total, 1400);
    assert.deepStrictEqual(r.installed, ['core', 'extended'], 'an update stages both, then installs');
  });

  await check('tabs: id-stable update keeps tabs; renamed id follows title + folder; expansion tabs parked, restored when it is back', () => {
    const books = (list) => new Map(list.map((b) => [b.id, b]));
    const v1 = books([{ id: 1, title: 'בראשית', categoryPath: 'תנך/תורה' }, { id: 500000001, title: 'ספר חדש', categoryPath: 'תנך/תורה' }, { id: 7, title: 'כפול', categoryPath: 'א' }]);
    const tabs = [
      { tabId: 'a', bookId: 1, bookTitle: 'בראשית', currentLineIndex: 40 },
      { tabId: 'b', bookId: 500000001, bookTitle: 'ספר חדש', currentLineIndex: 3 },
      { tabId: 'c', bookId: 7, bookTitle: 'כפול', currentLineIndex: 9 },
    ];
    const same = reconcileTabs({ tabs, parked: [], prevBooks: v1, nextBooks: v1 });
    assert.strictEqual(same.changed, false, 'nothing moves when ids are stable');
    // The new core is published, the old expansion is gone (mid-update); `כפול` changed id; `בראשית` kept its id.
    const coreOnly = books([{ id: 1, title: 'בראשית', categoryPath: 'תנך/תורה' }, { id: 9, title: 'כפול', categoryPath: 'א' }, { id: 10, title: 'כפול', categoryPath: 'ב' }]);
    const mid = reconcileTabs({ tabs, parked: [], prevBooks: v1, nextBooks: coreOnly });
    assert.deepStrictEqual(mid.tabs.map((t) => [t.tabId, t.bookId, t.currentLineIndex]), [['a', 1, 40], ['c', 9, 9]], 'title + folder of the previous library decides');
    assert.deepStrictEqual(mid.parked.map((p) => p.tab.tabId), ['b']);
    // The new expansion arrives: the parked tab comes back with its reading line.
    const full = new Map([...coreOnly, [500000002, { id: 500000002, title: 'ספר חדש', categoryPath: 'תנך/תורה' }]]);
    const back = reconcileTabs({ tabs: mid.tabs, parked: mid.parked, prevBooks: coreOnly, nextBooks: full });
    assert.deepStrictEqual(back.tabs.map((t) => [t.tabId, t.bookId, t.currentLineIndex]), [['a', 1, 40], ['c', 9, 9], ['b', 500000002, 3]]);
    assert.deepStrictEqual([back.parked.length, back.restored], [0, 1]);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Two real builds through the CI chain
  // ---------------------------------------------------------------------------------------------------------------
  const src2 = path.join(tmp, 'src2');
  fs.cpSync(path.join(ROOT, 'raw_library/sample'), src2, { recursive: true });
  const bamidbar = path.join(src2, 'תנך/תורה/במדבר.txt');
  fs.appendFileSync(bamidbar, '\nשורה נוספת לבדיקת עדכון חלקי\nועוד שורה\n');
  const rh = path.join(src2, 'תלמוד בבלי/סדר מועד/ראש השנה.txt');
  fs.rmSync(rh);
  fs.writeFileSync(path.join(src2, 'תנך/תורה/ספר חדש.txt'), '<h1>ספר חדש</h1>\n<h2>פרק א</h2>\nזה ספר חדש לגמרי\n');
  const ozr = path.join(src2, 'extraBooks/אוצריא/מחשבת ישראל/מחברי זמננו/כתבי הרב קוק/אורות התשובה.txt');
  fs.appendFileSync(ozr, '\n' + Array.from({ length: 400 }, (_, i) => `שורה ארוכה מספר ${i + 1} שמגדילה את הספר מעבר לגודל השמור לו`).join('\n') + '\n');

  const dir = (n) => {
    const d = path.join(tmp, n);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const prevDir = dir('prev');
  const V1 = dir('v1');
  const V2 = dir('v2');
  fs.copyFileSync(SAMPLE_DB, path.join(V1, 'full.db'));
  const s1 = await LD.stabilize({ db: path.join(V1, 'full.db'), prev: null });
  await splitLibrary({ fullDb: path.join(V1, 'full.db'), coreOut: path.join(V1, 'core.db'), extendedOut: path.join(V1, 'ext.db') });
  const r1 = await LD.release({ packages: [{ kind: 'core', file: path.join(V1, 'core.db') }, { kind: 'extended', file: path.join(V1, 'ext.db') }], layout: s1.layout, previous: [], outDir: path.join(V1, 'out'), log: quiet });
  fs.copyFileSync(path.join(V1, 'out', r1.snapshot), path.join(prevDir, r1.snapshot));
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-db.js'), `--source=${src2}`, `--links=${path.join(ROOT, 'raw_links/sample')}`, `--out=${path.join(V2, 'full.db')}`], { stdio: 'pipe' });
  const prev = LD.readSnapshots(prevDir, quiet);
  const s2 = await LD.stabilize({ db: path.join(V2, 'full.db'), prev: prev[0].snapshot.layout, prevVersion: prev[0].snapshot.version });
  await splitLibrary({ fullDb: path.join(V2, 'full.db'), coreOut: path.join(V2, 'core.db'), extendedOut: path.join(V2, 'ext.db') });
  const r2 = await LD.release({ packages: [{ kind: 'core', file: path.join(V2, 'core.db') }, { kind: 'extended', file: path.join(V2, 'ext.db') }], layout: s2.layout, previous: prev, outDir: path.join(V2, 'out'), log: quiet, maxRatio: 0.95 });
  const deltaOf = (kind) => r2.deltas.find((d) => d.kind === kind);

  await check('delta: stabilize keeps the sample library\'s book ids and every unchanged book\'s paragraph / TOC ids across builds', () => {
    assert.deepStrictEqual(s1.stats, { kept: 0, added: 18, moved: 0, removed: 0 });
    assert.deepStrictEqual(s2.stats, { kept: 16, added: 1, moved: 1, removed: 1 }, JSON.stringify(s2.stats));
    const a = nodeDb(path.join(V1, 'full.db'), true);
    const b = nodeDb(path.join(V2, 'full.db'), true);
    try {
      const rows = (db, sql) => new Map(db.prepare(sql).all().map((r) => [r.k, JSON.stringify(r)]));
      const books1 = rows(a, 'SELECT file_path AS k, id FROM books');
      const books2 = rows(b, 'SELECT file_path AS k, id FROM books');
      let same = 0;
      for (const [k, v] of books2) if (books1.has(k)) assert.strictEqual(v, books1.get(k), `${k} kept its id`), same++;
      assert.strictEqual(same, 17);
      const newId = JSON.parse(books2.get('תנך/תורה/ספר חדש.txt')).id;
      assert.ok(newId > Math.max(...[...books1.values()].map((v) => JSON.parse(v).id)), 'the new book takes a fresh id (the removed one is never reused)');
      // Every paragraph of an unchanged book has the same id (search keyset order unchanged).
      const para = (db, file) => JSON.stringify(db.prepare('SELECT p.id, p.line_index FROM paragraphs p JOIN books k ON k.id = p.book_id WHERE k.file_path = ? ORDER BY p.id').all(file));
      for (const f of ['תנך/תורה/בראשית.txt', 'תלמוד בבלי/סדר מועד/שבת.txt', 'תנך/מפרשים/רשי על בראשית.txt']) assert.strictEqual(para(a, f), para(b, f), f);
      const first = (db, file) => db.prepare('SELECT MIN(p.id) AS m FROM paragraphs p JOIN books k ON k.id = p.book_id WHERE k.file_path = ?').get(file).m;
      assert.strictEqual(first(a, 'תנך/תורה/במדבר.txt'), first(b, 'תנך/תורה/במדבר.txt'), 'an edit inside the slack keeps the block');
      const moved = 'מחשבת ישראל/מחברי זמננו/כתבי הרב קוק/אורות התשובה.txt';
      assert.ok(first(b, moved) > s1.layout.hw.paragraph, 'a book that outgrew its block moved above the high-water mark');
      // TOC parent links follow their rows.
      const orphans = b.prepare('SELECT COUNT(*) AS n FROM toc_nodes t WHERE t.parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM toc_nodes p WHERE p.id = t.parent_id AND p.book_id = t.book_id)').get().n;
      assert.strictEqual(orphans, 0);
      assert.ok(b.prepare("SELECT rowid FROM paragraphs_fts WHERE paragraphs_fts MATCH '\"נוספת\"'").all().length > 0, 'FTS rebuilt over the new ids');
    } finally {
      a.close();
      b.close();
    }
  });

  await check('delta: release writes a snapshot + one delta per package with only the changed / removed books', () => {
    const snap = LD.readSnapshotFile(path.join(V2, 'out', r2.snapshot));
    assert.strictEqual(snap.version, r2.version);
    assert.deepStrictEqual(Object.keys(snap.packages).sort(), ['core', 'extended']);
    assert.deepStrictEqual(r2.keepSnapshots, [r2.snapshot, r1.snapshot]);
    const core = deltaOf('core');
    const ext = deltaOf('extended');
    assert.ok(core && ext, JSON.stringify(r2.skipped));
    assert.strictEqual(core.fromVersion, r1.version);
    assert.strictEqual(core.toVersion, r2.version);
    assert.deepStrictEqual([core.changedBooks, core.removedBooks], [1, 2], 'core: במדבר edited (and replaced), ראש השנה removed');
    assert.deepStrictEqual([ext.changedBooks, ext.removedBooks], [2, 1], 'extended: the new book + the grown book');
    assert.ok(core.uncompressedDbBytes < fs.statSync(path.join(V2, 'core.db')).size / 4, 'the core delta is a fraction of the package');
    assert.ok(r2.deltas.every((d) => d.schemaVersion === indexer.SCHEMA_VERSION));
  });

  const applied = (k) => path.join(V2, `applied-${k}.db`);
  await check('delta: applying each delta to the previous package == the published package (every table, FTS, fingerprint)', async () => {
    for (const [kind, base, target] of [['core', 'core.db', 'core.db'], ['extended', 'ext.db', 'ext.db']]) {
      const d = deltaOf(kind);
      const r = await LD.applyFile({ base: path.join(V1, base), delta: path.join(V2, 'out', d.file), out: applied(kind), expect: d });
      assert.strictEqual(r.changedBooks, d.changedBooks);
      const A = dump(applied(kind));
      const B = dump(path.join(V2, target));
      for (const t of Object.keys(B)) assert.strictEqual(A[t], B[t], `${kind}: ${t} differs`);
      assert.strictEqual((await LD.fingerprintFile(applied(kind))).sha256, d.targetFingerprint);
    }
    // The fingerprint queries read covering indexes only (seconds on a phone for the full library).
    const db = nodeDb(applied('core'), true);
    try {
      const plans = ['SELECT COUNT(*), SUM(id), SUM(book_id), SUM(line_index) FROM paragraphs', 'SELECT SUM(book_b_id), SUM(line_b) FROM links', 'SELECT SUM(comm_start), SUM(comm_end) FROM ref_links'].map((q) => db.prepare('EXPLAIN QUERY PLAN ' + q).all().map((x) => x.detail).join());
      for (const p of plans) assert.ok(/COVERING INDEX/.test(p), p);
    } finally {
      db.close();
    }
  });

  await check('delta: integrity failures - another base, a tampered delta, a manifest mismatch: DeltaError and no result file', async () => {
    const d = deltaOf('core');
    const deltaFile = path.join(V2, 'out', d.file);
    // 1. The installed database is not the release the delta was cut from (a row differs).
    const other = path.join(tmp, 'other-base.db');
    fs.copyFileSync(path.join(V1, 'core.db'), other);
    const w = nodeDb(other);
    w.exec("UPDATE books SET total_lines = total_lines + 1 WHERE id = (SELECT MIN(id) FROM books)");
    w.close();
    const out = path.join(tmp, 'bad.db');
    await assert.rejects(() => LD.applyFile({ base: other, delta: deltaFile, out, expect: d }), (e) => e instanceof ld.DeltaError && e.code === 'base');
    assert.ok(!fs.existsSync(out), 'nothing left behind');
    // 2. A delta with a row missing: the result's fingerprint is not the published one.
    const tampered = path.join(tmp, 'tampered.delta.db');
    fs.copyFileSync(deltaFile, tampered);
    const t = nodeDb(tampered);
    t.exec('DELETE FROM paragraphs WHERE id = (SELECT MAX(id) FROM paragraphs)');
    t.close();
    await assert.rejects(() => LD.applyFile({ base: path.join(V1, 'core.db'), delta: tampered, out, expect: d }), (e) => e instanceof ld.DeltaError && e.code === 'target');
    assert.ok(!fs.existsSync(out));
    // 3. The delta is not the one the manifest describes.
    await assert.rejects(() => LD.applyFile({ base: path.join(V1, 'core.db'), delta: deltaFile, out, expect: { ...d, targetFingerprint: '0'.repeat(64) } }), (e) => e.code === 'info');
    // 4. A failure inside the transaction rolls back (nothing half-applied stays in the copy).
    const copy = path.join(tmp, 'rollback.db');
    fs.copyFileSync(path.join(V1, 'core.db'), copy);
    const before = dump(copy);
    const db = nodeDb(copy);
    db.prepare('ATTACH DATABASE ? AS delta').run(deltaFile);
    // A failure late in the transaction (the paragraph inserts come after every delete): all of it rolls back.
    db.exec('CREATE TRIGGER boom BEFORE INSERT ON paragraphs BEGIN SELECT RAISE(ABORT, \'boom\'); END;');
    const adapter = { all: async (sql, p = []) => db.prepare(sql).all(...p), exec: async (sql) => db.exec(sql) };
    await assert.rejects(() => ld.applyDelta(adapter, { expect: d, hash: (x) => sha(x) }), (e) => e.code === 'apply');
    db.exec('DROP TRIGGER boom; DETACH DATABASE delta');
    db.close();
    const after = dump(copy);
    for (const k of Object.keys(before)) assert.strictEqual(after[k], before[k], `${k} rolled back`);
  });

  await check('delta: manifest - cloud-release lists the zipped delta parts; the app keeps valid entries and drops broken ones', async () => {
    const parts = dir('parts');
    const pkgStats = (file) => ({ ...cloudRelease.validateDb(file) });
    const statsCore = pkgStats(path.join(V2, 'core.db'));
    const statsExt = pkgStats(path.join(V2, 'ext.db'));
    const zipTo = (file, entry, outName) => fs.writeFileSync(path.join(parts, outName), Buffer.from(zipSync({ [entry]: new Uint8Array(fs.readFileSync(file)) }, { level: 9 })));
    zipTo(path.join(V2, 'core.db'), 'core_library.db', 'core_library.db.zip.part-01');
    zipTo(path.join(V2, 'ext.db'), 'extended_library.db', 'extended_library.db.zip.part-01');
    for (const d of r2.deltas) zipTo(path.join(V2, 'out', d.file), d.file, `${ld.deltaZipName(d.kind, d.fromVersion)}.part-01`);
    const manifest = await cloudRelease.buildManifest({ stats: statsCore, partsDir: parts, extended: { stats: statsExt, partsDir: parts }, sourceRepo: 'Sivan22/otzaria-library', scope: 'all', deltas: { list: r2.deltas, partsDir: parts } });
    // The extended sample package is tiny: its delta zip is not smaller than the full zip, so it is left out.
    assert.ok(manifest.deltas.some((x) => x.kind === 'core'));
    for (const x of manifest.deltas) assert.ok(x.totalZipBytes < (x.kind === 'core' ? manifest.totalZipBytes : manifest.extended.totalZipBytes));
    const checked = mp.validateCloudManifest(JSON.parse(JSON.stringify(manifest)));
    assert.deepStrictEqual(checked.deltas.map((x) => x.kind), manifest.deltas.map((x) => x.kind));
    const good = manifest.deltas[0];
    const broken = mp.validateCloudManifest({
      ...manifest,
      deltas: [good, { ...good, toVersion: 'other' }, { ...good, kind: 'extended', parts: [{ ...good.parts[0], name: 'x.part-01' }] }, { ...good, fullZipSha256: 'zz' }, good],
    });
    assert.deepStrictEqual(broken.deltas.length, 1, 'wrong target / part name / hash / duplicate are dropped, the manifest stays valid');
    assert.deepStrictEqual(mp.validateCloudManifest({ ...manifest, deltas: undefined }).deltas, [], 'older manifests: no deltas');
    // The delta view runs through the unchanged download pipeline (resumable parts, SHA-256, unzip) into its own staging DB.
    const files = new Map(fs.readdirSync(parts).map((n) => [n, fs.readFileSync(path.join(parts, n))]));
    const server = http.createServer((req, res) => {
      const name = decodeURIComponent(req.url.split('/').pop());
      const body = files.get(name);
      if (!body) {
        res.writeHead(404);
        return res.end();
      }
      const range = /bytes=(\d+)-/.exec(req.headers.range || '');
      const from = range ? Number(range[1]) : 0;
      res.writeHead(range ? 206 : 200, { 'Content-Length': body.length - from });
      res.end(body.subarray(from));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${server.address().port}/releases/download/library-latest/library-manifest.json`;
      const view = ld.deltaPackageOf(checked, checked.deltas[0]);
      assert.strictEqual(view.dbName, 'core_library.delta.db');
      const io = mp.createMemoryIO();
      await mp.stageCloudLibrary(io, view, { manifestUrl: url, dbName: view.dbName, pollMs: 1 });
      assert.ok(Buffer.from(io.files.get(view.dbName)).equals(fs.readFileSync(path.join(V2, 'out', deltaOf('core').file))), 'the staged delta is the published one');
    } finally {
      server.close();
    }
  });

  await check('delta: a release with no previous snapshot / identical version writes no delta; history caps the deltas + kept snapshots', async () => {
    const same = await LD.release({ packages: [{ kind: 'core', file: path.join(V2, 'core.db') }], layout: s2.layout, previous: LD.readSnapshots(path.join(V2, 'out'), quiet), outDir: dir('same'), log: quiet });
    assert.deepStrictEqual(same.deltas, [], 'a snapshot of the same version is never a base');
    const none = await LD.release({ packages: [{ kind: 'core', file: path.join(V2, 'core.db') }], layout: s2.layout, previous: prev, outDir: dir('none'), history: 0, log: quiet });
    assert.deepStrictEqual([none.deltas.length, none.keepSnapshots.length], [0, 1]);
  });

  await check('delta: CI wiring - snapshots fetched, ids stabilized before every export, deltas cut after the split, zipped, listed, published before the manifest', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/build-library.yml'), 'utf8');
    const at = (x) => {
      const i = wf.indexOf(x);
      assert.ok(i >= 0, `workflow lacks ${x}`);
      return i;
    };
    assert.ok(at("--pattern 'library-snapshot-*.json.gz'") < at('scripts/build-db.js --source'));
    assert.ok(at('scripts/build-db.js --source') < at('library-delta.js stabilize') && at('library-delta.js stabilize') < at('cloud-release.js validate --db="$WORK/full_library.db"'));
    assert.ok(at('library-delta.js stabilize') < at('build-book-pack.js --db='), 'the book pack ships the stable ids');
    assert.ok(!/starter/i.test(wf), 'the starter packs are gone from the workflow');
    assert.ok(at('cloud-release.js validate --db="$WORK/extended_library.db"') < at('library-delta.js release') && at('library-delta.js release') < at('zip -9 -q "${name}_library.db.zip"'));
    assert.ok(/id: deltas\n\s+continue-on-error: true/.test(wf), 'a delta failure never blocks the full release');
    assert.ok(at('--deltas="$WORK/deltas.json"') > at('library-delta.js release'));
    assert.ok(at('parts/*_library.delta.*.db.zip.part-*') < at('gh release upload "$RELEASE_TAG" library-manifest.json'), 'delta parts + snapshot before the manifest');
    assert.ok(/delta_history:/.test(wf));
  });

  await check('delta: app wiring - delta first with fallback, the active DB only copied, installed info passed, card shows the update size', () => {
    const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const cl = src('src/services/cloudLibrary.ts');
    assert.ok(/stageWithFallback\(/.test(cl) && /applyDelta\(/.test(cl) && /chooseDelta\(/.test(cl));
    assert.ok(/await base\.copy\(dbFile\(tmp\)\)/.test(cl), 'the delta is applied to a COPY in the staging name');
    assert.ok(/validateStagedCloud\(manifest\.version, tmp, partOf\(pkg, manifest\), \{ quickCheck: true \}\)/.test(cl), 'quick_check after a delta');
    assert.ok(/deltaFailed/.test(cl), 'a failed delta is not retried in the same flow');
    assert.ok(/bytesOf:/.test(cl));
    assert.ok(/extended: lib\.extended\?\.info \?\? null \}\)/.test(src('src/services/libraryActions.ts')));
    assert.ok(/deltaPlanBytes\(/.test(src('src/components/library/CloudLibraryCard.tsx')));
    const ctx = src('src/db/LibraryContext.tsx');
    assert.ok(/reconcileTabState\(prev, lib\.bookIndex\);\n\s+pruneStaleReferences/.test(ctx), 'tabs are reconciled before stale references are pruned');
  });

  fs.rmSync(tmp, { recursive: true, force: true });
}

module.exports = { libraryDeltaTests };
