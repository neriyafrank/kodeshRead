export const SYNC_CLIP_EPSILON_PX: number;
export const ROW_PADDING_Y: number;
export function textLineHeightPx(fontSize: number, multiplier: number): number;
export function lastLineThreshold(o: { top: number; height: number; paddingBottom?: number; lineHeight: number; epsilon?: number }): number;
export function lastLineVisible(viewTop: number, layout: { y: number; height: number }, lineHeight: number, paddingBottom?: number, epsilon?: number): boolean;
export function syncRowIndex(o: {
  viewTop: number;
  start?: number;
  count: number;
  layoutOf: (i: number) => { y: number; height: number } | undefined;
  lineHeight: number;
  paddingBottom?: number;
  epsilon?: number;
  isContent?: (i: number) => boolean;
}): number;
