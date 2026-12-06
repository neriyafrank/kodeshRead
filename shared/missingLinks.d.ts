export const MAIN_COMMENTARIES: number;
export interface MissingBook {
  bookId: number;
  title: string;
  bytes: number;
}
export interface MissingPartners {
  commentaries: MissingBook[];
  others: MissingBook[];
  /** The commentaries the quick "הורד מפרשים עיקריים" button brings. */
  main: number[];
}
export function findMissingPartners(
  db: unknown,
  bookId: number,
  line: number,
  o: { cloud: { get(id: number): { title: string; length: number } | undefined }; installed: { has(id: number): boolean }; rank?: (id: number) => number },
  opts?: unknown,
): Promise<MissingPartners>;
