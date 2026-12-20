/**
 * Clarification while the library is not (fully) on the device (shared/homeLayout.js `libraryNotice`): why the whole tree
 * and the search are already there, what a tap on a ☁ book does, and that the text search covers installed books only.
 * Home: `library-notice`, Search: `search-library-notice`. "הבנתי" hides one kind for the rest of the session.
 */
import { StyleSheet, Text, View } from 'react-native';
import { Pressable } from '../Pressable';
import { create } from 'zustand';

import { useLibraryNotice } from '../../services/bookAvailability';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';
import { alignRight } from '../../lib/direction';

const useDismissed = create<{ keys: Record<string, true>; dismiss: (key: string) => void }>()((set) => ({
  keys: {},
  dismiss: (key) => set((s) => ({ keys: { ...s.keys, [key]: true } })),
}));

export function LibraryNotice({ screen, onAction, testID }: { screen: 'home' | 'search'; onAction?: () => void; testID: string }) {
  const s = useThemedStyles(createStyles);
  const notice = useLibraryNotice(screen);
  const key = notice ? `${screen}:${notice.kind}` : '';
  const hidden = useDismissed((x) => !!x.keys[key]);
  const dismiss = useDismissed((x) => x.dismiss);
  if (!notice || hidden) return null;
  return (
    <View style={s.card} testID={testID} accessibilityRole="summary">
      <Text style={s.title} testID={`${testID}-${notice.kind}`}>
        ⓘ {notice.title}
      </Text>
      <Text style={s.body}>{notice.body}</Text>
      <View style={s.row}>
        {notice.action && onAction ? (
          <Pressable onPress={onAction} style={s.btn} accessibilityRole="button" testID={`${testID}-action`}>
            <Text style={s.btnText}>{notice.action}</Text>
          </Pressable>
        ) : null}
        <Pressable onPress={() => dismiss(key)} hitSlop={8} style={s.dismiss} accessibilityRole="button" testID={`${testID}-dismiss`}>
          <Text style={s.dismissText}>הבנתי</Text>
        </Pressable>
      </View>
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    card: {
      marginHorizontal: spacing.md,
      marginVertical: spacing.sm,
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: c.accentSoft,
      borderWidth: 1,
      borderColor: c.border,
      gap: 6,
    },
    title: { color: c.text, fontSize: 15, fontWeight: '700', ...alignRight },
    body: { color: c.textMuted, fontSize: 14, lineHeight: 20, ...alignRight },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, marginTop: 2 },
    btn: { paddingVertical: 6, paddingHorizontal: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: c.accent },
    btnText: { color: c.accent, fontWeight: '700' },
    dismiss: { paddingVertical: 6 },
    dismissText: { color: c.textMuted, fontWeight: '600' },
  });
