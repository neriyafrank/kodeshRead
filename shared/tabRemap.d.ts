export const MAX_PARKED: number;
export interface ParkedTab<T> {
  tab: T;
  path?: string;
}
export function reconcileTabs<T extends { tabId: string; bookId: number; bookTitle: string }>(a: {
  tabs: T[];
  parked?: ParkedTab<T>[];
  prevBooks?: Map<number, { id: number; title: string; categoryPath?: string | null }> | null;
  nextBooks: Map<number, { id: number; title: string; categoryPath?: string | null }>;
}): { tabs: T[]; parked: ParkedTab<T>[]; changed: boolean; remapped: number; parkedNow: number; restored: number };
