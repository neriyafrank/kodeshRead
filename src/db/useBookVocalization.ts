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

type Scan = { owner: unknown; key: string; value: Vocalization & { known: boolean } };

export function useBookVocalization(bookId: number | null | undefined, enabled = true): Vocalization & { known: boolean } {
  const { adapter, bookIndex } = useLibrary();
  // The scan's answer is kept WITH the book + library it belongs to and derived at render: no synchronous setState in
  // the effect (a cached book or "no book" needs no state at all), and another book's late answer is never shown.
  const [scan, setScan] = useState<Scan | null>(null);
  const key = bookId == null || !enabled ? null : String(bookId);

  useEffect(() => {
    if (key == null || bookId == null || cache.peek(adapter, key)) return;
    let cancelled = false;
    const put = (value: Vocalization & { known: boolean }) => !cancelled && setScan({ owner: adapter, key, value });
    // After the reader's first frame: its window query goes to the connection first.
    runAfterRender(() => {
      if (cancelled) return;
      cache
        .get(adapter, key, () =>
          scanBookVocalizationSql(adapter, bookId, {
            totalLines: bookIndex.books.get(bookId)?.totalLines,
            onFound: (partial) => put({ ...partial, known: false }),
            yieldFn: () => new Promise<void>((r) => setTimeout(r, 0)),
          }),
        )
        .then(
          (v) => put({ ...v, known: true }),
          () => put({ hasNikud: true, hasTaamim: true, known: true }), // scan failed: fail open, keep the toggles
        );
    });
    return () => {
      cancelled = true;
    };
  }, [adapter, bookId, key, bookIndex]);

  if (key == null) return NONE;
  const hit = cache.peek(adapter, key);
  if (hit) return { ...hit, known: true };
  return scan && scan.owner === adapter && scan.key === key ? scan.value : NONE;
}
