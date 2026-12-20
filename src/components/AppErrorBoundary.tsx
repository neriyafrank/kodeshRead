/**
 * App-wide error screen: a render exception never leaves a blank white screen.
 *
 * expo-router wraps every route that exports `ErrorBoundary` (and the root `_layout.tsx`) in its own boundary, so a
 * crashing screen shows this calm Hebrew screen while the navigator and the other screens stay alive:
 *   - "נסה שוב"        re-renders the route (expo-router `retry`),
 *   - "חזור לספרייה"   goes Home (useAppNav.goHome), then re-renders,
 *   - "פרטי שגיאה"     folds out the message + top stack frames (shared/errorReport.js), selectable, with
 *                       "העתק פרטי שגיאה" so a tester can paste it into WhatsApp. No tracking SDK.
 *
 * e2e: `globalThis.__KODESHREAD_FORCE_RENDER_ERROR__ = '<where>'` makes `useCrashTestHook('<where>')` throw once per render.
 */
import * as Clipboard from 'expo-clipboard';
import Constants from 'expo-constants';
import { Stack, type ErrorBoundaryProps } from 'expo-router';
import { useState } from 'react';
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Pressable } from './Pressable';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { formatErrorReport } from '../../shared/errorReport';
import { useAppNav } from '../lib/appNav';
import { alignRight } from '../lib/direction';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

/** e2e only: throws while `__KODESHREAD_FORCE_RENDER_ERROR__` names this place. */
export function useCrashTestHook(where: string) {
  if ((globalThis as { __KODESHREAD_FORCE_RENDER_ERROR__?: string }).__KODESHREAD_FORCE_RENDER_ERROR__ === where) {
    throw new Error(`test render error (${where})`);
  }
}

export function ErrorScreen({ error, onRetry, onHome, where }: { error: Error; onRetry: () => void; onHome?: () => void; where?: string }) {
  const s = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);
  const report = formatErrorReport(error, {
    where,
    platform: `${Platform.OS} ${String(Platform.Version ?? '')}`.trim(),
    version: Constants.expoConfig?.version ?? null,
    time: new Date().toISOString(),
  });

  const copy = async () => {
    try {
      const ok = await Clipboard.setStringAsync(report);
      setCopied(ok === false ? 'fail' : 'ok');
    } catch {
      setCopied('fail');
    }
  };

  return (
    <ScrollView style={s.screen} contentContainerStyle={[s.content, { paddingTop: insets.top + spacing.xl }]} testID="error-screen">
      <Text style={s.icon} accessibilityElementsHidden importantForAccessibility="no">
        ⚠︎
      </Text>
      <Text style={s.title} accessibilityRole="header">
        אירעה שגיאה לא צפויה
      </Text>
      <Text style={s.body}>משהו השתבש בהצגת המסך. אפשר לנסות שוב, או לחזור לספרייה ולהמשיך משם.</Text>
      <View style={s.actions}>
        <Pressable onPress={onRetry} style={({ pressed }) => [s.primary, pressed && s.pressed]} accessibilityRole="button" testID="error-retry">
          <Text style={s.primaryText}>נסה שוב</Text>
        </Pressable>
        {onHome ? (
          <Pressable onPress={onHome} style={({ pressed }) => [s.secondary, pressed && s.pressed]} accessibilityRole="button" testID="error-home">
            <Text style={s.secondaryText}>חזור לספרייה</Text>
          </Pressable>
        ) : null}
      </View>
      <Pressable
        onPress={() => setOpen((v) => !v)}
        style={s.toggle}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        testID="error-details-toggle"
      >
        <Text style={s.toggleText}>{open ? 'הסתר פרטי שגיאה ▴' : 'פרטי שגיאה ▾'}</Text>
      </Pressable>
      {open ? (
        <View style={s.details}>
          {/* Copy first: the details can be long, the button stays in reach without scrolling. */}
          <Pressable onPress={() => copy()} style={({ pressed }) => [s.copy, pressed && s.pressed]} accessibilityRole="button" testID="error-copy">
            <Text style={s.copyText}>{copied === 'ok' ? 'הועתק ✓' : copied === 'fail' ? 'ההעתקה נכשלה: סמנו את הטקסט ידנית' : 'העתק פרטי שגיאה'}</Text>
          </Pressable>
          {/* Technical text: left-to-right, selectable (long-press to copy part of it). */}
          <Text style={s.code} selectable testID="error-details-text">
            {report}
          </Text>
        </View>
      ) : null}
    </ScrollView>
  );
}

/** `export { RouteErrorBoundary as ErrorBoundary }` from a route file (expo-router passes { error, retry }). */
export function RouteErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const nav = useAppNav();
  return (
    <>
      {/* The crashed screen never set its own header options (the Reader hides it): the error screen has its own title. */}
      <Stack.Screen options={{ headerShown: false }} />
      <ErrorScreen
      error={error}
      where="screen"
      onRetry={() => void retry()}
      onHome={() => {
        try {
          nav.goHome();
        } catch (e) {
          console.warn('could not go home after a render error', e);
        }
        void retry();
      }}
      />
    </>
  );
}

/** The root layout's boundary: nothing above it to navigate with, so "חזור לספרייה" re-mounts the whole app tree. */
export function RootErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  return <ErrorScreen error={error} where="root" onRetry={() => void retry()} onHome={() => void retry()} />;
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    content: { padding: spacing.xl, gap: spacing.md, alignItems: 'stretch' },
    icon: { fontSize: 40, color: c.accent, textAlign: 'center' },
    title: { fontSize: 22, fontWeight: '700', color: c.text, textAlign: 'center' },
    body: { fontSize: 16, lineHeight: 24, color: c.textMuted, textAlign: 'center' },
    actions: { gap: spacing.sm, marginTop: spacing.sm },
    primary: { minHeight: 48, borderRadius: radius.md, backgroundColor: c.accent, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.lg },
    primaryText: { fontSize: 17, fontWeight: '700', color: c.background },
    secondary: { minHeight: 48, borderRadius: radius.md, borderWidth: 1.5, borderColor: c.accent, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.lg },
    secondaryText: { fontSize: 17, fontWeight: '700', color: c.accent },
    pressed: { opacity: 0.6 },
    toggle: { minHeight: 44, justifyContent: 'center', marginTop: spacing.sm },
    toggleText: { fontSize: 14, fontWeight: '600', color: c.textMuted, ...alignRight },
    details: { padding: spacing.sm, borderRadius: radius.sm, borderWidth: 1, borderColor: c.border, backgroundColor: c.surfaceMuted, gap: spacing.sm },
    code: { fontSize: 12, color: c.text, writingDirection: 'ltr', fontFamily: Platform.OS === 'web' ? 'monospace' : undefined },
    copy: { alignSelf: 'flex-start', minHeight: 40, justifyContent: 'center', borderWidth: 1, borderColor: c.accent, borderRadius: radius.sm, paddingHorizontal: spacing.md },
    copyText: { fontSize: 14, fontWeight: '700', color: c.accent },
  });
