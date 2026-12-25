/**
 * Main library browser: RTL cascading columns (Miller columns) over the canonical catalog
 * (shared/libraryCatalog.js), in the traditional Jewish order, not the raw Otzaria folders.
 *
 *   [ ספרים ]  [ תנ"ך ]  [ תורה ]   <- rightmost: top sections (תנ"ך, משנה, תלמוד בבלי, ...)
 *
 * ONE tree (libraryCatalog.homeSections, no base / commentary views): sections -> sub-sections -> base books, then
 * "מפרשים כלליים". Tapping a book opens it; a book with commentaries has a `מפרשים (N)` pill that opens, in the next
 * column, all of its commentaries together (ראשונים / אחרונים / תרגומים alike) in canonical rank order (רש"י, תוספות,
 * רמב"ן, ...) under a "פתח את X" row. A live filter (abbreviation aware: שו"ע או"ח, ב"ק, רש"י) flattens the tree into a
 * result list of books, then commentaries (libraryCatalog.filterHome).
 *
 * Beside `מפרשים (N)` a book with a table of contents (a commentary row too) has a `תוכן עניינים` pill that works the same
 * way: the first level of its TOC (shared/libraryToc.js, loaded on first open, cached per library generation) opens in the
 * next column; an entry opens the reader at its line. The one-book Tur shows as its four parts (shared/bookParts.js).
 *
 * Tapping a section highlights it and opens its contents in the next column to its LEFT; tapping a
 * section in an earlier column replaces everything to its left. Columns scroll vertically on their
 * own (FlatList); the strip scrolls horizontally, laid out LTR with the columns in reverse order
 * (deepest first) so the newest column is at scroll offset 0 on every platform (RTL scroll offsets
 * differ between browsers and Android); the column contents are RTL. The path persists (useLibraryUi.catalogPath).
 *
 * On-demand libraries: books not on the device show `☁ <size>`; the toolbar (בחירת ספרים / הורד הכל / מאגרים) shows
 * only while some cloud book is missing (BookAvailability.allInstalled hides it). A long press on a book that was
 * downloaded to the device offers to delete it (it can be downloaded again at any time).
 *
 * Android Back on the library screen steps back through the tree: it first leaves the selection mode, then clears the
 * filter, then closes the deepest open column; only with the tree at its root does it leave the app as before.
 */
import { useFocusEffect } from 'expo-router';
import { useCallback, useDeferredValue, useEffect, useMemo, useReducer, useRef, useState, type ReactElement } from 'react';
import { ActivityIndicator, BackHandler, FlatList, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type LayoutChangeEvent, type ScrollViewInstance } from 'react-native';

import { filterHome, homeSections, type CatalogNode, type LibraryCatalog } from '../../shared/libraryCatalog';
import { fetchLevel1, hasLevel1, knownPresence, tocPresence, type Level1Entry } from '../../shared/libraryToc';
import { useLibraryCatalog } from '../db/useLibraryCatalog';
import { LEFT_CHEVRON, alignRight, inputAlignRight, nativeDir, setWebDir } from '../lib/direction';
import { planDownloadAll, useBookDownloads } from '../services/bookLibrary';
import { useBookAvailability } from '../services/bookAvailability';
import { useBookLibrary } from '../state/bookLibraryStore';
import { useLibrary } from '../db/LibraryContext';
import { confirmAsk, notify } from '../lib/notify';
import { useAppNav } from '../lib/appNav';
import { usePick } from '../state/pickStore';
import { PickBar } from './library/PickBar';
import { useLibraryUi } from '../state/libraryStore';
import { BookIcon, FolderIcon } from './Icons';
import { radius, spacing, useAppTheme, useThemedStyles, type Palette } from '../theme';

type Row =
  | { kind: 'section'; key: string; node: CatalogNode }
  | { kind: 'book'; key: string; node: CatalogNode }
  | { kind: 'commentary'; key: string; bookId: number; title: string; name: string; tier: string; leaf: boolean }
  | { kind: 'open-base'; key: string; bookId: number; title: string; bookTitle?: string; part?: string }
  /** One level-1 TOC entry of a book (its `תוכן עניינים` column). */
  | { kind: 'toc'; key: string; target: TocTarget; title: string; line: number; range?: string }
  | { kind: 'toc-status'; key: string; target: TocTarget; state: 'loading' | 'error' };

/** The book (or one part of the one-book Tur) a level-1 TOC belongs to. */
interface TocTarget {
  bookId: number;
  /** Real title to open the book with ("טור" for a part). */
  bookTitle: string;
  part?: string;
  /** Cache key: `<bookId>|<part>`. */
  key: string;
  /** testID suffix: `<bookId>` or `<bookId>-p<partIndex>`. */
  testKey: string;
}

type TocData = Level1Entry[] | 'error';

