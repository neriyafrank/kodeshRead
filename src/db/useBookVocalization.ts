/**
 * { hasNikud, hasTaamim } of a book, from its RAW lines (never the stripped display text), so the reader shows the
 * ניקוד / טעמים toggles only where the marks exist. The chunked scan (shared/vocalization.js `scanBookVocalizationSql`:
 * EXISTS + GLOB probes inside SQLite, no line text crosses into JS) starts after the reader's first frame, exits as
 * soon as both are found and is cached per library generation + book (shared/queryCache.js), so switching tabs or
 * re-opening a book is instant. Flags found early show up immediately; `known` turns true once the scan settled.
 */
import { useEffect, useState } from 'react';

import { createQueryCache } from '../../shared/queryCache';
import { runAfterRender } from '../lib/perf';
import { scanBookVocalizationSql, type Vocalization } from '../lib/vocalization';
import { useLibrary } from './LibraryContext';

const cache = createQueryCache<Vocalization>({ maxEntries: 64 });
const NONE: Vocalization & { known: boolean } = { hasNikud: false, hasTaamim: false, known: false };

export function useBookVocalization(bookId: number | null | undefined, enabled = true): Vocalization & { known: boolean } {
  const { adapter, bookIndex } = useLibrary();
  const [state, setState] = useState(NONE);

  useEffect(() => {
    if (bookId == null || !enabled) {
      setState(NONE);
      return;
    }
    const key = String(bookId);
    const hit = cache.peek(adapter, key);
    if (hit) {
      setState({ ...hit, known: true });
      return;
    }
    setState(NONE);
    let cancelled = false;
    // After the reader's first frame: its window query goes to the connection first.
    runAfterRender(() => {
      if (cancelled) return;
      cache
        .get(adapter, key, () =>
          scanBookVocalizationSql(adapter, bookId, {
            totalLines: bookIndex.books.get(bookId)?.totalLines,
            onFound: (partial) => !cancelled && setState({ ...partial, known: false }),
            yieldFn: () => new Promise<void>((r) => setTimeout(r, 0)),
          }),
        )
        .then(
          (v) => !cancelled && setState({ ...v, known: true }),
          () => !cancelled && setState({ hasNikud: true, hasTaamim: true, known: true }), // scan failed: fail open, keep the toggles
        );
    });
    return () => {
      cancelled = true;
    };
  }, [adapter, bookId, enabled, bookIndex]);

  return state;
}
