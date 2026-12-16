/**
 * On-demand books (the app's book infrastructure): the whole library tree comes from the cloud index
 * (`books-index.json`), a book is fetched from `books.pack` with ONE HTTP Range request when it is opened, picked or part
 * of a multi-select / "download all", verified (SHA-256) and written into local_library.db under its published id.
 * The format, plans, verification and the import are shared/bookPack.js (self-tested in Node on the very same code).
 */
import Constants from 'expo-constants';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import {
  BookPackError,
  chooseDownloadAll,
  decodeSlice,
  downloadSlices,
  importBookSlice,
  isCancelled,
  isStaleIndex,
  listLocalBooks,
  packUrlOf,
  planDownload,
  planUpdates,
  removeLocalBook,
  validateBookIndex,
  type BookEntry,
  type BookIndex,
  type DownloadPlan,
  type RangeIo,
} from '../../shared/bookPack';
import { useLibrary, useLibraryController, coveredByPackages, type Library } from '../db/LibraryContext';
import { toWriter } from '../db/library';
import { runAfterRender } from '../lib/perf';
import { safeSleep } from '../lib/safeSleep';
import { indexRefreshDelay, reuseIndexText } from '../../shared/bootPlan';
import { useBookLibrary, type DownloadJob } from '../state/bookLibraryStore';
import { readIndexCache, writeIndexCache } from './bookIndexCache';

const DEFAULT_REPO = 'neriyafrank/kodeshRead';
const INDEX_TIMEOUT_MS = 30000;
const RANGE_TIMEOUT_MS = 60000;

export function booksIndexUrl(): string {
  const extra = Constants.expoConfig?.extra as { booksIndexUrl?: string } | undefined;
  return extra?.booksIndexUrl || `https://github.com/${DEFAULT_REPO}/releases/download/library-latest/books-index.json`;
}

const yieldTurn = () => new Promise<void>((r) => setTimeout(r, 0));

async function timedFetch(url: string, ms: number, init?: RequestInit): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { cache: 'no-store', ...init, signal: ctl.signal });
  } catch {
    throw new Error(ctl.signal.aborted ? 'הבקשה לענן ארכה יותר מדי' : 'אין חיבור לענן');
  } finally {
    clearTimeout(timer);
  }
}

// --- index -------------------------------------------------------------------

let indexLoad: Promise<void> | null = null;
/** The text the published index was parsed from: a network refresh with the same text changes nothing (shared/bootPlan.js). */
let indexText: { text: string | null; index: BookIndex | null } = { text: null, index: null };

const parseIndex = (text: string): BookIndex => validateBookIndex(JSON.parse(text));

/** Resolves after the next painted frame and `ms` more (the network refresh never competes with the first screen). */
const afterIdle = (ms: number) => new Promise<void>((resolve) => runAfterRender(() => (ms > 0 ? setTimeout(resolve, ms) : resolve())));

/**
 * Loads the book index: the cached copy at once (so the tree paints offline), then the network to refresh it. With a
 * cached copy the refresh waits until the first screen is idle (shared/bootPlan.js indexRefreshDelay), and an
 * unchanged answer keeps the parsed index (no re-parse, no cache rewrite, no re-render); `force` refreshes at once.
 */
export function loadBookIndex(opts?: { force?: boolean }): Promise<void> {
  if (indexLoad) return indexLoad;
  const store = useBookLibrary.getState();
  if (!opts?.force && store.status === 'ready' && !store.stale) return Promise.resolve();
  indexLoad = (async () => {
    const had = useBookLibrary.getState().index;
    let cached: BookIndex | null = had;
    if (!cached) {
      try {
        const text = await readIndexCache();
        if (text) {
          cached = parseIndex(text);
          indexText = { text, index: cached };
        }
      } catch {
        cached = null;
      }
    }
    useBookLibrary.getState().setIndex({ status: 'loading', error: null, ...(cached ? { index: cached, stale: true } : {}) });
    const delay = indexRefreshDelay({ cached: !!cached && !had, force: !!opts?.force });
    if (delay) await afterIdle(delay);
    try {
      const res = await timedFetch(booksIndexUrl(), INDEX_TIMEOUT_MS);
      if (!res.ok) throw new Error(res.status === 404 ? 'רשימת הספרים עדיין לא פורסמה בענן (404)' : `שגיאת רשת ${res.status}`);
      const text = await res.text();
      const current = useBookLibrary.getState().index;
      const { index, changed } = reuseIndexText(current && indexText.index === current ? indexText : null, text, parseIndex);
      indexText = { text, index };
      useBookLibrary.getState().setIndex({ status: 'ready', index, stale: false, error: null });
      if (changed) void writeIndexCache(text);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // A cached index keeps the whole tree usable offline.
      useBookLibrary.getState().setIndex({ status: cached ? 'ready' : 'error', stale: !!cached, error: message });
    }
  })().finally(() => {
    indexLoad = null;
  });
  return indexLoad;
}

