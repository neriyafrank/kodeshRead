import type { Connectivity, DownloadError, HttpRequest } from './cloudDownload';
import type { CloudPackageView, PartsIO } from './multipart';
import type { Compression, ReleaseManifest } from './release';

export const TEMP_SUFFIX: string;
export const PROGRESS_INTERVAL_MS: number;
export const COMPRESSIONS: readonly Compression[];
export const PHASES: {
  readonly DOWNLOADING: 'downloading';
  readonly RETRYING: 'retrying';
  readonly WAITING: 'waiting_for_network';
  readonly VERIFYING: 'verifying';
  readonly VALIDATING: 'validating';
  readonly COMPLETED: 'completed';
};
export type StreamPhase = 'downloading' | 'retrying' | 'waiting_for_network' | 'verifying' | 'validating' | 'completed';
export const STAGES: { readonly download: string; readonly waiting: string; readonly retry: string; readonly verify: string; readonly validate: string; readonly extract: string };
export const FREE_SPACE_MARGIN: number;

export interface StreamSource {
  url: string;
  /** Exact byte size (null: unknown). */
  size: number | null;
  sha256: string | null;
  name: string;
}
/** The JSON spec of modules/streaming-download (`start`) and of `streamToFile`. */
export interface StreamSpec {
  id: string;
  /** `file://` URI (native) or an io name (streamToFile). `<dest>.tmp` is the only file written until the checks pass. */
  dest: string;
  compression: Compression;
  sources: StreamSource[];
  /** SHA-256 of the whole compressed stream (all sources). */
  sha256: string | null;
  /** Exact extracted size (null: unknown). */
  expectedBytes: number | null;
  requireSqliteHeader: boolean;
  progressIntervalMs: number;
  /** Android foreground notification title. */
  notificationTitle: string;
  /** The job card's window (compressed bytes before this stream / of the whole flow; 0 = none): the notification's %. */
  progressOffset: number;
  progressTotal: number;
  /** Native PRAGMA quick_check of `dest` before the job resolves (result `validated`). */
  validateSqlite: boolean;
}
export interface StreamSpecInput {
  id: string;
  dest: string;
  compression?: Compression | string;
  sources: { url: string; size?: number | null; sha256?: string | null; name?: string }[];
  sha256?: string | null;
  expectedBytes?: number | null;
  requireSqliteHeader?: boolean;
  progressIntervalMs?: number;
  notificationTitle?: string;
  progressOffset?: number;
  progressTotal?: number;
  validateSqlite?: boolean;
}
/** `onStreamProgress` event of the native module (bytes as numbers; -1 = unknown). */
export interface StreamProgressEvent {
  id: string;
  phase: StreamPhase;
  bytesDownloaded: number;
  totalBytes: number;
  bytesWritten: number;
  expectedBytes: number;
  sourceIndex: number;
  sourceCount: number;
  attempt: number;
  delayMs: number;
  reason: string | null;
}
export interface StreamResult {
  ok: boolean;
  bytesDownloaded?: number;
  bytesWritten?: number;
  reconnects?: number;
  /** Cancelled: by the app ("js"), the notification's ביטול ("notification") or a JS reload ("shutdown"). */
  cancelledBy?: 'js' | 'notification' | 'shutdown';
  /** Failure: http | network | size | range | checksum | format | disk | engine | cancelled. */
  code?: string;
  message?: string;
  source?: string | null;
  httpStatus?: number;
  bytes?: number | null;
  expected?: number | null;
  attempts?: number;
  host?: string | null;
  /** validateSqlite: the native quick_check passed (false: not ok / could not run: JS checks itself). */
  validated?: boolean;
  validation?: string | null;
}
export interface StreamProgressLine {
  stage: string;
  fraction: number | null;
  detail: string;
  download: 'downloading' | 'waiting_for_network' | 'verifying' | 'completed';
}
export interface ProgressWindow {
  offset: number;
  total: number;
  label?: string;
}
export type CloudStrategy = 'preview' | 'none' | 'streaming' | 'resumable';
export type ReleaseStrategy = 'streaming' | 'download-then-extract' | 'none';

