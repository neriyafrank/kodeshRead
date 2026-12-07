/**
 * On-demand books: the app's only book-delivery infrastructure besides the all-in-one archives.
 *
 * The cloud build publishes `books.pack` (every book as ONE independent gzip member, back to back) and
 * `books-index.json` (catalog + byte table, scripts/build-book-pack.js) on the `library-latest` release. The app
 * loads the index (a few MB, cached), shows the WHOLE library tree from it (installed or downloadable), and loads a
 * book with one HTTP Range request when it is opened, picked or part of a multi-select / "download all".
 *
 *   index          validateBookIndex()        untrusted JSON -> normalized index (optional fields tolerated)
 *   catalog        catalogDataFromIndex()     the same { categories, books } rows shared/libraryCatalog.js reads
 *   plan           planDownload()             wanted books -> missing slices -> coalesced Range requests
 *                  expandWithCommentaries()   base books + none / main / all commentaries (catalog pairing)
 *                  chooseDownloadAll()        slices vs the all-in-one archive (same ids either way)
 *   transfer       downloadSlices()           Range -> size / Content-Range / SHA-256 per slice -> onSlice()
 *   import         importBookSlice()          ONE transaction into local_library.db (writer adapter of indexer.js)
 *                  removeLocalBook() / purgeCovered() / listLocalBooks()
 *
 * Ids: every book keeps the id the app routes by (`appBookId` of the index: core as built, extended + EXTENDED_ID_BASE),
 * in the local database exactly as in core_library.db / extended_library.db, so tabs, history and links never change
 * when a book arrives by another route. A book lives in exactly ONE database: the router (shared/sources.js) asks the
 * local database first (its `ids`), and a full package that is installed later removes the local copies it covers
 * (`purgeCovered`). Link rows follow the build's home rule (links: book_a, ref_links: the commentary): rows whose home
 * is a book of an installed package are not copied (the package has them).
 *
 * Pure JS over injected io / adapters: the self-tests run the phone's exact code on in-memory node:sqlite databases.
 */
'use strict';

const INDEX_FORMAT = 1;
const SLICE_FORMAT = 1;
const EXTENDED_ID_BASE = 500000000;
const INSERT_BATCH = 150;
const FTS_BATCH = 2000;

/** Neighbouring slices closer than this are fetched with one Range request (one CDN round trip instead of two). */
const MAX_GAP_BYTES = 128 * 1024;
/** A coalesced request never exceeds this (a drop wastes at most this much), except for one slice that is bigger itself. */
const MAX_RANGE_BYTES = 6 * 1024 * 1024;
/** Missing slices up to this size are fetched one by one when the user asks for everything; more = the archive. */
const SLICES_MAX_BYTES = 150 * 1024 * 1024;
/** "Main commentaries" = the first N of the catalog's canonical commentary order (Onkelos, Rashi, ...). */
const MAIN_COMMENTARIES = 3;
const FETCH_ATTEMPTS = 4;
const VERIFY_RETRIES = 2;

class BookPackError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = 'BookPackError';
    this.code = code;
    Object.assign(this, extra || {});
  }
}
/** The published index does not describe the published pack any more (the pack was replaced between the two uploads). */
class StaleIndexError extends BookPackError {
  constructor(message, extra) {
    super('BOOKPACK_STALE_INDEX', message, extra);
  }
}
class CancelledError extends BookPackError {
  constructor() {
    super('BOOKPACK_CANCELLED', 'ההורדה בוטלה');
  }
}
const isCancelled = (e) => !!e && e.code === 'BOOKPACK_CANCELLED';
const isStaleIndex = (e) => !!e && e.code === 'BOOKPACK_STALE_INDEX';

// ---------------------------------------------------------------------------
// Bytes: gunzip + SHA-256 (WebCrypto when there is one, else pure JS: Hermes has none)
// ---------------------------------------------------------------------------

