/**
 * "הורדה לפי מאגרים" (library manager): tick whole corpora (תנ"ך, בבלי, משנה תורה, ... or a whole section such as מדרש /
 * שו"ת / חסידות), pick the commentary level (ללא / עיקריים / הכל) and download every missing book of them in one job
 * (the same per-book Range downloads as the tree: books already on the device are never fetched again). Each row shows
 * what the device already holds. "מחק מהמכשיר" removes the downloaded copies of the ticked corpora.
 * Groups and book sets: shared/corpusDownload.js.
 */
import { useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { SLICES_MAX_BYTES } from '../../../shared/bookPack';
import { corpusGroups, groupBookIds, groupStatus, selectionBookIds, statusText, type CommentaryLevel, type CorpusGroup } from '../../../shared/corpusDownload';
import { formatBytes } from '../../../shared/multipart';
import { useLibrary } from '../../db/LibraryContext';
import { useLibraryCatalog } from '../../db/useLibraryCatalog';
import { alignRight, isolateLtr } from '../../lib/direction';
import { confirmAsk, notify } from '../../lib/notify';
import { useBookDownloads, useBookIndex } from '../../services/bookLibrary';
import { useBookLibrary } from '../../state/bookLibraryStore';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';

const LEVELS: [CommentaryLevel, string][] = [
  ['none', 'ללא מפרשים'],
  ['main', 'מפרשים עיקריים'],
  ['all', 'כל המפרשים'],
];

/** "preset:tanach" -> "preset-tanach" (test ids). */
const tid = (id: string) => id.replace(':', '-');
const picked = (n: number) => (n === 1 ? 'נבחר מאגר אחד' : `נבחרו ${n} מאגרים`);
const books = (n: number) => (n === 1 ? 'ספר אחד' : `${n.toLocaleString('he-IL')} ספרים`);

export function CorpusDownloadCard() {
  const s = useThemedStyles(createStyles);
  const lib = useLibrary();
  const { index, status: indexStatus, retry } = useBookIndex(lib.onDemand);
  const busyAny = useBookLibrary((x) => Object.keys(x.busy).length > 0);
  const catalog = useLibraryCatalog(lib.onDemand);
  const downloads = useBookDownloads();
  const [level, setLevel] = useState<CommentaryLevel>('main');
  const [selected, setSelected] = useState<string[]>([]);
  const [working, setWorking] = useState(false);

  const cloud = useMemo(() => (index ? { inCloud: (id: number) => index.byApp.has(id) } : null), [index]);
  const groups = useMemo<CorpusGroup[]>(() => (catalog && cloud ? corpusGroups(catalog, cloud) : []), [catalog, cloud]);
  const statusOpts = useMemo(() => ({ installed: lib.bookIndex.books, sizeOf: (id: number) => index?.byApp.get(id)?.length ?? 0 }), [lib.bookIndex, index]);
  const rows = useMemo(
    () => (catalog && cloud ? groups.map((g) => ({ group: g, status: groupStatus(groupBookIds(catalog, g, level, cloud), statusOpts) })) : []),
    [catalog, cloud, groups, level, statusOpts],
  );
  const chosenIds = useMemo(() => (catalog && cloud ? selectionBookIds(catalog, groups, selected, level, cloud) : []), [catalog, cloud, groups, selected, level]);
  const chosen = useMemo(() => groupStatus(chosenIds, statusOpts), [chosenIds, statusOpts]);
  const removable = useMemo(() => chosenIds.filter((id) => lib.localIds.has(id)), [chosenIds, lib.localIds]);

  if (!lib.onDemand) return null;

  const toggle = (id: string) => setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  const names = () => groups.filter((g) => selected.includes(g.id)).map((g) => g.label).join(', ');

  const download = async () => {
    if (!chosen.missing.length) return;
    if (chosen.missingBytes > SLICES_MAX_BYTES && !(await confirmAsk('הורדה גדולה', `יירדו ${books(chosen.missing.length)} (${formatBytes(chosen.missingBytes)}). להמשיך?`, 'הורד'))) return;
    setWorking(true);
    try {
      const r = await downloads.download(chosen.missing, { bulk: true, label: `מוריד ${names()} · ${books(chosen.missing.length)}` });
      if (r.failed.length) notify('חלק מהספרים לא ירדו', `${r.failed.length} ספרים נכשלו: ${r.failed[0].message}`);
      else if (r.done.length) setSelected([]);
    } finally {
      setWorking(false);
    }
  };

  const remove = async () => {
    if (!removable.length) return;
    if (!(await confirmAsk('למחוק מהמכשיר?', `${books(removable.length)} של ${names()} יימחקו מהמכשיר ויהיה אפשר להוריד אותם שוב בכל עת.`, 'מחק'))) return;
    setWorking(true);
    try {
      await downloads.remove(removable);
    } catch (e) {
      notify('המחיקה נכשלה', e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  };

  const disabled = working || busyAny;
  const section = (kind: CorpusGroup['kind'], title: string) => {
    const list = rows.filter((r) => r.group.kind === kind);
    if (!list.length) return null;
    return (
      <View style={s.section}>
        <Text style={s.sectionTitle}>{title}</Text>
        {list.map(({ group, status }) => {
          const on = selected.includes(group.id);
          return (
            <Pressable
              key={group.id}
              onPress={() => toggle(group.id)}
              style={({ pressed }) => [s.row, on && s.rowOn, pressed && s.pressed]}
              accessibilityRole="checkbox"
              aria-checked={on}
              accessibilityState={{ checked: on }}
              testID={`corpus-row-${tid(group.id)}`}
            >
              <Text style={[s.check, on && s.checkOn]}>{on ? '☑' : '☐'}</Text>
              <View style={s.rowText}>
                <Text style={s.rowLabel}>{group.label}</Text>
                <Text style={[s.rowStatus, status.state === 'installed' && s.rowDone]} testID={`corpus-status-${tid(group.id)}`}>
                  {isolateLtr(statusText(status, formatBytes))}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    );
  };

  return (
    <View style={s.card} testID="corpus-download-card">
      <Text style={s.title}>הורדה לפי מאגרים</Text>
      <Text style={s.body}>סמנו מאגרים שלמים להורדה למכשיר, ללימוד גם בלי אינטרנט. ספרים שכבר במכשיר לא יורדים שוב.</Text>
      {!index ? (
        indexStatus === 'error' ? (
          <View style={s.gap}>
            <Text style={s.error} testID="corpus-index-error">
              רשימת הספרים בענן לא נטענה. בדקו את החיבור לאינטרנט.
            </Text>
            <Pressable onPress={retry} accessibilityRole="button" testID="corpus-index-retry">
              <Text style={s.link}>נסה שוב</Text>
            </Pressable>
          </View>
        ) : (
          <ActivityIndicator testID="corpus-loading" />
        )
      ) : !catalog ? (
        <ActivityIndicator testID="corpus-loading" />
      ) : (
        <>
          <View style={s.levels}>
            {LEVELS.map(([k, label]) => (
              <Pressable key={k} onPress={() => setLevel(k)} style={[s.level, level === k && s.levelOn]} accessibilityRole="radio" aria-selected={level === k} testID={`corpus-level-${k}`}>
                <Text style={[s.levelText, level === k && s.levelTextOn]}>{label}</Text>
              </Pressable>
            ))}
          </View>
          {section('preset', 'מאגרים מרכזיים')}
          {section('shelf', 'כל מדורי הספרייה')}
          <Text style={s.summary} testID="corpus-summary">
            {selected.length
              ? isolateLtr(
                  chosen.missing.length
                    ? `${picked(selected.length)} · להורדה ${books(chosen.missing.length)} (${formatBytes(chosen.missingBytes)})`
                    : `${picked(selected.length)} · כל ${books(chosen.total)} כבר במכשיר`,
                )
              : 'סמנו מאגר אחד או יותר'}
          </Text>
          <View style={s.btnRow}>
            <Pressable
              onPress={() => void download()}
              disabled={disabled || !chosen.missing.length}
              style={({ pressed }) => [s.primary, (disabled || !chosen.missing.length) && s.off, pressed && s.pressed]}
              accessibilityRole="button"
              accessibilityState={{ disabled: disabled || !chosen.missing.length }}
              testID="corpus-download"
            >
              <Text style={s.primaryText}>☁︎ הורד את המאגרים שנבחרו</Text>
            </Pressable>
            {removable.length ? (
              <Pressable onPress={() => void remove()} disabled={disabled} style={({ pressed }) => [s.danger, disabled && s.off, pressed && s.pressed]} accessibilityRole="button" testID="corpus-remove">
                <Text style={s.dangerText}>{isolateLtr(`מחק מהמכשיר (${removable.length})`)}</Text>
              </Pressable>
            ) : null}
          </View>
          {selected.length ? (
            <Pressable onPress={() => setSelected([])} hitSlop={6} accessibilityRole="button" testID="corpus-clear">
              <Text style={s.link}>נקה בחירה</Text>
            </Pressable>
          ) : null}
        </>
      )}
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    card: { padding: spacing.lg, borderRadius: radius.lg, backgroundColor: c.surface, borderWidth: 1, borderColor: c.border, gap: spacing.sm, marginBottom: spacing.lg },
    title: { color: c.text, fontSize: 17, fontWeight: '800', ...alignRight },
    body: { color: c.textMuted, fontSize: 14, lineHeight: 20, ...alignRight },
    gap: { gap: spacing.xs },
    levels: { flexDirection: 'row', gap: spacing.xs },
    level: { flex: 1, minHeight: 34, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, borderWidth: 1, borderColor: c.border },
    levelOn: { backgroundColor: c.accent, borderColor: c.accent },
    levelText: { color: c.textMuted, fontSize: 13, fontWeight: '600' },
    levelTextOn: { color: c.surface },
    section: { gap: 2 },
    sectionTitle: { color: c.textMuted, fontSize: 13, fontWeight: '700', marginTop: spacing.sm, ...alignRight },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44, paddingVertical: 6, paddingHorizontal: spacing.sm, borderRadius: radius.sm },
    rowOn: { backgroundColor: c.accentSoft },
    check: { fontSize: 20, color: c.textMuted, width: 26, textAlign: 'center' },
    checkOn: { color: c.accent },
    rowText: { flex: 1, gap: 1 },
    rowLabel: { color: c.text, fontSize: 15, fontWeight: '700', ...alignRight },
    rowStatus: { color: c.textMuted, fontSize: 12, ...alignRight },
    rowDone: { color: c.accent },
    summary: { color: c.text, fontSize: 14, fontWeight: '600', marginTop: spacing.sm, ...alignRight },
    btnRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    primary: { flexGrow: 1, backgroundColor: c.accent, borderRadius: radius.md, paddingVertical: spacing.md, paddingHorizontal: spacing.md, alignItems: 'center' },
    primaryText: { color: c.surface, fontSize: 15, fontWeight: '700' },
    danger: { borderWidth: 1, borderColor: c.danger, borderRadius: radius.md, paddingVertical: spacing.md, paddingHorizontal: spacing.md, alignItems: 'center' },
    dangerText: { color: c.danger, fontSize: 14, fontWeight: '700' },
    off: { opacity: 0.45 },
    pressed: { opacity: 0.8 },
    error: { color: c.danger, fontSize: 14, ...alignRight },
    link: { color: c.accent, fontSize: 14, fontWeight: '600', ...alignRight },
  });
