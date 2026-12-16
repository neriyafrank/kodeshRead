/** Corpus-aware commentary priority ranking (see commentaryRank.js). */

export type Corpus = 'tanach' | 'mishna' | 'bavli' | 'yerushalmi' | 'rambam' | 'shulchan_aruch' | 'tur';
export type Era = 'targum' | 'rishonim' | 'acharonim' | 'modern';
/** Display group of a linked book. */
export type CommentaryTier = 'מקור' | 'עיקריים' | 'תרגומים' | 'ראשונים' | 'אחרונים' | 'נוספים' | 'מקבילים' | 'קישורים';
/**
 * What a linked book is to the passage: a commentary, a translation, a standalone parallel work, (from a commentary) its
 * source, quoting commentary, or a cross-reference (a book of its own, grouped by category).
 */
export type CommentaryKind = 'commentary' | 'targum' | 'parallel' | 'source' | 'quoting' | 'reference';
export type CommentaryView = 'all' | 'core' | 'pinned';

/** Canonical core commentators per corpus, in priority order ('display|alias|alias'). */
export const CORE_LISTS: Record<Corpus, string[]>;
export const CORPUS_LABEL: Record<Corpus, string>;
export const TIERS: { source: 'מקור'; core: 'עיקריים'; targum: 'תרגומים'; rishonim: 'ראשונים'; acharonim: 'אחרונים'; other: 'נוספים'; parallel: 'מקבילים'; reference: 'קישורים' };
export const KINDS: { commentary: 'מפרשים'; targum: 'תרגומים'; parallel: 'מקבילים'; source: 'מקור'; quoting: 'פרשנות מצטטת'; reference: 'קישורים' };

export interface RankInput {
  bookId?: number;
  bookTitle: string;
  /** Commentator name; derived from bookTitle when absent. */
  name?: string;
  linkType?: string | null;
  categoryPath?: string | null;
  /** Parallel works only (linkType 'parallel'): family order of the work. */
  parallel?: { order?: number } | null;
  /** Quoting commentary (a note on another passage citing this one: shared/quotingCommentary.js). */
  quoting?: boolean;
  /** Cross-reference (a linked book that is not a commentary): its category (shared/linkCategories.js). */
  reference?: { category: string; label: string } | null;
}

export interface CommentaryClass {
  /** Normalized commentator key (canonical for core commentators): pins / expansion state. */
  key: string;
  /** Name to show ("רש"י" for an Otzaria "רשי על בראשית"). */
  displayName: string;
  corpus: Corpus | null;
  core: boolean;
  coreIndex: number | null;
  era: Era | null;
  tier: CommentaryTier;
  /** The base text of a commentary (link_type 'source'). */
  isSource: boolean;
  kind: CommentaryKind;
  /** A standalone parallel work (link_type 'parallel'): never a commentator. */
  isParallel: boolean;
  /** Quoting commentary ("פרשנות מצטטת"): ranked after every direct commentary, before the parallel works. */
  isQuoting: boolean;
  /** Cross-reference: a book of its own, ranked last by category; never in the commentator dropdown. */
  isReference: boolean;
  /** Cross-references only: category id, Hebrew label and display order (shared/linkCategories.js LINK_CATEGORIES). */
  category?: string;
  categoryLabel?: string;
  categoryOrder?: number;
  parallelOrder: number | null;
}

export type Ranked<T extends RankInput> = T & CommentaryClass & { name: string; pinned: boolean; pinIndex: number | null; rank: number };

export function commentatorKey(name: string): string;
export function commentatorOf(title: string): string;
export function findCore(name: string, corpus?: Corpus | null, title?: string): { entry: { display: string; aliases: string[]; index: number; corpus: Corpus }; alias: string } | null;
export function detectCorpus(categoryPath: string | null | undefined, title?: string | null): Corpus | null;
export function eraOf(categoryPath: string | null | undefined, linkType?: string | null): Era | null;
export function inferCorpus(items: RankInput[], context?: { title?: string | null; categoryPath?: string | null; corpus?: Corpus | null }): Corpus | null;
export function classifyCommentary(item: RankInput, corpus: Corpus | null): CommentaryClass;
export function rankCommentaries<T extends RankInput>(
  groups: T[],
  opts?: { pinned?: string[]; corpus?: Corpus | null; context?: { title?: string | null; categoryPath?: string | null } },
): Ranked<T>[];
export function defaultExpandedKeys(
  ranked: { key: string; pinned: boolean; isParallel?: boolean; isQuoting?: boolean; isReference?: boolean }[],
  opts?: { top?: number; allBelow?: number },
): Set<string>;
export function matchesCommentatorQuery(query: string, item: RankInput & Partial<CommentaryClass>): boolean;
export function filterCommentaries<T extends RankInput & CommentaryClass & { pinned: boolean }>(ranked: T[], opts?: { view?: CommentaryView; query?: string; kind?: 'all' | 'commentary' | 'targum' | 'parallel' | 'quoting' | 'reference' }): T[];
export function kindOf(item: Partial<CommentaryClass>): CommentaryKind;
export function kindCounts(ranked: Partial<CommentaryClass>[]): { commentary: number; targum: number; parallel: number; quoting: number; reference: number };
/** Cross-reference sections present, in category order, with their card counts. */
export function referenceSections(ranked: Partial<CommentaryClass>[]): { category: string; label: string; count: number }[];
/** Open / closed card key: the commentator key, `quoting:`-prefixed for a quoting card. */
export function expandKey(item: { key: string; isQuoting?: boolean }): string;
export const BULK_TOGGLE_TEXT: Record<'collapse' | 'expand', { label: string; a11yLabel: string }>;
export function bulkToggleState<T extends { key: string; isQuoting?: boolean }>(
  items: readonly T[] | null | undefined,
  isOpen: (item: T) => boolean,
): { action: 'collapse' | 'expand'; open: number; total: number; label: string; a11yLabel: string; patch: Record<string, boolean> };
/** The ranked items without quoting commentary (the `פרשנות מצטטת` preference off). */
/** Dropdown rows: one per key in rank order, the commentators first, then (flagged `isParallel` / `isReference`) the books that are not commentators. */
export function pickerItems<T extends { key: string; isParallel?: boolean; isReference?: boolean }>(ranked: T[]): T[];
/** Dropdown gesture: `only` = the row's name (just this commentator), `toggle` = its checkbox (in / out of the set). */
export function nextSelection(selection: string[], key: string, gesture: 'only' | 'toggle'): string[];
/** Trigger text: `הכל` / `רש"י` / `רש"י +2` (first selected name in rank order + the others' count). */
export function selectionLabel(ranked: { key: string; displayName: string }[], selection: string[], nameOf?: (key: string) => string | null | undefined): string;
/** The chip selection scoped to its book: another book keeps only the keys it has (none = הכל); the same book keeps it. */
export function scopeSelection(
  state: { selection: string[]; bookId: number | null },
  bookId: number,
  availableKeys: string[],
): { selection: string[]; bookId: number | null; changed: boolean };
export function selectCommentaries<T extends { key: string }>(ranked: T[], selection: string[]): T[];
