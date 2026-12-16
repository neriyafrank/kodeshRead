/**
 * Parallel commentaries drawer (Otzaria-style split view).
 *
 * A non-modal panel docked under the text: the reader stays scrollable above it.
 * It shows everything linked to the selected paragraph, one collapsible card per commentator
 * book, rendered with the active theme, typography, niqqud and cantillation settings.
 *
 * Built for passages with 40-100+ commentaries:
 *  - cards are ordered by priority (shared/commentaryRank.js): ⭐ favorites, the base text,
 *    the corpus' canonical core list (רש"י, רמב"ן, ... / משנה ברורה, מגן אברהם, ...), then
 *    תרגומים -> ראשונים -> אחרונים -> מחברי זמננו -> alphabetical. The order is the only sign of
 *    priority: every commentator card / dropdown row looks the same (no עיקריים / נוספים groups or badges);
 *    only another content role is badged: תרגומים, מקבילים (⇄) and the base text (מקור);
 *  - only favorites + the top 3 open by default; the rest are one-line headers (the user's own
 *    open / close choices stick while moving between verses);
 *  - a commentator dropdown in the title bar (CommentatorPicker.tsx): `הכל ▾` / `רש"י ▾` / `רש"י +2 ▾`; it opens a
 *    vertical list (הכל first, then the commentators in priority order): a row's NAME shows only that commentator and
 *    closes the list, its CHECKBOX (right / start edge) adds / removes it and keeps the list open. No chip strip;
 *  - a tools row (name filter that understands abbreviations ("מ"ב", "אב"ע", "תוס") + open-all / collapse-all),
 *    folded away by default (the commentaries start right under the title bar) and toggled by the sliders button in
 *    the title bar, which carries a dot while a name filter is active.
 *
 * Content of a card:
 *  - heading-aligned units (Otzaria reference alignment, `ref_links`): the WHOLE block of
 *    each commentator for the selected verse / amud / seif — every דיבור המתחיל, untruncated.
 *    "פתח בספר" opens the commentary at the block and highlights all of it. From a
 *    commentary, the same drawer shows the base text of its unit;
 *  - explicit Otzaria line links (`links`); paragraphs a link file points at exactly are
 *    marked inside their block.
 * Each entry also opens its book at that line in a tab.
 *
 * - Drag the grabber to resize (persisted as a share of the reader height); tap it
 *   to toggle between a short and a tall drawer.
 * - ‹ / › step to the previous / next paragraph with commentaries (the text follows).
 * - The drawer always follows the reading line while the user scrolls the text (BookReader; no סנכרון toggle).
 *
 * Quoting commentary ("פרשנות מצטטת", shared/quotingCommentary.js): a commentary on ANOTHER passage that cites this one
 * (reading בראשית לט:ז, רש"י on לז:ב) is never merged into the commentator's direct card: it gets its own card, badged
 * `פרשנות מצטטת` with the passage it is really on, under a `פרשנות מצטטת (N)` section header after every direct
 * commentary and before the parallel works; the title counts it apart. The tools row (sliders) has a persisted switch
 * that hides / shows the section (commentaryStore.showQuoting).
 *
 * Cross-references (shared/linkCategories.js): linked books that are not commentaries (a midrash on the verse, the Talmud /
 * a halacha work / a responsum citing it, another Tanakh book, a dictionary ...) come last, one section per category
 * (`מדרש (3)`, `הלכה (2)` ... in Sefaria's order), folded by default, without ⭐ and never in the commentator dropdown; the
 * title counts them as `קישורים (N)`.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
} from 'react-native';

import { formatCopy } from '../../../shared/copyFormat';
import { groupKey, type CommentaryGroup, type LinkedEntry } from '../../../shared/commentary';
import { createCommentaryLoad, type CommentaryLoad, type CommentarySnapshot } from '../../../shared/commentaryLoad';
import {
  defaultExpandedKeys,
  expandKey,
  filterCommentaries,
  kindCounts,
  pickerItems,
  rankCommentaries,
  referenceSections,
  scopeSelection,
  selectCommentaries,
  selectionLabel,
  withoutQuoting,
  type Ranked,
} from '../../../shared/commentaryRank';
import { findParallels } from '../../../shared/parallelWorks';
import { baseTitleOf, QUOTING_LABEL } from '../../../shared/quotingCommentary';
import { prepareDisplayText } from '../../../shared/reader';
import type { LibraryDb } from '../../../shared/sources';
import { lineHeightPx } from '../../../shared/typography';
import { useLibrary } from '../../db/LibraryContext';
import { MissingBooks } from './MissingBooks';
import { useReaderFont } from '../../fonts';
import { alignRight, inputAlignRight } from '../../lib/direction';
import { runAfterRender } from '../../lib/perf';
import { commentaryLoads } from '../../services/readerCaches';
import { useCommentaryPrefs } from '../../state/commentaryStore';
import { COMMENTARY_RATIO, useSettings } from '../../state/settingsStore';
import { radius, spacing, useAppTheme, type Palette } from '../../theme';
import { Collapsible } from '../Collapsible';
import { CommentatorPicker } from './CommentatorPicker';
import { ParagraphToolbar, useCopyMode, useCopyToast } from './CopyToolbar';
import { SlidersIcon } from '../Icons';
import { RichText } from '../RichText';
import { isUndividedSimanBook, stripSoleSeif } from '../../../shared/undividedSiman';
import { formatCrumbs, tocCrumbs } from '../../../shared/tocNormalize';

type RankedGroup = Ranked<CommentaryGroup>;
type ListRow =
  | { kind: 'section' }
  | { kind: 'quoting-section'; count: number }
  | { kind: 'reference-section'; category: string; label: string; count: number }
  | { kind: 'card'; g: RankedGroup };

/** Cards whose text the first frame reads: the top of the drawer (an open card usually fills the visible area). */
const FIRST_FRAME_BOOKS = 2;

/**
 * Resolves once the frame that is being rendered has painted (phase 2 of a load never competes with it).
 * e2e: `globalThis.__KODESHREAD_COMMENTARY_DELAY_MS__` holds phase 2 back that long (the first frame can be inspected).
 */
const afterFrame = () =>
  new Promise<void>((resolve) =>
    runAfterRender(() => {
      const hold = (globalThis as { __KODESHREAD_COMMENTARY_DELAY_MS__?: number }).__KODESHREAD_COMMENTARY_DELAY_MS__;
      if (hold && hold > 0) setTimeout(resolve, hold);
      else resolve();
    }),
  );

interface FramePrefs {
  bookId: number;
  bookTitle?: string;
  pinned: string[];
  selection: string[];
  expanded: Record<string, boolean>;
}

/**
 * One drawer's load bookkeeping, outside React state (read by the loads while they run, never during render): which
 * paragraphs are still wanted (the shown one + its ‹ › neighbours; any other load pauses at its next statement) and the
 * drawer state a new paragraph's first frame depends on.
 */
