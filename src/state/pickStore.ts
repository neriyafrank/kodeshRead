/**
 * Multi-select of the library tree (not persisted): the BASE books the user ticked (a ticked folder = all its books) and
 * how many commentaries to bring along. The selection bar turns it into a download plan (shared/bookPack.js).
 */
import { create } from 'zustand';

export type CommentaryLevel = 'none' | 'main' | 'all';

interface PickState {
  selecting: boolean;
  picked: Record<number, true>;
  level: CommentaryLevel;
  setSelecting: (on: boolean) => void;
  /** Ticks every id (or unticks them all when they were all ticked). */
  toggle: (ids: number[]) => void;
  setLevel: (level: CommentaryLevel) => void;
  clear: () => void;
}

export const usePick = create<PickState>()((set) => ({
  selecting: false,
  picked: {},
  level: 'main',
  setSelecting: (selecting) => set(selecting ? { selecting } : { selecting, picked: {} }),
  toggle: (ids) =>
    set((s) => {
      const picked = { ...s.picked };
      const all = ids.length > 0 && ids.every((id) => picked[id]);
      for (const id of ids) {
        if (all) delete picked[id];
        else picked[id] = true;
      }
      return { picked };
    }),
  setLevel: (level) => set({ level }),
  clear: () => set({ picked: {} }),
}));

// Web preview in development only: lets scripts/e2e-library.js read the selection.
if (typeof __DEV__ !== 'undefined' && __DEV__ && typeof document !== 'undefined') {
  (globalThis as { __kodeshreadPick?: typeof usePick }).__kodeshreadPick = usePick;
}
