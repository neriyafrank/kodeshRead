/**
 * First-launch onboarding: 3 swipeable screens (welcome, how to study fast, download a library).
 * Copy + the "show it?" rule: shared/onboarding.js. Shown once (index.tsx redirects while `onboardingSeen` is false and no
 * library exists); re-openable from About ("מדריך פתיחה"). Every way out marks it seen and goes Home (`nav.goHome`).
 *
 * The pager is a horizontal ScrollView laid out LTR with its pages reversed (see lib/direction.ts): page 1 sits at the
 * RIGHT, so swiping right-to-left advances, like every other RTL pager. The pager's `direction: 'ltr'` cascades to every
 * descendant (Yoga + text alignment resolve against the node's layout direction), so each page re-asserts `direction: 'rtl'`
 * (`Page`): without it the feature rows put the icon on the LEFT and `alignRight` text (native `'left'`, END of an RTL
 * paragraph) landed on the physical left.
 */
import { Stack } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, type NativeScrollEvent, type NativeSyntheticEvent, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { Pressable } from '../components/Pressable';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { libraryAction, libraryState } from '../../shared/libraryRelease';
import { formatBytes, planPackages } from '../../shared/multipart';
import { COPY, hasAnyLibrary, onboardingPlans, SCREEN_COUNT } from '../../shared/onboarding';
import { CommentaryIcon, HistoryIcon, SearchIcon } from '../components/Icons';
import { confirmAnyway, useCloudManifest } from '../components/library/CloudLibraryCard';
import { OFFLINE_MESSAGE } from '../../shared/networkStatus';
import { useLibrary } from '../db/LibraryContext';
import { isWeb } from '../db/library';
import { useAppNav } from '../lib/appNav';
import { alignCenter, alignRight, isolateLtr, nativeDir, setWebDir } from '../lib/direction';
import { isPreviewCloudDownload, storageVerdict } from '../services/cloudLibrary';
import { useLibraryActions } from '../services/libraryActions';
import { useLibraryJobs } from '../state/libraryJobs';
import { useLibrarySettings } from '../state/libraryStore';
import { radius, spacing, useAppTheme, useThemedStyles, type Palette } from '../theme';

const LAST = SCREEN_COUNT - 1;
type PagerHandle = { scrollTo: (o: { x: number; y?: number; animated?: boolean }) => void };

