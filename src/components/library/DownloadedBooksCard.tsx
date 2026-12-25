/**
 * Library manager card of the books downloaded one by one (on-demand): how many are on the device, update the ones whose
 * published copy changed (only those books are fetched again), download the whole library, remove the downloaded books.
 */
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { OFFLINE_MESSAGE, friendlyErrorMessage, isOfflineError } from '../../../shared/networkStatus';

import { useLibrary, useLibraryController } from '../../db/LibraryContext';
import { confirmAsk } from '../../lib/notify';
import { useBookAvailability } from '../../services/bookAvailability';
import { loadBookIndex, planDownloadAll, useBookDownloads } from '../../services/bookLibrary';
import { useBookLibrary } from '../../state/bookLibraryStore';
import { radius, spacing, useThemedStyles, type Palette } from '../../theme';

const mb = (n: number) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

export function DownloadedBooksCard() {
  const s = useThemedStyles(createStyles);
  const { onDemand, localBookCount, bookIndex } = useLibrary();
  const controller = useLibraryController();
  const index = useBookLibrary((x) => x.index);
  const busyAny = useBookLibrary((x) => Object.keys(x.busy).length > 0);
  const downloads = useBookDownloads();
  const allInstalled = useBookAvailability().allInstalled;
  const [msg, setMsg] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  if (!onDemand) return null;

  const run = async (f: () => Promise<void>) => {
    setWorking(true);
    try {
      await f();
    } catch (e) {
      setMsg(friendlyErrorMessage(e));
    } finally {
      setWorking(false);
    }
  };
  /** The cloud's current index first (the cached one may be older), then the books whose published copy changed. */
  // Offline: say so (never "כל הספרים מעודכנים" from a stale index).
  const fresh = async () => {
    await loadBookIndex({ force: true }).catch(() => undefined);
    const err = useBookLibrary.getState().error;
    return !!err && isOfflineError(err);
  };
  const check = () =>
    run(async () => {
      if (await fresh()) return setMsg(OFFLINE_MESSAGE);
      const list = await downloads.outdated();
      setMsg(list.length ? `${list.length} ספרים עודכנו בענן` : 'כל הספרים מעודכנים');
    });
  const update = () =>
    run(async () => {
      if (await fresh()) return setMsg(OFFLINE_MESSAGE);
      const r = await downloads.update();
      if (!r.done.length && !r.failed.length) return setMsg('כל הספרים מעודכנים');
      setMsg(r.failed.length ? `${r.failed.length} ספרים לא עודכנו: ${friendlyErrorMessage(r.failed[0].message)}` : `עודכנו ${r.done.length} ספרים`);
    });
  const all = () =>
    run(async () => {
      if (!index) return setMsg('רשימת הספרים בענן עדיין לא נטענה');
      const p = planDownloadAll(index, bookIndex.books, true);
      if (p.mode === 'none') return setMsg('כל ספרי הענן כבר במכשיר');
      // A large gap is faster as the all-in-one archive (the cloud card above): same ids, nothing is lost.
      if (p.mode === 'archive') return setMsg(`חסרים ${mb(p.plan.bytes)}: הורדה כזו מהירה יותר כחבילה אחת: ״הורד ספרייה מלאה״ בכרטיס ״הספרייה״ שלמעלה`);
      const r = await downloads.download(
        index.books.map((b) => b.appBookId),
        { bulk: true, label: `מוריד ${p.plan.entries.length} ספרים` },
      );
      setMsg(r.failed.length ? `${r.failed.length} ספרים לא ירדו: ${friendlyErrorMessage(r.failed[0].message)}` : `ירדו ${r.done.length} ספרים`);
    });
  const remove = async () => {
    if (!(await confirmAsk('למחוק את הספרים שהורדו?', `${localBookCount} ספרים יימחקו מהמכשיר ויהיה אפשר להוריד אותם שוב בכל עת. ספרייה מלאה ופרטים אישיים לא ייפגעו.`, 'מחק'))) return;
    await run(async () => {
      await controller.removeLocalLibrary();
      setMsg('הספרים שהורדו נמחקו');
    });
  };
  const disabled = working || busyAny;
  return (
    <View style={s.card} testID="downloaded-books-card">
      <Text style={s.title}>ספרים שהורדו</Text>
      <Text style={s.body} testID="downloaded-books-count">
        {localBookCount
          ? `${localBookCount} ספרים במכשיר${allInstalled ? ' (כל ספרי הספרייה)' : ''}, זמינים בלי חיבור לאינטרנט. כדי למחוק ספר אחד, לוחצים עליו לחיצה ארוכה בספרייה.`
          : 'עדיין לא הורדו ספרים. לחיצה על ספר בספרייה מורידה ופותחת אותו, ואפשר לבחור כמה ספרים (״בחירת ספרים״) או מאגרים שלמים (למעלה).'}
      </Text>
      <View style={s.row}>
        {/* Nothing to download once every cloud book is on the device. */}
        {allInstalled ? null : <Btn label="הורד את כל הספרים" onPress={all} disabled={disabled || !index} testID="downloaded-all" />}
        {localBookCount ? <Btn label="בדוק עדכוני ספרים" onPress={check} disabled={disabled} testID="downloaded-check" secondary /> : null}
        {localBookCount ? <Btn label="עדכן ספרים" onPress={update} disabled={disabled} testID="downloaded-update" secondary /> : null}
      </View>
      {localBookCount ? (
        <Pressable onPress={remove} disabled={disabled} accessibilityRole="button" testID="downloaded-remove">
          <Text style={s.danger}>מחק את הספרים שהורדו</Text>
        </Pressable>
      ) : null}
      {msg ? (
        <Pressable onPress={() => setMsg(null)} accessibilityRole="button">
          <Text style={s.msg} testID="downloaded-msg">
            {msg}
          </Text>
        </Pressable>
      ) : null}
      {index ? null : (
        <Pressable onPress={() => void fresh()} accessibilityRole="button" testID="downloaded-index-retry">
          <Text style={s.msg}>רשימת הספרים בענן לא נטענה (בדקו חיבור) · נסה שוב</Text>
        </Pressable>
      )}
    </View>
  );
}

function Btn({ label, onPress, disabled, testID, secondary }: { label: string; onPress: () => void; disabled?: boolean; testID: string; secondary?: boolean }) {
  const s = useThemedStyles(createStyles);
  return (
    <Pressable onPress={onPress} disabled={disabled} style={[s.btn, secondary && s.btnSecondary, disabled && s.off]} accessibilityRole="button" testID={testID}>
      <Text style={[s.btnText, secondary && s.btnTextSecondary]}>{label}</Text>
    </Pressable>
  );
}

const createStyles = (c: Palette) =>
  StyleSheet.create({
    card: { padding: spacing.lg, borderRadius: radius.lg, backgroundColor: c.surface, borderWidth: 1, borderColor: c.border, gap: spacing.sm },
    title: { color: c.text, fontSize: 17, fontWeight: '800', writingDirection: 'rtl' },
    body: { color: c.textMuted, fontSize: 14, writingDirection: 'rtl' },
    row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    btn: { backgroundColor: c.accent, borderRadius: radius.md, paddingVertical: 8, paddingHorizontal: spacing.md },
    btnSecondary: { backgroundColor: 'transparent', borderWidth: 1, borderColor: c.accent },
    btnText: { color: c.surface, fontWeight: '700', fontSize: 14 },
    btnTextSecondary: { color: c.accent },
    off: { opacity: 0.4 },
    danger: { color: c.danger, fontSize: 14, fontWeight: '700' },
    msg: { color: c.accent, fontSize: 13, writingDirection: 'rtl' },
  });
