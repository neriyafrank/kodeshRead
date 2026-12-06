/**
 * The two on-device library databases (FileSystem document directory + 'SQLite/'):
 *
 *   core_library.db  main library: downloaded from a GitHub Release (src/services/coreLibrary.ts)
 *                    or built on the device from an Otzaria folder (src/services/localIndexer.ts).
 *                    Read-only at runtime; replaced atomically by renaming a verified staging
 *                    file of the same directory (installStagedCore).
 *   user_library.db  personal books imported on the device; created on first launch.
 *                    Ids >= USER_ID_BASE, so rows of both DBs never collide.
 *
 * Nothing is bundled in the APK any more. Queries go through the router from
 * shared/sources.js (per-book routing + cross-DB merging), see LibraryContext.
 *
 * Web preview only: there is no file system, so the sample library is imported from a
 * bundled asset (src/db/webSeed.web.ts) as the core DB, and imports are disabled.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File, Paths } from 'expo-file-system';
import { deleteDatabaseAsync, importDatabaseFromAssetAsync, openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import { Platform } from 'react-native';

import { describeError, installFile, recoverInterruptedSwap, swapMarkerOf } from '../../shared/coreFinalize';
import { READ_ONLY_PRAGMAS } from '../../shared/dbPragmas';
import { ensureLocalSchema } from '../../shared/bookPack';
import { ensureSchema, readMeta, SCHEMA_VERSION, type WriterDb } from '../../shared/indexer';
import type { QueryAdapter } from '../../shared/quickJump';
import { safeSleep } from '../lib/safeSleep';
import { closeQuietly } from './dbUtils';
import { webSeed } from './webSeed';

export const CORE_DB = 'core_library.db';
export const USER_DB = 'user_library.db';
/**
 * The optional expansion pack (ספריית יסוד -> ספרייה מלאה, shared/coreLibrary.js): a second read-only
 * database of the same schema next to core_library.db, ids >= EXTENDED_ID_BASE. Queried through the router,
 * never merged into the core file.
 */
export const EXTENDED_DB = 'extended_library.db';
/** Staging name of a downloaded extended DB before its atomic swap. */
export const EXTENDED_TMP_DB = 'extended_library.db.tmp';
/**
 * Books downloaded on demand (src/services/bookLibrary.ts, shared/bookPack.js): ONE writable library with the exact
 * schema of the core DB that holds any book of the cloud library under its published id (core ids as built, extended
 * ids + EXTENDED_ID_BASE), whether it arrived by a tap, a multi-select or "download all" by slices. The router asks it
 * first (its `ids`). A full package installed later removes the local copies it covers.
 */
export const LOCAL_DB = 'local_library.db';
/** The cloud starter database of earlier versions (replaced by LOCAL_DB; deleted on the first launch that finds it). */
export const LEGACY_STARTER_DB = 'starter_library.db';
/** Staging name for a downloaded core DB before the atomic swap. */
export const CORE_TMP_DB = 'core_library.db.tmp';
/** Documents/<dir>/<file>: the cloud download's parts + its persisted state (src/services/cloudLibrary.ts). */
export const CLOUD_PARTS_DIR = 'core_library_parts';
export const CLOUD_STATE_FILE = 'cloud-download.json';
/**
 * Working file of an on-device core build. Unlike CORE_TMP_DB it survives restarts: it holds
 * the build's checkpoint (ingestion_state), so an interrupted build resumes where it stopped.
 * Renamed to CORE_TMP_DB once complete, then installed like a download.
 */
export const CORE_BUILD_DB = 'core_library.build.db';
/**
 * File operations of a swap in the SQLite directory (shared/coreFinalize.js installFile / recoverInterruptedSwap).
 * Every File.move() is awaited (asynchronous in expo-file-system 58).
 */
const swapFs = {
  // The pauses of the swap (handle settle, WAL checkpoint retries) must end with the app in the background: RN's
  // setTimeout is frozen there, which held the install at finalize:close_db until the user came back.
  sleep: safeSleep,
  exists: (name: string) => dbFile(name).exists,
  remove: (name: string) => dbFile(name).delete(),
  move: (from: string, to: string) => dbFile(from).move(dbFile(to), { overwrite: true }),
  size: (name: string) => {
    const f = dbFile(name);
    return f.exists ? f.size : null;
  },
  writeText: (name: string, text: string) => dbFile(name).write(text),
  readText: (name: string) => dbFile(name).text(),
};

