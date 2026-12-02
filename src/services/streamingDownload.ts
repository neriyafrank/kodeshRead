/**
 * Android streaming library download (modules/streaming-download): HTTP -> on-the-fly gzip / zip / none decompression
 * -> `<dest>.tmp` -> SHA-256 + size + SQLite header checks -> atomic rename to `dest`. No archive or part file on disk,
 * no file bytes in JS memory; the transfer runs on a native background thread and reports throttled progress events.
 *
 * The native side runs every stream inside its own dataSync foreground service (WakeLock + a low-priority ongoing
 * notification "מוריד ספרייה… 42%" with a "ביטול" action, updated about once a second). A cloud flow holds that service
 * for its whole length as a library session (librarySession.ts): the stream, the native finalize job of downloaded parts
 * (file:// sources, specForLocalParts) and the JS install all run under it. Callers must NOT wrap a stream in the job
 * service (jobService.ts): that would show a second notification. Android 13+:
 * POST_NOTIFICATIONS is requested once before a stream; a refusal only hides the notification.
 *
 * `cleanupOrphanedStreamTempsOnStartup()` (LibraryProvider, on launch) deletes `<db>.tmp` files a hard OS kill left
 * behind, never while a library job or a native stream is running.
 *
 * Platform-safe: `hasStreamingDownloads()` is false on web, iOS and Android builds without the module (Expo Go, an old
 * dev client); callers then keep their existing pipeline (shared/streamingDownload.js chooseCloudStrategy /
 * chooseReleaseStrategy). The e2e flag `globalThis.__KODESHREAD_NO_STREAMING__` forces that fallback.
 */
import { requireOptionalNativeModule } from 'expo';
import { File } from 'expo-file-system';
import { PermissionsAndroid, Platform } from 'react-native';

import { cleanupOrphanedStreamTemps, isCancelledResult, parseStreamResult, tempPathOf, type DirEntry, type StreamProgressEvent, type StreamResult, type StreamSpec } from '../../shared/streamingDownload';
import { dbFile, sqliteDir } from '../db/library';
import { useLibraryJobs } from '../state/libraryJobs';

interface NativeStreamingDownload {
  start(specJson: string): Promise<string>;
  cancel(id: string): Promise<boolean>;
  isNetworkAvailable(): boolean;
  notifyLibraryComplete?(tier: string): boolean;
  activeDownloads(): string;
  addListener(event: 'onStreamProgress', listener: (e: StreamProgressEvent) => void): { remove(): void };
  /** Library session (librarySession.ts): the foreground service held across the whole download -> install flow. */
  beginSession?(title: string, text: string): Promise<number>;
  updateSession?(title: string, text: string, percent: number, cancellable: boolean): Promise<boolean>;
  endSession?(gen: number, outcome: string, title: string, body: string): Promise<boolean>;
  isSessionActive?(): boolean;
}

const native: NativeStreamingDownload | null = Platform.OS === 'android' ? requireOptionalNativeModule<NativeStreamingDownload>('StreamingDownload') : null;

/** The native module (null on web / iOS / builds without it). For librarySession.ts. */
export const streamingNative = (): NativeStreamingDownload | null => native;

/** True when this build streams library downloads natively (Android with modules/streaming-download). */
export function hasStreamingDownloads(): boolean {
  if ((globalThis as { __KODESHREAD_NO_STREAMING__?: boolean }).__KODESHREAD_NO_STREAMING__) return false;
  return !!native;
}

/** Removes a leftover `<name>.tmp` of a streaming job killed with the app (the native job removes its own otherwise). */
export function removeStreamTemp(dbName: string): void {
  if (!native) return;
  try {
    const f = dbFile(tempPathOf(dbName));
    if (f.exists) f.delete();
  } catch (e) {
    console.warn('could not remove a streaming temp file', e);
  }
}

/** Paths owned by running native streams (dest + `<dest>.tmp`); [] without the module. Throws when unreadable. */
function activeStreamPaths(): string[] {
  if (!native) return [];
  const v = JSON.parse(native.activeDownloads()) as unknown;
  return Array.isArray(v) ? v.map(String) : [];
}

