/**
 * "Available to download" section of the commentary drawer: commentaries (and other linked books) of the paragraph that are
 * in the cloud library but not on the device. One tap on a row downloads that book and the drawer shows it; the quick button
 * brings the main commentaries at once (shared/missingLinks.js).
 */
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Pressable } from '../Pressable';

import { findMissingPartners, type MissingBook, type MissingPartners } from '../../../shared/missingLinks';
import { useLibrary } from '../../db/LibraryContext';
import { useLibraryCatalog } from '../../db/useLibraryCatalog';
import { alignRight, isolateLtr } from '../../lib/direction';
import { notify } from '../../lib/notify';
import { useBookDownloads } from '../../services/bookLibrary';
import { useBookLibrary } from '../../state/bookLibraryStore';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';

const mb = (n: number) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

export function MissingBooks({ bookId, line }: { bookId: number; line: number }) {
  const s = useThemedStyles(createStyles);
  const { adapter, onDemand, bookIndex } = useLibrary();
  const index = useBookLibrary((x) => x.index);
  const busy = useBookLibrary((x) => x.busy);
  const failed = useBookLibrary((x) => x.failed);
  const catalog = useLibraryCatalog();
  const downloads = useBookDownloads();
  const [found, setFound] = useState<{ key: string; value: MissingPartners } | null>(null);
  const key = `${bookId}:${line}:${bookIndex.books.size}:${index?.dbVersion ?? ''}`;

  const rank = useMemo(() => {
    const m = new Map<number, number>();
    catalog?.commentariesOf(bookId).forEach((c, i) => m.set(c.bookId, i));
    return (id: number) => m.get(id) ?? Number.MAX_SAFE_INTEGER;
  }, [catalog, bookId]);

  useEffect(() => {
    if (!onDemand || !index) return;
    let alive = true;
    findMissingPartners(adapter, bookId, line, { cloud: index.byApp, installed: bookIndex.books, rank }).then(
      (value) => alive && setFound({ key, value }),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [adapter, bookId, line, index, bookIndex, rank, onDemand, key]);

  const value = found && found.key === key ? found.value : null;
  if (!onDemand || !value || (!value.commentaries.length && !value.others.length)) return null;

  const get = async (ids: number[], label?: string) => {
    const r = await downloads.download(ids, { label });
    if (r.failed.length) notify('ההורדה נכשלה', `${r.failed[0].title}: ${r.failed[0].message}`);
  };
  const row = (b: MissingBook) => (
    <Pressable key={b.bookId} onPress={() => get([b.bookId])} disabled={busy[b.bookId] != null} style={({ pressed }) => [s.row, pressed && s.pressed]} accessibilityRole="button" testID={`missing-book-${b.bookId}`}>
      <Text style={s.title} numberOfLines={1}>
        {b.title}
      </Text>
      {busy[b.bookId] != null ? <ActivityIndicator size="small" /> : <Text style={s.get}>{failed[b.bookId] ? '⚠ נסה שוב' : `☁ הורד · ${isolateLtr(mb(b.bytes))}`}</Text>}
    </Pressable>
  );
  const mainTitles = value.commentaries.filter((c) => value.main.includes(c.bookId));
  return (
    <View style={s.box} testID="missing-books">
      <Text style={s.header}>{`זמינים להורדה (${value.commentaries.length + value.others.length})`}</Text>
      {value.main.length ? (
        <Pressable onPress={() => get(value.main, `מוריד ${value.main.length} מפרשים עיקריים`)} style={s.main} accessibilityRole="button" testID="missing-download-main">
          <Text style={s.mainText}>{`הורד מפרשים עיקריים (${mainTitles.map((b) => b.title).join(', ')})`}</Text>
        </Pressable>
      ) : null}
      {value.commentaries.map(row)}
      {value.others.length ? <Text style={s.sub}>קישורים נוספים</Text> : null}
      {value.others.map(row)}
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    box: { margin: spacing.md, padding: spacing.md, gap: spacing.sm, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface },
    header: { color: c.textMuted, fontSize: 13, fontWeight: '700', ...alignRight },
    sub: { color: c.textMuted, fontSize: 12, marginTop: spacing.xs, ...alignRight },
    main: { backgroundColor: c.accent, borderRadius: radius.md, paddingVertical: 10, paddingHorizontal: spacing.md },
    mainText: { color: c.surface, fontWeight: '700', fontSize: 14, writingDirection: 'rtl' },
    row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm, minHeight: 40 },
    pressed: { opacity: 0.6 },
    title: { flex: 1, color: c.text, fontSize: 15, ...alignRight },
    get: { color: c.accent, fontSize: 12, fontWeight: '700' },
  });
