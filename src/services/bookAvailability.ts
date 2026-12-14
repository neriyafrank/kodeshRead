/**
 * Which books are on the device and which are one tap from download: the installed set comes from the library
 * (every database), the downloadable one from the cloud book index. Only meaningful while on-demand books work.
 */
import { useMemo } from 'react';

import { useLibrary } from '../db/LibraryContext';
import { allBooksInstalled } from '../../shared/bookPack';
import { libraryNotice } from '../../shared/homeLayout';
import { useLibraryJobs } from '../state/libraryJobs';
import { useBookLibrary } from '../state/bookLibraryStore';

export interface BookAvailability {
  /** On-demand downloads work and the cloud index is loaded: rows may show "not installed" markers. */
  enabled: boolean;
  /** Is the book readable now (any database)? Books unknown to the index count as installed (personal books). */
  installed: (bookId: number) => boolean;
  /** Compressed download size of a book that is not installed (null when unknown). */
  size: (bookId: number) => number | null;
  /** Being downloaded right now. */
  busy: (bookId: number) => boolean;
  /** Last failure message of a download (null = none). */
  failure: (bookId: number) => string | null;
  /** The book is in the cloud index (can be downloaded). */
  downloadable: (bookId: number) => boolean;
  /** Every book of the cloud index is on the device: download buttons (Home toolbar, manager) are hidden. */
  allInstalled: boolean;
}

export function useBookAvailability(): BookAvailability {
  const lib = useLibrary();
  const index = useBookLibrary((s) => s.index);
  const busy = useBookLibrary((s) => s.busy);
  const failed = useBookLibrary((s) => s.failed);
  const enabled = lib.onDemand && !!index;
  // One pass over the index per library generation / index load (not per render).
  const allInstalled = useMemo(() => enabled && allBooksInstalled(index, lib.bookIndex.books), [enabled, index, lib.bookIndex]);
  return useMemo<BookAvailability>(() => {
    const has = (id: number) => lib.bookIndex.books.has(id);
    return {
      enabled,
      installed: (id) => has(id) || !index || !index.byApp.has(id),
      size: (id) => (index && !has(id) ? (index.byApp.get(id)?.length ?? null) : null),
      busy: (id) => busy[id] != null,
      failure: (id) => failed[id] ?? null,
      downloadable: (id) => !!index && !has(id) && index.byApp.has(id),
      allInstalled,
    };
  }, [lib.bookIndex, index, busy, failed, enabled, allInstalled]);
}

/**
 * The "why can I browse / search although the library is not here" clarification (shared/homeLayout.js `libraryNotice`):
 * installed cloud books are counted once per library generation / index load.
 */
export function useLibraryNotice(screen: 'home' | 'search') {
  const lib = useLibrary();
  const index = useBookLibrary((s) => s.index);
  const bulk = useBookLibrary((s) => Object.values(s.jobs).some((j) => j.bulk));
  const packageDownload = useLibraryJobs((s) => s.job?.kind === 'download');
  const installed = useMemo(() => {
    if (!index) return 0;
    let n = 0;
    for (const id of index.byApp.keys()) if (lib.bookIndex.books.has(id)) n++;
    return n;
  }, [index, lib.bookIndex]);
  return useMemo(
    () => libraryNotice({ onDemand: lib.onDemand, indexReady: !!index, installed, total: index ? index.byApp.size : 0, downloading: packageDownload || bulk, screen }),
    [lib.onDemand, index, installed, packageDownload, bulk, screen],
  );
}
