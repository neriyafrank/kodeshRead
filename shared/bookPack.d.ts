import type { WriterDb } from './indexer';

export const INDEX_FORMAT: number;
export const SLICE_FORMAT: number;
export const EXTENDED_ID_BASE: number;
export const MAX_GAP_BYTES: number;
export const MAX_RANGE_BYTES: number;
export const SLICES_MAX_BYTES: number;
export const MAIN_COMMENTARIES: number;

export class BookPackError extends Error {
  code: string;
  fatal?: boolean;
  status?: number;
  entry?: BookEntry;
  constructor(code: string, message: string, extra?: Record<string, unknown>);
}
export class StaleIndexError extends BookPackError {}
export class CancelledError extends BookPackError {}
export function isCancelled(e: unknown): boolean;
export function isStaleIndex(e: unknown): boolean;
export function sha256Hex(bytes: Uint8Array, yieldFn?: () => Promise<void>): Promise<string>;
export function sha256Js(bytes: Uint8Array): string;

export interface BookEntry {
  /** id in the published (full) database */
  bookId: number;
  /** id the app routes by (core as built, extended + extendedIdBase) */
  appBookId: number;
  part: 'core' | 'extended' | null;
  title: string;
  category: string;
  role: string;
  isCommentary: boolean;
  segmentCount: number;
  offset: number;
  length: number;
  uncompressedBytes: number;
  sha256: string;
  filePath: string | null;
  totalLines: number | null;
}
export interface BookIndex {
  formatVersion: number;
  dbVersion: string;
  dbBuiltAt: string;
  packFile: string;
  packBytes: number;
  packSha256: string;
  extendedIdBase: number;
  books: BookEntry[];
  byApp: Map<number, BookEntry>;
  bySource: Map<number, BookEntry>;
}
export function validateBookIndex(json: unknown): BookIndex;
export function packUrlOf(indexUrl: string, index: BookIndex): string;
export function virtualFilePath(e: BookEntry): string;
export function catalogDataFromIndex(index: BookIndex): {
  categories: { id: number; parent_id: number | null; name: string; path: string }[];
  books: { id: number; category_id: number | null; title: string; aliases: string; file_path: string; total_lines: number }[];
};

export interface RangePlan {
  start: number;
  end: number;
  entries: BookEntry[];
}
export interface DownloadPlan {
  entries: BookEntry[];
  ranges: RangePlan[];
  unknown: number[];
  skipped: number[];
  bytes: number;
  storedBytes: number;
}
export function planDownload(index: BookIndex, wantedIds: Iterable<number>, o?: { installed?: { has(id: number): boolean }; maxGap?: number; maxRange?: number }): DownloadPlan;
export function coalesceRanges(entries: BookEntry[], o?: { maxGap?: number; maxRange?: number }): RangePlan[];
export function expandWithCommentaries(catalog: { commentariesOf(id: number): { bookId: number }[] }, baseIds: Iterable<number>, level: 'none' | 'main' | 'all'): number[];
export function chooseDownloadAll(o: { missingBytes: number; archiveAvailable?: boolean; slicesMaxBytes?: number }): { mode: 'none' | 'slices' | 'archive' };
export function allBooksInstalled(index: BookIndex | null | undefined, installed: { has(id: number): boolean }): boolean;
export function planUpdates(index: BookIndex, installed: Map<number, { sliceSha256: string }>): BookEntry[];

export interface RangeResponse {
  status: number;
  contentRange: { start: number; end: number; total: number | null } | null;
  bytes: Uint8Array;
}
export interface RangeIo {
  fetchRange(url: string, start: number, end: number, o: { isCancelled: () => boolean }): Promise<RangeResponse>;
}
export interface DownloadProgress {
  bytes: number;
  total: number;
  done: number;
  failed: number;
  current: BookEntry | null;
}
export function downloadSlices(o: {
  index: BookIndex;
  url: string;
  io: RangeIo;
  ranges: RangePlan[];
  onSlice: (entry: BookEntry, bytes: Uint8Array) => Promise<void>;
  onProgress?: (p: DownloadProgress) => void;
  isCancelled?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Gives the UI a turn during the pure-JS SHA-256 of big slices. */
  yieldFn?: () => Promise<void>;
}): Promise<{ done: number[]; failed: { entry: BookEntry; error: Error }[]; bytes: number }>;

export interface BookSlice {
  formatVersion: number;
  dbVersion: string;
  book: { id: number; categoryId: number | null; title: string; aliases: string; filePath: string; totalLines: number; isComplete: number };
  categories: { id: number; parentId: number | null; name: string; path: string }[];
  paragraphs: { columns: string[]; rows: unknown[][] };
  toc: { columns: string[]; rows: unknown[][] };
  links: { out: unknown[][]; in: unknown[][] };
  refLinks: { asBase: unknown[][]; asCommentary: unknown[][] };
}
export function decodeSlice(bytes: Uint8Array, entry: BookEntry): BookSlice;
export function validateSlice(s: unknown, entry: BookEntry): BookSlice;

export function ensureLocalSchema(db: WriterDb): Promise<void>;
export function importBookSlice(
  db: WriterDb,
  slice: BookSlice,
  entry: BookEntry,
  o: { mapId: (sourceId: number) => number | null; covered?: (appId: number) => boolean; dbVersion?: string; now?: () => string },
): Promise<{ bookId: number; title: string; paragraphs: number; links: number; refLinks: number; replaced: boolean }>;
export function removeLocalBook(db: WriterDb, bookId: number): Promise<void>;
export function purgeCovered(db: WriterDb, covers: (appId: number) => boolean): Promise<{ removed: number }>;
export function listLocalBooks(db: WriterDb): Promise<Map<number, { dbVersion: string; sliceSha256: string; storedBytes: number; installedAt: string }>>;
