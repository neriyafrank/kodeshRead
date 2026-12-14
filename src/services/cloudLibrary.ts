/**
 * Multi-part cloud library: the pre-indexed core_library.db (+ the optional extended_library.db) built by the "Build
 * cloud library" GitHub Action and published as `library-latest`: library-manifest.json + <db>.zip.part-NN
 * (shared/libraryRelease.js).
 *
 *   1. library-manifest.json (book count, sizes, SHA-256 of every part and of the whole zip)
 *   2. free-space check: zip + extracted DB + 500 MB
 *   3. the parts are downloaded into Documents/core_library_parts/ by the device's transfer engine
 *      (backgroundDownload.ts: Android WorkManager = OS-managed, continues in the background / screen off / after the
 *      app was killed or the phone rebooted; iOS background NSURLSession). Each part goes to `<part>.partial`, is
 *      continued with an HTTP Range request after any interruption and renamed once complete; the controller
 *      (shared/cloudDownload.js) verifies its SHA-256, persists the state in cloud-download.json (pause / resume across
 *      restarts) and reports monotonic progress plus the states downloading / waiting_for_network / verifying / paused
 *   4. parts are appended into one zip in 1 MB chunks (each part deleted once appended), the zip is
 *      verified against fullZipSha256, then streamed (fflate) into SQLite/core_library.db.tmp
 *   5. the staged DB is checked (PRAGMA quick_check + meta) and installed by LibraryController.installCore()
 *      (awaited same-directory File.move), exactly like the single-file download in coreLibrary.ts
 *
 * Android with modules/streaming-download (the default there): steps 3-4 are ONE native stream instead
 * (streamingDownload.ts, shared/streamingDownload.js): the parts are requested back to back, fed to the zip decoder
 * on the fly and written straight into SQLite/core_library.db.tmp (via `<db>.tmp.tmp`, renamed once every part
 * SHA-256, the whole-zip SHA-256, the zip CRC, the size and the SQLite header passed). No part, partial or zip ever
 * touches the disk (free space needed: the database + 500 MB), RAM stays constant, a dropped connection continues in
 * place with Range. Trade-off: the bytes are not kept across a pause / kill, so "השהה" is hidden (only "ביטול") and an
 * interrupted stream restarts that package. A package with resumable parts already on disk (from an older build or
 * the fallback engine) is finished by the resumable pipeline instead.
 *
 * Background finalization (Android): the whole flow runs inside ONE library session (librarySession.ts,
 * shared/finalizeSession.js): the foreground service of modules/streaming-download is begun with the download tap and
 * held until the library is installed, so nothing after the last byte (SHA-256, unzip, quick_check, the swap, the next
 * package) waits for the app to come back. A resumable (WorkManager) download is finalized by a NATIVE job too
 * (specForLocalParts: parts -> SHA-256 -> unzip -> quick_check on a native thread, no assembled zip). A validated
 * staging DB is recorded in cloud-download.json (`staged`): if the swap cannot run now (no session service and the app
 * in the background) the flow waits for the foreground, and a launch after a kill installs it without a new download.
 *
 * The orchestration is shared (pure, self-tested in Node); this file supplies the expo-file-system storage
 * backend, the engine and the app wiring.
 */
import Constants from 'expo-constants';
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { openDatabaseAsync } from 'expo-sqlite';

import { hasStagedPackage, isStagedReady, LABELS, stagedRecord, stageOfNativePhase, STAGES } from '../../shared/finalizeSession';
import { readMeta, SCHEMA_VERSION } from '../../shared/indexer';
import { runStagedFlow, STAGE_TITLES, type InstalledState, type Plan } from '../../shared/libraryRelease';
import { applyDelta, chooseDelta, DeltaError, deltaKey, deltaPackageOf, deltaStagingName, stageWithFallback, type InstalledDbInfo, type LibraryDelta } from '../../shared/libraryDelta';
import { clearDownloadState, createHttpEngine, DownloadPausedError, patchDownloadState, readDownloadState, type Connectivity, type DownloadState, type PersistedDownload } from '../../shared/cloudDownload';
import { checkFreeSpace, cloudManifestUrl, createMemoryIO, existingBytes, formatBytes, packageOf, planPackages, requiredFreeBytesForPlan, stageCloudLibrary, validateCloudManifest, type CloudManifest, type CloudPackageView, type PartsIO } from '../../shared/multipart';
import { chooseCloudStrategy, createProgressMapper, isCancelledResult, isStreamIntegrityError, isNotificationCancel, requiredFreeBytesStreaming, specForCloudPackage, specForLocalParts, streamErrorFrom } from '../../shared/streamingDownload';
import { closeQuietly } from '../db/dbUtils';
import { CLOUD_PARTS_DIR, coreInfoFromMeta, CORE_DB, CORE_TMP_DB, dbFile, EXTENDED_DB, EXTENDED_TMP_DB, isWeb, removeDbFiles, toAdapter } from '../db/library';
import { CancelledError, useLibraryJobs } from '../state/libraryJobs';
import { deviceDownloadEngine, hasNativeBackgroundDownloads, nativeTransferWasStopped, stopNativeDownload } from './backgroundDownload';
import { hasStreamingDownloads, removeStreamTemp, runStreamingDownload } from './streamingDownload';
import { withJobService } from './jobService';
import { safeSleep } from '../lib/safeSleep';
import { withKeepAwake } from './keepAwake';
import { hasLibrarySessions, sessionHoldsProcess, setSessionStage, waitForInstallWindow } from './librarySession';
import { isOfflineError, offlineError } from '../../shared/networkStatus';

const DEFAULT_REPO = 'neriyafrank/kodeshRead';
const PARTS_DIR = CLOUD_PARTS_DIR;
/** Wake lock held through assembly + extraction (+ the DB swap in libraryActions). */
export const CLOUD_KEEP_AWAKE_TAG = 'kodeshread-cloud-extract';

/** Manifest URL of the complete library release (`library-latest`). */
export function defaultCloudManifestUrl(): string {
  const extra = Constants.expoConfig?.extra as { cloudManifestUrl?: string } | undefined;
  return extra?.cloudManifestUrl || cloudManifestUrl(DEFAULT_REPO);
}

