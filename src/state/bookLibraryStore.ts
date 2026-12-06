/**
 * On-demand books state (src/services/bookLibrary.ts): the cloud book index (books-index.json) and the downloads in
 * flight. Not persisted: the index itself is cached in a file by the service, the downloaded books live in
 * local_library.db.
 */
import { create } from 'zustand';

import type { BookIndex } from '../../shared/bookPack';

export interface DownloadJob {
  id: string;
  /** Shown in the banner: "מוריד את בראשית" / "מוריד 12 ספרים". */
  label: string;
  total: number;
  done: number;
  failed: number;
  bytes: number;
  bytesTotal: number;
  phase: 'queued' | 'download' | 'finishing';
  cancelling: boolean;
  /** Not a user tap: a background update / bulk job (no blocking UI, banner only). */
  bulk: boolean;
}

interface BookLibraryState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  index: BookIndex | null;
  /** The index on screen is the cached copy (the network was unreachable). */
  stale: boolean;
  error: string | null;
  /** Books being fetched right now (app id -> job id). */
  busy: Record<number, string>;
  /** Last download error per book (app id -> message). */
  failed: Record<number, string>;
  jobs: Record<string, DownloadJob>;
  setIndex: (patch: Partial<Pick<BookLibraryState, 'status' | 'index' | 'stale' | 'error'>>) => void;
  startJob: (job: DownloadJob, ids: number[]) => void;
  patchJob: (id: string, patch: Partial<DownloadJob>) => void;
  endJob: (id: string) => void;
  setBookFailed: (bookId: number, message: string | null) => void;
  releaseBooks: (ids: number[]) => void;
}

export const useBookLibrary = create<BookLibraryState>()((set) => ({
  status: 'idle',
  index: null,
  stale: false,
  error: null,
  busy: {},
  failed: {},
  jobs: {},
  setIndex: (patch) => set(patch),
  startJob: (job, ids) =>
    set((s) => {
      const busy = { ...s.busy };
      const failed = { ...s.failed };
      for (const id of ids) {
        busy[id] = job.id;
        delete failed[id];
      }
      return { jobs: { ...s.jobs, [job.id]: job }, busy, failed };
    }),
  patchJob: (id, patch) =>
    set((s) => (s.jobs[id] ? { jobs: { ...s.jobs, [id]: { ...s.jobs[id], ...patch } } } : s)),
  endJob: (id) =>
    set((s) => {
      const jobs = { ...s.jobs };
      delete jobs[id];
      const busy = { ...s.busy };
      for (const k of Object.keys(busy)) if (busy[Number(k)] === id) delete busy[Number(k)];
      return { jobs, busy };
    }),
  setBookFailed: (bookId, message) =>
    set((s) => {
      const failed = { ...s.failed };
      if (message) failed[bookId] = message;
      else delete failed[bookId];
      return { failed };
    }),
  releaseBooks: (ids) =>
    set((s) => {
      const busy = { ...s.busy };
      for (const id of ids) delete busy[id];
      return { busy };
    }),
}));

// Web preview in development only: lets scripts/e2e-library.js read the cloud book index.
if (typeof __DEV__ !== 'undefined' && __DEV__ && typeof document !== 'undefined') {
  (globalThis as { __kodeshreadBookLibrary?: typeof useBookLibrary }).__kodeshreadBookLibrary = useBookLibrary;
}
