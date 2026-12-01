import { AppState } from 'react-native';
import type { SQLiteDatabase } from 'expo-sqlite';

import { releaseConnection, type ReleasableConnection, type ReleaseWarning } from '../../shared/dbPragmas';

/** Closes a connection, ignoring "already closed" errors. */
export async function closeQuietly(db: SQLiteDatabase | null | undefined): Promise<void> {
  if (!db) return;
  try {
    await db.closeAsync();
  } catch {
    // already closed
  }
}

/** A connection as shared/dbPragmas.js releases it (exec + close). */
export function releasable(db: SQLiteDatabase): ReleasableConnection {
  return { exec: (sql) => db.execAsync(sql), close: () => db.closeAsync() };
}

const logRelease = (w: ReleaseWarning) => console.warn(`library handoff: ${w.step} failed (ignored)`, w.message);

/**
 * Releases a connection before its file is deleted / replaced: `PRAGMA mmap_size = 0` (and, with `checkpoint`,
 * `PRAGMA wal_checkpoint(TRUNCATE)`) then close. A close failure throws (unlike closeQuietly).
 */
export function releaseDb(db: SQLiteDatabase, opts: { checkpoint?: boolean; name?: string } = {}): Promise<void> {
  return releaseConnection(releasable(db), { ...opts, warn: logRelease });
}

/** releaseDb, ignoring a failed close (logged): for connections whose file is not touched right after. */
export async function releaseQuietly(db: SQLiteDatabase | null | undefined, opts: { checkpoint?: boolean; name?: string } = {}): Promise<boolean> {
  if (!db) return true;
  try {
    await releaseDb(db, opts);
    return true;
  } catch (e) {
    console.warn(`library handoff: ${opts.name ?? 'db'} could not be closed`, e);
    return false;
  }
}

/** Lets the JS thread render a frame between heavy steps. */
export const nextFrame = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Yield between books of a long import. In the foreground: a short timeout so the UI keeps
 * rendering at 60fps and the GC can run. In the background (kept alive by the import foreground
 * service) React Native pauses JS timers, so a timeout would stall the import: a microtask hop
 * is enough there, since every SQLite / file call is already an async native round trip.
 */
export function yieldToUI(ms = 15): Promise<void> {
  if (AppState.currentState !== 'active') return Promise.resolve();
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
