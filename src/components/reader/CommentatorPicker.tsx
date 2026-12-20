/**
 * Commentator dropdown of the commentary drawer (replaces the old horizontal chip strip).
 *
 * The trigger sits in the drawer's title bar and names the active filter: `הכל ▾`, `רש"י ▾`, `רש"י +2 ▾`
 * (shared/commentaryRank.js selectionLabel). Tapping it opens a vertical, scrollable list in its own Modal window, so it
 * is never clipped by the drawer's height (Android Fabric and web): `הכל` first, then every commentator of the paragraph
 * in the drawer's priority order (⭐ pins, canonical lists). Books that are NOT commentators (parallel works, then
 * cross-references: shared/commentaryRank.js pickerItems) follow in their own part of the list under the header
 * `ספרים מקושרים · לא מפרשים`, each row tagged with what it is (`⇄ מקביל` / its category: `תלמוד`, `מדרש` ...), so they can be
 * picked like a commentator without passing for one. One row per commentator: רש"י with direct AND quoting cards
 * (פרשנות מצטטת) is one row (picking it shows both); a commentator with quoting cards only is flagged `מצטט`.
 *
 * Each commentator row has two tap targets (RTL: the checkbox is at the right / start edge):
 *  - the checkbox (44 x 44): adds / removes the commentator to the current selection and keeps the list open
 *    (from הכל it starts a selection; unchecking the last one is הכל again);
 *  - the name (rest of the row): only that commentator, and the list closes.
 * `הכל` resets the filter and closes. The backdrop (which also covers the trigger: a second tap on it closes), Android
 * Back and Escape (web) close the list.
 *
 * Placement (Overlay.tsx Popover): measured from the trigger (measureInWindow), right edge aligned with the trigger's
 * right edge, below it; above it only when there is clearly more room there (a short drawer at the bottom of the screen).
 */
import { useRef, useState, type ComponentRef } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import { Pressable } from '../Pressable';

import { alignRight } from '../../lib/direction';
import { spacing, type Palette } from '../../theme';
import { Popover, type AnchorRect } from '../Overlay';

export interface PickerItem {
  key: string;
  bookId: number;
  displayName: string;
  pinned: boolean;
  /** Only quoting commentary of this commentator on the paragraph (shared/commentaryRank.js pickerItems). */
  isQuoting?: boolean;
  /** Not a commentator: a parallel work (`⇄ מקביל`) or a cross-reference (tagged with `categoryLabel`). */
  isParallel?: boolean;
  isReference?: boolean;
  categoryLabel?: string;
}

/** What a row that is not a commentator is called in the list. */
const kindTag = (g: PickerItem) => (g.isParallel ? '⇄ מקביל' : g.isReference ? g.categoryLabel || 'קישור' : '');
const isOther = (g: PickerItem) => !!(g.isParallel || g.isReference);

interface Props<T extends PickerItem> {
  items: T[];
  /** Selected commentator keys (empty = הכל). */
  selection: string[];
  /** Trigger text without the chevron (`הכל` / `רש"י` / `רש"י +2`). */
  label: string;
  palette: Palette;
  /** הכל: every commentator (the list closes). */
  onAll: () => void;
  /** The row's name: only this commentator (the list closes). */
  onOnly: (item: T) => void;
  /** The row's checkbox: in / out of the selection (the list stays open). */
  onToggle: (item: T) => void;
}

/** Height of one row (the checkbox target is ROW_H x ROW_H). */
export const PICKER_ROW_H = 44;
const PANEL_MAX_W = 300;
/** הכל row + the one-line hint above the commentators. */
const HEADER_H = PICKER_ROW_H + 30;
/** The `ספרים מקושרים · לא מפרשים` divider above the first non-commentator row. */
const DIVIDER_H = 28;

