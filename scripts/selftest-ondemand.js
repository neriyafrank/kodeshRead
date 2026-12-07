/**
 * Section 28: on-demand books (shared/bookPack.js). Runs the phone's exact download / import code against the sample
 * library packed with scripts/build-book-pack.js (--route-split), with a Range-serving fake network.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

async function onDemandBooksTests({ check, ROOT, openWritable, openDb }) {
  const bp = require('../shared/bookPack');
  const indexer = require('../shared/indexer');
  const sources = require('../shared/sources');
  const libraryCatalog = require('../shared/libraryCatalog');
  const { buildBookPack } = require('./build-book-pack');
  const SAMPLE_DB = path.join(ROOT, 'assets/db/library.db');
  if (!fs.existsSync(SAMPLE_DB)) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ondemand-'));
  const plain = (rows) => rows.map((r) => ({ ...r }));
  const built = buildBookPack({ db: SAMPLE_DB, out: path.join(tmp, 'pack'), routeSplit: true });
  const packBytes = fs.readFileSync(built.packFile);
  const rawIndex = JSON.parse(fs.readFileSync(built.indexFile, 'utf8'));
  const index = bp.validateBookIndex(rawIndex);
  const URL = 'https://example.test/library-latest/books.pack';
  const src = openDb(SAMPLE_DB);
  const srcAll = async (sql, params) => plain(await src.all(sql, params));

  /** A fake CDN: serves Range requests from the pack, with injectable faults. */
  const fakeNet = (o = {}) => {
    const log = [];
    let n = 0;
    return {
      log,
      io: {
        async fetchRange(url, start, end) {
          n++;
          log.push([start, end]);
          if (o.failFirst && n <= o.failFirst) throw new Error('offline');
          if (o.status && o.status !== 206) return { status: o.status, contentRange: null, bytes: new Uint8Array(0) };
          let bytes = new Uint8Array(packBytes.subarray(start, end + 1));
          const at = o.corruptAt ? o.corruptAt(start, end, n) : null;
          if (at != null) {
            bytes = Uint8Array.from(bytes);
            bytes[at - start] ^= 0xff;
          }
          if (o.short) bytes = bytes.subarray(0, bytes.length - 1);
          return { status: 206, contentRange: { start, end, total: o.total != null ? o.total : packBytes.length }, bytes };
        },
      },
    };
  };
  const newLocal = async (name) => {
    const w = openWritable(path.join(tmp, name));
    await indexer.ensureSchema(w.w, { kind: 'local' });
    const all = w.read.all;
    w.read.all = async (sql, params) => plain(await all(sql, params));
    return w;
  };
  const mapId = (id) => (index.bySource.has(id) ? index.bySource.get(id).appBookId : null);
  const importAll = async (local, ids, net = fakeNet(), extra = {}) => {
    const plan = bp.planDownload(index, ids, { installed: extra.installed });
    const res = await bp.downloadSlices({
      index,
      url: URL,
      io: net.io,
      ranges: plan.ranges,
      sleep: async () => undefined,
      isCancelled: extra.isCancelled,
      onSlice: async (entry, bytes) => {
        await bp.importBookSlice(local.w, bp.decodeSlice(bytes, entry), entry, { mapId, covered: extra.covered, dbVersion: index.dbVersion });
      },
    });
    return { plan, res };
  };
  const allIds = index.books.map((b) => b.appBookId);
  const count = async (r, sql, params) => Number(Object.values((await r.read.all(sql, params || []))[0])[0]);

  await check('on-demand: the index of the sample validates; ids, extended range, optional fields', () => {
    assert.strictEqual(index.books.length, rawIndex.books.length, 'one entry per book');
    assert.ok(index.books.every((b) => b.appBookId === (b.part === 'extended' ? b.bookId + index.extendedIdBase : b.bookId)));
    assert.ok(index.books.some((b) => b.part === 'extended') && index.books.some((b) => b.part === 'core'), 'both stages in the sample');
    assert.ok(index.books.every((b) => b.filePath && b.totalLines > 0), 'the generator now writes filePath + totalLines');
    // An index built before the optional fields existed (and without routing fields) still validates.
    const old = JSON.parse(JSON.stringify(rawIndex));
    for (const b of old.books) {
      delete b.filePath;
      delete b.totalLines;
      delete b.part;
      delete b.appBookId;
    }
    delete old.extendedIdBase;
    const o = bp.validateBookIndex(old);
    assert.ok(o.books.every((b) => b.filePath === null && b.totalLines === null && b.appBookId === b.bookId));
    assert.ok(bp.catalogDataFromIndex(o).books.every((b) => b.file_path.endsWith('.txt') && b.total_lines > 0), 'virtual path + segment count');
  });

  await check('on-demand: a damaged index is refused with a Hebrew message', () => {
    const mut = (f) => {
      const c = JSON.parse(JSON.stringify(rawIndex));
      f(c);
      return c;
    };
    for (const bad of [
      null,
      { books: 3 },
      mut((c) => (c.formatVersion = 2)),
      mut((c) => (c.packBytes = 0)),
      mut((c) => (c.books[0].sha256 = 'zz')),
      mut((c) => (c.books[0].length = 0)),
      mut((c) => (c.books[0].offset = c.packBytes)),
      mut((c) => (c.books[1].appBookId = c.books[0].appBookId)),
      mut((c) => (c.packFile = '../x')),
    ]) {
      assert.throws(() => bp.packUrlOf('https://h/x/books-index.json', bp.validateBookIndex(bad)), (e) => e.code === 'BOOKPACK_BAD_INDEX' && /[א-ת]/.test(e.message));
    }
    assert.strictEqual(bp.packUrlOf('https://h/a/b/books-index.json', index), 'https://h/a/b/books.pack');
  });

  await check('on-demand: the whole library tree comes from the index alone (catalog, pairing, commentary order)', () => {
    const data = bp.catalogDataFromIndex(index);
    const catalog = libraryCatalog.buildLibraryCatalog(data);
    const gen = index.books.find((b) => b.title === 'בראשית' && !b.isCommentary);
    const names = catalog.commentariesOf(gen.appBookId).map((c) => c.name);
    assert.ok(names.includes('רש"י') && names.includes('אונקלוס'), names.join());
    assert.deepStrictEqual(names.slice(0, 2), ['אונקלוס', 'רש"י'], 'canonical order: Onkelos, Rashi');
    for (const b of index.books) assert.strictEqual(!!catalog.isCommentary(b.appBookId), b.isCommentary, `${b.title}: index flag == catalog`);
    assert.deepStrictEqual(bp.expandWithCommentaries(catalog, [gen.appBookId], 'none'), [gen.appBookId]);
    const main = bp.expandWithCommentaries(catalog, [gen.appBookId], 'main');
    assert.strictEqual(main[0], gen.appBookId);
    assert.ok(main.length >= 2 && main.length <= 1 + bp.MAIN_COMMENTARIES);
    const all = bp.expandWithCommentaries(catalog, [gen.appBookId], 'all');
    assert.strictEqual(all.length, 1 + names.length);
    assert.deepStrictEqual(bp.expandWithCommentaries(catalog, [gen.appBookId, gen.appBookId], 'all'), all, 'no duplicates');
  });

  await check('on-demand: plan = missing slices only, coalesced Range requests (gap + size limits), unknown ids reported', () => {
    const synth = Array.from({ length: 10 }, (_, i) => ({ appBookId: i + 1, offset: i * 1000, length: 900, uncompressedBytes: 3000 }));
    const r = bp.coalesceRanges(synth, { maxGap: 150, maxRange: 1e9 });
    assert.strictEqual(r.length, 1, 'gap 100 <= 150 -> one request');
    assert.deepStrictEqual([r[0].start, r[0].end], [0, 9 * 1000 + 899]);
    assert.strictEqual(bp.coalesceRanges(synth, { maxGap: 50 }).length, 10, 'gap 100 > 50 -> one request each');
    assert.strictEqual(bp.coalesceRanges(synth, { maxGap: 150, maxRange: 2500 }).length, 5, 'a request stays under maxRange');
    assert.strictEqual(bp.coalesceRanges([{ offset: 0, length: 5000 }], { maxRange: 100 }).length, 1, 'one big slice is a request by itself');
    const some = allIds.slice(0, 4);
    const plan = bp.planDownload(index, [...some, some[0], 987654321], { installed: new Set([some[1]]) });
    assert.deepStrictEqual(plan.entries.map((e) => e.appBookId).sort(), [some[0], some[2], some[3]].sort());
    assert.deepStrictEqual(plan.unknown, [987654321]);
    assert.deepStrictEqual(plan.skipped, [some[1]]);
    assert.strictEqual(plan.bytes, plan.entries.reduce((s, e) => s + e.length, 0));
    const t = Date.now();
    const big = { byApp: new Map(), books: [] };
    for (let i = 0; i < 6137; i++) big.byApp.set(i + 1, { appBookId: i + 1, offset: i * 200000, length: 150000, uncompressedBytes: 500000 });
    bp.planDownload(big, big.byApp.keys());
    assert.ok(Date.now() - t < 200, `6,137-book plan took ${Date.now() - t}ms`);
  });

  await check('on-demand: download everything -> local database equals the source row for row (text, TOC, ref_links, links, FTS)', async () => {
    const local = await newLocal('all.db');
    const { plan, res } = await importAll(local, allIds);
    assert.deepStrictEqual(res.failed, []);
    assert.strictEqual(res.done.length, index.books.length);
    assert.strictEqual(res.bytes, plan.bytes);
    for (const e of index.books) {
      const a = (await local.read.all('SELECT title, aliases, file_path, total_lines, is_complete FROM books WHERE id = ?', [e.appBookId]))[0];
      const b = (await srcAll('SELECT title, aliases, file_path, total_lines, is_complete FROM books WHERE id = ?', [e.bookId]))[0];
      assert.deepStrictEqual(a, b, `book ${e.title}`);
      assert.deepStrictEqual(
        await local.read.all('SELECT line_index, toc_path, display_text, clean_text, is_heading FROM paragraphs WHERE book_id = ? ORDER BY line_index', [e.appBookId]),
        await srcAll('SELECT line_index, toc_path, display_text, clean_text, is_heading FROM paragraphs WHERE book_id = ? ORDER BY line_index', [e.bookId]),
        `paragraphs of ${e.title}`,
      );
      const tocOf = async (db, id, all) => {
        const rows = await all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ? ORDER BY id', [id]);
        const byId = new Map(rows.map((r) => [r.id, r]));
        return rows.map((r) => ({ level: r.level, title: r.title, ref_key: r.ref_key, start_line: r.start_line, parent: r.parent_id == null ? null : byId.get(r.parent_id).title }));
      };
      assert.deepStrictEqual(await tocOf(local, e.appBookId, local.read.all), await tocOf(src, e.bookId, srcAll), `toc of ${e.title}`);
    }
    const tuples = (rows, keys, ids) => rows.map((r) => JSON.stringify(keys.map((k) => (ids.includes(k) ? mapId(r[k]) ?? r[k] : r[k])))).sort();
    const refKeys = ['base_book_id', 'base_start', 'base_end', 'comm_book_id', 'comm_start', 'comm_end', 'ref_key', 'link_type'];
    const refSql = `SELECT ${refKeys.join(', ')} FROM ref_links`;
    const appRefs = JSON.stringify(tuples(await local.read.all(refSql), refKeys, []));
    const srcRefs = JSON.stringify(tuples(await srcAll(refSql), refKeys, ['base_book_id', 'comm_book_id']));
    assert.strictEqual(appRefs, srcRefs, 'ref_links');
    const lk = ['book_a_id', 'line_a', 'book_b_id', 'line_b', 'link_type'];
    const lSql = `SELECT ${lk.join(', ')} FROM links`;
    assert.strictEqual(JSON.stringify(tuples(await local.read.all(lSql), lk, [])), JSON.stringify(tuples(await srcAll(lSql), lk, ['book_a_id', 'book_b_id'])), 'links');
    assert.ok((await count(local, 'SELECT COUNT(*) FROM ref_links')) > 0 && (await count(local, 'SELECT COUNT(*) FROM links')) > 0, 'the sample has both kinds');
    // FTS: every paragraph indexed once; a few real tokens return the same rows as the source.
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM paragraphs_fts'), await count(local, 'SELECT COUNT(*) FROM paragraphs'));
    const words = new Set();
    for (const r of await srcAll("SELECT clean_text FROM paragraphs WHERE length(clean_text) > 40 LIMIT 400", [])) words.add(r.clean_text.split(' ')[1]);
    for (const w of [...words].filter((x) => /^[א-ת]{3,}$/.test(x)).slice(0, 12)) {
      const q = 'SELECT book_id, line_index FROM paragraphs_fts WHERE paragraphs_fts MATCH ? ORDER BY book_id, line_index';
      const a = (await local.read.all(q, [`"${w}"`])).map((r) => `${r.book_id}:${r.line_index}`);
      const b = (await srcAll(q, [`"${w}"`])).map((r) => `${mapId(r.book_id)}:${r.line_index}`);
      assert.deepStrictEqual(a.sort(), b.sort(), `FTS ${w}`);
    }
    local.raw.close();
  });

  await check('on-demand: one book = one Range request; the book opens through the router like the full library', async () => {
    const local = await newLocal('one.db');
    const gen = index.books.find((b) => b.title === 'בראשית' && !b.isCommentary);
    const net = fakeNet();
    const { res } = await importAll(local, [gen.appBookId], net);
    assert.deepStrictEqual(res.done, [gen.appBookId]);
    assert.deepStrictEqual(net.log, [[gen.offset, gen.offset + gen.length - 1]]);
    const ids = new Set(await local.read.all('SELECT id FROM books WHERE is_complete = 1').then((r) => r.map((x) => x.id)));
    const router = sources.createRouter([{ name: 'local', adapter: local.read, idBase: 0, ids }, { name: 'user', adapter: local.read, idBase: sources.USER_ID_BASE, categoryRoot: 'x' }]);
    assert.strictEqual(sources.sourceForId(router.sources, gen.appBookId).name, 'local');
    assert.strictEqual(router.forBook(gen.appBookId), local.read);
    const { loadBookIndex, resolveReference } = require('../shared/quickJump');
    const bi = await loadBookIndex(router);
    assert.strictEqual(bi.books.size, 1);
    const res2 = await resolveReference(router, bi, 'בראשית א א');
    assert.ok(res2.length && res2[0].bookId === gen.appBookId && res2[0].targetLine === 3, 'Quick Jump resolves chapter + verse on the downloaded book');
    local.raw.close();
  });

  await check('on-demand: the router asks the local database first, even for ids of a range source that is installed', () => {
    const mk = (name) => ({ all: async () => [], name });
    const core = { name: 'core', adapter: mk('core'), idBase: 0 };
    const ext = { name: 'extended', adapter: mk('ext'), idBase: sources.EXTENDED_ID_BASE };
    const user = { name: 'user', adapter: mk('user'), idBase: sources.USER_ID_BASE };
    const local = { name: 'local', adapter: mk('local'), idBase: 0, ids: new Set([7, sources.EXTENDED_ID_BASE + 3]) };
    const r = sources.createRouter([core, local, ext, user]);
    assert.strictEqual(r.forBook(7), local.adapter);
    assert.strictEqual(r.forBook(8), core.adapter);
    assert.strictEqual(r.forBook(sources.EXTENDED_ID_BASE + 3), local.adapter);
    assert.strictEqual(r.forBook(sources.EXTENDED_ID_BASE + 4), ext.adapter);
    assert.strictEqual(r.forBook(sources.USER_ID_BASE + 1), user.adapter);
    // Extended NOT installed: an extended id (not local) falls to the core source (which simply has no such book).
    const noExt = sources.createRouter([core, local, user]);
    assert.strictEqual(noExt.forBook(sources.EXTENDED_ID_BASE + 3), local.adapter);
    // Only the local source: ids it does not own are nobody's.
    assert.strictEqual(sources.sourceForId([local], 9), null);
  });

  await check('on-demand: importing a book again replaces it (update): no duplicate rows, FTS or link rows', async () => {
    const local = await newLocal('again.db');
    await importAll(local, allIds);
    const tables = ['books', 'paragraphs', 'toc_nodes', 'links', 'ref_links', 'paragraphs_fts', 'ondemand_books'];
    const before = {};
    for (const t of tables) before[t] = await count(local, `SELECT COUNT(*) FROM ${t}`);
    const gen = index.books.find((b) => b.title === 'בראשית' && !b.isCommentary);
    const { res } = await importAll(local, [gen.appBookId, gen.appBookId + 0]);
    assert.deepStrictEqual(res.done, [gen.appBookId]);
    const after = {};
    for (const t of tables) after[t] = await count(local, `SELECT COUNT(*) FROM ${t}`);
    assert.deepStrictEqual(after, before);
    // Every book twice in a row, in reverse order: still the same.
    await importAll(local, [...allIds].reverse());
    for (const t of tables) assert.strictEqual(await count(local, `SELECT COUNT(*) FROM ${t}`), before[t], t);
    local.raw.close();
  });

  await check('on-demand: removing a book removes its text / TOC / FTS; link rows to other local books stay (they serve those books)', async () => {
    const local = await newLocal('rm.db');
    await importAll(local, allIds);
    const gen = index.books.find((b) => b.title === 'בראשית' && !b.isCommentary);
    const rashi = index.books.find((b) => b.title.startsWith('רש"י על בראשית') || b.title === 'רש"י על בראשית');
    const refsBetween = await count(local, 'SELECT COUNT(*) FROM ref_links WHERE base_book_id = ? OR comm_book_id = ?', [gen.appBookId, gen.appBookId]);
    assert.ok(refsBetween > 0);
    const paras = await count(local, 'SELECT COUNT(*) FROM paragraphs');
    const own = await count(local, 'SELECT COUNT(*) FROM paragraphs WHERE book_id = ?', [gen.appBookId]);
    await bp.removeLocalBook(local.w, gen.appBookId);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM paragraphs'), paras - own);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM paragraphs_fts'), paras - own);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM books WHERE id = ?', [gen.appBookId]), 0);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM toc_nodes WHERE book_id = ?', [gen.appBookId]), 0);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM ondemand_books WHERE book_id = ?', [gen.appBookId]), 0);
    if (rashi) assert.ok((await count(local, 'SELECT COUNT(*) FROM ref_links WHERE base_book_id = ?', [gen.appBookId])) > 0, 'Rashi keeps its rows that point at the removed base (the drawer offers the download)');
    // ...and the book comes back by a plain download.
    await importAll(local, [gen.appBookId]);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM paragraphs'), paras);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM ref_links WHERE base_book_id = ? OR comm_book_id = ?', [gen.appBookId, gen.appBookId]), refsBetween);
    local.raw.close();
  });

  await check('on-demand: link rows of a book whose partner is not installed are kept (the drawer lists it as downloadable) and completed later without duplicates', async () => {
    const local = await newLocal('partner.db');
    const gen = index.books.find((b) => b.title === 'בראשית' && !b.isCommentary);
    const comms = index.books.filter((b) => b.isCommentary && /בראשית/.test(b.title));
    assert.ok(comms.length >= 1);
    await importAll(local, [gen.appBookId]);
    const partners = new Set();
    for (const r of await local.read.all('SELECT comm_book_id AS c FROM ref_links WHERE base_book_id = ?', [gen.appBookId])) partners.add(r.c);
    assert.ok([...partners].some((p) => comms.some((c) => c.appBookId === p)), 'ref_links to the not-installed commentaries are there');
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM books'), 1);
    const total = await count(local, 'SELECT COUNT(*) FROM ref_links');
    await importAll(local, comms.map((c) => c.appBookId));
    const fresh = await newLocal('partner-all.db');
    await importAll(fresh, [gen.appBookId, ...comms.map((c) => c.appBookId)]);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM ref_links'), await count(fresh, 'SELECT COUNT(*) FROM ref_links'), 'same rows whatever the order');
    assert.ok((await count(local, 'SELECT COUNT(*) FROM ref_links')) >= total);
    local.raw.close();
    fresh.raw.close();
  });

  await check('on-demand: rows whose home book lives in an installed package are not copied; a package install purges the local copies it covers', async () => {
    const coreIds = new Set(index.books.filter((b) => b.part === 'core').map((b) => b.appBookId));
    const covered = (id) => coreIds.has(id);
    const local = await newLocal('covered.db');
    // A package holds every core book: only extended books are fetched, rows homed in core books are the package's.
    const ext = index.books.filter((b) => b.part === 'extended').map((b) => b.appBookId);
    await importAll(local, ext, fakeNet(), { covered });
    for (const r of await local.read.all('SELECT book_a_id FROM links')) assert.ok(!coreIds.has(r.book_a_id), 'links homed in a core book are not copied');
    for (const r of await local.read.all('SELECT comm_book_id FROM ref_links')) assert.ok(!coreIds.has(r.comm_book_id), 'ref_links of a core commentary are not copied');
    // The other way round: everything downloaded first, the core package arrives later.
    const all = await newLocal('purge.db');
    await importAll(all, allIds);
    const extPara = await count(all, 'SELECT COUNT(*) FROM paragraphs WHERE book_id >= ?', [index.extendedIdBase]);
    const r = await bp.purgeCovered(all.w, covered);
    assert.strictEqual(r.removed, coreIds.size);
    assert.strictEqual(await count(all, 'SELECT COUNT(*) FROM paragraphs WHERE book_id < ?', [index.extendedIdBase]), 0);
    assert.strictEqual(await count(all, 'SELECT COUNT(*) FROM paragraphs'), extPara);
    assert.strictEqual(await count(all, 'SELECT COUNT(*) FROM paragraphs_fts'), extPara);
    assert.strictEqual(await count(all, 'SELECT COUNT(*) FROM ondemand_books WHERE book_id < ?', [index.extendedIdBase]), 0);
    for (const x of await all.read.all('SELECT book_a_id FROM links')) assert.ok(!coreIds.has(x.book_a_id));
    for (const x of await all.read.all('SELECT comm_book_id FROM ref_links')) assert.ok(!coreIds.has(x.comm_book_id));
    assert.strictEqual((await bp.listLocalBooks(all.w)).size, ext.length);
    local.raw.close();
    all.raw.close();
  });

  await check('on-demand: network failures: retry with backoff, then report; a server without Range is refused before any body is read', async () => {
    const gen = index.books.find((b) => b.title === 'בראשית' && !b.isCommentary);
    const local = await newLocal('net.db');
    const slept = [];
    const net = fakeNet({ failFirst: 2 });
    const plan = bp.planDownload(index, [gen.appBookId]);
    const res = await bp.downloadSlices({ index, url: URL, io: net.io, ranges: plan.ranges, sleep: async (ms) => slept.push(ms), onSlice: async (e, b) => void (await bp.importBookSlice(local.w, bp.decodeSlice(b, e), e, { mapId })) });
    assert.deepStrictEqual(res.done, [gen.appBookId]);
    assert.deepStrictEqual(slept, [1000, 2000], 'backoff 1 s, 2 s');
    const always = await bp.downloadSlices({ index, url: URL, io: fakeNet({ failFirst: 99 }).io, ranges: plan.ranges, sleep: async () => undefined, onSlice: async () => undefined });
    assert.strictEqual(always.failed.length, 1);
    assert.strictEqual(always.failed[0].entry.appBookId, gen.appBookId);
    const noRange = fakeNet({ status: 200 });
    await assert.rejects(
      bp.downloadSlices({ index, url: URL, io: noRange.io, ranges: plan.ranges, sleep: async () => undefined, onSlice: async () => undefined }),
      (e) => e.code === 'BOOKPACK_NO_RANGE' && /[א-ת]/.test(e.message),
    );
    assert.strictEqual(noRange.log.length, 1, 'a fatal answer is not retried');
    await assert.rejects(
      bp.downloadSlices({ index, url: URL, io: fakeNet({ total: packBytes.length + 5 }).io, ranges: plan.ranges, sleep: async () => undefined, onSlice: async () => undefined }),
      (e) => bp.isStaleIndex(e),
    );
    const short = await bp.downloadSlices({ index, url: URL, io: fakeNet({ short: true }).io, ranges: plan.ranges, sleep: async () => undefined, onSlice: async () => undefined });
    assert.strictEqual(short.failed.length, 1, 'a short read is retried, then reported');
    local.raw.close();
  });

  await check('on-demand: a corrupt slice is fetched again (SHA-256), a permanently corrupt one fails alone while the others import', async () => {
    const [a, b, c] = index.books.slice(0, 3);
    const local = await newLocal('sha.db');
    // The first fetch of the whole range is damaged once, the re-fetch of each slice is clean.
    const once = fakeNet({ corruptAt: (s, e, n) => (n === 1 ? b.offset + 3 : null) });
    const r1 = await importAll(local, [a.appBookId, b.appBookId, c.appBookId], once);
    assert.deepStrictEqual(r1.res.failed, []);
    assert.strictEqual(r1.res.done.length, 3);
    // Slice b is always damaged.
    const local2 = await newLocal('sha2.db');
    const bad = fakeNet({ corruptAt: (s, e) => (s <= b.offset && e >= b.offset + b.length - 1 ? b.offset + 3 : null) });
    const r2 = await importAll(local2, [a.appBookId, b.appBookId, c.appBookId], bad);
    assert.ok(r2.res.failed.some((f) => f.entry.appBookId === b.appBookId && f.error.code === 'BOOKPACK_CHECKSUM'));
    assert.ok(!r2.res.done.includes(b.appBookId));
    assert.ok(r2.res.done.includes(a.appBookId) || r2.res.done.includes(c.appBookId), 'the other books still arrive');
    assert.strictEqual(await count(local2, 'SELECT COUNT(*) FROM books WHERE id = ?', [b.appBookId]), 0, 'nothing of the corrupt book is written');
    local.raw.close();
    local2.raw.close();
  });

  await check('on-demand: cancelling stops before the next request; a failing import leaves nothing half-written', async () => {
    const local = await newLocal('cancel.db');
    let calls = 0;
    const ids = index.books.slice(0, 6).map((b) => b.appBookId);
    const plan = bp.planDownload(index, ids, { maxGap: 0, maxRange: 1 });
    assert.ok(plan.ranges.length >= 2);
    const net = fakeNet();
    await assert.rejects(
      bp.downloadSlices({
        index,
        url: URL,
        io: net.io,
        ranges: plan.ranges,
        sleep: async () => undefined,
        isCancelled: () => calls >= 1,
        onSlice: async (e, b) => {
          calls++;
          await bp.importBookSlice(local.w, bp.decodeSlice(b, e), e, { mapId });
        },
      }),
      (e) => bp.isCancelled(e),
    );
    assert.strictEqual(calls, 1);
    assert.strictEqual(net.log.length, 1);
    // A slice that fails inside the transaction rolls everything back.
    const e0 = index.books[7] || index.books[0];
    const slice = bp.decodeSlice(new Uint8Array(require('zlib').gzipSync(Buffer.from(JSON.stringify(await (async () => {
      const d = require('zlib').gunzipSync(Buffer.from(packBytes.subarray(e0.offset, e0.offset + e0.length)));
      const j = JSON.parse(d.toString('utf8'));
      j.toc.rows.push([999999, null, 1, 'x', 'x', 1], [999999, null, 1, 'dup', 'dup', 1]); // duplicate primary key
      return j;
    })()), 'utf8'))), e0);
    const before = await count(local, 'SELECT COUNT(*) FROM paragraphs');
    await assert.rejects(bp.importBookSlice(local.w, slice, e0, { mapId }));
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM paragraphs'), before);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM books WHERE id = ?', [e0.appBookId]), 0);
    assert.strictEqual(await count(local, 'SELECT COUNT(*) FROM paragraphs_fts'), before);
    // A truncated / foreign slice is refused with a Hebrew message.
    assert.throws(() => bp.decodeSlice(new Uint8Array([1, 2, 3]), e0), (e) => e.code === 'BOOKPACK_BAD_SLICE' && /[א-ת]/.test(e.message));
    local.raw.close();
  });

  await check('on-demand: the drawer offers the commentaries of a downloaded book that are still in the cloud (ranked, main ones, partial downloads)', async () => {
    const { findMissingPartners, MAIN_COMMENTARIES } = require('../shared/missingLinks');
    const local = await newLocal('missing.db');
    const gen = index.books.find((b) => b.title === 'בראשית' && !b.isCommentary);
    const comms = index.books.filter((b) => b.isCommentary && /בראשית/.test(b.title));
    await importAll(local, [gen.appBookId]);
    const ids = new Set((await local.read.all('SELECT id FROM books')).map((r) => r.id));
    const router = () => sources.createRouter([{ name: 'local', adapter: local.read, idBase: 0, ids }]);
    // A verse that has commentary units in the local database.
    const row = (await local.read.all('SELECT base_start AS l, comm_book_id AS c FROM ref_links WHERE base_book_id = ? ORDER BY base_start LIMIT 1', [gen.appBookId]))[0];
    assert.ok(row, 'the sample verse has a commentary unit');
    const rank = (id) => comms.findIndex((c) => c.appBookId === id) + 1 || Number.MAX_SAFE_INTEGER;
    const found = await findMissingPartners(router(), gen.appBookId, row.l, { cloud: index.byApp, installed: { has: (id) => ids.has(id) }, rank });
    assert.ok(found.commentaries.some((c) => c.bookId === row.c), 'the verse\'s commentary is offered');
    assert.ok(found.commentaries.every((c) => c.title && c.bytes > 0 && !ids.has(c.bookId) && c.bookId !== gen.appBookId));
    assert.ok(found.main.length >= 1 && found.main.length <= MAIN_COMMENTARIES && found.main.every((id) => found.commentaries.some((c) => c.bookId === id)));
    assert.deepStrictEqual(found.commentaries.map((c) => rank(c.bookId)), found.commentaries.map((c) => rank(c.bookId)).slice().sort((a, b) => a - b), 'canonical rank order');
    // Downloading one of them removes it from the offer; a book unknown to the cloud index is never offered.
    await importAll(local, [row.c]);
    ids.add(row.c);
    const after = await findMissingPartners(router(), gen.appBookId, row.l, { cloud: index.byApp, installed: { has: (id) => ids.has(id) }, rank });
    assert.ok(!after.commentaries.some((c) => c.bookId === row.c));
    const none = await findMissingPartners(router(), gen.appBookId, row.l, { cloud: new Map(), installed: { has: (id) => ids.has(id) } });
    assert.deepStrictEqual([none.commentaries, none.others, none.main], [[], [], []]);
    local.raw.close();
  });

  await check('on-demand: download-all strategy (slices when little is missing, the archive otherwise) + update plan by sha256', () => {
    assert.deepStrictEqual(bp.chooseDownloadAll({ missingBytes: 0 }), { mode: 'none' });
    assert.deepStrictEqual(bp.chooseDownloadAll({ missingBytes: 10 * 1024 * 1024 }), { mode: 'slices' });
    assert.deepStrictEqual(bp.chooseDownloadAll({ missingBytes: 400 * 1024 * 1024 }), { mode: 'archive' });
    assert.deepStrictEqual(bp.chooseDownloadAll({ missingBytes: 400 * 1024 * 1024, archiveAvailable: false }), { mode: 'slices' });
    // "Everything is on the device" (download buttons hidden): every index book installed, whichever database holds it.
    const every = new Set(index.books.map((x) => x.appBookId));
    assert.strictEqual(bp.allBooksInstalled(index, every), true);
    assert.strictEqual(bp.allBooksInstalled(index, new Set([...every].slice(1))), false, 'one missing book keeps the download tools');
    assert.strictEqual(bp.allBooksInstalled(index, new Set()), false);
    assert.strictEqual(bp.allBooksInstalled(null, every), false, 'no index = unknown, never "all installed"');
    assert.strictEqual(bp.allBooksInstalled({ ...index, books: [] }, every), false);
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.ok(read('src/services/bookAvailability.ts').includes('allBooksInstalled(index, lib.bookIndex.books)'));
    const dl = read('src/components/library/DownloadedBooksCard.tsx');
    assert.ok(/allInstalled \? null : <Btn label="הורד את כל הספרים"/.test(dl), 'no "download all" once everything is installed');
    const cloudCard = read('src/components/library/CloudLibraryCard.tsx');
    assert.ok(cloudCard.includes('cloud-all-installed') && cloudCard.includes("action.mode === 'update' || !everything") && cloudCard.includes("action?.mode === 'current' && !everything"), 'package downloads hidden, updates kept');
    const corpus = read('src/components/library/CorpusDownloadCard.tsx');
    assert.ok(corpus.includes('allInstalled && !lib.localIds.size') && corpus.includes('מאגרים במכשיר'), 'the corpus card only removes once everything is installed');
    const [a, b, c] = index.books;
    const installed = new Map([
      [a.appBookId, { sliceSha256: a.sha256 }],
      [b.appBookId, { sliceSha256: 'f'.repeat(64) }],
      [999, { sliceSha256: 'x' }],
    ]);
    assert.deepStrictEqual(bp.planUpdates(index, installed).map((e) => e.appBookId), [b.appBookId], 'only the book whose slice changed (books not in the index are left alone)');
    assert.ok(c);
  });

  await check('on-demand: download by corpus (מאגרים): ONE non-overlapping list, הלכה = parent of its works, commentary levels, device status', () => {
    const cd = require(path.join(ROOT, 'shared/corpusDownload.js'));
    const catalog = libraryCatalog.buildLibraryCatalog(bp.catalogDataFromIndex(index));
    const cloud = { inCloud: (id) => index.byApp.has(id) };
    const groups = cd.corpusGroups(catalog, cloud);
    const byId = new Map(groups.map((g) => [g.id, g]));
    const ids = groups.map((g) => g.id);
    // No overlap: every cloud book is in exactly one leaf; no preset duplicates a section (no "תנ"ך" twice, no "בבלי" next to "תלמוד").
    const leaves = groups.filter((g) => !g.children);
    const all = leaves.flatMap((g) => g.shelfIds);
    assert.strictEqual(new Set(all).size, all.length, 'one corpus per book');
    assert.deepStrictEqual([...all].sort((x, y) => x - y), index.books.map((b) => b.appBookId).sort((x, y) => x - y), 'the corpora cover the whole cloud library');
    assert.strictEqual(new Set(groups.map((g) => g.label)).size, groups.length, `unique labels: ${groups.map((g) => g.label).join(', ')}`);
    assert.ok(!ids.includes('talmud'), 'תלמוד is split into בבלי / ירושלמי');
    assert.deepStrictEqual(ids.slice(0, 3), ['tanach', 'mishna', 'bavli'], ids.join());
    const halacha = byId.get('halacha');
    assert.ok(halacha && halacha.children.includes('shulchan-aruch') && byId.get('shulchan-aruch').parent === 'halacha', 'שולחן ערוך is a work under הלכה');
    assert.deepStrictEqual(halacha.shelfIds, halacha.children.flatMap((id) => byId.get(id).shelfIds), 'a parent = the union of its works');
    // The full library map: the same partition, every folder in exactly one corpus.
    const counts = {};
    for (const line of fs.readFileSync(path.join(ROOT, 'otzaria_index_only.txt'), 'utf8').split('\n')) {
      if (!line.endsWith('.txt')) continue;
      const leaf = cd.leafOf(line.replace(/^\.\//, '').split('/').slice(0, -1).join('/'));
      counts[leaf] = (counts[leaf] || 0) + 1;
    }
    for (const k of ['tanach', 'mishna', 'tosefta', 'bavli', 'yerushalmi', 'midrash', 'rambam', 'shulchan-aruch', 'tur', 'halacha-other', 'responsa', 'kabbalah', 'chasidut']) assert.ok(counts[k] > 0, `full library: ${k} (${JSON.stringify(counts)})`);
    assert.ok(counts.rambam > 1000 && counts.bavli > 1000 && counts.yerushalmi > 100, JSON.stringify(counts));
    // Selection: a parent ticks all its works; tapping it again clears them; a single work = partial parent.
    let sel = cd.toggleSelection([], halacha);
    assert.deepStrictEqual(sel.sort(), [...halacha.children].sort());
    assert.strictEqual(cd.checkState(sel, halacha), 'on');
    assert.deepStrictEqual(cd.toggleSelection(sel, halacha), []);
    sel = cd.toggleSelection([], byId.get('shulchan-aruch'));
    assert.strictEqual(cd.checkState(sel, halacha), halacha.children.length > 1 ? 'some' : 'on');
    // Commentary levels: none = base, main = + top commentaries, all = + every paired one and the rest of the corpus.
    const tanach = byId.get('tanach');
    const gen = index.books.find((b) => b.title === 'בראשית' && !b.isCommentary);
    assert.ok(tanach.baseIds.includes(gen.appBookId));
    for (const g of leaves) for (const id of g.baseIds) assert.ok(!catalog.isCommentary(id), `${g.label}: base books only`);
    const none = cd.groupBookIds(catalog, tanach, 'none', cloud);
    const main = cd.groupBookIds(catalog, tanach, 'main', cloud);
    const every = cd.groupBookIds(catalog, tanach, 'all', cloud);
    assert.deepStrictEqual(none, tanach.baseIds);
    assert.ok(main.length > none.length && every.length >= main.length, `${none.length} / ${main.length} / ${every.length}`);
    assert.ok(main.includes(catalog.commentariesOf(gen.appBookId)[0].bookId), 'the first commentary (Onkelos) comes with ״עיקריים״');
    for (const c of catalog.commentariesOf(gen.appBookId)) assert.ok(every.includes(c.bookId), `${c.name} comes with ״הכל״`);
    for (const id of tanach.shelfIds) assert.ok(every.includes(id), 'the whole corpus with ״הכל״');
    const picked = cd.selectionBookIds(catalog, groups, ['tanach', 'bavli'], 'main', cloud);
    assert.strictEqual(new Set(picked).size, picked.length, 'no duplicates');
    assert.ok(picked.every((id) => index.byApp.has(id)), 'only cloud books');
    assert.deepStrictEqual(cd.selectionBookIds(catalog, groups, [], 'all', cloud), []);
    // Device status: installed / partial / none, missing bytes from the index.
    const sizeOf = (id) => index.byApp.get(id).length;
    const none0 = cd.groupStatus(main, { installed: new Set(), sizeOf });
    assert.strictEqual(none0.state, 'none');
    assert.strictEqual(none0.missingBytes, main.reduce((t, id) => t + sizeOf(id), 0));
    const part = cd.groupStatus(main, { installed: new Set([main[0]]), sizeOf });
    assert.strictEqual(part.state, 'partial');
    assert.deepStrictEqual(part.missing, main.slice(1));
    const full = cd.groupStatus(main, { installed: new Set(main), sizeOf });
    assert.strictEqual(full.state, 'installed');
    assert.strictEqual(full.missingBytes, 0);
    assert.strictEqual(cd.groupStatus([], {}).state, 'empty');
    assert.match(cd.statusText(full), /^✓ במכשיר/);
    assert.match(cd.statusText(part), /מתוך .* במכשיר · חסרים/);
    assert.match(cd.statusText(none0), /ספרים · /);
  });
}

module.exports = { onDemandBooksTests };
