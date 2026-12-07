/** Unified canonical library catalog (see libraryCatalog.js). */
import type { ParallelFamily, ParallelMember } from './parallelWorks';

export interface CatalogNode {
  /** 'sec:<path>' | 'book:<id>' | 'comm:<id>' */
  id: string;
  kind: 'section' | 'book' | 'commentary';
  /** Display name (sections: the section name; books: the title). */
  name: string;
  order: number;
  /** Base books below a section (1 for a book). */
  count: number;
  children?: CatalogNode[];
  bookId?: number;
  title?: string;
  /** Linked commentaries of a base book. */
  commentaryCount?: number;
  categoryPath?: string;
  /** Canonical role of the book (shared/bookRoles.js). */
  role?: BookRole;
  /** Parallel family of a standalone parallel work ('turim' | 'shas' | 'parasha'), else null. */
  parallelFamily?: ParallelFamily | null;
  /** One part of the one-book Tur (homeSections, shared/bookParts.js): the part title ("יורה דעה"); `title` = "טור יורה דעה". */
  part?: string;
  partIndex?: number;
  /** The real book title of a part leaf ("טור"). */
  bookTitle?: string;
}

export type BookRole = 'base' | 'parallel' | 'commentary' | 'targum';

export interface RankedCommentary {
  bookId: number;
  title: string;
  /** Commentator display name ("רש"י" for "רשי על שבת"). */
  name: string;
  key: string;
  tier: string;
  core: boolean;
  era: string | null;
  rank: number;
  categoryPath?: string | null;
  /** 'commentary' or 'targum' (translations are listed and badged apart). */
  role?: BookRole;
}

export interface LibraryCatalog {
  /** Base-book tree in canonical order (empty sections hidden). */
  sections: CatalogNode[];
  /** Base books that have commentaries, same sections + a final "מפרשים כלליים". */
  commentarySections: CatalogNode[];
  generalCommentaries: { bookId: number; title: string }[];
  bookCount: number;
  /** Every book (core + personal) with its folder path: the input of shared/corpora.js. */
  bookInfos: { id: number; title: string; categoryPath: string; personal: boolean }[];
  /** "is_commentary = 1" (derived; no schema change). */
  isCommentary(id: number): boolean;
  isBase(id: number): boolean;
  /** Canonical role: base / parallel (standalone family member) / commentary / targum. */
  roleOf(id: number): BookRole | null;
  isTargum(id: number): boolean;
  isParallel(id: number): boolean;
  parallelMember(id: number): ParallelMember | null;
  parallelFamilyIds(family: ParallelFamily): number[];
  /** Root base book a commentary belongs to (null: general / not a commentary). */
  baseOf(id: number): number | null;
  commentaryCount(baseId: number): number;
  /** All commentaries of a base book (ראשונים, אחרונים, תרגומים ... together) in canonical rank order. */
  commentariesOf(baseId: number, opts?: { pinned?: string[] }): RankedCommentary[];
  commentaryIds(baseId: number): number[];
  bookTitle(id: number): string;
  bookPath(id: number): string;
  bookIdsOf(node: CatalogNode): number[];
  /** JSON-safe snapshot of the derived catalog (shared/catalogCache.js). */
  toSnapshot(): unknown;
}

export interface CatalogInput {
  categories: { id: number; parent_id: number | null; name: string; path?: string; source?: string }[];
  books: { id: number; category_id: number | null; title: string; aliases?: string | string[]; source?: string }[];
}

export function buildLibraryCatalog(data: CatalogInput): LibraryCatalog;
export function buildLibraryCatalogAsync(data: CatalogInput, pause?: () => Promise<void>): Promise<LibraryCatalog>;
export const CATALOG_VERSION: number;
export function catalogFromSnapshot(snapshot: unknown): LibraryCatalog;
export function filterTree(nodes: CatalogNode[], query: string, extra?: (node: CatalogNode) => boolean): CatalogNode[];
export function titleMatches(query: string, title: string, categoryPath?: string): boolean;
/** `titleMatches` bound to one query (query work done once; for loops over many titles). */
/** Pre-computes the live-filter keys of every name of a catalog cooperatively (once per catalog). */
export function warmFilterKeys(catalog: LibraryCatalog, pause?: () => Promise<void>, opts?: { slice?: number; signal?: { aborted: boolean } }): Promise<number>;
export function titleMatcher(query: string): (title: string, categoryPath?: string | null) => boolean;
/** The Home library's one tree: base sections + "מפרשים כלליים". */
export function homeSections(catalog: LibraryCatalog): CatalogNode[];
export type HomeFilterHit = { kind: 'node'; node: CatalogNode; where: string } | { kind: 'commentary'; commentary: RankedCommentary; baseId: number; where: string };
/** Live filter of the Home tree: matching books, then matching commentaries of every base book. */
export function filterHome(catalog: LibraryCatalog, query: string): HomeFilterHit[];
export function treeBookIds(nodes: CatalogNode[]): number[];
export function canon(s: string): string;
export const GENERAL_COMMENTARIES: string;
export const TOP_SECTIONS: string[];
export const CANON: {
  TORAH: string[];
  NEVIIM: string[];
  KETUVIM: string[];
  SEDARIM: string[];
  MISHNA_TRACTATES: string[][];
  BAVLI_TRACTATES: string[];
  RAMBAM: [string, string[]][];
  SHULCHAN_ARUCH_PARTS: string[];
};