/** Fetches + validates library-manifest.json. */
export async function fetchCloudManifest(url: string = defaultCloudManifestUrl()): Promise<CloudManifest> {
  if (!/^https?:\/\//i.test(url)) throw new Error('כתובת לא תקינה (נדרש http/https)');
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  } catch (e) {
    // fetch() rejects only when no answer arrived (no connection, DNS, timeout): say so in Hebrew (shared/networkStatus.js).
    throw e instanceof TypeError || isOfflineError(e) ? offlineError(e) : e;
  }
  if (!res.ok) throw new Error(res.status === 404 ? 'עדיין לא פורסמה ספרייה בענן (404). הריצו את ה-Workflow ״Build cloud library״ ב-GitHub.' : `שגיאת רשת ${res.status}`);
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error('קובץ library-manifest.json אינו JSON תקין');
  }
  return validateCloudManifest(json);
}

/** Free internal storage in bytes (null when unknown, e.g. the browser preview). */
export function freeDiskBytes(): number | null {
  const override = (globalThis as { __KODESHREAD_FREE_BYTES__?: number }).__KODESHREAD_FREE_BYTES__;
  if (typeof override === 'number') return override;
  if (isWeb) return null;
  try {
    const free = Paths.availableDiskSpace;
    return free > 0 ? free : null;
  } catch {
    return null;
  }
}

export interface StorageVerdict {
  ok: boolean;
  required: number;
  free: number | null;
  message: string | null;
}

/**
 * "free < zips + dbs + 500 MB" of one plan -> a Hebrew warning; ok otherwise. A streamed download (Android) never
 * stores the archive: it needs only the databases + 500 MB.
 */
export function storageVerdict(m: CloudManifest, plan: Plan = 'core', free: number | null = freeDiskBytes(), streaming: boolean = hasStreamingDownloads()): StorageVerdict {
  const p = planPackages(m, plan);
  if (streaming) {
    const required = requiredFreeBytesStreaming(p.uncompressedDbBytes);
    const ok = free == null || free >= required;
    return { ok, required, free, message: ok ? null : `אין מספיק מקום פנוי: נדרשים ${formatBytes(required)} (מסד הנתונים ${formatBytes(p.uncompressedDbBytes)} + 500 MB רזרבה; ההורדה מחולצת תוך כדי, בלי קובץ ארכיון), פנויים ${formatBytes(free ?? 0)}.` };
  }
  const v = checkFreeSpace({ ...m, totalZipBytes: p.totalZipBytes, uncompressedDbBytes: p.uncompressedDbBytes }, free);
  return {
    ...v,
    message: v.ok ? null : `אין מספיק מקום פנוי: נדרשים ${formatBytes(v.required)} (הורדה ${formatBytes(p.totalZipBytes)} + חילוץ ${formatBytes(p.uncompressedDbBytes)} + 500 MB רזרבה), פנויים ${formatBytes(v.free ?? 0)}.`,
  };
}

function partsDir(): Directory {
  const dir = new Directory(Paths.document, PARTS_DIR);
  dir.create({ intermediates: true, idempotent: true });
  return dir;
}

/** expo-file-system storage of shared/multipart.js. Parts live in Documents/core_library_parts; staged DBs in SQLite/. */
export function nativePartsIO(): PartsIO {
  const dir = partsDir();
  // Fresh File objects on every use: File.move() re-points the object it is called on.
  const file = (name: string) => (name === CORE_TMP_DB || name === EXTENDED_TMP_DB ? dbFile(name) : new File(dir, name));
  return {
    size: (name) => {
      const f = file(name);
      return f.exists ? f.size : null;
    },
    remove: (name) => {
      const f = file(name);
      if (f.exists) f.delete();
    },
    sha256: async (name) => (await file(name).digest('SHA-256')).toLowerCase(),
    rename: async (from, to) => {
      await file(from).move(file(to), { overwrite: true }); // File.move() is async: always awaited
    },
    readText: (name) => file(name).text(),
    writeText: async (name, text) => {
      // Atomic: a crash mid-write never leaves a truncated state file (the partials would look stale).
      const tmp = file(`${name}.tmp`);
      if (tmp.exists) tmp.delete();
      tmp.create();
      await tmp.write(text);
      await tmp.move(file(name), { overwrite: true });
    },
    openRead: (name) => {
      const f = file(name);
      const total = f.size;
      const h = f.open(FileMode.ReadOnly);
      return {
        read: async (n) => {
          const left = total - (h.offset ?? 0);
          return left > 0 ? h.readBytes(Math.min(n, left)) : new Uint8Array(0);
        },
        close: () => h.close(),
      };
    },
    openWrite: (name, append) => {
      const f = file(name);
      if (!f.exists) f.create({ overwrite: true });
      else if (!append) {
        f.delete();
        f.create();
      }
      const h = f.open(FileMode.WriteOnly);
      if (append) h.offset = f.size;
      return { write: (bytes) => h.writeBytes(bytes), close: () => h.close() };
    },
  };
}

/** True when the browser preview runs the download flow against in-memory storage (e2e only). */
export const isPreviewCloudDownload = () => isWeb && !!(globalThis as { __KODESHREAD_E2E_CLOUD__?: boolean }).__KODESHREAD_E2E_CLOUD__;

/** Browser preview: ONE in-memory store for the session, so a paused download resumes from its bytes. */
let previewIO: (PartsIO & { files: Map<string, Uint8Array> }) | null = null;
const previewStore = () => (previewIO ??= createMemoryIO());

/** The storage of the cloud download on this platform (null: none, e.g. the plain browser preview). */
function cloudIO(): PartsIO | null {
  if (isPreviewCloudDownload()) return previewStore();
  if (isWeb) return null;
  return nativePartsIO();
}

/** Browser connectivity (Playwright `setOffline` flips it): offline -> "ממתין לחיבור לרשת…". */
const browserConnectivity: Connectivity = { isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false };