export function CommentatorPicker<T extends PickerItem>({ items, selection, label, palette: c, onAll, onOnly, onToggle }: Props<T>) {
  const s = styles(c);
  const triggerRef = useRef<ComponentRef<typeof View>>(null);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const open = anchor != null;
  const close = () => setAnchor(null);
  const toggleOpen = () => {
    if (open) return close();
    const node = triggerRef.current;
    if (!node) return;
    node.measureInWindow((x, y, w, h) => setAnchor({ x, y, w, h }));
  };

  const all = !selection.length;

  const renderRow = ({ item, index }: { item: T; index: number }) => {
    const on = selection.includes(item.key);
    const other = isOther(item);
    const tag = kindTag(item);
    return (
      <>
        {other && (index === 0 || !isOther(items[index - 1])) ? (
          <View style={s.divider} accessibilityRole="header" testID="commentary-picker-others">
            <Text style={s.dividerText} numberOfLines={1}>
              ספרים מקושרים · לא מפרשים
            </Text>
          </View>
        ) : null}
      <View style={[s.row, on && { backgroundColor: c.accentSoft }]} testID="commentary-picker-row" accessibilityLabel={item.displayName}>
        {/* First child = the right (start) edge in RTL. */}
        <Pressable
          onPress={() => onToggle(item)}
          style={s.checkTarget}
          accessibilityRole="checkbox"
          aria-checked={on}
          accessibilityState={{ checked: on }}
          accessibilityLabel={`${on ? 'הסר את' : 'הוסף את'} ${item.displayName} ${on ? 'מהבחירה' : 'לבחירה'}`}
          testID="commentary-picker-check"
        >
          <View style={[s.box, on && { backgroundColor: c.accent, borderColor: c.accent }]}>{on ? <Text style={s.tick}>✓</Text> : null}</View>
        </Pressable>
        <Pressable
          onPress={() => {
            onOnly(item);
            close();
          }}
          style={s.nameTarget}
          accessibilityRole="button"
          accessibilityLabel={`${item.displayName}${item.isQuoting ? ' (פרשנות מצטטת)' : ''}${other ? ` (לא מפרש: ${tag})` : ''}: הצג רק אותו`}
          testID="commentary-picker-name"
        >
          <Text style={[s.name, on && { fontWeight: '700' }]} numberOfLines={1}>
            {item.pinned ? '★ ' : ''}
            {item.displayName}
            {item.isQuoting ? <Text style={s.quotingHint}>{' · מצטט'}</Text> : null}
            {other ? <Text style={s.quotingHint}>{` · ${tag}`}</Text> : null}
          </Text>
        </Pressable>
      </View>
      </>
    );
  };

  return (
    <>
      <Pressable
        ref={triggerRef}
        onPress={toggleOpen}
        hitSlop={4}
        style={[s.trigger, !all && { backgroundColor: c.accent, borderColor: c.accent }]}
        accessibilityRole="button"
        aria-expanded={open}
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`בחירת מפרשים: ${label}`}
        testID="commentary-picker-trigger"
      >
        <Text style={[s.triggerText, !all && { color: c.surface }]} numberOfLines={1} testID="commentary-picker-label">
          {/* "+2" in an LTR isolate: a bare "+2" in an RTL line is reordered to "2+". */}
          {`${label.replace(/ \+(\d+)$/, ' \u2066+$1\u2069')} ▾`}
        </Text>
      </Pressable>
      <Popover
        anchor={anchor}
        onClose={close}
        width={PANEL_MAX_W}
        contentHeight={HEADER_H + items.length * PICKER_ROW_H + (items.some(isOther) ? DIVIDER_H : 0)}
        testID="commentary-picker"
        backdropTestID="commentary-picker-backdrop"
        closeLabel="סגור את בחירת המפרשים"
      >
        <FlatList
          data={items}
          keyExtractor={(g) => g.key}
          renderItem={renderRow}
          ListHeaderComponent={
            <>
              <Pressable
                onPress={() => {
                  onAll();
                  close();
                }}
                style={[s.allRow, all && { backgroundColor: c.accentSoft }]}
                accessibilityRole="button"
                aria-pressed={all}
                accessibilityState={{ selected: all }}
                accessibilityLabel="הכל: כל המפרשים"
                testID="commentary-picker-all"
              >
                <View style={s.checkTarget}>
                  <View style={[s.box, s.boxRound, all && { backgroundColor: c.accent, borderColor: c.accent }]}>{all ? <Text style={s.tick}>✓</Text> : null}</View>
                </View>
                <Text style={[s.name, s.allText]} numberOfLines={1}>
                  הכל
                </Text>
              </Pressable>
              <Text style={s.hint} numberOfLines={2} testID="commentary-picker-hint">
                ✓ מוסיף לבחירה · הקשה על שם מציגה רק אותו
              </Text>
            </>
          }
          initialNumToRender={16}
          maxToRenderPerBatch={16}
          windowSize={7}
          removeClippedSubviews={false}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator
          testID="commentary-picker-list"
        />
      </Popover>
    </>
  );
}

const styleCache = new WeakMap<Palette, ReturnType<typeof createStyles>>();
function styles(c: Palette) {
  let s = styleCache.get(c);
  if (!s) styleCache.set(c, (s = createStyles(c)));
  return s;
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    trigger: {
      maxWidth: 132,
      height: 26,
      paddingHorizontal: spacing.sm,
      justifyContent: 'center',
      borderRadius: 13,
      borderWidth: 1,
      borderColor: c.accent,
      marginHorizontal: 2,
    },
    quotingHint: { fontSize: 12, fontWeight: '400', color: c.textMuted },
    triggerText: { fontSize: 12, fontWeight: '700', color: c.accent, writingDirection: 'rtl' },
    row: { flexDirection: 'row', alignItems: 'center', height: PICKER_ROW_H, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border },
    divider: { height: DIVIDER_H, justifyContent: 'center', paddingHorizontal: spacing.md, backgroundColor: c.background, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border },
    dividerText: { fontSize: 12, fontWeight: '700', color: c.textMuted, ...alignRight },
    allRow: { flexDirection: 'row', alignItems: 'center', height: PICKER_ROW_H },
    checkTarget: { width: PICKER_ROW_H, height: PICKER_ROW_H, alignItems: 'center', justifyContent: 'center' },
    box: { width: 20, height: 20, borderRadius: 4, borderWidth: 1.5, borderColor: c.textMuted, alignItems: 'center', justifyContent: 'center' },
    boxRound: { borderRadius: 10 },
    tick: { fontSize: 13, lineHeight: 16, fontWeight: '800', color: c.surface },
    nameTarget: { flex: 1, height: PICKER_ROW_H, justifyContent: 'center', paddingEnd: spacing.md },
    name: { fontSize: 15, fontWeight: '600', color: c.text, ...alignRight },
    allText: { flex: 1, color: c.accent, fontWeight: '700', paddingEnd: spacing.md },
    hint: { fontSize: 11, color: c.textMuted, paddingHorizontal: spacing.md, paddingBottom: spacing.xs, ...alignRight },
  });
