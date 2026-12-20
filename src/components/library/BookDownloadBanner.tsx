/**
 * Progress of the books being downloaded (one line per running job, with ביטול): floats above the screens so a tap on a book
 * anywhere (library, search, links) is answered at once. Hidden when nothing is downloading.
 */
import { StyleSheet, Text, View } from 'react-native';
import { Pressable } from '../Pressable';

import { isolateLtr } from '../../lib/direction';
import { useBookDownloads } from '../../services/bookLibrary';
import { useBookLibrary } from '../../state/bookLibraryStore';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';
import { ProgressBar } from './JobStatus';

const mb = (n: number) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

export function BookDownloadBanner() {
  const s = useThemedStyles(createStyles);
  const jobs = useBookLibrary((x) => x.jobs);
  const downloads = useBookDownloads();
  const list = Object.values(jobs);
  if (!list.length) return null;
  return (
    <View style={s.wrap} pointerEvents="box-none" testID="book-download-banner">
      {list.map((j) => {
        const fraction = j.bytesTotal > 0 ? j.bytes / j.bytesTotal : null;
        return (
          <View key={j.id} style={s.card} testID={`book-download-${j.id}`}>
            <View style={s.row}>
              <Text style={s.label} numberOfLines={1} testID="book-download-label">
                {j.cancelling ? 'מבטל…' : j.phase === 'finishing' ? 'מסיים…' : j.label}
              </Text>
              <Text style={s.meta}>
                {j.total > 1 ? `${j.done}/${j.total} · ` : ''}
                {isolateLtr(`${mb(j.bytes)} / ${mb(j.bytesTotal)}`)}
              </Text>
              <Pressable onPress={() => downloads.cancel(j.id)} hitSlop={10} disabled={j.cancelling} accessibilityRole="button" accessibilityLabel="בטל הורדה" testID="book-download-cancel">
                <Text style={s.cancel}>ביטול</Text>
              </Pressable>
            </View>
            <ProgressBar fraction={fraction} />
          </View>
        );
      })}
    </View>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    wrap: { position: 'absolute', start: spacing.md, end: spacing.md, bottom: spacing.md, gap: spacing.sm },
    card: { backgroundColor: c.surface, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, padding: spacing.md, gap: spacing.sm, shadowColor: '#000', shadowOpacity: 0.15, shadowRadius: 6, elevation: 4 },
    row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    label: { flex: 1, color: c.text, fontSize: 14, fontWeight: '700', writingDirection: 'rtl' },
    meta: { color: c.textMuted, fontSize: 12 },
    cancel: { color: c.accent, fontSize: 14, fontWeight: '700' },
  });