/** Parts of a plan already on disk with the exact size of the manifest (the card's "ההורדה תמשיך" hint). */
export function countPartsOnDisk(m: CloudManifest, plan: Plan = 'full'): { onDisk: number; total: number } {
  const pkgs = planPackages(m, plan).packages.map((k) => packageOf(m, k));
  const total = pkgs.reduce((a, p) => a + p.parts.length, 0);
  if (isWeb) return { onDisk: 0, total };
  try {
    const dir = new Directory(Paths.document, PARTS_DIR);
    if (!dir.exists) return { onDisk: 0, total };
    let onDisk = 0;
    for (const pkg of pkgs) {
      for (const p of pkg.parts) {
        const f = new File(dir, p.name);
        if (f.exists && f.size === p.sizeBytes) onDisk++;
      }
    }
    return { onDisk, total };
  } catch {
    return { onDisk: 0, total };
  }
}

/** Removes the downloaded parts (and their partial / resume side files) of finished packages; no argument: everything. */
export function clearCloudParts(pkgs?: CloudPackageView[]): void {
  if (isWeb) {
    if (!pkgs) previewIO = null;
    return;
  }
  try {
    const dir = new Directory(Paths.document, PARTS_DIR);
    if (!dir.exists) return;
    if (!pkgs) return dir.delete();
    for (const pkg of pkgs) {
      for (const p of pkg.parts) {
        for (const suffix of ['', '.partial', '.partial.resume.json', '.partial.id', '.chunk']) {
          const f = new File(dir, p.name + suffix);
          if (f.exists) f.delete();
        }
      }
    }
  } catch (e) {
    console.warn('could not remove cloud library parts', e);
  }
}

function report(p: { stage: string; fraction: number | null; detail: string | null; download?: DownloadState }) {
  useLibraryJobs.getState().update(p);
}

const tmpDbOf = (kind: 'core' | 'extended') => (kind === 'extended' ? EXTENDED_TMP_DB : CORE_TMP_DB);
const cancelled = () => useLibraryJobs.getState().cancelRequested;
const pauseRequested = () => useLibraryJobs.getState().stopRequested === 'pause';

/**
 * Downloads, assembles, extracts and validates ONE package (core or extended) into its staging database
 * (SQLite/core_library.db.tmp | extended_library.db.tmp). `win` maps its download bytes onto the unified bar of the
 * whole flow. Throws DownloadPausedError on a pause (the bytes stay for the next run), DownloadError on a fatal failure.
 */
async function stagePackage(pkg: CloudPackageView, manifest: CloudManifest, manifestUrl: string, win: Win, delta: LibraryDelta | null): Promise<{ bytes: number; via: 'delta' | 'full' } | void> {
  const io = nativePartsIO();
  const tmp = tmpDbOf(pkg.kind);
  // Staged + validated by an earlier run that could not install it (backgrounded without the service, or killed):
  // only the install is left. The instant meta checks run again; the gigabytes are not downloaded / unpacked again.
  if (await stagedReadyOf(io, pkg, manifest.version, tmp)) {
    report({ stage: LABELS.validating, fraction: null, detail: win.label, download: 'completed' });
    setSessionStage(STAGES.VALIDATING, null, win.label, { force: true });
    try {
      await validateStagedCloud(manifest.version, tmp, partOf(pkg, manifest), { quickCheck: false });
      return;
    } catch (e) {
      console.warn('staged library no longer valid: downloading it again', e);
    }
  }
  // Incremental update first (shared/libraryDelta.js): any failure but a cancel / pause falls back to the full package.
  return stageWithFallback({
    pkg,
    delta,
    window: win,
    viaDelta: (d, w) => stageViaDelta(io, pkg, d, manifest, manifestUrl, w),
    viaFull: (w) => stageFullPackage(io, pkg, manifest, manifestUrl, w),
    isAbort: (e) => e instanceof CancelledError || cancelled() || (e as { paused?: boolean })?.paused === true,
    onFallback: async (e, d) => {
      console.warn(`delta update ${deltaKey(d)} failed, downloading the full package instead:`, e instanceof Error ? e.message : e);
      await discardDelta(io, d, manifest);
      const cur = await readDownloadState(io);
      const failed = Array.isArray(cur?.deltaFailed) ? (cur!.deltaFailed as string[]) : [];
      await patchDownloadState(io, { deltaFailed: [...new Set([...failed, deltaKey(d)])] });
      report({ stage: DELTA_FALLBACK_STAGE, fraction: null, detail: win.label, download: 'downloading' });
    },
  });
}

