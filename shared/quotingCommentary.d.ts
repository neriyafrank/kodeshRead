/** Quoting commentary ("פרשנות מצטטת") vs direct commentary classification (see quotingCommentary.js). */

export interface RefLabel {
  type: string;
  key: string;
}

export const QUOTING: 'quoting';
export const QUOTING_LABEL: 'פרשנות מצטטת';
/** Link types kept by the build as quoting commentary. */
export const QUOTING_LINK_TYPES: readonly string[];
export function isQuotingType(t: string | null | undefined): boolean;
export function tocLabels(tocPath: string | null | undefined): RefLabel[];
export function refKeyLabels(refKey: string | null | undefined): RefLabel[];
export function mergeLabels(...lists: (RefLabel[] | null | undefined)[]): RefLabel[];
/** Some reference type both paths have (פרק / פסוק / דף / סימן / הלכה ...) with different keys. */
export function labelsConflict(a: RefLabel[] | null | undefined, b: RefLabel[] | null | undefined): boolean;
export function formatLabels(labels: RefLabel[] | null | undefined): string;
export function quoteLocation(refKey: string | null | undefined, tocPath: string | null | undefined): string;
/** "רש"י על שמות" -> "שמות". */
export function baseTitleOf(title: string | null | undefined): string;

export interface OwnUnit {
  baseBookId: number;
  baseStart: number;
  baseEnd: number;
  refKey: string;
}

/** Quoting / direct / cross-reference (`reference`: a linked book that is not a commentary) of one explicitly linked line. */
export function classifyLinkedRef(
  ref: { bookId?: number; linkType?: string | null; ownUnits?: OwnUnit[] | null; tocPath?: string | null; isCommentary?: boolean; sameCorpus?: boolean },
  ctx: { bookId: number; line: number; labels: RefLabel[]; isOwnBase?: (id: number) => boolean; isRelated?: (id: number) => boolean },
): { quoting: boolean; reason: string; refKey?: string; otherBase?: boolean; reference?: true };
