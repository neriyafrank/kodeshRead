/**
 * Which books are on the device and which are one tap from download: the installed set comes from the library
 * (every database), the downloadable one from the cloud book index. Only meaningful while on-demand books work.
 */
import { useMemo } from 'react';

import { useLibrary } from '../db/LibraryContext';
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
}

export function useBookAvailability(): BookAvailability {
  const lib = useLibrary();
  const index = useBookLibrary((s) => s.index);
  const busy = useBookLibrary((s) => s.busy);
  const failed = useBookLibrary((s) => s.failed);
  const enabled = lib.onDemand && !!index;
  return useMemo<BookAvailability>(() => {
    const has = (id: number) => lib.bookIndex.books.has(id);
    return {
      enabled,
      installed: (id) => has(id) || !index || !index.byApp.has(id),
      size: (id) => (index && !has(id) ? (index.byApp.get(id)?.length ?? null) : null),
      busy: (id) => busy[id] != null,
      failure: (id) => failed[id] ?? null,
      downloadable: (id) => !!index && !has(id) && index.byApp.has(id),
    };
  }, [lib.bookIndex, index, busy, failed, enabled]);
}
