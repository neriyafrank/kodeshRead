export const JUMP_ROOM_BELOW: number;
export const JUMP_ROOM_ABOVE: number;
export const LAND_TOLERANCE_PX: number;
export const JUMP_SETTLE_MS: number;
export const VERIFY_ATTEMPTS: number;
export const LOAD_GUARD_MS: number;

export function clampLine(line: number, total?: number | null): number;
export function rowIndexAtOrAfter(rows: { line_index: number }[], line: number): number;

export type JumpPlan = { kind: 'scroll'; target: number; index: number; line: number } | { kind: 'load'; target: number };
export function planJump(args: {
  line: number;
  total: number | null | undefined;
  /** First line of a scoped reader (one Tur part), default 1. */
  first?: number;
  rows: { line_index: number }[] | null | undefined;
  range: { from: number; to: number } | null | undefined;
  recenter?: boolean;
  listReady?: boolean;
  roomBelow?: number;
  roomAbove?: number;
}): JumpPlan;

export function landingDelta(args: { rowY: number; firstItemOffset?: number; scrollY: number; anchor: number; lineOffset?: number }): number;
export function isLanded(delta: number, tolerance?: number): boolean;

export interface JumpController {
  begin(): number;
  isCurrent(token: number): boolean;
  landed(token: number): boolean;
  verifying(token: number): boolean;
  extend(token: number): void;
  done(token: number): void;
  userScroll(): void;
  settling(): boolean;
  busy(): boolean;
  shouldRestore(opts?: { pendingForTab?: boolean }): boolean;
  readonly applied: number;
  readonly seq: number;
  readonly phase: 'idle' | 'loading' | 'settling';
}
export function createJumpController(opts?: { now?: () => number; settleMs?: number }): JumpController;

export interface JumpTab {
  tabId: string;
  bookId: number;
  bookTitle: string;
  currentLineIndex: number;
  tocPath: string | null;
  lineOffset: number;
  lastUsed?: number;
  part?: string | null;
}
export interface JumpRequestState {
  tabId: string;
  line: number;
  highlight: boolean;
  highlightEnd?: number;
  terms?: string[];
  nonce: number;
}
export function openBookState<T extends JumpTab>(
  state: { tabs: T[]; activeTabId: string | null },
  book: { bookId: number; bookTitle: string; part?: string | null; startLine?: number },
  opts: { line?: number; highlight?: boolean; highlightEnd?: number; terms?: string[]; newTab?: boolean } | undefined,
  ids: { nonce: number; tabId: string; now: number },
  maxTabs?: number,
): { tabs: T[]; activeTabId: string; pendingJump: JumpRequestState | null; tabId: string };
export function requestJumpState<T extends JumpTab>(
  state: { tabs: T[] },
  tabId: string,
  line: number,
  highlight: boolean | undefined,
  nonce: number,
): { tabs: T[]; pendingJump: JumpRequestState };
