export type Stage =
  | 'idle'
  | 'downloading'
  | 'assembling'
  | 'verifying'
  | 'extracting'
  | 'validating'
  | 'installing'
  | 'waiting_for_app'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'paused';
export type Outcome = 'success' | 'failure' | 'cancelled' | 'paused';
export const STAGES: {
  readonly IDLE: 'idle';
  readonly DOWNLOADING: 'downloading';
  readonly ASSEMBLING: 'assembling';
  readonly VERIFYING: 'verifying';
  readonly EXTRACTING: 'extracting';
  readonly VALIDATING: 'validating';
  readonly INSTALLING: 'installing';
  readonly WAITING: 'waiting_for_app';
  readonly COMPLETED: 'completed';
  readonly FAILED: 'failed';
  readonly CANCELLED: 'cancelled';
  readonly PAUSED: 'paused';
};
export const LABELS: Readonly<Record<Exclude<Stage, 'completed' | 'failed' | 'cancelled' | 'paused'>, string>>;
export const OUTCOME: {
  readonly successTitle: string;
  readonly failureTitle: string;
  readonly body: { readonly core: string; readonly full: string; readonly any: string };
  readonly failureBody: string;
  readonly waitingText: string;
};
export interface SessionState {
  id: number;
  stage: Stage;
  fraction: number | null;
  detail: string | null;
  kind: string | null;
  outcome: Outcome | null;
  message: string | null;
  tier: string | null;
}
export type SessionAction =
  | { type: 'begin'; id: number; kind?: string | null; tier?: string | null }
  | { type: 'stage'; id: number; stage: Stage; fraction?: number | null; detail?: string | null; kind?: string | null }
  | { type: 'end'; id: number; outcome: Outcome; message?: string | null };
export function initialSession(): SessionState;
export function sessionReducer(state: SessionState | null | undefined, action: SessionAction): SessionState;
export function stageRank(stage: Stage): number;
export function isTerminal(stage: Stage): boolean;
export function ongoingNotification(state: SessionState): { title: string; text: string; percent: number; cancellable: boolean } | null;
export function outcomeNotification(outcome: Outcome, o?: { tier?: string | null; message?: string | null }): { outcome: 'success' | 'failure'; title: string; body: string } | null;
export function outcomeOfResult(r: { ok?: boolean; paused?: boolean; cancelled?: boolean } | null | undefined): Outcome;
export function installDecision(o: { sessionActive?: boolean; appState?: string | null }): 'install' | 'wait';
export function stageOfNativePhase(phase: string, local?: boolean): Stage;
export interface StagedRecord {
  release: string;
  version: string;
  bytes: number;
  validated: true;
  native: boolean;
  at: string;
}
export function stagedRecord(pkg: { fullZipSha256: string }, version: string, sizeBytes: number, nativeValidated?: boolean): StagedRecord;
export function isStagedReady(rec: unknown, pkg: { fullZipSha256: string; uncompressedDbBytes?: number }, version: string, sizeOnDisk: number | null | undefined): boolean;
export function hasStagedPackage(saved: unknown): boolean;
