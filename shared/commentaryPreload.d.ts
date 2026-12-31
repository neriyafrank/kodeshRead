import type { CommentaryLoad, LiveKeys } from './commentaryLoad';

export const MAX_TARGETS: number;
export const FULL_TARGETS: number;
export const AHEAD: number;
export const BEHIND: number;

export interface PreloadRow {
  line_index: number;
  link_count: number;
  is_heading?: number | boolean | null;
}

/** Lines to preload around the reading line, nearest-first (only paragraphs with links). */
export function preloadTargets(
  rows: readonly PreloadRow[],
  o: { anchor: number; last?: number; direction?: 1 | -1; max?: number; ahead?: number; behind?: number },
): number[];

export interface PreloadStats {
  runs: number;
  started: number;
  completed: number;
  firstFrames: number;
  interrupted: number;
}

export interface CommentaryPreloader {
  update(lines: number[]): Promise<void>;
  setEnabled(on: boolean): void;
  stop(): void;
  readonly targets: number[];
  idle(): Promise<void>;
  stats(): PreloadStats;
}

export function createCommentaryPreloader(o: {
  live: LiveKeys;
  owner?: unknown;
  keyOf: (line: number) => string;
  session: (line: number) => CommentaryLoad;
  idle?: () => Promise<void>;
  full?: number;
  onDone?: (stats: PreloadStats) => void;
}): CommentaryPreloader;