/** Path id of a book's `תוכן עניינים` column (next to the `מפרשים` one: `book:<id>`). */
const TOC_PREFIX = 'toc:';
const tocPathId = (t: TocTarget) => TOC_PREFIX + t.testKey;
const rowTitle = (r: Row) => (r.kind === 'book' ? (r.node.title ?? r.node.name) : r.kind === 'commentary' ? r.title : '');

function tocTargetOf(row: Row): TocTarget | null {
  if (row.kind === 'book') {
    const n = row.node;
    if (n.bookId == null) return null;
    const part = n.part;
    return {
      bookId: n.bookId,
      bookTitle: n.bookTitle ?? n.title ?? n.name,
      part,
      key: `${n.bookId}|${part ?? ''}`,
      testKey: part ? `${n.bookId}-p${n.partIndex ?? 0}` : String(n.bookId),
    };
  }
  if (row.kind === 'commentary') return { bookId: row.bookId, bookTitle: row.title, key: `${row.bookId}|`, testKey: String(row.bookId) };
  return null;
}

interface Column {
  depth: number;
  /** Node id of the selected parent (null: root). */
  parent: string | null;
  title: string;
  rows: Row[];
  /** A book's level-1 TOC column: its rows come from the lazily loaded entries. */
  toc?: TocTarget;
}

const rowOf = (n: CatalogNode): Row => (n.kind === 'section' ? { kind: 'section', key: n.id, node: n } : n.kind === 'commentary' ? leafRow(n) : { kind: 'book', key: n.id, node: n });
const leafRow = (n: CatalogNode): Row => ({ kind: 'commentary', key: n.id, bookId: n.bookId ?? 0, title: n.title ?? n.name, name: n.title ?? n.name, tier: '', leaf: true });
const commRow = (c: { bookId: number; title: string; name: string; tier: string }, key: string): Row => ({
  kind: 'commentary',
  key,
  bookId: c.bookId,
  title: c.title,
  name: c.name,
  tier: c.tier,
  leaf: false,
});

/** Every book id below a node (a book = itself). */
function bookIdsOf(n: CatalogNode, out: number[] = []): number[] {
  if (n.kind === 'section') for (const c of n.children ?? []) bookIdsOf(c, out);
  else if (n.bookId != null) out.push(n.bookId);
  return out;
}

const sizeLabel = (n: number | null) => (n == null ? '' : `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`);

/** Columns that fit side by side: 2 on phones, 3 on small tablets, 4 on large screens. */
export function visibleColumnCount(width: number): number {
  if (width >= 1000) return 4;
  if (width >= 680) return 3;
  return 2;
}

