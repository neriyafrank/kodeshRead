/**
 * Multi-select bar of the library tree: how many books are ticked, how much they weigh, how many commentaries to bring
 * (ללא / עיקריים / הכל) and the download button. `הורד הכל` (toolbar) lives in the tree header.
 */
import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Pressable } from '../Pressable';

import { expandWithCommentaries, planDownload } from '../../../shared/bookPack';
import type { LibraryCatalog } from '../../../shared/libraryCatalog';
import { useLibrary } from '../../db/LibraryContext';
import { isolateLtr } from '../../lib/direction';
import { notify } from '../../lib/notify';
import { useBookDownloads } from '../../services/bookLibrary';
import { useBookLibrary } from '../../state/bookLibraryStore';
import { usePick, type CommentaryLevel } from '../../state/pickStore';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';

const LEVELS: [CommentaryLevel, string][] = [
  ['none', 'ללא מפרשים'],
  ['main', 'מפרשים עיקריים'],
  ['all', 'כל המפרשים'],
];

const mb = (n: number) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

export function PickBar({ catalog }: { catalog: LibraryCatalog | null }) {
  const s = useThemedStyles(createStyles);
  const lib = useLibrary();
  const index = useBookLibrary((x) => x.index);
  const picked = usePick((x) => x.picked);
  const level = usePick((x) => x.level);
  const setLevel = usePick((x) => x.setLevel);
  const setSelecting = usePick((x) => x.setSelecting);
  const downloads = useBookDownloads();
  const ids = useMemo(() => {
    const base = Object.keys(picked).map(Number);
    return catalog ? expandWithCommentaries(catalog, base, level) : base;
  }, [picked, level, catalog]);
  const plan = useMemo(() => (index ? planDownload(index, ids, { installed: lib.bookIndex.books }) : null), [index, ids, lib.bookIndex]);
  const baseCount = Object.keys(picked).length;

  const run = async () => {
    if (!plan || !plan.entries.length) return;
    setSelecting(false);
    const r = await downloads.download(ids, { bulk: true, label: `מוריד ${plan.entries.length} ספרים` });
    if (r.failed.length) notify('חלק מהספרים לא ירדו', `${r.failed.length} ספרים נכשלו: ${r.failed[0].message}`);
  };

  return (
    <View style={s.bar} testID="pick-bar">
      <View style={s.levels}>
        {LEVELS.map(([k, label]) => (
          <Pressable key={k} onPress={() => setLevel(k)} style={[s.level, level === k && s.levelOn]} accessibilityRole="radio" aria-selected={level === k} testID={`pick-level-${k}`}>
            <Text style={[s.levelText, level === k && s.levelTextOn]}>{label}</Text>
          </Pressable>
        ))}
      </View>
      <View style={s.row}>
        <Text style={s.summary} testID="pick-summary">
          {baseCount ? `${baseCount} נבחרו · להורדה ${plan?.entries.length ?? 0} ספרים (${isolateLtr(mb(plan?.bytes ?? 0))})` : 'סמנו ספרים או תיקיות'}
        </Text>
        <Pressable onPress={() => setSelecting(false)} hitSlop={8} accessibilityRole="button" testID="pick-cancel">
          <Text style={s.cancel}>ביטול</Text>
        </Pressable>
        <Pressable onPress={run} disabled={!plan?.entries.length} style={[s.go, !plan?.entries.length && s.goOff]} accessibilityRole="button" testID="pick-download">
          <Text style={s.goText}>הורד</Text>
        </Pressable>
      </View>
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    bar: { borderTopWidth: 1, borderTopColor: c.border, backgroundColor: c.surface, padding: spacing.md, gap: spacing.sm },
    levels: { flexDirection: 'row', gap: spacing.xs },
    level: { flex: 1, minHeight: 34, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, borderWidth: 1, borderColor: c.border },
    levelOn: { backgroundColor: c.accent, borderColor: c.accent },
    levelText: { color: c.textMuted, fontSize: 13, fontWeight: '600' },
    levelTextOn: { color: c.surface },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
    summary: { flex: 1, color: c.text, fontSize: 13, writingDirection: 'rtl' },
    cancel: { color: c.textMuted, fontSize: 14 },
    go: { backgroundColor: c.accent, borderRadius: radius.md, paddingVertical: 8, paddingHorizontal: spacing.lg },
    goOff: { opacity: 0.4 },
    goText: { color: c.surface, fontWeight: '800', fontSize: 15 },
  });
