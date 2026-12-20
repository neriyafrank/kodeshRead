/**
 * Book table of contents as RTL cascading columns (shared/tocColumns.js).
 *
 *   [ פסוק א..לא ]  [ פרק א..נ ]     <- rightmost: top-level divisions
 *
 * Tapping a division highlights it and fills the column to its LEFT with its sub-items (deeper
 * heading levels open further columns). A division without sub-headings but with inline verses
 * ("(א) ..." lines, Otzaria Tanach) opens a verse column. Each column is its own FlatList, so a
 * 176-verse chapter never pushes the other chapters away. Tapping a leaf (or "לתחילת …" atop a
 * column) jumps there.
 *
 * Opens synced to the reading position (current chapter and verse pre-selected and scrolled into
 * view). A filter box jumps by name or gematria ("כה", "25", "סימן שכח", "ב ג" = chapter + verse).
 *
 * Narrow screens: a slide-over drawer that closes after a jump. Wide screens (`docked`): a panel
 * beside the text that stays open.
 *
 * Fit to content: every column is as wide as its widest label (shared/tocColumns.tocColumnWidth,
 * 108-220px), and the drawer / panel is the sum of the open columns (at least MIN_PANEL_WIDTH,
 * at most 85% of a phone screen / 42% of a tablet screen; beyond that the columns scroll). A
 * single-level book gets a single slim column; opening a 2nd / 3rd column widens the drawer
 * (animated) only as much as the new column needs.
 *
 * All labels sit flush against the right edge (`alignRight`, src/lib/direction.ts) with the
 * sub-level arrow "‹" at the left edge.
 *
 * Chumash books (בראשית..דברים) get a compact פרקים | פרשות switch (persisted): in פרשות mode the
 * right column lists the book's parshiot and the selected parsha opens its aliyot (ראשון..מפטיר)
 * to the left, each jumping to its exact verse (shared/torahParshiot.js).
 *
 * The drawer navigates the current book only ("לימוד יומי" lives on the Library screen).
 */
import { Fragment, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ActivityIndicator, FlatList, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions, type LayoutChangeEvent, type ScrollViewInstance } from 'react-native';
import { Pressable } from '../Pressable';

import { normalizeHebrew } from '../../../shared/hebrew';
import { groupTocTree } from '../../../shared/halachaTopics';
import { inlineUnitWord } from '../../../shared/refAlign';
import { tocInlineUnits } from '../../../shared/undividedSiman';
import { partBookTitle, partByTitle, partsFromNodes, scopeTocNodes } from '../../../shared/bookParts';
import {
  buildTocTree,
  fetchInlineVerses,
  filterToc,
  fitColumnWidths,
  startRowByLines,
  startRowNeeded,
  hasChildren,
  nodeEnd,
  nodeTrail,
  pathForLine,
  tocColumnWidth,
  tocColumns,
  tocListMode,
  tocPanelWidth,
  tocScrollOffset,
  verseForLine,
  type InlineVerse,
  type TocTree,
} from '../../../shared/tocColumns';
import { parshaForLine, type ChumashBook, type ResolvedParsha } from '../../../shared/torahParshiot';
import { useLibrary } from '../../db/LibraryContext';
import { useChumashBook, useResolvedParshiot } from '../../services/parshiotNav';
import { tocCache } from '../../services/readerCaches';
import { runAfterRender } from '../../lib/perf';
import { useLearning } from '../../state/learningStore';
import { LEFT_CHEVRON, alignRight, inputAlignRight, nativeDir, setWebDir } from '../../lib/direction';
import { radius, spacing, useAppTheme, useThemedStyles, type Palette } from '../../theme';
import { SideDrawer } from '../Overlay';

interface TocNode {
  id: number;
  parent_id: number | null;
  level: number;
  title: string;
  ref_key: string;
  start_line: number;
  /** A topic header added by shared/halachaTopics.groupTocTree (long names wrap to two lines instead of truncating). */
  synthetic?: boolean;
}

interface Props {
  visible: boolean;
  bookId: number;
  bookTitle: string;
  /** One part of the one-book Tur (the tab's part, shared/bookParts.js): only that part's TOC, its lines as the range. */
  part?: string | null;
  currentLine: number;
  onClose: () => void;
  onSelect: (line: number) => void;
  /** Wide screens: render as a panel beside the text (stays open after a jump). */
  docked?: boolean;
}

type TocData = { bookId: number; part: string | null; tree: TocTree<TocNode>; grouped: TocTree<TocNode> | null; total: number };
const tocKey = (bookId: number, part?: string | null) => (part ? `${bookId}:${part}` : String(bookId));

type LibraryDb = ReturnType<typeof useLibrary>['adapter'];
type BookIndexLike = ReturnType<typeof useLibrary>['bookIndex'];

/**
 * The TOC of one book (or one Tur part), built once per library generation and kept in `tocCache` (a concurrent
 * call shares the running load). Used by the drawer and by `prefetchToc`.
 */
