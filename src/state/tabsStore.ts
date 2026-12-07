/**
 * Multi-tab reading workspace. Each tab remembers its book and exact reading
 * position ({ tabId, bookId, bookTitle, currentLineIndex, tocPath } plus the pixel
 * offset into that line), persisted to AsyncStorage.
 *
 * Jump requests (Quick Jump, TOC taps, daily study, search results, re-opening a book) are transient and not
 * persisted: the FOCUSED BookReader of the tab consumes them. Each carries a fresh nonce and presets the tab's saved
 * line to the target (shared/readerJump.js openBookState / requestJumpState).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { openBookState, requestJumpState } from '../../shared/readerJump';
import { useHistory } from './historyStore';
import { partForOpen, partStart } from '../services/bookParts';

export interface ReaderTab {
  tabId: string;
  bookId: number;
  bookTitle: string;
  currentLineIndex: number;
  tocPath: string | null;
  /** Pixels the top visible paragraph is scrolled past the viewport top (exact restore). */
  lineOffset: number;
  /** Last time the tab was opened or activated (ms), for "recent first" ordering. */
  lastUsed?: number;
  /**
   * One part of the one-book Tur ("יורה דעה", shared/bookParts.js): the tab reads only that part (window + TOC) and is
   * shown as "טור יורה דעה". null / missing = the whole book. `bookTitle` stays the book's real title.
   */
  part?: string | null;
}

export interface JumpRequest {
  tabId: string;
  line: number;
  highlight: boolean;
  /** Normalized search terms to flash inside the target paragraph (search results). */
  terms?: string[];
  /** Highlight every line up to this one (a commentary block / verse unit). */
  highlightEnd?: number;
  nonce: number;
}

/** Studying with many sources open is normal: the oldest inactive tab is dropped beyond this. */
export const MAX_TABS = 40;

interface TabsState {
  tabs: ReaderTab[];
  activeTabId: string | null;
  pendingJump: JumpRequest | null;
  /** Opens (or re-uses) a tab for the book and jumps to `line`. Returns the tab id. */
  openBook: (book: { bookId: number; bookTitle: string; part?: string | null }, opts?: { line?: number; highlight?: boolean; highlightEnd?: number; terms?: string[]; newTab?: boolean }) => string;
  activate: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  /** Keeps only `tabId` (and activates it). */
  closeOthers: (tabId: string) => void;
  /** Closes the tabs visually to the LEFT of `tabId` in the RTL strip (the ones after it). */
  closeToLeft: (tabId: string) => void;
  closeAll: () => void;
  /** Closes every tab for which `keep` returns false (e.g. its book no longer exists). */
  pruneTabs: (keep: (tab: ReaderTab) => boolean) => void;
  requestJump: (tabId: string, line: number, highlight?: boolean) => void;
  consumeJump: (nonce: number) => void;
  updatePosition: (tabId: string, pos: { currentLineIndex: number; tocPath: string | null; lineOffset: number }) => void;
  /** The reader settled which part of the one-book Tur this tab reads (a jump into another part moves the tab there). */
  setTabPart: (tabId: string, part: string | null) => void;
}

/** Closed tabs go to the top of `היסטוריה` (book + final reading location); the most recently used ends up first. */
function archiveClosed(closed: ReaderTab[]) {
  const history = useHistory.getState();
  [...closed]
    .sort((a, b) => (a.lastUsed ?? 0) - (b.lastUsed ?? 0))
    .forEach((t) => history.record({ bookId: t.bookId, bookTitle: t.bookTitle, line: t.currentLineIndex, tocPath: t.tocPath }));
}

