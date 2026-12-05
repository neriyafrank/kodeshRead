/** Link types and linked-book categories of the commentary drawer (see linkCategories.js). */

export type LinkFamily = 'commentary' | 'targum' | 'quoting' | 'reference';

/** Every Otzaria connection type (lower-case) -> its family. */
export const LINK_TYPE_FAMILIES: Readonly<Record<string, LinkFamily>>;
/** Types the build keeps (untyped rows are kept too; unknown types are skipped). */
export const KEPT_LINK_TYPES: readonly string[];
/** Lower-case, trimmed, single-spaced; '' for an untyped row (`null` / `none`). */
export function normalizeLinkType(t: string | null | undefined): string;
/** Family of a type, '' for an untyped row, null for an unknown type. */
export function linkTypeFamily(t: string | null | undefined): LinkFamily | '' | null;
/** Preference when one pair of lines is typed several ways: commentary 0 ... untyped 4, unknown 5. */
export function linkTypeRank(t: string | null | undefined): number;

export interface LinkCategory {
  id: string;
  /** Hebrew section label: תנ"ך, משנה, תוספתא, תלמוד, מדרש, הלכה, שו"ת, ... מילונים וספרי יעץ, ספרים נוספים. */
  label: string;
  order: number;
  roots: readonly string[];
}
/** Sefaria-style categories in display order (the last is ספרים נוספים). */
export const LINK_CATEGORIES: readonly LinkCategory[];
/** Normalized top-level folder (wrapper folders skipped). */
export function rootOf(categoryPath: string | null | undefined): string;
/** Corpus of a book by its folder (top folder; under הלכה the work's own folder). */
export function corpusOf(categoryPath: string | null | undefined): string;
export function categoryOf(categoryPath: string | null | undefined): LinkCategory;
export function categoryById(id: string | null | undefined): LinkCategory;
export function sameCorpus(pathA: string | null | undefined, pathB: string | null | undefined): boolean;
/** On one of Otzaria's commentary shelves (מפרשים / תרגומים folders, era folders of the scripture corpora). */
export function isCommentaryShelf(categoryPath: string | null | undefined): boolean;
/** A commentary / translation of some work: aligned as one, an "X על Y" / translation title, or on a commentary shelf. */
export function isCommentaryBook(book: { title?: string | null; categoryPath?: string | null; aligned?: boolean } | null | undefined): boolean;
/** The drawer's cross-reference info of a linked book. */
export function referenceOf(categoryPath: string | null | undefined): { category: string; label: string };