function loadTocData(adapter: LibraryDb, bookIndex: BookIndexLike, bookId: number, bookTitle: string, part: string | null): Promise<TocData> {
  const known = bookIndex.books.get(bookId);
  return tocCache.get(adapter, tocKey(bookId, part), async (): Promise<TocData> => {
    const a = adapter.forBook(bookId);
    const [list, b] = await Promise.all([
      a.all<TocNode>('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ? ORDER BY start_line, level', [bookId]),
      // The line count is in the in-memory book index; the query is only a fallback.
      known ? Promise.resolve([{ total_lines: known.totalLines }]) : a.all<{ total_lines: number }>('SELECT total_lines FROM books WHERE id = ?', [bookId]),
    ]);
    let total = b[0]?.total_lines ?? 0;
    // A Tur part: its own rows only (the part heading / empty wrapper gone), its last line as the end.
    const scope = part ? partByTitle(partsFromNodes(list, total), part) : null;
    if (scope) total = scope.end;
    const tree = buildTocTree(scope ? scopeTocNodes(list, scope) : list);
    // Shulchan Aruch / Tur with topic data: a second, grouped view (הלכות topics -> simanim); null = plain TOC only.
    const grouped = groupTocTree(tree, { title: scope ? partBookTitle(bookTitle, scope.title) : bookTitle, categoryPath: known?.categoryPath });
    return { bookId, part, tree, grouped: grouped !== tree ? grouped : null, total };
  }) as Promise<TocData>;
}

/**
 * Warms the TOC cache for a book (background: the reader once it is idle, the TOC button on press-in). Never throws;
 * a cached book costs nothing.
 */
export function prefetchToc(adapter: LibraryDb, bookIndex: BookIndexLike, bookId: number, bookTitle: string, part?: string | null): void {
  if (tocCache.peek(adapter, tocKey(bookId, part || null))) return;
  loadTocData(adapter, bookIndex, bookId, bookTitle, part || null).catch(() => undefined);
}

const ROW_H = 44;
/** Narrowest drawer / panel: keeps the title, filter box and close button usable. */
export const MIN_PANEL_WIDTH = 200;
/** Widest drawer / panel, as a share of the screen width. */
export const DRAWER_WIDTH_RATIO = 0.85;
export const DOCKED_WIDTH_RATIO = 0.42;

// Row / header metrics, shared by the styles and the width estimate.
const ROW_FONT = 15;
const ROW_CHROME = spacing.md + spacing.sm + spacing.xs + 6; // paddings + gap + slack
const CHEVRON_SPACE = 14;
const HEAD_FONT = 13;
const HEAD_CHROME = spacing.md * 2 + 4;
const DIRECT_CHROME = spacing.sm * 2 + spacing.md * 2 + 6;
const REF_FONT = 12;

export function TocDrawer({ visible, docked, onClose, ...rest }: Props) {
  const s = useThemedStyles(createStyles);
  const { width: screenWidth } = useWindowDimensions();
  // Desired width reported by the columns (null until the TOC is loaded).
  const [fit, setFit] = useState<number | null>(null);
  const cap = Math.floor(screenWidth * (docked ? DOCKED_WIDTH_RATIO : DRAWER_WIDTH_RATIO));
  const width = tocPanelWidth([fit ?? MIN_PANEL_WIDTH], { min: MIN_PANEL_WIDTH, cap });
  if (docked) {
    if (!visible) return null;
    // Docked: the width snaps (animating it would re-wrap the text beside it on every frame).
    return (
      <View style={[s.docked, { width }]} testID="toc-drawer">
        <TocPanel {...rest} cap={cap} onFitWidth={setFit} onClose={onClose} docked />
      </View>
    );
  }
  return (
    <SideDrawer visible={visible} onClose={onClose} testID="toc-drawer" maxWidth={cap} widthRatio={1} width={width}>
      {visible ? <TocPanel {...rest} cap={cap} onFitWidth={setFit} onClose={onClose} /> : null}
    </SideDrawer>
  );
}

type PanelProps = Omit<Props, 'visible'> & { cap: number; onFitWidth: (w: number) => void };