let fflateModule = null;
function fflate() {
  if (!fflateModule) fflateModule = require('fflate');
  return fflateModule;
}
const utf8Decode = (bytes) => (typeof TextDecoder === 'function' ? new TextDecoder('utf-8').decode(bytes) : fflate().strFromU8(bytes));
const hex = (u8) => Array.from(u8, (x) => x.toString(16).padStart(2, '0')).join('');

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 as a generator that yields every `BLOCKS_PER_TURN` blocks, so a slow engine (Hermes, no WebCrypto) can give the UI turns. */
const BLOCKS_PER_TURN = 8192; // 512 KB
function* sha256Steps(bytes) {
  const len = bytes.length;
  const full = len - (len % 64);
  const tail = new Uint8Array(((len - full + 9 + 63) >> 6) << 6);
  tail.set(bytes.subarray(full));
  tail[len - full] = 0x80;
  const tview = new DataView(tail.buffer);
  tview.setUint32(tail.length - 8, Math.floor(len / 0x20000000), false);
  tview.setUint32(tail.length - 4, (len << 3) >>> 0, false);
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const block = (view, off) => {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    const s = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i++) h[i] = (h[i] + s[i]) | 0;
  };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let off = 0, n = 0; off < full; off += 64) {
    block(view, off);
    if (++n % BLOCKS_PER_TURN === 0) yield;
  }
  for (let off = 0; off < tail.length; off += 64) block(tview, off);
  return h.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}

function sha256Js(bytes) {
  const it = sha256Steps(bytes);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
  }
}

/** WebCrypto when there is one; else the pure-JS hash, giving `yieldFn` a turn every 512 KB (the UI stays live). */
async function sha256Hex(bytes, yieldFn) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle) return hex(new Uint8Array(await subtle.digest('SHA-256', bytes)));
  if (!yieldFn || bytes.length < 2 * BLOCKS_PER_TURN * 64) return sha256Js(bytes);
  const it = sha256Steps(bytes);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
    await yieldFn();
  }
}

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

const isInt = (n) => Number.isInteger(n);
const str = (v) => (typeof v === 'string' ? v : '');

/**
 * books-index.json (untrusted network data) -> normalized index. Unknown extra fields are ignored; the optional ones
 * (`filePath`, `totalLines`, `part`, `appBookId`) may be missing (an index built before they existed).
 * @returns {{ formatVersion, dbVersion, dbBuiltAt, packFile, packBytes, packSha256, extendedIdBase, books: object[], byApp: Map<number, object>, bySource: Map<number, object> }}
 */
function validateBookIndex(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.books)) throw new BookPackError('BOOKPACK_BAD_INDEX', 'אינדקס הספרים פגום (אין רשימת ספרים)');
  if (json.formatVersion !== INDEX_FORMAT) throw new BookPackError('BOOKPACK_BAD_INDEX', `גרסת אינדקס הספרים (${json.formatVersion}) אינה נתמכת: עדכנו את האפליקציה`);
  if (!isInt(json.packBytes) || json.packBytes <= 0) throw new BookPackError('BOOKPACK_BAD_INDEX', 'אינדקס הספרים פגום (גודל החבילה)');
  const base = isInt(json.extendedIdBase) ? json.extendedIdBase : EXTENDED_ID_BASE;
  const books = [];
  const byApp = new Map();
  const bySource = new Map();
  for (const b of json.books) {
    if (!b || !isInt(b.bookId) || !isInt(b.offset) || !isInt(b.length) || b.offset < 0 || b.length <= 0 || typeof b.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(b.sha256)) {
      throw new BookPackError('BOOKPACK_BAD_INDEX', 'אינדקס הספרים פגום (רשומת ספר)');
    }
    if (b.offset + b.length > json.packBytes) throw new BookPackError('BOOKPACK_BAD_INDEX', `אינדקס הספרים פגום (ספר ${b.bookId} חורג מהחבילה)`);
    const part = b.part === 'core' || b.part === 'extended' ? b.part : null;
    const appBookId = isInt(b.appBookId) ? b.appBookId : part === 'extended' ? b.bookId + base : b.bookId;
    if (byApp.has(appBookId) || bySource.has(b.bookId)) throw new BookPackError('BOOKPACK_BAD_INDEX', `אינדקס הספרים פגום (מזהה כפול ${appBookId})`);
    const e = {
      bookId: b.bookId,
      appBookId,
      part,
      title: str(b.title),
      category: str(b.category),
      role: str(b.role) || 'base',
      isCommentary: !!b.isCommentary,
      segmentCount: isInt(b.segmentCount) ? b.segmentCount : 0,
      offset: b.offset,
      length: b.length,
      uncompressedBytes: isInt(b.uncompressedBytes) ? b.uncompressedBytes : b.length * 4,
      sha256: b.sha256,
      filePath: typeof b.filePath === 'string' && b.filePath ? b.filePath : null,
      totalLines: isInt(b.totalLines) ? b.totalLines : null,
    };
    books.push(e);
    byApp.set(appBookId, e);
    bySource.set(e.bookId, e);
  }
  return {
    formatVersion: INDEX_FORMAT,
    dbVersion: str(json.dbVersion),
    dbBuiltAt: str(json.dbBuiltAt),
    packFile: str(json.packFile) || 'books.pack',
    packBytes: json.packBytes,
    packSha256: str(json.packSha256),
    extendedIdBase: base,
    books,
    byApp,
    bySource,
  };
}