type Win = { offset: number; total: number; label: string };
const DELTA_STAGE = 'מעדכן את הספרייה (עדכון חלקי)…';
const DELTA_FALLBACK_STAGE = 'העדכון החלקי לא הותאם — מוריד את הספרייה המלאה…';
/** The installed database a delta of `kind` is applied to (a copy of it). */
const installedDbOf = (kind: 'core' | 'extended') => (kind === 'extended' ? EXTENDED_DB : CORE_DB);
/** Absolute file-system path of a database file (ATTACH takes a path, not a file:// URI). */
const pathOf = (name: string) => decodeURIComponent(dbFile(name).uri.replace(/^file:\/\//, ''));

/** Deletes everything a delta attempt left behind (its parts, its database, the half-applied copy). */
async function discardDelta(io: PartsIO, d: LibraryDelta, manifest: CloudManifest): Promise<void> {
  const view = deltaPackageOf(manifest, d);
  clearCloudParts([view]);
  for (const name of [view.dbName, tmpDbOf(d.kind)]) {
    try {
      removeDbFiles(name);
      removeStreamTemp(name);
    } catch (e) {
      console.warn('could not remove a delta file', e);
    }
  }
  await dropStaged(io, d.kind);
  await patchDownloadState(io, { packages: { [d.kind]: null } });
}

/**
 * Incremental update of ONE package: the delta (a small SQLite database, zipped + split like the packages) is downloaded
 * by the same engines (WorkManager / streaming, SHA-256 of every part and of the zip), the INSTALLED database is copied to
 * the staging name, the delta is applied to the copy in one transaction (shared/libraryDelta.js applyDelta: the base
 * fingerprint must be the release the delta was cut from, the result's fingerprint must be the published package's),
 * then PRAGMA quick_check + the usual meta checks run and the copy is recorded as staged: from here it is installed
 * exactly like a full download. The active database is never written.
 */
async function stageViaDelta(io: PartsIO, pkg: CloudPackageView, d: LibraryDelta, manifest: CloudManifest, manifestUrl: string, win: Win): Promise<void> {
  const view = deltaPackageOf(manifest, d);
  const tmp = tmpDbOf(pkg.kind);
  const base = dbFile(installedDbOf(pkg.kind));
  if (!base.exists) throw new Error('הספרייה המותקנת לא נמצאה');
  const free = freeDiskBytes();
  const need = d.targetDbBytes + d.uncompressedDbBytes + d.totalZipBytes + FREE_SPACE_MARGIN_BYTES;
  if (free != null && free < need) throw new Error(`אין מספיק מקום לעדכון חלקי (${formatBytes(need)})`);
  await dropStaged(io, pkg.kind);
  removeDbFiles(tmp);
  removeStreamTemp(tmp);
  removeDbFiles(view.dbName);
  removeStreamTemp(view.dbName);
  // 1. The delta itself: downloaded, SHA-256 verified and unzipped into SQLite/<kind>_library.delta.db.
  await downloadPackageTo(io, view, manifestUrl, win, view.dbName, async () => undefined);
  // 2. A copy of the installed database (the active one stays untouched and open).
  report({ stage: DELTA_STAGE, fraction: null, detail: `${win.label} · מעתיק את הספרייה המותקנת`, download: 'completed' });
  setSessionStage(STAGES.VALIDATING, null, DELTA_STAGE, { force: true });
  await base.copy(dbFile(tmp));
  // 3. Apply + verify (base fingerprint, one transaction, target fingerprint).
  const db = await openDatabaseAsync(tmp);
  let closed = false;
  try {
    await db.execAsync('PRAGMA journal_mode = DELETE;');
    await db.runAsync('ATTACH DATABASE ? AS delta', [pathOf(view.dbName)]);
    const r = await applyDelta(
      { all: (sql, params) => db.getAllAsync(sql, params as (string | number | null)[]), exec: (sql) => db.execAsync(sql) },
      {
        alias: 'delta',
        expect: d,
        isCancelled: cancelled,
        onStep: (step) => report({ stage: DELTA_STAGE, fraction: null, detail: `${win.label} · ${DELTA_STEP_TEXT[step] ?? 'מחיל שינויים'}`, download: 'completed' }),
      },
    );
    await db.execAsync('DETACH DATABASE delta;');
    await closeQuietly(db);
    closed = true;
    console.log(`delta update ${deltaKey(d)}: ${r.changedBooks} changed / ${r.removedBooks} removed book(s) in ${r.ms} ms`);
  } catch (e) {
    if (!closed) await closeQuietly(db);
    if (e instanceof DeltaError && e.code === 'cancelled') throw new CancelledError();
    throw e;
  } finally {
    removeDbFiles(view.dbName);
  }
  // 4. quick_check + meta (version / part / schema), then the copy is THE staged package.
  report({ stage: LABELS.validating, fraction: null, detail: win.label, download: 'completed' });
  await validateStagedCloud(manifest.version, tmp, partOf(pkg, manifest), { quickCheck: true });
  await markStaged(io, pkg, manifest.version, tmp, false);
  clearCloudParts([view]);
}

const DELTA_STEP_TEXT: Record<string, string> = { base: 'מאמת את הספרייה המותקנת', target: 'מאמת את התוצאה' };
const FREE_SPACE_MARGIN_BYTES = 200 * 1024 * 1024;

/** The full package (the pre-delta path): downloaded, verified, unzipped, validated and recorded as staged. */
async function stageFullPackage(io: PartsIO, pkg: CloudPackageView, manifest: CloudManifest, manifestUrl: string, win: Win): Promise<void> {
  const tmp = tmpDbOf(pkg.kind);
  await dropStaged(io, pkg.kind);
  removeDbFiles(tmp);
  removeStreamTemp(tmp);
  await downloadPackageTo(io, pkg, manifestUrl, win, tmp, async (validated) => {
    report({ stage: LABELS.validating, fraction: null, detail: win.label, download: 'completed' });
    setSessionStage(STAGES.VALIDATING, null, win.label, { force: true });
    // The native quick_check passed: only the instant meta / version / part / table checks are left for JS.
    await validateStagedCloud(manifest.version, tmp, partOf(pkg, manifest), { quickCheck: !validated });
    await markStaged(io, pkg, manifest.version, tmp, validated);
  });
}

/**
 * Downloads one package (full or delta) into the SQLite database `dest` and runs `finish(nativeValidated)` on it: the
 * Android stream (modules/streaming-download) or the resumable parts pipeline (WorkManager / DownloadTask + native or JS
 * finalize). `dest` is removed on any failure.
 */
async function downloadPackageTo(io: PartsIO, pkg: CloudPackageView, manifestUrl: string, win: Win, dest: string, finish: (nativeValidated: boolean) => Promise<void>): Promise<void> {
  const streaming = hasStreamingDownloads();
  const strategy = chooseCloudStrategy({
    platform: 'android',
    streaming,
    resumableBytes: streaming ? await resumableBytesOf(io, pkg) : 0,
    streamFailed: streaming && (await streamFailedOf(io)).includes(pkg.fullZipSha256),
  });
  if (strategy === 'streaming') {
    clearCloudParts([pkg]); // stale bytes of another release / an older engine: free the space the stream needs
    try {
      return await streamPackage(io, pkg, manifestUrl, win, dest, finish);
    } catch (e) {
      // Damaged bytes (the decoded DB overran its exact size, a bad archive, a SHA-256 mismatch): streaming again would
      // repeat the whole transfer unchecked. Stage this package through the verified parts pipeline instead, now and on
      // every later attempt of this release; anything else (network, server, disk, cancel, pause) is thrown as before.
      if (!isStreamIntegrityError(e) || cancelled() || !hasRoomForParts(pkg)) throw e;
      await patchDownloadState(io, { status: 'downloading', error: null, mode: null, streamFailed: [...new Set([...(await streamFailedOf(io)), pkg.fullZipSha256])] });
      useLibraryJobs.getState().update({ pausable: true, streaming: false });
      report({ stage: RETRY_VERIFIED_LABEL, fraction: win.total ? win.offset / win.total : 0, detail: win.label, download: 'downloading' });
    }
  }
  // WorkManager runs the transfer in its own foreground service. The steps after it run under the library session's
  // service when there is one (Android with modules/streaming-download: native finalize, see finalizeNative), else
  // under the job's (started while the app is in the foreground). Without WorkManager (Expo Go) the whole stage
  // needs a service.
  const native = hasNativeBackgroundDownloads();
  const nativeFinalize = hasLibrarySessions();
  await adoptLegacyPartials(io, pkg);
  const run = async () => {
    let r: { validated?: boolean };
    try {
      r = await stageCloudLibrary(io, pkg, {
        manifestUrl,
        engine: deviceDownloadEngine(partsDir()),
        dbName: dest,
        window: win,
        isCancelled: cancelled,
        isPauseRequested: pauseRequested,
        report,
        pollMs: 500,
        // The poll / backoff waits must run with the app in the background (JS timers are frozen there).
        sleep: safeSleep,
        yieldFn: () => Promise.resolve(),
        keepAwake: (fn) => withKeepAwake(CLOUD_KEEP_AWAKE_TAG, () => (native && !sessionHoldsProcess() ? withJobService(LABELS.assembling, fn) : fn())),
        finalize: nativeFinalize ? () => finalizeNative(pkg, dest, win) : undefined,
      });
    } catch (e) {
      if (cancelled()) throw new CancelledError();
      throw e;
    }
    await finish(!!r.validated);
  };
  try {
    await (native || sessionHoldsProcess() ? run() : withJobService('מוריד ספרייה מהענן…', run));
  } catch (e) {
    removeDbFiles(dest); // the parts stay: the next attempt resumes
    throw e;
  }
}

/** A release with an extended pack stamps its core database `part = core`; an older one-database release has no part. */
const partOf = (pkg: CloudPackageView, manifest: CloudManifest): 'core' | 'extended' | null => (pkg.kind === 'extended' ? 'extended' : manifest.extended ? 'core' : null);

type StagedMap = Record<string, unknown>;
const stagedOf = (saved: PersistedDownload | null): StagedMap => (saved?.staged && typeof saved.staged === 'object' ? { ...(saved.staged as StagedMap) } : {});

/** The package's staging DB is in place, of this release, with its recorded size: only the install is left. */
async function stagedReadyOf(io: PartsIO, pkg: CloudPackageView, version: string, tmp: string): Promise<boolean> {
  const rec = stagedOf(await readDownloadState(io))[pkg.kind];
  const f = dbFile(tmp);
  return isStagedReady(rec, pkg, version, f.exists ? f.size : null);
}

/**
 * Records the package as staged + validated (one atomic write, together with the end of its download record): from
 * here on a kill or a background stall costs nothing but the install (src/db/library.ts keeps the file on launch).
 */
async function markStaged(io: PartsIO, pkg: CloudPackageView, version: string, tmp: string, nativeValidated: boolean): Promise<void> {
  const staged = stagedOf(await readDownloadState(io));
  staged[pkg.kind] = stagedRecord(pkg, version, dbFile(tmp).size, nativeValidated);
  // status stays in flight ('verifying', not the transfer's 'completed'): a kill before the install resumes on launch.
  await patchDownloadState(io, { staged, status: 'verifying', packages: { [pkg.kind]: null } });
}

async function dropStaged(io: PartsIO, kind: 'core' | 'extended'): Promise<void> {
  const cur = await readDownloadState(io);
  if (!cur) return;
  const staged = stagedOf(cur);
  if (!(kind in staged)) return;
  delete staged[kind];
  await patchDownloadState(io, { staged });
}

/**
 * The post-download finalization of a resumable (WorkManager) download, natively: the verified parts on the device are
 * read back to back, every part SHA-256 + the whole-zip SHA-256 are checked again on the fly, the zip is inflated
 * straight into the staging DB and quick_check-ed, on a native thread inside the session's foreground service
 * ("פורס את הספרייה… 45%" -> "מאמת את תקינות הקובץ…" -> "בודק את תקינות מסד הנתונים…"). The parts stay until the
 * install (a failure here retries from them).
 */
async function finalizeNative(pkg: CloudPackageView, tmp: string, win: { offset: number; total: number; label: string }): Promise<{ validated: boolean }> {
  const dir = partsDir();
  const spec = specForLocalParts(pkg, (name) => new File(dir, name).uri, dbFile(tmp).uri);
  const toLine = createProgressMapper({ expectedBytes: pkg.uncompressedDbBytes, local: true });
  setSessionStage(STAGES.ASSEMBLING, 0, win.label);
  const r = await runStreamingDownload(spec, {
    isCancelled: cancelled,
    onProgress: (e) => {
      const line = toLine(e);
      const detail = win.label ? `${win.label} · ${line.detail}` : line.detail;
      report({ ...line, detail });
      setSessionStage(stageOfNativePhase(e.phase, true), line.fraction, detail, { notify: false });
    },
  });
  if (r.ok) return { validated: r.validated === true };
  if (isNotificationCancel(r)) useLibraryJobs.getState().requestCancel();
  if (isCancelledResult(r) || cancelled()) throw new CancelledError();
  throw streamErrorFrom(r);
}

/** Job stage while a package whose stream failed on its data is downloaded again as verified parts. */
const RETRY_VERIFIED_LABEL = 'הנתונים נפגמו בדרך — מוריד שוב בחלקים מאומתים…';

/** Packages (fullZipSha256) whose stream failed on its data: staged through the verified parts pipeline from then on. */
async function streamFailedOf(io: PartsIO): Promise<string[]> {
  const saved = await readDownloadState(io);
  return Array.isArray(saved?.streamFailed) ? (saved!.streamFailed as string[]) : [];
}

/** The parts pipeline keeps the archive next to the database: zip + database + the margin must fit (unknown free space never blocks). */
function hasRoomForParts(pkg: CloudPackageView): boolean {
  const free = freeDiskBytes();
  return free == null || free >= pkg.totalZipBytes + pkg.uncompressedDbBytes + FREE_SPACE_MARGIN_BYTES;
}

/** Bytes of a resumable parts download of THIS release already on disk (0: none, or bytes of another release). */
async function resumableBytesOf(io: PartsIO, pkg: CloudPackageView): Promise<number> {
  const saved = await readDownloadState(io);
  const rec = (saved?.packages as Record<string, { release?: string } | null> | undefined)?.[pkg.kind];
  if (!rec || rec.release !== pkg.fullZipSha256) return 0;
  return existingBytes(io, pkg);
}

/**
 * Android streaming (modules/streaming-download): the package's parts -> ONE stream -> zip decoder -> the staging DB.
 * Nothing but the database is written; a failure / cancellation leaves no file behind. Not resumable across a pause or
 * a kill (no bytes are kept), so the job shows only "ביטול"; a pause requested anyway stops it like a cancel and is
 * recorded as paused (the next run restarts this package; packages already installed stay installed).
 */
async function streamPackage(io: PartsIO, pkg: CloudPackageView, manifestUrl: string, win: Win, tmp: string, finish: (nativeValidated: boolean) => Promise<void>): Promise<void> {
  useLibraryJobs.getState().update({ pausable: false, streaming: true });
  // Nothing of this package survives an interruption: the saved progress is that of the packages before it.
  await patchDownloadState(io, { mode: 'streaming', progress: { done: win.offset, total: win.total } });
  // The notification shows the WHOLE flow's percentage (core + extended in one bar), like the job card.
  // validateSqlite: the quick_check runs natively right after the rename, still inside the service.
  const spec = specForCloudPackage(pkg, manifestUrl, dbFile(tmp).uri, undefined, { notificationTitle: 'מוריד ספרייה…', progressOffset: win.offset, progressTotal: win.total, validateSqlite: true });
  const toLine = createProgressMapper({ window: win, expectedBytes: pkg.uncompressedDbBytes });
  const stop = () => cancelled() || pauseRequested();
  let validated = false;
  try {
    // The native stream runs in its own dataSync foreground service (WakeLock + notification): no job service here,
    // or Android would show two notifications.
    await withKeepAwake(CLOUD_KEEP_AWAKE_TAG, async () => {
        report({ stage: 'מוריד…', fraction: win.total ? win.offset / win.total : 0, detail: win.label, download: 'downloading' });
        const r = await runStreamingDownload(spec, {
          isCancelled: stop,
          onProgress: (e) => {
            const line = toLine(e);
            report(line);
            setSessionStage(stageOfNativePhase(e.phase, false), line.fraction, line.detail, { notify: false });
          },
        });
        if (r.ok) {
          validated = r.validated === true;
          return;
        }
        // "ביטול" in the notification = the app's ביטול.
        if (isNotificationCancel(r)) useLibraryJobs.getState().requestCancel();
        if (isCancelledResult(r) || stop()) {
          if (cancelled()) throw new CancelledError();
          await patchDownloadState(io, { status: 'paused' });
          throw new DownloadPausedError({ doneBytes: win.offset, totalBytes: win.total });
        }
        const err = streamErrorFrom(r);
        await patchDownloadState(io, { status: 'error', error: { code: err.code, message: err.message, diagnostic: err.diagnostic } });
        throw err;
    });
    await finish(validated);
  } catch (e) {
    removeDbFiles(tmp);
    removeStreamTemp(tmp);
    throw e;
  }
}

/**
 * Builds before the WorkManager engine kept `<part>.partial` + a `.partial.id` sidecar (the part's SHA-256) and 4 MB
 * `.chunk` temp files. A partial whose sidecar matches this release is adopted (continued; SHA-256 still verified at
 * the end), the side files are removed.
 */
async function adoptLegacyPartials(io: PartsIO, pkg: CloudPackageView): Promise<void> {
  const saved = await readDownloadState(io);
  const known = (saved?.packages as Record<string, { release?: string } | null> | undefined)?.[pkg.kind];
  let adopt = false;
  for (const p of pkg.parts) {
    const id = `${p.name}.partial.id`;
    if ((await io.size(id)) != null) {
      const sha = String(await io.readText(id)).trim();
      if (sha === p.sha256 && !known) adopt = true;
      await io.remove(id);
    }
    await io.remove(`${p.name}.chunk`);
  }
  if (adopt) await patchDownloadState(io, { packages: { [pkg.kind]: { release: pkg.fullZipSha256, verified: {}, corrupt: {} } } });
}

/** quick_check + meta + schema of a staged DB (returns its version). `part` = the expected `meta.part` (null: none). */
export async function validateStagedCloud(expectedVersion: string, dbName: string = CORE_TMP_DB, part: 'core' | 'extended' | null = null, opts: { quickCheck?: boolean } = {}): Promise<string> {
  const db = await openDatabaseAsync(dbName);
  try {
    await db.execAsync('PRAGMA query_only = ON;');
    // Skipped only when the native finalize job's quick_check (system SQLite, same file) already said "ok".
    if (opts.quickCheck !== false) {
      const check = await db.getAllAsync<Record<string, string>>('PRAGMA quick_check');
      const verdict = check.map((r) => Object.values(r)[0]);
      if (verdict.length !== 1 || verdict[0] !== 'ok') throw new Error(`בדיקת שלמות SQLite נכשלה: ${verdict.slice(0, 3).join('; ')}`);
    }
    const info = coreInfoFromMeta(await readMeta(toAdapter(db)), null);
    if (!info) throw new Error('הקובץ אינו ספריית קרן זוית (חסרה טבלת meta)');
    if (info.scriptVersion > SCHEMA_VERSION) throw new Error('הספרייה דורשת גרסה חדשה יותר של האפליקציה');
    if (info.version !== expectedVersion) throw new Error(`גרסת הספרייה (${info.version}) אינה תואמת ל-manifest (${expectedVersion})`);
    if (part && info.part !== part) throw new Error(`סוג הספרייה (${info.part ?? 'ללא'}) אינו תואם למצופה (${part})`);
    const row = await db.getFirstAsync<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('books', 'paragraphs', 'toc_nodes', 'paragraphs_fts', 'links', 'ref_links')");
    if (!row || row.n < 6) throw new Error('מבנה מסד הנתונים חסר');
    return info.version;
  } finally {
    await closeQuietly(db);
  }
}

/** Browser e2e: the same pipeline over the session's in-memory storage for ONE package; resolves once the bytes are a SQLite database. */
async function stagePackageForPreview(pkg: CloudPackageView, manifestUrl: string, win: { offset: number; total: number; label: string }): Promise<void> {
  const io = previewStore();
  const delay = (globalThis as { __KODESHREAD_E2E_POLL_MS__?: number }).__KODESHREAD_E2E_POLL_MS__;
  try {
    await stageCloudLibrary(io, pkg, {
      manifestUrl,
      engine: createHttpEngine({ io, connectivity: browserConnectivity, backoffBaseMs: 300, backoffCapMs: 1200, onlinePollMs: 200 }),
      dbName: tmpDbOf(pkg.kind),
      window: win,
      isCancelled: cancelled,
      isPauseRequested: pauseRequested,
      report,
      pollMs: typeof delay === 'number' ? delay : 50,
    });
  } catch (e) {
    if (cancelled()) throw new CancelledError();
    throw e;
  }
  const db = io.files.get(tmpDbOf(pkg.kind));
  const head = db?.subarray(0, 15);
  if (!head || String.fromCharCode(...head) !== 'SQLite format 3') throw new Error('הקובץ שחולץ אינו מסד SQLite');
  io.remove(tmpDbOf(pkg.kind)); // "installed" (the preview records it instead)
}

export interface CloudFlowHooks {
  installCore: () => Promise<void>;
  installExtended: () => Promise<void>;
  /** Called after a stage is installed (the browser preview records it instead of installing). */
  onInstalled: (kind: 'core' | 'extended', version: string) => void;
}

/** The installed databases a delta can be applied to (their meta: version / part / schema / source). */
export interface InstalledDatabases {
  core: InstalledDbInfo | null;
  extended: InstalledDbInfo | null;
}

/** The delta that upgrades the installed `kind` database to the manifest's version (pure choice, shared/libraryDelta.js). */
export function pickDelta(manifest: CloudManifest, kind: 'core' | 'extended', installed: InstalledDatabases, failed: string[] = []) {
  let fullZipBytes: number;
  try {
    fullZipBytes = packageOf(manifest, kind).totalZipBytes;
  } catch {
    return { delta: null, reason: 'no-deltas' as const };
  }
  return chooseDelta({ manifest, kind, installed: installed[kind], schemaVersion: SCHEMA_VERSION, fullZipBytes, failed });
}

/** Download size of a plan with the deltas that apply (the card's "עדכון חלקי" line); null when no delta applies. */
export function deltaPlanBytes(manifest: CloudManifest, plan: Plan, installed: InstalledDatabases): { bytes: number; fullBytes: number; kinds: ('core' | 'extended')[] } | null {
  let bytes = 0;
  let fullBytes = 0;
  const kinds: ('core' | 'extended')[] = [];
  for (const kind of planPackages(manifest, plan).packages) {
    const full = packageOf(manifest, kind).totalZipBytes;
    const d = pickDelta(manifest, kind, installed).delta;
    fullBytes += full;
    bytes += d ? d.totalZipBytes : full;
    if (d) kinds.push(kind);
  }
  return kinds.length ? { bytes, fullBytes, kinds } : null;
}

/** A cloud download that did not finish (paused, failed, or interrupted by a kill): the card's "המשך הורדה". */
export interface PendingCloudDownload {
  status: DownloadState;
  plan: Plan;
  manifest: CloudManifest;
  manifestUrl: string;
  progress: { done: number; total: number } | null;
  error: { code: string; message: string; diagnostic: string } | null;
  updatedAt: string | null;
  /** It was a streamed download (Android): no bytes were kept, "המשך הורדה" restarts the package that was running. */
  streaming: boolean;
  /** A package is staged + validated: only its install is left (resumed on launch, no download). */
  staged: boolean;
}

/** The saved, unfinished cloud download (null when there is none). */
export async function pendingCloudDownload(): Promise<PendingCloudDownload | null> {
  const io = cloudIO();
  if (!io) return null;
  const s: PersistedDownload | null = await readDownloadState(io);
  if (!s || !s.manifest || !s.plan || !s.manifestUrl) return null;
  const staged = hasStagedPackage(s);
  let status = (s.status ?? 'paused') as DownloadState;
  // Only the install of a staged package is left: still in flight, whatever the last transfer recorded.
  if (staged && (status === 'idle' || status === 'completed')) status = 'verifying';
  if (status === 'idle' || status === 'completed') return null;
  let manifest: CloudManifest;
  try {
    manifest = validateCloudManifest(s.manifest);
  } catch {
    return null;
  }
  return { status, plan: s.plan as Plan, manifest, manifestUrl: String(s.manifestUrl), progress: s.progress ?? null, error: s.error ?? null, updatedAt: s.updatedAt ?? null, streaming: s.mode === 'streaming', staged };
}

/**
 * On launch: should the saved download continue by itself? Only one that was running when the app went away, and not
 * paused from the notification meanwhile (then it is recorded as paused and waits for "המשך הורדה").
 */
export async function shouldAutoResumeCloudDownload(p: PendingCloudDownload): Promise<boolean> {
  if (p.status !== 'downloading' && p.status !== 'waiting_for_network' && p.status !== 'verifying') return false;
  // Downloaded and validated, the install was cut short (background / kill): finish it, whatever the transfer says.
  if (p.staged) return true;
  // A streamed download has no WorkManager work: its status there (an older run) says nothing about it.
  if (p.streaming) return true;
  if (await nativeTransferWasStopped()) {
    const io = cloudIO();
    if (io) await patchDownloadState(io, { status: 'paused' });
    return false;
  }
  return true;
}

/** Stops a background transfer and deletes every downloaded byte + the saved state ("בטל הורדה"). */
export async function discardCloudDownload(): Promise<void> {
  await stopNativeDownload();
  const io = cloudIO();
  if (io) await clearDownloadState(io);
  clearCloudParts();
  removeStagedDbs();
}

/** The staging DBs of a flow that will not be installed (cancel / discard): never left behind as gigabytes. */
function removeStagedDbs(): void {
  if (isWeb) return;
  for (const name of [CORE_TMP_DB, EXTENDED_TMP_DB, deltaStagingName('core'), deltaStagingName('extended')]) {
    try {
      removeDbFiles(name);
    } catch (e) {
      console.warn('could not remove a staged library', e);
    }
  }
}

/**
 * The staged cloud download of one plan (see shared/libraryRelease.js flowOf):
 *   core      ספריית יסוד only
 *   extended  only the expansion pack (core.db is never downloaded again)
 *   full      core -> extended in ONE flow with ONE progress bar (total = the combined bytes of the packages left);
 *             a fresh install installs core as soon as it is staged, so a cancellation keeps it usable and the next run
 *             only finishes the extended pack; an UPDATE stages both first and swaps them back to back.
 * Every package is resumable (parts on disk, Range), pausable and SHA-256 verified; the flow is recorded in
 * cloud-download.json so a pause, a kill or a reboot continues it. Returns the installed book count.
 */
export async function runCloudFlow(
  manifest: CloudManifest,
  manifestUrl: string,
  plan: Plan,
  state: InstalledState,
  hooks: CloudFlowHooks,
  installed: InstalledDatabases = { core: null, extended: null },
): Promise<{ books: number; kinds: ('core' | 'extended')[]; via: Partial<Record<'core' | 'extended', 'delta' | 'full'>> }> {
  const preview = isPreviewCloudDownload();
  const io = cloudIO();
  if (!io) throw new Error('הורדת ספרייה אינה נתמכת בתצוגה המקדימה בדפדפן');
  const free = freeDiskBytes();
  const need = hasStreamingDownloads() ? requiredFreeBytesStreaming(planPackages(manifest, plan).uncompressedDbBytes) : requiredFreeBytesForPlan(manifest, plan);
  if (!preview && free != null && free < need * 0.5) {
    // The card already warned; this only stops a run that cannot possibly fit.
    throw new Error(storageVerdict(manifest, plan, free).message ?? 'אין מספיק מקום פנוי');
  }
  // (A saved download of another release is never continued: the controller drops partials of another fullZipSha256.)
  // A delta that failed earlier in this flow (recorded in the download state, kept across pause / kill) is not tried again.
  const saved = await readDownloadState(io);
  const failed = saved?.manifest && (saved.manifest as { version?: string }).version === manifest.version && Array.isArray(saved.deltaFailed) ? (saved.deltaFailed as string[]) : [];
  // Same for a package whose stream failed on its data (keyed by its fullZipSha256: a new release streams again).
  const streamFailed = Array.isArray(saved?.streamFailed) ? (saved!.streamFailed as string[]) : [];
  await patchDownloadState(io, { manifest, manifestUrl, plan, status: 'downloading', error: null, mode: null, deltaFailed: failed, streamFailed }); // streamPackage sets mode: 'streaming'
  const deltaOf = (kind: 'core' | 'extended') => (preview ? null : pickDelta(manifest, kind, installed, failed).delta);
  try {
    const r = await runStagedFlow({
      state,
      manifest,
      plan,
      bytesOf: (p: CloudPackageView) => deltaOf(p.kind)?.totalZipBytes ?? p.totalZipBytes,
      stage: (p: CloudPackageView, win) => (preview ? stagePackageForPreview(p, manifestUrl, win) : stagePackage(p, manifest, manifestUrl, win, deltaOf(p.kind))),
      install: async (p: CloudPackageView) => {
        if (!preview) {
          // Background handoff: the swap runs now if the session's service holds the process or the app is in front;
          // else the flow holds at the staged + validated state ("הספרייה מוכנה להתקנה") until the app is active.
          if (!sessionHoldsProcess()) useLibraryJobs.getState().update({ stage: LABELS.waiting_for_app, fraction: null, detail: STAGE_TITLES[p.kind], download: 'completed' });
          await waitForInstallWindow(cancelled);
          if (cancelled()) throw new CancelledError();
        }
        useLibraryJobs.getState().update({ stage: LABELS.installing, fraction: null, detail: STAGE_TITLES[p.kind], download: 'completed' });
        setSessionStage(STAGES.INSTALLING, null, STAGE_TITLES[p.kind]);
        if (!preview) {
          // The DB swap (drain readers, close, rename) must not be cut short by the device sleeping or the OS. Under the
          // session its service already holds the process (starting the job service from the background would be refused).
          const swap = () => (p.kind === 'core' ? hooks.installCore() : hooks.installExtended());
          await withKeepAwake(CLOUD_KEEP_AWAKE_TAG, () => (sessionHoldsProcess() ? swap() : withJobService(LABELS.installing, swap)));
          await dropStaged(io, p.kind);
          clearCloudParts([p]);
        }
        hooks.onInstalled(p.kind, manifest.version);
      },
    });
    await clearDownloadState(io);
    return { books: r.books, kinds: r.kinds, via: r.via };
  } catch (e) {
    if (e instanceof CancelledError || cancelled()) {
      await clearDownloadState(io);
      if (!preview) removeStagedDbs();
    }
    else if (!(e as { paused?: boolean })?.paused) {
      const cur = await readDownloadState(io);
      // A DownloadError was recorded by the controller with its diagnostic; any later failure is recorded here.
      if (cur && cur.status !== 'error') await patchDownloadState(io, { status: 'error', error: { code: 'stage', message: e instanceof Error ? e.message : String(e), diagnostic: e instanceof Error ? e.message : String(e) } });
    }
    throw e;
  }
}