export function tempPathOf(dest: string): string;
export function nameOfUrl(url: string): string;
export function buildStreamSpec(s: StreamSpecInput): StreamSpec;
export function totalSourceBytes(spec: StreamSpec): number | null;
export type StreamSpecExtra = Pick<StreamSpecInput, 'notificationTitle' | 'progressOffset' | 'progressTotal' | 'progressIntervalMs' | 'validateSqlite'>;
export function specForCloudPackage(pkg: CloudPackageView, manifestUrl: string, dest: string, id?: string, extra?: StreamSpecExtra): StreamSpec;
export function specForRelease(release: { manifest: ReleaseManifest | null; assetUrl: string; compression: Compression; size: number | null }, dest: string, id?: string, extra?: StreamSpecExtra): StreamSpec;
export function chooseCloudStrategy(o: { preview?: boolean; platform?: string; streaming?: boolean; resumableBytes?: number; streamFailed?: boolean }): CloudStrategy;
/** The stream failed on its data (decoded size / format / SHA-256): stage the package through the verified parts pipeline. */
export function isStreamIntegrityError(e: unknown): boolean;
export function chooseReleaseStrategy(o: { platform?: string; streaming?: boolean }): ReleaseStrategy;
export function requiredFreeBytesStreaming(uncompressedDbBytes: number): number;
/** `local`: the finalize job (parts on the device): "פורס את הספרייה…" instead of "מוריד…". */
export interface ProgressContext {
  window?: ProgressWindow | null;
  expectedBytes?: number | null;
  local?: boolean;
}
export function streamProgress(ev: Partial<StreamProgressEvent>, ctx?: ProgressContext): StreamProgressLine;
export function createProgressMapper(ctx?: ProgressContext): (ev: Partial<StreamProgressEvent>) => StreamProgressLine;
/** The post-download finalize job: local parts (file:// via `partUri`) -> SHA-256 -> unzip -> `dest` -> quick_check. */
export function specForLocalParts(pkg: CloudPackageView, partUri: (name: string) => string, dest: string, id?: string): StreamSpec;
export function isLocalSpec(spec: StreamSpec | null | undefined): boolean;
export function createThrottle(intervalMs?: number, now?: () => number): (force?: boolean) => boolean;
export function parseStreamResult(raw: unknown): StreamResult;
export function isCancelledResult(r: StreamResult | null | undefined): boolean;
export function isNotificationCancel(r: StreamResult | null | undefined): boolean;
export const DEFAULT_NOTIFICATION_TITLE: string;
export const ORPHAN_MIN_AGE_MS: number;
export function isStreamTempName(name: string): boolean;
export interface DirEntry {
  name: string;
  mtimeMs?: number | null;
  size?: number | null;
}
export interface OrphanOptions {
  /** A library job runs in JS: nothing is deleted. */
  jobActive?: boolean;
  /** Paths / URIs owned by running native streams (dest + `<dest>.tmp`). */
  activePaths?: string[];
  /** Default true: any running stream blocks the whole sweep. */
  strict?: boolean;
  now?: number;
  minAgeMs?: number;
}
export function orphanedStreamTemps(entries: DirEntry[], opts?: OrphanOptions): string[];
export function cleanupOrphanedStreamTemps(
  fsLike: { list(): DirEntry[] | Promise<DirEntry[]>; remove(name: string): void | Promise<void> },
  opts?: OrphanOptions,
): Promise<{ removed: string[]; bytes: number; errors: string[] }>;
export function streamErrorFrom(r: StreamResult): DownloadError;
export interface Hasher {
  update(bytes: Uint8Array): void;
  digest(): string;
}
export function streamToFile(
  spec: StreamSpecInput,
  opts: {
    io: Pick<PartsIO, 'size' | 'remove' | 'rename' | 'openWrite'>;
    request?: HttpRequest;
    fetch?: typeof fetch;
    createHash?: () => Hasher;
    isCancelled?: () => boolean;
    onProgress?: (ev: StreamProgressEvent) => void;
    connectivity?: Connectivity;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    maxAttempts?: number;
    backoffBaseMs?: number;
    backoffCapMs?: number;
    onlinePollMs?: number;
    chunkSize?: number;
  },
): Promise<StreamResult>;
