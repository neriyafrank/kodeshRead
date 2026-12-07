export interface BookPart {
  index: number;
  /** Canonical part title: "אורח חיים" / "יורה דעה" / "אבן העזר" / "חושן משפט". */
  title: string;
  /** The heading as written in the book. */
  heading: string;
  nodeId: number;
  start: number;
  end: number;
}
export interface PartTocNode {
  id: number;
  parent_id: number | null;
  level: number;
  title: string;
  start_line: number;
  ref_key?: string;
}
export const PART_TITLES: string[];
export function partIndexOf(text: string | null | undefined): number;
export function isCombinedTur(title: string | null | undefined, categoryPath?: string | null): boolean;
export function partBookTitle(bookTitle: string, part?: string | null): string;
export function partsFromNodes(nodes: PartTocNode[], totalLines: number): BookPart[];
export function partForLine(parts: BookPart[] | null | undefined, line: number): BookPart | null;
export function partByTitle(parts: BookPart[] | null | undefined, title: string | null | undefined): BookPart | null;
export function clampToPart(part: BookPart | null | undefined, line: number): number;
export function scopeTocNodes<T extends PartTocNode>(nodes: T[], part: BookPart | null | undefined): T[];
export function level1Nodes(nodes: PartTocNode[], part?: BookPart | null): { id: number; title: string; line: number }[];
export function fetchBookParts(router: unknown, book: { id: number; title: string; categoryPath?: string | null; totalLines: number } | null | undefined): Promise<BookPart[]>;
export function rememberParts(router: unknown, bookId: number, parts: BookPart[]): void;
export function knownParts(router: unknown, bookId: number): BookPart[] | null;
