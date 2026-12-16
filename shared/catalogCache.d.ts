import type { LibraryCatalog } from './libraryCatalog';
import type { LibraryDb } from './sources';

export interface CatalogStore {
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
}

export interface CatalogTiming {
  cache: 'hit' | 'miss' | 'off';
  keyMs: number;
  readMs: number;
  queryMs: number;
  buildMs: number;
  totalMs: number;
}

export const CACHE_FORMAT: number;
export function sourceStats(db: LibraryDb): Promise<string[]>;
export function catalogCacheKey(db: LibraryDb, stages?: string, remote?: { key: string } | null): Promise<string>;
export function mergeRemoteData<C, B>(remote: { categories: C[]; books: B[] }, personal: { categories: C[]; books: B[] }): { categories: C[]; books: B[] };
export function personalOnly(db: LibraryDb): LibraryDb;
export function readCatalogCache(store: CatalogStore, key: string): Promise<LibraryCatalog | null>;
export function writeCatalogCache(store: CatalogStore, key: string, catalog: LibraryCatalog): Promise<void>;
export function loadCatalogCached(
  db: LibraryDb,
  opts?: { stages?: string; store?: CatalogStore | null; pause?: () => Promise<void>; now?: () => number; onTiming?: (t: CatalogTiming) => void; schedule?: (fn: () => void) => void;
    /** The whole library comes from the cloud book index (shared/bookPack.js catalogDataFromIndex); `key` = its version. */
    /** `data` may be a function: it is called only on a cache miss (the index rows are not built for a hit). */
    remote?: { key: string; data: { categories: unknown[]; books: unknown[] } | (() => { categories: unknown[]; books: unknown[] }) } | null;
  },
): Promise<LibraryCatalog>;
