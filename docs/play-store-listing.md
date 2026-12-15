# Google Play — Store Listing (קרן זוית)

Ready-to-paste copy for Play Console. Every claim below was checked against the code (see "Accuracy notes" at the end).
Graphic assets: `assets/play-store-icon-512.png` (app icon, 512×512), `assets/play-store-feature-1024x500.png` (feature graphic,
regenerate with `node scripts/render-feature-graphic.js`). Privacy policy: `docs/privacy.html`, linked in the app from אודות > פרטיות (`ABOUT.privacyUrl` in `shared/about.js`; keep it equal to the Play Console URL).

## App name (max 30)

```
קרן זוית
```
(8 characters)

## Short description (max 80)

```
ספריית קודש לא מקוונת: ספרים ומפרשים, חיפוש מהיר וייבוא ספרים אישיים
```
(68 characters)

## Full description (max 4000)

```
קרן זוית היא ספרייה תורנית לאנדרואיד, שנבנתה לקריאה ולחיפוש נוחים וללא תלות באינטרנט. אחרי ההורדה הראשונה כל הספרייה אצלך במכשיר: קוראים, מחפשים ולומדים גם בלי קליטה.

📚 ספרייה לא מקוונת
• הספרייה מבוססת על מאגר אוצריא ומאורגנת בעץ תיקיות ובתצוגת "ספרי בסיס" ו"מפרשים לפי ספר"
• ספריית יסוד קטנה להתחלה מהירה, או ספרייה מלאה – לבחירתך
• "ספרי התחלה": אפשר לפתוח ספרים מוכרים תוך שניות, עוד לפני הורדת הספרייה המלאה
• ההורדה ממשיכה מהנקודה שבה נעצרה, ואפשר לעצור ולבטל אותה

📖 קריאה נוחה
• לשוניות לכמה ספרים פתוחים במקביל, עם שמירת המקום בכל ספר
• תוכן עניינים לכל ספר; בחומש גם חלוקה לפרשות ולעליות
• היסטוריית קריאה: חזרה מהירה לספרים ולמקומות שפתחת לאחרונה
• לחיצה ארוכה על פסקה להעתקה – עם ציון המקור או בלי
• התאמת תצוגה: כמה גופנים עבריים, גודל טקסט וגובה שורה, מצב בהיר, ספיה וכהה, והצגה או הסתרה של ניקוד וטעמים

🔗 מפרשים וקישורים
• מגירת מפרשים שמסונכרנת לפסקה שבה אתה קורא
• ארגון המפרשים לפי סדר חשיבות מקובל, עם סינון לפי שם
• במקרים רבים: תרגומים וספרים מקבילים (למשל טור ושולחן ערוך, או משנה ותלמוד)

🔎 חיפוש מהיר
• חיפוש מלא בטקסט הספרים, שפועל במכשיר ללא חיבור לרשת
• חיפוש מתקדם: תחיליות וסופיות, חיפוש מילים קרובות, ביטוי מדויק, אופרטורים והחרגת מילים
• הגבלת החיפוש לחלקים מהספרייה: תנ"ך, משנה, בבלי, ירושלמי, משנה תורה, שולחן ערוך ועוד
• התוצאות מופיעות תוך כדי חיפוש, עם הדגשת המילים; לחיצה פותחת את הספר במקום המדויק

⚡ קפיצה מהירה
• הקלדה בקיצור, למשל "ברכות ב." או "שוע אוח כה ה", וקפיצה ישירה למקור
• מצב "לימוד יומי": פרשת השבוע, דף יומי, משנה יומית ורמב"ם יומי – ללא חיבור לרשת

📥 ספרים אישיים
• ייבוא קובצי טקסט (‎.txt‎) או תיקיית ספרים מהמכשיר, ושילובם בחיפוש ובקריאה
• הספרים האישיים נשארים במכשיר ואינם מועלים לשום מקום

🔒 פרטיות
• ללא פרסומות
• ללא מעקב, ללא סטטיסטיקות שימוש וללא חשבון משתמש
• האפליקציה אינה אוספת מידע אישי; היסטוריה, הגדרות וספרים אישיים נשמרים רק במכשיר

📜 רישיון ומקורות
הספרייה מבוססת על מאגר Sivan22/otzaria-library של פרויקט אוצריא, ברישיון Creative Commons Attribution-NonCommercial-ShareAlike 4.0 (CC BY-NC-SA 4.0). טקסטים ממקורות חיצוניים עשויים להיות כפופים לרישיונותיהם. פרטים נוספים במסך "אודות" באפליקציה.

הורדת הספרייה דורשת חיבור לאינטרנט וכמות משמעותית של מקום פנוי; הספרייה המלאה גדולה בהרבה מספריית היסוד. לאחר ההורדה אין צורך ברשת.
```

## Foreground service (`dataSync`) declaration — English justification

```
Keren Zavit is an offline-first Torah library. On first use (or when the user chooses to install or update the library) the app downloads its offline library database from public GitHub Releases. The database is several gigabytes in size, so the transfer can take many minutes to hours on a mobile connection, and the user must be able to leave the app (lock the screen, switch apps) without the download being killed. We therefore run the download in a foreground service of type dataSync for as long as the transfer is active. The service shows a persistent, low-priority notification with the current progress (percentage and bytes downloaded) and a Cancel action, so the user always sees that the transfer is running and can stop it at any time; cancelling deletes the partial file. The service is started only by an explicit user action, never in the background on its own, and it stops as soon as the download finishes, fails or is cancelled. Downloads resume after interruptions, and the file is verified (SHA-256) before it is installed. The same dataSync service type is also used while indexing books that the user imported from their device, which is also a long-running, user-initiated data operation with a progress notification. The service is used for no other purpose: no location, media playback, or advertising.
```

## Accuracy notes (verified in the code)

- Offline library, core / full library, resumable download with cancel, SHA-256: `shared/cloudDownload.js`, `shared/libraryRelease.js`, `modules/streaming-download`, `modules/cloud-download`.
- On-demand books: `src/services/bookLibrary.ts`, `src/components/LibraryColumns.tsx`. Tabs + saved position: `src/state/tabsStore.ts`. History: `src/state/historyStore.ts`.
- Commentary drawer, ranking, name filter, translations and parallels: `shared/commentaryRank.js`, `shared/parallelWorks.js`.
- Search (Simple / Advanced, proximity, operators, corpus presets, progressive results, term highlight): `shared/hebrewSearch.js`, `shared/corpora.js`, `shared/searchStream.js`.
- Quick Jump and daily study (parsha, Daf Yomi, Mishna Yomit, Rambam, offline): `shared/quickJump.js`, `shared/dailyLearning.js`.
- Typography / themes: `shared/typography.js`. Personal imports (`.txt` file or folder, stored in `user_library.db`): `src/app/library-manager.tsx`.
- License text: `shared/about.js`. No ads / analytics / accounts: no such SDK in `package.json` / `app.json`; matches `docs/privacy.html`.
- **There is no bookmarks feature in the app** (no code for it), so the copy does not mention bookmarks. Note that `docs/privacy.html` still lists
  "bookmarks" under data kept on the device: remove that word from the policy, or keep it only if bookmarks ship.
- The notification's Cancel button is native in `StreamingNotification.kt`; the `dataSync` type is declared by `plugins/withStreamingDownload.js`,
  `plugins/withCloudDownload.js` and `plugins/withImportForegroundService.js`.
- Core library download size is not stated in the copy (it varies per release); the manager shows the exact size before download.
