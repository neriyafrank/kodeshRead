/**
 * First-launch onboarding (3 screens): copy + the pure "show it?" decision, shared by src/app/onboarding.tsx,
 * src/app/index.tsx and scripts/selftest.js.
 *
 *   1  welcome            ברוכים הבאים לקרן זוית
 *   2  how to study fast  quick jump / commentaries beside the text / tabs + daily study
 *   3  action             download ספריית יסוד / ספרייה מלאה (sizes + book counts from the cloud manifest), or start with
 *                         nothing: every book opens with one tap and is downloaded on the spot (on-demand books).
 *                         Honest framing: no library is on the device until a book / library is downloaded.
 *
 * The completion flag (`onboardingSeen`, persisted in `kodeshread.librarySettings`) is set by every way out: דלג, אוריד
 * מאוחר יותר, a download button, כניסה לספרייה.
 */
'use strict';

const SCREEN_COUNT = 3;

const COPY = {
  skip: 'דלג',
  next: 'המשך',
  welcome: {
    title: 'ברוכים הבאים לקרן זוית',
    subtitle: 'ספריית קודש שלמה בכיס — מהירה, נקייה ומותאמת ללימוד יומיומי.',
    badges: ['ללא פרסומות', 'עבודה מלאה באופליין', 'לימוד יומי'],
  },
  study: {
    title: 'לומדים מהר ובנוחות',
    features: [
      { id: 'jump', title: 'קפיצה מהירה בקיצורים', body: 'מקלידים "רמב"ם מלכים ז" או "שבת ב:" ופותחים ישר את המקור המדויק.' },
      { id: 'commentary', title: 'מפרשים לצד הטקסט', body: 'לחיצה על פסוק או קטע פותחת את רש"י, תוספות ואת שאר המפרשים.' },
      { id: 'tabs', title: 'לשוניות ולימוד יומי', body: 'לומדים בכמה ספרים במקביל, חוזרים ללשוניות שנסגרו, ופותחים דף יומי ורמב"ם יומי ישר ממסך הבית.' },
    ],
  },
  action: {
    title: 'בוחרים איך מתחילים ללמוד',
    subtitle:
      'כרגע לא מותקן אף ספר על המכשיר. אפשר להתחיל מיד: כל ספר נפתח בלחיצה ויורד למכשיר במקום, ונשאר לעבודה בלי אינטרנט. אפשר גם להוריד ספרייה שלמה מראש, כדי ללמוד בלי חיבור לאינטרנט. ההורדה ממשיכה ברקע גם אם תצאו מהאפליקציה או תכבו את המסך.',
    // Some books were already downloaded one by one (re-opened from About).
    subtitleSome:
      'כבר הורדו ספרים למכשיר. כל ספר נוסף נפתח בלחיצה ויורד במקום. אפשר גם להוריד מראש ספרייה שלמה או מאגרים נבחרים, כדי ללמוד בלי חיבור לאינטרנט. ההורדה ממשיכה ברקע גם אם תצאו מהאפליקציה או תכבו את המסך.',
    coreLabel: 'הורד ספריית יסוד',
    coreBody: 'תנ"ך, משנה, בבלי, ירושלמי, משנה תורה ושולחן ערוך עם המפרשים העיקריים, סידורים וברכת המזון. אפשר להרחיב בכל שלב.',
    fullLabel: 'הורד ספרייה מלאה',
    fullBody: 'כל מאגר אוצריא בהורדה אחת.',
    pickLabel: 'בחירת מאגרים להורדה',
    pickBody: 'תנ"ך, ש"ס, הלכה, מדרש, חסידות… עם או בלי מפרשים',
    later: 'התחל ללמוד: אוריד ספרים לפי הצורך',
    // A library is already on the device (re-opened from About, or installed before this version).
    installedTitle: 'הספרייה כבר מותקנת',
    installedSubtitle: 'הספרים והחיפוש המהיר נמצאים במכשיר ועובדים גם בלי אינטרנט.',
    enter: 'כניסה לספרייה',
    unavailable: 'לא ניתן לטעון כרגע את פרטי ההורדה. אפשר להוריד מאוחר יותר ממסך ״ניהול ספרייה ועדכונים״.',
    retry: 'נסה שוב',
    webOnly: 'ההורדה זמינה באפליקציית Android בלבד.',
  },
};

/** A library (core / extended / books downloaded on demand / personal books) is actually on the device. */
function hasAnyLibrary(s) {
  return !!(s.core || s.extended || (s.localBookCount ?? 0) > 0 || (s.userBookCount ?? 0) > 0);
}

/**
 * Should the Library (home) screen send the user to the onboarding? Only on the very first launch: not once it was
 * completed, and never for a device that already has a library (an update of an older install) or a running job.
 * @param {{ seen: boolean, core?: unknown, extended?: unknown, localBookCount?: number, userBookCount?: number, jobRunning?: boolean, skip?: boolean }} s
 */
function shouldShowOnboarding(s) {
  if (s.skip || s.seen) return false;
  if (hasAnyLibrary(s) || s.jobRunning) return false;
  return true;
}

/** Download buttons of screen 3 for a manifest: ספריית יסוד always; ספרייה מלאה only when the release has an extended pack. */
function onboardingPlans(manifest) {
  return manifest && manifest.extended ? ['core', 'full'] : ['core'];
}

module.exports = { SCREEN_COUNT, COPY, hasAnyLibrary, shouldShowOnboarding, onboardingPlans };
