/**
 * Preset corpora (shared/corpora.js) resolved against the current library: book count per preset and
 * the `books` scope of a selection. Shared by Simple Search and Advanced Search, so both resolve
 * identical book ids. `ready` is false until the library catalog (commentary flags) has loaded.
 *
 * Responsiveness: the per-book preset membership is computed ONCE per catalog (`corpusIndex`, cached here) and in
 * slices after the first paint (`warmCorpora`, scheduled by the catalog load), never in the Search screen's first
 * render: opening Search used to classify every book of the library synchronously before the screen could paint.
 */
import { useCallback, useEffect, useState } from 'react';

import type { SearchScope } from '../../shared/search';
import { runAfterRender } from '../lib/perf';
import { builtCorpora, corporaNow, warmCorpora } from '../services/corpusIndexCache';
import { useLibraryCatalog } from './useLibraryCatalog';

export function useCorpora() {
  const catalog = useLibraryCatalog();
  const [, setTick] = useState(0);
  const index = catalog ? builtCorpora(catalog) : null;
  useEffect(() => {
    if (!catalog || builtCorpora(catalog)) return;
    let alive = true;
    // After this screen painted (Search opens at once), then in slices.
    runAfterRender(() => {
      void warmCorpora(catalog).then(() => alive && setTick((n) => n + 1), (e) => console.warn('corpus presets failed', e));
    });
    return () => {
      alive = false;
    };
  }, [catalog]);
  const scopeFor = useCallback(
    (ids: string[]): SearchScope => {
      if (!catalog) return { kind: 'all' };
      // A preset tapped before the background build finished resolves directly (and the index is kept).
      return corporaNow(catalog).scope(ids);
    },
    [catalog],
  );
  return { ready: !!catalog, counts: index ? index.counts : null, scopeFor };
}