/** Same pack file name rule as a sibling asset: `<index url minus its file name>/<packFile>` (`/` in packFile is refused). */
function packUrlOf(indexUrl, index) {
  if (!/^[\w.-]+$/.test(index.packFile)) throw new BookPackError('BOOKPACK_BAD_INDEX', 'שם קובץ החבילה באינדקס אינו תקין');
  return String(indexUrl).replace(/[^/]*$/, '') + index.packFile;
}

/** file_path the app shows for a book it has not loaded: the real one when the index has it, else folder + title. */
const virtualFilePath = (e) => e.filePath || `${e.category}/${e.title}.txt`;

/**
 * The rows shared/libraryCatalog.js (tree, pairing, commentary order) reads, built from the index alone. Ids are the
 * app ids; category ids are synthetic (a category is identified by its path).
 * @returns {{ categories: {id, parent_id, name, path}[], books: {id, category_id, title, aliases, file_path, total_lines}[] }}
 */
function catalogDataFromIndex(index) {
  const categories = [];
  const byPath = new Map();
  const cat = (path) => {
    if (!path) return null;
    const have = byPath.get(path);
    if (have) return have.id;
    const cut = path.lastIndexOf('/');
    const parent = cut > 0 ? cat(path.slice(0, cut)) : null;
    const c = { id: categories.length + 1, parent_id: parent, name: cut > 0 ? path.slice(cut + 1) : path, path };
    categories.push(c);
    byPath.set(path, c);
    return c.id;
  };
  const books = index.books.map((e) => ({
    id: e.appBookId,
    category_id: cat(e.category),
    title: e.title,
    aliases: '',
    file_path: virtualFilePath(e),
    total_lines: e.totalLines != null ? e.totalLines : e.segmentCount,
  }));
  return { categories, books };
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

/**
 * Wanted books -> what has to be downloaded. `installed` = app ids already on the device (any database): they are
 * skipped. Slices are ordered by pack offset (so neighbours coalesce); `ranges` are the HTTP requests.
 * @param {ReturnType<typeof validateBookIndex>} index
 * @param {Iterable<number>} wantedIds app book ids
 * @param {{ installed?: { has(id: number): boolean }, maxGap?: number, maxRange?: number }} [o]
 */
function planDownload(index, wantedIds, o) {
  const installed = (o && o.installed) || { has: () => false };
  const seen = new Set();
  const entries = [];
  const unknown = [];
  const skipped = [];
  for (const id of wantedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const e = index.byApp.get(id);
    if (!e) unknown.push(id);
    else if (installed.has(id)) skipped.push(id);
    else entries.push(e);
  }
  entries.sort((a, b) => a.offset - b.offset);
  const ranges = coalesceRanges(entries, o);
  return {
    entries,
    ranges,
    unknown,
    skipped,
    /** bytes to download (compressed slices; coalesced gaps add a little more on the wire) */
    bytes: entries.reduce((s, e) => s + e.length, 0),
    /** rough space the books take on the device (text + toc + FTS rows) */
    storedBytes: entries.reduce((s, e) => s + Math.round(e.uncompressedBytes * 1.6), 0),
  };
}

/** Offset-sorted slices -> Range requests: slices closer than `maxGap` share one, a request stays under `maxRange`. */
function coalesceRanges(entries, o) {
  const maxGap = (o && o.maxGap) != null ? o.maxGap : MAX_GAP_BYTES;
  const maxRange = (o && o.maxRange) || MAX_RANGE_BYTES;
  const ranges = [];
  let cur = null;
  for (const e of entries) {
    const end = e.offset + e.length - 1;
    if (cur && e.offset - cur.end - 1 <= maxGap && end - cur.start + 1 <= maxRange) {
      cur.end = end;
      cur.entries.push(e);
    } else {
      cur = { start: e.offset, end, entries: [e] };
      ranges.push(cur);
    }
  }
  return ranges;
}

/**
 * Base books + their commentaries. `level`: 'none' | 'main' (the first MAIN_COMMENTARIES of the catalog's canonical
 * order) | 'all'. A commentary the user picked as a base stays in. Returns app ids, bases first.
 * @param {{ commentariesOf(id: number): { bookId: number }[] }} catalog (shared/libraryCatalog.js buildLibraryCatalog)
 */
function expandWithCommentaries(catalog, baseIds, level) {
  const out = [];
  const seen = new Set();
  const add = (id) => {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  for (const id of baseIds) add(id);
  if (level === 'main' || level === 'all') {
    for (const id of baseIds) {
      const list = catalog.commentariesOf(id) || [];
      const take = level === 'main' ? list.slice(0, MAIN_COMMENTARIES) : list;
      for (const c of take) add(c.bookId);
    }
  }
  return out;
}

/**
 * "Download everything": the missing slices when they are few (a library that is mostly there already), else the
 * all-in-one archives (the same databases and ids, one streamed download, FTS prebuilt).
 */
function chooseDownloadAll(o) {
  const missing = Math.max(0, o.missingBytes || 0);
  if (missing === 0) return { mode: 'none' };
  const limit = o.slicesMaxBytes != null ? o.slicesMaxBytes : SLICES_MAX_BYTES;
  if (o.archiveAvailable === false) return { mode: 'slices' };
  return { mode: missing <= limit ? 'slices' : 'archive' };
}

/**
 * Every book of the cloud index is on the device (any database: the packages or the books downloaded one by one).
 * Download buttons are pointless then (Home tree toolbar, the manager's download actions). An empty / missing index = false.
 */
function allBooksInstalled(index, installed) {
  if (!index || !index.books || !index.books.length) return false;
  for (const b of index.books) if (!installed.has(b.appBookId)) return false;
  return true;
}

/** Installed slices whose published sha256 changed (a dbVersion bump replaces only those books). */
function planUpdates(index, installed) {
  const out = [];
  for (const [id, rec] of installed) {
    const e = index.byApp.get(id);
    if (e && rec.sliceSha256 !== e.sha256) out.push(e);
  }
  return out.sort((a, b) => a.offset - b.offset);
}

// ---------------------------------------------------------------------------
// Transfer
// ---------------------------------------------------------------------------

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Downloads slices with Range requests and hands every verified one to `onSlice(entry, bytes)` (awaited: the caller
 * imports it before the next arrives, so memory stays one request deep).
 *
 * io.fetchRange(url, start, end, { isCancelled }) -> { status, contentRange: { start, end, total } | null, bytes }
 * must NOT read a body whose status is not 206 (a server that ignores Range would stream the 1.2 GB pack).
 *
 * Failure policy: a request that fails transiently is retried (backoff 1/2/4 s); a slice whose SHA-256 differs is
 * fetched again on its own (VERIFY_RETRIES) and then reported in `failed` while the others go on; a pack that is not
 * the one the index describes (Content-Range total) stops everything with StaleIndexError; a cancel throws
 * CancelledError. `onSlice` errors are recorded per book too.
 *
 * @returns {Promise<{ done: number[], failed: { entry: object, error: Error }[], bytes: number }>}
 */
async function downloadSlices(o) {
  const { index, url, io, ranges } = o;
  const sleep = o.sleep || defaultSleep;
  const cancelled = () => !!(o.isCancelled && o.isCancelled());
  const total = ranges.reduce((s, r) => s + r.entries.reduce((a, e) => a + e.length, 0), 0);
  let received = 0;
  const done = [];
  const failed = [];
  const progress = (current) => o.onProgress && o.onProgress({ bytes: received, total, done: done.length, failed: failed.length, current });

  const get = async (start, end) => {
    let lastErr = null;
    for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
      if (cancelled()) throw new CancelledError();
      try {
        const res = await io.fetchRange(url, start, end, { isCancelled: cancelled });
        if (res.status !== 206) {
          throw new BookPackError('BOOKPACK_NO_RANGE', `השרת לא החזיר טווח (HTTP ${res.status}); לא ניתן להוריד ספר בודד`, { fatal: true, status: res.status });
        }
        const cr = res.contentRange;
        if (cr && cr.total != null && cr.total !== index.packBytes) {
          throw new StaleIndexError(`חבילת הספרים בענן עודכנה (${cr.total} בתים, באינדקס ${index.packBytes}): רעננו את הרשימה`, { fatal: true });
        }
        const want = end - start + 1;
        if (res.bytes.length !== want || (cr && (cr.start !== start || cr.end !== end))) {
          throw new BookPackError('BOOKPACK_SHORT_READ', `התקבלו ${res.bytes.length} בתים במקום ${want}`);
        }
        return res.bytes;
      } catch (e) {
        if (isCancelled(e) || (e && e.fatal)) throw e;
        lastErr = e;
        if (attempt + 1 < FETCH_ATTEMPTS) await sleep(1000 * 2 ** attempt);
      }
    }
    throw lastErr;
  };

  for (const range of ranges) {
    if (cancelled()) throw new CancelledError();
    let bytes;
    try {
      bytes = await get(range.start, range.end);
    } catch (e) {
      if (isCancelled(e) || isStaleIndex(e) || (e && e.fatal)) throw e;
      // A request that keeps failing: every book of it is reported, the next ranges may still work.
      for (const entry of range.entries) failed.push({ entry, error: e });
      progress(null);
      continue;
    }
    for (const entry of range.entries) {
      if (cancelled()) throw new CancelledError();
      let slice = bytes.subarray(entry.offset - range.start, entry.offset - range.start + entry.length);
      let ok = (await sha256Hex(slice, o.yieldFn)) === entry.sha256;
      for (let retry = 0; !ok && retry < VERIFY_RETRIES; retry++) {
        try {
          slice = await get(entry.offset, entry.offset + entry.length - 1);
          ok = (await sha256Hex(slice, o.yieldFn)) === entry.sha256;
        } catch (e) {
          if (isCancelled(e) || isStaleIndex(e) || (e && e.fatal)) throw e;
        }
      }
      if (!ok) {
        failed.push({ entry, error: new BookPackError('BOOKPACK_CHECKSUM', `בדיקת SHA-256 של "${entry.title}" נכשלה: הקובץ פגום או שונה מהגרסה שפורסמה`, { entry }) });
        received += entry.length;
        progress(entry);
        continue;
      }
      try {
        await o.onSlice(entry, slice);
        done.push(entry.appBookId);
      } catch (e) {
        if (isCancelled(e)) throw e;
        failed.push({ entry, error: e });
      }
      received += entry.length;
      progress(entry);
    }
  }
  return { done, failed, bytes: received };
}

/** gunzip + parse + validate one slice against its index entry. */
function decodeSlice(bytes, entry) {
  let slice;
  try {
    slice = JSON.parse(utf8Decode(fflate().gunzipSync(bytes)));
  } catch (e) {
    throw new BookPackError('BOOKPACK_BAD_SLICE', `הספר "${entry.title}" פגום (${e && e.message ? e.message : e})`);
  }
  return validateSlice(slice, entry);
}

function validateSlice(s, entry) {
  const bad = (why) => new BookPackError('BOOKPACK_BAD_SLICE', `הספר "${entry.title}" פגום (${why})`);
  if (!s || s.formatVersion !== SLICE_FORMAT) throw bad('גרסת פורמט');
  if (!s.book || s.book.id !== entry.bookId) throw bad('זהות הספר');
  if (!Array.isArray(s.categories) || !s.paragraphs || !Array.isArray(s.paragraphs.rows) || !s.toc || !Array.isArray(s.toc.rows)) throw bad('מבנה');
  const l = s.links || {};
  const r = s.refLinks || {};
  return {
    ...s,
    links: { out: Array.isArray(l.out) ? l.out : [], in: Array.isArray(l.in) ? l.in : [] },
    refLinks: { asBase: Array.isArray(r.asBase) ? r.asBase : [], asCommentary: Array.isArray(r.asCommentary) ? r.asCommentary : [] },
  };
}

// ---------------------------------------------------------------------------
// Local database: import / remove
// ---------------------------------------------------------------------------

const LOCAL_SCHEMA = `CREATE TABLE IF NOT EXISTS ondemand_books (
  book_id INTEGER PRIMARY KEY,
  db_version TEXT NOT NULL,
  slice_sha256 TEXT NOT NULL,
  stored_bytes INTEGER NOT NULL DEFAULT 0,
  installed_at TEXT NOT NULL
);`;

async function ensureLocalSchema(db) {
  await db.exec(LOCAL_SCHEMA);
}

async function scalar(db, sql, params) {
  const r = await db.all(sql, params || []);
  if (!r.length) return null;
  const v = Object.values(r[0])[0];
  return v == null ? null : Number(v);
}

async function insertRows(db, head, cols, rows, map) {
  const one = '(' + new Array(cols).fill('?').join(', ') + ')';
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    const end = Math.min(rows.length, i + INSERT_BATCH);
    const params = [];
    for (let j = i; j < end; j++) {
      const r = map(rows[j]);
      for (let k = 0; k < cols; k++) params.push(r[k]);
    }
    await db.run(`${head} VALUES ${new Array(end - i).fill(one).join(', ')}`, params);
  }
}