class DrawerLoads {
  private live = new Set<string>();
  constructor(private prefs: FramePrefs) {}
  setLive(keys: string[]) {
    this.live = new Set(keys);
  }
  setPrefs(prefs: FramePrefs) {
    this.prefs = prefs;
  }
  /** The (cached, per library generation) progressive load of one paragraph. */
  session(adapter: LibraryDb, bookId: number, line: number): CommentaryLoad {
    const k = `${bookId}:${line}`;
    return commentaryLoads.ensure(adapter, k, () =>
      createCommentaryLoad(adapter, bookId, line, {
        isStale: () => !this.live.has(k),
        // Parallel works (shared/parallelWorks.js): resolved from the TOCs, after the commentaries' first frame.
        parallels: () => findParallels(adapter, bookId, line),
        prioritize: (skeleton) => firstFramePriority(skeleton, this.prefs),
        parallelsFirst: () => this.prefs.selection.some((x) => x.startsWith('parallel:')),
        yieldFn: afterFrame,
      }),
    );
  }
}

/**
 * Which books' text a paragraph's FIRST frame needs (shared/commentaryLoad.js phase 1): the active dropdown selection, else
 * the cards that will be open at the top of the drawer (⭐ pins + the default top cards, the user's own open / close
 * choices), at most FIRST_FRAME_BOOKS; the rest (collapsed cards, off-screen ones, parallels) loads after that frame.
 * Rank order is the background order too.
 */
function firstFramePriority(skeleton: CommentaryGroup[], p: FramePrefs) {
  const ranked = rankCommentaries(skeleton, { pinned: p.pinned, context: { title: p.bookTitle } });
  const order = ranked.map((g) => g.bookId);
  const chosen = p.selection.length ? selectCommentaries(ranked, p.selection) : [];
  if (chosen.length) return { first: chosen.map((g) => g.bookId), order };
  const open = defaultExpandedKeys(ranked);
  const first = ranked.filter((g) => p.expanded[expandKey(g)] ?? open.has(expandKey(g))).slice(0, FIRST_FRAME_BOOKS);
  return { first: first.map((g) => g.bookId), order };
}

/** Prepared HTML of an entry per vocalization setting (entries are cached objects: ‹ › back never re-prepares). */
const htmlMemo = new WeakMap<LinkedEntry, { k: string; html: string }>();
function entryHtml(e: LinkedEntry, showNikkud: boolean, showCantillation: boolean): string {
  const k = `${showNikkud ? 1 : 0}${showCantillation ? 1 : 0}`;
  const hit = htmlMemo.get(e);
  if (hit && hit.k === k) return hit.html;
  const html = prepareDisplayText(e.display_text ?? '—', { showNikkud, showCantillation });
  htmlMemo.set(e, { k, html });
  return html;
}

const GRABBER_HEIGHT = 12;
const rowKey = (r: ListRow) =>
  r.kind === 'section' ? 'parallel-section' : r.kind === 'quoting-section' ? 'quoting-section' : r.kind === 'reference-section' ? `reference-section:${r.category}` : cardKey(r.g);
/** A card's identity: its book, `q:`-prefixed for the book's quoting commentary card, `r:` for a cross-reference card. */
const cardKey = (g: RankedGroup) => groupKey(g.bookId, !!g.isQuoting, !!g.isReference);
/** Where a quoting card's commentary really is: "פרק לז · פסוק ב" (with its own base book when that is another one). */
function quoteWhere(g: RankedGroup, e?: LinkedEntry): string {
  const q = e?.quote ?? g.entries[0]?.quote ?? g.quote;
  const loc = q?.location || formatCrumbs((e ?? g.entries[0])?.toc_path, ' · ');
  const base = q?.otherBase ? baseTitleOf(g.bookTitle) : '';
  return [base, loc].filter(Boolean).join(' · ');
}

/** Committed drawer height for a reader area (the text area above is shrunk by this). */
export function commentaryPaneHeight(areaHeight: number, ratio: number): number {
  const minH = Math.round(areaHeight * COMMENTARY_RATIO.min);
  const maxH = Math.round(areaHeight * COMMENTARY_RATIO.max);
  return Math.min(maxH, Math.max(minH, Math.round(areaHeight * ratio)));
}
/** Below this many commentators the name filter / open-all row (and its sliders toggle) is not needed. */
const TOOLS_MIN_GROUPS = 4;

interface Props {
  bookId: number;
  /** Title of the book being read (helps pick the corpus' core commentator list). */
  bookTitle?: string;
  line: number;
  /** Breadcrumb of the selected paragraph (toc_path). */
  tocPath: string | null;
  /** Height of the whole reader area the drawer splits with the text. */
  areaHeight: number;
  hasPrev: boolean;
  hasNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  /** `endLine`: highlight the whole unit up to this line (a commentary block). */
  onOpenEntry: (entry: { bookId: number; bookTitle: string; line: number; endLine?: number }) => void;
  /** Resize drag started/ended (the web preview disables text selection meanwhile). */
  onDragging?: (dragging: boolean) => void;
  /** Lines the user is likely to step to next (‹ / › neighbours): loaded in the background once this one is shown. */
  prefetchLines?: number[];
}

