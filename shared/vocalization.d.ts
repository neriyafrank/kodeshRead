export interface Vocalization {
  hasNikud: boolean;
  hasTaamim: boolean;
}
export function hasNikud(text: string): boolean;
export function hasTaamim(text: string): boolean;
export function detectVocalization(lines: Iterable<string>): Vocalization;
export function scanBookVocalization(
  db: { forBook(bookId: number): { all<T = unknown>(sql: string, params?: unknown[]): Promise<T[]> } },
  bookId: number,
  opts?: {
    chunk?: number;
    maxLines?: number;
    onFound?: (partial: Vocalization) => void;
    isCancelled?: () => boolean;
    yieldFn?: () => Promise<void>;
  },
): Promise<Vocalization>;
export const SCAN_CHUNK: number;
export const SCAN_MAX_LINES: number;
