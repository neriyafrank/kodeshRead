/**
 * Texts of streamed search results (shared/resultText.js): one loader per library generation, so an install /
 * import never serves a paragraph of the previous library. Result cards use useResultText().
 */
import { useEffect, useState } from 'react';

import { createResultTextLoader, type ResultTextLoader, type ResultTextRow } from '../../shared/resultText';
import type { LibraryRouter } from '../../shared/sources';
import { useLibrary } from '../db/LibraryContext';

let owner: LibraryRouter | null = null;
let ownerGeneration = -1;
let loader: ResultTextLoader | null = null;

function loaderFor(adapter: LibraryRouter, generation: number): ResultTextLoader {
  if (!loader || owner !== adapter || ownerGeneration !== generation) {
    owner = adapter;
    ownerGeneration = generation;
    loader = createResultTextLoader(adapter);
  }
  return loader;
}

/** The row's display text: at once when the row carries it / it is cached, else after the next batched read (undefined until then). */
export function useResultText(row: ResultTextRow): string | undefined {
  const { adapter, generation } = useLibrary();
  const l = loaderFor(adapter, generation);
  const known = l.peek(row);
  const [loaded, setLoaded] = useState<{ id: number; text: string } | null>(null);
  useEffect(() => {
    if (l.peek(row) !== undefined) return;
    let live = true;
    l.load(row).then(
      (text) => live && setLoaded({ id: row.id, text }),
      () => live && setLoaded({ id: row.id, text: '' }),
    );
    return () => {
      live = false;
    };
    // A recycled card (FlashList) gets a new row id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [l, row.id, row.book_id, row.display_text]);
  if (known !== undefined) return known;
  return loaded && loaded.id === row.id ? loaded.text : undefined;
}
