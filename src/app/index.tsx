import { Redirect, Stack } from 'expo-router';
import { useCallback } from 'react';
import { Alert, Platform, StyleSheet, Text, View } from 'react-native';
import { Pressable } from '../components/Pressable';

import { homeLayout } from '../../shared/homeLayout';
import { shouldShowOnboarding } from '../../shared/onboarding';
import type { ResolvedItem } from '../../shared/dailyLearning';
import type { JumpResult } from '../../shared/quickJump';
import { SearchIcon } from '../components/Icons';
import { DailyLearningCard } from '../components/learning/DailyLearning';
import { JobStatus } from '../components/library/JobStatus';
import { LibraryNotice } from '../components/library/LibraryNotice';
import { OnboardingCard } from '../components/library/OnboardingCard';
import { ResumeCards } from '../components/library/ResumeCard';
import { LibraryColumns } from '../components/LibraryColumns';
import { QuickJumpBar } from '../components/QuickJumpBar';
import { useLibrary } from '../db/LibraryContext';
import { useBookIndex } from '../services/bookLibrary';
import { useOpenBook } from '../services/openBook';
import { useLibraryJobs } from '../state/libraryJobs';
import { useLibrarySettings } from '../state/libraryStore';
import { useDownloadLearningTarget, useOpenLearningTarget } from '../services/dailyLearningNav';
import { useTabs } from '../state/tabsStore';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';
import { useAppNav } from '../lib/appNav';

