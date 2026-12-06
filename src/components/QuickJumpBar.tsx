/**
 * "קפיצה מהירה למקור" — type a shorthand reference ("שוע אוח כה ה", "שבת ב.",
 * "בראשית יב א") and get instant clickable preview cards. Abbreviations and
 * structural words are understood ("שו\"ע או\"ח סי' שכח ד", "ב\"ק דף ב ע\"ב");
 * a fully resolved reference gets a prominent "פתח: ספר — מיקום" card on top.
 * Torah parshiot / aliyot ("וישלח", "פרשת וישלח שני", "בראשית מפטיר") get a parsha card:
 * "פרשת וישלח · שני (בראשית ל״ב:י״ד)", right-aligned.
 */
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { resolveReference, type JumpResult } from '../../shared/quickJump';
import { titleMatcher, type CatalogNode } from '../../shared/libraryCatalog';
import { useLibrary } from '../db/LibraryContext';
import { useLibraryCatalog } from '../db/useLibraryCatalog';
import { notify } from '../lib/notify';
import { useBookAvailability } from '../services/bookAvailability';
import { useBookDownloads } from '../services/bookLibrary';
import { alignRight } from '../lib/direction';
import { SearchIcon } from './Icons';
import { radius, spacing, useAppTheme, useThemedStyles, type Palette } from '../theme';

const EXAMPLES = ['שבת ב.', 'ר"ה טז:', 'בר\' יב א', 'במדבר כז טו'];
const DEBOUNCE_MS = 90;

interface Props {
  onJump: (result: JumpResult) => void;
}

