/**
 * End of an on-device core build: finalization of the build database and the swap into
 * core_library.db. Platform-independent (the device passes expo-file-system / expo-sqlite
 * operations, the self-tests pass node fs / node:sqlite), and every sub-step is named, so a
 * failure on a real phone says exactly where it happened ("finalize:swap_file · ...").
 *
 * Why this exists: on the full Otzaria library (7,674 books, >1GB) the whole import survived and
 * then failed in its last seconds. The rules this module enforces:
 *
 *  - Optional work never aborts a completed import. FTS merge steps, ANALYZE, PRAGMA optimize,
 *    switching the journal mode, dropping the import_queue rows: each one is a "soft" step that
 *    logs a warning and carries on. There is no VACUUM on the device (it needs 2x the disk and
 *    minutes on a 1GB+ file).
 *  - The build is retryable without losing work. The build file records `finalize_step` in its
 *    checkpoint ('index' once the optional optimizations ran, 'meta' once the library meta is
 *    written and the file is ready to install). It is only consumed by the final rename, so if
 *    anything fails before or during the swap the completed build stays on disk and "המשך" runs
 *    only these few seconds again.
 *  - The swap is a same-directory rename of a self-contained file: the build's WAL is folded in
 *    with a verified PRAGMA wal_checkpoint(TRUNCATE) and the connection closed before the move;
 *    the installed library's connection is closed (and its readers drained) and its stale
 *    -wal / -shm / -journal files deleted before the new file takes its name. Never a copy.
 */
'use strict';

const indexer = require('./indexer');

/** Sub-step names surfaced in the UI and the self-tests. */
const STEPS = {
  ftsOptimize: 'finalize:fts_optimize',
  analyze: 'finalize:analyze',
  pragmaOptimize: 'finalize:pragma_optimize',
  indexState: 'finalize:index_state',
  counts: 'finalize:counts',
  writeMeta: 'finalize:write_meta',
  dropQueue: 'finalize:drop_queue',
  checkpoint: 'finalize:checkpoint',
  journalMode: 'finalize:journal_mode',
  closeBuild: 'finalize:close_build_db',
  cleanStaging: 'finalize:clean_staging',
  checkStaged: 'finalize:check_staged',
  closeDb: 'finalize:close_db',
  removeSidecars: 'finalize:remove_sidecars',
  swapFile: 'finalize:swap_file',
  reopenDb: 'finalize:reopen_db',
};

/** finalize_step values of the build checkpoint. */
const FINALIZE_INDEX_DONE = 'index';
const FINALIZE_READY = 'meta';

/** SQLite side files of a database (deleted / moved together with it). */
const SIDE_SUFFIXES = ['-wal', '-shm', '-journal'];

/** "message [code]" of any thrown value (native errors carry a code), bounded. */
function describeError(e) {
  if (e == null) return 'unknown error';
  if (e instanceof StepError) return e.detail;
  const msg = String((e && e.message) || e).trim() || String(e);
  const code = e && (e.code || (e.name && e.name !== 'Error' && e.name !== 'TypeError' ? e.name : null));
  const out = code && !msg.includes(String(code)) ? `${msg} [${code}]` : msg;
  return out.slice(0, 600);
}

/** A failure of one named sub-step; `diagnostic` is the one-line UI text. */
class StepError extends Error {
  constructor(step, cause) {
    const detail = describeError(cause);
    super(`${step}: ${detail}`);
    this.name = 'StepError';
    this.step = step;
    this.detail = detail;
    this.cause = cause;
    this.code = (cause && cause.code) || null;
    /** False when retrying cannot help (e.g. a folder without books). */
    this.retryable = !(cause && cause.retryable === false);
  }
  get diagnostic() {
    return `${this.step} · ${this.detail}`;
  }
}

/** The one-line diagnostic of any error ("step · message [code]"). */
function diagnosticOf(e) {
  if (e instanceof StepError) return e.diagnostic;
  if (e && typeof e.step === 'string' && typeof e.detail === 'string') return `${e.step} · ${e.detail}`;
  return describeError(e);
}

/** Runs a required sub-step: any failure becomes a StepError naming it. */
async function step(name, fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StepError) throw e;
    throw new StepError(name, e);
  }
}

/**
 * Runs an optional sub-step: a failure is reported to `warn({ step, message })` and swallowed.
 * Returns true when it succeeded.
 */
