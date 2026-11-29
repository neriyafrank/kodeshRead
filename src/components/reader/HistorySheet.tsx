/**
 * `היסטוריה`: the recently opened sources (book + exact location), newest first. Tapping one closes the
 * sheet and jumps to that book and spot. Model / ordering / cap: shared/readingHistory.js.
 */
import { useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { relativeTimeHe } from '../../../shared/readingHistory';
import { tabLocation } from '../../../shared/tabs';
import { alignRight } from '../../lib/direction';
import { useHistory, type HistoryEntry } from '../../state/historyStore';
import { selectActiveTab, useTabs } from '../../state/tabsStore';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';
import { BottomSheet } from '../Overlay';

interface Props {
  visible: boolean;
  onClose: () => void;
}

export function HistorySheet({ visible, onClose }: Props) {
  return (
    <BottomSheet visible={visible} onClose={onClose} testID="history-sheet">
      {visible ? <HistoryBody onClose={onClose} /> : null}
    </BottomSheet>
  );
}

function HistoryBody({ onClose }: { onClose: () => void }) {
  const s = useThemedStyles(createStyles);
  const entries = useHistory((x) => x.entries);
  const active = useTabs(selectActiveTab);
  const openBook = useTabs((x) => x.openBook);
  // "Relative time" labels are computed against the moment the sheet opened (the body mounts per open).
  const [now] = useState(() => Date.now());

  const pick = (e: HistoryEntry) => {
    onClose();
    openBook({ bookId: e.bookId, bookTitle: e.bookTitle }, { line: e.line, highlight: true });
  };

  return (
    <View style={s.body}>
      <View style={s.header}>
        <Text style={s.title} accessibilityRole="header">
          היסטוריה
        </Text>
        <Pressable onPress={onClose} hitSlop={8} style={s.close} accessibilityRole="button" accessibilityLabel="סגור" testID="history-close">
          <Text style={s.closeText}>×</Text>
        </Pressable>
      </View>
      <FlatList
        data={entries}
        keyExtractor={(e) => `${e.bookId}:${e.line}`}
        style={s.list}
        ListEmptyComponent={
          <Text style={s.empty} testID="history-empty">
            אין עדיין מקורות אחרונים
          </Text>
        }
        renderItem={({ item, index }) => {
          const current = index === 0 && active?.bookId === item.bookId;
          return (
            <Pressable
              onPress={() => pick(item)}
              style={({ pressed }) => [s.card, current && s.cardCurrent, pressed && s.pressed]}
              accessibilityRole="button"
              testID={`history-item-${index}`}
            >
              <View style={s.cardTop}>
                <Text style={[s.cardTitle, current && s.cardTitleCurrent]} numberOfLines={1} testID={`history-item-title-${index}`}>
                  {item.bookTitle}
                </Text>
                <Text style={s.time}>{current ? 'נוכחי' : relativeTimeHe(item.ts, now)}</Text>
              </View>
              <Text style={s.where} numberOfLines={1} testID={`history-item-where-${index}`}>
                {tabLocation(item.tocPath, 3) || 'תחילת הספר'}
              </Text>
            </Pressable>
          );
        }}
      />
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    body: { maxHeight: '100%' },
    header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.lg, paddingBottom: spacing.sm },
    title: { flex: 1, fontSize: 17, fontWeight: '700', color: c.text, ...alignRight },
    close: { padding: spacing.xs },
    closeText: { fontSize: 24, color: c.textMuted },
    list: { flexGrow: 0 },
    empty: { textAlign: 'center', color: c.textMuted, padding: spacing.xl, fontSize: 15 },
    pressed: { opacity: 0.7 },
    card: {
      marginHorizontal: spacing.lg,
      marginBottom: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.background,
    },
    cardCurrent: { borderColor: c.accent, backgroundColor: c.accentSoft },
    cardTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    cardTitle: { flex: 1, fontSize: 16, fontWeight: '700', color: c.text, ...alignRight },
    cardTitleCurrent: { color: c.accent },
    time: { fontSize: 12, color: c.textMuted },
    where: { fontSize: 13, color: c.textMuted, marginTop: 2, ...alignRight },
  });
