#!/usr/bin/env node
/**
 * Book-pack generator (additive artifact for future on-demand book loading via HTTP Range requests).
 *
 *   node scripts/build-book-pack.js [--db=assets/db/library.db] [--out=dist/book-pack] [--route-split]
 *
 * Reads a finished library database and writes two files into --out:
 *
 *   books.pack        every book as ONE independent gzip member (level 9, UTF-8 JSON), concatenated back to back
 *                     in ascending bookId order. A slice is fetched with `Range: bytes=offset-(offset+length-1)`
 *                     and decoded on its own. No FTS5 data is inside.
 *   books-index.json  compact catalog + the byte table (offset / length / uncompressedBytes / sha256 of the
 *                     COMPRESSED slice) + whole-pack size and SHA-256.
 *
 * Slice JSON (formatVersion 1; rows are arrays in the listed column order = the library.db column model):
 *   { formatVersion, dbVersion,
 *     book:       { id, categoryId, title, aliases, filePath, totalLines, isComplete },
 *     categories: [ { id, parentId, name, path } ]                 root -> leaf chain of the book's category,
 *     paragraphs: { columns: [id,line_index,toc_path,display_text,clean_text,is_heading], rows },   by line_index
 *     toc:        { columns: [id,parent_id,level,title,ref_key,start_line], rows },                 by id
 *     links:      { columns: [id,book_a_id,line_a,book_b_id,line_b,link_type], out, in },           book is A / book is B
 *     refLinks:   { columns: [id,base_book_id,base_start,base_end,comm_book_id,comm_start,comm_end,ref_key,link_type],
 *                   asBase, asCommentary } }                                        commentaries ON this book / books this one comments on
 * Ids inside a slice are the ids of the source database. With --route-split (the cloud build packs the full
 * library BEFORE it is split into core + extended) each index entry also carries `part` and `appBookId`, the id the
 * app routes by (core: as built; extended: + extendedIdBase); map a partner id through its own index entry.
 *
 * Index entry: { bookId, [part, appBookId], title, category, [filePath, totalLines], role, isCommentary, segmentCount, offset,
 * length, uncompressedBytes, sha256 } (`filePath` / `totalLines` are optional: shared/bookPack.js validateBookIndex).
 *
 * Fails when books.pack would exceed 1.9 GiB (GitHub Releases rejects assets of 2 GiB). Node built-ins only.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { openDb } = require('./build-db');
const libraryCatalog = require('../shared/libraryCatalog');
const coreLibrary = require('../shared/coreLibrary');

const ROOT = path.resolve(__dirname, '..');
const FORMAT_VERSION = 1;
const MAX_PACK_BYTES = Math.floor(1.9 * 1024 * 1024 * 1024);

const COLUMNS = {
  paragraphs: ['id', 'line_index', 'toc_path', 'display_text', 'clean_text', 'is_heading'],
  toc: ['id', 'parent_id', 'level', 'title', 'ref_key', 'start_line'],
  links: ['id', 'book_a_id', 'line_a', 'book_b_id', 'line_b', 'link_type'],
  refLinks: ['id', 'base_book_id', 'base_start', 'base_end', 'comm_book_id', 'comm_start', 'comm_end', 'ref_key', 'link_type'],
};

function parseArgs(argv) {
  const a = { db: path.join(ROOT, 'assets', 'db', 'library.db'), out: path.join(ROOT, 'dist', 'book-pack'), routeSplit: false, help: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') a.help = true;
    else if (arg === '--route-split') a.routeSplit = true;
    else if (arg.startsWith('--db=')) a.db = path.resolve(arg.slice(5));
    else if (arg.startsWith('--out=')) a.out = path.resolve(arg.slice(6));
    else throw new Error(`unknown argument: ${arg}`);
  }
  return a;
}

const toRows = (list, cols) => list.map((r) => cols.map((c) => r[c]));

/** gzip level 9 with zlib's header (mtime 0): the same book always yields the same bytes. */
const gzip = (buf) => zlib.gzipSync(buf, { level: 9 });
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * @param {{ db: string, out: string, routeSplit?: boolean, maxPackBytes?: number, log?: (s: string) => void }} o
 * @returns {{ index: object, report: object, packFile: string, indexFile: string }}
 */
