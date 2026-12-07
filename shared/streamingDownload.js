/**
 * Streaming library download (true streaming, on-the-fly decompression), shared by the app
 * (src/services/streamingDownload.ts, src/services/cloudLibrary.ts, src/services/coreLibrary.ts) and scripts/selftest.js.
 *
 *   HTTP source(s) -> decoder (gzip | zip | none) -> <dest>.tmp -> SHA-256 / size / SQLite checks -> atomic rename -> dest
 *
 * The compressed archive is never written to disk (not as a file, not as parts) and never held in memory: one fixed
 * buffer moves bytes from the decoder to the output. A split cloud release (core_library.db.zip.part-01 ...) is read as
 * ONE stream: the parts are requested back to back and fed to the same zip decoder. Peak disk use = the database, not
 * archive + parts + database.
 *
 * On Android the job runs natively (modules/streaming-download, Kotlin, a background thread): this file builds its JSON
 * spec, maps its progress events onto the job card and its result onto DownloadError / CancelledError. Elsewhere (web,
 * iOS, an Android build without the module) the app keeps its resumable download -> assemble -> extract pipeline
 * (`chooseCloudStrategy` / `chooseReleaseStrategy`).
 *
 * `streamToFile` is the reference implementation of the native contract in JS (fetch / node:http + fflate), with the
 * same temp-file, verification, reconnect and cleanup rules: the self-tests run it against a local server (redirects,
 * dropped connections, Range, corrupt parts, cancellation), and scripts/verify-streaming-kotlin.js runs the Kotlin
 * classes through the same scenarios.
 *
 * Native contract (StreamingDownload module):
 *   start(JSON spec) -> JSON result   spec   = { id, dest, compression, sources: [{ url, size, sha256, name }], sha256,
 *                                               expectedBytes, requireSqliteHeader, progressIntervalMs }
 *                                     result = { ok, bytesDownloaded, bytesWritten, reconnects, code?, message?, source?,
 *                                               httpStatus?, bytes?, expected?, attempts?, host? }  (code 'cancelled')
 *   cancel(id)                        aborts the stream; `<dest>.tmp` is deleted
 *   event onStreamProgress            { id, phase, bytesDownloaded, totalBytes, bytesWritten, expectedBytes,
 *                                       sourceIndex, sourceCount, attempt, delayMs, reason }
 *                                     phase: downloading | retrying | waiting_for_network | verifying | completed
 */
'use strict';

const dl = require('./cloudDownload');

const TEMP_SUFFIX = '.tmp';
/** Progress events at most every ~200 ms (the native side throttles; `createThrottle` does the same in JS). */
const PROGRESS_INTERVAL_MS = 200;
const COMPRESSIONS = Object.freeze(['gzip', 'zip', 'none']);
const PHASES = Object.freeze({ DOWNLOADING: 'downloading', RETRYING: 'retrying', WAITING: 'waiting_for_network', VERIFYING: 'verifying', VALIDATING: 'validating', COMPLETED: 'completed' });
/** Slack on top of the extracted database (the same margin as shared/multipart.js FREE_SPACE_MARGIN). */
const FREE_SPACE_MARGIN = 500 * 1024 * 1024;
const BUFFER_BYTES = 64 * 1024;
const SQLITE_HEADER = 'SQLite format 3\u0000';
const HEX64 = /^[0-9a-f]{64}$/;

/** `<dest>.tmp`: the only file the stream writes until every check passed. */
const tempPathOf = (dest) => String(dest) + TEMP_SUFFIX;
const DEFAULT_NOTIFICATION_TITLE = 'מוריד ספרייה…';

// ------------------------------------------------------------------------------------------------
// Spec
// ------------------------------------------------------------------------------------------------

