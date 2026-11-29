/** Persisted reading history (`היסטוריה`): recent sources, newest first. Model: shared/readingHistory.js. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { recordSource, refineTop, sanitize } from '../../shared/readingHistory';

export interface HistoryEntry {
  bookId: number;
  bookTitle: string;
  line: number;
  tocPath: string | null;
  ts: number;
}

interface HistoryState {
  entries: HistoryEntry[];
  record: (source: { bookId: number; bookTitle: string; line: number; tocPath?: string | null }) => void;
  refine: (bookId: number, line: number, tocPath: string | null) => void;
  clear: () => void;
}

export const useHistory = create<HistoryState>()(
  persist(
    (set) => ({
      entries: [],
      record: (source) => set((s) => ({ entries: recordSource(s.entries, source) })),
      refine: (bookId, line, tocPath) =>
        set((s) => {
          const next = refineTop(s.entries, bookId, line, tocPath);
          return next === s.entries ? s : { entries: next };
        }),
      clear: () => set({ entries: [] }),
    }),
    {
      name: 'kodeshread.history',
      storage: createJSONStorage(() => AsyncStorage),
      version: 1,
      partialize: ({ entries }) => ({ entries }),
      merge: (persisted, current) => ({ ...current, entries: sanitize((persisted as { entries?: unknown })?.entries) }),
    },
  ),
);
