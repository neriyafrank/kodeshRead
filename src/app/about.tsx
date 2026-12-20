/**
 * "אודות": what the app is (free forever, non-profit, no ads or promotion), where the books come from (Otzaria's library,
 * with the Otzaria team's approval; some collections left out at their owners' request), privacy, and a short disclaimer.
 * No donation links, ads or referrals to other ventures belong on this screen. URLs come from shared/about.js.
 * Header Back = normal stack back.
 */
import Constants from 'expo-constants';
import { Stack } from 'expo-router';
import type { ReactNode } from 'react';
import { Linking, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Pressable } from '../components/Pressable';

import { ABOUT } from '../../shared/about';
import { HomeBackButton } from '../components/HomeBackButton';
import { alignRight } from '../lib/direction';
import { useAppNav } from '../lib/appNav';
import { radius, spacing, useThemedStyles, type Palette } from '../theme';

/** Latin names, versions and URLs keep their order inside a Hebrew line. */
const ltr = (text: string) => `⁦${text}⁩`;

export default function AboutScreen() {
  const nav = useAppNav();
  const s = useThemedStyles(createStyles);
  const version = Constants.expoConfig?.version ?? '—';

  return (
    <ScrollView style={s.screen} contentContainerStyle={[s.content, { paddingBottom: spacing.xl }]} /* bottom inset: root layout */ testID="about-screen">
      <Stack.Screen options={{ title: 'אודות', headerBackVisible: false, headerLeft: () => <HomeBackButton onPress={nav.back} /> }} />

      <Section title="על האפליקציה" testID="about-app">
        <P>{`${ABOUT.appName} היא אפליקציה לקריאה וללימוד בספרי קודש. ספרים שכבר נמצאים במכשיר זמינים גם בלי אינטרנט.`}</P>
        <P>האפליקציה חינמית ותישאר חינמית לעולם. היא לא נועדה לרווח, ואין בה פרסומות או קידום של מיזמים רווחיים, לא במישרין ולא בעקיפין.</P>
        <Text style={s.muted} testID="about-version">{`גרסה ${ltr(version)}`}</Text>
        <Pressable onPress={() => nav.open('/onboarding')} hitSlop={6} accessibilityRole="button" testID="about-open-onboarding">
          <Text style={s.link}>מדריך פתיחה — הצג שוב את מסכי הפתיחה</Text>
        </Pressable>
      </Section>

      <Section title="מקור הספרים" testID="about-source">
        <P>הספרים באפליקציה מגיעים ממאגר הספרים של אוצריא, באישור צוות אוצריא. תודה לצוות אוצריא ולכל מי שתרם למאגר.</P>
        <LinkRow label="אתר אוצריא" url={ABOUT.otzariaUrl} testID="about-otzaria-link" />
        <P>{'חלק מאוספי הספרים שבאוצריא לא נכללים באפליקציה, לבקשת הבעלים והמו"לים שלהם.'}</P>
        <P>טקסטים שהגיעו לאוצריא ממקורות אחרים כפופים לתנאי השימוש של המקור שלהם.</P>
      </Section>

      <Section title="פרטיות" testID="about-privacy">
        <P>האפליקציה אינה אוספת מידע אישי, אינה דורשת התחברות ואין בה פרסומות.</P>
        <LinkRow label="מדיניות הפרטיות" url={ABOUT.privacyUrl} testID="about-privacy-link" />
      </Section>

      <Section title="הסתייגות" testID="about-disclaimer">
        <P>הטקסטים מוצגים כמות שהם, וייתכנו בהם טעויות. לפני שמסתמכים עליהם, כדאי לבדוק במקור מוסמך.</P>
      </Section>
    </ScrollView>
  );
}

function Section({ title, testID, children }: { title: string; testID: string; children: ReactNode }) {
  const s = useThemedStyles(createStyles);
  return (
    <View testID={testID}>
      <Text style={s.title} accessibilityRole="header">
        {title}
      </Text>
      <View style={s.card}>{children}</View>
    </View>
  );
}

function P({ children }: { children: string }) {
  const s = useThemedStyles(createStyles);
  return <Text style={s.text}>{children}</Text>;
}

/** The URL is printed (and selectable) so the attribution stays usable when no browser can open it. */
function LinkRow({ label, url, testID }: { label: string; url: string; testID: string }) {
  const s = useThemedStyles(createStyles);
  const open = () => {
    Linking.openURL(url).catch((e) => console.warn('could not open link', url, e));
  };
  return (
    <View>
      <Pressable onPress={open} hitSlop={6} accessibilityRole="link" accessibilityLabel={label} testID={testID}>
        <Text style={s.link}>{label}</Text>
      </Pressable>
      <Text style={s.url} selectable>
        {ltr(url)}
      </Text>
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    content: { padding: spacing.lg, gap: spacing.lg },
    title: { ...alignRight, color: c.text, fontSize: 17, fontWeight: '700', marginBottom: spacing.sm },
    card: { backgroundColor: c.surface, borderColor: c.border, borderWidth: 1, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.md },
    text: { ...alignRight, color: c.text, fontSize: 15, lineHeight: 23 },
    muted: { ...alignRight, color: c.textMuted, fontSize: 14 },
    link: { ...alignRight, color: c.accent, fontSize: 15, fontWeight: '600', textDecorationLine: 'underline' },
    url: { ...alignRight, color: c.textMuted, fontSize: 12, marginTop: 2 },
  });

// A render error in this screen shows the Hebrew error screen (נסה שוב / חזור לספרייה), never a blank one.
export { RouteErrorBoundary as ErrorBoundary } from '../components/AppErrorBoundary';
