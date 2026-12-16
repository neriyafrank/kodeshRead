import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { NavigationBar } from 'expo-navigation-bar';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { Platform, StyleSheet } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { LibraryProvider } from '../db/LibraryContext';
import { BookDownloadBanner } from '../components/library/BookDownloadBanner';
import { CloudDownloadLifecycle, IngestionLifecycle } from '../services/ingestionLifecycle';
import { useBackGuard } from '../lib/appNav';
import { ensureRTL } from '../lib/rtl';
import { useLibrarySettings, useLibraryUi } from '../state/libraryStore';
import { useSearch } from '../state/searchStore';
import { BootShell } from '../components/BootShell';
import { loadReaderFonts } from '../fonts';
import { perfLog, sinceStart } from '../lib/perf';
import { useSettings } from '../state/settingsStore';
import { useTabs } from '../state/tabsStore';
import { useHydrated } from '../state/useHydrated';
import { colors, useAppTheme } from '../theme';
import { BOOT_SPLASH_MAX_MS, bootReady } from '../../shared/bootPlan';

// Web preview: no I18nManager.forceRTL, so flip the document direction instead.
if (Platform.OS === 'web' && typeof document !== 'undefined') {
  document.documentElement.dir = 'rtl';
  document.documentElement.lang = 'he';
}

const PERSISTED_STORES = [useSettings, useTabs, useLibraryUi, useSearch, useLibrarySettings];

// Cold start (shared/bootPlan.js): the native splash stays up only until the persisted stores (theme, tabs) are read,
// so the first JS frame is the themed app shell, never a light flash under a dark theme. Fonts never gate it: they
// register in the background and the reader-text surfaces re-render when they are in (src/fonts.ts useReaderFont).
SplashScreen.preventAutoHideAsync().catch(() => undefined);
void loadReaderFonts();
let splashHidden = false;
function hideSplash(reason: string) {
  if (splashHidden) return;
  splashHidden = true;
  perfLog('boot-shell', { at: sinceStart(), reason });
  try {
    SplashScreen.hide();
  } catch {
    // no native splash (web preview / Expo Go): nothing to hide
  }
}

type BootState = { status: 'loading' } | { status: 'reloading' } | { status: 'ready' };

export default function RootLayout() {
  const [state, setState] = useState<BootState>({ status: 'loading' });
  const storesHydrated = useHydrated(PERSISTED_STORES);
  const theme = useAppTheme();
  useBackGuard();

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        if (await ensureRTL()) {
          if (alive) setState({ status: 'reloading' });
          return;
        }
        if (alive) setState({ status: 'ready' });
      } catch (e) {
        console.error(e);
        if (alive) setState({ status: 'ready' });
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const ready = bootReady({ rtl: state.status, storesHydrated });
  // The themed shell is on screen: the splash goes now (the library opens behind the shell). A safety net hides it even
  // if hydration never finishes (a broken storage must not leave the user on the splash).
  useEffect(() => {
    if (ready) hideSplash('ready');
  }, [ready]);
  useEffect(() => {
    const t = setTimeout(() => hideSplash('timeout'), BOOT_SPLASH_MAX_MS);
    return () => clearTimeout(t);
  }, []);

  return (
    <SafeAreaProvider>
      {/* Edge-to-edge: the bottom inset (3-button bar / gesture handle) is reserved HERE, once, in the theme colour,
          so no screen draws behind the system buttons; screens never add insets.bottom again (shared/systemBars.js).
          Overlay Modals are their own windows and pad themselves. */}
      <SafeAreaView edges={['bottom']} style={[styles.root, { backgroundColor: theme.background }]} testID="root-safe-bottom">
        <StatusBar style={theme.statusBar} />
        <NavigationBar style={theme.navigationBar} />
        {ready ? (
          <LibraryProvider fallback={(error) => <BootShell error={error} />}>
            <IngestionLifecycle />
            <CloudDownloadLifecycle />
            <Stack
              screenOptions={{
                headerStyle: { backgroundColor: theme.background },
                headerTintColor: theme.accent,
                headerTitleStyle: { color: theme.text, fontWeight: '700' },
                headerShadowVisible: theme.name !== 'dark',
                contentStyle: { backgroundColor: theme.background },
              }}
            >
              <Stack.Screen name="library-manager" options={{ presentation: 'modal', title: 'ניהול ספרייה ועדכונים' }} />
              <Stack.Screen name="onboarding" options={{ headerShown: false, gestureEnabled: false }} />
              <Stack.Screen name="about" options={{ title: 'אודות' }} />
            </Stack>
            <BookDownloadBanner />
          </LibraryProvider>
        ) : (
          <BootShell error={null} />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
});

// Last line of defence (an error in the layout / providers themselves): same Hebrew error screen.
export { RootErrorBoundary as ErrorBoundary } from '../components/AppErrorBoundary';
