/**
 * The app shell painted while the library opens (cold start): the Home screen's frame in the persisted theme (a header
 * bar, the Quick Jump field, the daily-study bar and placeholder rows of the library tree) instead of a centred spinner,
 * so the first frame after the native splash already looks like the screen that follows (no theme flash, no layout
 * jump). It holds no data and runs no query; `error` turns it into the Hebrew error screen.
 */
import { memo } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { radius, spacing, useThemedStyles, type Palette } from '../theme';

const TREE_ROWS = [0.62, 0.48, 0.7, 0.55, 0.4, 0.66, 0.52, 0.58];

export const BootShell = memo(function BootShell({ error }: { error: string | null }) {
  const s = useThemedStyles(createStyles);
  if (error) {
    return (
      <View style={s.center} testID="boot-error">
        <Text style={s.errorTitle}>שגיאה בטעינת הספרייה</Text>
        <Text style={s.errorText}>{error}</Text>
      </View>
    );
  }
  return (
    <View style={s.screen} testID="boot-shell" accessibilityRole="progressbar" accessibilityLabel="טוען ספרייה">
      <View style={s.header}>
        <Text style={s.headerTitle}>ספרייה</Text>
      </View>
      <View style={s.quick}>
        <Text style={s.quickText} numberOfLines={1}>
          קפיצה מהירה למקור…
        </Text>
      </View>
      <View style={s.daily}>
        <View style={[s.bar, { width: '38%' }]} />
        <View style={[s.bar, s.barThin, { width: '72%' }]} />
      </View>
      <View style={s.divider} />
      <View style={s.tree}>
        {TREE_ROWS.map((w, i) => (
          <View key={i} style={s.row}>
            <View style={[s.bar, { width: `${Math.round(w * 100)}%` }]} />
          </View>
        ))}
        <View style={s.loadingRow}>
          <ActivityIndicator size="small" color={s.accent.color} />
          <Text style={s.loadingText}>טוען ספרייה…</Text>
        </View>
      </View>
    </View>
  );
});

const createStyles = (c: Palette) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    header: { height: 56, justifyContent: 'center', paddingHorizontal: spacing.lg, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
    headerTitle: { color: c.text, fontSize: 18, fontWeight: '700', writingDirection: 'rtl' },
    quick: { margin: spacing.md, height: 44, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface, justifyContent: 'center', paddingHorizontal: spacing.md },
    quickText: { color: c.textMuted, fontSize: 15, writingDirection: 'rtl' },
    daily: { marginHorizontal: spacing.md, marginBottom: spacing.md, padding: spacing.md, borderRadius: radius.md, backgroundColor: c.surface, gap: spacing.sm },
    divider: { height: 1, backgroundColor: c.border },
    tree: { flex: 1, paddingTop: spacing.sm },
    row: { height: 44, justifyContent: 'center', paddingHorizontal: spacing.lg, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
    bar: { height: 12, borderRadius: 6, backgroundColor: c.surfaceMuted },
    barThin: { height: 10 },
    loadingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm, paddingVertical: spacing.lg },
    loadingText: { color: c.textMuted, fontSize: 14 },
    accent: { color: c.accent },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12, backgroundColor: c.background },
    errorTitle: { color: c.danger, fontSize: 18, fontWeight: '700' },
    errorText: { color: c.text, fontSize: 14, textAlign: 'center' },
  });