async function hasFtsTable(db) {
  return (await db.all("SELECT 1 AS ok FROM sqlite_master WHERE name = 'paragraphs_fts'", [])).length > 0;
}

/** Deletes the rows of one book (inside a transaction). `keepLinks`: rows whose other end is still a local book stay. */
async function removeRows(db, bookId, hasFts, keepLinks) {
  if (hasFts) {
    await db.run(
      `INSERT INTO paragraphs_fts(paragraphs_fts, rowid, clean_text, book_id, category_path, line_index)
       SELECT 'delete', id, clean_text, book_id, category_path, line_index FROM paragraphs_fts_source WHERE book_id = ?`,
      [bookId],
    );
  }
  await db.run('DELETE FROM paragraphs WHERE book_id = ?', [bookId]);
  await db.run('DELETE FROM toc_nodes WHERE book_id = ?', [bookId]);
  await db.run('DELETE FROM book_units WHERE book_id = ?', [bookId]).catch(() => undefined);
  await db.run('DELETE FROM books WHERE id = ?', [bookId]);
  await db.run('DELETE FROM ondemand_books WHERE book_id = ?', [bookId]);
  if (keepLinks) {
    // Rows whose other end is a book that is still here keep serving that book's drawer (the link target may be absent).
    await db.run('DELETE FROM links WHERE (book_a_id = ? AND book_b_id NOT IN (SELECT id FROM books)) OR (book_b_id = ? AND book_a_id NOT IN (SELECT id FROM books))', [bookId, bookId]);
    await db.run('DELETE FROM ref_links WHERE (base_book_id = ? AND comm_book_id NOT IN (SELECT id FROM books)) OR (comm_book_id = ? AND base_book_id NOT IN (SELECT id FROM books))', [bookId, bookId]);
  } else {
    await db.run('DELETE FROM links WHERE book_a_id = ? OR book_b_id = ?', [bookId, bookId]);
    await db.run('DELETE FROM ref_links WHERE base_book_id = ? OR comm_book_id = ?', [bookId, bookId]);
  }
}

