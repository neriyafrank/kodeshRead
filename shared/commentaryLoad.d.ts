import type { CommentaryGroup } from './commentary';
import type { ParallelResult } from './parallelWorks';
import type { LibraryDb } from './sources';

export const FIRST_BOOKS: number;
export const BATCH_BOOKS: number;
export const FRAME_BOOKS: number;

/** The drawer's first-frame priority (CommentaryPane + the reader's background preload). */
export function framePriority(
  skeleton: CommentaryGroup[],
  prefs: { bookTitle?: string; pinned: string[]; selection: string[]; expanded: Record<string, boolean> },
): { first: number[]; order: number[] };

export interface CommentarySnapshot {
  key: string;
  bookId: number;
  line: number;
  /** Phase 1 done: every linked book has a group (header-only `pending` ones until their text arrives). */
  ready: boolean;
  /** Every book + the parallel works are loaded: `groups` equals the full load. */
  complete: boolean;
  status: 'idle' | 'running' | 'paused' | 'complete' | 'failed';
  error: unknown;
  groups: CommentaryGroup[];
  /** Label of the parallel unit ("שבת פרק א'"), once the parallel works are read. */
  coordinate: string | null;
  parallelsLoaded: boolean;
  version: number;
}

export interface CommentaryLoadOptions {
  isStale?: () => boolean;
  parallels?: () => Promise<ParallelResult | null>;
  /** Books the first frame shows open (`first`) and the display order for the background reads (`order`). */
  prioritize?: (skeleton: CommentaryGroup[]) => { first: number[]; order?: number[] };
  /** Read the parallel works in phase 1 too (a parallel chip is the active selection). */
  parallelsFirst?: () => boolean;
  /** Awaited between phase 1 and phase 2 (the app: the next painted frame). */
  yieldFn?: () => Promise<void>;
  batchBooks?: number;
  firstBooks?: number;
  pinned?: string[];
  context?: { title?: string; categoryPath?: string };
}

export interface CommentaryLoad {
  readonly key: string;
  readonly bookId: number;
  readonly line: number;
  /** `firstOnly`: a background preload, stop once the first frame is ready (a later plain start() resumes). */
  start(options?: { firstOnly?: boolean }): Promise<void>;
  want(bookIds: number[]): Promise<void>;
  snapshot(): CommentarySnapshot;
  subscribe(fn: () => void): () => void;
  isLoaded(bookId: number): boolean;
  stats(): { firstBooks: number[]; batches: number; parallelsInFirst: boolean; loadedBooks: number; entries: number; chars: number };
}

export function createCommentaryLoad(db: LibraryDb, bookId: number, line: number, options?: CommentaryLoadOptions): CommentaryLoad;
export function defaultPrioritize(skeleton: CommentaryGroup[], o: CommentaryLoadOptions): { first: number[]; order: number[] };

export interface CommentaryLoadCache {
  ensure(owner: unknown, key: string, create: () => CommentaryLoad): CommentaryLoad;
  peek(owner: unknown, key: string): CommentaryLoad | undefined;
  clear(): void;
  readonly size: number;
}
export function createCommentaryLoadCache(opts?: { maxEntries?: number }): CommentaryLoadCache;

/** Paragraph keys wanted right now, by any owner (the drawer, the reader's background preload). */
export interface LiveKeys {
  set(owner: unknown, keys: string[]): void;
  clear(owner: unknown): void;
  has(key: string): boolean;
  keys(): string[];
}
export function createLiveKeys(): LiveKeys;
