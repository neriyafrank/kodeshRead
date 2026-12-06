import type { LibraryDb } from './sources';

export interface LinkedEntry {
  book_id: number;
  book_title: string;
  line: number;
  link_type: string | null;
  display_text: string | null;
  toc_path: string | null;
  category_path: string | null;
  /** Set for paragraphs of an aligned unit (Otzaria reference alignment). */
  block?: UnitBlock;
  /** An explicit link (Otzaria link file) points at exactly this paragraph. */
  direct?: boolean;
  /** Quoting commentary: a note on ANOTHER passage that cites this one (link_type 'quoting'). */
  quoting?: boolean;
  quote?: QuoteInfo;
  /** Cross-reference: the linked book is not a commentary (link_type 'reference'), grouped by its category. */
  reference?: ReferenceInfo;
}

/** Category of a cross-referenced book (shared/linkCategories.js): `midrash` / `מדרש`, `halacha` / `הלכה` ... */
export interface ReferenceInfo {
  category: string;
  label: string;
}

/** Where a quoting commentary really is. */
export interface QuoteInfo {
  /** The commentary's own unit ("פרק לז|פסוק ב"), '' when unknown. */
  refKey: string;
  /** Its unit is on another base book than the one being read. */
  otherBase: boolean;
  /** "פרק לז · פסוק ב" (from refKey, else the breadcrumb). */
  location?: string;
}

/** A range of the linked book aligned with the selected unit ("פרק א|פסוק א"). */
export interface UnitBlock {
  refKey: string;
  start: number;
  end: number;
  /** 'base': the selected book is the base, the block is commentary (and vice versa); 'parallel': a parallel work's unit. */
  role?: 'base' | 'comm' | 'parallel';
  /** The aligned base range is wider than one line (a whole chapter / siman / amud): a coarse link. */
  coarse?: boolean;
  /** Coarse links only: the Hebrew scope badge ("ברמת הפרק", "ברמת הסימן", "ברמת העמוד", "ברמת היחידה"). */
  scope?: string;
  /** The block was cut at MAX_BLOCK_LINES: the rest is read in the book itself ("המשך בספר"). */
  truncated?: boolean;
  /** Truncated blocks: where the continuation starts. */
  continueBookId?: number;
  continueLine?: number;
}

export interface UnitLink {
  role: 'base' | 'comm';
  otherBookId: number;
  refKey: string;
  /** Range of the unit in the selected book. */
  start: number;
  end: number;
  /** Range of the aligned unit in the other book. */
  otherStart: number;
  otherEnd: number;
  link_type: string | null;
}

export interface CommentaryGroup {
  bookId: number;
  bookTitle: string;
  /** Short commentator name ("רש"י" for "רש"י על שבת"). */
  name: string;
  /** Library folder of the linked book ("תנך/ראשונים/רמבן/תורה"): corpus + era for ranking. */
  categoryPath: string | null;
  linkType: string | null;
  rank: number;
  entries: LinkedEntry[];
  /** Whole aligned block in this book (open + highlight target), when heading-aligned. */
  block: {
    refKey: string;
    start: number;
    end: number;
    role?: string;
    coarse?: boolean;
    scope?: string;
    truncated?: boolean;
    continueBookId?: number;
    continueLine?: number;
  } | null;
  /** Parallel works only: the family, the work and the parallel unit's label ("או"ח סימן יב"). */
  parallel?: { family: string; work: string; label: string; order: number };
  /** Progressive drawer: a header-only group whose text is not loaded yet (`entries` is empty). */
  pending?: boolean;
  /** The book's quoting commentary (its own group, next to the book's direct one). */
  quoting?: boolean;
  quote?: QuoteInfo | null;
  /** A cross-reference group (the linked book is not a commentary). */
  reference?: ReferenceInfo;
}

/** link_type of cross-reference entries / groups. */
export const REFERENCE: 'reference';
/** Identity of a group: its book id, `q:`-prefixed for a quoting group, `r:` for a cross-reference group. */
export function groupKey(bookId: number, quoting: boolean, reference?: boolean): string;

export const MAX_BLOCK_LINES: number;
/** "ברמת הפרק" / "ברמת הסימן" / "ברמת העמוד" ... for a canonical unit kind; "ברמת היחידה" when unknown. */
export function scopeLabel(kind: string): string;
/** Innermost aligned unit of every partner book containing `line` (both directions). */
export function fetchUnitLinks(db: LibraryDb, bookId: number, line: number, opts?: LoadOptions): Promise<UnitLink[]>;
export function explicitLinkRows(db: LibraryDb, bookId: number, line: number): Promise<{ book_id: number; line: number; link_type: string | null }[]>;
/** Options of a drawer lookup: `isStale()` true = the drawer moved on; the lookup rejects with a StaleLoadError at its next step. */
export interface LoadOptions {
  isStale?: () => boolean;
}
export class StaleLoadError extends Error {
  readonly stale: true;
}
/** A lookup abandoned through `opts.isStale` (not a failure: never shown, never cached). */
export function isStaleError(e: unknown): e is StaleLoadError;
export function clearRefCache(db?: object | null): void;

export function fetchLinkCounts(db: LibraryDb, bookId: number, from: number, to: number): Promise<Map<number, number>>;
export function attachLinkCounts<T extends { line_index: number }>(rows: T[], counts: Map<number, number>): (T & { link_count: number })[];
export function fetchLinkedEntries(db: LibraryDb, bookId: number, line: number, opts?: LoadOptions): Promise<LinkedEntry[]>;
export function commentatorName(title: string): string;
export function groupLinkedEntries(entries: LinkedEntry[], pending?: CommentaryGroup[]): CommentaryGroup[];
/** What is linked to one paragraph, before any text is read (shared/commentaryLoad.js loads its books progressively). */
export interface LinkedPlan {
  bookId: number;
  line: number;
  /** Linked book ids, in first-appearance order. */
  ids: number[];
  /** With `opts.meta`: title + folder per linked book (a missing book is absent). */
  meta: Map<number, { book_title: string; category_path: string | null }> | null;
}
export function planLinkedEntries(db: LibraryDb, bookId: number, line: number, opts?: LoadOptions & { meta?: boolean }): Promise<LinkedPlan>;
/** Entries of the plan's books in `want` (all when null), exactly as a full fetchLinkedEntries lists them. */
export function loadPlanEntries(db: LibraryDb, plan: LinkedPlan, want: Iterable<number> | Set<number> | null, opts?: LoadOptions): Promise<LinkedEntry[]>;
/** Header-only (`pending`) groups of the plan's books not in `except`. */
export function pendingGroups(plan: LinkedPlan | null, except?: Set<number>): CommentaryGroup[];
export function checkpoint(opts?: LoadOptions): void;
/** Drawer groups of parallel works (one per parallel book, linkType 'parallel'). */
export function parallelGroups(result: import('./parallelWorks').ParallelResult | null | undefined): CommentaryGroup[];
/** Commentary groups + parallel groups (a parallel book also aligned via ref_links is shown once, as parallel). */
export function mergeParallelGroups(groups: CommentaryGroup[], parallels: CommentaryGroup[]): CommentaryGroup[];
