/**
 * "ניהול ספרייה ועדכונים" (Library & Updates Manager):
 *  - core library: installed version/stats, release URL, check for updates, download with
 *    progress + verification + atomic swap, rebuild from an Otzaria folder on the device, remove
 *  - personal books: import .txt files or a folder into user_library.db; the list (lazy,
 *    per folder, paged) and deletion live in components/library/PersonalBooks.tsx
 */
import { Stack } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { HomeBackButton } from '../components/HomeBackButton';
import { useAppNav } from '../lib/appNav';
import { ActivityIndicator, Alert, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Pressable } from '../components/Pressable';

import { friendlyErrorMessage } from '../../shared/networkStatus';
import { USER_ROOT_NAME } from '../../shared/sources';
import { Collapsible } from '../components/Collapsible';
import { CorpusDownloadCard } from '../components/library/CorpusDownloadCard';
import { DownloadedBooksCard } from '../components/library/DownloadedBooksCard';
import { CloudLibraryCard, CloudPackageDetails, useCloudManifest } from '../components/library/CloudLibraryCard';
import { JobStatus } from '../components/library/JobStatus';
import { PersonalBooks } from '../components/library/PersonalBooks';
import { ResumeCards } from '../components/library/ResumeCard';
import { useLibrary } from '../db/LibraryContext';
import { isWeb } from '../db/library';
import { cleanupDownloads, defaultManifestUrl, type ReleaseInfo } from '../services/coreLibrary';
import { useLibraryActions, useManifestUrl } from '../services/libraryActions';
import { formatMB, useLibraryJobs } from '../state/libraryJobs';
import { useLibrarySettings } from '../state/libraryStore';
import { radius, spacing, useAppTheme, useThemedStyles, type Palette } from '../theme';

/** Alert.alert is a no-op on react-native-web. */
function confirm(title: string, message: string, ok: string, onOk: () => void) {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined' && window.confirm(`${title}\n\n${message}`)) onOk();
    return;
  }
  Alert.alert(title, message, [
    { text: 'ביטול', style: 'cancel' },
    { text: ok, style: 'destructive', onPress: onOk },
  ]);
}

const fmtDate = (iso: string | null | undefined) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('he-IL');
};
const num = (n: number | null | undefined) => (n == null ? '—' : n.toLocaleString('he-IL'));

type Check = { status: 'idle' } | { status: 'checking' } | { status: 'done'; release: ReleaseInfo } | { status: 'error'; message: string };

