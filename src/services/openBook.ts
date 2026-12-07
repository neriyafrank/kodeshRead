/**
 * "Open a book" for every entry point (library tree, Quick Jump, history, daily study, links): a book that is on the device
 * opens at once; one that is not is downloaded from the cloud first (one Range request, SHA-256 verified), then opens.
 */
import { useCallback, useEffect, useRef } from 'react';

import { useAppNav } from '../lib/appNav';
import { notify } from '../lib/notify';
import { useLibrary } from '../db/LibraryContext';
import { useTabs } from '../state/tabsStore';
import { useBookDownloads } from './bookLibrary';

export interface OpenBookOptions {
  line?: number;
  highlight?: boolean;
  /** Stay where you are (no navigation to the reader): the caller shows the book itself. */
  noNavigate?: boolean;
  /** One part of the one-book Tur ("יורה דעה"): the tab reads only that part (shared/bookParts.js). */
  part?: string | null;
}

/** `open(bookId, title, opts)` -> true when the book was opened. A failed download tells the user why. */
export function useOpenBook() {
  const lib = useLibrary();
  const libRef = useRef(lib);
  useEffect(() => {
    libRef.current = lib;
  }, [lib]);
  const nav = useAppNav();
  const openInTab = useTabs((s) => s.openBook);
  const downloads = useBookDownloads();
  return useCallback(
    async (bookId: number, title: string, o: OpenBookOptions = {}): Promise<boolean> => {
      if (!libRef.current.bookIndex.books.has(bookId)) {
        let r;
        try {
          r = await downloads.download([bookId]);
        } catch (e) {
          notify('הספר לא ירד', e instanceof Error ? e.message : String(e));
          return false;
        }
        if (r.cancelled) return false;
        if (r.failed.length) {
          notify(`לא ניתן להוריד את ״${title}״`, r.failed[0].message);
          return false;
        }
        if (!libRef.current.bookIndex.books.has(bookId)) {
          notify('הספר לא ירד', 'הספר אינו זמין כרגע בספרייה בענן.');
          return false;
        }
      }
      openInTab({ bookId, bookTitle: title, part: o.part }, { line: o.line, highlight: o.highlight });
      if (!o.noNavigate) nav.open('/reader');
      return true;
    },
    [downloads, nav, openInTab],
  );
}
