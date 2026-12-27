import type { LibraryDb } from './sources';

export const RESULT_TEXT_CACHE: number;
export const IDS_PER_QUERY: number;

export interface ResultTextRow {
  id: number;
  book_id: number;
  display_text?: string;
}
export interface ResultTextLoader {
  /** The row's own text, or the cached one; undefined while it has not been read. */
  peek(row: ResultTextRow): string | undefined;
  load(row: ResultTextRow): Promise<string>;
  subscribe(fn: () => void): () => void;
  size(): number;
}
export function createResultTextLoader(db: LibraryDb, opts?: { max?: number; schedule?: (fn: () => void) => void }): ResultTextLoader;