/**
 * Heads-up "הורדת הספרייה הושלמה" (native, own HIGH-importance channel + id; modules/.../CompletionNotification.kt). Call it ONLY
 * after the downloaded library was installed successfully; never on cancel / failure. No-op without the module; never throws.
 */
export function notifyLibraryDownloadComplete(tier: 'core' | 'full' | null): void {
  try {
    native?.notifyLibraryComplete?.(tier ?? '');
  } catch (e) {
    console.warn('completion notification failed', e);
  }
}

let askedNotifications = false;
/** Android 13+: ask once per session for POST_NOTIFICATIONS. Never throws; a refusal only hides the notification. */
async function ensureNotificationPermission(): Promise<void> {
  if (askedNotifications || Platform.OS !== 'android' || Number(Platform.Version) < 33) return;
  askedNotifications = true;
  try {
    const perm = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
    if (!(await PermissionsAndroid.check(perm))) await PermissionsAndroid.request(perm);
  } catch (e) {
    console.warn('notification permission request failed (the download runs without a notification)', e);
  }
}

/**
 * On launch: deletes streaming temp files (`core_library.db.tmp.tmp`, ...) left by a download the OS killed hard, so
 * they never leak gigabytes. Skipped entirely while a library job runs or the native module reports a running stream
 * (or cannot say); files touched in the last minutes are kept too. Returns the removed names.
 */
export async function cleanupOrphanedStreamTempsOnStartup(): Promise<string[]> {
  if (Platform.OS !== 'android') return [];
  let activePaths: string[];
  try {
    activePaths = activeStreamPaths();
  } catch (e) {
    console.warn('streaming download state unreadable: temp cleanup skipped', e);
    return [];
  }
  const dir = sqliteDir();
  const r = await cleanupOrphanedStreamTemps(
    {
      list: () => {
        if (!dir.exists) return [];
        return dir
          .list()
          .filter((f): f is File => f instanceof File)
          .map((f): DirEntry => ({ name: f.name, size: f.size, mtimeMs: f.modificationTime ?? null }));
      },
      remove: (name) => dbFile(name).delete(),
    },
    { jobActive: !!useLibraryJobs.getState().job, activePaths },
  );
  if (r.removed.length) console.log(`[streaming] removed ${r.removed.length} orphaned temp file(s), ${Math.round(r.bytes / 1048576)} MB: ${r.removed.join(', ')}`);
  for (const err of r.errors) console.warn('[streaming] temp cleanup:', err);
  return r.removed;
}

/**
 * Runs one streaming job to its end. `isCancelled` is polled (a true value aborts the HTTP stream; the native job then
 * deletes `<dest>.tmp` and resolves with code `cancelled`). Resolves with the parsed result; never throws for a
 * download failure (only when the module is missing or rejects the spec).
 */
export async function runStreamingDownload(spec: StreamSpec, opts: { isCancelled: () => boolean; onProgress: (e: StreamProgressEvent) => void; pollMs?: number }): Promise<StreamResult> {
  if (!native) throw new Error('streaming downloads are not available in this build');
  const n = native;
  await ensureNotificationPermission();
  const sub = n.addListener('onStreamProgress', (e) => {
    if (e && e.id === spec.id) opts.onProgress(e);
  });
  let cancelSent = false;
  const timer = setInterval(() => {
    if (!cancelSent && opts.isCancelled()) {
      cancelSent = true;
      n.cancel(spec.id).catch((e) => console.warn('could not cancel the streaming download', e));
    }
  }, opts.pollMs ?? 250);
  try {
    const r = parseStreamResult(await n.start(JSON.stringify(spec)));
    // A cancellation that landed after the last byte still counts as one for the caller.
    if (!r.ok && !isCancelledResult(r) && cancelSent) return { ...r, code: 'cancelled' };
    return r;
  } finally {
    clearInterval(timer);
    sub.remove();
  }
}