async function softStep(name, fn, warn) {
  try {
    await fn();
    return true;
  } catch (e) {
    const w = { step: name, message: describeError(e) };
    if (warn) {
      try {
        warn(w);
      } catch {
        // a broken logger never breaks the import
      }
    }
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- 1. build database: index optimizations (pipeline finalize phase) -------------------------

/**
 * The optional index optimizations of the finalize phase, each one soft: bounded FTS5 merge
 * steps, then (opts.analyze) a bounded ANALYZE and PRAGMA optimize. Records
 * finalize_step = 'index' when it ran to the end, so a retry skips it. Returns the stop reason
 * when `shouldStop()` ended the merge early (the index is valid, merely less compact).
 */
async function optimizeIndex(db, opts) {
  const o = opts || {};
  const st = await indexer.readIngestionState(db);
  if (st && (st.finalize_step === FINALIZE_INDEX_DONE || st.finalize_step === FINALIZE_READY)) return null;
  await softStep(
    STEPS.ftsOptimize,
    () =>
      indexer.finalizeIndex(db, {
        incremental: o.incremental !== false,
        mergePages: o.mergePages,
        maxSteps: o.maxSteps,
        shouldStop: o.shouldStop,
        onStep: o.onStep,
        analyze: false,
        optimize: false,
      }),
    o.warn,
  );
  const stop = o.shouldStop ? o.shouldStop() : null;
  if (stop) return stop;
  if (o.analyze) {
    const limit = Number(o.analysisLimit) | 0;
    await softStep(STEPS.analyze, () => db.exec(limit ? `PRAGMA analysis_limit = ${limit}; ANALYZE` : 'ANALYZE'), o.warn);
  }
  await softStep(STEPS.pragmaOptimize, () => db.exec('PRAGMA optimize'), o.warn);
  await step(STEPS.indexState, async () => {
    await db.exec('BEGIN');
    try {
      await indexer.writeIngestionState(db, { finalize_step: FINALIZE_INDEX_DONE });
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK').catch(() => undefined);
      throw e;
    }
  });
  return null;
}

// --- 2. build database: library meta (ready to install) ---------------------------------------

/**
 * Writes the core library meta (version + counts) and marks the build ready to install, in one
 * transaction: checkpoint status 'completed', phase 'finalize', finalize_step 'meta'. Idempotent:
 * a build already marked ready keeps its version. Then drops the import_queue rows (soft).
 *
 * @param db writer adapter of the build database
 * @param o  { version, source, warn }
 * @returns {Promise<{ version: string, counts: object, reused: boolean }>}
 */
async function writeBuildMeta(db, o) {
  const opts = o || {};
  const st = await indexer.readIngestionState(db);
  const meta = (await indexer.readMeta(db)) || {};
  if (st && st.finalize_step === FINALIZE_READY && meta.db_version) {
    const counts = { books: Number(meta.books) || 0, paragraphs: Number(meta.paragraphs) || 0, links: Number(meta.links) || 0, categories: Number(meta.categories) || 0, tocNodes: Number(meta.toc_nodes) || 0 };
    await softStep(STEPS.dropQueue, () => db.run('DELETE FROM import_queue', []), opts.warn);
    return { version: meta.db_version, counts, reused: true };
  }
  const counts = await step(STEPS.counts, () => indexer.libraryCounts(db));
  if (!counts.books) {
    throw new StepError(STEPS.counts, Object.assign(new Error('לא נמצאו קובצי ‎.txt בתיקייה'), { retryable: false }));
  }
  const version = opts.version || `local-${Date.now().toString(36)}`;
  await step(STEPS.writeMeta, async () => {
    await db.exec('BEGIN');
    try {
      await indexer.writeMeta(db, {
        kind: 'core',
        db_version: version,
        built_at: new Date().toISOString(),
        source: opts.source || 'local',
        script_version: indexer.SCHEMA_VERSION,
        books: counts.books,
        categories: counts.categories,
        paragraphs: counts.paragraphs,
        links: counts.links,
        toc_nodes: counts.tocNodes,
      });
      await indexer.writeIngestionState(db, { status: 'completed', phase: 'finalize', finalize_step: FINALIZE_READY, last_error: null, inflight_key: null, inflight_attempts: 0 });
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK').catch(() => undefined);
      throw e;
    }
  });
  await softStep(STEPS.dropQueue, () => db.run('DELETE FROM import_queue', []), opts.warn);
  return { version, counts, reused: false };
}

/**
 * A build completed by an older app version (status 'completed', meta.db_version written, no
 * finalize_step) is adopted as ready to install instead of being rebuilt. Returns the
 * (possibly updated) checkpoint.
 */
async function adoptCompletedBuild(db) {
  const st = await indexer.readIngestionState(db);
  if (!st || st.status !== 'completed' || st.finalize_step) return st;
  const meta = (await indexer.readMeta(db)) || {};
  if (!meta.db_version) return st;
  await db.exec('BEGIN');
  try {
    await indexer.writeIngestionState(db, { phase: 'finalize', finalize_step: FINALIZE_READY });
    await db.exec('COMMIT');
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => undefined);
    throw e;
  }
  return indexer.readIngestionState(db);
}

/** A build file whose checkpoint says "complete, only the install is left". */
function isReadyToInstall(st) {
  return !!st && st.status === 'completed' && st.finalize_step === FINALIZE_READY;
}

/** A build checkpoint that only needs the finalize phase (no source folder required). */
function needsFinalizeOnly(st) {
  return isReadyToInstall(st) || (indexer.isResumableState(st) && st.phase === 'finalize');
}

// --- 3. build database: self-contained file ----------------------------------------------------

/**
 * Folds the WAL into the main file and verifies it (busy = 0 and every frame checkpointed),
 * retrying while another connection briefly holds it. Throws when the WAL could not be emptied:
 * moving the main file without its WAL would lose committed pages.
 *
 * @param checkpoint async () => { busy, log, checkpointed } (one PRAGMA wal_checkpoint(TRUNCATE) row)
 */
async function verifiedCheckpoint(checkpoint, opts) {
  const o = opts || {};
  const attempts = o.attempts || 5;
  let last = null;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      last = await checkpoint();
      lastErr = null;
      // Not in WAL mode: nothing to fold in (SQLite returns busy 0, log -1).
      if (!last || (Number(last.busy) === 0 && (Number(last.log) <= 0 || Number(last.log) === Number(last.checkpointed)))) return last;
    } catch (e) {
      lastErr = e;
    }
    await (o.sleep || sleep)(o.delayMs == null ? 200 : o.delayMs);
  }
  if (lastErr) throw lastErr;
  throw Object.assign(new Error(`WAL checkpoint incomplete (busy ${last && last.busy}, log ${last && last.log}, checkpointed ${last && last.checkpointed})`), { code: 'SQLITE_BUSY' });
}

