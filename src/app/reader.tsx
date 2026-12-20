/**
 * Reading workspace: a slim bar over the active tab's windowed reader.
 *   row 1: Home · tab strip (scrolls, long-press actions) · open-tabs counter (לשוניות פתוחות | היסטוריה sheet)
 *   row 2 (always visible, no toggle): תוכן עניינים · search · טעמים / ניקוד · Aa
 * The active tab already shows the current book and location, so there is no breadcrumb bar over the text.
 * The TOC (RTL cascading columns) is a slide-over drawer on phones and a docked panel beside the
 * text on wide screens. Only the active tab's reader is mounted; the others are restored from
 * their saved positions when re-activated.
 */
import { Stack, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { BackHandler, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Pressable } from '../components/Pressable';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useCrashTestHook } from '../components/AppErrorBoundary';
import { HomeIcon, SearchIcon } from '../components/Icons';
import { AppearanceSheet } from '../components/reader/AppearanceSheet';
import { BookReader } from '../components/reader/BookReader';
import { TabStrip } from '../components/reader/TabStrip';
import { TabSwitcher } from '../components/reader/TabSwitcher';
import { prefetchToc, TocDrawer } from '../components/reader/TocDrawer';
import { useLibrary } from '../db/LibraryContext';
import { runAfterRender } from '../lib/perf';
import { useBookVocalization } from '../db/useBookVocalization';
import { VocalizationToggles } from '../components/reader/VocalizationToggles';
import { peekReturn } from '../../shared/readerReturn';
import { partBookTitle } from '../../shared/bookParts';
import { returnToPreviousSource, useReaderReturns } from '../state/readerReturnStore';
import { selectActiveTab, useTabs } from '../state/tabsStore';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';
import { useAppNav } from '../lib/appNav';

/** After a tab is shown: its first window has loaded and the user is reading (the build never competes with it). */
const TOC_PREFETCH_MS = 1200;