function TocPanel({ bookId, bookTitle, part: tabPart, currentLine, onClose, onSelect, cap, onFitWidth, docked }: PanelProps) {
  const part = tabPart || null;
  const s = useThemedStyles(createStyles);
  const { adapter, bookIndex } = useLibrary();
  const chumash = useChumashBook(bookId, bookTitle);
  const tocMode = useLearning((x) => x.tocMode);
  const setTocMode = useLearning((x) => x.setTocMode);
  const parshiotMode = !!chumash && tocMode === 'parshiot';
  const halachaMode = useLearning((x) => x.halachaMode);
  const setHalachaMode = useLearning((x) => x.setHalachaMode);
  const jump = (line: number) => {
    onSelect(line);
    if (!docked) onClose();
  };
  // Cached per library generation (src/services/readerCaches.ts): re-opening the drawer renders the tree at once, and
  // the reader prefetches the active book's TOC once it is idle (and on press-in of the TOC button), so a first open
  // usually renders from the cache too.
  const [loaded, setLoaded] = useState<TocData | null>(null);
  const data = (tocCache.peek(adapter, tocKey(bookId, part)) as TocData | undefined) ?? loaded;

  useEffect(() => {
    if (tocCache.peek(adapter, tocKey(bookId, part))) return;
    let alive = true;
    // Not cached: the drawer (header + loading row) slides in first; the query and the tree build start after that
    // frame painted, so the opening animation never waits for them.
    runAfterRender(() => {
      if (!alive) return;
      loadTocData(adapter, bookIndex, bookId, bookTitle, part).then(
        (next) => alive && setLoaded(next),
        // A failed read shows the empty state instead of an endless spinner (and is retried on the next open).
        () => alive && setLoaded({ bookId, part, tree: buildTocTree<TocNode>([]), grouped: null, total: 0 }),
      );
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, part, adapter]);

  const ready = data?.bookId === bookId && data.part === part ? data : null;
  // One segmented switch for both kinds of book: Chumash (פרקים | פרשות) and Shulchan Aruch / Tur with topic data (סימנים | קבצי הלכות).
  const topicsMode = !!ready?.grouped && halachaMode === 'topics';
  const modeOptions: { options: readonly (readonly [string, string])[]; active: string; set: (m: string) => void } | null = chumash
    ? { options: [['chapters', 'פרקים'], ['parshiot', 'פרשות']], active: parshiotMode ? 'parshiot' : 'chapters', set: (m) => setTocMode(m as 'chapters' | 'parshiot') }
    : ready?.grouped
      ? { options: [['simanim', 'סימנים'], ['topics', 'נושאים']], active: topicsMode ? 'topics' : 'simanim', set: (m) => setHalachaMode(m as 'simanim' | 'topics') }
      : null;
  return (
    <View style={s.panel}>
      <View style={s.header}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={s.kicker}>תוכן עניינים</Text>
          <Text style={s.title} numberOfLines={1}>
            {partBookTitle(bookTitle, part)}
          </Text>
        </View>
        <Pressable onPress={onClose} hitSlop={10} accessibilityLabel="סגור תוכן עניינים" style={s.close} testID="toc-close">
          <Text style={s.closeText}>✕</Text>
        </Pressable>
      </View>
      {modeOptions ? (
        <View style={s.modeRow} accessibilityRole="radiogroup" accessibilityLabel="תצוגת תוכן העניינים">
          {modeOptions.options.map(([mode, label]) => {
            const on = mode === modeOptions.active;
            return (
              <Pressable
                key={mode}
                onPress={() => modeOptions.set(mode)}
                style={[s.modeBtn, on && s.modeBtnOn]}
                accessibilityRole="radio"
                aria-checked={on}
                accessibilityState={{ selected: on }}
                testID={`toc-mode-${mode}`}
              >
                <Text style={[s.modeText, on && s.modeTextOn]}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {parshiotMode && chumash ? (
        <ParshiotColumnsView key={`p${bookId}`} bookId={bookId} book={chumash} currentLine={currentLine} cap={cap} onFitWidth={onFitWidth} onJump={jump} />
      ) : !ready ? (
        <View style={s.loading} testID="toc-loading" accessibilityRole="progressbar" accessibilityLabel="טוען תוכן עניינים">
          <ActivityIndicator color={s.palette.accent} />
          <Text style={s.loadingText}>טוען תוכן עניינים...</Text>
        </View>
      ) : !ready.tree.roots.length ? (
        <Text style={s.empty} testID="toc-empty">אין תוכן עניינים לספר זה</Text>
      ) : (
        <TocColumnsView
          key={`${bookId}-${part ?? ''}-${topicsMode ? 'topics' : 'flat'}`}
          bookId={bookId}
          tree={topicsMode && ready.grouped ? ready.grouped : ready.tree}
          total={ready.total}
          currentLine={currentLine}
          cap={cap}
          onFitWidth={onFitWidth}
          onJump={jump}
        />
      )}
    </View>
  );
}

/**
 * One TOC column's rows (fixed height ROW_H), opened scrolled to `selectedIndex`.
 *
 * Never `initialScrollIndex`: React Native's VirtualizedList then mounts only the rows from that index on and freezes its
 * window until a scroll event arrives; a column that fits the screen (or whose scroll is clamped) gets none on Android /
 * Fabric, so every row above the current chapter stayed a blank spacer and could not be reached (Mishnah נגעים, פרק י of
 * 14). Instead: up to TOC_PLAIN_MAX rows are all mounted in a plain ScrollView; longer columns use a FlatList (no
 * initialScrollIndex, no clipped subviews). Either way the list scrolls ONCE after its viewport and content are measured,
 * to `tocScrollOffset` (clamped to [0, content - viewport]: 0 when everything fits, so the first row stays on top).
 */
function TocList<T>({ data, keyOf, selectedIndex, renderRow, testID }: { data: readonly T[]; keyOf: (item: T) => string; selectedIndex: number; renderRow: (item: T) => ReactElement; testID?: string }) {
  const plain = tocListMode(data.length) === 'plain';
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const listRef = useRef<FlatList<T> | null>(null);
  const viewport = useRef(0);
  const content = useRef(0);
  const aligned = useRef(false);
  const align = () => {
    if (aligned.current || content.current < data.length * ROW_H - 1) return; // rows not measured yet
    const y = tocScrollOffset({ index: selectedIndex, count: data.length, rowHeight: ROW_H, viewport: viewport.current });
    if (y == null) return; // no viewport yet
    aligned.current = true;
    if (y <= 0) return; // everything fits / the current row is near the top: stay at offset 0
    if (plain) scrollRef.current?.scrollTo({ y, animated: false });
    else listRef.current?.scrollToOffset({ offset: y, animated: false });
  };
  const onLayout = (e: LayoutChangeEvent) => {
    viewport.current = e.nativeEvent.layout.height;
    align();
  };
  const onContentSizeChange = (_w: number, h: number) => {
    content.current = h;
    align();
  };
  if (plain) {
    return (
      <ScrollView ref={scrollRef} onLayout={onLayout} onContentSizeChange={onContentSizeChange} removeClippedSubviews={false} testID={testID}>
        {data.map((item) => (
          <Fragment key={keyOf(item)}>{renderRow(item)}</Fragment>
        ))}
      </ScrollView>
    );
  }
  return (
    <FlatList
      ref={listRef}
      data={data}
      keyExtractor={keyOf}
      getItemLayout={(_, index) => ({ length: ROW_H, offset: ROW_H * index, index })}
      initialNumToRender={30}
      maxToRenderPerBatch={30}
      windowSize={11}
      removeClippedSubviews={false}
      onLayout={onLayout}
      onContentSizeChange={onContentSizeChange}
      renderItem={({ item }) => renderRow(item)}
      testID={testID}
    />
  );
}

interface ColumnsProps {
  bookId: number;
  tree: TocTree<TocNode>;
  total: number;
  currentLine: number;
  /** Widest the panel may get (px). */
  cap: number;
  /**
   * Reports the width the open columns (or filter results) need; the drawer sizes itself from it.
   * The columns derive the same clamped width in their own render: waiting for it to come back
   * down as a prop would lay the freshly mounted columns out twice (and on the web, hold back a
   * FlatList's first window update).
   */
  onFitWidth: (width: number) => void;
  onJump: (line: number) => void;
}

/** Mounted per open, so its initial selection reflects the current reading position. */
function TocColumnsView({ bookId, tree, total, currentLine, cap, onFitWidth, onJump }: ColumnsProps) {
  const c = useAppTheme();
  const s = useThemedStyles(createStyles);
  const { adapter, bookIndex } = useLibrary();
  const bookRec = bookIndex.books.get(bookId);
  const categoryPath = bookRec?.categoryPath;
  const [path, setPath] = useState<number[]>(() => pathForLine(tree, currentLine));
  const [verses, setVerses] = useState<{ nodeId: number; list: InlineVerse[] } | null>(null);
  const [query, setQuery] = useState('');
  const scrollRef = useRef<ScrollViewInstance | null>(null);

  const columns = useMemo(() => tocColumns(tree, path), [tree, path]);
  const deepestId = path[path.length - 1];
  const deepest = deepestId != null ? tree.byId.get(deepestId) : undefined;

  // Inline verses of a selected leaf division (e.g. a Tanach chapter without verse headings).
  // Named like the book does: פסוק (Tanach), סעיף (a סימן / כלל of a halacha book), משנה...
  // The Tur's lone "(א)" (a siman of one paragraph) is no סעיף: no column, a tap on the siman opens its text.
  const versesFor = async (node: TocNode) =>
    tocInlineUnits(await fetchInlineVerses(adapter, bookId, node.start_line, nodeEnd(tree, node, total), inlineUnitWord(node.title, categoryPath)), bookRec);
  useEffect(() => {
    if (!deepest || hasChildren(tree, deepest.id) || verses?.nodeId === deepest.id) return;
    let alive = true;
    versesFor(deepest).then((list) => alive && setVerses({ nodeId: deepest.id, list }));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepest?.id]);
  const verseList = deepest && verses?.nodeId === deepest.id && verses.list.length ? verses.list : null;
  const currentVerse = verseList && deepest && currentLine >= deepest.start_line && currentLine <= nodeEnd(tree, deepest, total) ? verseForLine(verseList, currentLine) : null;

  // "לתחילת <parent>" rows only where the first child skips real text (see shared/tocColumns.startRowNeeded); until the
  // one-off gap check answers, a row with lines in between stays visible (never hide the way to an intro).
  const [gap, setGap] = useState<Record<string, boolean>>({});
  const rowFor = (key: string, parentLine: number, firstChildLine: number | null | undefined) => {
    const quick = startRowByLines(parentLine, firstChildLine);
    return quick !== null ? quick : gap[key] !== false;
  };
  useEffect(() => {
    let alive = true;
    const ask = (key: string, parentLine: number, firstLine: number | null | undefined) => {
      if (key in gap || startRowByLines(parentLine, firstLine) !== null) return;
      startRowNeeded(adapter, bookId, parentLine, firstLine).then((need) => alive && setGap((g) => (key in g ? g : { ...g, [key]: need })));
    };
    for (const col of columns) {
      const parent = col.parentId != null ? tree.byId.get(col.parentId) : undefined;
      if (parent) ask(`n${parent.id}`, parent.start_line, col.items[0]?.start_line);
    }
    if (deepest && verseList) ask(`v${deepest.id}`, deepest.start_line, verseList[0]?.line);
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columns, deepest?.id, verses]);

  // --- fit-to-content widths ---------------------------------------------------------------
  // Each column's width from its rows alone (`rows`) and from rows + its "לתחילת …" header (`full`).
  const widthsOf = (withHeader: boolean) => ({
    nodes: columns.map((col) => {
      const parent = col.parentId != null ? tree.byId.get(col.parentId) : undefined;
      return tocColumnWidth(
        col.items.map((n) => n.title),
        {
          fontSize: ROW_FONT,
          chrome: ROW_CHROME,
          branch: col.items.some((n) => hasChildren(tree, n.id)),
          branchSpace: CHEVRON_SPACE,
          header: withHeader && parent && rowFor(`n${parent.id}`, parent.start_line, col.items[0]?.start_line) ? `לתחילת ${parent.title}` : null,
          headerFontSize: HEAD_FONT,
          headerChrome: HEAD_CHROME,
        },
      );
    }),
    verse:
      verseList && deepest
        ? tocColumnWidth(
            verseList.map((v) => v.title),
            { fontSize: ROW_FONT, chrome: ROW_CHROME, header: withHeader && rowFor(`v${deepest.id}`, deepest.start_line, verseList[0]?.line) ? `לתחילת ${deepest.title}` : null, headerFontSize: HEAD_FONT, headerChrome: HEAD_CHROME },
          )
        : 0,
  });
  // Display order is LTR with the deepest column first (at the left edge).
  // Columns fit the drawer: when rows + headers do not, only the rows size the columns (the headers truncate with an
  // ellipsis) and what still does not fit gives way proportionally, instead of overflowing the drawer.
  const displayWidths = useMemo(() => {
    const order = (w: ReturnType<typeof widthsOf>) => [...(verseList ? [w.verse] : []), ...w.nodes.slice().reverse()];
    const full = order(widthsOf(true));
    if (full.reduce((a, b) => a + b, 0) <= cap) return full;
    return fitColumnWidths(order(widthsOf(false)), cap, 84);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columns, tree, verseList, deepest, cap]);
  const columnsWidth = displayWidths.reduce((a, b) => a + b, 0);
  const width = tocPanelWidth([columnsWidth], { min: MIN_PANEL_WIDTH, cap });
  // A panel wider than the columns (its minimum width): the deepest column takes the slack.
  const slack = Math.max(0, width - columnsWidth);
  const widthAt = (displayIndex: number) => displayWidths[displayIndex] + (displayIndex === 0 ? slack : 0);
  const totalCols = displayWidths.length;
  useEffect(() => {
    const t = setTimeout(() => scrollRef.current?.scrollTo({ x: 0, animated: true }), 30);
    return () => clearTimeout(t);
  }, [totalCols, deepestId]);

  const tapNode = async (depth: number, node: TocNode) => {
    const next = [...path.slice(0, depth), node.id];
    if (hasChildren(tree, node.id)) return setPath(next);
    // A leaf: open its verses when it has inline verses, otherwise jump.
    const list = verses?.nodeId === node.id ? verses.list : await versesFor(node);
    if (list.length) {
      setVerses({ nodeId: node.id, list });
      setPath(next);
    } else {
      setPath(next);
      onJump(node.start_line);
    }
  };

  const nodeColumn = (col: (typeof columns)[number]) => {
    const parent = col.parentId != null ? tree.byId.get(col.parentId) : undefined;
    const selectedIndex = Math.max(0, col.items.findIndex((n) => n.id === col.selectedId));
    return (
      <View
        key={`c${col.depth}-${col.parentId ?? 'root'}`}
        ref={(n) => setWebDir(n, 'rtl')}
        style={[s.column, nativeDir('rtl'), { width: widthAt((verseList ? 1 : 0) + columns.length - 1 - col.depth) }]}
        testID={`toc-col-${col.depth}`}
      >
        {parent && rowFor(`n${parent.id}`, parent.start_line, col.items[0]?.start_line) ? (
          <Pressable onPress={() => onJump(parent.start_line)} style={({ pressed }) => [s.colHead, pressed && s.pressed]} testID="toc-open-section">
            <Text style={s.colHeadText} numberOfLines={2} testID="toc-col-head">
              לתחילת {parent.title}
            </Text>
          </Pressable>
        ) : null}
        <TocList
          data={col.items}
          keyOf={(n) => String(n.id)}
          selectedIndex={col.selectedId != null ? selectedIndex : -1}
          testID={`toc-list-${col.depth}`}
          renderRow={(item) => {
            const active = item.id === col.selectedId;
            const branch = hasChildren(tree, item.id);
            return (
              <Pressable
                onPress={() => tapNode(col.depth, item)}
                style={({ pressed }) => [s.row, active && s.rowActive, pressed && s.pressed]}
                aria-selected={active}
                accessibilityRole={branch ? 'button' : 'link'}
                testID={`toc-node-${item.id}`}
              >
                {active ? <View style={s.activeBar} /> : null}
                <Text style={[s.nodeTitle, active && s.nodeActive, item.synthetic && s.topicTitle]} numberOfLines={item.synthetic ? 2 : 1} testID="toc-label">
                  {item.title}
                </Text>
                {branch ? (
                  <Text style={[s.chevron, active && s.nodeActive]} testID="toc-chevron">
                    {LEFT_CHEVRON}
                  </Text>
                ) : null}
              </Pressable>
            );
          }}
        />
      </View>
    );
  };

  const verseColumn = () => {
    if (!verseList || !deepest) return null;
    const idx = currentVerse ? verseList.indexOf(currentVerse) : -1;
    return (
      <View key={`v${deepest.id}`} ref={(n) => setWebDir(n, 'rtl')} style={[s.column, nativeDir('rtl'), { width: widthAt(0) }]} testID={`toc-col-${columns.length}`}>
        {rowFor(`v${deepest.id}`, deepest.start_line, verseList[0]?.line) ? (
          <Pressable onPress={() => onJump(deepest.start_line)} style={({ pressed }) => [s.colHead, pressed && s.pressed]} testID="toc-open-section">
            <Text style={s.colHeadText} numberOfLines={2} testID="toc-col-head">
              לתחילת {deepest.title}
            </Text>
          </Pressable>
        ) : null}
        <TocList
          data={verseList}
          keyOf={(v) => String(v.line)}
          selectedIndex={idx}
          testID={`toc-list-${columns.length}`}
          renderRow={(item) => {
            const active = item === currentVerse;
            return (
              <Pressable onPress={() => onJump(item.line)} style={({ pressed }) => [s.row, active && s.rowActive, pressed && s.pressed]} aria-selected={active} accessibilityRole="link" testID={`toc-verse-${item.line}`}>
                {active ? <View style={s.activeBar} /> : null}
                <Text style={[s.nodeTitle, active && s.nodeActive]} numberOfLines={1} testID="toc-label">
                  {item.title}
                </Text>
              </Pressable>
            );
          }}
        />
      </View>
    );
  };

  // --- quick filter ---------------------------------------------------------------------
  const results = useMemo(() => (query.trim() ? filterToc(tree, query, 120) : []), [tree, query]);
  const [direct, setDirect] = useState<{ query: string; title: string; line: number } | null>(null);
  useEffect(() => {
    // "ב ג" / "פרק ב פסוק ג": a division, then a sub-item or inline verse inside it.
    const tokens = normalizeHebrew(query, { keepAmud: true, keepPunctuation: false }).split(' ').filter(Boolean);
    // (A stale result is ignored at render time: it carries the query it answered.)
    if (tokens.length < 2) return;
    let alive = true;
    (async () => {
      const half = Math.floor(tokens.length / 2);
      const first = filterToc(tree, tokens.slice(0, half).join(' '), 20).find((n) => n.parent_id == null || tree.byId.get(n.parent_id) == null) ?? null;
      if (!first) return alive && setDirect(null);
      const second = tokens.slice(half).join(' ');
      const kids = tree.children.get(first.id) ?? [];
      const child = kids.length ? filterToc({ ...tree, roots: kids, children: new Map([[null, kids]]) }, second, 5)[0] : undefined;
      if (child) return alive && setDirect({ query, title: nodeTrail(tree, child.id).join(' › '), line: child.start_line });
      const vs = await versesFor(first);
      const key = normalizeHebrew(second, { keepPunctuation: false }).replace(/^(פסוק|סעיפ|סעיף|משנה|אות) /, '');
      const asNum = /^\d+$/.test(key) ? vs[Number(key) - 1] : vs.find((v) => v.key === key);
      if (alive) setDirect(asNum ? { query, title: `${first.title} › ${asNum.title}`, line: asNum.line } : null);
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, tree]);

  // While filtering, fit the result trails ("פרק כז › פסוק טו") instead of the columns.
  const showDirect = !!direct && direct.query === query;
  const filterWidth = useMemo(() => {
    if (!query.trim()) return 0;
    const rows = tocColumnWidth(
      results.map((n) => nodeTrail(tree, n.id).join(' › ')),
      { fontSize: ROW_FONT, chrome: ROW_CHROME, max: Infinity },
    );
    const directW = showDirect && direct ? tocColumnWidth([`מעבר: ${direct.title}`], { fontSize: ROW_FONT, chrome: DIRECT_CHROME, max: Infinity }) : 0;
    return Math.max(rows, directW);
  }, [query, results, tree, showDirect, direct]);
  const fit = query.trim() ? filterWidth : columnsWidth;
  useEffect(() => {
    if (fit > 0) onFitWidth(fit);
  }, [fit, onFitWidth]);

  return (
    <View style={{ flex: 1 }}>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="קפיצה: כה, 25, ב ג…"
        placeholderTextColor={c.textMuted}
        style={s.filter}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="go"
        onSubmitEditing={() => (direct ? onJump(direct.line) : results[0] && onJump(results[0].start_line))}
        testID="toc-filter"
      />
      {query.trim() ? (
        <FlatList
          data={results}
          keyExtractor={(n) => String(n.id)}
          keyboardShouldPersistTaps="handled"
          removeClippedSubviews={false}
          ListHeaderComponent={
            showDirect && direct ? (
              <Pressable onPress={() => onJump(direct.line)} style={({ pressed }) => [s.direct, pressed && s.pressed]} testID="toc-filter-direct">
                <Text style={s.directText} numberOfLines={1}>
                  מעבר: {direct.title}
                </Text>
              </Pressable>
            ) : undefined
          }
          ListEmptyComponent={showDirect ? undefined : <Text style={s.empty}>לא נמצא</Text>}
          renderItem={({ item }) => (
            <Pressable onPress={() => onJump(item.start_line)} style={({ pressed }) => [s.row, pressed && s.pressed]} testID={`toc-result-${item.id}`}>
              <Text style={s.nodeTitle} numberOfLines={1} testID="toc-label">
                {nodeTrail(tree, item.id).join(' › ')}
              </Text>
            </Pressable>
          )}
        />
      ) : (
        <ScrollView
          ref={(n) => {
            scrollRef.current = n;
            setWebDir(n, 'ltr');
          }}
          horizontal
          style={nativeDir('ltr')}
          showsHorizontalScrollIndicator={columnsWidth > width}
          contentContainerStyle={[s.columns, nativeDir('ltr'), { minWidth: width }]}
          testID="toc-columns"
        >
          {/* Deepest column first: LTR order puts it at the left edge, the top level at the right. */}
          {verseColumn()}
          {columns.slice().reverse().map(nodeColumn)}
        </ScrollView>
      )}
    </View>
  );
}

interface ParshiotProps {
  bookId: number;
  book: ChumashBook;
  currentLine: number;
  cap: number;
  onFitWidth: (width: number) => void;
  onJump: (line: number) => void;
}

/**
 * פרשות mode: [ aliyot of the selected parsha ] [ parshiot of the book ] (RTL, like the chapter
 * columns). Opens on the parsha (and aliyah) of the reading position.
 */
function ParshiotColumnsView({ bookId, book, currentLine, cap, onFitWidth, onJump }: ParshiotProps) {
  const s = useThemedStyles(createStyles);
  const parshiot = useResolvedParshiot(bookId, book);
  const [picked, setPicked] = useState<number | null>(null);
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const listRef = useRef<ScrollViewInstance | null>(null);
  const listScrolled = useRef(false);
  const current = parshiot ? parshaForLine(parshiot, currentLine) : null;
  const selected: ResolvedParsha | null = parshiot ? (parshiot.find((p) => p.index === picked) ?? current ?? parshiot.find((p) => p.line != null) ?? null) : null;
  const currentReading = selected && current && selected.index === current.index ? parshaForLine(selected.readings, currentLine) : null;

  const parshaWidth = useMemo(
    () => (parshiot ? tocColumnWidth(parshiot.map((p) => p.name), { fontSize: ROW_FONT, chrome: ROW_CHROME, branch: true, branchSpace: CHEVRON_SPACE }) : 0),
    [parshiot],
  );
  const aliyahWidth = useMemo(
    () =>
      selected
        ? tocColumnWidth(
            selected.readings.map((r) => r.name),
            { fontSize: ROW_FONT, chrome: ROW_CHROME + 16 + Math.max(...selected.readings.map((r) => r.label.length)) * REF_FONT * 0.5, header: `לתחילת ${selected.title}`, headerFontSize: HEAD_FONT, headerChrome: HEAD_CHROME },
          )
        : 0,
    [selected],
  );
  const columnsWidth = parshaWidth + aliyahWidth;
  const width = tocPanelWidth([columnsWidth], { min: MIN_PANEL_WIDTH, cap });
  const slack = Math.max(0, width - columnsWidth);
  useEffect(() => {
    if (columnsWidth > 0) onFitWidth(columnsWidth);
  }, [columnsWidth, onFitWidth]);
  useEffect(() => {
    const t = setTimeout(() => scrollRef.current?.scrollTo({ x: 0, animated: true }), 30);
    return () => clearTimeout(t);
  }, [selected?.index]);

  if (!parshiot) return <ActivityIndicator style={{ marginTop: spacing.xl }} color={s.palette.accent} />;
  const selectedIndex = selected ? Math.max(0, parshiot.indexOf(selected)) : 0;
  return (
    <ScrollView
      ref={(n) => {
        scrollRef.current = n;
        setWebDir(n, 'ltr');
      }}
      horizontal
      style={nativeDir('ltr')}
      showsHorizontalScrollIndicator={columnsWidth > width}
      contentContainerStyle={[s.columns, nativeDir('ltr'), { minWidth: width }]}
      testID="toc-parshiot"
    >
      {/* Aliyot first: LTR order puts them at the left edge, the parshiot at the right. */}
      {selected ? (
        <View key={`a${selected.index}`} ref={(n) => setWebDir(n, 'rtl')} style={[s.column, nativeDir('rtl'), { width: aliyahWidth + slack }]} testID="toc-pcol-1">
          <Pressable
            onPress={() => selected.line != null && onJump(selected.line)}
            disabled={selected.line == null}
            style={({ pressed }) => [s.colHead, pressed && s.pressed]}
            testID="toc-parsha-open"
          >
            <Text style={s.colHeadText} numberOfLines={1} testID="toc-col-head">
              לתחילת {selected.title}
            </Text>
          </Pressable>
          <ScrollView>
            {selected.readings.map((r) => {
              const active = currentReading === r;
              const missing = r.line == null;
              return (
                <Pressable
                  key={r.index}
                  onPress={() => r.line != null && onJump(r.line)}
                  disabled={missing}
                  style={({ pressed }) => [s.row, active && s.rowActive, pressed && s.pressed, missing && s.rowMissing]}
                  aria-selected={active}
                  accessibilityRole="link"
                  accessibilityLabel={`${r.name}, ${r.label}`}
                  testID={`toc-aliyah-${selected.index}-${r.index}`}
                >
                  {active ? <View style={s.activeBar} /> : null}
                  <Text style={[s.nodeTitle, active && s.nodeActive]} numberOfLines={1} testID="toc-label">
                    {r.name}
                  </Text>
                  <Text style={s.refText} numberOfLines={1}>
                    {r.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
      <View ref={(n) => setWebDir(n, 'rtl')} style={[s.column, nativeDir('rtl'), { width: parshaWidth + (selected ? 0 : slack) }]} testID="toc-pcol-0">
        {/* At most 12 rows: a plain ScrollView (a FlatList's initialScrollIndex leaves the rows above
            it unrendered when the whole list fits), brought to the current parsha once laid out. */}
        <ScrollView
          ref={listRef}
          removeClippedSubviews={false}
          onLayout={(e) => {
            if (listScrolled.current) return;
            const y = tocScrollOffset({ index: selectedIndex, count: parshiot.length, rowHeight: ROW_H, viewport: e.nativeEvent.layout.height });
            if (y == null) return;
            listScrolled.current = true;
            if (y > 0) listRef.current?.scrollTo({ y, animated: false });
          }}
        >
          {parshiot.map((item) => {
            const active = item === selected;
            const missing = item.line == null;
            return (
              <Pressable
                key={item.index}
                onPress={() => setPicked(item.index)}
                disabled={missing}
                style={({ pressed }) => [s.row, active && s.rowActive, pressed && s.pressed, missing && s.rowMissing]}
                aria-selected={active}
                accessibilityRole="button"
                accessibilityLabel={item.title}
                testID={`toc-parsha-${item.index}`}
              >
                {active ? <View style={s.activeBar} /> : null}
                <Text style={[s.nodeTitle, active && s.nodeActive]} numberOfLines={1} testID="toc-label">
                  {item.name}
                </Text>
                <Text style={[s.chevron, active && s.nodeActive]} testID="toc-chevron">
                  {LEFT_CHEVRON}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
    </ScrollView>
  );
}

const createStyles = (c: Palette) => ({
  palette: c,
  ...StyleSheet.create({
    docked: { borderEndWidth: StyleSheet.hairlineWidth, borderEndColor: c.border, backgroundColor: c.surface },
    panel: { flex: 1 },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
    },
    kicker: { fontSize: 12, color: c.textMuted, ...alignRight },
    title: { fontSize: 18, fontWeight: '700', color: c.text, ...alignRight },
    close: { padding: spacing.sm },
    closeText: { fontSize: 16, color: c.textMuted },
    empty: { textAlign: 'center', color: c.textMuted, marginTop: spacing.xl },
    loading: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.sm, paddingVertical: spacing.xl },
    loadingText: { fontSize: 14, color: c.textMuted, textAlign: 'center' },
    filter: {
      margin: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.background,
      fontSize: 15,
      color: c.text,
      ...inputAlignRight,
    },
    columns: { flexDirection: 'row', justifyContent: 'flex-end', flexGrow: 1 },
    column: { borderStartWidth: StyleSheet.hairlineWidth, borderStartColor: c.border },
    colHead: { paddingHorizontal: spacing.md, paddingVertical: 8, backgroundColor: c.surfaceMuted, alignItems: 'stretch' },
    colHeadText: { fontSize: HEAD_FONT, fontWeight: '700', color: c.accent, ...alignRight },
    row: {
      height: ROW_H,
      flexDirection: 'row',
      alignItems: 'center',
      paddingStart: spacing.md,
      paddingEnd: spacing.sm,
      gap: spacing.xs,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
    },
    rowActive: { backgroundColor: c.accentSoft },
    activeBar: { position: 'absolute', start: 0, top: 0, bottom: 0, width: 3, backgroundColor: c.accent },
    pressed: { opacity: 0.6 },
    // flex: 1 fills the row from the right edge up to the "‹" indicator, which sits at the left.
    topicTitle: { fontSize: ROW_FONT - 1, lineHeight: 18 },
    nodeTitle: { flex: 1, minWidth: 0, fontSize: ROW_FONT, color: c.text, ...alignRight },
    nodeActive: { color: c.accent, fontWeight: '700' },
    chevron: { fontSize: 17, color: c.textMuted, width: CHEVRON_SPACE - 4, textAlign: 'center' },
    rowMissing: { opacity: 0.4 },
    // Verse reference of an aliyah ("לב, יד"), at the row's left edge.
    refText: { fontSize: REF_FONT, color: c.textMuted, fontVariant: ['tabular-nums'] },
    // פרקים | פרשות (RTL: פרקים on the right).
    modeRow: {
      flexDirection: 'row',
      marginHorizontal: spacing.sm,
      marginTop: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      overflow: 'hidden',
    },
    modeBtn: { flex: 1, alignItems: 'center', paddingVertical: 6, backgroundColor: c.surface },
    modeBtnOn: { backgroundColor: c.accent },
    modeText: { fontSize: 14, fontWeight: '600', color: c.textMuted },
    modeTextOn: { color: c.surface },
    direct: { margin: spacing.sm, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.accent },
    directText: { color: c.surface, fontSize: ROW_FONT, fontWeight: '700', ...alignRight },
  }),
});