export function QuickJumpBar({ onJump }: Props) {
  const colors = useAppTheme();
  const styles = useThemedStyles(createStyles);
  const lib = useLibrary();
  const { adapter, bookIndex } = lib;
  const libRef = useRef(lib);
  useEffect(() => {
    libRef.current = lib;
  }, [lib]);
  const catalog = useLibraryCatalog();
  const avail = useBookAvailability();
  const downloads = useBookDownloads();
  const [fetching, setFetching] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [resolved, setResolved] = useState<{ query: string; results: JumpResult[]; elapsed: number } | null>(null);
  const requestId = useRef(0);

  useEffect(() => {
    const id = ++requestId.current;
    if (!query.trim()) return;
    const timer = setTimeout(async () => {
      const t0 = Date.now();
      try {
        const res = await resolveReference(adapter, bookIndex, query);
        if (id === requestId.current) setResolved({ query, results: res, elapsed: Date.now() - t0 });
      } catch (e) {
        if (id === requestId.current) setResolved({ query, results: [], elapsed: 0 });
        console.warn('quick jump failed', e);
      }
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, adapter, bookIndex]);

  // Results are kept only while they belong to a non-empty query (cleared input = no cards). The previous query's cards
  // stay on screen while the next one resolves (no flicker per keystroke), but Enter never acts on them (submit below).
  const all = query.trim() && resolved ? resolved.results : [];
  // A typed location that does not exist in the book ("בראשית נא א") is "לא נמצא", never a card opening the book.
  const results = all.filter((r) => !r.notFound);
  const notFound = results.length === 0 ? all.find((r) => r.notFound) : undefined;
  const elapsed = query.trim() && resolved ? resolved.elapsed : null;

  // Books of the cloud library that are not on the device: "שבת ב." names a book that is not installed yet, so its card says
  // so and one tap downloads it, re-resolves the typed reference inside it and opens that exact place.
  const remoteBooks = useMemo(() => {
    const out: { id: number; title: string; category: string }[] = [];
    if (!catalog || !avail.enabled) return out;
    const walk = (list: CatalogNode[], where: string) => {
      for (const n of list) {
        if (n.kind === 'section' && n.children) walk(n.children, n.name);
        else if (n.kind === 'book' && n.bookId != null && !avail.installed(n.bookId)) out.push({ id: n.bookId, title: n.title ?? n.name, category: where });
      }
    };
    walk(catalog.sections, '');
    return out;
  }, [catalog, avail]);
  const deferredQuery = useDeferredValue(query);
  const remote = useMemo(() => {
    const tokens = deferredQuery.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length || !remoteBooks.length) return [];
    for (let k = tokens.length; k >= 1; k--) {
      const match = titleMatcher(tokens.slice(0, k).join(' '));
      const hit = remoteBooks.filter((b) => match(b.title, b.category)).slice(0, 4);
      if (hit.length) return hit;
    }
    return [];
  }, [deferredQuery, remoteBooks]);
  const remoteShown = results.length === 0 && deferredQuery === query ? remote : [];

  const openRemote = async (book: { id: number; title: string }) => {
    if (fetching != null) return;
    const text = query;
    setFetching(book.id);
    try {
      const r = await downloads.download([book.id]);
      if (r.cancelled) return;
      if (r.failed.length) return notify(`לא ניתן להוריד את ״${book.title}״`, r.failed[0].message);
      // The published library arrives through React state: wait (briefly) until the router knows the book.
      for (let i = 0; i < 40 && !libRef.current.bookIndex.books.has(book.id); i++) await new Promise((res) => setTimeout(res, 50));
      const cur = libRef.current;
      let hit: JumpResult | undefined;
      try {
        hit = (await resolveReference(cur.adapter, cur.bookIndex, text)).find((x) => !x.notFound && x.bookId === book.id);
      } catch (e) {
        console.warn('quick jump after download failed', e);
      }
      jump(
        hit ?? { bookId: book.id, bookTitle: book.title, categoryPath: '', path: [], targetLine: 1, marker: null, unmatched: [], preview: '', complete: true, suggestion: true, location: '', direct: false },
      );
    } finally {
      setFetching(null);
    }
  };

  // Opening a source leaves Home clean: query, results dropdown and keyboard are gone before the Reader opens.
  const jump = (r: JumpResult) => {
    requestId.current++; // a resolution still in flight must not bring the cards back
    setQuery('');
    setResolved(null);
    Keyboard.dismiss();
    onJump(r);
  };

  // Enter acts on THE TEXT IN THE FIELD: when the shown results belong to an earlier query (debounce / resolution still
  // running), the current text is resolved first; a newer keystroke meanwhile wins (the stale answer is dropped).
  const submit = async (text: string) => {
    if (!text.trim()) return;
    let list = resolved && resolved.query === text ? resolved.results : null;
    if (!list) {
      const id = ++requestId.current; // the debounced run for an older text is now stale
      const t0 = Date.now();
      try {
        list = await resolveReference(adapter, bookIndex, text);
      } catch (e) {
        console.warn('quick jump failed', e);
        list = [];
      }
      if (id !== requestId.current) return;
      setResolved({ query: text, results: list, elapsed: Date.now() - t0 });
    }
    const first = list.find((r) => !r.notFound);
    if (first) jump(first);
  };

  return (
    <View style={styles.container}>
      <View style={styles.inputRow}>
        <View style={styles.icon}>
          <SearchIcon />
        </View>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="קפיצה מהירה למקור…  למשל: שבת ב."
          placeholderTextColor={colors.textMuted}
          style={styles.input}
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="go"
          onSubmitEditing={(e) => submit(e.nativeEvent?.text ?? query)}
          accessibilityLabel="קפיצה מהירה למקור"
          testID="quick-jump-input"
        />
        {query ? (
          <Pressable onPress={() => setQuery('')} hitSlop={10} accessibilityLabel="נקה" style={styles.clear}>
            <Text style={styles.clearText}>✕</Text>
          </Pressable>
        ) : null}
      </View>

      {!query ? (
        <View style={styles.examples}>
          {EXAMPLES.map((ex) => (
            <Pressable key={ex} onPress={() => setQuery(ex)} style={styles.chip}>
              <Text style={styles.chipText}>{ex}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {query.trim() && notFound && !remoteShown.length ? (
        <Text style={styles.empty} testID="quick-jump-notfound">
          {`לא נמצא: ${notFound.bookTitle} ${notFound.unmatched.join(' ')}`}
        </Text>
      ) : query.trim() && results.length === 0 && elapsed !== null && !remoteShown.length ? (
        <Text style={styles.empty}>לא נמצא ספר בשם זה</Text>
      ) : null}

      {results[0]?.direct ? (
        <Pressable
          onPress={() => jump(results[0])}
          style={({ pressed }) => [styles.direct, pressed && styles.cardPressed]}
          accessibilityRole="button"
          testID="quick-jump-direct"
        >
          <Text style={styles.directText} numberOfLines={2} testID="quick-jump-direct-text">
            {results[0].parsha
              ? `פתח: ${results[0].parsha.label}`
              : results[0].topic
                ? `פתח: ${results[0].topic.label}`
                : `פתח: ${results[0].bookTitle}${results[0].location ? ` — ${results[0].location}` : ''}`}
          </Text>
          <Text style={styles.directGo}>←</Text>
        </Pressable>
      ) : null}

      {remoteShown.map((b) => (
        <Pressable
          key={`remote-${b.id}`}
          onPress={() => openRemote(b)}
          disabled={fetching != null}
          style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
          accessibilityRole="button"
          testID={`quick-jump-remote-${b.id}`}
        >
          <View style={styles.cardHeader}>
            <Text style={styles.cardTitle} numberOfLines={1}>
              {b.title}
            </Text>
            <Text style={styles.go}>{fetching === b.id ? 'מוריד…' : 'לא מותקן · הורד ופתח ☁'}</Text>
          </View>
          {b.category ? <Text style={styles.category} numberOfLines={1}>{b.category}</Text> : null}
        </Pressable>
      ))}

      {results.map((r) =>
        r.parsha ? (
          <Pressable
            key={`p${r.parsha.index}:${r.parsha.readingIndex}`}
            onPress={() => jump(r)}
            style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
            accessibilityRole="button"
            accessibilityLabel={r.parsha.label}
            testID="quick-jump-parsha"
          >
            <View style={styles.cardHeader}>
              <Text style={styles.parshaTitle} numberOfLines={1} testID="quick-jump-parsha-title">
                {r.parsha.title}
                <Text style={styles.cardPath}>{`  ·  ${r.parsha.aliyah}`}</Text>
              </Text>
              <Text style={styles.go}>מעבר ←</Text>
            </View>
            <Text style={styles.parshaRef} numberOfLines={1} testID="quick-jump-parsha-ref">
              {r.parsha.refLabel}
            </Text>
            {r.preview ? (
              <Text style={styles.preview} numberOfLines={2}>
                {r.preview}
              </Text>
            ) : null}
          </Pressable>
        ) : (
        <Pressable
          key={`${r.bookId}:${r.targetLine}`}
          onPress={() => jump(r)}
          style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
          accessibilityRole="button"
          testID="quick-jump-result"
        >
          <View style={styles.cardHeader}>
            <Text style={styles.cardTitle} numberOfLines={1}>
              {r.bookTitle}
              {r.path.length ? <Text style={styles.cardPath}>{'  ‹  ' + r.path.join('  ‹  ')}</Text> : null}
              {r.marker ? <Text style={styles.cardPath}>{`  ‹  (${r.marker})`}</Text> : null}
            </Text>
            <Text style={styles.go}>{r.suggestion ? 'פתח' : 'מעבר'} ←</Text>
          </View>
          {r.categoryPath ? (
            <Text style={styles.category} numberOfLines={1}>
              {r.categoryPath.split('/').join(' / ')}
            </Text>
          ) : null}
          {r.preview ? (
            <Text style={styles.preview} numberOfLines={2}>
              {r.preview}
            </Text>
          ) : null}
          {!r.complete && !r.suggestion && r.unmatched.length ? (
            <Text style={styles.unmatched}>לא זוהה: {r.unmatched.join(' ')}</Text>
          ) : null}
        </Pressable>
        ),
      )}
      {results.length && elapsed !== null ? <Text style={styles.timing}>{elapsed} ms</Text> : null}
    </View>
  );
}

const createStyles = (colors: Palette) =>
  StyleSheet.create({
  container: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
    gap: spacing.sm,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1.5,
    borderColor: colors.accent,
    paddingStart: spacing.md,
    paddingEnd: spacing.sm,
    minHeight: 52,
  },
  icon: { marginEnd: spacing.md },
  input: {
    flex: 1,
    fontSize: 18,
    color: colors.text,
    paddingVertical: spacing.md,
    writingDirection: 'rtl',
  },
  clear: { padding: spacing.sm },
  clearText: { fontSize: 16, color: colors.textMuted },
  examples: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: {
    backgroundColor: colors.accentSoft,
    borderRadius: 999,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  chipText: { color: colors.accent, fontSize: 14 },
  empty: { color: colors.textMuted, fontSize: 14, paddingStart: spacing.xs },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    gap: 2,
  },
  cardPressed: { backgroundColor: colors.accentSoft },
  direct: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  directText: { flex: 1, fontSize: 17, fontWeight: '700', color: colors.background, ...alignRight },
  directGo: { fontSize: 18, fontWeight: '700', color: colors.background },
  cardHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  cardTitle: { flex: 1, fontSize: 17, fontWeight: '700', color: colors.text, writingDirection: 'rtl' },
  cardPath: { fontSize: 15, fontWeight: '500', color: colors.accent },
  go: { fontSize: 14, color: colors.accent, fontWeight: '600' },
  parshaTitle: { flex: 1, minWidth: 0, fontSize: 17, fontWeight: '700', color: colors.text, ...alignRight },
  parshaRef: { fontSize: 13, color: colors.textMuted, ...alignRight },
  category: { fontSize: 12, color: colors.textMuted, writingDirection: 'rtl' },
  preview: { fontSize: 15, color: colors.text, lineHeight: 22, writingDirection: 'rtl', marginTop: 2 },
  unmatched: { fontSize: 13, color: colors.danger, marginTop: 2 },
  timing: { fontSize: 11, color: colors.textMuted, alignSelf: 'flex-end' },
});