export function CommentaryPane({ bookId, bookTitle, line, tocPath, areaHeight, hasPrev, hasNext, onPrev, onNext, onClose, onOpenEntry, onDragging, prefetchLines }: Props) {
  const c = useAppTheme();
  const s = useMemo(() => createStyles(c), [c]);
  const { adapter, bookIndex } = useLibrary();
  /** The book being read (the Tur: its simanim are undivided, no "סעיף א" in the labels; shared/undividedSiman.js). */
  const readBook = { title: bookTitle, categoryPath: bookIndex.books.get(bookId)?.categoryPath };
  const ratio = useSettings((x) => x.commentaryRatio);
  const setCommentary = useSettings((x) => x.setCommentary);
  const fontSize = useSettings((x) => x.fontSize);
  const lineHeight = useSettings((x) => x.lineHeight);
  const fontFamily = useSettings((x) => x.fontFamily);
  const showNikkud = useSettings((x) => x.showNikkud);
  const showCantillation = useSettings((x) => x.showCantillation);
  const font = useReaderFont(fontFamily);
  const pinned = useCommentaryPrefs((x) => x.pinned);
  const togglePinned = useCommentaryPrefs((x) => x.togglePinned);
  const expandedOverrides = useCommentaryPrefs((x) => x.expanded);
  const setExpanded = useCommentaryPrefs((x) => x.setExpanded);
  const storedSelection = useCommentaryPrefs((x) => x.selection);
  const pickedNames = useCommentaryPrefs((x) => x.names);
  const selectionBookId = useCommentaryPrefs((x) => x.selectionBookId);
  const selectCommentator = useCommentaryPrefs((x) => x.selectCommentator);
  const clearSelection = useCommentaryPrefs((x) => x.clearSelection);
  const rescope = useCommentaryPrefs((x) => x.rescope);
  const showQuoting = useCommentaryPrefs((x) => x.showQuoting);
  const setShowQuoting = useCommentaryPrefs((x) => x.setShowQuoting);

  // --- data --------------------------------------------------------------------
  // Progressive, viewport-first loads (shared/commentaryLoad.js), cached per library generation
  // (src/services/readerCaches.ts): the first frame reads which commentators there are (dropdown, counts, every card
  // header) + the text of the top open cards only; collapsed / off-screen cards and the parallel works follow after
  // that frame painted. Stepping back to a paragraph, or reopening the drawer on it, renders at once.
  const key = `${bookId}:${line}`;
  // Paragraphs the drawer still wants: the shown one + its ‹ › neighbours. A load of any other paragraph (rapid
  // stepping) pauses at its next SQL statement instead of delaying the paragraph the user is on now (and resumes
  // where it stopped if the user steps back).
  const neighbourKeys = (prefetchLines ?? []).filter((l) => l !== line).map((l) => `${bookId}:${l}`);
  const neighbourSig = neighbourKeys.join(',');
  const [loads] = useState(() => new DrawerLoads({ bookId, bookTitle, pinned, selection: storedSelection, expanded: expandedOverrides }));
  useEffect(() => {
    loads.setPrefs({ bookId, bookTitle, pinned, selection: storedSelection, expanded: expandedOverrides });
  });
  useEffect(() => {
    loads.setLive([key, ...(neighbourSig ? neighbourSig.split(',') : [])]);
  }, [loads, key, neighbourSig]);
  useEffect(
    () => () => loads.setLive([]), // closed: nothing in flight is wanted any more
    [loads],
  );
  const session = useMemo(() => loads.session(adapter, bookId, line), [loads, adapter, bookId, line]);
  const snap = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  useEffect(() => {
    void session.start(); // a paused load (stepped away and back) resumes where it stopped
  }, [session]);
  // Until this paragraph's first frame is ready, the last shown one stays on screen, dimmed (state kept from an earlier
  // render: React's "store information from previous renders" pattern).
  const [lastReady, setLastReady] = useState<CommentarySnapshot | null>(null);
  if (snap.ready && lastReady !== snap) setLastReady(snap);
  const data = snap.ready ? snap : lastReady;
  const error = snap.status === 'failed' ? (snap.error instanceof Error ? snap.error.message : String(snap.error)) : null;
  const loading = data?.key !== key;
  const complete = !loading && !!data?.complete;
  const groups = data?.groups;
  // Once this paragraph is complete, its ‹ › neighbours load in the background (one at a time): the next step is instant.
  useEffect(() => {
    if (!complete || !neighbourSig) return;
    let alive = true;
    void (async () => {
      for (const k of neighbourSig.split(',')) {
        if (!alive) return;
        await loads.session(adapter, bookId, Number(k.slice(k.indexOf(':') + 1))).start();
      }
    })();
    return () => {
      alive = false;
    };
  }, [complete, neighbourSig, loads, adapter, bookId]);

  // --- priority, filter, expansion ------------------------------------------------
  const rankedAll = useMemo(() => rankCommentaries(groups ?? [], { pinned, context: { title: bookTitle } }), [groups, pinned, bookTitle]);
  // "פרשנות מצטטת" off (the tools row's switch): the quoting cards are not part of the drawer at all.
  const ranked = useMemo(() => (showQuoting ? rankedAll : withoutQuoting(rankedAll)), [rankedAll, showQuoting]);
  const quotingTotal = useMemo(() => rankedAll.filter((g) => g.isQuoting).length, [rankedAll]);
  const pickerRows = useMemo(() => pickerItems(ranked), [ranked]);
  const [query, setQuery] = useState('');
  // Dropdown selection: sticky across the verses of one book; on another book only the commentators that exist there
  // are kept, none = הכל (shared/commentaryRank.js scopeSelection, decided on the first paragraph shown in that book).
  // Decided once every key is known: the first frame already knows every commentator; a selected parallel work is
  // read in that frame too (parallelsFirst), otherwise the parallels need not be known.
  const keysKnown = !!data && !loading && (data.parallelsLoaded || !storedSelection.some((k) => k.startsWith('parallel:')));
  const scoped = useMemo(
    () =>
      data && data.bookId === bookId && keysKnown
        ? scopeSelection({ selection: storedSelection, bookId: selectionBookId }, bookId, ranked.map((g) => g.key))
        : { selection: storedSelection, bookId: selectionBookId, changed: false },
    [data, bookId, keysKnown, storedSelection, selectionBookId, ranked],
  );
  const selection = scoped.selection;
  useEffect(() => {
    if (scoped.changed) rescope(bookId, scoped.selection);
  }, [scoped, bookId, rescope]);
  // "הצג את כל המפרשים לפסקה זו": the filter is set aside for this paragraph only (it applies again on the next one).
  const [allHere, setAllHere] = useState<string | null>(null);
  const selecting = selection.length > 0 && allHere !== key;
  const overriding = selection.length > 0 && allHere === key;
  const selected = useMemo(() => (selecting ? selectCommentaries(ranked, selection) : ranked), [ranked, selection, selecting]);
  // Counts for the title ("מפרשים (2) · מקבילים (1) · קישורים (3)"). The dropdown has no category entries: commentators and
  // translations are plain rows (sorted by priority); parallel works and cross-references are not in it (books of their own).
  const counts = useMemo(() => kindCounts(ranked), [ranked]);
  const visible = useMemo(() => filterCommentaries(selected, { query }), [selected, query]);
  // Trigger text of the commentator dropdown: הכל / רש"י / רש"י +2 (the selection, also while "show all here" is on);
  // the names remembered at pick time name a selection that has nothing on this paragraph.
  const pickerLabel = selectionLabel(ranked, selection, (k) => pickedNames[k]);
  const hasOwn = visible.some((g) => !g.isParallel && !g.isReference);
  // One commentator isolated in the dropdown: ultra-compact reading mode (no card header).
  const focusMode = selecting && selection.length === 1 && visible.length === 1;
  const defaults = useMemo(() => defaultExpandedKeys(ranked), [ranked]);
  // A narrow name filter opens what it found (as if tapped, so it can still be collapsed).
  const narrowKeys = query.trim() && visible.length <= 3 ? visible.map((g) => expandKey(g)).join('\n') : '';
  useEffect(() => {
    if (narrowKeys) setExpanded(Object.fromEntries(narrowKeys.split('\n').map((k) => [k, true])));
  }, [narrowKeys, setExpanded]);
  // Chosen commentators read open, stacked one after another; הכל keeps the smart default.
  // (A quoting card has its own key: opening רש"י's quoting card never opens its direct one, and it starts folded.)
  const isExpanded = (g: RankedGroup) => expandedOverrides[expandKey(g)] ?? (selecting || defaults.has(expandKey(g)));
  const allExpanded = visible.length > 0 && visible.every(isExpanded);
  // Cards the USER opened whose text is not read yet (a card header tapped, a commentator picked, a name filter): read them
  // now, ahead of the background queue (the card shows a small spinner meanwhile, never an empty state). Cards open by
  // default come first in the background order anyway (right after the first frame).
  const openPending = visible
    .filter((g) => g.pending && (selecting || !!query.trim() || expandedOverrides[expandKey(g)] === true) && (focusMode || isExpanded(g)))
    .map((g) => g.bookId)
    .join(',');
  useEffect(() => {
    if (openPending) void session.want(openPending.split(',').map(Number));
  }, [openPending, session]);
  const toggleAll = () => setExpanded(Object.fromEntries(visible.map((g) => [expandKey(g), !allExpanded])));
  const filtering = !!query.trim();
  // The sliders also hold the פרשנות מצטטת switch: shown whenever this paragraph has quoting commentary (shown or hidden).
  const showTools = ranked.length >= TOOLS_MIN_GROUPS || !!query || quotingTotal > 0;
  // The tools row (name filter + open-all) is folded by default and toggled by the sliders button.
  const [toolsOpen, setToolsOpen] = useState(false);
  /** A dropdown pick: `only` (the row's name, the list closes) or `toggle` (its checkbox, the list stays open). */
  const onPick = (g: RankedGroup, gesture: 'only' | 'toggle') => {
    // Not read yet (an off-screen commentator): read it now, ahead of the background queue.
    if (g.pending) void session.want([g.bookId]);
    setAllHere(null);
    selectCommentator(g.key, gesture, bookId, g.displayName);
    setExpanded({ [expandKey(g)]: true });
  };
  const pickAll = () => {
    setAllHere(null);
    clearSelection();
  };

  // --- scrolling ---------------------------------------------------------------------
  const listRef = useRef<FlatList<ListRow>>(null);
  // Back to the top of the list whenever the drawer moves to another paragraph or selection.
  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [key, selection]);

  // --- resizing ------------------------------------------------------------------
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const minH = Math.round(areaHeight * COMMENTARY_RATIO.min);
  const maxH = Math.round(areaHeight * COMMENTARY_RATIO.max);
  // While dragging, the drawer overlays the text; the text area is resized once on release
  // (resizing a FlashList viewport on every move makes it jump).
  const height = dragHeight == null ? commentaryPaneHeight(areaHeight, ratio) : Math.min(maxH, Math.max(minH, dragHeight));
  // Plain responder props (not PanResponder) so the handlers always see current state.
  const drag = useRef({ startY: 0, startH: 0, moved: 0 });
  const grabberHandlers = {
    onStartShouldSetResponder: () => true,
    onMoveShouldSetResponder: () => true,
    onResponderTerminationRequest: () => false,
    onResponderGrant: (e: GestureResponderEvent) => {
      onDragging?.(true);
      drag.current = { startY: e.nativeEvent.pageY, startH: height, moved: 0 };
    },
    onResponderMove: (e: GestureResponderEvent) => {
      const dy = e.nativeEvent.pageY - drag.current.startY;
      drag.current.moved = Math.max(drag.current.moved, Math.abs(dy));
      setDragHeight(drag.current.startH - dy);
    },
    onResponderRelease: (e: GestureResponderEvent) => {
      const dy = e.nativeEvent.pageY - drag.current.startY;
      if (areaHeight > 0) {
        // A tap (no drag) toggles between a short and a tall drawer.
        const next = drag.current.moved < 4 ? (ratio < 0.6 ? 0.75 : COMMENTARY_RATIO.default) : (drag.current.startH - dy) / areaHeight;
        setCommentary({ ratio: next });
      }
      setDragHeight(null);
      onDragging?.(false);
    },
    onResponderTerminate: () => {
      setDragHeight(null);
      onDragging?.(false);
    },
  };

  const entrySize = Math.max(13, Math.round(fontSize * 0.88));
  const crumbs = tocPath ? tocCrumbs(stripSoleSeif(tocPath, readBook)) : [];
  // Compact location for the title row: the chapter / daf level (parent of the verse), else the leaf. The Tur's leaf IS
  // the siman (its "(א)" is no se'if): "סימן א", never the part ("אורח חיים") nor "סימן א · סעיף א".
  const undivided = isUndividedSimanBook(bookTitle, readBook.categoryPath);
  const where = crumbs.length ? crumbs[crumbs.length > 1 && !undivided ? crumbs.length - 2 : crumbs.length - 1] : `שורה ${line}`;
  const direct = counts.commentary + counts.targum;
  const titleParts = [
    direct || (!counts.parallel && !counts.quoting && !counts.reference) ? `מפרשים${direct ? ` (${direct})` : ''}` : '',
    counts.quoting ? `מצטטים (${counts.quoting})` : '',
    counts.parallel ? `מקבילים (${counts.parallel})` : '',
    counts.reference ? `קישורים (${counts.reference})` : '',
  ].filter(Boolean);
  const titleText = titleParts.join(' · ') + (where ? ` · ${where}` : '');
  const titleA11y = [
    direct ? `${direct} מפרשים` : 'מפרשים',
    counts.quoting ? `${QUOTING_LABEL}: ${counts.quoting}` : '',
    counts.parallel ? `${counts.parallel} מקבילים` : '',
    counts.reference ? `${counts.reference} קישורים` : '',
    where,
  ]
    .filter(Boolean)
    .join(', ');
  // Same vocalization-aware leading as the reader (commentaries quote vocalized verses).
  const entryTextStyle = [s.entryText, { fontFamily: font.regular, fontSize: entrySize, lineHeight: lineHeightPx(entrySize, lineHeight, { showNikkud, showCantillation }) }];

  // --- long-press toolbar (open in book / copy with or without citation / select) ------------------
  const copyMode = useCopyMode();
  const copyToast = useCopyToast();
  const entryKey = (e: { book_id: number; line: number }) => `${e.book_id}:${e.line}`;
  /** Entries of the open cards, in reading order. */
  const openEntries = () => visible.filter((g) => focusMode || isExpanded(g)).flatMap((g) => g.entries);
  const entryOrder = () => openEntries().map(entryKey);
  const copyEntries = (keys: string[]) => {
    const want = new Set(keys);
    return openEntries()
      .filter((e) => want.has(entryKey(e)))
      .map((e) => ({ bookTitle: e.book_title, tocPath: e.toc_path, html: entryHtml(e, showNikkud, showCantillation) }));
  };
  const copyKeys = copyMode.state.mode === 'actions' ? [copyMode.state.key] : copyMode.state.mode === 'select' ? copyMode.state.keys : [];
  const doCopy = (citation: boolean) => {
    void copyToast.copy(formatCopy(copyEntries(copyKeys), { citation }));
    copyMode.reset();
  };
  const actionEntry = copyMode.state.mode === 'actions' ? openEntries().find((e) => entryKey(e) === (copyMode.state as { key: string }).key) : undefined;

  const openGroup = (g: RankedGroup) => {
    // A parallel work opens at the start of its סימן / פרק / פרשה (no whole-unit highlight).
    if (g.isParallel && g.block) onOpenEntry({ bookId: g.bookId, bookTitle: g.bookTitle, line: g.block.start });
    else if (g.block) onOpenEntry({ bookId: g.bookId, bookTitle: g.bookTitle, line: g.block.start, endLine: g.block.end });
    else if (g.entries[0]) onOpenEntry({ bookId: g.bookId, bookTitle: g.bookTitle, line: g.entries[0].line });
  };

  /** A long block cut at MAX_BLOCK_LINES: open the commentary book where the drawer stopped. */
  const continueInBook = (g: RankedGroup) => {
    const b = g.block;
    if (!b || b.continueLine == null) return;
    onOpenEntry({ bookId: b.continueBookId ?? g.bookId, bookTitle: g.bookTitle, line: b.continueLine, endLine: b.end });
  };

  /** A coarse link (the note belongs to the whole chapter / siman / amud, not this line): a subtle scope badge. */
  const scopeBadge = (g: RankedGroup) =>
    g.block?.coarse && g.block.scope ? (
      <Text style={s.scopeTag} numberOfLines={1} accessibilityLabel={`קישור ${g.block.scope}`} testID="commentary-scope">
        {g.block.scope}
      </Text>
    ) : null;

  /** The commentary's own heading path ("דף ב. · שורה ה"); the book name is already visible. */
  const blockLabel = (g: RankedGroup) =>
    g.isParallel && g.block ? g.block.refKey : g.block ? formatCrumbs(g.entries[0]?.toc_path ?? stripSoleSeif(g.block.refKey, readBook).replace(/\|/g, ' > '), ' · ') : '';

  const pinButton = (g: RankedGroup) => (
    <Pressable
      onPress={() => togglePinned(g.key)}
      hitSlop={6}
      style={s.pinBtn}
      accessibilityRole="button"
      aria-pressed={g.pinned}
      accessibilityState={{ selected: g.pinned }}
      accessibilityLabel={g.pinned ? `הסר את ${g.displayName} מהמועדפים` : `הוסף את ${g.displayName} למועדפים`}
      testID="commentary-pin"
    >
      <Text style={[s.pinText, g.pinned && { color: c.accent }]}>{g.pinned ? '★' : '☆'}</Text>
    </Pressable>
  );
  const openButton = (g: RankedGroup) => (
    <Pressable
      onPress={() => openGroup(g)}
      hitSlop={6}
      style={g.isParallel ? s.openBtnParallel : s.openBtn}
      accessibilityRole="button"
      accessibilityLabel={g.block ? `פתח את ${g.bookTitle} ב${stripSoleSeif(g.block.refKey, readBook).split('|').join(' ')}` : `פתח את ${g.bookTitle} בכרטיסייה`}
      testID={g.isParallel ? 'parallel-open' : g.isQuoting ? 'quoting-open' : g.isReference ? 'reference-open' : g.block ? 'commentary-open-block' : 'commentary-open-group'}
    >
      <Text style={g.isParallel ? s.openTextParallel : s.openText}>פתח בספר ↗</Text>
    </Pressable>
  );

  // Rows of the virtualized card list: the quoting commentary, the parallel works and each cross-reference category get
  // their own section header before the first of them.
  const rows = useMemo(() => {
    const out: ListRow[] = [];
    const quoting = visible.filter((g) => g.isQuoting).length;
    const refSections = new Map(referenceSections(visible).map((x) => [x.category, x]));
    visible.forEach((g, i) => {
      if (g.isQuoting && !focusMode && (i === 0 || !visible[i - 1].isQuoting)) out.push({ kind: 'quoting-section', count: quoting });
      if (g.isParallel && !focusMode && (i === 0 || !visible[i - 1].isParallel)) out.push({ kind: 'section' });
      const sec = g.isReference && g.category ? refSections.get(g.category) : undefined;
      if (sec && !focusMode && (i === 0 || visible[i - 1].category !== g.category || !visible[i - 1].isReference)) out.push({ kind: 'reference-section', ...sec });
      out.push({ kind: 'card', g });
    });
    return out;
  }, [visible, focusMode]);
  // Cells re-render with the pane (expansion, copy marks, typography): only the mounted ones exist.
  const renderTick = {};

  // `focus`: one commentator isolated in the dropdown -> no card chrome and no repeated name;
  // just a slim location + actions row above the text.
  /** The `פרשנות מצטטת` badge of a quoting card. */
  const quotingBadge = () => (
    <Text style={[s.tierTag, s.tierQuoting]} numberOfLines={1} testID="quoting-badge">
      {QUOTING_LABEL}
    </Text>
  );

  const renderCard = (g: RankedGroup, focus: boolean) => {
    const open = focus || isExpanded(g);
    const quoting = !!g.isQuoting;
    const label = quoting ? quoteWhere(g) : blockLabel(g);
    const par = !!g.isParallel;
    const ref = !!g.isReference;
    return (
      <View
        key={cardKey(g)}
        style={focus ? s.cardFocus : [s.card, par && s.cardParallel, quoting && s.cardQuoting, ref && s.cardReference]}
        testID={par ? 'parallel-group' : quoting ? 'quoting-group' : ref ? 'reference-group' : 'commentary-group'}
      >
        {focus ? (
          <View
            style={s.focusRow}
            accessibilityLabel={g.displayName}
            testID={par ? 'parallel-focus-row' : quoting ? 'quoting-focus-row' : ref ? 'reference-focus-row' : 'commentary-focus-row'}
          >
            {quoting ? (
              <>
                {quotingBadge()}
                <Text style={s.focusLabel} numberOfLines={1} testID="quoting-location">
                  {label}
                </Text>
              </>
            ) : par ? (
              <Text style={s.focusLabel} numberOfLines={1} testID="parallel-block">
                {`⇄ ${g.displayName} · ${label}`}
              </Text>
            ) : g.block ? (
              <>
                <Text style={s.focusLabel} numberOfLines={1} testID="commentary-block">
                  {label}
                </Text>
                {scopeBadge(g)}
              </>
            ) : (
              <Text style={s.focusLabel} numberOfLines={1}>
                {g.pending ? '…' : `${g.entries.length} קטעים`}
              </Text>
            )}
            {ref ? null : pinButton(g)}
            {openButton(g)}
          </View>
        ) : (
          <View style={s.cardHeader}>
            <Pressable
              onPress={() => setExpanded({ [expandKey(g)]: !open })}
              style={s.cardToggle}
              accessibilityRole="button"
              aria-expanded={open}
              accessibilityState={{ expanded: open }}
              accessibilityLabel={
                par
                  ? `${g.displayName}, ספר מקביל, ${label}`
                  : quoting
                    ? [g.displayName, QUOTING_LABEL, label || null, g.pending ? null : g.entries.length].filter((x) => x != null).join(', ')
                    : ref
                      ? [g.displayName, g.categoryLabel ?? null, g.pending ? null : g.entries.length].filter((x) => x != null).join(', ')
                      : [g.displayName, g.kind === 'targum' || g.isSource ? g.tier : null, g.pending ? null : g.entries.length].filter((x) => x != null).join(', ')
              }
              testID={par ? 'parallel-group-header' : quoting ? 'quoting-group-header' : ref ? 'reference-group-header' : 'commentary-group-header'}
            >
              <Text style={s.chevron}>{open ? '⌄' : '‹'}</Text>
              <Text
                style={[s.groupName, ref && s.groupNameReference, { fontFamily: font.bold }]}
                numberOfLines={1}
                testID={par ? 'parallel-group-name' : quoting ? 'quoting-group-name' : ref ? 'reference-group-name' : 'commentary-group-name'}
              >
                {g.displayName}
              </Text>
              {/* Only a different ROLE is badged (פרשנות מצטטת / מקבילים / תרגומים / מקור); every commentator looks the same. */}
              {quoting ? (
                <>
                  {quotingBadge()}
                  {/* Always visible: WHICH passage the commentary is really on ("פרק לז · פסוק ב"). */}
                  <Text style={s.inlineLabel} numberOfLines={1} testID="quoting-location">
                    {label}
                  </Text>
                </>
              ) : par || g.kind === 'targum' || g.isSource ? (
                <Text style={[s.tierTag, par ? s.tierParallel : s.tierRole]} numberOfLines={1} testID={par ? 'parallel-tier' : 'commentary-tier'}>
                  {par ? '⇄ מקביל' : g.tier}
                </Text>
              ) : null}
              {quoting ? null : (open || par) && g.block ? (
                // A parallel work always shows WHICH unit it is (or סימן יב / פרק א / פרשת נח).
                <Text style={s.inlineLabel} numberOfLines={1} testID={par ? 'parallel-block' : 'commentary-block'}>
                  {label}
                </Text>
              ) : (
                <View style={{ flex: 1 }} />
              )}
              {par ? null : scopeBadge(g)}
              {par || g.pending ? null : <Text style={s.groupCount}>{g.entries.length}</Text>}
            </Pressable>
            {/* A cross-reference is a book of its own, not a commentator: no ⭐. */}
            {ref ? null : pinButton(g)}
            {openButton(g)}
          </View>
        )}
        {open && g.pending ? (
          // Read right after the first frame (or at once, when opened / picked): a small spinner, never an empty card.
          <ActivityIndicator style={s.cardLoading} size="small" color={c.accent} testID="commentary-card-loading" />
        ) : open
          ? g.entries.map((e) => (
              <Pressable
                key={`${e.book_id}:${e.line}`}
                // A tap never opens the toolbar (reading / scrolling); only a long-press does. While selecting a tap toggles.
                onPress={() => (copyMode.selecting ? copyMode.toggle(entryKey(e)) : copyMode.state.mode === 'actions' ? copyMode.reset() : undefined)}
                onLongPress={() => (copyMode.selecting ? copyMode.rangeTo(entryKey(e), entryOrder()) : copyMode.openActions(entryKey(e)))}
                delayLongPress={450}
                style={[s.entry, g.block && e.direct ? { borderStartWidth: 3, borderStartColor: c.accent } : null, copyMode.marked(entryKey(e)) && { backgroundColor: c.accentSoft }]}
                testID={par ? 'parallel-entry' : quoting ? 'quoting-entry' : ref ? 'reference-entry' : e.direct && g.block ? 'commentary-entry-direct' : 'commentary-entry'}
              >
                {/* A block / parallel unit is named once in the card header: never repeated per paragraph. A quoting card
                    names each of its passages when it quotes from more than one. */}
                {quoting ? (
                  g.entries.length > 1 ? (
                    <Text style={s.entryPath} numberOfLines={1} testID="quoting-entry-location">
                      {quoteWhere(g, e)}
                    </Text>
                  ) : null
                ) : g.block || par ? null : (
                  <Text style={s.entryPath} numberOfLines={1}>
                    {formatCrumbs(e.toc_path, ' · ') || g.bookTitle}
                  </Text>
                )}
                <View style={s.entryRow}>
                  <RichText
                    html={entryHtml(e, showNikkud, showCantillation)}
                    fontSize={entrySize}
                    boldFamily={font.bold}
                    style={[entryTextStyle, { flex: 1 }]}
                    selectable={copyMode.selecting}
                  />
                </View>
              </Pressable>
            ))
          : null}
        {open && !par && g.block?.truncated && g.block.continueLine != null ? (
          <Pressable
            onPress={() => continueInBook(g)}
            style={s.continueBtn}
            accessibilityRole="button"
            accessibilityLabel={`המשך לקרוא את ${g.bookTitle} בספר`}
            testID="commentary-continue"
          >
            <Text style={s.openText}>המשך בספר ↗</Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  return (
    <View style={[s.pane, { height }]} testID="commentary-pane">
      <View {...grabberHandlers} style={s.grabberArea} accessibilityRole="adjustable" accessibilityLabel="שינוי גובה חלונית המפרשים" testID="commentary-grabber">
        <View style={s.grabber} />
      </View>

      <View style={s.header}>
        <Text style={s.title} numberOfLines={1} accessibilityLabel={titleA11y} testID="commentary-title">
          {/* "מפרשים (2) · מצטטים (1) · מקבילים (1)": direct commentaries, quoting commentary (פרשנות מצטטת, counted apart),
              parallel works, cross-references; a passage with parallel works only: "מקבילים (1)". The active filter is named by the dropdown
              trigger next to it. */}
          {titleText}
        </Text>
        <IconButton label="→" a11y="הפסקה הקודמת עם מפרשים" disabled={!hasPrev} onPress={onPrev} palette={c} testID="commentary-prev" />
        <IconButton label="←" a11y="הפסקה הבאה עם מפרשים" disabled={!hasNext} onPress={onNext} palette={c} testID="commentary-next" />
        {(pickerRows.length >= 2 || selection.length > 0) && !error ? (
          // Where the סנכרון toggle used to be (the drawer always follows the reading line now).
          <CommentatorPicker
            items={pickerRows}
            selection={selection}
            label={pickerLabel}
            palette={c}
            onAll={pickAll}
            onOnly={(g) => onPick(g, 'only')}
            onToggle={(g) => onPick(g, 'toggle')}
          />
        ) : null}
        {showTools && !error ? (
          <Pressable
            onPress={() => setToolsOpen((v) => !v)}
            hitSlop={6}
            style={[s.toolsToggle, toolsOpen && { backgroundColor: c.accentSoft }]}
            accessibilityRole="button"
            aria-expanded={toolsOpen}
            accessibilityState={{ expanded: toolsOpen }}
            accessibilityLabel={`${toolsOpen ? 'הסתר' : 'הצג'} חיפוש מפרש ופתיחת הכל${filtering ? ' (סינון פעיל)' : ''}`}
            testID="commentary-tools-toggle"
          >
            <SlidersIcon size={16} />
            {filtering && !toolsOpen ? <View style={[s.toolsDot, { borderColor: c.surface }]} testID="commentary-tools-badge" /> : null}
          </Pressable>
        ) : null}
        <IconButton label="✕" a11y="סגור מפרשים" onPress={onClose} palette={c} testID="commentary-close" />
      </View>

      <Collapsible open={showTools && !error && toolsOpen} style={s.tools} testID="commentary-tools">
          <View style={s.toolsRow}>
            <View style={s.filterBox}>
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder="חפש פרשן..."
                placeholderTextColor={c.textMuted}
                style={s.filterInput}
                autoCorrect={false}
                autoCapitalize="none"
                returnKeyType="search"
                accessibilityLabel="חפש פרשן"
                testID="commentary-filter"
              />
              {query ? (
                <Pressable onPress={() => setQuery('')} hitSlop={8} accessibilityLabel="נקה סינון" testID="commentary-filter-clear">
                  <Text style={s.clearText}>✕</Text>
                </Pressable>
              ) : null}
            </View>
            <Pressable
              onPress={toggleAll}
              disabled={!visible.length}
              style={s.toggleAll}
              accessibilityRole="button"
              accessibilityLabel={allExpanded ? 'כווץ את כל המפרשים' : 'פתח את כל המפרשים'}
              testID="commentary-toggle-all"
            >
              <Text style={s.toggleAllText}>{allExpanded ? 'כווץ הכל' : 'פתח הכל'}</Text>
            </Pressable>
          </View>
          {quotingTotal > 0 ? (
            // Persisted preference (commentaryStore.showQuoting): commentaries on OTHER passages that cite this one.
            <Pressable
              onPress={() => setShowQuoting(!showQuoting)}
              style={s.prefRow}
              accessibilityRole="switch"
              aria-checked={showQuoting}
              accessibilityState={{ checked: showQuoting }}
              accessibilityLabel={`${showQuoting ? 'הסתר' : 'הצג'} ${QUOTING_LABEL} (${quotingTotal})`}
              testID="commentary-quoting-toggle"
            >
              <View style={[s.prefBox, showQuoting && { backgroundColor: c.accent, borderColor: c.accent }]}>
                {showQuoting ? <Text style={s.prefTick}>✓</Text> : null}
              </View>
              <Text style={s.prefText} numberOfLines={1}>
                {`הצג ${QUOTING_LABEL} (${quotingTotal})`}
              </Text>
              <Text style={s.prefHint} numberOfLines={1}>
                פירוש על מקום שונה המצטט קטע זה
              </Text>
            </Pressable>
          ) : null}
      </Collapsible>

      {copyMode.state.mode !== 'idle' ? (
        <ParagraphToolbar
          style={s.copyBar}
          info={copyMode.state.mode === 'select' ? `${copyMode.state.keys.length} נבחרו` : null}
          actions={[
            ...(copyMode.state.mode === 'actions' && actionEntry
              ? [
                  {
                    key: 'open',
                    label: 'פתח בספר',
                    onPress: () => {
                      onOpenEntry({ bookId: actionEntry.book_id, bookTitle: actionEntry.book_title, line: actionEntry.line });
                      copyMode.reset();
                    },
                    testID: 'copy-open-in-book',
                    primary: true,
                  },
                ]
              : []),
            { key: 'plain', label: 'העתק', onPress: () => doCopy(false), testID: 'copy-plain' },
            { key: 'cite', label: 'העתק עם מקור', onPress: () => doCopy(true), testID: 'copy-with-citation', primary: copyMode.state.mode === 'select' },
            ...(copyMode.state.mode === 'actions' ? [{ key: 'select', label: 'בחירת טקסט', onPress: copyMode.startSelect, testID: 'copy-select' }] : []),
          ]}
          closeLabel={copyMode.state.mode === 'select' ? 'סיום' : undefined}
          onClose={copyMode.reset}
        />
      ) : null}

      {error ? (
        <Text style={s.message}>{error}</Text>
      ) : (loading && !data) || (!visible.length && !complete) ? (
        // Nothing to show YET (first frame, or a filter whose commentators are still being read): never an empty state.
        <ActivityIndicator style={{ marginTop: spacing.lg }} color={c.accent} testID="commentary-loading" />
      ) : !ranked.length ? (
        <View style={{ alignItems: 'center' }}>
          <Text style={s.message} testID="commentary-none">
            אין מפרשים לפסקה זו
          </Text>
          <MissingBooks bookId={bookId} line={line} />
          {quotingTotal > 0 && !showQuoting ? (
            // Only quoting commentary here, and the preference hides it: one tap turns it back on.
            <Pressable onPress={() => setShowQuoting(true)} style={[s.openBtn, { marginTop: spacing.sm }]} accessibilityRole="button" testID="commentary-quoting-show">
              <Text style={s.openText}>{`הצג ${QUOTING_LABEL} (${quotingTotal})`}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : !visible.length ? (
        <View style={{ alignItems: 'center' }}>
          <Text style={s.message} testID="commentary-empty">
            {selecting && !query.trim() ? 'אין פירוש של המפרשים שנבחרו לקטע זה' : 'אין פרשנים תואמים'}
          </Text>
          {selecting && !query.trim() ? (
            // Same book, the chosen commentators have nothing on THIS paragraph (others do): one tap shows everything
            // here; the filter stays for the next paragraphs.
            <Pressable
              onPress={() => setAllHere(key)}
              style={[s.openBtn, { marginTop: spacing.sm }]}
              accessibilityRole="button"
              testID="commentary-show-all-here"
            >
              <Text style={s.openText}>הצג את כל המפרשים לפסקה זו</Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => {
              setQuery('');
              setAllHere(null);
              clearSelection();
            }}
            style={[selecting && !query.trim() ? s.linkBtn : s.openBtn, { marginTop: spacing.sm }]}
            accessibilityRole="button"
            testID="commentary-filter-reset"
          >
            <Text style={selecting && !query.trim() ? s.linkText : s.openText}>{selecting && !query.trim() ? 'בטל את הסינון' : 'הצג את כל המפרשים'}</Text>
          </Pressable>
        </View>
      ) : (
        <>
        {overriding ? (
          <Pressable
            onPress={() => setAllHere(null)}
            style={s.overrideNote}
            accessibilityRole="button"
            accessibilityLabel={`מוצגים כל המפרשים לפסקה זו. חזרה לסינון: ${selection.length} מפרשים`}
            testID="commentary-override-note"
          >
            <Text style={s.overrideText} numberOfLines={1}>
              מוצגים כל המפרשים לפסקה זו
            </Text>
            <Text style={s.linkText}>חזרה לסינון</Text>
          </Pressable>
        ) : null}
        {/* Virtualized: only the cards around the visible area are mounted (a busy verse has 60-90 commentators);
            the rest mount in small batches after the first frame / while scrolling. */}
        <FlatList
          ref={listRef}
          data={rows}
          keyExtractor={rowKey}
          renderItem={({ item }) =>
            item.kind === 'quoting-section' ? (
              // Commentaries on OTHER passages that cite this one: after every direct commentary, before the parallels.
              <View style={s.sectionRow} accessibilityRole="header" testID="quoting-section">
                <Text style={[s.sectionTitle, s.sectionQuoting]} numberOfLines={1} testID="quoting-section-title">
                  {`${QUOTING_LABEL} (${item.count})`}
                </Text>
                <Text style={s.sectionHint} numberOfLines={1}>
                  מצטטים קטע זה ממקום אחר
                </Text>
              </View>
            ) : item.kind === 'reference-section' ? (
              // Linked books that are not commentaries, one section per category (shared/linkCategories.js), after everything else.
              <View style={s.sectionRow} accessibilityRole="header" testID="reference-section">
                <Text style={[s.sectionTitle, s.sectionReference]} numberOfLines={1} testID="reference-section-title">
                  {`${item.label} (${item.count})`}
                </Text>
                <Text style={s.sectionHint} numberOfLines={1}>
                  קישורים
                </Text>
              </View>
            ) : item.kind === 'section' ? (
              // Parallel works are independent books, not commentators: their own labelled section.
              <View style={s.sectionRow} testID="parallel-section">
                <Text style={s.sectionTitle} numberOfLines={1}>
                  {`⇄ מקבילים${data?.coordinate ? ' · ' + data.coordinate : ''}`}
                </Text>
                {hasOwn ? <Text style={s.sectionHint}>ספרים עצמאיים</Text> : null}
              </View>
            ) : (
              renderCard(item.g, focusMode)
            )
          }
          extraData={renderTick}
          ListFooterComponent={<MissingBooks bookId={bookId} line={line} />}
          initialNumToRender={4}
          maxToRenderPerBatch={4}
          updateCellsBatchingPeriod={40}
          windowSize={9}
          removeClippedSubviews={false}
          style={{ flex: 1, opacity: loading ? 0.5 : 1 }}
          contentContainerStyle={s.scroll}
          keyboardShouldPersistTaps="handled"
          testID="commentary-list"
        />
        </>
      )}
      {copyToast.toast}
    </View>
  );
}

function IconButton({
  label,
  a11y,
  onPress,
  disabled,
  palette,
  testID,
}: {
  label: string;
  a11y: string;
  onPress: () => void;
  disabled?: boolean;
  palette: Palette;
  testID?: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      hitSlop={6}
      style={[iconStyles.btn, { opacity: disabled ? 0.35 : 1 }]}
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ disabled: !!disabled }}
      testID={testID}
    >
      <Text style={[iconStyles.text, { color: palette.accent }]}>{label}</Text>
    </Pressable>
  );
}

const iconStyles = StyleSheet.create({
  btn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md },
  text: { fontSize: 20, fontWeight: '600' },
});

const createStyles = (c: Palette) =>
  StyleSheet.create({
    pane: {
      position: 'absolute',
      start: 0,
      end: 0,
      bottom: 0,
      backgroundColor: c.surface,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
      borderTopStartRadius: radius.lg,
      borderTopEndRadius: radius.lg,
      shadowColor: '#000',
      shadowOpacity: 0.12,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: -2 },
      elevation: 8,
    },
    grabberArea: { height: GRABBER_HEIGHT, alignItems: 'center', justifyContent: 'center', userSelect: 'none' },
    grabber: { width: 44, height: 4, borderRadius: 2, backgroundColor: c.border },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingStart: spacing.lg,
      paddingEnd: spacing.xs,
      height: 36,
      gap: 0,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
    },
    title: { flex: 1, fontSize: 14, fontWeight: '700', color: c.text, ...alignRight },
    toolsToggle: { width: 30, height: 30, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md },
    toolsDot: { position: 'absolute', top: 3, end: 3, width: 9, height: 9, borderRadius: 4.5, borderWidth: 1.5, backgroundColor: c.accent },
    message: { textAlign: 'center', marginTop: spacing.lg, fontSize: 15, color: c.textMuted },
    scroll: { paddingHorizontal: spacing.xs, paddingTop: spacing.xs, paddingBottom: spacing.lg, gap: spacing.xs },
    tools: {
      paddingHorizontal: spacing.md,
      paddingTop: spacing.xs + 2,
      paddingBottom: spacing.xs,
      gap: spacing.xs + 2,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
      backgroundColor: c.surface,
    },
    toolsRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    filterBox: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      height: 32,
      paddingHorizontal: spacing.sm,
      borderRadius: radius.md,
      backgroundColor: c.surfaceMuted,
      gap: spacing.xs,
    },
    filterInput: { flex: 1, fontSize: 14, color: c.text, paddingVertical: 0, height: 32, ...inputAlignRight },
    clearText: { fontSize: 13, color: c.textMuted, paddingHorizontal: 2 },
    toggleAll: { height: 32, paddingHorizontal: spacing.sm, justifyContent: 'center', borderRadius: radius.md, backgroundColor: c.accentSoft },
    toggleAllText: { fontSize: 12, fontWeight: '700', color: c.accent },
    linkBtn: { paddingHorizontal: spacing.sm, paddingVertical: 2 },
    linkText: { fontSize: 12, fontWeight: '600', color: c.accent, textDecorationLine: 'underline' },
    overrideNote: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, paddingVertical: spacing.xs, backgroundColor: c.accentSoft },
    overrideText: { flex: 1, fontSize: 12, color: c.text, ...alignRight },
    card: {
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      backgroundColor: c.surface,
      overflow: 'hidden',
    },
    cardHeader: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.surfaceMuted, height: 34, paddingEnd: spacing.xs, gap: 2 },
    cardFocus: { backgroundColor: c.surface },
    cardParallel: { borderStyle: 'dashed', borderColor: c.accent },
    cardLoading: { marginVertical: spacing.sm },
    sectionRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, height: 22, paddingHorizontal: spacing.sm, marginTop: spacing.xs },
    sectionTitle: { flex: 1, fontSize: 12, fontWeight: '700', color: c.accent, ...alignRight },
    sectionHint: { fontSize: 11, color: c.textMuted },
    focusRow: { flexDirection: 'row', alignItems: 'center', height: 28, paddingHorizontal: spacing.sm, gap: spacing.xs, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
    focusLabel: { flex: 1, fontSize: 12, fontWeight: '600', color: c.textMuted, ...alignRight },
    inlineLabel: { flex: 1, fontSize: 11, color: c.textMuted, ...alignRight },
    cardToggle: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.xs + 2, paddingStart: spacing.sm, height: 34, minWidth: 0 },
    chevron: { width: 14, textAlign: 'center', fontSize: 15, color: c.accent },
    groupName: { flexShrink: 0, maxWidth: '55%', fontSize: 15, fontWeight: '700', color: c.accent, writingDirection: 'rtl' },
    tierTag: {
      fontSize: 11,
      color: c.textMuted,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      borderRadius: radius.sm,
      paddingHorizontal: 6,
      paddingVertical: 1,
    },
    tierRole: { color: c.textMuted, borderColor: c.border },
    scopeTag: { flexShrink: 0, fontSize: 10, color: c.textMuted, backgroundColor: c.border, borderRadius: radius.sm, paddingHorizontal: 5, paddingVertical: 1, overflow: 'hidden' },
    continueBtn: { alignSelf: 'flex-start', marginHorizontal: spacing.sm, marginVertical: spacing.xs, paddingHorizontal: spacing.sm, paddingVertical: 4, borderRadius: radius.sm, backgroundColor: c.accentSoft },
    tierParallel: { color: c.accent, borderColor: c.accent, borderStyle: 'dashed' },
    // Quoting commentary: a subtle dotted frame + an italic-free muted badge (another passage's note, not this one's).
    cardQuoting: { borderStyle: 'dotted', borderColor: c.textMuted },
    tierQuoting: { flexShrink: 0, color: c.textMuted, borderColor: c.textMuted, borderStyle: 'dotted' },
    sectionQuoting: { color: c.textMuted },
    // Cross-references: a plain frame and a text-coloured name (a book of its own, not a commentator).
    cardReference: { borderColor: c.border },
    groupNameReference: { color: c.text },
    sectionReference: { color: c.text },
    prefRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 32 },
    prefBox: { width: 18, height: 18, borderRadius: 4, borderWidth: 1.5, borderColor: c.textMuted, alignItems: 'center', justifyContent: 'center' },
    prefTick: { fontSize: 12, fontWeight: '700', color: c.surface, lineHeight: 14 },
    prefText: { fontSize: 13, fontWeight: '600', color: c.text },
    prefHint: { flex: 1, fontSize: 11, color: c.textMuted, ...alignRight },
    groupCount: {
      minWidth: 22,
      textAlign: 'center',
      fontSize: 12,
      fontWeight: '700',
      color: c.accent,
      backgroundColor: c.accentSoft,
      borderRadius: 11,
      paddingHorizontal: 6,
      paddingVertical: 2,
      overflow: 'hidden',
    },
    pinBtn: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
    pinText: { fontSize: 17, color: c.textMuted },
    entry: { paddingHorizontal: spacing.sm, paddingVertical: spacing.xs, gap: 2 },
    entryRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
    entryPath: { flex: 1, fontSize: 12, color: c.textMuted, ...alignRight },
    copyBar: { marginHorizontal: spacing.sm, marginVertical: spacing.xs },
    openBtn: { paddingHorizontal: spacing.sm, paddingVertical: 2, borderRadius: radius.sm, backgroundColor: c.accentSoft },
    openText: { fontSize: 12, fontWeight: '600', color: c.accent },
    // Parallel works: the prominent action is to open the parallel סימן / פרק / פרשה itself.
    openBtnParallel: { paddingHorizontal: spacing.sm, height: 24, justifyContent: 'center', borderRadius: radius.sm, backgroundColor: c.accent },
    openTextParallel: { fontSize: 12, fontWeight: '700', color: c.surface },
    entryText: { color: c.text, writingDirection: 'rtl', textAlign: 'justify', includeFontPadding: true },
  });