/** node id -> ids from the root down to (and including) it. */
function indexPaths(nodes: CatalogNode[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const walk = (list: CatalogNode[], prefix: string[]) => {
    for (const n of list) {
      const p = [...prefix, n.id];
      out.set(n.id, p);
      if (n.kind === 'section' && n.children) walk(n.children, p);
    }
  };
  walk(nodes, []);
  return out;
}

/** Longest valid prefix of a saved path, and its columns. */
function buildColumns(catalog: LibraryCatalog, saved: string[]): { columns: Column[]; path: string[] } {
  const tree = homeSections(catalog);
  const columns: Column[] = [{ depth: 0, parent: null, title: 'ספרייה', rows: tree.map(rowOf) }];
  const path: string[] = [];
  let nodes: CatalogNode[] | null = tree;
  for (const id of saved) {
    // A book's `תוכן עניינים` pill (a book of the last column, a commentary included): its TOC column, the deepest one.
    if (id.startsWith(TOC_PREFIX)) {
      const row = columns[columns.length - 1].rows.find((r) => {
        const t = tocTargetOf(r);
        return !!t && tocPathId(t) === id;
      });
      const t = row ? tocTargetOf(row) : null;
      if (!row || !t) break;
      path.push(id);
      const rows: Row[] = [{ kind: 'open-base', key: 'open-' + id, bookId: t.bookId, title: rowTitle(row), bookTitle: t.bookTitle, part: t.part }];
      columns.push({ depth: path.length, parent: id, title: `תוכן עניינים: ${rowTitle(row)}`, rows, toc: t });
      break;
    }
    const node: CatalogNode | undefined = nodes ? nodes.find((n) => n.id === id) : undefined;
    if (!node) break;
    if (node.kind === 'section' && node.children) {
      path.push(id);
      columns.push({ depth: path.length, parent: id, title: node.name, rows: node.children.map(rowOf) });
      nodes = node.children;
    } else if (node.kind === 'book' && node.bookId != null && node.commentaryCount) {
      path.push(id);
      const rows: Row[] = [{ kind: 'open-base', key: 'open-' + node.id, bookId: node.bookId, title: node.title ?? node.name, bookTitle: node.bookTitle, part: node.part }];
      for (const c of catalog.commentariesOf(node.bookId)) rows.push(commRow(c, 'c' + c.bookId));
      columns.push({ depth: path.length, parent: id, title: `מפרשים על ${node.title ?? node.name}`, rows });
      nodes = null; // only a commentary's `תוכן עניינים` can follow
    } else break;
  }
  return { columns, path };
}

interface Props {
  /** `part`: one part of the one-book Tur (shared/bookParts.js); `line`: a level-1 TOC entry's line. */
  onOpenBook: (bookId: number, title: string, opts?: { part?: string; line?: number }) => void;
  header?: ReactElement;
  /** Text when the library is empty ('' = none). */
  emptyText?: string;
}

export function LibraryColumns({ onOpenBook, header, emptyText }: Props) {
  const colors = useAppTheme();
  const s = useThemedStyles(createStyles);
  const catalog = useLibraryCatalog();
  const savedPath = useLibraryUi((x) => x.catalogPath);
  const setPath = useLibraryUi((x) => x.setCatalogPath);
  const lib = useLibrary();
  const nav = useAppNav();
  const avail = useBookAvailability();
  const downloads = useBookDownloads();
  const index = useBookLibrary((x) => x.index);
  const selecting = usePick((x) => x.selecting);
  const picked = usePick((x) => x.picked);
  const setSelecting = usePick((x) => x.setSelecting);
  const toggle = usePick((x) => x.toggle);
  const [filter, setFilter] = useState('');
  const [width, setWidth] = useState(0);
  const scrollRef = useRef<ScrollViewInstance>(null);
  // Level-1 TOC entries (per book / part), tagged with the library generation they belong to.
  const router = lib.adapter;
  const [tocState, setTocState] = useState<{ owner: unknown; data: ReadonlyMap<string, TocData> }>(() => ({ owner: router, data: new Map() }));
  const tocData = useMemo(() => (tocState.owner === router ? tocState.data : new Map<string, TocData>()), [tocState, router]);
  const setEntry = useCallback(
    (key: string, value: TocData | null) =>
      setTocState((st) => {
        const data = new Map(st.owner === router ? st.data : []);
        if (value) data.set(key, value);
        else data.delete(key);
        return { owner: router, data };
      }),
    [router],
  );
  const [presenceVersion, bumpPresence] = useReducer((x: number) => x + 1, 0);

  const { columns, path } = useMemo(() => (catalog ? buildColumns(catalog, savedPath) : { columns: [] as Column[], path: [] as string[] }), [catalog, savedPath]);
  const paths = useMemo(() => (catalog ? indexPaths(homeSections(catalog)) : new Map<string, string[]>()), [catalog]);
  // Download buttons only while a cloud book is missing (none once every book is on the device).
  const downloadTools = avail.enabled && !avail.allInstalled;
  const picking = selecting && downloadTools;
  // The last missing books just arrived: leave the selection mode (its bar and checkboxes are gone).
  useEffect(() => {
    if (avail.allInstalled && selecting) setSelecting(false);
  }, [avail.allInstalled, selecting, setSelecting]);

  // Typing stays instant: the input shows every keystroke, the (whole-library) filter runs on the deferred value.
  const deferredFilter = useDeferredValue(filter);
  /** Filtered results: a flat list of matching books (with their section), then matching commentaries, in canonical order. */
  const results = useMemo(() => {
    if (!catalog || !deferredFilter.trim()) return null;
    return filterHome(catalog, deferredFilter).map((h) =>
      h.kind === 'node' ? { row: rowOf(h.node), where: h.where } : { row: commRow(h.commentary, `f${h.baseId}-${h.commentary.bookId}`), where: h.where },
    );
  }, [catalog, deferredFilter]);

  // Probe which installed books of the shown rows have a TOC (one batched query per database, cached per generation).
  const probeIds = useMemo(() => {
    const ids = new Set<number>();
    const add = (r: Row) => {
      const t = tocTargetOf(r);
      if (t && lib.bookIndex.books.has(t.bookId) && knownPresence(router, t.bookId) === undefined) ids.add(t.bookId);
    };
    if (results) results.forEach((x) => add(x.row));
    else columns.forEach((c) => c.rows.forEach(add));
    return [...ids];
  }, [columns, results, lib.bookIndex, router]);
  useEffect(() => {
    if (!probeIds.length) return;
    let live = true;
    tocPresence(router, probeIds)
      .then(() => live && bumpPresence())
      .catch((e) => console.warn('toc presence failed', e));
    return () => {
      live = false;
    };
  }, [probeIds, router]);

  /** The `תוכן עניינים` pill shows for an installed book with a TOC worth listing (not a lone root / a single entry). */
  const canExpand = (t: TocTarget | null): t is TocTarget => {
    if (!t || picking || !lib.bookIndex.books.has(t.bookId) || !knownPresence(router, t.bookId)) return false;
    const d = tocData.get(t.key);
    return !Array.isArray(d) || hasLevel1(d);
  };

  // The open TOC column loads its book's entries once (cached per library generation in shared/libraryToc.js).
  const tocTarget = columns[columns.length - 1]?.toc ?? null;
  const tocLoaded = tocTarget ? tocData.has(tocTarget.key) : true;
  useEffect(() => {
    if (!tocTarget || tocLoaded) return;
    let alive = true;
    const info = lib.bookIndex.books.get(tocTarget.bookId);
    // Title + folder: a Shulchan Aruch book lists its halachot (הלכות ציצית ...) instead of simanim.
    fetchLevel1(router, { id: tocTarget.bookId, totalLines: info?.totalLines ?? 0, title: info?.title ?? tocTarget.bookTitle, categoryPath: info?.categoryPath }, tocTarget.part)
      .then((entries) => alive && setEntry(tocTarget.key, entries))
      .catch((e) => {
        console.warn('level-1 toc failed', e);
        if (alive) setEntry(tocTarget.key, 'error');
      });
    return () => {
      alive = false;
    };
  }, [tocTarget, tocLoaded, router, lib.bookIndex, setEntry]);

  /** A column's rows (a TOC column: its loaded entries, or a loading / error row). */
  const rowsOf = (col: Column): Row[] => {
    const t = col.toc;
    if (!t) return col.rows;
    const d = tocData.get(t.key);
    if (Array.isArray(d)) return hasLevel1(d) ? [...col.rows, ...d.map((e): Row => ({ kind: 'toc', key: `t${e.id}`, target: t, title: e.title, line: e.line, range: e.range }))] : col.rows;
    return [...col.rows, { kind: 'toc-status', key: 'status', target: t, state: d === 'error' ? 'error' : 'loading' }];
  };

  // Android Back steps back through the tree (selection mode -> filter -> deepest column) before it leaves the app.
  // Registered while the library screen is focused, after the root guard: BackHandler calls the newest listener first.
  const backState = useRef({ selecting, filter, path });
  backState.current = { selecting, filter, path };
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        const b = backState.current;
        if (b.selecting) setSelecting(false);
        else if (b.filter) setFilter('');
        else if (b.path.length) setPath(b.path.slice(0, -1));
        else return false;
        return true;
      });
      return () => sub.remove();
    }, [setSelecting, setPath]),
  );

  /** Long press on a book downloaded to the device: offer to delete it (books of a full library package are not removable one by one). */
  const removable = (bookId: number) => !picking && lib.localIds.has(bookId) && !avail.busy(bookId);
  const askRemove = useCallback(
    async (bookId: number, title: string) => {
      if (!(await confirmAsk('למחוק מהמכשיר?', `הספר ״${title}״ יימחק מהמכשיר, ויהיה אפשר להוריד אותו שוב בכל עת.`, 'מחק'))) return;
      try {
        await downloads.remove([bookId]);
      } catch (e) {
        notify('המחיקה נכשלה', e instanceof Error ? e.message : String(e));
      }
    },
    [downloads],
  );

  const select = useCallback(
    (depth: number, id: string) => {
      // Re-tapping the open node closes everything to its left.
      setPath(path[depth] === id ? path.slice(0, depth) : [...path.slice(0, depth), id]);
    },
    [path, setPath],
  );

  // Reveal the newest (leftmost) column, keeping its parent visible on its right.
  useEffect(() => {
    const t = setTimeout(() => scrollRef.current?.scrollTo({ x: 0, animated: true }), 30);
    return () => clearTimeout(t);
  }, [columns.length, path]);

  const onLayout = (e: LayoutChangeEvent) => setWidth(Math.round(e.nativeEvent.layout.width));
  const perScreen = visibleColumnCount(width);
  const colWidth = width ? Math.floor(width / perScreen) : 0;

  const nameOf = (id: string) => {
    const col = columns.find((c) => c.parent === id);
    return col ? col.title.replace(/^(?:מפרשים על |תוכן עניינים: )/, '') : id;
  };

  /** Right-hand marker of a book: busy spinner, failure, or the cloud mark + size of a book that is not installed yet. */
  const marker = (bookId: number) => {
    if (!avail.enabled) return null;
    if (avail.busy(bookId)) return <ActivityIndicator size="small" color={colors.accent} testID={`book-busy-${bookId}`} />;
    if (avail.installed(bookId)) return null;
    const failure = avail.failure(bookId);
    return (
      <Text style={[s.cloud, failure ? s.cloudFail : null]} numberOfLines={1} testID={`book-cloud-${bookId}`} accessibilityLabel={failure ? 'ההורדה נכשלה' : 'לא מותקן, ניתן להוריד'}>
        {failure ? '⚠' : '☁'} {sizeLabel(avail.size(bookId))}
      </Text>
    );
  };
  const check = (ids: number[], testID: string) => {
    if (!picking || !ids.length) return null;
    const on = ids.every((id) => picked[id]);
    const some = !on && ids.some((id) => picked[id]);
    return (
      <Pressable onPress={() => toggle(ids)} hitSlop={6} style={s.check} accessibilityRole="checkbox" aria-checked={on} testID={testID}>
        <Text style={[s.checkText, (on || some) && s.checkTextOn]}>{on ? '☑' : some ? '▣' : '☐'}</Text>
      </Pressable>
    );
  };

  /**
   * `תוכן עניינים` pill beside `מפרשים (N)`, and working like it: the book's level-1 TOC opens in the next column (tap again =
   * closed); from a filter result, the tree at that book with its TOC open. Never inside the title's press target.
   */
  const isTocOpen = (row: Row, depth: number) => {
    const t = tocTargetOf(row);
    return !!t && path[depth] === tocPathId(t);
  };
  const tocPill = (row: Row, depth: number, where?: string) => {
    const t = tocTargetOf(row);
    if (!canExpand(t) || (where != null && row.kind !== 'book')) return null;
    const id = tocPathId(t);
    const open = where == null && isTocOpen(row, depth);
    return (
      <Pressable
        onPress={() => {
          if (tocData.get(t.key) === 'error') setEntry(t.key, null); // retry
          if (where != null && row.kind === 'book') {
            setFilter('');
            setPath([...(paths.get(row.node.id) ?? [row.node.id]).slice(0, -1), id]);
          } else select(depth, id);
        }}
        hitSlop={6}
        style={({ pressed }) => [s.commPill, open && s.commPillOn, pressed && s.pressed]}
        accessibilityRole="button"
        aria-expanded={open}
        accessibilityLabel={open ? 'כווץ תוכן עניינים' : 'הרחב תוכן עניינים'}
        testID={`tree-toc-toggle-${t.testKey}`}
      >
        {/* "תוכן": both pills fit side by side in a phone's 2-column width (the accessibility label says it in full). */}
        <Text style={[s.commPillText, open && s.commPillTextOn]} numberOfLines={1}>
          תוכן
        </Text>
      </Pressable>
    );
  };

  const renderRow = (row: Row, depth: number, where?: string) => {
    if (row.kind === 'toc') {
      const t = row.target;
      return (
        <Pressable
          onPress={() => onOpenBook(t.bookId, t.bookTitle, { part: t.part, line: row.line })}
          style={({ pressed }) => [s.row, pressed && s.pressed]}
          accessibilityRole="link"
          testID={`tree-toc-item-${t.testKey}-${row.line}`}
        >
          <View style={s.tocItemBody}>
            <Text style={s.tocItemText} numberOfLines={2}>
              {row.title}
            </Text>
            {row.range ? (
              <Text style={s.tocItemRange} numberOfLines={1} testID={`tree-toc-range-${t.testKey}-${row.line}`}>
                {row.range}
              </Text>
            ) : null}
          </View>
          <Text style={s.chevron}>{LEFT_CHEVRON}</Text>
        </Pressable>
      );
    }
    if (row.kind === 'toc-status') {
      return (
        <View style={s.row} testID={`tree-toc-status-${row.target.testKey}`}>
          {row.state === 'loading' ? <ActivityIndicator size="small" color={colors.accent} /> : <Text style={s.where}>לא ניתן לטעון את תוכן העניינים</Text>}
        </View>
      );
    }
    if (row.kind === 'section') {
      const active = path[depth] === row.node.id;
      return (
        <Pressable
          onPress={() => select(depth, row.node.id)}
          style={({ pressed }) => [s.row, active && s.rowActive, pressed && s.pressed]}
          accessibilityRole="button"
          aria-selected={active}
          aria-expanded={active}
          testID={`tree-sec-${row.node.id}`}
        >
          {active ? <View style={s.activeBar} /> : null}
          {check(bookIdsOf(row.node), `pick-sec-${row.node.id}`)}
          <FolderIcon open={active} />
          <Text style={[s.catName, active && s.catNameActive, depth === 0 && s.catRoot]} numberOfLines={2}>
            {row.node.name}
          </Text>
          <Text style={[s.count, active && s.catNameActive]}>{row.node.count}</Text>
          {/* RTL: the next column opens to the left. */}
          <Text style={[s.chevron, active && s.catNameActive]}>{LEFT_CHEVRON}</Text>
        </Pressable>
      );
    }
    if (row.kind === 'book') {
      const n = row.node;
      const bookId = n.bookId ?? 0;
      const cc = n.commentaryCount ?? 0;
      const active = where == null && path[depth] === n.id;
      const toc = tocPill(row, depth, where);
      const tocOpen = where == null && isTocOpen(row, depth);
      // Title on the full row width; the `מפרשים (N)` and `תוכן עניינים` pills sit side by side on their own line below it.
      return (
        <View style={[s.bookRow, (active || tocOpen) && s.rowActive]}>
          {active || tocOpen ? <View style={s.activeBar} /> : null}
          <View style={s.bookLine}>
            {check([bookId], n.part ? `pick-part-${bookId}-${n.partIndex ?? 0}` : `pick-book-${bookId}`)}
            <Pressable
              onPress={() => (picking ? toggle([bookId]) : onOpenBook(bookId, n.bookTitle ?? n.title ?? n.name, n.part ? { part: n.part } : undefined))}
              onLongPress={removable(bookId) ? () => void askRemove(bookId, n.bookTitle ?? n.title ?? n.name) : undefined}
              accessibilityHint={removable(bookId) ? 'לחיצה ארוכה: מחיקה מהמכשיר' : undefined}
              style={({ pressed }) => [s.rowMain, pressed && s.pressed]}
              accessibilityRole="link"
              // A part of the one-book Tur is a book row of its own: `tree-part-<id>-<i>` (the book id is shared by the four).
              testID={n.part ? `tree-part-${bookId}-${n.partIndex ?? 0}` : `tree-book-${bookId}`}
            >
              <BookIcon />
              <View style={s.flex}>
                <Text style={[s.bookTitle, avail.enabled && !avail.installed(bookId) && s.bookRemote]} numberOfLines={2}>
                  {n.title}
                </Text>
                {where ? (
                  <Text style={s.where} numberOfLines={1}>
                    {where}
                  </Text>
                ) : null}
              </View>
              {marker(bookId)}
            </Pressable>
          </View>
          {cc > 0 || toc ? (
            <View style={s.pills}>
          {cc > 0 ? (
            // The book's commentaries, together, in the next column (from a filter result: the tree at that book).
            <Pressable
              onPress={() => {
                if (where != null) {
                  setFilter('');
                  setPath(paths.get(n.id) ?? [n.id]);
                } else select(depth, n.id);
              }}
              hitSlop={6}
              style={({ pressed }) => [s.commPill, active && s.commPillOn, pressed && s.pressed]}
              accessibilityRole="button"
              aria-expanded={active}
              accessibilityLabel={`מפרשים על ${n.title ?? n.name}`}
              testID={n.part ? `tree-comm-${bookId}-p${n.partIndex ?? 0}` : `tree-comm-${bookId}`}
            >
              <Text style={[s.commPillText, active && s.commPillTextOn]} numberOfLines={1}>
                {`מפרשים (${cc})`}
              </Text>
            </Pressable>
          ) : null}
              {toc}
            </View>
          ) : null}
        </View>
      );
    }
    if (row.kind === 'open-base') {
      return (
        <Pressable
          onPress={() => onOpenBook(row.bookId, row.bookTitle ?? row.title, row.part ? { part: row.part } : undefined)}
          style={({ pressed }) => [s.row, s.openBase, pressed && s.pressed]}
          accessibilityRole="link"
          testID={`tree-open-base-${row.bookId}`}
        >
          <BookIcon />
          <Text style={[s.catName, s.catNameActive]} numberOfLines={2}>
            {`פתח את ${row.title}`}
          </Text>
        </Pressable>
      );
    }
    const toc = tocPill(row, depth, where);
    const tocOpen = where == null && isTocOpen(row, depth);
    return (
      <View style={[s.bookRow, tocOpen && s.rowActive]}>
        {tocOpen ? <View style={s.activeBar} /> : null}
        <View style={s.bookLine}>
      <Pressable
        onPress={() => (picking ? toggle([row.bookId]) : onOpenBook(row.bookId, row.title))}
        onLongPress={removable(row.bookId) ? () => void askRemove(row.bookId, row.title) : undefined}
        accessibilityHint={removable(row.bookId) ? 'לחיצה ארוכה: מחיקה מהמכשיר' : undefined}
        style={({ pressed }) => [s.rowMain, pressed && s.pressed]}
        accessibilityRole="link"
        testID={`tree-commentary-${row.bookId}`}
      >
        {check([row.bookId], `pick-book-${row.bookId}`)}
        <BookIcon />
        <View style={s.flex}>
          <Text style={[s.bookTitle, avail.enabled && !avail.installed(row.bookId) && s.bookRemote]} numberOfLines={2}>
            {row.leaf ? row.title : row.name}
          </Text>
          {!row.leaf && row.title !== row.name ? (
            <Text style={s.where} numberOfLines={1}>
              {row.title}
            </Text>
          ) : null}
          {where ? (
            <Text style={s.where} numberOfLines={1}>
              {where}
            </Text>
          ) : null}
        </View>
        {marker(row.bookId)}
        {row.tier ? (
          <Text style={[s.tier, row.tier === 'עיקריים' && s.tierCore]} numberOfLines={1}>
            {row.tier}
          </Text>
        ) : null}
      </Pressable>
        </View>
        {toc ? <View style={s.pills}>{toc}</View> : null}
      </View>
    );
  };

  const renderColumn = (col: Column) => (
    <View key={`col-${col.depth}-${col.parent ?? 'root'}`} ref={(n) => setWebDir(n, 'rtl')} style={[s.column, nativeDir('rtl'), { width: colWidth }]} testID={`library-column-${col.depth}`}>
      <Text style={s.columnTitle} numberOfLines={1}>
        {col.title}
      </Text>
      <FlatList
        data={rowsOf(col)}
        extraData={presenceVersion}
        keyExtractor={(r) => r.key}
        initialNumToRender={24}
        windowSize={7}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={<Text style={s.emptyCol}>אין ספרים בתיקייה זו</Text>}
        ListFooterComponent={
          col.toc && Array.isArray(tocData.get(col.toc.key)) && !hasLevel1(tocData.get(col.toc.key) as Level1Entry[]) ? (
            <Text style={s.emptyCol}>אין תוכן עניינים לספר זה</Text>
          ) : undefined
        }
        renderItem={({ item }) => renderRow(item, col.depth)}
      />
    </View>
  );

  /** `הורד הכל`: few missing books come as slices here; a big gap goes to the library manager's all-in-one archive. */
  const downloadAll = async () => {
    if (!index) return;
    const p = planDownloadAll(index, lib.bookIndex.books, true);
    if (p.mode === 'none') return notify('הספרייה כבר מותקנת', 'כל הספרים נמצאים במכשיר.');
    if (p.mode === 'archive') return nav.open('/library-manager');
    const r = await downloads.download(
      index.books.map((b) => b.appBookId),
      { bulk: true, label: `מוריד ${p.plan.entries.length} ספרים` },
    );
    if (r.failed.length) notify('חלק מהספרים לא ירדו', `${r.failed.length} ספרים נכשלו: ${r.failed[0].message}`);
  };

  const libraryEmpty = !!catalog && !catalog.sections.length && !catalog.commentarySections.length;

  return (
    <View style={s.root}>
      {header}
      <View style={s.tools}>
        {downloadTools ? (
          <View style={s.actions}>
            <Pressable onPress={() => setSelecting(!selecting)} style={[s.actBtn, selecting && s.actBtnOn]} accessibilityRole="button" aria-pressed={selecting} testID="pick-toggle">
              <Text style={[s.actText, selecting && s.actTextOn]}>{selecting ? 'סיום בחירה' : 'בחירת ספרים'}</Text>
            </Pressable>
            <Pressable onPress={downloadAll} style={s.actBtn} accessibilityRole="button" testID="download-all">
              <Text style={s.actText}>הורד הכל</Text>
            </Pressable>
            {/* Whole corpora (תנ"ך, ש"ס, הלכה ...) with a commentary level: the library manager's "הורדה לפי מאגרים" card. */}
            <Pressable onPress={() => nav.open('/library-manager')} style={s.actBtn} accessibilityRole="button" testID="open-corpus-download">
              <Text style={s.actText}>מאגרים</Text>
            </Pressable>
          </View>
        ) : null}
        <View style={s.filterRow}>
          <TextInput
            value={filter}
            onChangeText={setFilter}
            placeholder="סינון ספרים ומפרשים: שו״ע או״ח, ב״ק, רש״י…"
            placeholderTextColor={colors.textMuted}
            style={s.filter}
            autoCorrect={false}
            autoCapitalize="none"
            accessibilityLabel="סינון הספרייה"
            testID="library-filter"
          />
          {filter ? (
            <Pressable onPress={() => setFilter('')} hitSlop={10} style={s.filterClear} accessibilityLabel="נקה סינון" testID="library-filter-clear">
              <Text style={s.clearText}>✕</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      {path.length && !results ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={s.crumbBar} contentContainerStyle={s.crumbs} testID="library-breadcrumb">
          <Pressable onPress={() => setPath([])} hitSlop={6} testID="library-crumb-root">
            <Text style={s.crumb}>ספרייה</Text>
          </Pressable>
          {path.map((id, i) => (
            <View key={id} style={s.crumbItem}>
              <Text style={s.crumbSep}>{LEFT_CHEVRON}</Text>
              <Pressable onPress={() => setPath(path.slice(0, i + 1))} hitSlop={6} testID={`library-crumb-${i}`}>
                <Text style={[s.crumb, i === path.length - 1 && s.crumbLast]} numberOfLines={1}>
                  {nameOf(id)}
                </Text>
              </Pressable>
            </View>
          ))}
        </ScrollView>
      ) : null}
      <View style={s.strip} onLayout={onLayout}>
        {!catalog ? (
          <ActivityIndicator style={{ marginTop: spacing.xl }} color={colors.accent} />
        ) : libraryEmpty ? (
          emptyText === '' ? null : (
            <Text style={s.empty}>{emptyText ?? 'הספרייה ריקה. הורידו ספרייה או ייבאו ספרים ממסך ״ניהול״.'}</Text>
          )
        ) : results ? (
          <FlatList
            data={results}
            extraData={presenceVersion}
            keyExtractor={(r) => r.row.key}
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={
              <Text style={s.emptyCol} testID="library-filter-empty">
                לא נמצאו ספרים
              </Text>
            }
            renderItem={({ item }) => renderRow(item.row, 0, item.where || 'ספרייה')}
            testID="library-results"
          />
        ) : colWidth ? (
          <ScrollView
            ref={(n) => {
              scrollRef.current = n;
              setWebDir(n, 'ltr');
            }}
            horizontal
            style={nativeDir('ltr')}
            contentContainerStyle={[s.columns, nativeDir('ltr'), { minWidth: width }]}
            showsHorizontalScrollIndicator
            testID="library-columns"
          >
            {/* Deepest column first: LTR order puts it at the left edge, the root at the right. */}
            {columns.slice().reverse().map(renderColumn)}
          </ScrollView>
        ) : null}
      </View>
      {picking ? <PickBar catalog={catalog} /> : null}
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    root: { flex: 1 },
    flex: { flex: 1 },
    strip: { flex: 1 },
    tools: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm, paddingBottom: spacing.sm, gap: spacing.sm },
    filterRow: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: c.surface,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.border,
      paddingStart: spacing.md,
      paddingEnd: spacing.sm,
    },
    filter: { flex: 1, minHeight: 40, fontSize: 15, color: c.text, paddingVertical: 6, ...inputAlignRight },
    filterClear: { padding: spacing.sm },
    clearText: { fontSize: 15, color: c.textMuted },
    columns: { flexDirection: 'row', justifyContent: 'flex-end', flexGrow: 1 },
    column: { borderStartWidth: StyleSheet.hairlineWidth, borderStartColor: c.border, backgroundColor: c.background },
    columnTitle: { fontSize: 12, fontWeight: '700', color: c.textMuted, paddingHorizontal: spacing.md, paddingVertical: 6, backgroundColor: c.surfaceMuted, ...alignRight },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 48,
      paddingStart: spacing.md,
      paddingEnd: spacing.sm,
      paddingVertical: 6,
      gap: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
    },
    rowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, alignSelf: 'stretch', minHeight: 36 },
    rowActive: { backgroundColor: c.accentSoft },
    openBase: { backgroundColor: c.surfaceMuted },
    bookRow: { minHeight: 48, paddingStart: spacing.md, paddingEnd: spacing.sm, paddingVertical: 6, gap: 4, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
    bookLine: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    // Under the title, at the row's RTL start (the column is RTL on every platform: setWebDir / nativeDir), past the book icon.
    pills: { flexDirection: 'row', flexWrap: 'wrap', alignSelf: 'flex-start', gap: 6, marginStart: 24 },
    commPill: {
      borderRadius: 999,
      borderWidth: 1,
      borderColor: c.accent,
      paddingHorizontal: 8,
      paddingVertical: 2,
      minHeight: 26,
      justifyContent: 'center',
    },
    commPillOn: { backgroundColor: c.accent },
    commPillText: { fontSize: 12, fontWeight: '700', color: c.accent, ...alignRight },
    commPillTextOn: { color: c.surface },
    tocItemBody: { flex: 1 },
    tocItemText: { fontSize: 15, color: c.text, ...alignRight },
    tocItemRange: { fontSize: 12, color: c.textMuted, marginTop: 1, ...alignRight },
    activeBar: { position: 'absolute', start: 0, top: 0, bottom: 0, width: 3, backgroundColor: c.accent },
    pressed: { opacity: 0.7 },
    catName: { flex: 1, fontSize: 16, fontWeight: '600', color: c.text, ...alignRight },
    catRoot: { fontSize: 17, fontWeight: '700' },
    catNameActive: { color: c.accent },
    count: { fontSize: 12, color: c.textMuted },
    chevron: { fontSize: 18, color: c.textMuted, width: 12, textAlign: 'center' },
    bookRemote: { color: c.textMuted },
    cloud: { fontSize: 11, color: c.accent },
    cloudFail: { color: '#c0392b' },
    check: { paddingHorizontal: 2 },
    checkText: { fontSize: 22, color: c.textMuted },
    checkTextOn: { color: c.accent },
    actions: { flexDirection: 'row', gap: spacing.sm },
    actBtn: { flex: 1, minHeight: 36, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, borderWidth: 1, borderColor: c.accent },
    actBtnOn: { backgroundColor: c.accent },
    actText: { color: c.accent, fontWeight: '700', fontSize: 14 },
    actTextOn: { color: c.surface },
    bookTitle: { fontSize: 16, color: c.text, ...alignRight },
    where: { fontSize: 11, color: c.textMuted, ...alignRight },
    tier: { fontSize: 10, color: c.textMuted, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, paddingHorizontal: 6, paddingVertical: 1 },
    tierCore: { color: c.accent, borderColor: c.accent },
    emptyCol: { padding: spacing.lg, color: c.textMuted, fontSize: 13, textAlign: 'center' },
    empty: { textAlign: 'center', color: c.textMuted, marginTop: spacing.xl },
    crumbBar: { flexGrow: 0, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
    crumbs: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.lg, paddingVertical: 6, gap: 4 },
    crumbItem: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    crumb: { fontSize: 14, color: c.accent, fontWeight: '600', maxWidth: 160 },
    crumbLast: { color: c.text },
    crumbSep: { fontSize: 14, color: c.textMuted },
  });
