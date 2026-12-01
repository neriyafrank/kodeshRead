/** PRAGMAs applied to every read-only library connection (see shared/dbPragmas.js). */
export const READ_ONLY_PRAGMAS: string;
export const MMAP_BYTES: number;
/** Run before a connection is closed for a swap / delete. */
export const UNMAP_PRAGMA: string;
export const CHECKPOINT_PRAGMA: string;

export interface ReleasableConnection {
  exec: (sql: string) => Promise<unknown>;
  close: () => Promise<unknown>;
}

export interface ReleaseWarning {
  step: string;
  message: string;
}

export function releaseConnection(conn: ReleasableConnection, opts?: { checkpoint?: boolean; name?: string; warn?: (w: ReleaseWarning) => void }): Promise<void>;

export interface SwapHandle {
  name: string;
  conn: ReleasableConnection | null | undefined;
  checkpoint?: boolean;
  /** An optional handle (the starter) whose close fails is kept open instead of failing the swap. */
  optional?: boolean;
  drain?: () => Promise<unknown>;
}

export function releaseForSwap(handles: (SwapHandle | null | undefined | false)[], opts?: { warn?: (w: ReleaseWarning) => void }): Promise<{ closed: string[]; kept: string[] }>;
