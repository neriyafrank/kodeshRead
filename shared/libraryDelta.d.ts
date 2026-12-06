import type { CloudManifest, CloudPackageView, CloudPart } from './multipart';

export const DELTA_FORMAT: number;
export const FINGERPRINT_VERSION: number;
export const MAX_DELTA_RATIO: number;
export const DELTA_SCHEMA: string;
export const DELTA_PART_RE: RegExp;
export const SNAPSHOT_RE: RegExp;

/** One incremental update of a package (manifest.deltas[]). */
export interface LibraryDelta {
  kind: 'core' | 'extended';
  format: number;
  fromVersion: string;
  toVersion: string;
  schemaVersion: number;
  baseFingerprint: string;
  targetFingerprint: string;
  changedBooks: number;
  removedBooks: number;
  targetDbBytes: number;
  uncompressedDbBytes: number;
  totalZipBytes: number;
  fullZipSha256: string;
  parts: CloudPart[];
}

export class DeltaError extends Error {
  code: 'info' | 'base' | 'apply' | 'target' | 'cancelled';
  constructor(code: string, message: string);
}

export interface InstalledDbInfo {
  version: string;
  part?: string | null;
  scriptVersion?: number | null;
  source?: string | null;
}
export type DeltaReason = 'ok' | 'no-deltas' | 'not-installed' | 'local-build' | 'part' | 'version' | 'schema' | 'not-smaller';

export function deltaZipName(kind: string, fromVersion: string): string;
export function deltaPartName(kind: string, fromVersion: string, n: number): string;
export function deltaDbFileName(kind: string, fromVersion: string): string;
export function deltaStagingName(kind: 'core' | 'extended'): string;
export function snapshotName(version: string): string;
export function validateDeltas(list: unknown, manifestVersion: string): { deltas: LibraryDelta[]; dropped: { index: number; reason: string }[] };
export function expectedPart(manifest: { extended?: unknown | null }, kind: 'core' | 'extended'): 'core' | 'extended' | null;
export function chooseDelta(a: {
  manifest: CloudManifest;
  kind: 'core' | 'extended';
  installed: InstalledDbInfo | null;
  schemaVersion?: number;
  fullZipBytes?: number;
  failed?: string[];
}): { delta: LibraryDelta | null; reason: DeltaReason };
export function deltaKey(d: Pick<LibraryDelta, 'kind' | 'fromVersion' | 'toVersion'>): string;
export function stageWithFallback<W extends { offset: number; total: number; label?: string } | null | undefined>(a: {
  pkg: { totalZipBytes: number };
  delta: LibraryDelta | null;
  window: W;
  viaDelta: (d: LibraryDelta, win: W) => Promise<unknown>;
  viaFull: (win: W) => Promise<unknown>;
  isAbort?: (e: unknown) => boolean;
  onFallback?: (e: unknown, d: LibraryDelta) => Promise<void> | void;
}): Promise<{ via: 'delta' | 'full'; bytes: number; fallback?: unknown }>;
export function deltaPackageOf(manifest: CloudManifest, delta: LibraryDelta): CloudPackageView;
export function flowBytesOf(pkg: { kind: 'core' | 'extended'; totalZipBytes: number }, choose?: (kind: 'core' | 'extended') => { delta: LibraryDelta | null } | null): number;
export function slackOf(span: number): number;

export interface DeltaDb {
  all: (sql: string, params: unknown[]) => Promise<any[]>;
  exec: (sql: string) => Promise<unknown>;
}
export function fingerprint(db: Pick<DeltaDb, 'all'>, opts?: { hash?: (text: string) => Promise<string> | string }): Promise<{ sha256: string; books: number; paragraphs: number }>;
export function readDeltaInfo(db: Pick<DeltaDb, 'all'>, alias: string): Promise<Record<string, string>>;
export function applyStatements(alias: string, o: { fts: boolean; refLinks: boolean }): [string, string][];
export function applyDelta(
  db: DeltaDb,
  opts: {
    alias?: string;
    expect?: Partial<Pick<LibraryDelta, 'kind' | 'fromVersion' | 'toVersion' | 'baseFingerprint' | 'targetFingerprint'>>;
    hash?: (text: string) => Promise<string> | string;
    onStep?: (step: string) => void;
    isCancelled?: () => boolean;
  },
): Promise<{ changedBooks: number; removedBooks: number; ms: number }>;

export function planLayout(a: any): any;
export function validateSnapshot(s: any): any;
export function diffBooks(prevBooks: [number, string][], nextBooks: Map<number, string>): { changed: number[]; removed: number[] };
