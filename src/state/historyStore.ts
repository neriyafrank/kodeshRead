/** Persisted reading history (`היסטוריה`): recent sources, newest first. Model: shared/readingHistory.js. */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { recordSource, refineTop, remapHistory, removeEntry, sanitize } from '../../shared/readingHistory';

/** The installed library's books (quickJump bookIndex.books), set by LibraryContext on every publish. */
type BookLike = { id: number; title: string; categoryPath: string };
let currentBooks: Map<number, BookLike> | null = null;

export interface HistoryEntry {
  bookId: number;
  bookTitle: string;
  /** Folder path of the book when it was recorded: with the title, its identity across library builds (ids are not). */
  bookPath?: string | null;
  line: number;
  tocPath: string | null;
  ts: number;
}

interface HistoryState {
  entries: HistoryEntry[];
  record: (source: { bookId: number; bookTitle: string; line: number; tocPath?: string | null }) => void;
  refine: (bookId: number, line: number, tocPath: string | null) => void;
  remove: (bookId: number, line: number) => void;
  /** Drops every entry of a book (it is open again). */
  forget: (bookId: number) => void;
  clear: () => void;
  /** Re-points entries at the current library's ids (title + folder identity; shared/readingHistory.remapHistory). */
  remap: (books: Map<number, BookLike>) => void;
}

/**
 * Called by LibraryContext whenever a library is published (launch, install, update, import): stale ids in the history
 * are re-pointed at once, entries recorded from now on carry the book's folder path, and a history that hydrates later
 * (AsyncStorage) is remapped in `merge` with the same books.
 */
export function setHistoryBooks(books: Map<number, BookLike>) {
  currentBooks = books;
  useHistory.getState().remap(books);
}

export const useHistory = create<HistoryState>()(
  persist(
    (set) => ({
      entries: [],
      record: (source) =>
        set((s) => ({ entries: recordSource(s.entries, { ...source, bookPath: currentBooks?.get(source.bookId)?.categoryPath ?? null }) })),
      refine: (bookId, line, tocPath) =>
        set((s) => {
          const next = refineTop(s.entries, bookId, line, tocPath);
          return next === s.entries ? s : { entries: next };
        }),
      remove: (bookId, line) => set((s) => ({ entries: removeEntry(s.entries, bookId, line) })),
      forget: (bookId) =>
        set((s) => (s.entries.some((e) => e.bookId === bookId) ? { entries: s.entries.filter((e) => e.bookId !== bookId) } : s)),
      clear: () => set({ entries: [] }),
      remap: (books) =>
        set((s) => {
          const next = remapHistory(s.entries, books);
          return next === s.entries ? s : { entries: next };
        }),
    }),
    {
      name: 'kodeshread.history',
      storage: createJSONStorage(() => AsyncStorage),
      version: 1,
      partialize: ({ entries }) => ({ entries }),
      merge: (persisted, current) => {
        const entries = sanitize((persisted as { entries?: unknown })?.entries);
        return { ...current, entries: currentBooks ? remapHistory(entries, currentBooks) : entries };
      },
    },
  ),
);