/** Last path segment of a URL, decoded ("core_library.db.zip.part-02"). */
function nameOfUrl(url) {
  const p = String(url || '').replace(/[?#].*$/, '');
  const last = p.slice(p.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(last) || 'library';
  } catch {
    return last || 'library';
  }
}

const hexOrNull = (v, label) => {
  if (v == null || v === '') return null;
  const h = String(v).trim().toLowerCase();
  if (!HEX64.test(h)) throw new Error(`${label} is not a SHA-256 hex digest`);
  return h;
};

const sizeOrNull = (v, label) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${label} is not a non-negative integer`);
  return n;
};

/**
 * The validated, normalised spec the native module (and `streamToFile`) runs. Throws a readable error for anything
 * unusable (the Kotlin parser applies the same rules).
 */
function buildStreamSpec(s) {
  const o = s || {};
  const id = String(o.id || '').trim();
  if (!id) throw new Error('stream spec has no id');
  const dest = String(o.dest || '').trim();
  if (!dest) throw new Error('stream spec has no dest');
  if (dest.endsWith(TEMP_SUFFIX + TEMP_SUFFIX)) throw new Error('dest must not be a temp file');
  const compression = String(o.compression || 'none').toLowerCase();
  if (!COMPRESSIONS.includes(compression)) throw new Error(`unsupported compression "${compression}"`);
  if (!Array.isArray(o.sources) || !o.sources.length) throw new Error('stream spec has no sources');
  const sources = o.sources.map((src, i) => {
    const url = String((src && src.url) || '');
    // http(s) = a release asset; file:// = a part already on the device (the post-download finalize job).
    if (!/^https?:\/\//i.test(url) && !/^file:\//i.test(url)) throw new Error(`source ${i + 1} has no http(s) or file URL`);
    return { url, size: sizeOrNull(src.size, `source ${i + 1} size`), sha256: hexOrNull(src.sha256, `source ${i + 1} sha256`), name: String(src.name || nameOfUrl(url)) };
  });
  const interval = o.progressIntervalMs == null ? PROGRESS_INTERVAL_MS : Math.min(5000, Math.max(50, Number(o.progressIntervalMs) || PROGRESS_INTERVAL_MS));
  return {
    id,
    dest,
    compression,
    sources,
    sha256: hexOrNull(o.sha256, 'sha256'),
    expectedBytes: sizeOrNull(o.expectedBytes, 'expectedBytes'),
    requireSqliteHeader: o.requireSqliteHeader !== false,
    progressIntervalMs: interval,
    // The Android foreground notification: its title and the job card's window (whole-flow percentage).
    notificationTitle: String(o.notificationTitle || DEFAULT_NOTIFICATION_TITLE).slice(0, 80),
    progressOffset: sizeOrNull(o.progressOffset, 'progressOffset') || 0,
    progressTotal: sizeOrNull(o.progressTotal, 'progressTotal') || 0,
    // Native PRAGMA quick_check of the result before the job resolves (result.validated; JS then skips its own).
    validateSqlite: o.validateSqlite === true,
  };
}

/** Every source is a local file (the finalize job). */
const isLocalSpec = (spec) => !!spec && Array.isArray(spec.sources) && spec.sources.length > 0 && spec.sources.every((x) => /^file:\//i.test(x.url));

/** Sum of the source sizes (null when any is unknown). */
function totalSourceBytes(spec) {
  return spec.sources.every((s) => s.size != null) ? spec.sources.reduce((a, s) => a + s.size, 0) : null;
}

/** Asset URL of a release part next to its manifest (shared/multipart.js partUrl). */
function partUrlOf(manifestUrl, part) {
  const base = String(manifestUrl).replace(/[?#].*$/, '');
  return base.slice(0, base.lastIndexOf('/') + 1) + encodeURIComponent(part.name);
}

/**
 * One package of the multi-part cloud release (shared/multipart.js packageOf) as ONE stream: every part in order with
 * its size + SHA-256, the whole-zip SHA-256, the extracted size. `dest` = the staging DB (SQLite/core_library.db.tmp).
 */
function specForCloudPackage(pkg, manifestUrl, dest, id, extra) {
  return buildStreamSpec({
    ...(extra || {}),
    id: id || `${pkg.kind || 'core'}-${String(pkg.fullZipSha256).slice(0, 12)}`,
    dest,
    compression: 'zip',
    sources: pkg.parts.map((p) => ({ url: partUrlOf(manifestUrl, p), size: p.sizeBytes, sha256: p.sha256, name: p.name })),
    sha256: pkg.fullZipSha256,
    expectedBytes: pkg.uncompressedDbBytes,
  });
}

/**
 * The post-download finalize job of a package whose parts were downloaded (and SHA-256 verified) by the resumable engine
 * (WorkManager): the parts on the device are read back to back (`partUri(name)` = their file:// URI), the per-part and
 * whole-zip SHA-256 are checked again on the fly, the zip is inflated straight into `dest` and the result is
 * quick_check-ed — all on a native thread inside the session's foreground service. No assembled zip is written.
 */
function specForLocalParts(pkg, partUri, dest, id) {
  return buildStreamSpec({
    id: id || `finalize-${pkg.kind || 'core'}-${String(pkg.fullZipSha256).slice(0, 12)}`,
    dest,
    compression: 'zip',
    sources: pkg.parts.map((p) => ({ url: partUri(p.name), size: p.sizeBytes, sha256: p.sha256, name: p.name })),
    sha256: pkg.fullZipSha256,
    expectedBytes: pkg.uncompressedDbBytes,
    notificationTitle: 'פורס את הספרייה…',
    validateSqlite: true,
  });
}

/**
 * A single-file release (shared/release.js: manifest.json -> .gz / .zip / .db, or a direct asset URL) as one stream.
 * `release` = { manifest | null, assetUrl, compression, size }.
 */
function specForRelease(release, dest, id, extra) {
  const m = release.manifest || null;
  return buildStreamSpec({
    ...(extra || {}),
    id: id || `release-${Date.now().toString(36)}`,
    dest,
    compression: release.compression || 'none',
    sources: [{ url: release.assetUrl, size: m && m.size != null ? m.size : null, sha256: m ? m.sha256 : null, name: nameOfUrl(release.assetUrl) }],
    // A single source: its own SHA-256 already covers the whole stream.
    sha256: null,
    expectedBytes: m && m.dbSize != null ? m.dbSize : null,
  });
}

// ------------------------------------------------------------------------------------------------
// Strategy (native streaming vs the existing fallbacks)
// ------------------------------------------------------------------------------------------------

/**
 * How a cloud package is staged on this device:
 *   'preview'    browser e2e (in-memory storage, the resumable JS engine)
 *   'none'       plain browser: no download at all
 *   'streaming'  Android with modules/streaming-download, and no resumable bytes of this package already on disk
 *   'resumable'  otherwise (iOS, Android without the module, a paused / interrupted parts download to continue, or
 *                a package whose stream already failed on its DATA: `streamFailed`, see isStreamIntegrityError)
 */
function chooseCloudStrategy(o) {
  const c = o || {};
  if (c.preview) return 'preview';
  if (c.platform === 'web') return 'none';
  if (c.streaming && !(c.resumableBytes > 0) && !c.streamFailed) return 'streaming';
  return 'resumable';
}

/**
 * A stream that failed on its DATA, not on the network or the server: the decoded database overran / missed its exact
 * size (`size` of `database`), the archive did not decode (`format`) or a SHA-256 did not match (`checksum`). The
 * compressed bytes were damaged on the way (the per-part SHA-256 is only known at each part's end, so the decoder
 * usually trips first). Streaming the same package again repeats the whole transfer with no part checks in between:
 * the package goes through the resumable parts pipeline instead (every part verified, a corrupt part re-fetched alone).
 */
function isStreamIntegrityError(e) {
  if (!e || typeof e !== 'object') return false;
  const file = e.info ? e.info.file : null;
  if (e.code === 'size') return file === 'database';
  return e.code === 'format' || e.code === 'checksum';
}

/** How a single-file release is installed: 'streaming' | 'download-then-extract' (expo-file-system) | 'none' (web). */
function chooseReleaseStrategy(o) {
  const c = o || {};
  if (c.platform === 'web') return 'none';
  return c.streaming ? 'streaming' : 'download-then-extract';
}

/** Free space a streamed plan needs: only the extracted databases + the margin (no archive, no parts). */
function requiredFreeBytesStreaming(uncompressedDbBytes) {
  return (Number(uncompressedDbBytes) || 0) + FREE_SPACE_MARGIN;
}

// ------------------------------------------------------------------------------------------------
// Progress
// ------------------------------------------------------------------------------------------------

const MB = 1024 * 1024;
const GB = 1024 * MB;
function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= GB) return `${(v / GB).toFixed(1)} GB`;
  if (v >= MB || v === 0) return `${Math.round(v / MB)} MB`;
  return `${Math.max(1, Math.round(v / 1024))} KB`;
}

/** Stage labels (the job card + formatCloudNotification in shared/multipart.js understand the first three). */
const STAGES = Object.freeze({
  download: 'מוריד…',
  waiting: 'ממתין לחיבור לרשת…',
  retry: 'הרשת נותקה זמנית — מנסה להמשיך הורדה…',
  verify: 'מאמת את תקינות הקובץ…',
  validate: 'בודק את תקינות מסד הנתונים…',
  extract: 'פורס את הספרייה…',
});

/**
 * One progress event -> the job card line `{ stage, fraction, detail, download }` (pure).
 *
 *   fraction   compressed bytes / total (the multi-package `window` maps them onto ONE bar for the whole flow:
 *              (offset + bytes) / window.total); without a known total, extracted bytes / expectedBytes; else null
 *   detail     "ספריית יסוד · 1.4 GB / 3.2 GB · 43% · חולצו 2.9 GB"
 *   download   the cloud download state (downloading / waiting_for_network / verifying / completed)
 */
function streamProgress(ev, ctx) {
  const e = ev || {};
  const c = ctx || {};
  const win = c.window || null;
  const got = Math.max(0, Number(e.bytesDownloaded) || 0);
  const total = Number(e.totalBytes) > 0 ? Number(e.totalBytes) : null;
  const written = Math.max(0, Number(e.bytesWritten) || 0);
  const expected = Number(e.expectedBytes) > 0 ? Number(e.expectedBytes) : Number(c.expectedBytes) > 0 ? Number(c.expectedBytes) : null;
  let done;
  let all;
  if (win && win.total > 0) {
    done = win.offset + (total ? Math.min(got, total) : 0);
    all = win.total;
  } else if (total) {
    done = Math.min(got, total);
    all = total;
  } else {
    done = got;
    all = null;
  }
  let fraction = all ? done / all : expected ? written / expected : null;
  if (e.phase === PHASES.COMPLETED && (all || expected) && !win) fraction = 1;
  if (fraction != null) fraction = Math.max(0, Math.min(1, fraction));
  const pct = fraction == null ? null : Math.floor(fraction * 100);
  const bits = [];
  if (win && win.label) bits.push(win.label);
  if (e.sourceCount > 1) bits.push(`חלק ${Math.min(e.sourceCount, (Number(e.sourceIndex) || 0) + 1)} מתוך ${e.sourceCount}`);
  bits.push(all ? `${fmtBytes(done)} / ${fmtBytes(all)}` : fmtBytes(done));
  if (pct != null) bits.push(`${pct}%`);
  if (written > 0) bits.push(`חולצו ${fmtBytes(written)}`);
  const progress = bits.join(' · ');
  switch (e.phase) {
    case PHASES.WAITING:
      return { stage: STAGES.waiting, fraction, detail: `ההורדה תמשיך מעצמה כשהרשת תחזור · ${progress}`, download: 'waiting_for_network' };
    case PHASES.RETRYING:
      return {
        stage: STAGES.retry,
        fraction,
        detail: `ניסיון ${e.attempt || 1} · בעוד ${Math.max(1, Math.round((Number(e.delayMs) || 0) / 1000))} שנ׳ · ${progress}`,
        download: 'waiting_for_network',
      };
    case PHASES.VERIFYING:
      return { stage: STAGES.verify, fraction, detail: progress, download: c.local ? 'completed' : 'verifying' };
    case PHASES.VALIDATING:
      return { stage: STAGES.validate, fraction, detail: win && win.label ? `${win.label} · בדיקה אחרונה לפני ההתקנה` : 'בדיקה אחרונה לפני ההתקנה', download: 'completed' };
    case PHASES.COMPLETED:
      return { stage: STAGES.download, fraction, detail: progress, download: 'completed' };
    default:
      // The finalize job (local parts): the parts are already here, this is the unpack.
      if (c.local) return { stage: STAGES.extract, fraction, detail: progress, download: 'completed' };
      return { stage: STAGES.download, fraction, detail: progress, download: 'downloading' };
  }
}

/** `streamProgress` with a bar that never moves backwards across events (a reconnect never shows less). */
function createProgressMapper(ctx) {
  let high = 0;
  return (ev) => {
    const line = streamProgress(ev, ctx);
    if (line.fraction != null) {
      high = Math.max(high, line.fraction);
      line.fraction = high;
    }
    return line;
  };
}

/** `throttle(force)` -> true when an event may be emitted now (at most one per `intervalMs`, forced ones always). */
function createThrottle(intervalMs = PROGRESS_INTERVAL_MS, now = () => Date.now()) {
  let last = null;
  return (force) => {
    const t = now();
    if (!force && last != null && t - last < intervalMs) return false;
    last = t;
    return true;
  };
}

// ------------------------------------------------------------------------------------------------
// Results
// ------------------------------------------------------------------------------------------------

/** The native result (JSON string or object) -> a plain result object; unreadable -> an engine failure. */
function parseStreamResult(raw) {
  let r = raw;
  if (typeof raw === 'string') {
    try {
      r = JSON.parse(raw);
    } catch {
      return { ok: false, code: 'engine', message: `unreadable native result: ${String(raw).slice(0, 120)}` };
    }
  }
  if (!r || typeof r !== 'object') return { ok: false, code: 'engine', message: 'no native result' };
  return { ...r, ok: r.ok === true };
}

const isCancelledResult = (r) => !!r && r.ok !== true && r.code === 'cancelled';
/** Cancelled from the Android notification's "ביטול" (not from the app): the job is cancelled like the app's ביטול. */
const isNotificationCancel = (r) => isCancelledResult(r) && r.cancelledBy === 'notification';

// ------------------------------------------------------------------------------------------------
// Orphaned temp files (a hard OS kill mid-stream leaves `<dest>.tmp`: up to the size of the database)
// ------------------------------------------------------------------------------------------------

/** A streaming temp file: `<staging db>.tmp`, i.e. `core_library.db.tmp.tmp` / `extended_library.db.tmp.tmp`. */
const STREAM_TEMP_RE = /\.(db|sqlite3?)\.tmp\.tmp$/i;
const isStreamTempName = (name) => STREAM_TEMP_RE.test(String(name || ''));
/** Files younger than this are never treated as orphans (belt and braces next to the active-download check). */
const ORPHAN_MIN_AGE_MS = 2 * 60 * 1000;
const baseName = (p) => {
  const s = String(p || '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  let b = s.slice(s.lastIndexOf('/') + 1);
  try {
    b = decodeURIComponent(b);
  } catch {
    // keep it
  }
  return b;
};

/**
 * Which entries of a directory listing are orphaned streaming temp files (pure). Nothing is an orphan while a library
 * job runs in JS (`jobActive`) or the native module reports any running stream; a file owned by a running stream
 * (`activePaths`: dest / `<dest>.tmp`, paths or file:// URIs) or modified within `minAgeMs` is always kept.
 *   entries: [{ name, mtimeMs? }]
 */
function orphanedStreamTemps(entries, opts) {
  const o = opts || {};
  if (o.jobActive) return [];
  const active = (o.activePaths || []).map(baseName);
  if (active.length && o.strict !== false) return [];
  const keep = new Set(active);
  const now = o.now == null ? Date.now() : o.now;
  const minAge = o.minAgeMs == null ? ORPHAN_MIN_AGE_MS : o.minAgeMs;
  return (entries || [])
    .filter((e) => e && isStreamTempName(e.name) && !keep.has(e.name))
    .filter((e) => !(typeof e.mtimeMs === 'number' && e.mtimeMs > 0 && now - e.mtimeMs < minAge))
    .map((e) => e.name);
}

/**
 * The startup sweep: lists a directory, deletes its orphaned streaming temp files, returns what was removed (bytes
 * included). Never throws (a failed listing / deletion is reported in `errors`).
 *   fsLike: { list() -> [{ name, mtimeMs?, size? }], remove(name) }
 */
async function cleanupOrphanedStreamTemps(fsLike, opts) {
  const out = { removed: [], bytes: 0, errors: [] };
  let entries;
  try {
    entries = await fsLike.list();
  } catch (e) {
    out.errors.push(e instanceof Error ? e.message : String(e));
    return out;
  }
  const sizes = new Map((entries || []).map((e) => [e.name, Number(e.size) || 0]));
  for (const name of orphanedStreamTemps(entries, opts)) {
    try {
      await fsLike.remove(name);
      out.removed.push(name);
      out.bytes += sizes.get(name) || 0;
    } catch (e) {
      out.errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

/** A failed result -> DownloadError (readable message + `CLOUD_DOWNLOAD_<CODE> · source · HTTP · bytes · host · reason`). */
function streamErrorFrom(r) {
  const x = r || {};
  return new dl.DownloadError(x.code || 'engine', {
    file: x.source || null,
    httpStatus: Number(x.httpStatus) || 0,
    bytes: x.bytes == null ? null : Number(x.bytes),
    expected: x.expected == null ? null : Number(x.expected),
    attempts: Number(x.attempts) || 0,
    serverBytes: x.serverBytes == null ? null : Number(x.serverBytes),
    host: x.host || null,
    reason: x.message || null,
  });
}

// ------------------------------------------------------------------------------------------------
// Reference implementation (JS): same contract as the Kotlin StreamingDownloader
// ------------------------------------------------------------------------------------------------

class StreamFailure extends Error {
  constructor(code, info) {
    const i = info || {};
    super(i.reason || code);
    this.code = code;
    this.info = i;
  }
}
const cancelled = () => new StreamFailure('cancelled', { reason: 'cancelled' });

/**
 * The concatenated compressed stream of `spec.sources` as `read(n) -> Uint8Array` (empty at EOF). Manual redirects,
 * Range continuation after a drop (the consumer's decoder keeps its state), bytes already consumed skipped when a
 * server ignores Range, per-source + whole-stream SHA-256 on the fly, exact sizes, backoff / waiting for the network.
 */
function createSourceReader(spec, o) {
  const request = o.request || dl.fetchRequest(o.fetch);
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const isCancelled = o.isCancelled || (() => false);
  const maxAttempts = o.maxAttempts == null ? dl.MAX_ATTEMPTS : o.maxAttempts;
  const online = async () => {
    if (!o.connectivity) return true;
    try {
      return !!(await o.connectivity.isOnline());
    } catch {
      return true;
    }
  };
  const newHash = () => {
    if (!o.createHash) throw new Error('streamToFile needs createHash for SHA-256 checks');
    return o.createHash();
  };
  const st = { index: 0, offset: 0, bytesRead: 0, discoveredTotal: null, reconnects: 0, host: null, failures: 0, finished: false };
  let whole = spec.sha256 ? newHash() : null;
  let part = spec.sources[0].sha256 ? newHash() : null;
  let iter = null; // async iterator of the current body
  let ctl = null;
  let pending = null; // bytes of the current chunk not handed out yet
  let bodyEnd = null; // source offset where the current body ends (Content-Length / Content-Range), null = not said

  const close = () => {
    if (ctl) ctl.abort();
    ctl = null;
    if (iter && iter.return) void Promise.resolve(iter.return()).catch(() => undefined);
    iter = null;
    pending = null;
    bodyEnd = null;
  };

  async function transient(s, reason) {
    if (isCancelled()) throw cancelled();
    if (!(await online())) {
      if (o.onState) o.onState({ phase: PHASES.WAITING, reason });
      while (!isCancelled() && !(await online())) await sleep(o.onlinePollMs || 500);
      if (isCancelled()) throw cancelled();
      st.reconnects++;
      if (o.onState) o.onState({ phase: PHASES.DOWNLOADING });
      return;
    }
    if (st.failures >= maxAttempts) throw new StreamFailure('network', { source: s.name, bytes: st.offset, expected: s.size, attempts: st.failures + 1, host: st.host, reason });
    const delayMs = dl.backoffDelayMs(st.failures, o.backoffBaseMs, o.backoffCapMs);
    st.failures++;
    st.reconnects++;
    if (o.onState) o.onState({ phase: PHASES.RETRYING, attempt: st.failures, delayMs, reason });
    for (let left = delayMs; left > 0 && !isCancelled(); left -= 250) await sleep(Math.min(250, left));
    if (isCancelled()) throw cancelled();
    if (o.onState) o.onState({ phase: PHASES.DOWNLOADING });
  }

  /** One HTTP exchange -> iter ready (true), or a transient failure handled (false). */
  async function connect(s) {
    const headers = { 'Accept-Encoding': 'identity' };
    if (st.offset > 0) headers.Range = `bytes=${st.offset}-`;
    ctl = typeof AbortController === 'function' ? new AbortController() : null;
    let url = s.url;
    let res;
    try {
      for (let hop = 0; ; hop++) {
        if (isCancelled()) throw cancelled();
        res = await request(url, { headers, signal: ctl ? ctl.signal : undefined });
        const code = res.status;
        if (code >= 300 && code < 400 && code !== 304) {
          const loc = res.headers && res.headers.get ? res.headers.get('location') : null;
          if (!loc) throw new StreamFailure('http', { source: s.name, httpStatus: code, host: dl.hostOf(url), reason: 'redirect without Location' });
          if (hop >= 10) throw new StreamFailure('http', { source: s.name, httpStatus: code, host: dl.hostOf(url), reason: 'too many redirects' });
          url = new URL(loc, url).toString(); // the next hop gets the SAME Range header
          continue;
        }
        break;
      }
      st.host = dl.hostOf(url);
      const code = res.status;
      const header = (n) => (res.headers && res.headers.get ? res.headers.get(n) : null);
      const info = { source: s.name, httpStatus: code, bytes: st.offset, expected: s.size, host: st.host };
      if (code === 408 || code === 429 || code >= 500) throw new Error(`HTTP ${code}`);
      if (code === 416) throw new StreamFailure('range', { ...info, reason: `HTTP 416 at offset ${st.offset}` });
      if (code !== 200 && code !== 206) throw new StreamFailure('http', info);
      let skip = 0;
      if (code === 206) {
        const cr = dl.parseContentRange(header('content-range'));
        const start = cr ? cr.start : st.offset;
        if (s.size != null && cr && cr.total != null && cr.total !== s.size) throw new StreamFailure('size', { ...info, reason: `Content-Range total ${cr.total}` });
        if (start !== st.offset) throw new StreamFailure('range', { ...info, reason: `Content-Range starts at ${start}, expected ${st.offset}` });
        const len = Number(header('content-length'));
        bodyEnd = cr && cr.total != null ? cr.total : Number.isFinite(len) && header('content-length') != null ? st.offset + len : null;
      } else {
        const len = header('content-length') == null ? null : Number(header('content-length'));
        if (s.size != null && len != null && Number.isFinite(len) && len !== s.size) throw new StreamFailure('size', { ...info, reason: `Content-Length ${len}` });
        if (s.size == null && spec.sources.length === 1 && len != null && Number.isFinite(len)) st.discoveredTotal = len;
        bodyEnd = len != null && Number.isFinite(len) ? len : null;
        skip = st.offset; // the server ignored Range: skip what the decoder already has
      }
      iter = dl.bodyChunks(res)[Symbol.asyncIterator]();
      while (skip > 0) {
        const n = await iter.next();
        if (n.done) throw new Error(`short body while skipping to ${st.offset}`);
        if (n.value.length > skip) {
          pending = n.value.subarray(skip);
          skip = 0;
        } else skip -= n.value.length;
      }
      return true;
    } catch (e) {
      close();
      if (e instanceof StreamFailure) throw e;
      if (isCancelled()) throw cancelled();
      await transient(s, e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  function endSource(s) {
    close();
    if (part && s.sha256) {
      const got = part.digest();
      if (got !== s.sha256) throw new StreamFailure('checksum', { source: s.name, bytes: st.offset, expected: s.size, host: st.host, reason: `SHA-256 mismatch (${got})` });
    }
    st.index++;
    st.offset = 0;
    st.failures = 0;
    part = st.index < spec.sources.length && spec.sources[st.index].sha256 ? newHash() : null;
  }

  function finish() {
    if (st.finished) return;
    st.finished = true;
    if (whole) {
      const got = whole.digest();
      if (got !== spec.sha256) throw new StreamFailure('checksum', { source: 'archive', bytes: st.bytesRead, host: st.host, reason: `SHA-256 of the whole archive mismatch (${got})` });
    }
  }

  async function read(n) {
    for (;;) {
      if (isCancelled()) throw cancelled();
      if (st.index >= spec.sources.length) {
        finish();
        return new Uint8Array(0);
      }
      const s = spec.sources[st.index];
      if (s.size != null && st.offset >= s.size) {
        endSource(s);
        continue;
      }
      if (!iter && !(await connect(s))) continue;
      let chunk = pending;
      pending = null;
      if (!chunk) {
        let next;
        try {
          next = await iter.next();
        } catch (e) {
          close();
          if (isCancelled()) throw cancelled();
          await transient(s, e instanceof Error ? e.message : String(e));
          continue;
        }
        if (next.done) {
          const end = s.size != null ? s.size : bodyEnd; // read before close() resets it
          close();
          if (end == null || st.offset >= end) {
            endSource(s); // unknown size and no length announced: the end of the body is the end of the source
            continue;
          }
          await transient(s, `short body (${st.offset} of ${end} bytes)`);
          continue;
        }
        chunk = next.value;
      }
      if (!chunk.length) continue;
      // One request per source: a body longer than the manifest size is a different file.
      if (s.size != null && st.offset + chunk.length > s.size) {
        throw new StreamFailure('size', { source: s.name, bytes: st.offset + chunk.length, expected: s.size, host: st.host, reason: 'the server sent more bytes than the manifest size' });
      }
      const take = Math.min(chunk.length, n);
      const out = chunk.subarray(0, take);
      if (take < chunk.length) pending = chunk.subarray(take);
      if (whole) whole.update(out);
      if (part) part.update(out);
      st.offset += take;
      st.bytesRead += take;
      st.failures = 0;
      return out;
    }
  }

  return { read, close, state: st };
}

/**
 * Streams `spec` into `<dest>.tmp` through `io` (PartsIO: size / remove / rename / openWrite), checks it and renames it
 * over `dest`. Resolves with the native result shape (never throws for a download failure). `opts`:
 *   io, request?, fetch?, createHash() -> { update(bytes), digest() -> hex }, isCancelled, onProgress(ev),
 *   connectivity?, sleep?, now?, maxAttempts?, backoffBaseMs?, backoffCapMs?, chunkSize?
 */
async function streamToFile(specIn, opts) {
  const o = opts || {};
  const spec = buildStreamSpec(specIn);
  const io = o.io;
  const tmp = tempPathOf(spec.dest);
  const isCancelled = o.isCancelled || (() => false);
  const throttle = createThrottle(spec.progressIntervalMs, o.now);
  const knownTotal = totalSourceBytes(spec);
  let phase = { phase: PHASES.DOWNLOADING };
  let written = 0;
  let reader = null;
  const emit = (force) => {
    if (!o.onProgress || !reader || !throttle(force)) return;
    const st = reader.state;
    try {
      o.onProgress({
        id: spec.id,
        phase: phase.phase,
        bytesDownloaded: st.bytesRead,
        totalBytes: knownTotal != null ? knownTotal : st.discoveredTotal != null ? st.discoveredTotal : -1,
        bytesWritten: written,
        expectedBytes: spec.expectedBytes == null ? -1 : spec.expectedBytes,
        sourceIndex: Math.min(st.index, spec.sources.length - 1),
        sourceCount: spec.sources.length,
        attempt: phase.attempt || 0,
        delayMs: phase.delayMs || 0,
        reason: phase.reason || null,
      });
    } catch {
      // a listener failure never stops the transfer
    }
  };
  const cleanup = async () => {
    try {
      if ((await io.size(tmp)) != null) await io.remove(tmp);
    } catch {
      // best effort
    }
  };
  const fail = (code, info) => {
    const i = info || {};
    const st = reader ? reader.state : null;
    return {
      ok: false,
      code,
      message: i.reason || code,
      source: i.source || null,
      httpStatus: i.httpStatus || 0,
      bytes: i.bytes == null ? null : i.bytes,
      expected: i.expected == null ? null : i.expected,
      attempts: i.attempts || 0,
      host: i.host || (st && st.host) || null,
      bytesDownloaded: st ? st.bytesRead : 0,
      bytesWritten: written,
      reconnects: st ? st.reconnects : 0,
    };
  };

  let out = null;
  try {
    if ((await io.size(tmp)) != null) await io.remove(tmp);
    reader = createSourceReader(spec, {
      ...o,
      isCancelled,
      onState: (s) => {
        phase = s;
        emit(true);
      },
    });
    if (isCancelled()) throw cancelled();
    emit(true);
    out = await io.openWrite(tmp, false);
    let head = '';
    const { decompressStream } = require('./release');
    try {
      await decompressStream({
        format: spec.compression,
        chunkSize: o.chunkSize || BUFFER_BYTES,
        read: (n) => reader.read(n),
        isCancelled,
        write: async (bytes) => {
          if (isCancelled()) throw cancelled();
          if (spec.requireSqliteHeader && head.length < SQLITE_HEADER.length) {
            head += String.fromCharCode(...bytes.subarray(0, SQLITE_HEADER.length - head.length));
            if (head.length === SQLITE_HEADER.length && head !== SQLITE_HEADER) throw new StreamFailure('format', { reason: 'the extracted file is not a SQLite database' });
          }
          if (spec.expectedBytes != null && written + bytes.length > spec.expectedBytes) {
            throw new StreamFailure('size', { source: 'database', bytes: written + bytes.length, expected: spec.expectedBytes, reason: 'the extracted database is larger than expected' });
          }
          try {
            await out.write(bytes);
          } catch (e) {
            throw new StreamFailure('disk', { source: 'database', bytes: written, expected: spec.expectedBytes, reason: e instanceof Error ? e.message : String(e) });
          }
          written += bytes.length;
          emit(false);
        },
      });
    } catch (e) {
      if (e instanceof StreamFailure) throw e;
      if (isCancelled() || (e instanceof Error && e.message === 'cancelled')) throw cancelled();
      throw new StreamFailure('format', { reason: `the archive is corrupt: ${e instanceof Error ? e.message : String(e)}` });
    }
    if (spec.requireSqliteHeader && head.length < SQLITE_HEADER.length) throw new StreamFailure('format', { reason: `the extracted file is not a SQLite database (${written} bytes)` });
    phase = { phase: PHASES.VERIFYING };
    emit(true);
    // The rest of the archive (central directory): every source size / SHA-256 and the whole-archive SHA-256.
    while ((await reader.read(BUFFER_BYTES)).length) {
      // drained
    }
    if (spec.expectedBytes != null && written !== spec.expectedBytes) {
      throw new StreamFailure('size', { source: 'database', bytes: written, expected: spec.expectedBytes, reason: `extracted ${written} bytes instead of ${spec.expectedBytes}` });
    }
    await out.close();
    out = null;
    if (isCancelled()) throw cancelled();
    // Atomic replace: dest is only ever the old file or the complete, verified new one.
    try {
      await io.rename(tmp, spec.dest);
    } catch (e) {
      throw new StreamFailure('disk', { reason: `rename failed: ${e instanceof Error ? e.message : String(e)}` });
    }
    phase = { phase: PHASES.COMPLETED };
    emit(true);
    const st = reader.state;
    return { ok: true, bytesDownloaded: st.bytesRead, bytesWritten: written, reconnects: st.reconnects };
  } catch (e) {
    if (out) {
      try {
        await out.close();
      } catch {
        // already failing
      }
    }
    if (reader) reader.close();
    await cleanup();
    if (isCancelled() || (e instanceof StreamFailure && e.code === 'cancelled')) return fail('cancelled', { reason: 'cancelled' });
    if (e instanceof StreamFailure) return fail(e.code, e.info);
    return fail('engine', { reason: e instanceof Error ? e.message : String(e) });
  }
}

module.exports = {
  specForLocalParts,
  isLocalSpec,
  TEMP_SUFFIX,
  PROGRESS_INTERVAL_MS,
  COMPRESSIONS,
  PHASES,
  STAGES,
  FREE_SPACE_MARGIN,
  tempPathOf,
  nameOfUrl,
  buildStreamSpec,
  totalSourceBytes,
  specForCloudPackage,
  specForRelease,
  chooseCloudStrategy,
  isStreamIntegrityError,
  chooseReleaseStrategy,
  requiredFreeBytesStreaming,
  streamProgress,
  createProgressMapper,
  createThrottle,
  parseStreamResult,
  isCancelledResult,
  isNotificationCancel,
  isStreamTempName,
  ORPHAN_MIN_AGE_MS,
  DEFAULT_NOTIFICATION_TITLE,
  orphanedStreamTemps,
  cleanupOrphanedStreamTemps,
  streamErrorFrom,
  createSourceReader,
  streamToFile,
};
