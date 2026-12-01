import type { CommentaryGroup } from './commentary';
import type { ParallelResult } from './parallelWorks';
import type { LibraryDb } from './sources';

export const FIRST_BOOKS: number;
export const BATCH_BOOKS: number;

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
  start(): Promise<void>;
  want(bookIds: number[]): Promise<void>;
  snapshot(): CommentarySnapshot;
  subscribe(fn: () => void): () => void;
  isLoaded(bookId: number): boolean;
  stats(): { firstBooks: number[]; batches: number; parallelsInFirst: boolean };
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
