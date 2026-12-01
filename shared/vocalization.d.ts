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
/** Same result as scanBookVocalization, evaluated inside SQLite (EXISTS + GLOB probes; no line text reaches JS). */
export function scanBookVocalizationSql(
  db: { forBook(bookId: number): { all<T = unknown>(sql: string, params?: unknown[]): Promise<T[]> } },
  bookId: number,
  opts?: {
    chunk?: number;
    maxLines?: number;
    /** The book's line count (from the book index): the scan stops there without an extra probe. */
    totalLines?: number;
    onFound?: (partial: Vocalization) => void;
    isCancelled?: () => boolean;
    yieldFn?: () => Promise<void>;
  },
): Promise<Vocalization>;
export const SCAN_CHUNK: number;
export const SQL_SCAN_CHUNK: number;
export const NIKUD_GLOB: string;
export const TAAMIM_GLOB: string;
export const SCAN_MAX_LINES: number;
