/**
 * Commentary drawer preferences.
 *  - pinned: favorite commentators (⭐), by normalized commentator key (shared/commentaryRank.js
 *    commentatorKey; canonical for core commentators, so a ⭐ on רש"י holds in every book).
 *    Persisted; pin order = display order at the top of the drawer.
 *  - expanded: commentators the user opened / closed by hand this session. They override the
 *    smart default (favorites + top 3 primary) as the drawer moves between verses. Not persisted.
 *  - selection: commentator keys picked in the chip bar (empty = הכל). Sticky while moving between
 *    verses of the SAME book (shared/commentaryRank.js nextSelection()); `selectionBookId` is the book it was
 *    picked in: on another book only the keys that exist there are kept, none = הכל (scopeSelection, applied by
 *    the drawer through `rescope`). Not persisted.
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
  togglePinned: (key: string) => void;
  setExpanded: (patch: Record<string, boolean>) => void;
  /** Chip gesture on commentator `key` in book `bookId` (see nextSelection). */
  selectChip: (key: string, gesture: 'tap' | 'longpress', bookId: number) => void;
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
      togglePinned: (key) =>
        set((s) => ({ pinned: s.pinned.includes(key) ? s.pinned.filter((k) => k !== key) : [...s.pinned, key] })),
      setExpanded: (patch) => set((s) => ({ expanded: { ...s.expanded, ...patch } })),
      selectChip: (key, gesture, bookId) =>
        set((s) => {
          // A chip of another book than the selection's: start from that book's (already scoped) selection.
          const base = s.selectionBookId === bookId ? s.selection : [];
          return { selection: nextSelection(base, key, gesture), selectionBookId: bookId };
        }),
      clearSelection: () => set({ selection: [] }),
      rescope: (bookId, selection) => set({ selection, selectionBookId: bookId }),
    }),
    {
      name: 'kodeshread.commentary',
      storage: createJSONStorage(() => AsyncStorage),
      version: 1,
      partialize: ({ pinned }) => ({ pinned }),
    },
  ),
);