let nonce = 0;
const newTabId = () => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export const useTabs = create<TabsState>()(
  persist(
    (set, get) => ({
      tabs: [],
      activeTabId: null,
      pendingJump: null,

      openBook: ({ bookId, bookTitle, part }, opts = {}) => {
        // The Tur's parts are tabs of their own: the part named by the caller, else the one holding the target line.
        const resolved = partForOpen(bookId, opts.line, part);
        // Every request gets a fresh nonce (the same book / the same line again is still a new jump); an existing tab's
        // saved line is preset to the target (shared/readerJump.js).
        const next = openBookState(get(), { bookId, bookTitle, part: resolved, startLine: partStart(bookId, resolved) }, opts, { nonce: ++nonce, tabId: newTabId(), now: Date.now() }, MAX_TABS);
        set({ tabs: next.tabs, activeTabId: next.activeTabId, pendingJump: next.pendingJump });
        // `היסטוריה` holds closed tabs only: a book that is open again leaves it.
        useHistory.getState().forget(bookId);
        return next.tabId;
      },

      activate: (tabId) => {
        set((s) => ({ activeTabId: tabId, tabs: s.tabs.map((t) => (t.tabId === tabId ? { ...t, lastUsed: Date.now() } : t)) }));
      },

      closeOthers: (tabId) => {
        archiveClosed(get().tabs.filter((t) => t.tabId !== tabId));
        set((s) => {
          const keep = s.tabs.filter((t) => t.tabId === tabId);
          if (!keep.length) return s;
          return { tabs: keep, activeTabId: tabId, pendingJump: s.pendingJump?.tabId === tabId ? s.pendingJump : null };
        });
      },

      closeToLeft: (tabId) => {
        const all = get().tabs;
        const i = all.findIndex((t) => t.tabId === tabId);
        if (i >= 0) archiveClosed(all.slice(i + 1));
        set((s) => {
          const idx = s.tabs.findIndex((t) => t.tabId === tabId);
          if (idx < 0) return s;
          const tabs = s.tabs.slice(0, idx + 1);
          const activeTabId = tabs.some((t) => t.tabId === s.activeTabId) ? s.activeTabId : tabId;
          return { tabs, activeTabId, pendingJump: s.pendingJump && tabs.some((t) => t.tabId === s.pendingJump?.tabId) ? s.pendingJump : null };
        });
      },

      closeTab: (tabId) => {
        archiveClosed(get().tabs.filter((t) => t.tabId === tabId));
        set((s) => {
          const idx = s.tabs.findIndex((t) => t.tabId === tabId);
          if (idx < 0) return s;
          const tabs = s.tabs.filter((t) => t.tabId !== tabId);
          let activeTabId = s.activeTabId;
          if (activeTabId === tabId) activeTabId = (tabs[idx] ?? tabs[idx - 1] ?? null)?.tabId ?? null;
          return { tabs, activeTabId, pendingJump: s.pendingJump?.tabId === tabId ? null : s.pendingJump };
        });
      },

      closeAll: () => {
        archiveClosed(get().tabs);
        set({ tabs: [], activeTabId: null, pendingJump: null });
      },

      pruneTabs: (keep) =>
        set((s) => {
          const tabs = s.tabs.filter(keep);
          if (tabs.length === s.tabs.length) return s;
          const activeTabId = tabs.some((t) => t.tabId === s.activeTabId) ? s.activeTabId : (tabs[0]?.tabId ?? null);
          const pendingJump = s.pendingJump && tabs.some((t) => t.tabId === s.pendingJump?.tabId) ? s.pendingJump : null;
          return { tabs, activeTabId, pendingJump };
        }),

      requestJump: (tabId, line, highlight = true) => set((s) => requestJumpState(s, tabId, line, highlight, ++nonce)),

      consumeJump: (n) => set((s) => (s.pendingJump?.nonce === n ? { pendingJump: null } : s)),

      setTabPart: (tabId, part) =>
        set((s) => {
          const t = s.tabs.find((x) => x.tabId === tabId);
          if (!t || (t.part ?? null) === (part ?? null)) return s;
          return { tabs: s.tabs.map((x) => (x.tabId === tabId ? { ...x, part } : x)) };
        }),

      updatePosition: (tabId, pos) =>
        set((s) => {
          const t = s.tabs.find((x) => x.tabId === tabId);
          if (!t || (t.currentLineIndex === pos.currentLineIndex && t.tocPath === pos.tocPath && t.lineOffset === pos.lineOffset)) return s;
          return { tabs: s.tabs.map((x) => (x.tabId === tabId ? { ...x, ...pos } : x)) };
        }),
    }),
    {
      name: 'kodeshread.tabs',
      storage: createJSONStorage(() => AsyncStorage),
      version: 1,
      partialize: ({ tabs, activeTabId }) => ({ tabs, activeTabId }),
    },
  ),
);

export const selectActiveTab = (s: TabsState) => s.tabs.find((t) => t.tabId === s.activeTabId) ?? null;