/**
 * A swap the app died in (or whose rename failed) is finished before the library is opened (its `<name>.swap`
 * marker names the validated staged file). Never throws: a failure is logged and the next open retries.
 */
async function recoverSwap(to: string): Promise<void> {
  try {
    const r = await recoverInterruptedSwap(swapFs, { to });
    if (r !== 'none') console.warn(`library install: interrupted swap of ${to} ${r === 'completed' ? 'completed' : 'cleaned up'}`);
  } catch (e) {
    console.warn(`library install: interrupted swap of ${to} could not be finished now (kept for the next launch)`, e);
  }
}

/** Pre-Milestone-5 builds copied the bundled library here. */
const LEGACY_DB = 'library.db';
const WEB_SEED_VERSION_KEY = 'kodeshread.webSeedVersion';

export const isWeb = Platform.OS === 'web';

/** `FileSystem.documentDirectory + 'SQLite/'` (expo-sqlite's default database directory). */
export function sqliteDir(): Directory {
  return new Directory(Paths.document, 'SQLite');
}

export function dbFile(name: string): File {
  return new File(sqliteDir(), name);
}

/** Deletes a database file and its journal / WAL side files (and a pending swap marker that names it as staged). */
export function removeDbFiles(name: string): void {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const f = dbFile(name + suffix);
    if (f.exists) f.delete();
  }
  // A marker must never outlive its staged file: a later, partial download under the same name would be installed.
  for (const target of [CORE_DB, EXTENDED_DB]) {
    const m = dbFile(swapMarkerOf(target));
    try {
      if (m.exists && m.textSync().includes(JSON.stringify(name))) m.delete();
    } catch {
      // unreadable marker: recoverInterruptedSwap removes it on the next open
    }
  }
}

export interface CoreInfo {
  version: string;
  builtAt: string | null;
  source: string | null;
  books: number;
  paragraphs: number;
  links: number;
  /** Size of core_library.db in bytes (null on web). */
  size: number | null;
  scriptVersion: number;
  /** build-db.js --scope the library was built with (`classical_full` | `all`, or `core` | `extended` for a stage); null = unknown (older / on-device builds). */
  scope: string | null;
  /** 'core' (ספריית יסוד) | 'extended' (expansion pack); null for a monolithic library (older builds / on-device build). */
  part: 'core' | 'extended' | null;
}

/** Meta row values as a CoreInfo, or null when this is not a valid core library. */
export function coreInfoFromMeta(meta: Record<string, string> | null, size: number | null): CoreInfo | null {
  if (!meta || !meta.db_version) return null;
  return {
    version: meta.db_version,
    builtAt: meta.built_at ?? null,
    source: meta.source ?? null,
    books: Number(meta.books ?? 0),
    paragraphs: Number(meta.paragraphs ?? 0),
    links: Number(meta.links ?? 0),
    size,
    scriptVersion: Number(meta.script_version ?? 0),
    scope: meta.scope ? meta.scope : null,
    part: meta.part === 'core' || meta.part === 'extended' ? meta.part : null,
  };
}

/** Read adapter used by the shared (platform-independent) query modules. */
export function toAdapter(db: SQLiteDatabase): QueryAdapter {
  return {
    all: <T,>(sql: string, params: (string | number | null)[]) => db.getAllAsync<T>(sql, params),
  };
}

/** Writer adapter for shared/indexer.js. */
export function toWriter(db: SQLiteDatabase): WriterDb {
  return {
    exec: (sql) => db.execAsync(sql),
    run: (sql, params) => db.runAsync(sql, params),
    all: <T,>(sql: string, params: (string | number | null)[]) => db.getAllAsync<T>(sql, params),
  };
}

// --- core --------------------------------------------------------------------

/** Adopts the library copied by pre-Milestone-5 builds instead of deleting it. */
async function migrateLegacyDb(): Promise<void> {
  const legacy = dbFile(LEGACY_DB);
  if (!legacy.exists) return;
  const core = dbFile(CORE_DB);
  if (core.exists) removeDbFiles(LEGACY_DB);
  // File.move() is asynchronous: it must be awaited before anything touches either name.
  else await legacy.move(core);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const f = dbFile(LEGACY_DB + suffix);
    if (f.exists) f.delete();
  }
}