/**
 * Closes the build database cleanly so it can be renamed: verified TRUNCATE checkpoint, journal
 * mode DELETE (soft), close, then the now-empty -wal / -shm files are removed (soft).
 *
 * @param env {
 *   checkpoint(): Promise<{busy,log,checkpointed}>, setJournalDelete(): Promise<void>,
 *   close(): Promise<void>, removeSideFiles(): void | Promise<void>, sleep?(ms) }
 */
async function sealBuild(env, opts) {
  const o = opts || {};
  await step(STEPS.checkpoint, () => verifiedCheckpoint(env.checkpoint, { sleep: env.sleep, attempts: o.attempts, delayMs: o.delayMs }));
  await softStep(STEPS.journalMode, () => env.setJournalDelete(), o.warn);
  await step(STEPS.closeBuild, () => env.close());
  // The checkpoint above emptied the WAL, so these side files hold nothing.
  await softStep(STEPS.cleanStaging, () => env.removeSideFiles(), o.warn);
}

// --- 4. swap into core_library.db ----------------------------------------------------------

/** Intent marker of a swap in progress (`<to>.swap`, JSON { from, fromSize, toSize }); see installFile. */
const swapMarkerOf = (to) => `${to}.swap`;

const sizeOf = async (env, name) => (env.size ? env.size(name) : null);

/**
 * Installs the staged / built file `from` as `to` (both in the same SQLite directory).
 *
 * @param env {
 *   exists(name): boolean | Promise<boolean>
 *   remove(name): void | Promise<void>
 *   move(from, to): Promise<void>        an awaited, overwriting same-directory rename
 *   closeCore(): Promise<void>           releases (drains, unmaps, closes) every connection to `to`
 *   reopenCore(): Promise<unknown>       opens and validates the installed library
 *   size?(name): number | null | Promise  bytes of a file (null: missing). With it the swap is verified by size
 *   writeText?(name, text) / readText?(name)  with them a `<to>.swap` intent marker covers a crash mid-swap
 *   sleep?(ms)
 * }
 * @param o { from, to, settleMs = 150, warn }
 *
 * The swap step never leaves a half-swapped state behind:
 *  - expo-file-system's File.move(overwrite) deletes the old target first and, when the rename fails, falls back to
 *    a COPY + delete: on a 1.4GB library that copy can run out of space and leave a truncated `to`. A failed move
 *    whose staged file still exists therefore removes such a partial `to` (anything that is not the old library,
 *    by size) and reports `finalize:swap_file`; the staged file stays for the next attempt.
 *  - after the move `to` must exist with exactly the staged file's size and `from` must be gone.
 *  - the marker written before the move lets recoverInterruptedSwap() finish a swap the process died in (or whose
 *    rename failed): the validated staged file is never thrown away while the marker names it.
 */
