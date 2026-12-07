export interface Level1Entry {
  id: number;
  title: string;
  line: number;
}
export function tocPresence(router: unknown, ids: number[]): Promise<Set<number>>;
export function knownPresence(router: unknown, bookId: number): boolean | undefined;
export function fetchLevel1(router: unknown, book: { id: number; totalLines?: number }, part?: string | null): Promise<Level1Entry[]>;
export function hasLevel1(entries: Level1Entry[] | null | undefined): boolean;
