/**
 * The canonical library catalog (shared/libraryCatalog.js) for the current library generation, shared by the Library
 * screen and the Search Scope Picker.
 *
 * Cold start: the catalog is restored from its persisted snapshot (shared/catalogCache.js; key = installed stages +
 * cheap per-source statistics), which takes a few milliseconds. Only a changed library (first launch, a new core, an
 * expansion install, an import) pays for pairing the whole library and building the trees (seconds of pure JS on
 * Hermes; it yields to the UI thread every few hundred books), and the result is stored for the next launch AFTER
 * the first paint, so storing never competes with the first render.
 */
import { useEffect, useMemo, useState } from 'react';

import { catalogDataFromIndex, type BookIndex } from '../../shared/bookPack';
import { loadCatalogCached } from '../../shared/catalogCache';
import { warmFilterKeys, type LibraryCatalog } from '../../shared/libraryCatalog';
import { openTimings, perfLog, runAfterRender, sinceStart } from '../lib/perf';
import { catalogStore } from '../services/catalogCache';
import { warmCorpora } from '../services/corpusIndexCache';
import { useBookLibrary } from '../state/bookLibraryStore';
import { USER_ID_BASE } from '../../shared/sources';
import { useLibrary, type Library } from './LibraryContext';

let last: { generation: number; adapter: unknown; remoteKey: string; promise: Promise<LibraryCatalog> } | null = null;
/** Whole-library catalog of the cloud book index: stays valid across library refreshes (a downloaded book changes nothing in the tree). */
let lastRemote: { key: string; promise: Promise<LibraryCatalog> } | null = null;
const remoteRows = new WeakMap<BookIndex, ReturnType<typeof catalogDataFromIndex>>();

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Installed library versions: part of the cache key (a core -> core + extended install is a different catalog). */
export const stagesOf = (lib: Pick<Library, 'core' | 'extended'>): string => `core=${lib.core?.info.version ?? '-'}|extended=${lib.extended?.info.version ?? '-'}`;

/**
 * `remote` = the cloud book index: the catalog then describes EVERY book of the cloud library (installed or not) plus the
 * personal books; `userSig` changes when personal books are added / removed.
 */
export function loadLibraryCatalog(adapter: Parameters<typeof loadCatalogCached>[0], generation: number, stages = '', remote: BookIndex | null = null, userSig = ''): Promise<LibraryCatalog> {
  const remoteKey = remote ? `${remote.dbVersion}:${remote.books.length}:${userSig}` : '';
  if (remote && lastRemote && lastRemote.key === remoteKey) return lastRemote.promise;
  if (!remote && last && last.generation === generation && last.adapter === adapter && last.remoteKey === remoteKey) return last.promise;
  // The index rows (every cloud book) are built only on a snapshot miss: a cache hit restores the tree without them.
  const rowsOf = (index: BookIndex) => {
    let rows = remoteRows.get(index);
    if (!rows) {
      rows = catalogDataFromIndex(index);
      remoteRows.set(index, rows);
    }
    return rows;
  };
  const promise = loadCatalogCached(adapter, {
    stages,
    store: catalogStore,
    pause,
    schedule: runAfterRender,
    remote: remote ? { key: `${remote.dbVersion}:${remote.books.length}`, data: () => rowsOf(remote) } : null,
    onTiming: (t) =>
      perfLog('library-load', {
        dbOpen: openTimings.dbOpen,
        bookIndex: openTimings.bookIndex,
        key: t.keyMs,
        cacheRead: t.readMs,
        query: t.queryMs,
        buildTree: t.buildMs,
        total: t.totalMs,
        cache: t.cache,
        sinceStart: sinceStart(),
      }),
  });
  if (remote) lastRemote = { key: remoteKey, promise };
  else last = { generation, adapter, remoteKey, promise };
  // After the first paint: pre-compute the live-filter keys in small slices, so the first keystroke in the library /
  // scope filter is as fast as the next ones (once per catalog).
  promise.then(
    (catalog) =>
      runAfterRender(() => {
        // Then the Search presets' per-book membership (Search opens with finished counts / scopes).
        void warmFilterKeys(catalog, pause)
          .catch(() => undefined)
          .then(() => warmCorpora(catalog))
          .catch(() => undefined);
      }),
    () => undefined,
  );
  // A failed build must not stick: the next caller retries.
  promise.catch(() => {
    if (last?.promise === promise) last = null;
    if (lastRemote?.promise === promise) lastRemote = null;
  });
  return promise;
}

export function useLibraryCatalog(enabled = true): LibraryCatalog | null {
  const lib = useLibrary();
  const { adapter, generation } = lib;
  const stages = stagesOf(lib);
  // With on-demand books the tree is the WHOLE cloud library (from the index); until the index is there (first launch,
  // offline, or a library built on the device) it is the installed books, as before.
  const index = useBookLibrary((x) => x.index);
  const remote = lib.onDemand ? index : null;
  const userSig = useMemo(() => {
    let n = 0;
    let sum = 0;
    for (const id of lib.bookIndex.books.keys()) if (id >= USER_ID_BASE) {
        n++;
        sum += id;
      }
    return `${n}:${sum}`;
  }, [lib.bookIndex]);
  const [state, setState] = useState<{ key: string; catalog: LibraryCatalog } | null>(null);
  // The installed-books catalog depends on the generation; the cloud one only on the index and the personal books.
  const key = remote ? `r:${remote.dbVersion}:${remote.books.length}:${userSig}` : `g:${generation}:${stages}`;
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    loadLibraryCatalog(adapter, generation, stages, remote, userSig).then(
      (catalog) => alive && setState({ key, catalog }),
      (e) => console.warn('library catalog failed', e),
    );
    return () => {
      alive = false;
    };
  }, [adapter, generation, enabled, stages, remote, userSig, key]);
  return state && state.key === key ? state.catalog : null;
}