async function openReadOnly(name: string): Promise<SQLiteDatabase> {
  const db = await openDatabaseAsync(name);
  // Read-only fast path (shared/dbPragmas.js): no consistency checks at startup, 16MB page cache per connection,
  // temp tables in memory, memory-mapped reads.
  await db.execAsync(READ_ONLY_PRAGMAS);
  return db;
}

/**
 * Older app versions moved a finished on-device build to CORE_TMP_DB with an un-awaited
 * File.move() and could fail before installing it; the staging file was then deleted on the next
 * launch, throwing away hours of indexing. A staged file that is a complete LOCAL build
 * (meta.source "local:…") is now moved back to CORE_BUILD_DB, where the resume card offers to
 * install it. Anything else (an interrupted download) is deleted as before.
 */
/**
 * A cloud download staged + validated in `name` whose install is still pending (the app went to the background or
 * died between the check and the swap): cloud-download.json (src/services/cloudLibrary.ts, shared/finalizeSession.js
 * stagedRecord) names it with its exact size. Such a file is kept on launch; the resumed flow installs it without
 * downloading anything again. Unreadable / mismatched = not pending.
 */
export async function stagedDownloadPending(kind: 'core' | 'extended', name: string): Promise<boolean> {
  if (isWeb) return false;
  try {
    const state = new File(new Directory(Paths.document, CLOUD_PARTS_DIR), CLOUD_STATE_FILE);
    if (!state.exists) return false;
    const rec = (JSON.parse(await state.text()) as { staged?: Record<string, { validated?: boolean; bytes?: number } | null> } | null)?.staged?.[kind];
    const tmp = dbFile(name);
    return !!rec && rec.validated === true && tmp.exists && Number(rec.bytes) === tmp.size;
  } catch {
    return false;
  }
}

async function salvageOrRemoveStaging(): Promise<void> {
  // A validated download whose install did not finish (marker still names it) is never thrown away.
  if (dbFile(swapMarkerOf(CORE_DB)).exists) return;
  // Nor one staged + validated while the app was in the background (installed by the resumed flow).
  if (await stagedDownloadPending('core', CORE_TMP_DB)) return;
  const tmp = dbFile(CORE_TMP_DB);
  if (tmp.exists && !dbFile(CORE_BUILD_DB).exists) {
    let local = false;
    let db: SQLiteDatabase | null = null;
    try {
      db = await openDatabaseAsync(CORE_TMP_DB, { useNewConnection: true });
      const rows = await db.getAllAsync<{ key: string; value: string }>("SELECT key, value FROM meta WHERE key IN ('source', 'db_version')", []);
      const meta = Object.fromEntries(rows.map((r) => [r.key, r.value]));
      local = !!meta.db_version && String(meta.source ?? '').startsWith('local:');
    } catch {
      local = false;
    } finally {
      await closeQuietly(db);
    }
    if (local) {
      try {
        // The WAL (if any) travels with its database file, before anything opens the new name.
        for (const suffix of ['-wal', '-shm', '']) {
          const f = dbFile(CORE_TMP_DB + suffix);
          if (f.exists) await f.move(dbFile(CORE_BUILD_DB + suffix), { overwrite: true });
        }
        return;
      } catch (e) {
        console.warn('finished build could not be recovered from the staging file', e);
        return; // kept: never delete a complete library because a rename failed
      }
    }
  }
  removeDbFiles(CORE_TMP_DB);
}

/** The file is damaged or not SQLite at all (as opposed to busy / locked / out of memory). */
const isCorruption = (e: unknown) => /not a database|malformed|SQLITE_NOTADB|SQLITE_CORRUPT|file is encrypted/i.test(describeError(e));

/**
 * Opens core_library.db if it exists and is a valid library (meta.db_version present,
 * compatible schema). Returns null on first launch.
 *
 * Only a file that is provably not a library (no meta.db_version, or SQLite reports it corrupt)
 * is deleted. A transient failure (busy, locked, out of memory right after a swap) never deletes a
 * 1GB library: it returns null (`strict`: throws), and the next open tries again.
 */