export default function OnboardingScreen() {
  const s = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const nav = useAppNav();
  const { width } = useWindowDimensions();
  const setSeen = useLibrarySettings((x) => x.setOnboardingSeen);
  const scroller = useRef<PagerHandle | null>(null);
  const [index, setIndex] = useState(0);

  // Page i (0 = welcome) sits at offset (LAST - i) * width in the reversed LTR strip.
  const offsetOf = useCallback((i: number) => (LAST - i) * width, [width]);
  const goTo = useCallback(
    (i: number) => {
      setIndex(i);
      scroller.current?.scrollTo({ x: offsetOf(i), animated: true });
    },
    [offsetOf],
  );
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const i = LAST - Math.round(e.nativeEvent.contentOffset.x / width);
    if (i >= 0 && i <= LAST) setIndex((cur) => (cur === i ? cur : i));
  };
  const setScroller = (node: PagerHandle | null) => {
    scroller.current = node;
    setWebDir(node, 'ltr');
  };
  // Keep the current page under the viewport after a rotation / resize.
  useEffect(() => {
    scroller.current?.scrollTo({ x: offsetOf(index), animated: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [width]);

  /** Every way out: remember it was seen, then Home. */
  const finish = useCallback(() => {
    setSeen(true);
    nav.goHome();
  }, [setSeen, nav]);
  /** "בחירת מאגרים להורדה": Home underneath, the library manager (its corpus card) on top: Back returns Home. */
  const pickCorpora = useCallback(() => {
    finish();
    setTimeout(() => nav.open('/library-manager'), 0);
  }, [finish, nav]);

  return (
    <View style={[s.screen, { paddingTop: insets.top } /* bottom inset: root layout */]} testID="onboarding-screen">
      <Stack.Screen options={{ headerShown: false, gestureEnabled: false }} />
      <View style={s.topBar}>
        {index < LAST ? (
          <Pressable onPress={finish} hitSlop={12} accessibilityRole="button" accessibilityLabel={COPY.skip} testID="onboarding-skip">
            <Text style={s.skip}>{COPY.skip}</Text>
          </Pressable>
        ) : null}
      </View>

      <ScrollView
        ref={setScroller}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        style={[s.pager, nativeDir('ltr')]}
        contentOffset={{ x: offsetOf(0), y: 0 }}
        scrollEventThrottle={16}
        onScroll={onScroll}
        testID="onboarding-pager"
      >
        <Page width={width} testID="onboarding-page-3">
          <ActionPage onFinish={finish} onPickCorpora={pickCorpora} />
        </Page>
        <Page width={width} testID="onboarding-page-2">
          <StudyPage />
        </Page>
        <Page width={width} testID="onboarding-page-1">
          <WelcomePage />
        </Page>
      </ScrollView>

      <View style={s.footer}>
        <View style={s.dots} accessibilityLabel={`מסך ${index + 1} מתוך ${SCREEN_COUNT}`} testID="onboarding-dots">
          {Array.from({ length: SCREEN_COUNT }, (_, i) => (
            <Pressable key={i} onPress={() => goTo(i)} hitSlop={8} accessibilityRole="button" testID={`onboarding-dot-${i + 1}`}>
              <View style={[s.dot, i === index && s.dotActive]} />
            </Pressable>
          ))}
        </View>
        {index < LAST ? (
          <Pressable onPress={() => goTo(index + 1)} style={({ pressed }) => [s.primary, pressed && s.pressed]} accessibilityRole="button" testID="onboarding-next">
            <Text style={s.primaryText}>{COPY.next}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function Page({ width, children, testID }: { width: number; children: React.ReactNode; testID: string }) {
  const s = useThemedStyles(createStyles);
  return (
    <ScrollView style={[{ width }, nativeDir('rtl')]} contentContainerStyle={[s.pageContent, nativeDir('rtl')]} showsVerticalScrollIndicator={false} testID={testID}>
      {children}
    </ScrollView>
  );
}

function WelcomePage() {
  const s = useThemedStyles(createStyles);
  return (
    <View style={s.pageInner} testID="onboarding-welcome">
      <View style={s.logoWrap}>
        <Image source={require('../../assets/icon.png')} style={s.logo} accessibilityLabel="קרן זוית" />
      </View>
      <Text style={s.title} accessibilityRole="header">
        {COPY.welcome.title}
      </Text>
      <Text style={s.subtitle}>{COPY.welcome.subtitle}</Text>
      <View style={s.badges}>
        {COPY.welcome.badges.map((b) => (
          <View key={b} style={s.badge}>
            <Text style={s.badgeText}>{b}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function FeatureIcon({ id }: { id: 'jump' | 'commentary' | 'tabs' }) {
  const c = useAppTheme();
  if (id === 'jump') return <SearchIcon color={c.accent} size={22} />;
  if (id === 'commentary') return <CommentaryIcon color={c.accent} size={22} />;
  return <HistoryIcon color={c.accent} size={22} />;
}

function StudyPage() {
  const s = useThemedStyles(createStyles);
  return (
    <View style={s.pageInner} testID="onboarding-study">
      <Text style={s.title} accessibilityRole="header">
        {COPY.study.title}
      </Text>
      <View style={s.features}>
        {COPY.study.features.map((f) => (
          <View key={f.id} style={s.feature} testID={`onboarding-feature-${f.id}`}>
            <View style={s.featureIcon}>
              <FeatureIcon id={f.id} />
            </View>
            <View style={s.featureText}>
              <Text style={s.featureTitle}>{f.title}</Text>
              <Text style={s.featureBody}>{f.body}</Text>
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

/** Screen 3: the real download actions (the same `downloadCloud` flow as the library manager) or "enter the library". */
function ActionPage({ onFinish, onPickCorpora }: { onFinish: () => void; onPickCorpora: () => void }) {
  const s = useThemedStyles(createStyles);
  const c = useAppTheme();
  const lib = useLibrary();
  const actions = useLibraryActions();
  const busy = useLibraryJobs((x) => !!x.job);
  const recorded = useLibrarySettings((x) => x.installedCloud);
  const { state, retry, manifestUrl } = useCloudManifest();

  // Books downloaded one by one do not count as "installed" here: the download choices stay on offer (the copy says they exist).
  const installed = hasAnyLibrary({ core: lib.core, extended: lib.extended, userBookCount: lib.userBookCount });
  const manifest = state.status === 'ready' ? state.manifest : null;
  const canDownload = !busy && (!isWeb || isPreviewCloudDownload());
  const plans = manifest ? onboardingPlans(manifest) : [];
  // The same entry point the manager's card uses; only a fresh install (nothing on the device) is offered here.
  const fresh = manifest ? libraryAction({ state: libraryState({ coreInfo: lib.core?.info ?? null, extendedInfo: lib.extended?.info ?? null, recorded }), manifest }).mode === 'choose' : false;

  const download = (plan: 'core' | 'full') => {
    if (!manifest) return;
    const go = () => {
      // Runs in the background (foreground service); progress is on Home (JobStatus) and in the library manager.
      void actions.downloadCloud(manifest, manifestUrl, plan);
      onFinish();
    };
    const verdict = storageVerdict(manifest, plan);
    if (!verdict.ok) confirmAnyway('אין מספיק מקום פנוי', `${verdict.message ?? ''}\n\nלהמשיך בכל זאת?`, 'המשך', go);
    else go();
  };

  if (installed) {
    return (
      <View style={s.pageInner} testID="onboarding-action-installed">
        <Text style={s.title} accessibilityRole="header">
          {COPY.action.installedTitle}
        </Text>
        <Text style={s.subtitle}>{COPY.action.installedSubtitle}</Text>
        <Pressable onPress={onFinish} style={({ pressed }) => [s.primary, s.fullWidth, pressed && s.pressed]} accessibilityRole="button" testID="onboarding-enter">
          <Text style={s.primaryText}>{COPY.action.enter}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={s.pageInner} testID="onboarding-action">
      <Text style={s.title} accessibilityRole="header">
        {COPY.action.title}
      </Text>
      <Text style={s.subtitle} testID="onboarding-action-subtitle">
        {lib.localBookCount > 0 ? COPY.action.subtitleSome : COPY.action.subtitle}
      </Text>

      {state.status === 'loading' ? <ActivityIndicator color={c.accent} testID="onboarding-loading" /> : null}
      {state.status === 'error' ? (
        <View style={s.gap}>
          <Text style={s.error} testID="onboarding-error">
            {state.offline ? `${OFFLINE_MESSAGE} ${COPY.action.unavailable}` : COPY.action.unavailable}
          </Text>
          <Pressable onPress={retry} accessibilityRole="button" testID="onboarding-retry">
            <Text style={s.link}>{COPY.action.retry}</Text>
          </Pressable>
        </View>
      ) : null}

      {manifest && fresh
        ? plans.map((plan) => {
            const p = planPackages(manifest, plan);
            const core = plan === 'core';
            return (
              <View key={plan} style={s.gap}>
                <Pressable
                  onPress={() => download(plan)}
                  disabled={!canDownload}
                  style={({ pressed }) => [core ? s.primary : s.outlined, s.fullWidth, !canDownload && s.disabled, pressed && s.pressed]}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !canDownload }}
                  testID={core ? 'onboarding-download-core' : 'onboarding-download-full'}
                >
                  <Text style={core ? s.primaryText : s.outlinedText}>{core ? COPY.action.coreLabel : COPY.action.fullLabel}</Text>
                  <Text style={core ? s.metaOnAccent : s.meta} testID={`onboarding-size-${plan}`}>
                    {isolateLtr(`${formatBytes(p.totalZipBytes)} · ${p.bookCount.toLocaleString('he-IL')} ספרים`)}
                  </Text>
                </Pressable>
                <Text style={s.body}>{core ? COPY.action.coreBody : COPY.action.fullBody}</Text>
              </View>
            );
          })
        : null}
      {isWeb && !isPreviewCloudDownload() ? <Text style={s.body}>{COPY.action.webOnly}</Text> : null}

      {lib.onDemand ? (
        <Pressable onPress={onPickCorpora} style={({ pressed }) => [s.outlined, s.fullWidth, pressed && s.pressed]} accessibilityRole="button" testID="onboarding-pick-corpora">
          <Text style={s.outlinedText}>{COPY.action.pickLabel}</Text>
          <Text style={s.meta}>{COPY.action.pickBody}</Text>
        </Pressable>
      ) : null}

      <Pressable onPress={onFinish} hitSlop={10} style={s.later} accessibilityRole="button" testID="onboarding-later">
        <Text style={s.link}>{COPY.action.later}</Text>
      </Pressable>
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    topBar: { height: 44, flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', paddingHorizontal: spacing.lg },
    skip: { color: c.textMuted, fontSize: 15, fontWeight: '600' },
    pager: { flex: 1 },
    pageContent: { flexGrow: 1, justifyContent: 'center', padding: spacing.xl },
    pageInner: { gap: spacing.lg, alignItems: 'center', width: '100%', maxWidth: 360, alignSelf: 'center' },
    logoWrap: { alignSelf: 'center', width: 112, height: 112, borderRadius: 28, overflow: 'hidden', borderWidth: 1, borderColor: c.border },
    logo: { width: 112, height: 112 },
    title: { ...alignCenter, color: c.text, fontSize: 26, fontWeight: '800', lineHeight: 34 },
    subtitle: { ...alignCenter, color: c.textMuted, fontSize: 16, lineHeight: 25, maxWidth: 320 },
    badges: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: spacing.sm },
    badge: { backgroundColor: c.accentSoft, borderRadius: 999, paddingVertical: spacing.sm, paddingHorizontal: spacing.md },
    badgeText: { color: c.accent, fontSize: 14, fontWeight: '700' },
    features: { gap: spacing.md, alignSelf: 'stretch' },
    feature: { flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start', backgroundColor: c.surface, borderWidth: 1, borderColor: c.border, borderRadius: radius.lg, padding: spacing.md },
    featureIcon: { width: 40, height: 40, borderRadius: radius.md, backgroundColor: c.accentSoft, alignItems: 'center', justifyContent: 'center' },
    featureText: { flex: 1, gap: 2 },
    featureTitle: { ...alignRight, color: c.text, fontSize: 16, fontWeight: '800' },
    featureBody: { ...alignRight, color: c.textMuted, fontSize: 14, lineHeight: 21 },
    footer: { paddingHorizontal: spacing.xl, paddingBottom: spacing.lg, gap: spacing.lg, alignItems: 'stretch' },
    dots: { flexDirection: 'row', justifyContent: 'center', gap: spacing.sm },
    dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: c.border },
    dotActive: { width: 22, backgroundColor: c.accent },
    primary: { backgroundColor: c.accent, borderRadius: radius.md, paddingVertical: spacing.md, paddingHorizontal: spacing.lg, alignItems: 'center', gap: 2 },
    primaryText: { color: c.surface, fontSize: 17, fontWeight: '800', textAlign: 'center' },
    outlined: { borderWidth: 1.5, borderColor: c.accent, borderRadius: radius.md, paddingVertical: spacing.md, paddingHorizontal: spacing.lg, alignItems: 'center', gap: 2 },
    outlinedText: { color: c.accent, fontSize: 17, fontWeight: '800', textAlign: 'center' },
    meta: { color: c.textMuted, fontSize: 13, textAlign: 'center' },
    metaOnAccent: { color: c.surface, opacity: 0.85, fontSize: 13, textAlign: 'center' },
    fullWidth: { alignSelf: 'center', maxWidth: 320, width: '100%' },
    gap: { gap: spacing.xs, alignItems: 'center', alignSelf: 'stretch' },
    body: { ...alignCenter, color: c.textMuted, fontSize: 14, lineHeight: 21, maxWidth: 300 },
    error: { ...alignCenter, color: c.danger, fontSize: 14 },
    link: { color: c.accent, fontSize: 15, fontWeight: '600', textAlign: 'center' },
    later: { alignSelf: 'center', paddingVertical: spacing.sm },
    disabled: { opacity: 0.5 },
    pressed: { opacity: 0.6 },
  });

// A render error in this screen shows the Hebrew error screen (נסה שוב / חזור לספרייה), never a blank one.
export { RouteErrorBoundary as ErrorBoundary } from '../components/AppErrorBoundary';
