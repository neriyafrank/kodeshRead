export interface Level1Entry {
  id: number;
  title: string;
  line: number;
  /** A halacha topic of a Shulchan Aruch book ("הלכות ציצית"), with the simanim it covers in this book. */
  topic?: boolean;
  range?: string;
}
export function tocPresence(router: unknown, ids: number[]): Promise<Set<number>>;
export function knownPresence(router: unknown, bookId: number): boolean | undefined;
export function fetchLevel1(router: unknown, book: { id: number; totalLines?: number; title?: string; categoryPath?: string | null }, part?: string | null): Promise<Level1Entry[]>;
export function hasLevel1(entries: Level1Entry[] | null | undefined): boolean;
export function halachaEntries(nodes: { id: number; parent_id: number | null; level: number; title: string; start_line: number }[], book: { title?: string; categoryPath?: string | null }): Level1Entry[] | null;
