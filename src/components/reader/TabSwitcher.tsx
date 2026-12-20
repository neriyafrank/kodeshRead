/**
 * All-tabs switcher: every open tab as a card (book, exact location, folder badge, ✕), most
 * recently used first, with an instant filter that understands abbreviations and other spellings
 * (shared/tabs.js filterTabs -> hebrewTorahDict: "רמב\"ם שבת", "שו\"ע או\"ח", "ב\"ק").
 * The same sheet has a second segment, `היסטוריה` (CLOSED tabs only, shared/readingHistory.js); the filter works on
 * whichever segment is shown. Ghost actions: `סגור הכל` (2+ tabs) / `נקה היסטוריה` (non-empty), both ask for a second tap.
 */
import { useMemo, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, View } from 'react-native';
import { Pressable } from '../Pressable';

import { relativeTimeHe, resolveEntryBook } from '../../../shared/readingHistory';
import { filterTabs, tabLocation } from '../../../shared/tabs';
import { partBookTitle } from '../../../shared/bookParts';
import { useLibrary } from '../../db/LibraryContext';
import { useOpenBook } from '../../services/openBook';
import { useBookLibrary } from '../../state/bookLibraryStore';
import { alignRight, inputAlignRight } from '../../lib/direction';
import { useHistory, type HistoryEntry } from '../../state/historyStore';
import { useTabs, type ReaderTab } from '../../state/tabsStore';
import { radius, spacing, useAppTheme, useThemedStyles, type Palette } from '../../theme';
import { BottomSheet } from '../Overlay';

interface Props {
  visible: boolean;
  onClose: () => void;
}

export function TabSwitcher({ visible, onClose }: Props) {
  return (
    <BottomSheet visible={visible} onClose={onClose} testID="tab-switcher">
      {visible ? <SwitcherBody onClose={onClose} /> : null}
    </BottomSheet>
  );
}

type Segment = 'tabs' | 'history';

