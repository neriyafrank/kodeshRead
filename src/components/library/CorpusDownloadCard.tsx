/**
 * "הורדה לפי מאגרים" (library manager): ONE list of non-overlapping corpora (תנ"ך, משנה, תלמוד בבלי, ..., הלכה with its works
 * משנה תורה / שולחן ערוך / טור / שאר ספרי הלכה, מדרש, שו"ת, חסידות ...; every book is in exactly one), tick some, pick the commentary level (ללא / עיקריים / הכל) and download every missing book of them in one job
 * (the same per-book Range downloads as the tree: books already on the device are never fetched again). Each row shows
 * what the device already holds. "מחק מהמכשיר" removes the downloaded copies of the ticked corpora.
 * Once every cloud book is on the device (BookAvailability.allInstalled) the card has nothing to download: it becomes
 * "מאגרים במכשיר" (no level, no download button: tick corpora to remove them), or disappears when no book was downloaded
 * one by one (a full package cannot be removed per corpus).
 * Groups and book sets: shared/corpusDownload.js.
 */
import { useMemo, useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, Text, View } from 'react-native';
import { Pressable } from '../Pressable';

import { SLICES_MAX_BYTES } from '../../../shared/bookPack';
import { checkState, corpusGroups, groupBookIds, groupStatus, selectionBookIds, statusText, toggleSelection, type CommentaryLevel, type CorpusGroup } from '../../../shared/corpusDownload';
import { formatBytes } from '../../../shared/multipart';
import { useLibrary } from '../../db/LibraryContext';
import { useLibraryCatalog } from '../../db/useLibraryCatalog';
import { alignRight, isolateLtr } from '../../lib/direction';
import { confirmAsk, notify } from '../../lib/notify';
import { useBookAvailability } from '../../services/bookAvailability';
import { useBookDownloads, useBookIndex } from '../../services/bookLibrary';
import { useBookLibrary } from '../../state/bookLibraryStore';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';

const LEVELS: [CommentaryLevel, string][] = [
  ['none', 'ללא מפרשים'],
  ['main', 'מפרשים עיקריים'],
  ['all', 'כל המפרשים'],
];

const books = (n: number) => (n === 1 ? 'ספר אחד' : `${n.toLocaleString('he-IL')} ספרים`);

export function CorpusDownloadCard() {
  const s = useThemedStyles(createStyles);
  const lib = useLibrary();
  const { index, status: indexStatus, retry } = useBookIndex(lib.onDemand);
  const busyAny = useBookLibrary((x) => Object.keys(x.busy).length > 0);
  const catalog = useLibraryCatalog(lib.onDemand);
  const downloads = useBookDownloads();
  const allInstalled = useBookAvailability().allInstalled;
  const [pickedLevel, setLevel] = useState<CommentaryLevel>('main');
  // Everything is on the device: the card only removes, and a corpus is removed whole (every book stored in it).
  const level: CommentaryLevel = allInstalled ? 'all' : pickedLevel;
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

  if (!lib.onDemand || (allInstalled && !lib.localIds.size)) return null;

  /** Names of the selection: a fully ticked parent by its own name, else its ticked works. */
  const names = () =>
    groups
      .filter((g) => (g.children ? checkState(selected, g) === 'on' : selected.includes(g.id) && !(g.parent && checkState(selected, groups.find((p) => p.id === g.parent)!) === 'on')))
      .map((g) => g.label)
      .join(', ');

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
  // ONE list: every book is in exactly one corpus; הלכה is a parent row over its works (indented below it).
  const list = (
    <View style={s.section}>
      {rows.map(({ group, status }) => {
        const state = checkState(selected, group);
        const on = state === 'on';
        return (
          <Pressable
            key={group.id}
            onPress={() => setSelected((cur) => toggleSelection(cur, group))}
            style={({ pressed }) => [s.row, group.parent && s.child, on && s.rowOn, pressed && s.pressed]}
            accessibilityRole="checkbox"
            aria-checked={state === 'some' ? 'mixed' : on}
            accessibilityState={{ checked: state === 'some' ? 'mixed' : on }}
            testID={`corpus-row-${group.id}`}
          >
            <Text style={[s.check, state !== 'off' && s.checkOn]}>{on ? '☑' : state === 'some' ? '▣' : '☐'}</Text>
            <View style={s.rowText}>
              <Text style={[s.rowLabel, group.parent && s.childLabel]}>{group.label}</Text>
              <Text style={[s.rowStatus, status.state === 'installed' && s.rowDone]} testID={`corpus-status-${group.id}`}>
                {isolateLtr(statusText(status, formatBytes))}
              </Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );

  return (
    <View style={s.card} testID="corpus-download-card">
      <Text style={s.title} testID="corpus-title">
        {allInstalled ? 'מאגרים במכשיר' : 'הורדה לפי מאגרים'}
      </Text>
      <Text style={s.body}>
        {allInstalled
          ? 'כל ספרי הספרייה כבר במכשיר. כדי לפנות מקום אפשר לסמן מאגרים ולמחוק אותם מהמכשיר, ולהוריד אותם שוב בכל עת.'
          : 'סמנו מאגרים שלמים להורדה למכשיר, ללימוד גם בלי אינטרנט. ספרים שכבר במכשיר לא יורדים שוב.'}
      </Text>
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
          {allInstalled ? null : (
            <View style={s.levels}>
              {LEVELS.map(([k, label]) => (
                <Pressable key={k} onPress={() => setLevel(k)} style={[s.level, level === k && s.levelOn]} accessibilityRole="radio" aria-selected={level === k} testID={`corpus-level-${k}`}>
                  <Text style={[s.levelText, level === k && s.levelTextOn]}>{label}</Text>
                </Pressable>
              ))}
            </View>
          )}
          {list}
          <Text style={s.summary} testID="corpus-summary">
            {selected.length
              ? isolateLtr(
                  allInstalled
                    ? `נבחרו: ${names()} · ${books(removable.length)} שהורדו`
                    : chosen.missing.length
                      ? `נבחרו: ${names()} · להורדה ${books(chosen.missing.length)} (${formatBytes(chosen.missingBytes)})`
                      : `נבחרו: ${names()} · כל ${books(chosen.total)} כבר במכשיר`,
                )
              : allInstalled
                ? 'סמנו מאגר אחד או יותר למחיקה'
                : 'סמנו מאגר אחד או יותר'}
          </Text>
          <View style={s.btnRow}>
            {allInstalled ? null : (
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
            )}
            {removable.length ? (
              <Pressable
                onPress={() => void remove()}
                disabled={disabled}
                style={({ pressed }) => [s.danger, disabled && s.off, pressed && s.pressed]}
                accessibilityRole="button"
                testID="corpus-remove"
              >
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
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44, paddingVertical: 6, paddingHorizontal: spacing.sm, borderRadius: radius.sm },
    rowOn: { backgroundColor: c.accentSoft },
    // A work under its section (הלכה): indented on the RTL start side (web lays rows out in an LTR document, see lib/direction).
    child: Platform.OS === 'web' ? { marginRight: spacing.xl } : { marginStart: spacing.xl },
    childLabel: { fontSize: 14, fontWeight: '600' },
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
    pressed: { opacity: 0.6 },
    error: { color: c.danger, fontSize: 14, ...alignRight },
    link: { color: c.accent, fontSize: 14, fontWeight: '600', ...alignRight },
  });
