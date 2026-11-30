/**
 * "לימוד יומי" quick-open UI on the Library screen (schedule: shared/dailyLearning.js, library
 * resolution: src/services/dailyLearningNav.ts). The reader's TOC drawer deliberately has none:
 * it navigates the current book only.
 *
 *   DailyLearningList     one single-line row per study cycle in one container, hairline dividers (muted
 *                         label at the start, gold reference at the end, ellipsized): פרשת השבוע + today's
 *                         aliyah, דף היומי, משנה יומית, רמב"ם · פרק / 3 פרקים; a tap opens the exact place in
 *                         a tab. Books missing from the library are greyed ("לא נמצא בספרייה" in the label).
 *   DailyLearningCard     the collapsible bar on the Library screen: "לימוד יומי · <Hebrew date>" on one
 *                         line (+ the parsha while folded) and a chevron.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { ResolvedItem, ResolvedTarget } from '../../../shared/dailyLearning';
import { alignEnd, alignRight } from '../../lib/direction';
import { useDailyLearning } from '../../services/dailyLearningNav';
import { useLearning } from '../../state/learningStore';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';
import { Collapsible } from '../Collapsible';
import { ChevronIcon } from '../Icons';

export function DailyLearningList({ onOpen, onMissing }: { onOpen: (t: ResolvedTarget) => void; onMissing?: (item: ResolvedItem) => void }) {
  const s = useThemedStyles(createStyles);
  const { schedule, error } = useDailyLearning();
  if (!schedule) return <Text style={s.muted}>{error ? `שגיאה: ${error}` : 'טוען…'}</Text>;
  return (
    <View style={s.list} testID="daily-list">
      {schedule.items.map((it, i) => (
        <ItemRow key={it.key} item={it} first={i === 0} onOpen={onOpen} onMissing={onMissing} />
      ))}
    </View>
  );
}

function ItemRow({ item, first, onOpen, onMissing }: { item: ResolvedItem; first: boolean; onOpen: (t: ResolvedTarget) => void; onMissing?: (item: ResolvedItem) => void }) {
  const s = useThemedStyles(createStyles);
  const main = item.targets.find((t) => t.available) ?? item.targets[0];
  const available = !!main?.available;
  const extra = item.targets.filter((t) => t !== main && t.available);
  return (
    <View style={!first && s.itemDivider}>
      <Pressable
        // A book that is not on the device is greyed but still tappable: it explains how to get it.
        onPress={() => (main && available ? onOpen(main) : onMissing?.(item))}
        style={({ pressed }) => [s.item, !available && s.itemOff, pressed && s.pressed]}
        accessibilityRole="link"
        aria-disabled={!available}
        // Greyed for accessibility (aria-disabled) but NOT the Pressable's `disabled`: the tap still explains how to get the book.
        accessibilityState={{ disabled: !available }}
        accessibilityHint={available ? undefined : 'הספר עדיין לא במכשיר: הקשה מציגה איך להוריד אותו'}
        accessibilityLabel={`${item.label}: ${item.title}${available ? '' : ' (לא נמצא בספרייה)'}`}
        testID={`daily-item-${item.key}`}
      >
        <Text style={s.itemLabel} numberOfLines={1}>
          {available ? item.label : `${item.label} · לא נמצא בספרייה`}
        </Text>
        <Text style={[s.itemTitle, !available && s.textOff]} numberOfLines={1} ellipsizeMode="tail" testID={`daily-title-${item.key}`}>
          {item.title}
        </Text>
      </Pressable>
      {extra.length ? (
        <View style={s.chips}>
          {extra.map((t, i) => (
            <Pressable
              key={`${t.path}-${i}`}
              onPress={() => onOpen(t)}
              hitSlop={4}
              style={({ pressed }) => [s.chip, pressed && s.chipPressed]}
              accessibilityRole="link"
              testID={`daily-extra-${item.key}-${i}`}
            >
              <Text style={s.chipText}>{t.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** Collapsible "לימוד יומי" bar on the Library screen. */
export function DailyLearningCard({ onOpen, onMissing }: { onOpen: (t: ResolvedTarget) => void; onMissing?: (item: ResolvedItem) => void }) {
  const s = useThemedStyles(createStyles);
  const open = useLearning((x) => x.libraryDailyOpen);
  const setOpen = useLearning((x) => x.setLibraryDailyOpen);
  const { schedule } = useDailyLearning();
  const parasha = schedule?.items.find((i) => i.key === 'parasha');
  return (
    <View style={s.card} testID="library-daily">
      <Pressable
        onPress={() => setOpen(!open)}
        hitSlop={{ top: 4, bottom: 4 }}
        style={({ pressed }) => [s.cardHead, pressed && s.pressed]}
        accessibilityRole="button"
        aria-expanded={open}
        accessibilityState={{ expanded: open }}
        testID="library-daily-toggle"
      >
        <Text style={s.cardHeadText} numberOfLines={1}>
          <Text style={s.cardTitle}>לימוד יומי</Text>
          {schedule ? (
            <>
              <Text style={s.cardDate}>{' · '}</Text>
              <Text style={s.cardDate} testID="daily-hebrew-date">
                {schedule.hebrewDate}
              </Text>
            </>
          ) : null}
        </Text>
        <Text style={s.cardSummary} numberOfLines={1}>
          {schedule && !open ? (parasha?.title ?? '') : ''}
        </Text>
        <ChevronIcon up={open} size={18} />
      </Pressable>
      <Collapsible open={open}>
        <DailyLearningList onOpen={onOpen} onMissing={onMissing} />
      </Collapsible>
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    list: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
    },
    muted: {
      color: c.textMuted,
      fontSize: 13,
      padding: spacing.sm,
      ...alignRight,
    },
    item: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      minHeight: 42,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    itemDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
    },
    itemOff: { opacity: 0.7 },
    pressed: { backgroundColor: c.accentSoft },
    itemLabel: {
      flexShrink: 0,
      fontSize: 13,
      color: c.textMuted,
      fontWeight: '600',
      ...alignRight,
    },
    itemTitle: {
      flexShrink: 1,
      fontSize: 15,
      fontWeight: '700',
      color: c.accent,
      ...alignEnd,
    },
    chips: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.xs,
    },
    chip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
      borderRadius: 10,
      backgroundColor: c.accentSoft,
    },
    chipPressed: { opacity: 0.6 },
    chipText: { fontSize: 12, color: c.accent, fontWeight: '600' },
    textOff: { color: c.textMuted },
    card: {
      marginHorizontal: spacing.md,
      marginTop: spacing.sm,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
      backgroundColor: c.surfaceMuted,
      overflow: 'hidden',
    },
    cardHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      minHeight: 40,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    cardHeadText: { flexShrink: 0, ...alignRight },
    cardTitle: { fontSize: 15, fontWeight: '700', color: c.accent },
    cardDate: { fontSize: 13, fontWeight: '400', color: c.textMuted },
    cardSummary: {
      flex: 1,
      minWidth: 0,
      fontSize: 13,
      color: c.textMuted,
      ...alignEnd,
    },
  });
