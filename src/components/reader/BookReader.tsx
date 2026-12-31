/**
 * High-speed windowed reader for one tab.
 *
 * - Holds only a sliding window of paragraphs (~400 lines around the current line,
 *   at most MAX_WINDOW) and fetches CHUNK_SIZE more as the user nears either edge;
 *   the far edge is trimmed so a book is never loaded whole into state.
 * - FlashList virtualizes rendering; FlashList v2 measures rows itself, so the
 *   typography-derived item-size estimate drives the draw distance instead.
 * - Jumps (Quick Jump / TOC / search) scroll inside the window when the target is
 *   loaded, otherwise the window is re-centred; the target row glows for 2s.
 * - Every jump request carries a fresh nonce (tabsStore.openBook / requestJump), so a Quick Jump / TOC tap / search
 *   result for a book that is already open, or for the very same line after scrolling away, always lands on the new
 *   target: the request is consumed only by the FOCUSED reader (a copy kept underneath the search screen never
 *   swallows it), only once the window is loaded (a request arriving during the initial load is picked up when it
 *   finishes), and it always wins over the saved scroll position. shared/readerJump.js decides the rest:
 *   `planJump` scrolls inside the window only when the target can reach the reading line there (else the window is
 *   re-centred on it; search jumps always re-centre), every jump / window load holds a monotonic token
 *   (`createJumpController`: a superseded far load commits nothing, an old verification never scrolls back), each
 *   landing is verified after layout and corrected by exact offset until the row's top is on the reading line, scroll
 *   events of a settling jump never move the saved position, the landed line is saved at once (tab subtitle + TOC
 *   highlight), and the refocus restore never runs over a pending or loading jump.
 * - Search jumps carry the searched terms: the matched words (niqqud / te'amim-aware, shared/search.js
 *   markTerms) glow warmly in the target paragraph and fade out smoothly after ~2.5 s.
 * - Prefetched windows (src/services/searchPrefetch.ts) open a search result without any query: the reader's
 *   first render already shows the target.
 * - The exact position (top line + pixel offset into it) is saved to the tab.
 * - Typography (shared/typography.js): the line height grows with the visible marks (niqqud /
 *   te'amim) so stacked marks never touch the neighbouring lines, Android keeps the font
 *   padding, and leading verse / seif numbers "(א)" sit in a subtle margin column.
 * - Paragraphs with entries in `links` open the commentary drawer when tapped (counts are fetched
 *   with each window chunk; there is no count badge), docked under the text as a resizable split
 *   view and synchronized to it. `link_count` comes from commentary.fetchLinkCounts: every line a
 *   `ref_links` block covers counts (not only its first line), with the same parent-intro rule as the
 *   drawer, so a tap and the ‹ › steps agree on which lines have commentary.
 * - Chumash books (בראשית..דברים) get subtle centered parsha / aliyah dividers above the verse
 *   each one starts at (shared/torahParshiot.js). They are drawn outside the paragraph rows'
 *   press targets and change no stored line, index or link.
 */
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useIsFocused } from 'expo-router';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  AppState,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewStyle,
} from 'react-native';

import {
  estimateItemSize,
  fetchRange,
  indexOfLine,
  mergeChunk,
  nextChunk,
  prepareDisplayText,
  windowAround,
  type LineRange,
  type ParagraphRow,
} from '../../../shared/reader';
import { attachLinkCounts, fetchLinkCounts } from '../../../shared/commentary';
import { tocCrumbs } from '../../../shared/tocNormalize';
import { lineHeightMultiplier, splitVerseMarker, verseGutterWidth } from '../../../shared/typography';
import { redundantSeifLines } from '../../../shared/undividedSiman';
import { fetchBookParts, isCombinedTur, partByTitle, partForLine, type BookPart } from '../../../shared/bookParts';
import { formatCopy } from '../../../shared/copyFormat';
import { markTerms } from '../../../shared/search';
import { VERIFY_ATTEMPTS, createJumpController, isLanded, landingDelta, planJump } from '../../../shared/readerJump';
import { ROW_PADDING_Y, syncRowIndex, textLineHeightPx } from '../../../shared/readerSync';
import { parallelMember } from '../../../shared/parallelWorks';
import { createCommentaryPreloader, preloadTargets } from '../../../shared/commentaryPreload';
import type { ReaderWindow } from '../../../shared/prefetchCache';
import type { LineDivider } from '../../../shared/torahParshiot';
import { useLibrary } from '../../db/LibraryContext';
import { useReaderFont } from '../../fonts';
import { useChumashBook, useChumashDividers } from '../../services/parshiotNav';
import { cancelPrefetch, takePrefetched } from '../../services/searchPrefetch';
import { commentaryKey, commentaryLive, commentarySession } from '../../services/commentarySessions';
import { runAfterRender } from '../../lib/perf';
import { useSettings } from '../../state/settingsStore';
import { useReaderReturns } from '../../state/readerReturnStore';
import { useTabs, type JumpRequest, type ReaderTab } from '../../state/tabsStore';
import { spacing, useAppTheme, type Palette } from '../../theme';
import { RichText } from '../RichText';
import { CommentaryPane, commentaryPaneHeight } from './CommentaryPane';
import { ParagraphToolbar, useCopyMode, useCopyToast } from './CopyToolbar';

/**
 * The "reading line": the row under this many px from the list top (just below the
 * top padding) is the tab's current line; its offset is saved relative to it.
 */
const ANCHOR = spacing.sm;
/** Scroll events right after a programmatic (non-jump) scroll are not user scrolling. */
const JUMP_SETTLE_MS = 600;
const HIGHLIGHT_MS = 2000;
/** Searched words: full glow, then a smooth fade (stepped: nested text spans cannot use the native driver). */
const TERM_GLOW_HOLD_MS = 1500;
const TERM_GLOW_FADE_MS = 1000;
const TERM_GLOW_STEPS = 10;
const SAVE_DEBOUNCE_MS = 300;
const useNative = Platform.OS !== 'web';

/** A window row plus the number of linked commentaries/links on that line. */
type ReaderRow = ParagraphRow & { link_count: number };

interface WindowState {
  rows: ReaderRow[];
  range: LineRange;
  /** Bumped on every re-centre; remounts the list with a fresh initialScrollIndex. */
  epoch: number;
  initialIndex: number;
  initialViewOffset: number;
}

/** The reader window of a prefetched search-result target (opened without any query). */
function cachedWindow(hit: ReaderWindow<ReaderRow>, line: number, epoch: number): WindowState {
  let idx = indexOfLine(hit.rows, line);
  if (idx < 0) idx = hit.rows.length - 1;
  return { rows: hit.rows, range: hit.range, epoch, initialIndex: Math.max(0, idx), initialViewOffset: -ANCHOR };
}

interface Typography {
  fontSize: number;
  /** Effective multiplier (slider + room for the visible marks). */
  lineHeight: number;
  regular: string | undefined;
  bold: string | undefined;
  showNikkud: boolean;
  showCantillation: boolean;
  palette: Palette;
}

interface Props {
  tab: ReaderTab;
}

/**
 * The reader re-renders only when its book changes: the tab object is replaced on every saved scroll position
 * (tabsStore.updatePosition, a few times a second while reading), but the reader keeps that position in a ref and
 * reads the saved one only on mount (it is keyed by tab id).
 */
export const BookReader = memo(
  BookReaderImpl,
  (a, b) => a.tab.tabId === b.tab.tabId && a.tab.bookId === b.tab.bookId && a.tab.bookTitle === b.tab.bookTitle && (a.tab.part ?? null) === (b.tab.part ?? null),
);