export async function openCoreDatabase(opts: { strict?: boolean } = {}): Promise<{ db: SQLiteDatabase; info: CoreInfo } | null> {
  if (isWeb) return openWebSeed();
  const dir = sqliteDir();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  await migrateLegacyDb();
  await recoverSwap(CORE_DB);
  // A staging file left over from an interrupted download is never trusted. (An on-device build
  // waits in CORE_BUILD_DB with its checkpoint, see localIndexer.ts.)
  await salvageOrRemoveStaging();
  const file = dbFile(CORE_DB);
  if (!file.exists) return null;
  let db: SQLiteDatabase | null = null;
  try {
    db = await openReadOnly(CORE_DB);
    // Unlike readMeta(), a failing query throws here: "locked" must not read as "not a library".
    const rows = await db.getAllAsync<{ key: string; value: string }>('SELECT key, value FROM meta', []);
    const meta: Record<string, string> = {};
    for (const r of rows) meta[r.key] = r.value;
    const info = coreInfoFromMeta(meta, file.size);
    if (!info) {
      await closeQuietly(db);
      db = null;
      console.warn('core_library.db is not a library database, removing it');
      removeDbFiles(CORE_DB);
      return null;
    }
    if (info.scriptVersion > SCHEMA_VERSION) throw new Error(`library schema ${info.scriptVersion} is newer than this app (${SCHEMA_VERSION})`);
    return { db, info };
  } catch (e) {
    await closeQuietly(db);
    if (/no such table: meta/i.test(describeError(e)) || isCorruption(e)) {
      console.warn('core_library.db is unusable, removing it:', e);
      removeDbFiles(CORE_DB);
      return null;
    }
    if (opts.strict) throw e;
    console.warn('core_library.db could not be opened now (kept for the next attempt):', e);
    return null;
  }
}

async function openWebSeed(): Promise<{ db: SQLiteDatabase; info: CoreInfo } | null> {
  if (!webSeed) return null;
  const stored = await AsyncStorage.getItem(WEB_SEED_VERSION_KEY).catch(() => null);
  if (stored !== webSeed.version) {
    await importDatabaseFromAssetAsync(CORE_DB, { assetId: webSeed.asset, forceOverwrite: true });
    await AsyncStorage.setItem(WEB_SEED_VERSION_KEY, webSeed.version).catch(() => undefined);
  }
  const db = await openReadOnly(CORE_DB);
  const info = coreInfoFromMeta(await readMeta(toAdapter(db)), null);
  if (!info) {
    await db.closeAsync();
    return null;
  }
  return { db, info };
}

/**
 * Atomically replaces core_library.db with a verified staging file in the same SQLite directory:
 * CORE_TMP_DB (a download) or CORE_BUILD_DB (an on-device build, already sealed by
 * localIndexer.ts). Every sub-step is named (shared/coreFinalize.js):
 *   finalize:check_staged     the staged file exists
 *   finalize:close_db         `closeCore()` releases every outgoing connection (core, expansion, local: drained,
 *                             `mmap_size = 0`, WAL checkpoint, closed; shared/dbPragmas.js releaseForSwap), then a
 *                             short pause lets the native handles go
 *   finalize:remove_sidecars  the OLD library's -wal / -shm / -journal are deleted
 *   finalize:swap_file        `<to>.swap` intent marker, an awaited same-directory rename, verified by size; a failed
 *                             move removes a truncated copy (expo's copy fallback) and keeps the staged file + marker
 *   finalize:reopen_db        `reopenCore()` opens and validates the new library
 * A crash or failure mid-swap is finished on the next open (recoverSwap, before anything opens the file).
 * If anything fails before the rename, the staged file is untouched (a build stays resumable).
 */
export async function installStagedCore<T>(o: { from?: string; to?: string; closeCore: () => Promise<void>; reopenCore: () => Promise<T>; warn?: (w: { step: string; message: string }) => void }): Promise<T> {
  return installFile(
    {
      ...swapFs,
      closeCore: o.closeCore,
      reopenCore: o.reopenCore,
    },
    { from: o.from ?? CORE_TMP_DB, to: o.to ?? CORE_DB, warn: o.warn },
  );
}

/** Removes the core library (the personal library is untouched). */
export async function deleteCoreDatabase(): Promise<void> {
  if (isWeb) {
    await deleteDatabaseAsync(CORE_DB).catch(() => undefined);
    await AsyncStorage.removeItem(WEB_SEED_VERSION_KEY).catch(() => undefined);
    return;
  }
  removeDbFiles(CORE_DB);
}

// --- extended ------------------------------------------------------------------

/**
 * Opens extended_library.db when it is installed and is a valid extended library of this schema; null otherwise
 * (a file that is not an extended library is removed, a transient failure keeps it for the next attempt).
 */