function buildBookPack(o) {
  const log = o.log || (() => {});
  const maxPack = o.maxPackBytes || MAX_PACK_BYTES;
  if (!fs.existsSync(o.db)) throw new Error(`database not found: ${o.db}`);
  fs.mkdirSync(o.out, { recursive: true });
  const packFile = path.join(o.out, 'books.pack');
  const indexFile = path.join(o.out, 'books-index.json');
  const tmpPack = packFile + '.tmp';
  for (const f of [tmpPack, packFile, indexFile]) if (fs.existsSync(f)) fs.unlinkSync(f);

  const db = openDb(o.db);
  let fd = null;
  try {
    const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((r) => [r.key, r.value]));
    const categories = db.prepare('SELECT id, parent_id, name, path FROM categories ORDER BY id').all();
    const books = db.prepare('SELECT id, category_id, title, aliases, file_path, total_lines, is_complete FROM books ORDER BY id').all();
    const catById = new Map(categories.map((c) => [c.id, c]));
    const hasRefLinks = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = 'ref_links'").all().length > 0;

    // Roles / commentary flags: the same pairing + classification the app's library catalog uses.
    const catalog = libraryCatalog.buildLibraryCatalog({ categories, books });
    const catPath = (id) => (catById.get(id) ? catById.get(id).path : '');
    const part = {};
    if (o.routeSplit) {
      const sel = coreLibrary.selectCoreBooks(
        books.map((b) => ({ id: b.id, title: b.title, aliases: String(b.aliases || '').split('|').filter(Boolean), filePath: b.file_path, categoryPath: catPath(b.category_id) })),
      );
      for (const b of books) part[b.id] = sel.ids.has(b.id) ? 'core' : 'extended';
    }

    const q = {
      paragraphs: db.prepare(`SELECT ${COLUMNS.paragraphs.join(', ')} FROM paragraphs WHERE book_id = ? ORDER BY line_index, id`),
      toc: db.prepare(`SELECT ${COLUMNS.toc.join(', ')} FROM toc_nodes WHERE book_id = ? ORDER BY id`),
      linksOut: db.prepare(`SELECT ${COLUMNS.links.join(', ')} FROM links WHERE book_a_id = ? ORDER BY id`),
      linksIn: db.prepare(`SELECT ${COLUMNS.links.join(', ')} FROM links WHERE book_b_id = ? ORDER BY id`),
      asBase: hasRefLinks ? db.prepare(`SELECT ${COLUMNS.refLinks.join(', ')} FROM ref_links WHERE base_book_id = ? ORDER BY id`) : null,
      asComm: hasRefLinks ? db.prepare(`SELECT ${COLUMNS.refLinks.join(', ')} FROM ref_links WHERE comm_book_id = ? ORDER BY id`) : null,
    };

    fd = fs.openSync(tmpPack, 'w');
    const packHash = crypto.createHash('sha256');
    let offset = 0;
    const entries = [];
    for (const b of books) {
      const chain = [];
      for (let c = catById.get(b.category_id), n = 0; c && n < 50; c = c.parent_id != null ? catById.get(c.parent_id) : null, n++) {
        chain.unshift({ id: c.id, parentId: c.parent_id, name: c.name, path: c.path });
      }
      const paragraphs = q.paragraphs.all(b.id);
      const toc = q.toc.all(b.id);
      const linksOut = q.linksOut.all(b.id);
      const linksIn = q.linksIn.all(b.id);
      const asBase = q.asBase ? q.asBase.all(b.id) : [];
      const asComm = q.asComm ? q.asComm.all(b.id) : [];
      const slice = {
        formatVersion: FORMAT_VERSION,
        dbVersion: meta.db_version || '',
        book: { id: b.id, categoryId: b.category_id, title: b.title, aliases: b.aliases, filePath: b.file_path, totalLines: b.total_lines, isComplete: b.is_complete },
        categories: chain,
        paragraphs: { columns: COLUMNS.paragraphs, rows: toRows(paragraphs, COLUMNS.paragraphs) },
        toc: { columns: COLUMNS.toc, rows: toRows(toc, COLUMNS.toc) },
        links: { columns: COLUMNS.links, out: toRows(linksOut, COLUMNS.links), in: toRows(linksIn, COLUMNS.links) },
        refLinks: { columns: COLUMNS.refLinks, asBase: toRows(asBase, COLUMNS.refLinks), asCommentary: toRows(asComm, COLUMNS.refLinks) },
      };
      const raw = Buffer.from(JSON.stringify(slice), 'utf8');
      const gz = gzip(raw);
      if (offset + gz.length > maxPack) {
        throw new Error(`books.pack would exceed the ${(maxPack / 1024 ** 3).toFixed(2)} GiB limit (GitHub Releases rejects assets of 2 GiB) at book ${b.id} "${b.title}" (${offset + gz.length} bytes). Split the pack or raise the budget deliberately.`);
      }
      fs.writeSync(fd, gz);
      packHash.update(gz);
      const role = catalog.roleOf(b.id) || 'base';
      entries.push({
        bookId: b.id,
        ...(o.routeSplit ? { part: part[b.id], appBookId: part[b.id] === 'extended' ? b.id + coreLibrary.EXTENDED_ID_BASE : b.id } : {}),
        title: b.title,
        category: catPath(b.category_id),
        // Optional (an index built before they existed lacks them): the real file_path and the line count, so the app can
        // match a book it lists against one it already has without downloading it.
        filePath: b.file_path,
        totalLines: b.total_lines,
        role,
        isCommentary: !!catalog.isCommentary(b.id),
        segmentCount: paragraphs.length,
        offset,
        length: gz.length,
        uncompressedBytes: raw.length,
        sha256: sha256(gz),
      });
      offset += gz.length;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPack, packFile);

    const index = {
      formatVersion: FORMAT_VERSION,
      generatedAt: new Date().toISOString(),
      dbVersion: meta.db_version || '',
      dbBuiltAt: meta.built_at || '',
      source: meta.source || '',
      packFile: 'books.pack',
      packBytes: offset,
      packSha256: packHash.digest('hex'),
      bookCount: entries.length,
      ...(o.routeSplit ? { extendedIdBase: coreLibrary.EXTENDED_ID_BASE } : {}),
      books: entries,
    };
    const indexJson = JSON.stringify(index);
    fs.writeFileSync(indexFile, indexJson);

    const sizes = entries.map((e) => e.length).sort((a, b) => a - b);
    const pct = (p) => (sizes.length ? sizes[Math.min(sizes.length - 1, Math.max(0, Math.ceil(p * sizes.length) - 1))] : 0);
    const median = sizes.length ? (sizes.length % 2 ? sizes[(sizes.length - 1) / 2] : (sizes[sizes.length / 2 - 1] + sizes[sizes.length / 2]) / 2) : 0;
    const report = {
      packBytes: offset,
      indexBytes: Buffer.byteLength(indexJson),
      indexGzipBytes: zlib.gzipSync(indexJson, { level: 9 }).length,
      bookCount: entries.length,
      min: sizes[0] || 0,
      median,
      p95: pct(0.95),
      max: sizes[sizes.length - 1] || 0,
      top5: [...entries].sort((a, b) => b.length - a.length).slice(0, 5).map((e) => ({ bookId: e.bookId, title: e.title, bytes: e.length })),
    };
    log(formatReport(report));
    return { index, report, packFile, indexFile };
  } finally {
    if (fd !== null) fs.closeSync(fd);
    try {
      if (fs.existsSync(tmpPack)) fs.unlinkSync(tmpPack);
    } catch {}
    db.close();
  }
}

