export interface ReturnEntry {
  tabId: string;
  bookId: number;
  bookTitle: string;
  line: number;
}
type TabLike = { tabId: string; bookId: number; currentLineIndex: number };
export type ReturnPlan =
  | { action: 'activate'; tabId: string; entry: ReturnEntry; rest: ReturnEntry[] }
  | { action: 'jump'; tabId: string; line: number; entry: ReturnEntry; rest: ReturnEntry[] };
export const MAX_RETURNS: number;
export function pushReturn(stack: ReturnEntry[], from: { tabId: string; bookId: number; bookTitle: string; line: number } | null, to?: { bookId: number; line: number }): ReturnEntry[];
export function returnPlan(stack: ReturnEntry[], state: { tabs: TabLike[]; activeTabId: string | null }): ReturnPlan | null;
export function peekReturn(stack: ReturnEntry[], state: { tabs: TabLike[]; activeTabId: string | null }): ReturnEntry | null;
