/**
 * The preset-corpus index of each library catalog (shared/corpora.js corpusIndex): built once per catalog, in slices
 * after the first paint (`warmCorpora`, scheduled by the catalog load in src/db/useLibraryCatalog.ts), so Simple /
 * Advanced Search read finished counts and scopes. A new catalog (install, import, removal) is a new key.
 */
import { corpusIndex, corpusIndexAsync, type CorpusIndex } from '../../shared/corpora';
import type { LibraryCatalog } from '../../shared/libraryCatalog';

const built = new WeakMap<LibraryCatalog, CorpusIndex>();
const building = new WeakMap<LibraryCatalog, Promise<CorpusIndex>>();
const pause = () => new Promise<void>((r) => setTimeout(r, 0));
const optsOf = (catalog: LibraryCatalog) => ({ isCommentary: catalog.isCommentary });

export const builtCorpora = (catalog: LibraryCatalog): CorpusIndex | null => built.get(catalog) ?? null;

/** The index now (built synchronously on a miss: only for a preset tapped before the background build finished). */
export function corporaNow(catalog: LibraryCatalog): CorpusIndex {
  let idx = built.get(catalog);
  if (!idx) {
    idx = corpusIndex(catalog.bookInfos, optsOf(catalog));
    built.set(catalog, idx);
  }
  return idx;
}

/** Builds the catalog's preset index cooperatively (shared by every caller; idempotent). */
export function warmCorpora(catalog: LibraryCatalog): Promise<CorpusIndex> {
  const have = built.get(catalog);
  if (have) return Promise.resolve(have);
  let p = building.get(catalog);
  if (!p) {
    p = corpusIndexAsync(catalog.bookInfos, optsOf(catalog), pause).then((idx) => {
      // A synchronous build may have finished first: keep that one (same content).
      if (!built.has(catalog)) built.set(catalog, idx);
      return built.get(catalog)!;
    });
    building.set(catalog, p);
  }
  return p;
}