function formatReport(r) {
  const kb = (n) => (n / 1024).toFixed(1);
  return [
    '[book-pack] size report',
    `  books.pack:        ${(r.packBytes / 1024 / 1024).toFixed(2)} MB (${r.packBytes} bytes)`,
    `  books-index.json:  ${kb(r.indexBytes)} KB raw, ${kb(r.indexGzipBytes)} KB gzipped`,
    `  books:             ${r.bookCount}`,
    `  slice (compressed): min ${kb(r.min)} KB, median ${kb(r.median)} KB, p95 ${kb(r.p95)} KB, max ${kb(r.max)} KB`,
    '  top 5 largest slices:',
    ...r.top5.map((t, i) => `    ${i + 1}. bookId ${t.bookId} (${t.title}): ${kb(t.bytes)} KB`),
  ].join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
    return;
  }
  const t0 = Date.now();
  const { index, packFile, indexFile } = buildBookPack({ db: args.db, out: args.out, routeSplit: args.routeSplit, log: console.log });
  console.log(`[book-pack] wrote ${path.relative(process.cwd(), packFile)} + ${path.relative(process.cwd(), indexFile)} (db ${index.dbVersion}, ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '\n### Book pack\n\n```\n' + formatReport(buildSummaryReport(index)) + '\n```\n');
  }
}

/** Report rebuilt from the index (the step summary needs no second pass over the database). */
function buildSummaryReport(index) {
  const sizes = index.books.map((e) => e.length).sort((a, b) => a - b);
  const at = (p) => sizes[Math.min(sizes.length - 1, Math.max(0, Math.ceil(p * sizes.length) - 1))] || 0;
  const median = sizes.length ? (sizes.length % 2 ? sizes[(sizes.length - 1) / 2] : (sizes[sizes.length / 2 - 1] + sizes[sizes.length / 2]) / 2) : 0;
  const json = JSON.stringify(index);
  return {
    packBytes: index.packBytes,
    indexBytes: Buffer.byteLength(json),
    indexGzipBytes: zlib.gzipSync(json, { level: 9 }).length,
    bookCount: index.bookCount,
    min: sizes[0] || 0,
    median,
    p95: at(0.95),
    max: sizes[sizes.length - 1] || 0,
    top5: [...index.books].sort((a, b) => b.length - a.length).slice(0, 5).map((e) => ({ bookId: e.bookId, title: e.title, bytes: e.length })),
  };
}

module.exports = { buildBookPack, formatReport, FORMAT_VERSION, MAX_PACK_BYTES, COLUMNS };

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`[book-pack] ERROR: ${e.message}`);
    process.exit(1);
  }
}