/** The index (cache first, network to refresh). `enabled` false = do not load (legacy library, web without a cloud). */
export function useBookIndex(enabled = true) {
  const status = useBookLibrary((s) => s.status);
  const index = useBookLibrary((s) => s.index);
  const stale = useBookLibrary((s) => s.stale);
  const error = useBookLibrary((s) => s.error);
  useEffect(() => {
    if (enabled && useBookLibrary.getState().status === 'idle') void loadBookIndex();
  }, [enabled]);
  const retry = useCallback(() => void loadBookIndex({ force: true }), []);
  return { status, index, stale, error, retry };
}

// --- transfer ----------------------------------------------------------------

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;

/** One Range request. A server that ignores Range (status 200) is refused WITHOUT reading its body (that would be the whole pack). */
const rangeIo: RangeIo = {
  async fetchRange(url, start, end, o) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), RANGE_TIMEOUT_MS);
    try {
      const res = await fetch(url, { cache: 'no-store', headers: { Range: `bytes=${start}-${end}` }, signal: ctl.signal });
      if (res.status !== 206) {
        ctl.abort();
        return { status: res.status, contentRange: null, bytes: new Uint8Array(0) };
      }
      const m = CONTENT_RANGE.exec(res.headers.get('content-range') || '');
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (o.isCancelled()) throw new BookPackError('BOOKPACK_CANCELLED', 'ההורדה בוטלה');
      return { status: 206, contentRange: m ? { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) } : null, bytes };
    } catch (e) {
      if (e instanceof BookPackError) throw e;
      throw new Error(ctl.signal.aborted ? 'הבקשה לענן ארכה יותר מדי' : 'אין חיבור לענן');
    } finally {
      clearTimeout(timer);
    }
  },
};

const inflight = new Map<number, Promise<unknown>>();
const cancelled = new Set<string>();
let jobSeq = 0;

export interface DownloadResult {
  done: number[];
  failed: { id: number; title: string; message: string }[];
  cancelled: boolean;
}

export interface DownloadOptions {
  /** Banner text; default "מוריד את X" / "מוריד N ספרים". */
  label?: string;
  /** A background / bulk job (multi-select, update): shown in the banner only. */
  bulk?: boolean;
  /** Fetch the books again even when installed (an update replaces them). */
  replace?: boolean;
}

/** Hebrew message of a download error (the diagnostic stays in the console). */
export function describeBookError(e: unknown): string {
  if (e instanceof BookPackError) return e.message;
  const m = e instanceof Error ? e.message : String(e);
  return /[א-ת]/.test(m) ? m : 'ההורדה נכשלה. בדקו את החיבור ונסו שוב';
}

interface Ctx {
  getLibrary: () => Library;
  refresh: () => Promise<void>;
}

async function runDownload(ctx: Ctx, ids: number[], o: DownloadOptions = {}): Promise<DownloadResult> {
  const lib = ctx.getLibrary();
  const store = useBookLibrary.getState();
  const index = store.index;
  if (!lib.onDemand || !lib.local) throw new Error('הורדת ספרים בודדים אינה זמינה עם הספרייה המותקנת במכשיר');
  if (!index) throw new Error('רשימת הספרים בענן עדיין לא נטענה. בדקו את החיבור ונסו שוב');
  const installed = lib.bookIndex.books;
  // Books another job is already fetching are waited for, not fetched twice.
  const waiting = ids.filter((id) => inflight.has(id) && !installed.has(id)).map((id) => inflight.get(id) as Promise<unknown>);
  const plan = planDownload(index, ids.filter((id) => !inflight.has(id)), { installed: o.replace ? { has: () => false } : installed });
  const result: DownloadResult = { done: [], failed: [], cancelled: false };
  if (plan.entries.length) {
    const jobId = `job-${++jobSeq}`;
    const titleOf = (e: BookEntry) => e.title;
    const job: DownloadJob = {
      id: jobId,
      label: o.label ?? (plan.entries.length === 1 ? `מוריד את ${titleOf(plan.entries[0])}` : `מוריד ${plan.entries.length} ספרים`),
      total: plan.entries.length,
      done: 0,
      failed: 0,
      bytes: 0,
      bytesTotal: plan.bytes,
      phase: 'download',
      cancelling: false,
      bulk: !!o.bulk,
    };
    store.startJob(job, plan.entries.map((e) => e.appBookId));
    const promise = transfer(ctx, index, plan, jobId, result).finally(() => {
      for (const e of plan.entries) inflight.delete(e.appBookId);
      cancelled.delete(jobId);
      useBookLibrary.getState().endJob(jobId);
    });
    for (const e of plan.entries) inflight.set(e.appBookId, promise);
    waiting.push(promise);
  }
  await Promise.all(waiting.map((p) => p.catch(() => undefined)));
  return result;
}

