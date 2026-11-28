/**
 * Android streaming library download (modules/streaming-download): HTTP -> on-the-fly gzip / zip / none decompression
 * -> `<dest>.tmp` -> SHA-256 + size + SQLite header checks -> atomic rename to `dest`. No archive or part file on disk,
 * no file bytes in JS memory; the transfer runs on a native background thread and reports throttled progress events.
 *
 * Platform-safe: `hasStreamingDownloads()` is false on web, iOS and Android builds without the module (Expo Go, an old
 * dev client); callers then keep their existing pipeline (shared/streamingDownload.js chooseCloudStrategy /
 * chooseReleaseStrategy). The e2e flag `globalThis.__KODESHREAD_NO_STREAMING__` forces that fallback.
 */
import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

import { isCancelledResult, parseStreamResult, tempPathOf, type StreamProgressEvent, type StreamResult, type StreamSpec } from '../../shared/streamingDownload';
import { dbFile } from '../db/library';

interface NativeStreamingDownload {
  start(specJson: string): Promise<string>;
  cancel(id: string): Promise<boolean>;
  isNetworkAvailable(): boolean;
  addListener(event: 'onStreamProgress', listener: (e: StreamProgressEvent) => void): { remove(): void };
}

const native: NativeStreamingDownload | null = Platform.OS === 'android' ? requireOptionalNativeModule<NativeStreamingDownload>('StreamingDownload') : null;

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

/**
 * Runs one streaming job to its end. `isCancelled` is polled (a true value aborts the HTTP stream; the native job then
 * deletes `<dest>.tmp` and resolves with code `cancelled`). Resolves with the parsed result; never throws for a
 * download failure (only when the module is missing or rejects the spec).
 */
export async function runStreamingDownload(spec: StreamSpec, opts: { isCancelled: () => boolean; onProgress: (e: StreamProgressEvent) => void; pollMs?: number }): Promise<StreamResult> {
  if (!native) throw new Error('streaming downloads are not available in this build');
  const n = native;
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