function BookReaderImpl({ tab }: Props) {
  const { adapter, generation, bookIndex } = useLibrary();
  // Only the reader on screen consumes jump requests (expo-router keeps covered screens mounted).
  const focused = useIsFocused();
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const palette = useAppTheme();
  const fontSize = useSettings((s) => s.fontSize);
  const lineHeight = useSettings((s) => s.lineHeight);
  const fontFamily = useSettings((s) => s.fontFamily);
  const showNikkud = useSettings((s) => s.showNikkud);
  const showCantillation = useSettings((s) => s.showCantillation);
  const updatePosition = useTabs((s) => s.updatePosition);
  const openBook = useTabs((s) => s.openBook);
  const commentaryRatio = useSettings((s) => s.commentaryRatio);
  const consumeJump = useTabs((s) => s.consumeJump);
  const setTabPart = useTabs((s) => s.setTabPart);
  const pendingJump = useTabs((s) => (s.pendingJump?.tabId === tab.tabId ? s.pendingJump : null));

  const { tabId, bookId } = tab;
  const { height: windowHeight } = useWindowDimensions();
  // The one-book Tur reads one part per tab (shared/bookParts.js): the window, its edges and jumps stay in the part's
  // lines [firstLine, totalLines]. The reader is keyed by the part: a jump into another part re-mounts it there.
  const bookMeta = bookIndex.books.get(bookId);
  const combinedTur = isCombinedTur(bookMeta?.title ?? tab.bookTitle, bookMeta?.categoryPath);
  const firstLine = useRef(1);
  const parts = useRef<BookPart[]>([]);
  // Zero-delay open: a search result whose window was prefetched renders on the very first frame.
  const [boot] = useState(() => {
    const pj = useTabs.getState().pendingJump;
    if (!focused || !pj || pj.tabId !== tabId || combinedTur) return null;
    const hit = takePrefetched<ReaderRow>(adapter, generation, bookId, pj.line);
    return hit ? { pj, hit } : null;
  });
  const [totalLines, setTotalLines] = useState<number | null>(boot ? boot.hit.total : null);
  const [win, setWin] = useState<WindowState | null>(() => (boot ? cachedWindow(boot.hit, boot.pj.line, 1) : null));
  // `end`: last highlighted line when a whole unit (commentary block / verse) is the target.
  const [highlight, setHighlight] = useState<{ line: number; end?: number; nonce: number; terms?: string[] } | null>(() => {
    if (!boot || !boot.pj.highlight) return null;
    const row = boot.hit.rows[Math.max(0, indexOfLine(boot.hit.rows, boot.pj.line))];
    if (!row) return null;
    const end = boot.pj.highlightEnd;
    return { line: row.line_index, end: end != null && end > row.line_index ? end : undefined, nonce: boot.pj.nonce, terms: boot.pj.terms };
  });
  const [error, setError] = useState<string | null>(null);
  /** Paragraph the commentary drawer is showing (null = drawer closed). */
  const [selected, setSelected] = useState<{ line: number; tocPath: string | null } | null>(null);
  const [areaHeight, setAreaHeight] = useState(0);
  const [resizing, setResizing] = useState(false);
  const listHeight = useRef(0);
  // Parsha / aliyah dividers (Chumash books only; null elsewhere).
  const chumash = useChumashBook(bookId, tab.bookTitle);
  const dividers = useChumashDividers(bookId, chumash);

  const listRef = useRef<FlashListRef<ReaderRow>>(null);
  const winRef = useRef<WindowState | null>(win);
  const commitWin = useCallback((next: WindowState) => {
    winRef.current = next;
    setWin(next);
  }, []);
  const loadingEdge = useRef({ forward: false, backward: false });
  // Jump tokens (shared/readerJump.js): only the latest jump may commit a window, scroll, verify or highlight.
  const [jumps] = useState(() => createJumpController());
  const epochRef = useRef(win ? win.epoch : 0);

  // --- typography -----------------------------------------------------------
  const font = useReaderFont(fontFamily);
  const effectiveLineHeight = lineHeightMultiplier(lineHeight, { showNikkud, showCantillation });
  const typo = useMemo<Typography>(
    () => ({ fontSize, lineHeight: effectiveLineHeight, regular: font.regular, bold: font.bold, showNikkud, showCantillation, palette }),
    [fontSize, effectiveLineHeight, font.regular, font.bold, showNikkud, showCantillation, palette],
  );
  const estimatedItemSize = estimateItemSize(fontSize, effectiveLineHeight);

  // --- position persistence ---------------------------------------------------
  const position = useRef({ currentLineIndex: tab.currentLineIndex, tocPath: tab.tocPath, lineOffset: tab.lineOffset });
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flush = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    updatePosition(tabId, position.current);
  }, [tabId, updatePosition]);
  const scheduleSave = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flush, SAVE_DEBOUNCE_MS);
  }, [flush]);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => st !== 'active' && flush());
    return () => {
      sub.remove();
      flush();
    };
  }, [flush]);

  // --- scroll tracking ---------------------------------------------------------------
  const lastY = useRef(0);
  /** Window epoch of the list that reported `lastY` (a freshly mounted list may not have scrolled yet). */
  const lastYEpoch = useRef(-1);
  const settleUntil = useRef(0);
  /** Last scroll event (the commentary preload waits for the user to stop scrolling). */
  const lastScrollAt = useRef(0);
  /** Re-plans the commentary preload once scrolling has stopped (set by the preload section below). */
  const preloadSoon = useRef<() => void>(() => undefined);

  // --- window loading -----------------------------------------------------------
  /** Paragraphs [from, to] with their link counts (one indexed query each). */
  const loadRows = useCallback(
    async (from: number, to: number): Promise<ReaderRow[]> => {
      const [rows, counts] = await Promise.all([fetchRange(adapter, bookId, from, to), fetchLinkCounts(adapter, bookId, from, to)]);
      // e2e: a slow device (window loads that overlap a newer jump).
      const delay = (globalThis as { __KODESHREAD_READER_DELAY_MS__?: number }).__KODESHREAD_READER_DELAY_MS__;
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return attachLinkCounts(rows, counts);
    },
    [adapter, bookId],
  );

  /**
   * After a jump: once laid out, the target row's top must sit on the reading line (`lineOffset` px into the row),
   * re-aligned a bounded number of times (FlashList estimates, variable-height rows, a chunk merged above). Only the
   * jump's own token may act: a newer jump or a user drag ends it. The landed line is then saved at once.
   */
  const verifyLanded = useCallback(
    (token: number, line: number, lineOffset = 0, attempt = 0) => {
      requestAnimationFrame(() =>
        setTimeout(() => {
          if (!jumps.verifying(token)) return;
          // Covered meanwhile (a screen pushed on top): the refocus restore puts the landed target back on the reading line.
          if (!focusedRef.current) return jumps.done(token);
          const list = listRef.current;
          const w = winRef.current;
          const idx = w ? indexOfLine(w.rows, line) : -1;
          const row = idx >= 0 && w ? w.rows[idx] : undefined;
          if (!list || !w || !row || row.line_index !== line) return jumps.done(token);
          const layout = list.getLayout(idx);
          if (!layout || !listHeight.current) {
            if (attempt >= VERIFY_ATTEMPTS) return jumps.done(token);
            return verifyLanded(token, line, lineOffset, attempt + 1);
          }
          // The offset the list really reported (clamped at the content's end); FlashList's own record is the requested
          // one, used only before the freshly mounted list sent a scroll event.
          const scrollY = lastYEpoch.current === w.epoch ? lastY.current : list.getAbsoluteLastScrollOffset();
          const delta = landingDelta({ rowY: layout.y, firstItemOffset: list.getFirstItemOffset(), scrollY, anchor: ANCHOR, lineOffset });
          if (isLanded(delta) || attempt >= VERIFY_ATTEMPTS) {
            jumps.done(token);
            position.current = { currentLineIndex: row.line_index, tocPath: row.toc_path, lineOffset };
            flush();
            return;
          }
          // Exact correction from the measured layout. Not scrollToIndex: FlashList clamps it to the end of its items (the
          // footer's room is ignored), so a target near the book's end could never reach the reading line through it.
          jumps.extend(token);
          list.scrollToOffset({ offset: Math.max(0, scrollY + delta), animated: false });
          verifyLanded(token, line, lineOffset, attempt + 1);
        }, 60),
      );
    },
    [jumps, flush],
  );

  /**
   * Re-centre the window on `target`, `lineOffset` px into that row at the reading line. Returns the landed line, or
   * null when a newer jump superseded this one while its rows were loading (nothing is committed then).
   */
  const loadAround = useCallback(
    async (token: number, target: number, total: number, lineOffset: number) => {
      // A prefetched window (search result) opens without a query; the reader extends it while scrolling.
      const hit = takePrefetched<ReaderRow>(adapter, generation, bookId, target);
      target = Math.max(firstLine.current, Math.min(target, total));
      const range = hit ? hit.range : windowAround(target, total, undefined, firstLine.current);
      const rows = hit ? hit.rows : await loadRows(range.from, range.to);
      if (!jumps.isCurrent(token)) return null;
      let idx = indexOfLine(rows, target);
      if (idx < 0) idx = rows.length - 1;
      epochRef.current += 1;
      loadingEdge.current = { forward: false, backward: false };
      settleUntil.current = Date.now() + JUMP_SETTLE_MS;
      commitWin({ rows, range, epoch: epochRef.current, initialIndex: Math.max(0, idx), initialViewOffset: lineOffset - ANCHOR });
      jumps.landed(token);
      const row = rows[idx];
      if (row) {
        // Saved at once: the tab subtitle and the TOC highlight follow the jump immediately.
        position.current = { currentLineIndex: row.line_index, tocPath: row.toc_path, lineOffset };
        flush();
        verifyLanded(token, row.line_index, lineOffset);
      } else jumps.done(token);
      return row?.line_index ?? target;
    },
    [adapter, generation, bookId, loadRows, flush, commitWin, jumps, verifyLanded],
  );

  const jumpTo = useCallback(
    async (line: number, withHighlight: boolean, terms?: string[], end?: number, opts?: { recenter?: boolean; nonce?: number }) => {
      const total = totalLines;
      if (total == null) return;
      // A new token: any older jump (a far load still in flight, a verification pass) can no longer act.
      const token = jumps.begin();
      settleUntil.current = Date.now() + JUMP_SETTLE_MS;
      // An explicit jump: a pending save of the old reading position must never land after it.
      if (saveTimer.current) clearTimeout(saveTimer.current);
      const w = winRef.current;
      // Search results re-centre (a fresh list mounted at the target is exact on every platform); in-window scrolls only
      // when the target can reach the reading line there.
      const plan = planJump({ line, total, first: firstLine.current, rows: w?.rows, range: w?.range, recenter: !!opts?.recenter, listReady: !!listRef.current });
      let landed: number | null;
      try {
        if (plan.kind === 'scroll' && w && listRef.current) {
          const row = w.rows[plan.index];
          landed = row.line_index;
          // Place the target on the reading line, just below the tools bar.
          // FlashList renders + measures the rows on the way; verification then aligns the row exactly.
          await scrollSettled(listRef.current.scrollToIndex({ index: plan.index, animated: false, viewOffset: -ANCHOR }));
          if (!jumps.landed(token)) return;
          // The final programmatic scroll does not always emit onScroll: record the position here (saved at once).
          position.current = { currentLineIndex: row.line_index, tocPath: row.toc_path, lineOffset: 0 };
          flush();
          verifyLanded(token, row.line_index);
        } else {
          landed = await loadAround(token, plan.target, total, 0);
        }
      } catch (e) {
        jumps.done(token);
        throw e;
      }
      if (landed == null || !jumps.isCurrent(token)) return;
      if (withHighlight) setHighlight({ line: landed, end: end != null && end > landed ? end : undefined, nonce: opts?.nonce ?? Date.now(), terms });
    },
    [totalLines, loadAround, flush, verifyLanded, jumps],
  );

  /** Runs one jump request (consumed first, so it runs exactly once). */
  const runJump = useCallback(
    (pj: JumpRequest) => {
      // A target in another part of the Tur: the tab moves to that part (the re-mounted reader consumes the request).
      const total = totalLines ?? 0;
      if (parts.current.length && (pj.line < firstLine.current || pj.line > total)) {
        const other = partForLine(parts.current, pj.line);
        if (other && other.title !== (tab.part ?? null)) return setTabPart(tabId, other.title);
      }
      consumeJump(pj.nonce);
      void jumpTo(pj.line, pj.highlight, pj.terms, pj.highlightEnd, { recenter: !!pj.terms?.length, nonce: pj.nonce }).catch((e) => console.error(e));
    },
    [consumeJump, jumpTo, totalLines, tab.part, tabId, setTabPart],
  );

  // Initial load: book size, then the window around the pending jump or saved position.
  useEffect(() => {
    let alive = true;
    cancelPrefetch(); // opening a book: background prefetching yields to the reader's queries
    if (boot) {
      // Hydrated from the prefetch cache on the first render: no query at all.
      consumeJump(boot.pj.nonce);
      const token = jumps.begin();
      jumps.landed(token);
      const row = boot.hit.rows[Math.max(0, indexOfLine(boot.hit.rows, boot.pj.line))];
      settleUntil.current = Date.now() + JUMP_SETTLE_MS;
      if (row) {
        position.current = { currentLineIndex: row.line_index, tocPath: row.toc_path, lineOffset: 0 };
        flush();
        verifyLanded(token, row.line_index);
      } else jumps.done(token);
      return;
    }
    (async () => {
      try {
        // The line count is in the in-memory book index (no round trip before the first window); the query is a fallback.
        const known = bookIndex.books.get(bookId);
        const [book] = known
          ? [{ total_lines: known.totalLines }]
          : await adapter.forBook(bookId).all<{ total_lines: number }>('SELECT total_lines FROM books WHERE id = ?', [bookId]);
        if (!alive) return;
        if (!book) throw new Error('הספר לא נמצא');
        let last = book.total_lines;
        const pj = useTabs.getState().pendingJump;
        const ownJump = !!pj && pj.tabId === tabId && focusedRef.current;
        if (combinedTur && bookMeta) {
          // Which part this tab reads: the pending target's (a default "start" request of a part tab stays in it), else the
          // tab's own part, else the part of its saved line.
          const found = await fetchBookParts(adapter, { id: bookId, title: bookMeta.title, categoryPath: bookMeta.categoryPath, totalLines: book.total_lines });
          if (!alive) return;
          if (found.length) {
            parts.current = found;
            const own = tab.part ? partByTitle(found, tab.part) : null;
            const savedLine = useTabs.getState().tabs.find((t) => t.tabId === tabId)?.currentLineIndex ?? 1;
            const inOwn = (l: number) => !!own && l >= own.start && l <= own.end;
            const part =
              ownJump && pj ? (inOwn(pj.line) || (own && pj.line === 1) ? own : partForLine(found, pj.line)) : (own ?? partForLine(found, savedLine));
            if (part && part.title !== (tab.part ?? null)) {
              setTabPart(tabId, part.title); // re-mounts this reader on that part (the request stays pending)
              return;
            }
            if (part) {
              firstLine.current = part.start;
              last = part.end;
            }
          }
        }
        setTotalLines(last);
        const token = jumps.begin();
        if (ownJump && pj) {
          consumeJump(pj.nonce);
          const landed = await loadAround(token, pj.line, last, 0);
          if (alive && landed != null && pj.highlight) setHighlight({ line: landed, end: pj.highlightEnd != null && pj.highlightEnd > landed ? pj.highlightEnd : undefined, nonce: pj.nonce, terms: pj.terms });
        } else {
          // The saved position (preset to the target by a request this covered reader has not consumed yet: the request
          // itself still runs once the reader is focused).
          const saved = useTabs.getState().tabs.find((t) => t.tabId === tabId);
          await loadAround(token, saved?.currentLineIndex ?? firstLine.current, last, saved?.lineOffset ?? 0);
        }
      } catch (e) {
        console.error(e);
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      alive = false;
    };
    // Mount-only: the reader is keyed by tab id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Jump requests arriving while this tab is open (TOC, Quick Jump, a search result for an open book). They wait
  // until this reader is focused (a search screen on top keeps it covered) and its window has loaded.
  const ready = win != null;
  useEffect(() => {
    if (!pendingJump || totalLines == null || !ready || !focused) return;
    // One frame after focus: the screen is laid out again before the list scrolls.
    const pj = pendingJump;
    let alive = true;
    requestAnimationFrame(() => {
      if (alive && useTabs.getState().pendingJump?.nonce === pj.nonce) runJump(pj);
    });
    return () => {
      alive = false;
    };
  }, [pendingJump, totalLines, ready, focused, runJump]);

  // Covered by another screen (Search, Library ...): the reading position is frozen (scroll events are ignored). On the
  // web a hidden list's scroll offset can be reset, so when the reader is focused again its reading position is put back
  // on the reading line instead of whatever the reset offset shows. Never over a jump: not while one is pending for this
  // tab (it runs instead) or still loading (it lands by itself); a jump that landed while covered already moved the
  // position to its target (shared/readerJump.js shouldRestore).
  const covered = useRef(false);
  useEffect(() => {
    if (!focused) {
      covered.current = true;
      return;
    }
    if (!covered.current) return;
    covered.current = false;
    const pendingHere = () => useTabs.getState().pendingJump?.tabId === tabId;
    if (!jumps.shouldRestore({ pendingForTab: pendingHere() })) return;
    // Taken now: scroll events of a reset hidden list may arrive before the next frame.
    const saved = { ...position.current };
    requestAnimationFrame(() => {
      const list = listRef.current;
      const w = winRef.current;
      // Re-checked one frame later: a request consumed in this frame (search result, Quick Jump) wins.
      if (!list || !w || !focusedRef.current || !jumps.shouldRestore({ pendingForTab: pendingHere() })) return;
      const idx = indexOfLine(w.rows, saved.currentLineIndex);
      if (idx < 0 || w.rows[idx].line_index !== saved.currentLineIndex) return;
      position.current = saved;
      const layout = list.getLayout(idx);
      const top = layout ? layout.y + list.getFirstItemOffset() - lastY.current : NaN;
      if (layout && Math.abs(top + (saved.lineOffset ?? 0) - ANCHOR) <= 4) return; // still where it was
      settleUntil.current = Date.now() + JUMP_SETTLE_MS;
      // Measured: an exact offset (also at the book's end, where scrollToIndex stops short); otherwise by index.
      if (layout) list.scrollToOffset({ offset: Math.max(0, lastY.current + top + (saved.lineOffset ?? 0) - ANCHOR), animated: false });
      else void list.scrollToIndex({ index: idx, animated: false, viewOffset: (saved.lineOffset ?? 0) - ANCHOR });
    });
  }, [focused, tabId, jumps]);

  // The row glows for 2 seconds; searched words glow a little longer and fade out.
  useEffect(() => {
    if (!highlight) return;
    const ms = highlight.terms?.length ? TERM_GLOW_HOLD_MS + TERM_GLOW_FADE_MS : HIGHLIGHT_MS;
    const t = setTimeout(() => setHighlight(null), Math.max(ms, HIGHLIGHT_MS) + 100);
    return () => clearTimeout(t);
  }, [highlight]);

  const extend = useCallback(
    async (direction: 'forward' | 'backward') => {
      const total = totalLines;
      if (total == null || loadingEdge.current[direction]) return;
      loadingEdge.current[direction] = true;
      const epoch = epochRef.current;
      try {
        // Skip over runs of empty lines (no paragraphs) until something loads or the book ends.
        for (let guard = 0; guard < 20; guard++) {
          const w = winRef.current;
          if (!w || w.epoch !== epoch) return;
          const chunk = nextChunk(w.range, direction, total, undefined, firstLine.current);
          if (!chunk) return;
          const rows = await loadRows(chunk.from, chunk.to);
          if (epochRef.current !== epoch || !winRef.current) return;
          const merged = mergeChunk(winRef.current.rows, winRef.current.range, rows, chunk, direction);
          commitWin({ ...winRef.current, rows: merged.rows, range: merged.range });
          if (rows.length) return;
        }
      } finally {
        if (epochRef.current === epoch) loadingEdge.current[direction] = false;
      }
    },
    [loadRows, totalLines, commitWin],
  );

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    // A covered reader (another screen on top) never moves its saved position (a hidden web list resets its offset).
    if (!focusedRef.current) return;
    const y = e.nativeEvent.contentOffset.y;
    lastY.current = y;
    lastYEpoch.current = winRef.current?.epoch ?? -1;
    lastScrollAt.current = Date.now();
    preloadSoon.current();
    // The jump's own scroll (loading / being re-aligned): the jump records the landed line itself, and the landed row
    // becomes the synced row without moving the drawer.
    if (jumps.settling()) return void trackSync(y, false);

    const list = listRef.current;
    const w = winRef.current;
    if (!list || !w || !w.rows.length) return;
    // Auto-sync (always on while the drawer is open): the first paragraph whose last line is still whole under the top
    // edge. Not during the app's own scroll (a tapped paragraph revealed above the drawer): only the user's scrolling
    // moves it.
    trackSync(y, followRef.current && Date.now() >= settleUntil.current);
    // Row under the reading line (content coordinates, excluding the list header). A couple of
    // px of tolerance so a row placed exactly on the line by a jump counts as the current one.
    const lineY = y - list.getFirstItemOffset() + ANCHOR;
    const anchorY = lineY + 2;
    let i = Math.max(0, list.getFirstVisibleIndex());
    let layout = list.getLayout(i);
    while (layout && i < w.rows.length - 1 && layout.y + layout.height <= anchorY) layout = list.getLayout(++i);
    const row = w.rows[i];
    if (!row || !layout) return;
    const lineOffset = Math.max(0, Math.round(lineY - layout.y));
    const prev = position.current;
    if (prev.currentLineIndex !== row.line_index || prev.lineOffset !== lineOffset) {
      position.current = { currentLineIndex: row.line_index, tocPath: row.toc_path, lineOffset };
      scheduleSave();
    }
  };

  // --- commentary drawer --------------------------------------------------------------
  // A book of a parallel family (טור / שו"ע / ערוך השולחן, משנה / בבלי / ירושלמי, חומש / מדרש רבה ...)
  // opens the drawer from any paragraph: its parallel סימן / פרק / פרשה is shown even without commentaries.
  // Answered from the book's own title + folder (book index entry), after the first window rendered: never contends
  // with the Time to First Text.
  const parallelRef = useRef(false);
  const windowReady = win != null;
  useEffect(() => {
    if (!windowReady) return;
    let alive = true;
    parallelRef.current = false;
    runAfterRender(() => {
      if (!alive) return;
      parallelMember(adapter, bookId, { book: bookIndex.books.get(bookId) }).then(
        (m) => {
          if (alive) parallelRef.current = !!m;
        },
        () => undefined,
      );
    });
    return () => {
      alive = false;
    };
  }, [adapter, bookId, bookIndex, windowReady]);
  const selectedLine = selected?.line ?? null;
  const selectedRef = useRef<number | null>(null);
  selectedRef.current = selectedLine;
  // The drawer ALWAYS follows the reading line while it is open (no סנכרון toggle any more).
  const followRef = useRef(false);
  followRef.current = selectedLine != null;

  // --- commentary preload (shared/commentaryPreload.js) ------------------------------------
  // While the drawer is closed, the paragraphs around the reading line get their drawer session ready in the background
  // (the screen in the reading direction, a few past it, one behind; the nearest two completely, the rest up to their
  // first frame), so a tap opens the drawer on a ready frame. One paragraph at a time, only once the user has stopped
  // scrolling for PRELOAD_IDLE_MS and the frame has painted; the first pass waits PRELOAD_START_MS after the first window
  // (the book's own first paint, its TOC and parallel lookups go first). New targets pause the old ones at their next SQL
  // statement. Off while the drawer is open (it loads its paragraph + ‹ › itself) or the reader is covered.
  // e2e: `globalThis.__KODESHREAD_COMMENTARY_PRELOAD__ = false` turns it off; `__KODESHREAD_COMMENTARY_PRELOAD_STATS__`.
  const preloadStart = useRef(0);
  const [preloader] = useState(() => ({ current: null as ReturnType<typeof createCommentaryPreloader> | null, adapter: null as unknown }));
  if (preloader.adapter !== adapter) {
    preloader.current?.stop();
    const idle = async () => {
      for (;;) {
        const wait = Math.max(preloadStart.current, lastScrollAt.current + PRELOAD_IDLE_MS) - Date.now();
        if (wait <= 0) break;
        await new Promise((r) => setTimeout(r, wait));
      }
      await new Promise<void>((r) => runAfterRender(r));
    };
    preloader.adapter = adapter;
    preloader.current = createCommentaryPreloader({
      live: commentaryLive,
      keyOf: (l) => commentaryKey(bookId, l),
      session: (l) => commentarySession(adapter, bookId, l, tab.bookTitle),
      idle,
      onDone: (st) => void ((globalThis as { __KODESHREAD_COMMENTARY_PRELOAD_STATS__?: unknown }).__KODESHREAD_COMMENTARY_PRELOAD_STATS__ = st),
    });
  }
  useEffect(() => () => preloader.current?.stop(), [preloader]);
  const preloadY = useRef(0);
  const preloadDir = useRef<1 | -1>(1);
  const planPreload = useCallback(() => {
    const p = preloader.current;
    const list = listRef.current;
    const w = winRef.current;
    if (!p || !list || !w || !w.rows.length) return;
    if ((globalThis as { __KODESHREAD_COMMENTARY_PRELOAD__?: boolean }).__KODESHREAD_COMMENTARY_PRELOAD__ === false) return void p.update([]);
    // Reading direction: where the last scroll went (a small move keeps the previous direction).
    const y = lastY.current;
    if (Math.abs(y - preloadY.current) > 24) preloadDir.current = y > preloadY.current ? 1 : -1;
    preloadY.current = y;
    const rows = w.rows;
    const anchor = Math.max(0, indexOfLine(rows, position.current.currentLineIndex));
    // Last row (partly) on screen: measured layouts from the reading line down to the list's bottom edge.
    const bottom = y - list.getFirstItemOffset() + (listHeight.current || 0);
    let last = anchor;
    for (let i = anchor; i < rows.length; i++) {
      const layout = list.getLayout(i);
      if (!layout || layout.y >= bottom) break;
      last = i;
    }
    void p.update(preloadTargets(rows, { anchor, last, direction: preloadDir.current }));
  }, [preloader]);
  const preloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  preloadSoon.current = () => {
    if (preloadTimer.current) clearTimeout(preloadTimer.current);
    preloadTimer.current = setTimeout(() => {
      preloadTimer.current = null;
      if (!jumps.settling()) planPreload();
      else preloadSoon.current(); // a jump's own scroll: plan from where it lands
    }, PRELOAD_IDLE_MS);
  };
  useEffect(() => () => void (preloadTimer.current && clearTimeout(preloadTimer.current)), []);
  // First window shown: the first pass after PRELOAD_START_MS. A window that grew (scrolled to its edge) is re-planned.
  const winRowsForPreload = win?.rows;
  useEffect(() => {
    if (!winRowsForPreload) return;
    if (!preloadStart.current) preloadStart.current = Date.now() + PRELOAD_START_MS;
    preloadSoon.current();
  }, [winRowsForPreload]);
  const drawerOpen = selectedLine != null;
  useEffect(() => {
    preloader.current?.setEnabled(!drawerOpen && focused);
    if (!drawerOpen && focused) preloadSoon.current(); // closed: plan from where the reading line is now
  }, [preloader, drawerOpen, focused]);

  /**
   * Synced paragraph (shared/readerSync.js): the first content row whose LAST line is still fully visible below the
   * viewport's top edge (clipping that line hands over to the next paragraph; scrolling back restores it). Computed
   * from FlashList's measured layouts on every scroll event (a few rows walked, no React state); the drawer is moved
   * only when the synced line actually changes and `dispatch` is set (otherwise it is just recorded, so a jump's or a
   * tap's own scroll never moves the drawer later either).
   */
  const syncLineRef = useRef<number | null>(null);
  const trackSync = (y: number, dispatch: boolean) => {
    const list = listRef.current;
    const w = winRef.current;
    if (!list || !w || !w.rows.length) return;
    const rows = w.rows;
    const t = typoRef.current;
    const idx = syncRowIndex({
      viewTop: y - list.getFirstItemOffset(),
      start: Math.max(0, list.getFirstVisibleIndex()),
      count: rows.length,
      layoutOf: (i) => list.getLayout(i),
      lineHeight: textLineHeightPx(t.fontSize, t.lineHeight),
      paddingBottom: ROW_PADDING_Y,
      isContent: (i) => !rows[i].is_heading,
    });
    if (idx < 0 || rows[idx].line_index === syncLineRef.current) return;
    syncLineRef.current = rows[idx].line_index;
    if (dispatch) followReadingLine(rows, idx);
  };

  /** Drawer open: show the first paragraph with links at/after the synced row (a few rows ahead). */
  const followReadingLine = useCallback((rows: ReaderRow[], from: number) => {
    for (let j = from; j < Math.min(rows.length, from + 6); j++) {
      const r = rows[j];
      if (r.link_count > 0) {
        if (selectedRef.current !== r.line_index) setSelected({ line: r.line_index, tocPath: r.toc_path });
        return;
      }
    }
  }, []);

  /** Keep the selected paragraph visible above the drawer (it may now cover it). */
  const revealRow = useCallback((line: number) => {
    requestAnimationFrame(() => {
      const list = listRef.current;
      const w = winRef.current;
      if (!list || !w) return;
      const idx = indexOfLine(w.rows, line);
      const layout = idx >= 0 ? list.getLayout(idx) : undefined;
      if (!layout || !listHeight.current) return;
      const top = layout.y + list.getFirstItemOffset() - lastY.current;
      const bottom = top + layout.height;
      if (top < ANCHOR || bottom > listHeight.current) {
        settleUntil.current = Date.now() + JUMP_SETTLE_MS;
        list.scrollToIndex({ index: idx, animated: true, viewOffset: -ANCHOR });
      }
    });
  }, []);

  // Long-press toolbar: copy a paragraph (with / without citation) or select several / part of the text.
  const copyMode = useCopyMode();
  const copyToast = useCopyToast();
  const rowsRef = useRef<ReaderRow[]>([]);
  rowsRef.current = win?.rows ?? [];
  const typoRef = useRef(typo);
  typoRef.current = typo;
  const copyItems = (keys: string[]) => {
    const want = new Set(keys);
    return rowsRef.current
      .filter((r) => want.has(String(r.line_index)))
      .map((r) => ({
        bookTitle: tab.bookTitle,
        tocPath: r.toc_path,
        html: prepareDisplayText(r.display_text, { showNikkud: typoRef.current.showNikkud, showCantillation: typoRef.current.showCantillation }),
      }));
  };
  const copyKeys = copyMode.state.mode === 'actions' ? [copyMode.state.key] : copyMode.state.mode === 'select' ? copyMode.state.keys : [];
  const doCopy = (citation: boolean) => {
    void copyToast.copy(formatCopy(copyItems(copyKeys), { citation }));
    copyMode.reset();
  };
  const onLongPressRow = useCallback(
    (row: ReaderRow) => {
      const key = String(row.line_index);
      if (copyMode.ref.current.mode === 'select') copyMode.rangeTo(key, rowsRef.current.map((r) => String(r.line_index)));
      else copyMode.openActions(key);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [copyMode.rangeTo, copyMode.openActions],
  );

  const onPressRow = useCallback((row: ReaderRow) => {
    // While copying: a tap toggles a paragraph into the selection (select mode) or just dismisses the toolbar.
    const cm = copyMode.ref.current.mode;
    if (cm === 'select') return copyMode.toggle(String(row.line_index));
    if (cm === 'actions') return copyMode.reset();
    const open = selectedRef.current != null;
    if (open && selectedRef.current === row.line_index) {
      setSelected(null); // tapping the selected paragraph again closes the drawer
      return;
    }
    if (row.link_count > 0 || open || (parallelRef.current && !row.is_heading)) {
      setSelected({ line: row.line_index, tocPath: row.toc_path });
      // The drawer opening shrinks the text area: that relayout is not the user scrolling (the drawer stays on the tap).
      settleUntil.current = Date.now() + JUMP_SETTLE_MS;
      if (!open) setTimeout(() => revealRow(row.line_index), 50);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealRow, copyMode.toggle, copyMode.reset]);

  /** Neighbouring paragraph with links inside the loaded window. */
  const linkedNeighbour = (dir: 1 | -1): ReaderRow | null => {
    const rows = win?.rows;
    if (!rows || selectedLine == null) return null;
    let i = indexOfLine(rows, selectedLine);
    if (i < 0) return null;
    for (i += dir; i >= 0 && i < rows.length; i += dir) if (rows[i].link_count > 0) return rows[i];
    return null;
  };
  const prevLinked = linkedNeighbour(-1);
  const nextLinked = linkedNeighbour(1);
  // The drawer loads the ‹ › targets in the background once the current paragraph is shown (next first).
  const nextLine = nextLinked?.line_index;
  const prevLine = prevLinked?.line_index;
  const prefetchLines = useMemo(() => [nextLine, prevLine].filter((l): l is number => l != null), [nextLine, prevLine]);
  const stepTo = (row: ReaderRow | null) => {
    if (!row) return;
    setSelected({ line: row.line_index, tocPath: row.toc_path });
    void jumpTo(row.line_index, false).catch((e) => console.error(e));
  };

  // Stable list callbacks: FlashList gets the same functions on every reader re-render (scroll saves, highlight, drawer).
  // The Tur: the "(א)" of a siman's only paragraph numbers nothing (no se'ifim): no margin letter (shared/undividedSiman.js).
  const winRows = win?.rows;
  const soleSeif = useMemo(() => redundantSeifLines(winRows ?? [], { title: tab.bookTitle, categoryPath: bookIndex.books.get(bookId)?.categoryPath }, totalLines ?? 0), [winRows, tab.bookTitle, bookIndex, bookId, totalLines]);

  const itemType = useCallback((r: ReaderRow) => (r.is_heading ? 'h' : dividers?.has(r.line_index) ? 'd' : 'p'), [dividers]);

  const renderItem = useCallback(
    ({ item }: { item: ReaderRow }) => (
      <ParagraphView
        row={item}
        typo={typo}
        selected={item.line_index === selectedLine}
        divider={dividers?.get(item.line_index)}
        soleSeif={soleSeif.has(item.line_index)}
        onPress={onPressRow}
        onLongPress={onLongPressRow}
        marked={copyMode.marked(String(item.line_index))}
        selectable={copyMode.selecting}
        highlightNonce={highlight && item.line_index >= highlight.line && item.line_index <= (highlight.end ?? highlight.line) ? highlight.nonce : 0}
        highlightTerms={highlight && highlight.line === item.line_index ? highlight.terms : undefined}
      />
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [typo, highlight, selectedLine, onPressRow, onLongPressRow, dividers, soleSeif, copyMode.state],
  );

  // One stable footer element per state: a new element on every reader render (highlight, drawer, copy mode) let the list
  // drop its height for a frame, and the browser clamped a jump at the book's end back above its target.
  const atEnd = totalLines != null && win != null && win.range.to >= totalLines;
  const endRoom = Math.round(Math.max(windowHeight * 0.6, listHeight.current || windowHeight));
  const footer = useMemo(
    () =>
      atEnd ? (
        // Extra room so even the book's last line can be scrolled up to the reading line (a TOC / Quick Jump target at the
        // very end lands on the reading line like any other).
        <Text style={[styles.end, { color: palette.textMuted, paddingBottom: endRoom }]}>{tab.part ? `— סוף ${tab.part} —` : '— סוף הספר —'}</Text>
      ) : (
        <View style={styles.moreRoom} />
      ),
    [atEnd, endRoom, palette.textMuted, tab.part],
  );

  return (
    <View style={[styles.root, { backgroundColor: palette.background }]} onLayout={(e) => setAreaHeight(e.nativeEvent.layout.height)}>
      <View
        style={[styles.textArea, { marginBottom: selected && areaHeight > 0 ? commentaryPaneHeight(areaHeight, commentaryRatio) : 0 }, resizing && styles.noSelect]}
        onLayout={(e) => (listHeight.current = e.nativeEvent.layout.height)}>
      {error ? (
        <Text style={[styles.message, { color: palette.danger }]}>{error}</Text>
      ) : !win ? (
        <ActivityIndicator style={{ marginTop: spacing.xl * 2 }} color={palette.accent} />
      ) : (
        <FlashList
          key={win.epoch}
          ref={listRef}
          data={win.rows}
          extraData={renderItem}
          keyExtractor={keyOfRow}
          getItemType={itemType}
          renderItem={renderItem}
          initialScrollIndex={win.initialIndex}
          initialScrollIndexParams={{ viewOffset: win.initialViewOffset }}
          drawDistance={Math.max(600, estimatedItemSize * 6)}
          onEndReached={() => extend('forward')}
          onEndReachedThreshold={1.5}
          onStartReached={() => extend('backward')}
          onStartReachedThreshold={1.5}
          onScroll={onScroll}
          onScrollBeginDrag={jumps.userScroll}
          scrollEventThrottle={16}
          ListHeaderComponent={LIST_HEADER}
          ListFooterComponent={footer}
          contentContainerStyle={styles.content}
          testID="reader-list"
        />
      )}

      {copyMode.state.mode !== 'idle' ? (
        <ParagraphToolbar
          style={styles.copyBar}
          info={copyMode.state.mode === 'select' ? `${copyMode.state.keys.length} נבחרו` : null}
          actions={
            copyMode.state.mode === 'select'
              ? [
                  { key: 'plain', label: 'העתק', onPress: () => doCopy(false), testID: 'copy-plain' },
                  { key: 'cite', label: 'העתק עם מקור', onPress: () => doCopy(true), testID: 'copy-with-citation', primary: true },
                ]
              : [
                  { key: 'plain', label: 'העתק', onPress: () => doCopy(false), testID: 'copy-plain' },
                  { key: 'cite', label: 'העתק עם מקור', onPress: () => doCopy(true), testID: 'copy-with-citation', primary: true },
                  { key: 'select', label: 'בחירת טקסט', onPress: copyMode.startSelect, testID: 'copy-select' },
                ]
          }
          closeLabel={copyMode.state.mode === 'select' ? 'סיום' : undefined}
          onClose={copyMode.reset}
        />
      ) : null}
      {copyToast.toast}
      </View>

      {selected && areaHeight > 0 ? (
        <CommentaryPane
          bookId={bookId}
          bookTitle={tab.bookTitle}
          line={selected.line}
          tocPath={selected.tocPath}
          areaHeight={areaHeight}
          hasPrev={!!prevLinked}
          hasNext={!!nextLinked}
          onPrev={() => stepTo(prevLinked)}
          onNext={() => stepTo(nextLinked)}
          prefetchLines={prefetchLines}
          onClose={() => setSelected(null)}
          onDragging={setResizing}
          onOpenEntry={(e) => {
            flush();
            // Android Back / the "חזרה" pill come back here (this tab, this reading line): shared/readerReturn.js.
            useReaderReturns.getState().push({ tabId, bookId, bookTitle: tab.bookTitle, line: position.current.currentLineIndex }, { bookId: e.bookId, line: e.line });
            openBook({ bookId: e.bookId, bookTitle: e.bookTitle }, { line: e.line, highlight: true, highlightEnd: e.endLine });
          }}
        />
      ) : null}
    </View>
  );
}

const keyOfRow = (r: ReaderRow) => String(r.line_index);
/** The commentary preload waits this long after the last scroll event before it reads anything. */
const PRELOAD_IDLE_MS = 350;
/** ... and this long after the book's first window, the first time (its first paint, TOC and parallel lookups go first). */
const PRELOAD_START_MS = 800;
/**
 * FlashList's scrollToIndex runs in steps (a render each) and resolves ~200 ms after its final scroll; waiting for it
 * keeps that final scroll from landing over the exact correction. Bounded: a list that stops rendering never hangs a jump.
 */
const SCROLL_WAIT_MS = 700;
const scrollSettled = (p: Promise<void> | void) =>
  Promise.race([Promise.resolve(p).catch(() => undefined), new Promise<void>((r) => setTimeout(r, SCROLL_WAIT_MS))]);
const LIST_HEADER = <View style={{ height: spacing.sm }} />;

interface RowProps {
  row: ReaderRow;
  typo: Typography;
  /** The commentary drawer is showing this paragraph. */
  selected: boolean;
  onPress: (row: ReaderRow) => void;
  /** Long-press: the copy toolbar. */
  onLongPress: (row: ReaderRow) => void;
  /** The paragraph is the target / part of the copy selection. */
  marked: boolean;
  /** Copy-selection mode: native text selection inside the paragraph. */
  selectable: boolean;
  /** Non-zero while this row is the highlighted jump target. */
  highlightNonce: number;
  /** Search terms marked inside the row while it is highlighted. */
  highlightTerms?: string[];
  /** Parsha / aliyah starting at this verse (Chumash). */
  divider?: LineDivider;
  /** The row's "(א)" is the redundant paragraph number of an undivided siman (the Tur): no margin letter. */
  soleSeif?: boolean;
}

/** Subtle centered marker above a verse: "פרשת וישלח" (with rules) and / or the aliyah ("שני"). */
function TorahDivider({ divider, palette: c, fontSize }: { divider: LineDivider; palette: Palette; fontSize: number }) {
  const line = divider.line;
  return (
    <View pointerEvents="none" style={styles.dividerBox} testID={`torah-divider-${line}`}>
      {divider.parsha ? (
        <View style={styles.dividerRow} accessibilityRole="header" testID={`parsha-divider-${line}`}>
          <View style={[styles.dividerRule, { backgroundColor: c.border }]} />
          <Text style={[styles.parshaText, { color: c.accent, fontSize: Math.max(13, Math.round(fontSize * 0.82)) }]} numberOfLines={1}>
            {divider.parsha}
          </Text>
          <View style={[styles.dividerRule, { backgroundColor: c.border }]} />
        </View>
      ) : null}
      {divider.aliyot.length ? (
        <View style={styles.dividerRow} testID={`aliyah-divider-${line}`}>
          <View style={[styles.aliyahRule, { backgroundColor: c.border }]} />
          <Text style={[styles.aliyahText, { color: c.verseNumber, borderColor: c.border, fontSize: Math.max(11, Math.round(fontSize * 0.62)) }]} numberOfLines={1}>
            {divider.aliyot.join(' · ')}
          </Text>
          <View style={[styles.aliyahRule, { backgroundColor: c.border }]} />
        </View>
      ) : null}
    </View>
  );
}

/**
 * 1 -> 0 glow level of the searched words after a jump: full for TERM_GLOW_HOLD_MS, then a smooth stepped fade
 * over TERM_GLOW_FADE_MS (only the one target row re-renders, TERM_GLOW_STEPS times).
 */
function useTermGlow(nonce: number): number {
  // The level belongs to one nonce: a new jump starts at full glow without an extra render.
  const [state, setState] = useState({ nonce, level: nonce ? 1 : 0 });
  const level = state.nonce === nonce ? state.level : nonce ? 1 : 0;
  useEffect(() => {
    if (!nonce) return;
    let step = 0;
    let iv: ReturnType<typeof setInterval> | undefined;
    const hold = setTimeout(() => {
      iv = setInterval(() => {
        step += 1;
        const next = Math.max(0, 1 - step / TERM_GLOW_STEPS);
        setState({ nonce, level: next });
        if (next <= 0 && iv) clearInterval(iv);
      }, TERM_GLOW_FADE_MS / TERM_GLOW_STEPS);
    }, TERM_GLOW_HOLD_MS);
    return () => {
      clearTimeout(hold);
      if (iv) clearInterval(iv);
    };
  }, [nonce]);
  return level;
}

const ParagraphView = memo(function ParagraphView({ row, typo, selected, onPress, onLongPress, marked, selectable, highlightNonce, highlightTerms, divider, soleSeif }: RowProps) {
  const glow = useTermGlow(highlightNonce && highlightTerms?.length ? highlightNonce : 0);
  const glowing = glow > 0;
  const { html, verse } = useMemo(() => {
    const prepared = prepareDisplayText(row.display_text, { showNikkud: typo.showNikkud, showCantillation: typo.showCantillation });
    // "(א) ..." -> the verse number goes to the margin column, the text keeps a clean edge.
    const split = row.is_heading ? { marker: null, text: prepared } : splitVerseMarker(prepared);
    // The Tur's lone "(א)": dropped from the text and from the margin (the siman heading above names the place).
    if (soleSeif) split.marker = null;
    // The searched words are wrapped (letters + their niqqud / te'amim only) while they glow, then the row re-renders plain.
    const body = glowing && highlightTerms?.length ? markTerms(split.text, highlightTerms) : split.text;
    return { html: body, verse: split.marker };
  }, [row.display_text, row.is_heading, typo.showNikkud, typo.showCantillation, glowing, highlightTerms, soleSeif]);
  // Warm glow behind the searched words (the text colour is untouched, so stacked marks render as usual).
  const rgb = typo.palette.termGlow;
  const markStyle = useMemo(
    () => ({
      backgroundColor: `rgba(${rgb}, ${(typo.palette.name === 'dark' ? 0.42 : 0.55) * glow})`,
      textShadowColor: `rgba(${rgb}, ${0.85 * glow})`,
      textShadowRadius: 6 * glow,
      textShadowOffset: { width: 0, height: 0 },
      borderRadius: 3,
    }),
    [rgb, glow, typo.palette.name],
  );
  const [rowGlow] = useState(() => new Animated.Value(0));
  useEffect(() => {
    rowGlow.stopAnimation();
    if (!highlightNonce) {
      rowGlow.setValue(0);
      return;
    }
    rowGlow.setValue(1);
    // Decorative: as an "interaction" it would hold back every FlatList's rendering (the TOC
    // columns, commentaries) for the whole 2 s highlight.
    Animated.timing(rowGlow, { toValue: 0, delay: HIGHLIGHT_MS - 450, duration: 450, useNativeDriver: useNative, isInteraction: false }).start();
  }, [highlightNonce, rowGlow]);

  const { palette: c } = typo;
  let size = typo.fontSize;
  let headingStyle = null;
  if (row.is_heading) {
    const depth = tocCrumbs(row.toc_path).length; // 0 = book title (h1); empty headings are no level
    size = Math.round(typo.fontSize * (depth === 0 ? 1.45 : depth === 1 ? 1.25 : depth === 2 ? 1.12 : 1.05));
    headingStyle = { color: depth === 0 ? c.text : c.accent, marginTop: depth <= 1 ? spacing.lg : spacing.sm, textAlign: depth === 0 ? ('center' as const) : undefined };
  }

  const links = row.link_count;
  // Same rounding as the auto-sync threshold (shared/readerSync.js textLineHeightPx).
  const lineHeightPx = textLineHeightPx(size, typo.lineHeight);
  const text = (
    <RichText
      html={html}
      fontSize={size}
      boldFamily={typo.bold}
      markStyle={markStyle}
      style={[
        styles.text,
        {
          color: c.text,
          fontFamily: row.is_heading ? typo.bold : typo.regular,
          fontWeight: row.is_heading && !typo.bold ? '700' : undefined,
          lineHeight: lineHeightPx,
        },
        headingStyle,
        verse ? styles.verseText : null,
      ]}
      selectable={selectable}
      testID={verse ? `verse-text-${row.line_index}` : undefined}
    />
  );
  const body = (
    <Pressable
      onPress={() => onPress(row)}
      onLongPress={() => onLongPress(row)}
      delayLongPress={450}
      style={[styles.row, selected && { backgroundColor: c.selection }, marked && { backgroundColor: c.accentSoft }]}
      accessibilityHint={links ? `${links} מפרשים` : undefined}
      accessibilityState={selected ? { selected: true } : undefined}
      aria-selected={selected || undefined}
      testID={`para-${row.line_index}`}
    >
      {glowing ? <View pointerEvents="none" style={styles.probe} testID={`term-glow-${row.line_index}`} /> : null}
      {selected || marked ? <View pointerEvents="none" style={[styles.selectedBar, { backgroundColor: c.accent }]} /> : null}
      <Animated.View pointerEvents="none" style={[styles.glow, { backgroundColor: c.highlight, opacity: rowGlow }]} />
      {verse ? (
        <View style={styles.verseRow}>
          {/*
            The marker gutter spans from the screen's edge (the row reaches back over the list + row padding) to the
            start of the text, and the letter is centred in it both ways: horizontally between the edge and the
            text, vertically on the first line (the box is exactly one line high at the current font size /
            line height, so it follows every setting).
          */}
          <View
            style={[styles.verseGutter, { width: EDGE_INSET + verseGutterWidth(size), height: lineHeightPx }]}
            testID={`verse-gutter-${row.line_index}`}
          >
            <Text
              style={[styles.verseNum, { fontSize: Math.max(11, Math.round(size * 0.58)), lineHeight: Math.ceil(size * 0.58 * 1.25), color: c.verseNumber }]}
              accessibilityLabel={`פסוק ${verse}`}
              testID={`verse-num-${row.line_index}`}
            >
              {verse}
            </Text>
          </View>
          {text}
          {/* Gives the end edge back the inset the row spans (order-based, so it is the same in LTR preview and RTL native). */}
          <View style={{ width: EDGE_INSET }} />
        </View>
      ) : (
        text
      )}
    </Pressable>
  );
  if (!divider) return body;
  return (
    <View>
      <TorahDivider divider={divider} palette={c} fontSize={typo.fontSize} />
      {body}
    </View>
  );
});

/** Screen edge -> paragraph box: list padding + row padding (the verse-marker gutter starts at the edge). */
const EDGE_INSET = spacing.md + spacing.sm;

const styles = StyleSheet.create({
  root: { flex: 1 },
  textArea: { flex: 1 },
  // Web preview: a mouse drag on the drawer grabber must not select (and auto-scroll) the text.
  noSelect: { userSelect: 'none' } as ViewStyle,
  content: { paddingHorizontal: spacing.md },
  copyBar: { position: 'absolute', top: spacing.xs, start: spacing.sm, end: spacing.sm, zIndex: 30 },
  // ROW_PADDING_Y: the auto-sync threshold subtracts it from the row's bottom to find the last line (shared/readerSync.js).
  row: { paddingVertical: ROW_PADDING_Y, paddingHorizontal: spacing.sm },
  glow: { position: 'absolute', top: 0, bottom: 0, start: 0, end: 0, borderRadius: 6 },
  // Zero-size marker (e2e: the searched words of this row are glowing).
  probe: { position: 'absolute', width: 0, height: 0 },
  selectedBar: { position: 'absolute', top: 4, bottom: 4, start: -spacing.sm, width: 3, borderRadius: 2 },
  // Android: keep the font's ascent / descent padding so te'amim above the first line and below
  // the last one are never clipped by the text view.
  text: { writingDirection: 'rtl', textAlign: 'justify', includeFontPadding: true },
  // Spans the full screen width (symmetric negative margin = the list + row padding, direction-independent), so the margin letter's
  // gutter starts at the screen edge; the trailing spacer restores the same inset on the other side of the text.
  verseRow: { flexDirection: 'row', alignItems: 'flex-start', marginHorizontal: -EDGE_INSET },
  verseText: { flex: 1, minWidth: 0 },
  // Start-side (right) margin: small, muted sans-serif digits-as-letters, like a printed Chumash.
  verseGutter: { alignItems: 'center', justifyContent: 'center' },
  verseNum: { textAlign: 'center', fontWeight: '600', includeFontPadding: false, fontVariant: ['tabular-nums'] },
  message: { textAlign: 'center', marginTop: spacing.xl, fontSize: 16 },
  // Parsha / aliyah dividers: centered, hairline rules, no effect on the verse rows below.
  dividerBox: { paddingTop: spacing.sm, paddingBottom: 2, gap: 4 },
  dividerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
  dividerRule: { flex: 1, height: StyleSheet.hairlineWidth, maxWidth: 140 },
  parshaText: { fontWeight: '700', textAlign: 'center', writingDirection: 'rtl', letterSpacing: 0.3 },
  aliyahRule: { width: 28, height: StyleSheet.hairlineWidth },
  aliyahText: {
    fontWeight: '600',
    textAlign: 'center',
    writingDirection: 'rtl',
    paddingHorizontal: spacing.sm,
    paddingVertical: 1,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  end: { textAlign: 'center', paddingVertical: spacing.xl * 2, fontSize: 14 },
  moreRoom: { height: 120 },
});
