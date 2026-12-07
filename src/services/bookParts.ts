/**
 * Parts of the one-book Tur for the tab store (shared/bookParts.js): which part a jump to (book, line) belongs to, so
 * Quick Jump, search results, history and links open the right `טור <part>` tab. Filled on every library publish
 * (LibraryContext) for the few combined Tur books of the library; a book whose parts are not known yet opens without a
 * part and its reader settles it (BookReader resolves the part from the TOC and calls `setTabPart`).
 */
import { fetchBookParts, isCombinedTur, knownParts, partByTitle, partForLine, type BookPart } from '../../shared/bookParts';

interface IndexedBookLike {
  id: number;
  title: string;
  categoryPath: string;
  totalLines: number;
}

let router: unknown = null;

/** A new library generation: remembers its router and loads the parts of its combined Tur books (one query each). */
export function setPartsLibrary(next: unknown, books: Map<number, IndexedBookLike>): void {
  router = next;
  for (const b of books.values()) {
    if (b.title.includes('טור') && isCombinedTur(b.title, b.categoryPath)) fetchBookParts(next, b).catch((e) => console.warn('book parts failed', e));
  }
}

/** Parts of a book already loaded for the current library (null = unknown / not a combined Tur). */
export function partsOf(bookId: number): BookPart[] | null {
  const parts = knownParts(router, bookId);
  return parts && parts.length ? parts : null;
}

/**
 * The part title a jump to `line` of `bookId` belongs to; `undefined` when the book has no known parts or no line was
 * given (the tab store then matches any tab of the book). An explicit `part` title is validated against the book.
 */
export function partForOpen(bookId: number, line?: number | null, part?: string | null): string | null | undefined {
  const parts = partsOf(bookId);
  if (!parts) return part ?? undefined;
  if (part) return partByTitle(parts, part)?.title ?? part;
  if (line == null) return undefined;
  return partForLine(parts, line)?.title ?? undefined;
}

/** First line of a known part (a new tab of that part opens there); undefined when unknown. */
export function partStart(bookId: number, part?: string | null): number | undefined {
  if (!part) return undefined;
  return partByTitle(partsOf(bookId), part)?.start;
}
