/**
 * Commentary drawer preferences.
 *  - pinned: favorite commentators (⭐), by normalized commentator key (shared/commentaryRank.js
 *    commentatorKey; canonical for core commentators, so a ⭐ on רש"י holds in every book).
 *    Persisted; pin order = display order at the top of the drawer.
 *  - expanded: commentators the user opened / closed by hand this session. They override the
 *    smart default (favorites + top 3 primary) as the drawer moves between verses. Not persisted.
 *  - selection: commentator keys picked in the drawer's commentator dropdown (empty = הכל; a name tap = only that
 *    one, a checkbox tap = in / out of the set, shared/commentaryRank.js nextSelection()). Sticky while moving between
 *    verses of the SAME book; `selectionBookId` is the book it was
 *    picked in: on another book only the keys that exist there are kept, none = הכל (scopeSelection, applied by
 *    the drawer through `rescope`). Not persisted.
 * Quoting commentary (shared/quotingCommentary.js) is always shown in the drawer: the old persisted `showQuoting` switch is
 * gone (version 2 drops it from stored state).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { nextSelection } from '../../shared/commentaryRank';

interface CommentaryPrefsState {
  pinned: string[];
  expanded: Record<string, boolean>;
  selection: string[];
  /** Book the selection was picked in (null = none yet). */
  selectionBookId: number | null;
  /** Display names of picked commentators (the dropdown trigger names a selection absent from the shown paragraph). */
  names: Record<string, string>;
  togglePinned: (key: string) => void;
  setExpanded: (patch: Record<string, boolean>) => void;
  /** Dropdown gesture on commentator `key` in book `bookId`: `only` (its name) / `toggle` (its checkbox), see nextSelection. */
  selectCommentator: (key: string, gesture: 'only' | 'toggle', bookId: number, name?: string) => void;
  /** הכל: back to every commentator. */
  clearSelection: () => void;
  /** The drawer moved to another book: the selection scoped to it (shared/commentaryRank.js scopeSelection). */
  rescope: (bookId: number, selection: string[]) => void;
}

export const useCommentaryPrefs = create<CommentaryPrefsState>()(
  persist(
    (set) => ({
      pinned: [],
      expanded: {},
      selection: [],
      selectionBookId: null,
      names: {},
      togglePinned: (key) =>
        set((s) => ({ pinned: s.pinned.includes(key) ? s.pinned.filter((k) => k !== key) : [...s.pinned, key] })),
      setExpanded: (patch) => set((s) => ({ expanded: { ...s.expanded, ...patch } })),
      selectCommentator: (key, gesture, bookId, name) =>
        set((s) => {
          // A pick in another book than the selection's: start from that book's (already scoped) selection.
          const base = s.selectionBookId === bookId ? s.selection : [];
          return { selection: nextSelection(base, key, gesture), selectionBookId: bookId, names: name ? { ...s.names, [key]: name } : s.names };
        }),
      clearSelection: () => set({ selection: [] }),
      rescope: (bookId, selection) => set({ selection, selectionBookId: bookId }),
    }),
    {
      name: 'kodeshread.commentary',
      storage: createJSONStorage(() => AsyncStorage),
      version: 2,
      partialize: ({ pinned }) => ({ pinned }),
      // v1 also stored `showQuoting` (the retired show / hide switch): only the pins carry over.
      migrate: (persisted) => {
        const pinned = (persisted as { pinned?: unknown } | null)?.pinned;
        return { pinned: Array.isArray(pinned) ? pinned.filter((k): k is string => typeof k === 'string') : [] } as Partial<CommentaryPrefsState>;
      },
    },
  ),
);