export default function LibraryManagerScreen() {
  const nav = useAppNav();
  const c = useAppTheme();
  const s = useThemedStyles(createStyles);
  const lib = useLibrary();
  const actions = useLibraryActions();
  const busy = useLibraryJobs((x) => !!x.job);
  const manifestUrl = useManifestUrl();
  const customUrl = useLibrarySettings((x) => x.manifestUrl);
  const setManifestUrl = useLibrarySettings((x) => x.setManifestUrl);
  const [urlDraft, setUrlDraft] = useState(manifestUrl);
  const [check, setCheck] = useState<Check>({ status: 'idle' });
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const cloud = useCloudManifest();

  const [urlSource, setUrlSource] = useState(manifestUrl);
  if (urlSource !== manifestUrl) {
    // The saved URL changed (e.g. reset to default): show it in the input.
    setUrlSource(manifestUrl);
    setUrlDraft(manifestUrl);
  }

  useEffect(() => cleanupDownloads(), []);

  const info = lib.core?.info ?? null;

  /** Reads the typed URL (a cloud library-manifest.json, an older single-file manifest.json, or a .db / .gz / .zip file). */
  const onCheck = useCallback(async (): Promise<ReleaseInfo | null> => {
    const url = urlDraft.trim();
    if (url !== manifestUrl) setManifestUrl(url === defaultManifestUrl() ? null : url);
    setCheck({ status: 'checking' });
    try {
      const r = await actions.checkForUpdate(url);
      setCheck({ status: 'done', release: r });
      return r;
    } catch (e) {
      setCheck({ status: 'error', message: friendlyErrorMessage(e) });
      return null;
    }
  }, [actions, manifestUrl, setManifestUrl, urlDraft]);

  const release = check.status === 'done' ? check.release : null;
  const versionOf = (r: ReleaseInfo | null) => r?.cloud?.version ?? r?.manifest?.version ?? null;
  const upToDate = !!(info && versionOf(release) && versionOf(release) === info.version);

  const install = (r: ReleaseInfo) => {
    // A multi-part cloud manifest goes through the cloud flow (resumable parts, SHA-256, background session): the whole
    // library when it has an expansion, else its one package.
    if (r.cloud) void actions.downloadCloud(r.cloud, urlDraft.trim(), r.cloud.extended ? 'full' : 'core');
    else void actions.downloadCore(r);
  };
  const onDownload = async () => {
    // Not checked yet (or the field changed since): read the URL first, then install what it holds.
    const r = release ?? (await onCheck());
    if (!r) return;
    const same = !!(info && versionOf(r) && versionOf(r) === info.version);
    if (same) confirm('להוריד שוב?', 'הגרסה המותקנת זהה לגרסה שבכתובת.', 'הורד שוב', () => install(r));
    else install(r);
  };

  const onBuild = () =>
    confirm(
      'בניית ספרייה מהמכשיר',
      'בחרו את תיקיית אוצריא (התיקייה שמכילה את "אוצריא" ו-"links", או תיקיית ספרים). הבנייה של ספרייה מלאה עשויה להימשך זמן רב; ההתקדמות נשמרת אחרי כל קבוצת ספרים, כך שאפשר להשהות ולהמשיך גם אחרי סגירת האפליקציה. הספרייה הנוכחית תוחלף רק בסיום מוצלח.' +
        (lib.onDemand ? '\n\nספרייה שנבנית במכשיר מחליפה את ספריית הענן: ספרים שהורדו בנפרד לא יוצגו לצידה, ועץ הספרייה יציג רק את מה שנבנה.' : ''),
      'בחר תיקייה',
      () => void actions.buildCoreFromDevice(),
    );

  const onRemoveCore = () =>
    confirm(
      'הסרת חבילת הספרייה',
      lib.onDemand
        ? 'הספרייה שהותקנה כחבילה (יסוד / מלאה) תימחק מהמכשיר. ספרים אישיים וספרים שהורדו בנפרד יישארו, וכל ספר אחר יהיה זמין שוב להורדה בלחיצה.'
        : 'הספרייה הראשית תימחק מהמכשיר. הספרים האישיים יישארו.',
      'הסר',
      () => void actions.removeCore(),
    );

  return (
    <ScrollView style={s.screen} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled" testID="library-manager">
      <Stack.Screen options={{ title: 'ניהול ספרייה ועדכונים', headerBackVisible: false, headerLeft: () => <HomeBackButton onPress={nav.back} /> }} />

      <JobStatus />
      <View style={s.resumeWrap}>
        <ResumeCards />
      </View>

      {/* ---------------- primary card: what is installed + the main action ---------------- */}
      <CloudLibraryCard cloud={cloud} />
      <CorpusDownloadCard />
      <DownloadedBooksCard />

      {/* ---------------- advanced / manual import (collapsed by default) ---------------- */}
      <View style={s.card} testID="advanced-card">
        <Pressable
          onPress={() => setAdvancedOpen((v) => !v)}
          style={({ pressed }) => [s.advHead, pressed && s.btnPressed]}
          accessibilityRole="button"
          aria-expanded={advancedOpen}
          accessibilityState={{ expanded: advancedOpen }}
          testID="advanced-toggle"
        >
          <Text style={s.advTitle}>מתקדם / ייבוא ידני</Text>
          <Text style={s.caret}>{advancedOpen ? '▴' : '▾'}</Text>
        </Pressable>
        <Collapsible open={advancedOpen} testID="advanced-section">
          <View style={s.advBody}>
            <Text style={s.label}>פרטים טכניים</Text>
            {info ? (
              <View style={s.stats} testID="core-info">
                <Stat label="גרסה" value={info.version} />
                <Stat label="נבנתה" value={fmtDate(info.builtAt)} />
                <Stat label="מקור" value={info.source ?? '—'} />
                <Stat label="ספרים" value={num(info.books)} />
                <Stat label="פסקאות" value={num(info.paragraphs)} />
                <Stat label="קישורי פרשנים" value={num(info.links)} />
                {info.size != null ? <Stat label="גודל" value={`${formatMB(info.size)} MB`} /> : null}
                <Stat label="שלב" value={info.part === 'core' ? (lib.extended ? 'ספרייה מלאה' : 'ספריית יסוד') : 'ספרייה מלאה'} />
                {lib.extended ? <Stat label="הרחבה: ספרים" value={num(lib.extended.info.books)} /> : null}
                {lib.extended?.info.size != null ? <Stat label="הרחבה: גודל" value={`${formatMB(lib.extended.info.size)} MB`} /> : null}
              </View>
            ) : (
              <Text style={s.empty}>לא מותקנת ספריית ליבה.</Text>
            )}
            <CloudPackageDetails cloud={cloud} />

            <View style={s.divider} />
            <Text style={s.label}>התקנה מכתובת אחרת (library-manifest.json, manifest.json או קובץ ‎.gz / ‎.zip / ‎.db)</Text>
            <TextInput
              value={urlDraft}
              onChangeText={setUrlDraft}
              style={s.input}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              placeholder={defaultManifestUrl()}
              placeholderTextColor={c.textMuted}
              testID="manifest-url"
            />
            {customUrl ? (
              <Pressable onPress={() => setManifestUrl(null)} hitSlop={6}>
                <Text style={s.link}>איפוס לכתובת ברירת המחדל</Text>
              </Pressable>
            ) : null}
            <View style={s.btnRow}>
              <Button label="בדוק כתובת" onPress={() => onCheck()} disabled={busy || check.status === 'checking'} kind="secondary" testID="check-url" />
              <Button label="הורד והתקן מהכתובת" onPress={() => void onDownload()} disabled={busy || check.status === 'checking' || isWeb} testID="download-core" />
            </View>
            {check.status === 'checking' ? <ActivityIndicator color={c.accent} style={{ marginTop: spacing.sm }} /> : null}
            {check.status === 'error' ? <Text style={s.error}>{check.message}</Text> : null}
            {release ? (
              <View style={s.release} testID="release-info">
                {release.cloud ? (
                  <>
                    <Text style={s.releaseTitle}>{upToDate ? '✓ הגרסה המותקנת זהה' : 'ספרייה מהענן'}</Text>
                    <Text style={s.releaseText}>
                      גרסה {'\u2066'}{release.cloud.version}{'\u2069'} · {fmtDate(release.cloud.builtAt)} · {num(release.cloud.bookCount + (release.cloud.extended?.bookCount ?? 0))} ספרים
                    </Text>
                    <Text style={s.releaseText}>
                      הורדה {formatMB(release.size)} MB{release.cloud.extended ? ' · יסוד + הרחבה' : ''}
                    </Text>
                  </>
                ) : release.manifest ? (
                  <>
                    <Text style={s.releaseTitle}>{upToDate ? '✓ הגרסה המותקנת זהה' : info ? 'גרסה אחרת זמינה' : 'גרסה זמינה להורדה'}</Text>
                    <Text style={s.releaseText}>
                      גרסה {release.manifest.version} · {fmtDate(release.manifest.builtAt)} · {num(release.manifest.books)} ספרים
                    </Text>
                    <Text style={s.releaseText}>
                      הורדה {formatMB(release.size)} MB{release.manifest.dbSize ? ` · אחרי חילוץ ${formatMB(release.manifest.dbSize)} MB` : ''}
                    </Text>
                  </>
                ) : (
                  <Text style={s.releaseText}>קובץ ישיר ({release.compression === 'none' ? 'db' : release.compression}) — ללא בדיקת SHA-256</Text>
                )}
              </View>
            ) : null}

            <View style={s.divider} />
            <Button label="בנה ספרייה מתיקיית אוצריא במכשיר" onPress={onBuild} disabled={busy || isWeb} kind="secondary" testID="build-core" />
            {info ? (
              <>
                <View style={s.divider} />
                <Button label={lib.onDemand ? 'הסר את חבילת הספרייה' : 'הסר את ספריית הליבה'} onPress={onRemoveCore} disabled={busy} kind="danger" testID="remove-core" />
              </>
            ) : null}
          </View>
        </Collapsible>
      </View>

      {/* ---------------- personal books ---------------- */}
      <Text style={s.sectionTitle}>ספרים אישיים</Text>
      <View style={s.card}>
        <Text style={s.empty}>
          ספרים שתייבאו נשמרים בנפרד (בתיקייה ״{USER_ROOT_NAME}״) ואינם מושפעים מעדכוני ספריית הליבה. כותרות (h1–h4) בקובץ יוצרות תוכן עניינים.
        </Text>
        <View style={s.btnRow}>
          <Button label={'ייבוא קובץ ספר (\u200E.txt\u200E)'} onPress={() => void actions.importFiles()} disabled={busy || isWeb} testID="import-files" />
          <Button label="ייבוא תיקיית ספרים" onPress={() => void actions.importFolder()} disabled={busy || isWeb} kind="secondary" testID="import-folder" />
        </View>
        <PersonalBooks />
      </View>
      {isWeb ? <Text style={s.empty}>הורדה וייבוא זמינים באפליקציית Android בלבד; בתצוגה המקדימה בדפדפן מוצגת ספריית הדוגמה.</Text> : null}
      <Pressable onPress={() => nav.open('/about')} hitSlop={8} style={s.aboutLink} accessibilityRole="button" testID="manager-open-about">
        <Text style={s.link}>אודות, מקורות ורישיון</Text>
      </Pressable>
    </ScrollView>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  const s = useThemedStyles(createStyles);
  return (
    <View style={s.stat}>
      <Text style={s.statLabel}>{label}</Text>
      <Text style={s.statValue} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

function Button({ label, onPress, disabled, kind = 'primary', testID }: { label: string; onPress: () => void; disabled?: boolean; kind?: 'primary' | 'secondary' | 'danger'; testID?: string }) {
  const s = useThemedStyles(createStyles);
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [s.btn, kind === 'secondary' && s.btnSecondary, kind === 'danger' && s.btnDanger, disabled && s.btnDisabled, pressed && s.btnPressed]}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      testID={testID}
    >
      <Text style={[s.btnText, kind !== 'primary' && s.btnTextAlt, kind === 'danger' && s.btnTextDanger]}>{label}</Text>
    </Pressable>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: c.background },
    // ResumeCard carries the Library screen's side margins; the manager already has padding.
    resumeWrap: { marginHorizontal: -spacing.lg },
    content: { padding: spacing.lg, paddingBottom: spacing.xl * 2 },
    sectionTitle: { fontSize: 18, fontWeight: '800', color: c.text, marginTop: spacing.sm, marginBottom: spacing.sm, writingDirection: 'rtl' },
    card: { backgroundColor: c.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: c.border, padding: spacing.lg, gap: spacing.md, marginBottom: spacing.lg },
    stats: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    stat: { minWidth: '30%', flexGrow: 1, backgroundColor: c.surfaceMuted, borderRadius: radius.sm, paddingVertical: spacing.xs, paddingHorizontal: spacing.sm },
    statLabel: { fontSize: 12, color: c.textMuted, writingDirection: 'rtl' },
    statValue: { fontSize: 15, color: c.text, fontWeight: '600', writingDirection: 'rtl' },
    empty: { fontSize: 14, color: c.textMuted, lineHeight: 20, writingDirection: 'rtl' },
    label: { fontSize: 13, color: c.textMuted, writingDirection: 'rtl' },
    input: { borderWidth: 1, borderColor: c.border, borderRadius: radius.sm, paddingHorizontal: spacing.sm, paddingVertical: spacing.sm, color: c.text, backgroundColor: c.background, fontSize: 13, textAlign: 'left', writingDirection: 'ltr' },
    link: { color: c.accent, fontSize: 13 },
    aboutLink: { alignSelf: 'center', paddingVertical: spacing.md },
    btnRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    btn: { flexGrow: 1, backgroundColor: c.accent, borderRadius: radius.md, paddingVertical: spacing.md, paddingHorizontal: spacing.md, alignItems: 'center' },
    btnSecondary: { backgroundColor: 'transparent', borderWidth: 1.5, borderColor: c.accent },
    btnDanger: { backgroundColor: 'transparent', borderWidth: 1, borderColor: c.danger },
    btnDisabled: { opacity: 0.45 },
    btnPressed: { opacity: 0.6 },
    btnText: { color: c.surface, fontSize: 15, fontWeight: '700' },
    btnTextAlt: { color: c.accent },
    btnTextDanger: { color: c.danger },
    error: { color: c.danger, fontSize: 14, writingDirection: 'rtl' },
    release: { backgroundColor: c.accentSoft, borderRadius: radius.sm, padding: spacing.md, gap: 2 },
    releaseTitle: { fontSize: 15, fontWeight: '700', color: c.text, writingDirection: 'rtl' },
    releaseText: { fontSize: 13, color: c.text, writingDirection: 'rtl' },
    divider: { height: 1, backgroundColor: c.border },
    advHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
    advTitle: { fontSize: 16, fontWeight: '700', color: c.text, writingDirection: 'rtl' },
    caret: { fontSize: 14, color: c.textMuted },
    advBody: { gap: spacing.md, paddingTop: spacing.md },
  });

// A render error in this screen shows the Hebrew error screen (נסה שוב / חזור לספרייה), never a blank one.
export { RouteErrorBoundary as ErrorBoundary } from '../components/AppErrorBoundary';
