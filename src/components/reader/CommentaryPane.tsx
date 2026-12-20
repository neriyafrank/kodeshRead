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
 *    each commentator for the selected verse / amud / seif — every דיבור המתחיל, untruncated. From a
 *    commentary, the same drawer shows the base text of its unit;
 *  - explicit Otzaria line links (`links`); paragraphs a link file points at exactly are
 *    marked inside their block.
 *
 * Text-first cards: the header is one calm row, chevron + commentator name at the start (right), ⭐ at the end (left);
 * no count badge, no boxed buttons. A DIRECT commentary never repeats the passage being read ("פרק מה · פסוק כח": it is on
 * this segment by definition; screen readers still hear it in the header's label); only a card on ANOTHER place names it
 * (quoting commentary, a parallel work, a cross-reference). "פתח בספר" is no header button: a LONG-PRESS on a paragraph of
 * a card opens the paragraph toolbar (פתח בספר / העתק / העתק עם מקור / בחירת טקסט, ✕ = cancel) and "פתח בספר" opens THAT
 * paragraph's own book + line (one commentator with several notes: the pressed one). A tap / a drag never navigates (the
 * list's scroll cancels a press), and the same action is an accessibility action of the paragraph (`open-in-book`).
 *
 * - Drag the grabber to resize (persisted as a share of the reader height); tap it
 *   to toggle between a short and a tall drawer.
 * - ‹ / › step to the previous / next paragraph with commentaries (the text follows).
 * - The drawer always follows the reading line while the user scrolls the text (BookReader; no סנכרון toggle).
 *
 * Quoting commentary ("פרשנות מצטטת", shared/quotingCommentary.js): a commentary on ANOTHER passage that cites this one
 * (reading בראשית לט:ז, רש"י on לז:ב) is never merged into the commentator's direct card: it gets its own card, badged
 * `פרשנות מצטטת` with the passage it is really on. Quoting cards are ALWAYS part of the drawer (no show / hide switch):
 * after every direct commentary and before the parallel works, under the `פרשנים מצטטים (N)` section header, which a
 * horizontal rule (`quoting-divider`) separates from the direct cards above it (no rule when the paragraph has only
 * quoting commentary: the header then sits at the top). The title counts them apart.
 *
 * Cross-references (shared/linkCategories.js): linked books that are not commentaries (a midrash on the verse, the Talmud /
 * a halacha work / a responsum citing it, another Tanakh book, a dictionary ...) come last, one section per category
 * (`מדרש (3)`, `הלכה (2)` ... in Sefaria's order), folded by default, without ⭐ and never in the commentator dropdown; the
 * title counts them as `קישורים (N)`.
 */
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  StyleSheet,
  Text,
  TextInput,
  View,
  type AccessibilityActionEvent,
  type GestureResponderEvent,
} from 'react-native';
import { Pressable } from '../Pressable';

import { formatCopy } from '../../../shared/copyFormat';
import { groupKey, type CommentaryGroup, type LinkedEntry } from '../../../shared/commentary';
import { createCommentaryLoad, type CommentaryLoad, type CommentarySnapshot } from '../../../shared/commentaryLoad';
import {
  defaultExpandedKeys,
  expandKey,
  bulkToggleState,
  filterCommentaries,
  kindCounts,
  pickerItems,
  rankCommentaries,
  referenceSections,
  scopeSelection,
  selectCommentaries,
  selectionLabel,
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
import { ChevronIcon, SlidersIcon } from '../Icons';
import { RichText } from '../RichText';
import { isUndividedSimanBook, stripSoleSeif } from '../../../shared/undividedSiman';
import { formatCrumbs, tocCrumbs } from '../../../shared/tocNormalize';

type RankedGroup = Ranked<CommentaryGroup>;
type ListRow =
  | { kind: 'section' }
  | { kind: 'quoting-section'; count: number; divider: boolean }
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
/** Accessibility action of a commentary paragraph: "פתח בספר" (the long-press toolbar's first action). */
const ENTRY_OPEN_ACTION = 'open-in-book';
/** Line height shared by a card header's text line and its ⭐ (so both sit on one line, centred alike). */
const HEADER_LINE = 22;
/**
 * The texts of a card header (name, role, scope, place) as spans of ONE text line: they share its baseline, so a 15 px name and
 * an 12 px role name in another font sit at the same height (separate boxes were each centred on their own font metrics).
 */
const inlineParts = (parts: ReactNode[]) =>
  parts.filter(Boolean).map((p, i) => (
    <Fragment key={i}>
      {i ? '\u2002' : ''}
      {p}
    </Fragment>
  ));
/** Header of the drawer's quoting commentary section (the cards keep their `פרשנות מצטטת` badge). */
const QUOTING_SECTION_LABEL = 'פרשנים מצטטים';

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
  // Quoting commentary is always included (its own section after the direct cards, see the rows below).
  const ranked = useMemo(() => rankCommentaries(groups ?? [], { pinned, context: { title: bookTitle } }), [groups, pinned, bookTitle]);
  const quotingTotal = useMemo(() => ranked.filter((g) => g.isQuoting).length, [ranked]);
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
  // (A quoting card has its own key: folding רש"י's quoting card never folds its direct one; quoting cards start open.)
  const isExpanded = (g: RankedGroup) => expandedOverrides[expandKey(g)] ?? (selecting || defaults.has(expandKey(g)));
  // The bulk "סגור הכל" / "פתח הכל" button reads the cards as they are RENDERED (focus mode shows its card open): any open
  // card -> סגור הכל, all folded -> פתח הכל. Derived every render, so a new paragraph / book / filter or a card tapped by hand
  // is reflected at once.
  const bulk = bulkToggleState(visible, (g) => focusMode || isExpanded(g));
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
  const toggleAll = () => setExpanded(bulk.patch);
  const filtering = !!query.trim();
  // A paragraph with quoting commentary has two sections of cards: the sliders (name filter + סגור הכל / פתח הכל) are offered
  // even below TOOLS_MIN_GROUPS cards.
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

  /**
   * "פתח בספר" of ONE paragraph (long-press toolbar / accessibility action): its own book and line, so a commentator with
   * several notes on this segment opens at the note that was pressed. Back returns here (BookReader: readerReturn).
   */
  const openEntryInBook = (e: LinkedEntry) => {
    copyMode.reset();
    onOpenEntry({ bookId: e.book_id, bookTitle: e.book_title, line: e.line });
  };
  /** Screen readers / automation: the paragraph's long-press menu, or "פתח בספר" directly. */
  const entryA11yActions = [
    { name: 'longpress', label: 'פעולות לפסקה' },
    { name: ENTRY_OPEN_ACTION, label: 'פתח בספר' },
  ];
  const onEntryA11yAction = (e: LinkedEntry) => (ev: AccessibilityActionEvent) => {
    if (ev.nativeEvent.actionName === ENTRY_OPEN_ACTION) openEntryInBook(e);
    else if (ev.nativeEvent.actionName === 'longpress') copyMode.openActions(entryKey(e));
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
      <Text style={s.scopeTag} accessibilityLabel={`קישור ${g.block.scope}`} testID="commentary-scope">
        {g.block.scope}
      </Text>
    ) : null;

  /** The commentary's own heading path ("דף ב. · שורה ה"); the book name is already visible. */
  const blockLabel = (g: RankedGroup) =>
    g.isParallel && g.block ? g.block.refKey : g.block ? formatCrumbs(g.entries[0]?.toc_path ?? stripSoleSeif(g.block.refKey, readBook).replace(/\|/g, ' > '), ' · ') : '';

  const pinButton = (g: RankedGroup) => (
    <Pressable
      onPress={() => togglePinned(g.key)}
      hitSlop={10}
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

  // Rows of the virtualized card list: the quoting commentary, the parallel works and each cross-reference category get
  // their own section header before the first of them.
  const rows = useMemo(() => {
    const out: ListRow[] = [];
    const quoting = visible.filter((g) => g.isQuoting).length;
    const refSections = new Map(referenceSections(visible).map((x) => [x.category, x]));
    visible.forEach((g, i) => {
      // The rule separates the section from the direct cards above it; quoting cards first (nothing direct) = header only.
      if (g.isQuoting && !focusMode && (i === 0 || !visible[i - 1].isQuoting)) out.push({ kind: 'quoting-section', count: quoting, divider: i > 0 });
      if (g.isParallel && !focusMode && (i === 0 || !visible[i - 1].isParallel)) out.push({ kind: 'section' });
      const sec = g.isReference && g.category ? refSections.get(g.category) : undefined;
      if (sec && !focusMode && (i === 0 || visible[i - 1].category !== g.category || !visible[i - 1].isReference)) out.push({ kind: 'reference-section', ...sec });
      out.push({ kind: 'card', g });
    });
    return out;
  }, [visible, focusMode]);
  // Cells re-render with the pane (expansion, copy marks, typography): only the mounted ones exist.
  const renderTick = {};

  // `focus`: one commentator isolated in the dropdown -> no card chrome and no repeated name; just a slim row above the text.
  /** The `פרשנות מצטטת` badge of a quoting card. */
  const quotingBadge = () => (
    <Text style={[s.tierTag, s.tierQuoting]} testID="quoting-badge">
      {QUOTING_LABEL}
    </Text>
  );

  const renderCard = (g: RankedGroup, focus: boolean) => {
    const open = focus || isExpanded(g);
    const quoting = !!g.isQuoting;
    const par = !!g.isParallel;
    const ref = !!g.isReference;
    // A DIRECT commentary is on the segment being read: its own heading path ("פרק מה · פסוק כח", "דף ב. · שורה ה")
    // repeats that segment, so it is not shown (only read out in the header's accessibility label). A card on ANOTHER
    // place names it: quoting commentary, a parallel work's unit, a cross-reference's block.
    const direct = !quoting && !par && !ref;
    const label = quoting ? quoteWhere(g) : blockLabel(g);
    const where = direct ? '' : quoting ? label : (open || par) && g.block ? label : '';
    const whereId = par ? 'parallel-block' : ref ? 'reference-block' : 'quoting-location';
    // Explicit links without a block: each paragraph names where it is only when they come from different places.
    const onePlace = g.entries.every((e) => e.toc_path === g.entries[0]?.toc_path);
    const entryPaths = !quoting && !par && !g.block && !(direct && onePlace);
    const roleTag = quoting ? (
      quotingBadge()
    ) : par || g.kind === 'targum' || g.isSource ? (
      // Only a different ROLE is named (פרשנות מצטטת / מקביל / תרגומים / מקור), as quiet text; every commentator looks the same.
      <Text style={[s.tierTag, par && s.tierParallel]} testID={par ? 'parallel-tier' : 'commentary-tier'}>
        {par ? '⇄ מקביל' : g.tier}
      </Text>
    ) : null;
    const whereText = where ? (
      <Text style={focus ? s.focusLabel : s.inlineLabel} testID={whereId}>
        {par && focus ? `⇄ ${g.displayName} · ${where}` : where}
      </Text>
    ) : null;
    return (
      <View
        key={cardKey(g)}
        style={focus ? s.cardFocus : [s.card, par && s.cardParallel, quoting && s.cardQuoting, ref && s.cardReference]}
        testID={par ? 'parallel-group' : quoting ? 'quoting-group' : ref ? 'reference-group' : 'commentary-group'}
      >
        {focus ? (
          // One commentator isolated in the dropdown: no card chrome, no repeated name; a slim row (role / place, ⭐).
          <View
            style={s.focusRow}
            accessibilityLabel={g.displayName}
            testID={par ? 'parallel-focus-row' : quoting ? 'quoting-focus-row' : ref ? 'reference-focus-row' : 'commentary-focus-row'}
          >
            <Text style={s.headerLine} numberOfLines={1} testID="commentary-header-line">
              {inlineParts([quoting ? quotingBadge() : null, direct ? scopeBadge(g) : null, whereText])}
            </Text>
            {ref ? null : pinButton(g)}
          </View>
        ) : (
          // One calm row: chevron + name at the start (right), ⭐ at the end (left). No count, no boxed buttons.
          <View style={s.cardHeader} testID={par ? 'parallel-card-header' : quoting ? 'quoting-card-header' : ref ? 'reference-card-header' : 'commentary-card-header'}>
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
                    ? [g.displayName, QUOTING_LABEL, label || null].filter(Boolean).join(', ')
                    : ref
                      ? [g.displayName, g.categoryLabel ?? null].filter(Boolean).join(', ')
                      : [g.displayName, g.kind === 'targum' || g.isSource ? g.tier : null, label || null, g.block?.coarse ? g.block.scope : null].filter(Boolean).join(', ')
              }
              accessibilityHint="לחיצה ארוכה על פסקה: פתח בספר"
              testID={par ? 'parallel-group-header' : quoting ? 'quoting-group-header' : ref ? 'reference-group-header' : 'commentary-group-header'}
            >
              {/* ∨ open; turned to point along the reading direction (‹) when folded. */}
              <View style={[s.chevron, !open && s.chevronFolded]} testID="commentary-chevron">
                <ChevronIcon up size={14} color={c.textMuted} />
              </View>
              {/* Name, role, scope and place: spans of one line (one baseline); the place is what an overflow cuts. */}
              <Text style={s.headerLine} numberOfLines={1} testID="commentary-header-line">
                {inlineParts([
                  <Text
                    key="name"
                    style={[s.groupName, ref && s.groupNameReference, { fontFamily: font.bold }]}
                    testID={par ? 'parallel-group-name' : quoting ? 'quoting-group-name' : ref ? 'reference-group-name' : 'commentary-group-name'}
                  >
                    {g.displayName}
                  </Text>,
                  roleTag,
                  par ? null : scopeBadge(g),
                  whereText,
                ])}
              </Text>
            </Pressable>
            {/* A cross-reference is a book of its own, not a commentator: no ⭐. */}
            {ref ? null : pinButton(g)}
          </View>
        )}
        {open && g.pending ? (
          // Read right after the first frame (or at once, when opened / picked): a small spinner, never an empty card.
          <ActivityIndicator style={s.cardLoading} size="small" color={c.accent} testID="commentary-card-loading" />
        ) : open
          ? g.entries.map((e) => (
              <Pressable
                key={`${e.book_id}:${e.line}`}
                // A tap never opens the toolbar (reading / scrolling); only a long-press does, and its "פתח בספר" opens THIS
                // paragraph. A drag of the list cancels the press (no accidental navigation). While selecting a tap toggles.
                onPress={() => (copyMode.selecting ? copyMode.toggle(entryKey(e)) : copyMode.state.mode === 'actions' ? copyMode.reset() : undefined)}
                onLongPress={() => (copyMode.selecting ? copyMode.rangeTo(entryKey(e), entryOrder()) : copyMode.openActions(entryKey(e)))}
                delayLongPress={450}
                unstable_pressDelay={120}
                accessibilityHint="לחיצה ארוכה: פתח בספר, העתק"
                accessibilityActions={entryA11yActions}
                onAccessibilityAction={onEntryA11yAction(e)}
                style={({ pressed }) => [
                  s.entry,
                  g.block && e.direct ? { borderStartWidth: 3, borderStartColor: c.accent } : null,
                  pressed && !copyMode.selecting ? { backgroundColor: c.surfaceMuted } : null,
                  copyMode.marked(entryKey(e)) && { backgroundColor: c.accentSoft },
                ]}
                testID={par ? 'parallel-entry' : quoting ? 'quoting-entry' : ref ? 'reference-entry' : e.direct && g.block ? 'commentary-entry-direct' : 'commentary-entry'}
              >
                {/* A block / parallel unit is never named per paragraph. A quoting card names each of its passages when it
                    quotes from more than one; explicit links name theirs only when they come from different places. */}
                {quoting ? (
                  g.entries.length > 1 ? (
                    <Text style={s.entryPath} numberOfLines={1} testID="quoting-entry-location">
                      {quoteWhere(g, e)}
                    </Text>
                  ) : null
                ) : entryPaths ? (
                  <Text style={s.entryPath} numberOfLines={1} testID="commentary-entry-location">
                    {formatCrumbs(e.toc_path, ' · ') || g.bookTitle}
                  </Text>
                ) : null}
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
              accessibilityLabel={bulk.a11yLabel}
              aria-expanded={bulk.action === 'collapse'}
              accessibilityState={{ expanded: bulk.action === 'collapse', disabled: !visible.length }}
              testID="commentary-toggle-all"
            >
              <Text style={s.toggleAllText}>{bulk.label}</Text>
            </Pressable>
          </View>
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
              // Commentaries on OTHER passages that cite this one: always shown, after every direct commentary, before the
              // parallels. A full-width rule above the header marks the transition (none when nothing direct precedes it).
              <View style={s.quotingSection} testID="quoting-section">
                {item.divider ? <View style={s.quotingRule} testID="quoting-divider" /> : null}
                <View style={s.sectionRow} accessibilityRole="header" accessibilityLabel={`${QUOTING_SECTION_LABEL}, ${item.count}`}>
                  <Text style={[s.sectionTitle, s.sectionQuoting]} numberOfLines={1} testID="quoting-section-title">
                    {`${QUOTING_SECTION_LABEL} (${item.count})`}
                  </Text>
                  <Text style={s.sectionHint} numberOfLines={1}>
                    מצטטים קטע זה ממקום אחר
                  </Text>
                </View>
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
    // The card header: one quiet row on the card's own background (no shaded bar, no boxed controls).
    cardHeader: { flexDirection: 'row', alignItems: 'center', minHeight: 40, paddingEnd: spacing.xs, gap: 2 },
    cardFocus: { backgroundColor: c.surface },
    cardParallel: { borderStyle: 'dashed', borderColor: c.accent },
    cardLoading: { marginVertical: spacing.sm },
    sectionRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, height: 22, paddingHorizontal: spacing.sm, marginTop: spacing.xs },
    sectionTitle: { flex: 1, fontSize: 12, fontWeight: '700', color: c.accent, ...alignRight },
    sectionHint: { fontSize: 11, color: c.textMuted },
    focusRow: { flexDirection: 'row', alignItems: 'center', height: 28, paddingHorizontal: spacing.sm, gap: spacing.xs, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
    // One header line: every text in it is a span on the same baseline (see inlineParts).
    headerLine: { flex: 1, minWidth: 0, lineHeight: HEADER_LINE, ...alignRight },
    focusLabel: { fontSize: 12, fontWeight: '600', color: c.textMuted },
    inlineLabel: { fontSize: 12, color: c.textMuted },
    cardToggle: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.xs + 2, paddingStart: spacing.sm, paddingVertical: spacing.sm, minHeight: 40, minWidth: 0 },
    // `top: -2`: on the letters' optical middle (above the line box centre, where the baseline-aligned letters sit).
    chevron: { width: 14, height: 14, top: -2, alignItems: 'center', justifyContent: 'center', opacity: 0.8 },
    // Folded: ∨ turned a quarter clockwise = pointing left, the reading direction of an RTL row (a rotation, never mirrored).
    chevronFolded: { transform: [{ rotate: '90deg' }] },
    groupName: { fontSize: 15, fontWeight: '700', color: c.accent },
    // Role / scope names: quiet text beside the name, never a boxed badge.
    tierTag: { fontSize: 12, color: c.textMuted },
    scopeTag: { fontSize: 12, color: c.textMuted },
    continueBtn: { alignSelf: 'flex-start', marginHorizontal: spacing.sm, marginVertical: spacing.xs, paddingHorizontal: spacing.sm, paddingVertical: 4, borderRadius: radius.sm, backgroundColor: c.accentSoft },
    tierParallel: { color: c.accent },
    // Quoting commentary: a subtle dotted frame + a muted role name (another passage's note, not this one's).
    cardQuoting: { borderStyle: 'dotted', borderColor: c.textMuted },
    tierQuoting: { color: c.textMuted },
    sectionQuoting: { color: c.text },
    // "פרשנים מצטטים" section: a clear full-width rule between the direct cards and the quoting ones.
    quotingSection: { marginTop: spacing.sm },
    quotingRule: { height: 1.5, marginHorizontal: spacing.sm, marginBottom: spacing.xs, borderRadius: 1, backgroundColor: c.textMuted, opacity: 0.45 },
    // Cross-references: a plain frame and a text-coloured name (a book of its own, not a commentator).
    cardReference: { borderColor: c.border },
    groupNameReference: { color: c.text },
    sectionReference: { color: c.text },
    // The ⭐ sits on the name's line with a comfortable hit target (hitSlop), no frame.
    pinBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
    pinText: { fontSize: 17, lineHeight: HEADER_LINE, color: c.textMuted },
    entry: { paddingHorizontal: spacing.sm, paddingVertical: spacing.xs, gap: 2 },
    entryRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
    entryPath: { flex: 1, fontSize: 12, color: c.textMuted, ...alignRight },
    copyBar: { marginHorizontal: spacing.sm, marginVertical: spacing.xs },
    openBtn: { paddingHorizontal: spacing.sm, paddingVertical: 2, borderRadius: radius.sm, backgroundColor: c.accentSoft },
    openText: { fontSize: 12, fontWeight: '600', color: c.accent },
    entryText: { color: c.text, writingDirection: 'rtl', textAlign: 'justify', includeFontPadding: true },
  });