/**
 * Writes one verified slice into the local database (indexer.ensureSchema kind 'local') in ONE transaction: a failure
 * rolls back, importing a book again replaces it (update), the book keeps `entry.appBookId`.
 *
 * @param {object} db writer adapter { exec, run, all }
 * @param {object} slice decodeSlice() result
 * @param {object} entry index entry of the slice
 * @param {{ mapId: (sourceId: number) => number | null, covered?: (appId: number) => boolean, dbVersion?: string, now?: () => string }} o
 *   mapId: id of the published database -> app id (null = not in the index: the row is dropped);
 *   covered: the book belongs to an INSTALLED package database, which already holds the rows it is home of.
 * @returns {Promise<{ bookId: number, title: string, paragraphs: number, links: number, refLinks: number, replaced: boolean }>}
 */
async function importBookSlice(db, slice, entry, o) {
  await ensureLocalSchema(db);
  const hasFts = await hasFtsTable(db);
  await db.exec('BEGIN');
  try {
    const r = await importInTransaction(db, slice, entry, o, hasFts);
    await db.exec('COMMIT');
    return r;
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => undefined);
    throw e;
  }
}

async function importInTransaction(db, slice, entry, o, hasFts) {
  const appId = entry.appBookId;
  const mapId = o.mapId;
  const covered = o.covered || (() => false);
  const b = slice.book;

  // An older copy (same id, or the same file under another id) is replaced, links included (re-inserted below).
  const old = await db.all('SELECT id FROM books WHERE id = ? OR file_path = ?', [appId, b.filePath]);
  for (const row of old) await removeRows(db, Number(row.id), hasFts, false);
  const replaced = old.length > 0;
  // Every row that touches this book is re-inserted below from ITS slice (which holds all of them, whichever side the
  // partner's own slice put them on): drop the copies an earlier import of a partner brought, so no row is doubled.
  await db.run('DELETE FROM links WHERE book_a_id = ? OR book_b_id = ?', [appId, appId]);
  await db.run('DELETE FROM ref_links WHERE base_book_id = ? OR comm_book_id = ?', [appId, appId]);

  // Categories by path, parents first.
  let categoryId = null;
  for (const c of slice.categories) {
    const existing = await scalar(db, 'SELECT id FROM categories WHERE path = ?', [c.path]);
    if (existing != null) {
      categoryId = existing;
      continue;
    }
    const free = (await scalar(db, 'SELECT 1 FROM categories WHERE id = ?', [c.id])) == null;
    const id = free ? c.id : ((await scalar(db, 'SELECT MAX(id) FROM categories')) || 0) + 1;
    await db.run('INSERT INTO categories (id, parent_id, name, path) VALUES (?, ?, ?, ?)', [id, categoryId, c.name, c.path]);
    categoryId = id;
  }

  await db.run('INSERT INTO books (id, category_id, title, aliases, file_path, total_lines, is_complete) VALUES (?, ?, ?, ?, ?, ?, 0)', [appId, categoryId, b.title, b.aliases || '', b.filePath, b.totalLines]);

  // TOC: ids are shifted past the table's current maximum (parents keep pointing at their shifted parents).
  const toc = slice.toc.rows;
  if (toc.length) {
    let lo = Infinity;
    for (const r of toc) if (r[0] < lo) lo = r[0];
    const delta = ((await scalar(db, 'SELECT MAX(id) FROM toc_nodes')) || 0) + 1 - lo;
    await insertRows(db, 'INSERT INTO toc_nodes (id, book_id, parent_id, level, title, ref_key, start_line)', 7, toc, (r) => [r[0] + delta, appId, r[1] == null ? null : r[1] + delta, r[2], r[3], r[4], r[5]]);
  }

  const rows = slice.paragraphs.rows;
  let first = 0;
  let last = -1;
  if (rows.length) {
    let lo = Infinity;
    for (const r of rows) if (r[0] < lo) lo = r[0];
    const delta = ((await scalar(db, 'SELECT MAX(id) FROM paragraphs')) || 0) + 1 - lo;
    await insertRows(db, 'INSERT INTO paragraphs (id, book_id, line_index, toc_path, display_text, clean_text, is_heading)', 7, rows, (r) => [r[0] + delta, appId, r[1], r[2], r[3], r[4], r[5]]);
    first = (await scalar(db, 'SELECT MIN(id) FROM paragraphs WHERE book_id = ?', [appId])) || 0;
    last = (await scalar(db, 'SELECT MAX(id) FROM paragraphs WHERE book_id = ?', [appId])) || -1;
    if (hasFts) {
      for (let from = first; from <= last; from += FTS_BATCH) {
        await db.run(
          `INSERT INTO paragraphs_fts(rowid, clean_text, book_id, category_path, line_index)
           SELECT id, clean_text, book_id, category_path, line_index FROM paragraphs_fts_source WHERE id BETWEEN ? AND ? AND book_id = ?`,
          [from, Math.min(last, from + FTS_BATCH - 1), appId],
        );
      }
    }
  }

  // Link rows (ids of the published database -> app ids; the home rule decides which rows are copied).
  const seenLink = new Set();
  const links = [];
  for (const r of [...slice.links.out, ...slice.links.in]) {
    if (seenLink.has(r[0])) continue;
    seenLink.add(r[0]);
    const a = mapId(r[1]);
    const bb = mapId(r[3]);
    if (a == null || bb == null || covered(a)) continue;
    links.push([a, r[2], bb, r[4], r[5]]);
  }
  await insertRows(db, 'INSERT INTO links (book_a_id, line_a, book_b_id, line_b, link_type)', 5, links, (r) => r);
  const seenRef = new Set();
  const refs = [];
  for (const r of [...slice.refLinks.asBase, ...slice.refLinks.asCommentary]) {
    if (seenRef.has(r[0])) continue;
    seenRef.add(r[0]);
    const base = mapId(r[1]);
    const comm = mapId(r[4]);
    if (base == null || comm == null || covered(comm)) continue;
    refs.push([base, r[2], r[3], comm, r[5], r[6], r[7], r[8]]);
  }
  await insertRows(db, 'INSERT INTO ref_links (base_book_id, base_start, base_end, comm_book_id, comm_start, comm_end, ref_key, link_type)', 8, refs, (r) => r);

  await db.run('UPDATE books SET is_complete = 1 WHERE id = ?', [appId]);
  await db.run('INSERT INTO ondemand_books (book_id, db_version, slice_sha256, stored_bytes, installed_at) VALUES (?, ?, ?, ?, ?)', [
    appId,
    o.dbVersion || slice.dbVersion || '',
    entry.sha256,
    Math.round(entry.uncompressedBytes * 1.6),
    (o.now ? o.now() : new Date().toISOString()),
  ]);
  return { bookId: appId, title: b.title, paragraphs: rows.length, links: links.length, refLinks: refs.length, replaced };
}

