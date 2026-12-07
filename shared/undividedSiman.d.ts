export type UndividedBook = { title?: string; bookTitle?: string; categoryPath?: string | null; category_path?: string | null } | null | undefined;
export function isUndividedSimanBook(title: string | null | undefined, categoryPath?: string | null): boolean;
export function isSoleSeif(units: { key: string }[] | null | undefined): boolean;
export function tocInlineUnits<T extends { key: string }>(units: T[], book: UndividedBook): T[];
export function redundantSeifLines(
  rows: { line_index: number; is_heading?: number | boolean | null; display_text?: string | null; clean_text?: string | null }[],
  book: UndividedBook,
  totalLines?: number,
): Set<number>;
export function soleSeifMarker(marker: string | null, units: { key: string }[] | null | undefined, book: UndividedBook): string | null;
export function stripSoleSeif(label: string | null | undefined, book: UndividedBook): string;
export function dropSoleSeifNodes<T extends { parentIdx: number | null; title: string }>(toc: T[], book: UndividedBook): T[];
export function turPartKey(keys: string[]): { title: string; refKeys: string[]; consume: number } | null;
export const TUR_PARTS: { title: string; refKey: string; alt: string[]; names: Set<string> }[];