function SwitcherBody({ onClose }: { onClose: () => void }) {
  const c = useAppTheme();
  const s = useThemedStyles(createStyles);
  const { bookIndex } = useLibrary();
  const tabs = useTabs((x) => x.tabs);
  const activeTabId = useTabs((x) => x.activeTabId);
  const activate = useTabs((x) => x.activate);
  const closeTab = useTabs((x) => x.closeTab);
  const closeAll = useTabs((x) => x.closeAll);
  const openBook = useTabs((x) => x.openBook);
  const openDownloading = useOpenBook();
  const cloudIndex = useBookLibrary((x) => x.index);
  // A history entry whose book is not on the device but is in the cloud library: one tap downloads and opens it.
  const cloudBookOf = (e: HistoryEntry) => {
    const c = cloudIndex?.byApp.get(e.bookId);
    return c && c.title === e.bookTitle ? c.appBookId : null;
  };
  const entries = useHistory((x) => x.entries);
  const removeEntry = useHistory((x) => x.remove);
  const clearHistory = useHistory((x) => x.clear);
  const [segment, setSegment] = useState<Segment>('tabs');
  const [query, setQuery] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  /** Title of a history entry whose book is no longer in the library (tapped): shown as a note above the list. */
  const [missing, setMissing] = useState<string | null>(null);

  const categoryOf = (t: { bookId: number }) => bookIndex.books.get(t.bookId)?.categoryPath;
  const shownTabs = useMemo(() => {
    // Most recently used first (stable for tabs never activated since this feature).
    const recent = tabs.map((t, i) => ({ t, i })).sort((a, b) => (b.t.lastUsed ?? 0) - (a.t.lastUsed ?? 0) || b.i - a.i).map((x) => x.t);
    return filterTabs(recent, query, categoryOf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, query, bookIndex]);
  // `היסטוריה` = closed tabs only: a book that is open right now is never listed.
  const closedEntries = useMemo(() => entries.filter((e) => !tabs.some((t) => t.bookId === e.bookId)), [entries, tabs]);
  const shownHistory = useMemo(
    () => filterTabs(closedEntries, query, categoryOf),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [closedEntries, query, bookIndex],
  );
  const [now] = useState(() => Date.now());

  const resetConfirms = () => {
    setConfirmAll(false);
    setConfirmClear(false);
  };
  const switchTo = (next: Segment) => {
    setSegment(next);
    setMissing(null);
    resetConfirms();
  };
  const pickTab = (t: ReaderTab) => {
    activate(t.tabId);
    onClose();
  };
  // The entry's book is looked up by its identity (title + folder) in THIS library: an id from an older library build
  // never opens another book; a book that is gone shows a note instead (shared/readingHistory.resolveEntryBook).
  const pickEntry = (e: HistoryEntry) => {
    const bookId = resolveEntryBook(e, bookIndex.books);
    if (bookId == null) {
      const cloud = cloudBookOf(e);
      if (cloud != null) {
        onClose();
        void openDownloading(cloud, e.bookTitle, { line: e.line, highlight: true });
        return;
      }
      setMissing(e.bookTitle);
      return;
    }
    onClose();
    openBook({ bookId, bookTitle: bookIndex.books.get(bookId)?.title ?? e.bookTitle }, { line: e.line, highlight: true });
  };

  const segBtn = (key: Segment, label: string, testID: string) => (
    <Pressable
      onPress={() => switchTo(key)}
      style={[s.seg, segment === key && s.segActive]}
      accessibilityRole="tab"
      accessibilityState={{ selected: segment === key }}
      testID={testID}
    >
      <Text style={[s.segText, segment === key && s.segTextActive]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );

  const showCloseAll = segment === 'tabs' && tabs.length >= 2;
  const showClear = segment === 'history' && closedEntries.length > 0;

  return (
    <View style={s.body}>
      <View style={s.segments} accessibilityRole="tablist">
        {segBtn('tabs', `לשוניות פתוחות (${tabs.length})`, 'switcher-seg-tabs')}
        {segBtn('history', 'היסטוריה', 'switcher-seg-history')}
      </View>
      <TextInput
        value={query}
        onChangeText={(v) => {
          setQuery(v);
          resetConfirms();
        }}
        placeholder='סינון: שם ספר או קיצור (רמב"ם, שו"ע או"ח)…'
        placeholderTextColor={c.textMuted}
        style={s.input}
        autoCorrect={false}
        autoCapitalize="none"
        testID="tabs-filter"
      />
      {showCloseAll || showClear ? (
        <View style={s.actionRow}>
          {showCloseAll ? (
            <Pressable
              onPress={() => {
                if (!confirmAll) return setConfirmAll(true);
                closeAll();
                onClose();
              }}
              hitSlop={8}
              accessibilityRole="button"
              testID={confirmAll ? 'tabs-close-all-confirm' : 'tabs-close-all'}
            >
              <Text style={[s.ghost, confirmAll && s.ghostDanger]}>{confirmAll ? 'לאשר סגירת הכל?' : 'סגור הכל'}</Text>
            </Pressable>
          ) : (
            <Pressable
              onPress={() => {
                if (!confirmClear) return setConfirmClear(true);
                clearHistory();
                setConfirmClear(false);
              }}
              hitSlop={8}
              accessibilityRole="button"
              testID={confirmClear ? 'history-clear-confirm' : 'history-clear'}
            >
              <Text style={[s.ghost, confirmClear && s.ghostDanger]}>{confirmClear ? 'לאשר ניקוי ההיסטוריה?' : 'נקה היסטוריה'}</Text>
            </Pressable>
          )}
        </View>
      ) : null}
      {segment === 'tabs' ? (
        <FlatList
          data={shownTabs}
          keyExtractor={(t) => t.tabId}
          keyboardShouldPersistTaps="handled"
          style={s.list}
          ListEmptyComponent={<Text style={s.empty}>{tabs.length ? 'אין לשוניות מתאימות' : 'אין לשוניות פתוחות'}</Text>}
          renderItem={({ item }) => {
            const active = item.tabId === activeTabId;
            return (
              <ItemCard
                s={s}
                accent={c.accent}
                active={active}
                title={partBookTitle(item.bookTitle, item.part)}
                category={categoryOf(item)}
                where={tabLocation(item.tocPath, 3, { title: item.bookTitle, part: item.part })}
                onPress={() => pickTab(item)}
                onRemove={() => closeTab(item.tabId)}
                cardId={`tab-card-${item.bookId}`}
                removeId={`tab-card-close-${item.bookId}`}
                removeLabel={`סגור ${partBookTitle(item.bookTitle, item.part)}`}
              />
            );
          }}
        />
      ) : (
        <FlatList
          data={shownHistory}
          keyExtractor={(e) => `${e.bookId}:${e.line}`}
          keyboardShouldPersistTaps="handled"
          style={s.list}
          ListHeaderComponent={
            missing ? (
              <Text style={s.missing} testID="history-missing">
                {`הספר "${missing}" לא נמצא בספרייה (ייתכן שהוסר בעדכון). אפשר להסיר אותו מההיסטוריה.`}
              </Text>
            ) : undefined
          }
          ListEmptyComponent={
            <Text style={s.empty} testID="history-empty">
              {closedEntries.length ? 'אין תוצאות מתאימות' : 'אין עדיין לשוניות שנסגרו'}
            </Text>
          }
          renderItem={({ item, index }) => {
            const bookId = resolveEntryBook(item, bookIndex.books);
            return (
              <ItemCard
                s={s}
                accent={c.accent}
                active={false}
                title={item.bookTitle}
                category={bookId == null ? undefined : categoryOf({ bookId })}
                where={bookId == null ? (cloudBookOf(item) != null ? 'לא מותקן · יורד בלחיצה ☁' : 'לא נמצא בספרייה') : tabLocation(item.tocPath, 3, { title: item.bookTitle })}
                time={relativeTimeHe(item.ts, now)}
                onPress={() => pickEntry(item)}
                onRemove={() => removeEntry(item.bookId, item.line)}
                cardId={`history-item-${index}`}
                titleId={`history-item-title-${index}`}
                whereId={`history-item-where-${index}`}
                removeId={`history-item-remove-${index}`}
                removeLabel={`הסר מההיסטוריה: ${item.bookTitle}`}
              />
            );
          }}
        />
      )}
    </View>
  );
}

function ItemCard(p: {
  s: ReturnType<typeof createStyles>;
  accent: string;
  active: boolean;
  title: string;
  category?: string;
  where: string;
  time?: string;
  onPress: () => void;
  onRemove: () => void;
  cardId: string;
  titleId?: string;
  whereId?: string;
  removeId: string;
  removeLabel: string;
}) {
  const { s } = p;
  return (
    <Pressable onPress={p.onPress} style={({ pressed }) => [s.card, p.active && s.cardActive, pressed && s.pressed]} accessibilityRole="button" testID={p.cardId}>
      <View style={{ flex: 1 }}>
        <View style={s.cardTop}>
          <Text style={[s.cardTitle, p.active && { color: p.accent }]} numberOfLines={1} testID={p.titleId}>
            {p.title}
          </Text>
          {p.category ? (
            <Text style={s.badge} numberOfLines={1}>
              {p.category.split('/')[0]}
            </Text>
          ) : null}
          {p.time ? <Text style={s.time}>{p.time}</Text> : null}
        </View>
        <Text style={s.where} numberOfLines={1} testID={p.whereId}>
          {p.where || 'תחילת הספר'}
        </Text>
      </View>
      <Pressable onPress={p.onRemove} hitSlop={8} style={s.close} accessibilityLabel={p.removeLabel} testID={p.removeId}>
        <Text style={s.closeText}>×</Text>
      </Pressable>
    </Pressable>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    body: { maxHeight: '100%' },
    missing: { fontSize: 14, lineHeight: 20, color: c.danger, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, ...alignRight },
    segments: { flexDirection: 'row', marginHorizontal: spacing.lg, marginBottom: spacing.sm, padding: 3, gap: 3, borderRadius: radius.md, backgroundColor: c.background, borderWidth: 1, borderColor: c.border },
    seg: { flex: 1, paddingVertical: 7, paddingHorizontal: spacing.xs, borderRadius: radius.sm, alignItems: 'center' },
    segActive: { backgroundColor: c.accentSoft },
    segText: { fontSize: 14, fontWeight: '600', color: c.textMuted },
    segTextActive: { color: c.accent },
    actionRow: { flexDirection: 'row', paddingHorizontal: spacing.lg, paddingBottom: spacing.xs },
    ghost: { fontSize: 13, fontWeight: '600', color: c.textMuted, paddingVertical: 2 },
    ghostDanger: { color: c.danger },
    pressed: { opacity: 0.7 },
    time: { fontSize: 12, color: c.textMuted },
    input: {
      marginHorizontal: spacing.lg,
      marginBottom: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.background,
      fontSize: 16,
      color: c.text,
      ...inputAlignRight,
    },
    list: { flexGrow: 0 },
    empty: { textAlign: 'center', color: c.textMuted, padding: spacing.xl },
    card: {
      flexDirection: 'row',
      alignItems: 'center',
      marginHorizontal: spacing.lg,
      marginBottom: spacing.xs,
      paddingStart: spacing.md,
      paddingEnd: spacing.xs,
      paddingVertical: spacing.sm,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.background,
    },
    cardActive: { borderColor: c.accent, backgroundColor: c.accentSoft },
    cardTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    cardTitle: { flexShrink: 1, fontSize: 16, fontWeight: '700', color: c.text, writingDirection: 'rtl' },
    badge: { fontSize: 11, color: c.textMuted, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, borderRadius: radius.sm, paddingHorizontal: 6, paddingVertical: 1, maxWidth: 120 },
    where: { fontSize: 13, color: c.textMuted, marginTop: 2, ...alignRight },
    close: { padding: spacing.sm },
    closeText: { fontSize: 20, color: c.textMuted },
  });