/** Removes a downloaded book from the local database (its link rows to other local books stay: they serve those books). */
async function removeLocalBook(db, bookId) {
  await ensureLocalSchema(db);
  const hasFts = await hasFtsTable(db);
  await db.exec('BEGIN');
  try {
    await removeRows(db, bookId, hasFts, true);
    await db.exec('COMMIT');
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => undefined);
    throw e;
  }
}

/**
 * A full package (core / extended) was installed: the local copies of the books it covers are redundant (same ids, so
 * tabs / history / links are untouched) and are removed, with the link rows the package is home of.
 * @param {(appId: number) => boolean} covers ids the installed package holds
 * @returns {Promise<{ removed: number }>}
 */
async function purgeCovered(db, covers) {
  await ensureLocalSchema(db);
  const hasFts = await hasFtsTable(db);
  const ids = (await db.all('SELECT id FROM books', [])).map((r) => Number(r.id)).filter(covers);
  for (let i = 0; i < ids.length; i += 20) {
    await db.exec('BEGIN');
    try {
      for (const id of ids.slice(i, i + 20)) await removeRows(db, id, hasFts, true);
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK').catch(() => undefined);
      throw e;
    }
  }
  // Rows the package is home of (links: book_a, ref_links: the commentary) exist in the package now.
  const homed = (await db.all('SELECT DISTINCT book_a_id AS id FROM links', [])).map((r) => Number(r.id)).filter(covers);
  for (const id of homed) await db.run('DELETE FROM links WHERE book_a_id = ?', [id]);
  const homedRef = (await db.all('SELECT DISTINCT comm_book_id AS id FROM ref_links', [])).map((r) => Number(r.id)).filter(covers);
  for (const id of homedRef) await db.run('DELETE FROM ref_links WHERE comm_book_id = ?', [id]);
  return { removed: ids.length };
}

