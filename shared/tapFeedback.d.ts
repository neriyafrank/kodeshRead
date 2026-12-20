export const PRESSED_OPACITY: number;
export const BUSY_OPACITY: number;
export const SPINNER_DELAY_MS: number;
export function isThenable(value: unknown): value is PromiseLike<unknown>;
export function effectiveState<S extends { pressed: boolean }>(state: S, busy: boolean): S;
export function feedbackStyle(p: { pressed: boolean; busy: boolean; custom: boolean; feedback?: 'auto' | 'none' }): { opacity: number } | null;
export function runTap(p: {
  busy: boolean;
  handler?: ((...a: any[]) => unknown) | null;
  args?: unknown[];
  setBusy: (b: boolean) => void;
  alive?: () => boolean;
}): boolean;