async function transfer(ctx: Ctx, index: BookIndex, plan: DownloadPlan, jobId: string, result: DownloadResult): Promise<void> {
  const lib = ctx.getLibrary();
  const local = lib.local!;
  const writer = toWriter(local);
  const covered = coveredByPackages(lib);
  const mapId = (id: number) => index.bySource.get(id)?.appBookId ?? null;
  const patch = (p: Partial<DownloadJob>) => useBookLibrary.getState().patchJob(jobId, p);
  const bigJob = plan.entries.length > 30;
  let sinceRefresh = 0;
  let lastRefresh = Date.now();
  try {
    const res = await downloadSlices({
      index,
      url: packUrlOf(booksIndexUrl(), index),
      io: rangeIo,
      ranges: plan.ranges,
      sleep: safeSleep,
      yieldFn: yieldTurn,
      isCancelled: () => cancelled.has(jobId),
      onProgress: (p) => patch({ bytes: p.bytes, done: p.done, failed: p.failed }),
      onSlice: async (entry, bytes) => {
        await importBookSlice(writer, decodeSlice(bytes, entry), entry, { mapId, covered, dbVersion: index.dbVersion });
        sinceRefresh++;
        // A long job shows its books as they arrive; a short one publishes once, at the end.
        if (bigJob && (sinceRefresh >= 25 || Date.now() - lastRefresh > 15000)) {
          sinceRefresh = 0;
          lastRefresh = Date.now();
          await ctx.refresh();
        }
      },
    });
    result.done = res.done;
    for (const f of res.failed) {
      const message = describeBookError(f.error);
      result.failed.push({ id: f.entry.appBookId, title: f.entry.title, message });
      useBookLibrary.getState().setBookFailed(f.entry.appBookId, message);
      console.warn(`book download failed: ${f.entry.title}`, f.error);
    }
  } catch (e) {
    if (isCancelled(e)) result.cancelled = true;
    else {
      const message = isStaleIndex(e) ? 'רשימת הספרים בענן התעדכנה: מרעננים, נסו שוב' : describeBookError(e);
      for (const entry of plan.entries) if (!result.done.includes(entry.appBookId)) useBookLibrary.getState().setBookFailed(entry.appBookId, message);
      if (isStaleIndex(e)) void loadBookIndex({ force: true });
      result.failed.push(...plan.entries.filter((x) => !result.done.includes(x.appBookId)).map((x) => ({ id: x.appBookId, title: x.title, message })));
    }
  }
  patch({ phase: 'finishing' });
  // Books that arrived before a cancel / failure are kept and published.
  await ctx.refresh();
}

export interface BookDownloads {
  /** Downloads the missing books of `ids` (already installed ones are skipped); resolves when they are readable. */
  download: (ids: number[], o?: DownloadOptions) => Promise<DownloadResult>;
  /** Stops a running job after its current request (books already written stay). */
  cancel: (jobId: string) => void;
  /** Removes downloaded books from the device. */
  remove: (ids: number[]) => Promise<void>;
  /** Re-downloads the installed books whose published slice changed (a new library version). */
  update: () => Promise<DownloadResult>;
  /** Books of the local library whose cloud copy changed. */
  outdated: () => Promise<BookEntry[]>;
}

/** The download API bound to the current library; stable across library refreshes. */
export function useBookDownloads(): BookDownloads {
  const lib = useLibrary();
  const controller = useLibraryController();
  const ref = useRef(lib);
  useEffect(() => {
    ref.current = lib;
  }, [lib]);
  const refresh = controller.refresh;
  return useMemo<BookDownloads>(() => {
    const ctx: Ctx = { getLibrary: () => ref.current, refresh };
    const outdated = async (): Promise<BookEntry[]> => {
      const l = ref.current;
      const index = useBookLibrary.getState().index;
      if (!l.local || !index) return [];
      return planUpdates(index, await listLocalBooks(toWriter(l.local)));
    };
    return {
      download: (ids, o) => runDownload(ctx, ids, o),
      cancel: (jobId) => {
        cancelled.add(jobId);
        useBookLibrary.getState().patchJob(jobId, { cancelling: true });
      },
      remove: async (ids) => {
        const l = ref.current;
        if (!l.local) return;
        const w = toWriter(l.local);
        for (const id of ids) await removeLocalBook(w, id);
        await refresh();
      },
      update: async () => runDownload(ctx, (await outdated()).map((e) => e.appBookId), { label: 'מעדכן ספרים', bulk: true, replace: true }),
      outdated,
    };
  }, [refresh]);
}

/**
 * "Download everything": the missing slices when few are missing, else the all-in-one archives (same ids, FTS prebuilt).
 * Returns what the caller should do; the archive route is the library manager's existing cloud flow.
 */
export function planDownloadAll(index: BookIndex, installed: { has(id: number): boolean }, archiveAvailable: boolean) {
  const plan = planDownload(index, index.books.map((b) => b.appBookId), { installed });
  return { plan, ...chooseDownloadAll({ missingBytes: plan.bytes, archiveAvailable }) };
}