/** @returns {Promise<Map<number, { dbVersion: string, sliceSha256: string, storedBytes: number, installedAt: string }>>} */
async function listLocalBooks(db) {
  await ensureLocalSchema(db);
  const rows = await db.all('SELECT b.id AS id, o.db_version AS v, o.slice_sha256 AS s, o.stored_bytes AS n, o.installed_at AS t FROM books b LEFT JOIN ondemand_books o ON o.book_id = b.id WHERE b.is_complete = 1', []);
  return new Map(rows.map((r) => [Number(r.id), { dbVersion: r.v || '', sliceSha256: r.s || '', storedBytes: Number(r.n) || 0, installedAt: r.t || '' }]));
}

module.exports = {
  allBooksInstalled,
  INDEX_FORMAT,
  SLICE_FORMAT,
  EXTENDED_ID_BASE,
  MAX_GAP_BYTES,
  MAX_RANGE_BYTES,
  SLICES_MAX_BYTES,
  MAIN_COMMENTARIES,
  BookPackError,
  StaleIndexError,
  CancelledError,
  isCancelled,
  isStaleIndex,
  sha256Hex,
  sha256Js,
  validateBookIndex,
  packUrlOf,
  virtualFilePath,
  catalogDataFromIndex,
  planDownload,
  coalesceRanges,
  expandWithCommentaries,
  chooseDownloadAll,
  planUpdates,
  downloadSlices,
  decodeSlice,
  validateSlice,
  ensureLocalSchema,
  importBookSlice,
  removeLocalBook,
  purgeCovered,
  listLocalBooks,
};