export default function LibraryScreen() {
  const s = useThemedStyles(createStyles);
  const nav = useAppNav();
  const tabCount = useTabs((x) => x.tabs.length);
  const { core, onDemand, userBookCount, localBookCount, extended } = useLibrary();
  const onboardingDismissed = useLibrarySettings((x) => x.onboardingDismissed);
  const index = useBookIndex(onDemand);
  const layout = homeLayout({ onDemand, indexReady: !!index.index, indexError: index.status === 'error' });
  // Legacy libraries (built on the device / monolithic) keep the welcome card above the tree while they are empty.
  const showOnboarding = !onDemand && !core && !(userBookCount > 0 && onboardingDismissed);
  // 3-screen first-launch onboarding: once, and never on a device that already has a library (e2e: __KODESHREAD_SKIP_ONBOARDING__).
  const onboardingSeen = useLibrarySettings((x) => x.onboardingSeen);
  const jobRunning = useLibraryJobs((x) => !!x.job);
  const goOnboarding = shouldShowOnboarding({
    seen: onboardingSeen,
    core,
    extended,
    localBookCount,
    userBookCount,
    jobRunning,
    skip: !!(globalThis as { __KODESHREAD_SKIP_ONBOARDING__?: boolean }).__KODESHREAD_SKIP_ONBOARDING__,
  });

  const openBookDownloading = useOpenBook();
  const openBook = useCallback(
    (bookId: number, bookTitle: string, line?: number, highlight = false) => void openBookDownloading(bookId, bookTitle, { line, highlight }),
    [openBookDownloading],
  );

  const onJump = useCallback((r: JumpResult) => openBook(r.bookId, r.bookTitle, r.targetLine, !r.suggestion), [openBook]);
  const openLearningTarget = useOpenLearningTarget();
  // A study item whose book is not on the device (not downloaded yet and not a personal book): explain how to get it.
  const downloadLearning = useDownloadLearningTarget();
  const onMissingLearning = useCallback(
    async (item: ResolvedItem) => {
      // In the cloud library: one tap downloads the book and opens today's exact passage.
      const done = await downloadLearning(item);
      if (done === 'opened') nav.open('/reader');
      if (done !== 'none') return;
      const go = () => nav.open('/library-manager');
      const msg = `הספר ״${item.title}״ עדיין לא נמצא במכשיר. אפשר להוריד ספרייה מוכנה מהענן, או לייבא אותו כספר אישי. לפתוח את ניהול הספרייה?`;
      if (Platform.OS === 'web') {
        if (typeof window !== 'undefined' && window.confirm(msg)) go();
        return;
      }
      Alert.alert('הספר לא נמצא', msg, [
        { text: 'ביטול', style: 'cancel' },
        { text: 'לניהול ספרייה', onPress: go },
      ]);
    },
    [nav, downloadLearning],
  );

  if (goOnboarding) return <Redirect href="/onboarding" />;

  return (
    <View style={s.screen}>
      <Stack.Screen
        options={{
          title: 'ספרייה',
          headerRight: () => (
            <View style={s.headerBtns}>
              <Pressable
                onPress={() => nav.open('/library-manager')}
                hitSlop={8}
                style={({ pressed }) => [s.searchBtn, pressed && s.pressed]}
                accessibilityRole="button"
                accessibilityLabel="הגדרות"
                testID="open-library-manager"
              >
                <Text style={s.tabsBtnText}>הגדרות</Text>
              </Pressable>
              <Pressable onPress={() => nav.open('/search')} hitSlop={8} style={({ pressed }) => [s.searchBtn, pressed && s.pressed]} accessibilityRole="button" accessibilityLabel="חיפוש בטקסט" testID="open-search">
                <SearchIcon size={18} />
                <Text style={s.tabsBtnText}>חיפוש</Text>
              </Pressable>
              {tabCount ? (
                <Pressable onPress={() => nav.open('/reader')} hitSlop={8} style={({ pressed }) => [s.tabsBtn, pressed && s.pressed]} accessibilityRole="button" testID="open-workspace">
                  <Text style={s.tabsBtnText}>לשוניות</Text>
                  <View style={s.badge}>
                    <Text style={s.badgeText}>{tabCount}</Text>
                  </View>
                </Pressable>
              ) : null}
            </View>
          ),
        }}
      />
      <JobStatus compact onPress={() => nav.open('/library-manager')} />
      <ResumeCards />
      <QuickJumpBar onJump={onJump} />
      {/* Always shown, first: the daily-study bar sits above the library tree. */}
      <DailyLearningCard onOpen={(t) => openLearningTarget(t) && nav.open('/reader')} onMissing={onMissingLearning} />
      <View style={s.divider} />
      {layout.notice === 'index-error' ? (
        <View style={s.notice} testID="index-error">
          <Text style={s.noticeText}>לא ניתן לטעון את רשימת הספרים מהענן. בדקו את החיבור כדי לראות את הספרייה המלאה.</Text>
          <Pressable onPress={index.retry} style={s.noticeBtn} accessibilityRole="button" testID="index-retry">
            <Text style={s.noticeBtnText}>נסה שוב</Text>
          </Pressable>
        </View>
      ) : null}
      {/* Library not (fully) downloaded yet: why the tree / search are here and what a tap on a ☁ book does. */}
      <LibraryNotice screen="home" testID="library-notice" onAction={() => nav.open('/library-manager')} />
      {layout.tree ? (
        <View style={s.tree}>
          <LibraryColumns
            onOpenBook={(id, title, o) => void openBookDownloading(id, title, { line: o?.line, part: o?.part, highlight: o?.line != null })}
            header={showOnboarding ? <OnboardingCard hasUserBooks={userBookCount > 0} /> : undefined}
            emptyText={showOnboarding || onDemand ? '' : undefined}
          />
        </View>
      ) : null}
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    notice: { margin: spacing.md, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.surface, borderWidth: 1, borderColor: c.border, gap: spacing.sm },
    noticeText: { color: c.textMuted, fontSize: 14, writingDirection: 'rtl' },
    noticeBtn: { alignSelf: 'flex-start', paddingVertical: 6, paddingHorizontal: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: c.accent },
    noticeBtnText: { color: c.accent, fontWeight: '700' },
    divider: { height: 1, backgroundColor: c.border },
    tree: { flex: 1 },
    headerBtns: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
    searchBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: spacing.sm },
    tabsBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: spacing.sm },
    tabsBtnText: { color: c.accent, fontSize: 15, fontWeight: '600' },
    /** Immediate press feedback on the header actions. */
    pressed: { opacity: 0.55 },
    badge: { minWidth: 22, height: 22, borderRadius: radius.md, backgroundColor: c.accent, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 5 },
    badgeText: { color: c.surface, fontSize: 12, fontWeight: '700' },
  });

// A render error in this screen shows the Hebrew error screen (נסה שוב / חזור לספרייה), never a blank one.
export { RouteErrorBoundary as ErrorBoundary } from '../components/AppErrorBoundary';