export async function openExtendedDatabase(): Promise<{ db: SQLiteDatabase; info: CoreInfo } | null> {
  if (isWeb) return null;
  await recoverSwap(EXTENDED_DB);
  // A staging file left by an interrupted download is never trusted (unless its install is pending: marker).
  if (!dbFile(swapMarkerOf(EXTENDED_DB)).exists && !(await stagedDownloadPending('extended', EXTENDED_TMP_DB))) removeDbFiles(EXTENDED_TMP_DB);
  const file = dbFile(EXTENDED_DB);
  if (!file.exists) return null;
  let db: SQLiteDatabase | null = null;
  try {
    db = await openReadOnly(EXTENDED_DB);
    const rows = await db.getAllAsync<{ key: string; value: string }>('SELECT key, value FROM meta', []);
    const meta: Record<string, string> = {};
    for (const r of rows) meta[r.key] = r.value;
    const info = coreInfoFromMeta(meta, file.size);
    if (!info || info.part !== 'extended' || info.scriptVersion > SCHEMA_VERSION) {
      await closeQuietly(db);
      console.warn('extended_library.db is not a usable extended library, removing it');
      removeDbFiles(EXTENDED_DB);
      return null;
    }
    return { db, info };
  } catch (e) {
    await closeQuietly(db);
    if (/no such table: meta/i.test(describeError(e)) || isCorruption(e)) removeDbFiles(EXTENDED_DB);
    else console.warn('extended_library.db could not be opened now (kept for the next attempt):', e);
    return null;
  }
}

/** Removes the expansion pack (core and personal libraries are untouched). Close its connection first. */
export function deleteExtendedDatabase(): void {
  if (!isWeb) removeDbFiles(EXTENDED_DB);
}

/** Atomic swap of a verified EXTENDED_TMP_DB over extended_library.db (same steps as installStagedCore). */
export function installStagedExtended<T>(o: { closeExtended: () => Promise<void>; reopenExtended: () => Promise<T>; warn?: (w: { step: string; message: string }) => void }): Promise<T> {
  return installStagedCore({ from: EXTENDED_TMP_DB, to: EXTENDED_DB, closeCore: o.closeExtended, reopenCore: o.reopenExtended, warn: o.warn });
}

// --- local (books downloaded on demand) -----------------------------------------

/**
 * Opens (creating on first launch) the on-demand library: the same schema as core_library.db (paragraphs_fts, ref_links,
 * ...) plus `ondemand_books`, empty until the first book is downloaded. Returns null when the storage hands back a
 * database of another kind (web preview only, see LibraryContext).
 */
export async function openLocalDatabase(): Promise<SQLiteDatabase | null> {
  if (!isWeb) {
    const dir = sqliteDir();
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  }
  const db = await openDatabaseAsync(LOCAL_DB);
  if (!isWeb) await db.execAsync('PRAGMA journal_mode = WAL;');
  await db.execAsync('PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = OFF;');
  await ensureSchema(toWriter(db), { kind: 'local' });
  await ensureLocalSchema(toWriter(db));
  const kind = (await readMeta(toAdapter(db)).catch(() => null))?.kind;
  if (kind !== 'local') {
    console.warn(`local library storage returned a "${kind}" database; downloaded books unavailable`);
    await closeQuietly(db);
    return null;
  }
  return db;
}

/** Deletes the local library (every downloaded book). Close its connection first. */
export async function deleteLocalDatabase(): Promise<void> {
  if (isWeb) {
    await deleteDatabaseAsync(LOCAL_DB).catch(() => undefined);
    return;
  }
  removeDbFiles(LOCAL_DB);
}

/** Removes the starter database of earlier versions (its books are downloaded again on demand). Native only. */
export function removeLegacyStarterDatabase(): void {
  if (isWeb) return;
  try {
    removeDbFiles(LEGACY_STARTER_DB);
  } catch (e) {
    console.warn('legacy starter database could not be removed', e);
  }
}

// --- user ----------------------------------------------------------------------

/** Opens (creating on first launch) the personal library database. */
export async function openUserDatabase(): Promise<SQLiteDatabase> {
  if (!isWeb) {
    const dir = sqliteDir();
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  }
  const db = await openDatabaseAsync(USER_DB);
  // WAL: the reader keeps querying while an import writes.
  if (!isWeb) await db.execAsync('PRAGMA journal_mode = WAL;');
  await db.execAsync('PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = OFF;');
  await ensureSchema(toWriter(db), { kind: 'user' });
  return db;
}