export default function ReaderWorkspace() {
  useCrashTestHook('reader');
  const s = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const nav = useAppNav();
  const activeTab = useTabs(selectActiveTab);
  const vocal = useBookVocalization(activeTab?.bookId);
  const requestJump = useTabs((x) => x.requestJump);
  const [tocOpen, setTocOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const { width } = useWindowDimensions();
  // Tablets / desktop: the TOC docks beside the text and stays open after a jump.
  const docked = width >= 900;

  // No in-app Back button on the reader (the header has a Home button). Android system Back / gesture first returns to
  // the tab a "פתח בספר" left (readerReturnStore, one step per press), then pops the stack as usual.
  const goLibrary = nav.goHome;
  const returns = useReaderReturns((x) => x.stack);
  const tabs = useTabs((x) => x.tabs);
  const activeTabId = useTabs((x) => x.activeTabId);
  const returnTo = peekReturn(returns, { tabs, activeTabId });
  useFocusEffect(
    useCallback(() => {
      // Registered while the Reader is focused, after the root guard: BackHandler calls the newest listener first.
      const sub = BackHandler.addEventListener('hardwareBackPress', () => returnToPreviousSource());
      return () => sub.remove();
    }, []),
  );
  // The TOC opens from the cache: the active book's table of contents is built in the background once the reader has
  // settled (TOC_PREFETCH_MS after the tab is shown) and on press-in of the TOC button (a head start of the press).
  const { adapter, bookIndex } = useLibrary();
  const prefetchActiveToc = useCallback(() => {
    if (activeTab) prefetchToc(adapter, bookIndex, activeTab.bookId, activeTab.bookTitle, activeTab.part);
  }, [adapter, bookIndex, activeTab]);
  const tocBook = activeTab ? `${activeTab.bookId}:${activeTab.part ?? ''}` : '';
  useEffect(() => {
    if (!tocBook) return;
    const t = setTimeout(() => runAfterRender(prefetchActiveToc), TOC_PREFETCH_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tocBook, adapter]);

  // In-session only: leaving the Reader (Home, a Back that pops it) forgets the return steps.
  useEffect(() => () => useReaderReturns.getState().clear(), []);

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false, title: activeTab ? partBookTitle(activeTab.bookTitle, activeTab.part) : 'קורא' }} />
      <View style={[s.toolbar, { paddingTop: insets.top + 2 }]}>
        <Pressable onPress={goLibrary} hitSlop={8} style={({ pressed }) => [s.iconBtn, pressed && s.pressed]} accessibilityRole="button" accessibilityLabel="דף הבית" testID="reader-home">
          <HomeIcon size={19} />
        </Pressable>
        <TabStrip onOpenSwitcher={() => setSwitcherOpen(true)} />
      </View>
      <View style={s.displayBar} testID="reader-tools">
        <Pressable
          onPressIn={prefetchActiveToc}
          onPress={() => setTocOpen((v) => !v)}
          disabled={!activeTab}
          hitSlop={6}
          style={({ pressed }) => [s.iconBtn, pressed && s.pressed]}
          accessibilityRole="button"
          accessibilityLabel="תוכן עניינים"
          testID="toc-button"
        >
          <Text style={s.iconText}>☰</Text>
          <Text style={s.barLabel}>תוכן</Text>
        </Pressable>
        <Pressable
          onPress={() =>
            activeTab
              ? nav.open({ pathname: '/search', params: { bookId: String(activeTab.bookId), title: activeTab.bookTitle } })
              : nav.open('/search')
          }
          hitSlop={6}
          style={({ pressed }) => [s.iconBtn, pressed && s.pressed]}
          accessibilityRole="button"
          accessibilityLabel="חיפוש בספר"
          testID="reader-search"
        >
          <SearchIcon size={19} />
        </Pressable>
        {returnTo ? (
          <Pressable
            onPress={() => returnToPreviousSource()}
            hitSlop={6}
            style={s.returnBtn}
            accessibilityRole="button"
            accessibilityLabel={`חזרה אל ${returnTo.bookTitle}`}
            testID="reader-return"
          >
            <Text style={s.returnText} numberOfLines={1}>
              {`↩ ${returnTo.bookTitle}`}
            </Text>
          </Pressable>
        ) : null}
        <View style={s.flex} />
        <VocalizationToggles hasNikud={vocal.hasNikud} hasTaamim={vocal.hasTaamim} />
        <Pressable
          onPress={() => setAppearanceOpen(true)}
          hitSlop={6}
          style={({ pressed }) => [s.iconBtn, s.aaBtn, pressed && s.pressed]}
          accessibilityRole="button"
          accessibilityLabel="הגדרות תצוגה"
          testID="aa-button"
        >
          <Text style={s.aaText}>Aa</Text>
        </Pressable>
      </View>

      {activeTab ? (
        <View style={s.body}>
          {docked ? (
            <TocDrawer
              docked
              visible={tocOpen}
              bookId={activeTab.bookId}
              bookTitle={activeTab.bookTitle}
              part={activeTab.part}
              currentLine={activeTab.currentLineIndex}
              onClose={() => setTocOpen(false)}
              onSelect={(line) => requestJump(activeTab.tabId, line, true)}
            />
          ) : null}
          <View style={s.flex}>
            <BookReader key={`${activeTab.tabId}:${activeTab.bookId}:${activeTab.part ?? ''}`} tab={activeTab} />
          </View>
        </View>
      ) : (
        <View style={s.empty}>
          <Text style={s.emptyText}>אין ספרים פתוחים</Text>
          <Pressable onPress={goLibrary} style={s.emptyBtn} accessibilityRole="button">
            <Text style={s.emptyBtnText}>לספרייה</Text>
          </Pressable>
        </View>
      )}

      {activeTab && !docked ? (
        <TocDrawer
          visible={tocOpen}
          bookId={activeTab.bookId}
          bookTitle={activeTab.bookTitle}
          part={activeTab.part}
          currentLine={activeTab.currentLineIndex}
          onClose={() => setTocOpen(false)}
          onSelect={(line) => {
            setTocOpen(false);
            requestJump(activeTab.tabId, line, true);
          }}
        />
      ) : null}
      <AppearanceSheet visible={appearanceOpen} onClose={() => setAppearanceOpen(false)} hasNikud={vocal.hasNikud} hasTaamim={vocal.hasTaamim} />
      <TabSwitcher visible={switcherOpen} onClose={() => setSwitcherOpen(false)} />
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    toolbar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.xs,
      paddingBottom: 2,
      gap: 2,
      backgroundColor: c.surface,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
      zIndex: 2,
    },
    displayBar: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
      gap: spacing.xs,
      backgroundColor: c.surface,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: c.border,
      zIndex: 2,
    },
    body: { flex: 1, flexDirection: 'row' },
    flex: { flex: 1 },
    barLabel: { fontSize: 13, fontWeight: '600', color: c.accent },
    iconBtn: { minWidth: 36, height: 34, paddingHorizontal: 4, flexDirection: 'row', gap: 4, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md },
    /** Immediate press feedback (the action follows on release). */
    pressed: { opacity: 0.55, backgroundColor: c.surfaceMuted },
    iconText: { fontSize: 20, color: c.accent },
    aaBtn: { backgroundColor: c.accentSoft },
    returnBtn: { maxWidth: 150, height: 34, paddingHorizontal: spacing.sm, justifyContent: 'center', borderRadius: 999, backgroundColor: c.accentSoft },
    returnText: { fontSize: 13, fontWeight: '700', color: c.accent },
    aaText: { fontSize: 17, fontWeight: '700', color: c.accent },
    empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md },
    emptyText: { fontSize: 16, color: c.textMuted },
    emptyBtn: { backgroundColor: c.accent, paddingHorizontal: spacing.xl, paddingVertical: spacing.sm, borderRadius: radius.md },
    emptyBtnText: { color: c.surface, fontSize: 16, fontWeight: '600' },
  });

// A render error in this screen shows the Hebrew error screen (נסה שוב / חזור לספרייה), never a blank one.
export { RouteErrorBoundary as ErrorBoundary } from '../components/AppErrorBoundary';
