export type CommentaryLevel = 'none' | 'main' | 'all';
export const LEVELS: CommentaryLevel[];
export interface CorpusGroup {
  id: string;
  label: string;
  kind: 'preset' | 'shelf';
  baseIds: number[];
  shelfIds: number[];
}
export interface CorpusCatalog {
  bookInfos: { id: number; title: string; categoryPath: string; personal: boolean }[];
  isCommentary(id: number): boolean;
  commentariesOf(baseId: number): { bookId: number }[];
}
export interface CloudFilter {
  inCloud?: (id: number) => boolean;
}
export interface GroupStatus {
  total: number;
  installed: number;
  missing: number[];
  missingBytes: number;
  state: 'installed' | 'partial' | 'none' | 'empty';
}
export function corpusGroups(catalog: CorpusCatalog, o?: CloudFilter): CorpusGroup[];
export function groupBookIds(catalog: CorpusCatalog, group: CorpusGroup, level: CommentaryLevel, o?: CloudFilter): number[];
export function selectionBookIds(catalog: CorpusCatalog, groups: CorpusGroup[], selected: string[], level: CommentaryLevel, o?: CloudFilter): number[];
export function groupStatus(ids: number[], o?: { installed?: { has(id: number): boolean }; sizeOf?: (id: number) => number }): GroupStatus;
export function statusText(st: GroupStatus, fmtBytes?: (n: number) => string): string;
