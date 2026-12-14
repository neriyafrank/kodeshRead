/**
 * What the Library (home) screen shows, as one pure decision (src/app/index.tsx, scripts/selftest.js).
 *
 *   daily   the "לימוד יומי" bar: ALWAYS shown, first, above the library tree (in every state)
 *   tree    the library tree: the WHOLE cloud library (from the book index) with installed books marked and the rest one tap
 *           from download; with no index yet (offline first launch) it is whatever is on the device (personal books, an
 *           installed library). Always shown: there is no separate "starter books" section any more.
 *   notice  what to say above the tree when it cannot show the cloud library: 'index-error' (no index and none cached:
 *           offline first launch -> retry) | null
 */
'use strict';

/** @param {{ onDemand?: boolean, indexReady?: boolean, indexError?: boolean }} s */
function homeLayout(s) {
  const onDemand = s.onDemand !== false;
  return {
    daily: true,
    tree: true,
    order: ['daily', 'tree'],
    notice: onDemand && !s.indexReady && s.indexError ? 'index-error' : null,
  };
}


/**
 * The clarification shown while the library is not (fully) on the device: why the whole tree and the search are there although
 * books are missing. Pure (Home: src/app/index.tsx `library-notice`, Search: src/app/search.tsx `search-library-notice`).
 *
 *   'empty'        on-demand, index loaded, no cloud book on the device, nothing downloading
 *   'downloading'  a library package download runs (or books are downloaded in bulk)
 *   'partial'      some cloud books on the device (Search only: the search covers the installed ones)
 *   null           everything is installed / legacy library / no index yet
 *
 * @param {{ onDemand?: boolean, indexReady?: boolean, installed?: number, total?: number, downloading?: boolean, screen?: 'home'|'search' }} s
 * @returns {null | { kind: 'empty'|'downloading'|'partial', title: string, body: string, action: string|null }}
 */
function libraryNotice(s) {
  if (s.onDemand === false || !s.indexReady) return null;
  const total = Math.max(0, s.total || 0);
  const installed = Math.max(0, Math.min(total, s.installed || 0));
  if (!total || installed >= total) return null;
  const search = s.screen === 'search';
  const count = `${installed.toLocaleString('en-US')} מתוך ${total.toLocaleString('en-US')}`;
  if (s.downloading) {
    return {
      kind: 'downloading',
      title: 'הספרייה בהורדה',
      body: search
        ? `החיפוש כולל רק ספרים שכבר נמצאים במכשיר (${count}). כשההורדה תסתיים החיפוש יכלול את כל הספרייה.`
        : 'בינתיים אפשר לעיין ולפתוח ספרים: הקשה על ספר המסומן ☁ מורידה רק אותו ופותחת אותו מיד. החיפוש בטקסט כולל רק ספרים שכבר במכשיר, עד שההורדה תסתיים.',
      action: null,
    };
  }
  if (!installed) {
    return {
      kind: 'empty',
      title: 'הספרייה עדיין לא הורדה למכשיר',
      body: search
        ? 'החיפוש בטקסט מחפש רק בספרים שנמצאים במכשיר, ועדיין אין כאלה. הורידו את הספרייה, או פתחו ספר מהספרייה (הוא יירד אוטומטית) ואז חפשו בו.'
        : 'הספרים המוצגים כאן (☁) נמצאים בענן. אפשר לחפש ספר ולהקיש עליו: הוא יירד ויפתח מיד (נדרש חיבור לאינטרנט). החיפוש בטקסט כולל רק ספרים שכבר במכשיר.',
      action: 'להורדת הספרייה',
    };
  }
  if (!search) return null; // on Home the ☁ markers already tell installed books from the rest
  return {
    kind: 'partial',
    title: 'חלק מהספרייה במכשיר',
    body: `החיפוש כולל רק ספרים שכבר נמצאים במכשיר (${count}). ספרים המסומנים ☁ בספרייה ייכללו אחרי שיורדו.`,
    action: 'להורדת ספרים',
  };
}

module.exports = { homeLayout, libraryNotice };