async function installFile(env, o) {
  const from = o.from;
  const to = o.to;
  const wait = env.sleep || sleep;
  await step(STEPS.checkStaged, async () => {
    if (!(await env.exists(from))) throw Object.assign(new Error(`staged library file ${from} is missing`), { code: 'ENOENT' });
  });
  await step(STEPS.closeDb, async () => {
    await env.closeCore();
    // Let the native layer release its file handles before the rename.
    await wait(o.settleMs == null ? 150 : o.settleMs);
  });
  await step(STEPS.removeSidecars, async () => {
    // The old library's WAL / shm describe the OLD file: next to the new one they would corrupt it.
    for (const s of SIDE_SUFFIXES) if (await env.exists(to + s)) await env.remove(to + s);
  });
  await step(STEPS.swapFile, async () => {
    const fromSize = await sizeOf(env, from);
    const toSize = (await env.exists(to)) ? await sizeOf(env, to) : null;
    const marker = swapMarkerOf(to);
    if (env.writeText) await env.writeText(marker, JSON.stringify({ from, fromSize, toSize }));
    try {
      await env.move(from, to);
    } catch (e) {
      // A copy fallback that died half way: drop the truncated target, keep the staged file (retryable).
      if ((await env.exists(from)) && (await env.exists(to)) && (toSize == null || (await sizeOf(env, to)) !== toSize)) {
        await Promise.resolve(env.remove(to)).catch(() => undefined);
      }
      // The marker stays while the (validated) staged file does: the next open of `to` finishes the install
      // (recoverInterruptedSwap) instead of throwing a verified download away. Without a staged file it means nothing.
      if (env.writeText && !(await env.exists(from)) && (await env.exists(marker))) await Promise.resolve(env.remove(marker)).catch(() => undefined);
      throw e;
    }
    if (!(await env.exists(to))) throw new Error(`${to} missing after the move`);
    if (await env.exists(from)) throw new Error(`${from} still present after the move`);
    if (fromSize != null) {
      const got = await sizeOf(env, to);
      if (got !== fromSize) throw new Error(`${to} has ${got} bytes after the move, expected ${fromSize}`);
    }
    if (env.writeText && (await env.exists(marker))) await env.remove(marker);
  });
  // Side files of the staged name have no main file any more.
  await softStep(
    STEPS.cleanStaging,
    async () => {
      for (const s of SIDE_SUFFIXES) if (await env.exists(from + s)) await env.remove(from + s);
    },
    o.warn,
  );
  return step(STEPS.reopenDb, () => env.reopenCore());
}

/**
 * Runs before `to` is opened (app launch / reopen): finishes a swap the process died in, from the `<to>.swap` marker
 * installFile writes right before its move. The marker exists only for a staged file that was already validated
 * (downloads: quick_check + meta; builds: sealed), so completing the install is always what was asked for:
 *   'none'       no marker
 *   'completed'  the staged file was still there: whatever `to` is (the old library, nothing, a truncated copy) is
 *                replaced by the rename that was interrupted
 *   'done'       the move had already happened: only the marker is removed
 * A missing / unreadable marker is just removed; a failing rename throws (files stay, the next open retries).
 */
async function recoverInterruptedSwap(env, o) {
  const marker = swapMarkerOf(o.to);
  if (!(await env.exists(marker))) return 'none';
  let from = null;
  try {
    const rec = JSON.parse(String(await env.readText(marker)));
    from = rec && typeof rec.from === 'string' && rec.from !== o.to ? rec.from : null;
  } catch {
    from = null;
  }
  let result = 'done';
  if (from && (await env.exists(from))) {
    for (const s of ['', ...SIDE_SUFFIXES]) if (await env.exists(o.to + s)) await env.remove(o.to + s);
    await env.move(from, o.to);
    for (const s of SIDE_SUFFIXES) if (await env.exists(from + s)) await Promise.resolve(env.remove(from + s)).catch(() => undefined);
    result = 'completed';
  }
  await env.remove(marker);
  return result;
}

/**
 * What a core build does when it starts, from what exists on disk (pure; src/services/localIndexer.ts):
 *   fresh     start from the source (a new build, or a "resume" whose build file never got created / was removed:
 *             a pause or cancel during the scan, before the file existed, must never be an error)
 *   resume    the build file exists: continue its checkpoint
 *   finalize  only the end is left (no source): needs the file
 *   nothing   finalize-only without a build file: nothing to do, reset quietly (no crash message)
 */
function coreBuildStart({ resume, hasSource, buildFileExists }) {
  if (!resume) return 'fresh';
  if (buildFileExists) return hasSource ? 'resume' : 'finalize';
  return hasSource ? 'fresh' : 'nothing';
}

module.exports = {
  coreBuildStart,
  STEPS,
  FINALIZE_INDEX_DONE,
  FINALIZE_READY,
  SIDE_SUFFIXES,
  StepError,
  describeError,
  diagnosticOf,
  step,
  softStep,
  optimizeIndex,
  writeBuildMeta,
  adoptCompletedBuild,
  isReadyToInstall,
  needsFinalizeOnly,
  verifiedCheckpoint,
  sealBuild,
  installFile,
  recoverInterruptedSwap,
  swapMarkerOf,
};
