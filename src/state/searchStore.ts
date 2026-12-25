/**
 * Full-text search sessions (persisted so each screen reopens where the user left it):
 *  - Simple Search ("חיפוש רגיל"): one query + scope, literal matching only;
 *  - Advanced Search ("חיפוש מתקדם"): one query field (inline operators), linguistic toggles, proximity and
 *    corpus chips (defaults: shared/hebrewSearch.js ADVANCED_DEFAULTS);
 * plus a short recent-queries list shared by both.
 * The last query is kept for a while only (shared/searchExpiry.js QUERY_TTL_MS): it is cleared when the app opens or
 * comes back to the foreground after that long without a change.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { createDeferredStorage } from '../../shared/deferredStorage';
import { ADVANCED_DEFAULTS, type ProximityMode } from '../../shared/hebrewSearch';
import { expireQueryPatch } from '../../shared/searchExpiry';
import type { SearchScope } from '../../shared/search';

const MAX_RECENT = 8;

export interface AdvancedFields {
  /** מילות החיפוש / ביטוי (inline operators: a|b, -word, word*, "exact"). */
  query: string;
}

export interface LinguisticOptions {
  prefixesAndSuffixes: boolean;
  pleneDefective: boolean;
  acronyms: boolean;
}

export interface ProximityOptions {
  mode: ProximityMode;
  distance: number;
  ordered: boolean;
}

/** 'all' | 'book' (the open book) | corpus ids (shared/corpora.js CORPORA), several allowed. */
export type CorpusSelection = string[];

export interface AdvancedState {
  fields: AdvancedFields;
  options: LinguisticOptions;
  proximity: ProximityOptions;
  corpora: CorpusSelection;
}

export const EMPTY_FIELDS: AdvancedFields = { query: '' };

export function advancedDefaults(): AdvancedState {
  return {
    fields: { ...EMPTY_FIELDS },
    options: {
      prefixesAndSuffixes: ADVANCED_DEFAULTS.prefixesAndSuffixes,
      pleneDefective: ADVANCED_DEFAULTS.pleneDefective,
      acronyms: ADVANCED_DEFAULTS.acronyms,
    },
    proximity: { ...ADVANCED_DEFAULTS.proximity },
    corpora: ['all'],
  };
}

interface SearchState {
  query: string;
  /** When the query (Simple or Advanced) last changed, ms since the epoch; 0 = never. */
  queryAt: number;
  scope: SearchScope;
  recent: string[];
  advanced: AdvancedState;
  setQuery: (q: string) => void;
  setScope: (scope: SearchScope) => void;
  setAdvanced: (patch: Partial<AdvancedState>) => void;
  resetAdvanced: () => void;
  remember: (q: string) => void;
  clearRecent: () => void;
}

/** Coalesced writes (shared/deferredStorage.js): one stringify + write per pause in typing, not per key press. */
const searchStorage = createDeferredStorage<Pick<SearchState, 'query' | 'queryAt' | 'scope' | 'recent' | 'advanced'>>(AsyncStorage, { delayMs: 300, onError: (e) => console.warn('search state not saved', e) });
AppState.addEventListener('change', (st) => {
  if (st !== 'active') void searchStorage.flush();
  else expireQuery();
});

/** Clears a query that has not changed for QUERY_TTL_MS (on start and whenever the app comes back to the foreground). */
function expireQuery(): void {
  const patch = expireQueryPatch(useSearch.getState(), Date.now());
  if (patch) useSearch.setState(patch);
}

export const useSearch = create<SearchState>()(
  persist(
    (set) => ({
      query: '',
      queryAt: 0,
      scope: { kind: 'all' },
      recent: [],
      advanced: advancedDefaults(),
      setQuery: (query) => set((s) => (query === s.query ? s : { query, queryAt: Date.now() })),
      setScope: (scope) => set({ scope }),
      setAdvanced: (patch) =>
        set((s) => {
          const advanced = { ...s.advanced, ...patch };
          return advanced.fields.query !== s.advanced.fields.query ? { advanced, queryAt: Date.now() } : { advanced };
        }),
      resetAdvanced: () => set({ advanced: advancedDefaults() }),
      remember: (q) =>
        set((s) => {
          const t = q.trim();
          if (!t) return s;
          return { recent: [t, ...s.recent.filter((r) => r !== t)].slice(0, MAX_RECENT) };
        }),
      clearRecent: () => set({ recent: [] }),
    }),
    {
      name: 'kodeshread.search',
      // The query changes per keystroke: written once typing pauses (and when the app leaves the foreground).
      storage: searchStorage,
      version: 2,
      // v1 had a "חיפוש מורחב" toggle on the main screen (dropped).
      migrate: (persisted) => {
        const p = (persisted || {}) as Partial<SearchState> & { smart?: boolean };
        return { query: p.query ?? '', queryAt: 0, scope: p.scope ?? { kind: 'all' }, recent: p.recent ?? [], advanced: advancedDefaults() } as unknown as SearchState;
      },
      merge: (persisted, current) => {
        const p = (persisted || {}) as Partial<SearchState>;
        const d = advancedDefaults();
        const a = p.advanced;
        const merged: SearchState = {
          ...current,
          ...p,
          advanced: a
            ? { fields: { query: legacyQuery(a.fields as unknown as Record<string, string> | undefined) }, options: { prefixesAndSuffixes: a.options?.prefixesAndSuffixes ?? d.options.prefixesAndSuffixes, pleneDefective: a.options?.pleneDefective ?? d.options.pleneDefective, acronyms: a.options?.acronyms ?? d.options.acronyms }, proximity: { ...d.proximity, ...a.proximity }, corpora: Array.isArray(a.corpora) && a.corpora.length ? a.corpora : d.corpora }
            : d,
        };
        // A query left from days ago is not restored (shared/searchExpiry.js).
        return { ...merged, ...(expireQueryPatch(merged, Date.now()) || {}) };
      },
      partialize: ({ query, queryAt, scope, recent, advanced }) => ({ query, queryAt, scope, recent, advanced }),
    },
  ),
);

/**
 * The single query of a persisted form. Older versions had two more fields: "אחת מהמילים" (-> `a|b`) and
 * "ללא המילים" (-> `-word`); they are folded into the main query so a saved search keeps its meaning.
 */
function legacyQuery(f: Record<string, string> | undefined): string {
  if (!f) return '';
  const words = (t: string | undefined) => String(t ?? '').split(/[\s,|]+/).filter(Boolean);
  const any = words(f.anyOf);
  const not = words(f.exclude).map((w) => (w.startsWith('-') ? w : '-' + w));
  return [String(f.query ?? '').trim(), any.length ? any.join('|') : '', ...not].filter(Boolean).join(' ');
}

export function scopeLabel(scope: SearchScope): string {
  if (scope.kind === 'category' || scope.kind === 'books') return scope.name;
  if (scope.kind === 'book') return scope.title;
  return 'כל הספרייה';
}
