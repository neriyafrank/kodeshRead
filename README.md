[עברית](README.he.md) | **English**

# קרן זוית

(Repository: `kodeshRead`.) Offline-first Android Torah library (Expo + TypeScript) powered by
[Otzaria](https://github.com/Sivan22/otzaria) text files. The library lives in FTS5-indexed
SQLite databases on the device. The APK itself stays small and bundles no books: the main
library is downloaded once as a compressed release from GitHub, or indexed on the device
from an Otzaria folder, and personal books can be imported next to it. See
[`CLAUDE.md`](CLAUDE.md) for the full spec.

**Status:** Milestone 5: project setup, the DB build pipeline, the Library screen with
Quick Source Jump and the RTL tree (M1), the windowed reader workspace (M2), Hebrew
full-text search (M3), parallel commentaries and Android APK packaging (M4), and a
lightweight APK with downloadable / on-device-indexed libraries (M5, see
[Library storage & updates](#library-storage--updates)):

* **Sliding-window reader** (`src/components/reader/BookReader.tsx`): ~400 lines around
  the current line, +200-line chunks fetched near either edge, far edge trimmed at 800 rows;
  rendered with FlashList. Jump targets land just below the breadcrumb and glow for 2 s.
* **Text safety**: only `<b> <strong> <i> <em> <u> <small> <big> <sup> <sub>` are rendered;
  lines with parentheses/digits get a leading `\u200F` (see `shared/reader.js`).
* **Slim top bar**: back · tabs · open-tabs counter · a sliders button that unfolds the reader
  tools bar (☰ תוכן · 🔍 · טעמים / ניקוד · `Aa`). The tools bar is folded away by default so the
  text gets the full height.
* **Breadcrumb + TOC**: sticky breadcrumb that hides on scroll-down and returns on scroll-up;
  tap it (or ☰ in the tools bar) for the slide-over hierarchical TOC, opened at the current section.
* **Tabs**: several books open at once; each tab persists `{ tabId, bookId, bookTitle,
  currentLineIndex, tocPath, lineOffset }` so switching tabs or relaunching restores the
  exact scroll position.
* **`Aa` sheet**: a 3-way theme switcher (בהיר / ספיה / כהה), the reader font — **טעמי פרנק**
  (Taamey Frank CLM, the default), Frank Ruhl Libre, David Libre, Assistant, Heebo or **מערכת**
  (the platform font) — font size and line height sliders, live niqqud & cantillation toggles.
  Settings persist (`shared/typography.js` migrates older saved settings).
* **Cantillation-grade typography** (`shared/typography.js`): Taamey Frank CLM
  (`assets/fonts/`, Culmus project, GPL v2 + font exception) carries OpenType GPOS mark-to-base /
  mark-to-mark tables, so niqqud and te'amim are anchored and stacked instead of colliding. It is
  embedded natively by the `expo-font` config plugin (`app.json`, family = file name) and loaded
  with `useFonts` (web `@font-face`). The slider sets plain-text leading (default 1.55×); visible
  niqqud adds 0.2 and te'amim 0.3 (1.75× / 1.85×), Android keeps `includeFontPadding`, and a
  leading verse / seif number `(א)` moves to a subtle right-margin column.
* **Themes**: Light, Sepia and a low-glare Dark (charcoal `#212121`, warm off-white `#E8E6E3`
  text, slate-indigo active verse) applied to the reader, commentary drawer, TOC, search and
  library.

* **Full-text search** comes in two experiences over the same offline FTS5 index (query engine:
  `shared/hebrewSearch.js`, execution: `shared/search.js searchPlan / countPlan`):
  * **Simple Search** (`src/app/search.tsx`, opened from the Library header or the reader's 🔍):
    one search bar, literal matching only (no prefixes / suffixes, plene / defective, acronyms or
    Aramaic), plus a prominent **חיפוש מתקדם** button next to the bar.
  * **Advanced Search** (`src/app/advanced-search.tsx`, "חיפוש מתקדם" / "חזרה לחיפוש רגיל"): see
    [Simple vs Advanced Search](#simple-vs-advanced-search) below.
  * Queries go through the same `normalizeHebrew()` as `clean_text` (niqqud, finals, gershayim
    don't matter), then every FTS5 syntax character (`" ' - * ( ) : ^` and any other punctuation)
    is stripped and each token is re-quoted, so no input can raise `fts5: syntax error`.
  * Words are AND-ed; `"quoted text"` is an exact phrase (a quote inside a word, as in `שו"ע`,
    is gershayim, not a phrase delimiter).
  * Scope sheet: Entire Library / a folder (`category_path LIKE 'folder/%'`, sub-folders included)
    / a single book (`book_id = ?`), with a filter box and a "book open in the reader" shortcut.
  * KWIC cards: book title + `toc_path` breadcrumb and a snippet around the first hit with the
    matched words emphasized. A multi-word query (and a quoted phrase) is highlighted, in the snippet and in the
    reader's glow, **only where its words stand consecutively**, and the snippet is centred on that occurrence, so
    the same words occurring separately earlier in the paragraph never take over; a paragraph without the
    consecutive phrase still marks the separate words (`=a b` preferred-phrase terms in `makeTermMatcher`). Results stream in library order (keyset paging, 40 per page);
    the total is counted up to 1000+.
  * With the full library, only the first screens of results carry their text; later rows are counted and grouped
    without it, and each card reads its snippet when it is drawn (`shared/resultText.js`), so a search with tens of
    thousands of results finishes several times faster and holds far less memory on the phone.
  * Tapping a result opens or re-uses the book's tab, jumps to the line and highlights it for 2 s.
  * The web preview's SQLite has no FTS5, so there (only) search falls back to a slower `LIKE`
    candidate scan, decided by the same JS evaluator, so it returns exactly the FTS5 results.

* **Parallel commentaries** (`src/components/reader/CommentaryPane.tsx`, queries in
  `shared/commentary.js`):
  * Paragraphs with entries in the `links` table show a small count badge in the margin
    (counts are fetched with each window chunk, so they cost one indexed query per chunk).
  * Tapping such a paragraph (or its badge) opens a drawer docked under the text as a split
    view, so the text stays scrollable. Tapping another paragraph re-syncs it; tapping the
    selected paragraph again closes it. Paragraphs without links do nothing while it is closed.
  * Built for passages with 40–100+ commentaries: one collapsible card per commentator book,
    ordered by `shared/commentaryRank.js` — ⭐ favorites first (pinned with the card's star,
    persisted, keyed by commentator so a ⭐ on רש"י holds in every book), then the base text (from
    inside a commentary), then the corpus' canonical core list (תנ"ך: אונקלוס, תרגום יונתן, רש"י,
    רמב"ן, אבן עזרא, …; בבלי: רש"י, תוספות, …; משנה, ירושלמי, משנה תורה, שולחן ערוך, טור), then by
    Otzaria era folder (תרגומים → ראשונים → אחרונים → מחברי זמננו) and alphabetically. Each card shows
    a tier badge (עיקריים / תרגומים / ראשונים / אחרונים / נוספים / מקור) and canonical spelling
    (Otzaria's `רשי`, `מלבים` → רש"י, מלבי"ם).
  * Only favorites + the top 3 open by default; the rest are one-line headers. Cards you open or
    close keep that state as the drawer moves between verses.
  * A commentator dropdown in the title bar shows the active filter (**הכל ▾**, **רש"י ▾**,
    **רש"י +2 ▾**). It opens a scrollable list: **הכל** first, then every commentator of the paragraph
    in priority order. Tap a commentator's **name** to show only it (the list closes); tap the
    **checkbox** on its right to add or remove it from the selection (the list stays open, so you
    can check several; unchecking the last one returns to **הכל**). Tap outside, the button again,
    or Back to close it. The selection stays while you move between verses of the same book.
  * A tools row (from 4 commentators), folded away by default so the commentaries start right
    under the title bar; the sliders button in the title bar unfolds it, and carries a dot while a
    name filter is active. It holds a **חפש פרשן…** filter that understands Torah abbreviations
    (`מ"ב`, `אב"ע`, `תוס'`, `רש`) and **סגור הכל / פתח הכל** (also shown when the paragraph has quoting commentary). The
    button reads the cards as shown: **סגור הכל** while any card is open (the usual state when the drawer opens),
    **פתח הכל** once every card is folded (`commentaryRank.bulkToggleState`).
  * Text-first cards: the header is one calm row (fold chevron + commentator name at the start, ⭐ at
    the end), with no count badge and no boxed buttons. A direct commentary never repeats the passage
    being read (`פרק מה · פסוק כח`); the location is shown only where it adds information (quoting
    commentary, parallel works, cross-references).
  * **פתח בספר** is a long-press: long-press a commentary paragraph for the paragraph toolbar
    (**פתח בספר** / העתק / העתק עם מקור / בחירת טקסט, ✕ to cancel). It opens exactly the pressed
    paragraph (also when a commentator has several notes on the segment) in a tab; a tap or a scroll
    never navigates, screen readers get it as the `open-in-book` accessibility action, and Back
    (or the `↩` pill) returns to the reading line.
  * Drag the grabber to resize (or tap it to toggle short/tall; the size persists). Use → / ←
    to step to the previous or next paragraph with commentaries (the text scrolls along). The
    drawer always follows the reading line while you scroll the text.
  * Links work in both directions: open a commentary and its drawer shows the source line.
  * It uses the active theme (Light / Sepia / Dark), font, size, line height and niqqud
    setting.

* **Parshiot & aliyot** (`shared/torahParshiot.js`): Otzaria's Chumash files have only `פרק`
  headings, so the 54 parshiot with their aliyot (ראשון … שביעי, מפטיר) are a static dataset
  (Hebrew chapter / verse numbering, cross-checked against hebcal's aliyot and Sedra list and the
  real text in the self-test).
  * In בראשית … דברים the reader draws subtle centered dividers above the verse each parsha
    (**פרשת וישלח**) and aliyah (**שני** … **מפטיר**) starts at. They are decoration only: stored
    lines, line indices and commentary links are unchanged.
  * The TOC drawer of a Chumash book has a **פרקים | פרשות** switch (remembered). In פרשות mode the
    right column lists the book's parshiot and the selected parsha opens its aliyot to the left
    (with their verse, e.g. `לב, יד`). It opens on the parsha / aliyah you are reading, and a tap
    jumps to the exact verse.
* **לימוד יומי** (`shared/dailyLearning.js`, `src/services/dailyLearningNav.ts`): today's Hebrew
  date (`י"ג בכסלו תשפ"ז`) and study cycles, computed on the device with `@hebcal/core` /
  `@hebcal/learning` (no network):
  פרשת השבוע with today's aliyah (Sunday = ראשון … Shabbat = שביעי and the whole parsha; doubled
  weeks give both parshiot; Sukkot week = וזאת הברכה), דף היומי (Shekalim -> the Yerushalmi halacha),
  משנה יומית, and רמב"ם יומי in the 1-chapter and 3-chapter tracks. A **ארץ ישראל / חו"ל** switch
  (default ארץ ישראל, persisted) picks the parsha schedule.
  * Every item maps to the real Otzaria book (`תנך/תורה/בראשית`, `תלמוד בבלי/סדר קדשים/ערכין`,
    `משנה/סדר טהרות/משנה נגעים`, `הלכה/משנה תורה/ספר קדושה/משנה תורה, הלכות מאכלות אסורות`, …) and
    is resolved to its line (chapter / verse, daf, mishnah, perek) through the TOC headings. A book
    missing from the library (the sample has no Mishnah or Rambam) is shown greyed out as
    "לא נמצא בספרייה".
  * One tap opens it from the collapsible **לימוד יומי** card on the Library screen. (The reader's
    TOC drawer stays focused on the current book: פרקים / פרשות only.)

## Quick start

Requires **Node ≥ 22.13** (the DB build script uses the built-in `node:sqlite`).

```bash
npm install
npm run db:sample      # raw_library/sample -> assets/db/library.db (tests + web preview)
npm test               # pipeline, Quick Jump, reader, FTS5 Simple / Advanced search, dual-DB & release self-test
npm start              # Expo dev server (also auto-builds the sample DB if missing)
```

`npm run android` builds a native dev build (`expo run:android`, needs the Android SDK).
To build an installable APK, see [Building the Android APK](#building-the-android-apk).
The app uses `expo-updates` for the first-launch RTL reload, so run it as a dev build
rather than in Expo Go. `npm run web` gives a quick browser preview of the UI;
with it running, `npm run e2e:search`, `npm run e2e:commentary` and `npm run e2e:library`
drive the Search screen, the commentary drawer and the Library Manager end to end with
Playwright (needs `playwright` + Chromium available). The web preview has no file system, so
it shows the sample library as the core library and disables download / import.

## Library sources

| Folder | Tracked in git | Build command |
| --- | --- | --- |
| `raw_library/sample/` (+ legacy fixture `raw_links/sample/`) | yes | `npm run db:sample` |
| `raw_library/full/` | no (put the full Otzaria library here) | `npm run db:full` |

Layout: `raw_library/<source>/<Category>/<SubCategory>/<Book>.txt`. Headings use
`<h1>` (title) … `<h6>`; every other non-empty line is a paragraph. Optional:

* `raw_library/aliases.json`: extra shorthand per book, e.g. `{ "שולחן ערוך אורח חיים": ["שו\"ע או\"ח"] }`
* `<folder>/order.json`: explicit display order of that folder's entries (well-known
  Tanach/Shas/Shulchan Aruch orders are built in)
* **Excluded folders** (`config/excluded_folders.txt`, `--excluded-folders=<file|none>`): one folder name per line; a folder
  with one of those names, at any depth of the path, case-insensitive, is never walked, indexed or linked
  (`shared/excludedFolders.js`, `scopedFs`). Logged per name (`excluded folders:` … `N folder(s) / M book(s)`), kept in meta
  `excluded_folders` / `excluded_books`. Edit the file to add or remove a folder: no code change.
* **Extra books** (`--extra-books=auto|none|<dir>`, default `auto`): Otzaria's `extraBooks/אוצריא/<category>/...`
  (Sivan22/otzaria-library: Peninei Halacha, Steinsaltz, Mishnat Eretz Israel, Rav Kook, ...; fetched by the cloud
  build only when `include_extrabooks` is ticked) is walked as an OVERLAY of the books folder: its books land in the SAME
  categories (no `extraBooks` level), appended after the main books (main book / category ids unchanged); a relative
  path the main tree already holds is skipped (the main copy wins, logged); the scope filter applies to it too; its
  line-exact links are in the main `links/` folder. Logged as `extra books:`, counted in meta `extra_books`
  (`shared/libraryScope.js` `findExtraBooksRoots` / `mergeExtraTrees`). The sample ships one real extra book
  (`raw_library/sample/extraBooks/אוצריא/מחשבת ישראל/מחברי זמננו/כתבי הרב קוק/אורות התשובה.txt`, public domain).
* Commentary blocks need **no link files**: they come from each book's folder path + file name
  (`shared/pairing.js`) and its headings (`book_units` -> `ref_links`, see below). **Line-exact links**
  come from link files: Otzaria's `links/<Book>_links.json` (`line_index_1`, `heRef_2`, `path_2`,
  `line_index_2`, `Conection Type`), or CSV/JSON with `source_book,source_line,target_book,target_line,link_type`.
  `--links=auto` (the default of `--scope` builds, i.e. the cloud library) uses the `links/` folder next to
  `אוצריא/` (written by `scripts/ci/fetch-library-sources.sh`); `--source=sample` uses `raw_links/sample/`; `--links=<dir>` / `--links=none`
  override. `indexer.indexLinks` keeps every connection type Otzaria uses (`shared/linkCategories.js`
  `KEPT_LINK_TYPES`, case-insensitive): the commentary family (`commentary`, `super_commentary`, `footnotes`,
  `parshanut`), `targum`, `quoting commentary`, the cross-references (`mesorat hashas`, `ein mishpat / ner mitsvah`,
  `related passage`, `quotation_auto`, `midrash`, `reference` ...) and untyped rows; an unknown type is skipped and
  logged. `--untyped-links=all|paired|none` (default `all`) decides what happens to the untyped rows; the cloud
  workflow passes `paired`: an untyped row is kept only between a commentary and its base book (the `ref_links`
  pairing; a corpus-wide commentary such as ילקוט שמעוני only with the base books of its scope). SefariaExport brings
  ~6.4M untyped auto-citations (~70% of all rows); `paired` keeps ~0.6M of them, so the library has ~3M links and the
  core download is ~130 MB instead of ~186 MB (log line `links: untyped rows:`). A pair typed both ways keeps its most direct type (commentary > targum > quoting > cross-reference >
  untyped). It checks that both books exist (`path_2` by its path), that both lines lie
  in `1..total_lines` and are paragraphs, that `heRef_2` names the target book, and deduplicates pairs. The build
  log prints `links:` summary lines (files, inserted per type, per family, skipped by type, dropped per validation
  reason, table size); the drawer shows exact links instead of a coarse block (Phase 1a).
  * **Cross-references by category**: the drawer decides by the LINKED BOOK, not by the row's type (the published
    library types most rows `commentary` or leaves them untyped, Midrash / Talmud / Chassidut books included). A
    commentary (aligned with the passage, a commentator title like `X על Y` / `תרגום`, or a book on an Otzaria
    commentary shelf: `תנך/ראשונים`, `הלכה/שולחן ערוך/מפרשים`, `תלמוד בבלי/אחרונים` ...) is a direct commentary when
    it is on the same work (the nosei kelim of שולחן ערוך / משנה תורה included) and quoting commentary when it is on
    another one; any other book is a cross-reference, shown after everything else in one folded section per
    Sefaria-style category taken from its top folder (תנ"ך, משנה, תוספתא, תלמוד, מדרש, הלכה, שו"ת, קבלה, חסידות,
    מחשבת ישראל, ספרי מוסר, סדר התפילה, מילונים וספרי יעץ, ספרים נוספים). The commentator dropdown lists
    the commentators first and, under a `לא מפרשים` divider, these books too, each tagged with its category. Works on existing cloud libraries; no rebuild.
  * **Quoting commentary (`פרשנות מצטטת`)**: a commentary on ANOTHER passage that cites the one being read
    (reading בראשית לט:ז, רש"י on לז:ב). Libraries built before the type was kept store such links as plain
    `commentary` (the published cloud release), so `shared/quotingCommentary.js` also detects them app-side from the
    linked commentary line's own `ref_links` unit (another base book, or a range on this book whose פרק / פסוק / דף /
    סימן / הלכה labels conflict with the passage; a chapter-level unit that holds the verse stays direct) or, without a
    unit, from its breadcrumb. The drawer ALWAYS shows them (there is no show / hide switch): their own cards, open by default
    (badged `פרשנות מצטטת`) under a `פרשנים מצטטים (N)` header after every direct commentary and before the parallel
    works, separated from the direct cards by a full-width divider rule (no rule when a paragraph has only quoting
    commentary: the header then sits at the top). No rebuild is needed.
  * Book names are matched after normalization (niqqud, `"`/`״`/`''`, final letters, `.txt`,
    `_links` and folders ignored, aliases accepted, leading `מסכת`/`ספר`/`תלמוד בבלי`
    dropped). A name only matches a longer title as whole words and only if that is unique,
    so `רש"י על ראש השנה` never falls back to `ראש השנה`.
  * Each link is stored once: Otzaria writes every link in both books' files, and the reverse
    copies are de-duplicated. Links to a line that is not a paragraph of its book are dropped.
  * The build prints a summary (`links: N file(s), parsed, stored, duplicates, missing lines`)
    and a **WARNING** listing unmatched book names with counts. The sample deliberately
    contains one: a תוספות cross-reference to `ברכות`, which is not in the sample library.

The sample library includes small commentary books with links: רש"י and תוספות on
שבת ב (JSON, Otzaria format) and רש"י and אונקלוס on בראשית א (JSON and CSV), plus six more
heading-aligned commentaries on בראשית א in Otzaria's era folders (`תנך/מפרשים/ראשונים`: רמב"ן,
אבן עזרא, ספורנו, דעת זקנים; `תנך/מפרשים/אחרונים`: מלבים, גור אריה) that exercise the drawer's
priority ranking, accordion, filter and favorites. `raw_links/sample/תענית_links.json` holds two real
untyped Otzaria rows (תענית's maamadot Mishnah -> בראשית א:יד / א:כ): a cross-reference in the תלמוד /
תנ"ך sections of the drawer.

Every build writes `assets/db/library.db` + `assets/db/db-version.json`. They are used by
`npm test` and the web preview only; the APK does not contain them. `--release` also writes
the compressed release artifact (see [Publishing a library release](#publishing-a-library-release)).

## Quick Source Jump examples

`שבת ב.` · `שבת קנז ב` · `ר"ה טז:` · `מסכת ראש השנה ג` · `בראשית יב א` (verse) ·
`שוע אוח כה ה` · `רמבם שבת א א` (once those books are in the library)

Abbreviations, other spellings and structural words are understood (`shared/hebrewTorahDict.js`):
`שו"ע או"ח סי' שכח ד` · `שוע אוח 328 4` · `ב"ק דף ב ע"ב` · `רמב"ם הל' שבת פ"א` · `בר' א א` ·
`מ"ב` · `שלחן ערוך אורח חיים כה`. A fully resolved reference shows a **פתח: ספר — מיקום** card on top.
The search scope picker's book filter is abbreviation-aware too.

**Parshiot & aliyot** (`parseParshaQuery` in `shared/torahParshiot.js`): `וישלח` · `פרשת וישלח` ·
`לך לך` · `כי תצא` open the parsha at its first verse (ראשון); add an aliyah as a word, letter or
digit, optionally after `עליה` / `עלייה`: `וישלח שני` · `פרשת וישלח שלישי` · `וישלח ב` · `וישלח 2` ·
`נח שביעי` · `בראשית מפטיר` · `פרשת תצוה עלייה חמישית`. Spelling variants are accepted (`תצוה` /
`תצווה`, `פינחס` / `פנחס`, `שלח` / `שלח לך`, `אחרי` / `אחרי מות`, `כי תבא` / `כי תבוא`, a doubled
week's name opens its first parsha). The card reads `פרשת וישלח · שני (בראשית ל״ב:י״ד)`.
The five book names stay book references: `בראשית א` / `בראשית לב יד` open chapter / verse as
before, and a bare `בראשית` lists the book first with the parsha below it; `פרשת בראשית`,
`בראשית שני` or `בראשית מפטיר` open the parsha / aliyah.

## Reader display & library browser

- **Fast start & immediate taps:** the native splash goes as soon as the persisted settings are read
  (`shared/bootPlan.js`); a themed Home shell (`src/components/BootShell.tsx`) shows while the databases open
  (in parallel). Fonts load in the background (`useReaderFont` re-renders the reader surfaces), the cached cloud
  book index paints first and is refreshed from the network only once the screen is idle (an unchanged answer is
  not parsed again), search presets are classified once per catalog after the first paint, and the reader
  prefetches the open book's table of contents. Header buttons show a pressed state at once. Self-tested
  (section 27) and covered by the four e2e suites.
- **טעמים / ניקוד** pills in the reader toolbar (also in the `Aa` sheet), persisted as `showCantillation` /
  `showNikkud` (both on by default). Hiding טעמים strips U+0591–U+05AF only, so vowels, dagesh, shin/sin dots
  and maqaf stay. Hiding ניקוד strips the vowel points and the trope too. The same toggles apply to the
  commentary drawer and search snippets (`shared/hebrew.js applyVocalization`). Highlighting matches
  normalized words, so it is unaffected.
- **Library browser:** RTL cascading columns (`src/components/LibraryColumns.tsx`). Root folders sit in
  the rightmost column; each tap opens the folder's sub-folders and books in a new column to its left. The
  active path is highlighted in every column and shown as a tappable breadcrumb. Shows ~2 columns on
  phones and 3–4 on tablets, with independent vertical scrolling. The selected path is saved.
  One tree (no "base books / commentaries by book" switch): a book opens on tap; a book with commentaries
  has a **מפרשים (N)** pill under its title that lists all of them in the next column. The filter finds books
  and commentaries (`רש"י` lists every רש"י with its base book). Once every book is on the device, the
  download buttons disappear (Home toolbar and the manager; updates and removal stay).

## Tabs & table of contents

- **Tab bar:** two compact rows. Row 1 holds back, the RTL tab strip (title + current section, `×`) and
  the open-tabs counter. Row 2 holds תוכן, search, טעמים / ניקוד and `Aa`. The active tab is always scrolled
  into view. Long-press a tab to close it, close the others, or close the tabs to its left. Up to 40 tabs
  stay open; beyond that the least recently used one is dropped.
- **Tab switcher:** the counter opens a list of all tabs, most recently used first, with an instant filter
  that understands abbreviations and other spellings (`shared/tabs.js` → `hebrewTorahDict`). Each card shows
  the exact location and a folder badge. Header actions: close the other tabs, and close all (asks for a
  second tap to confirm).
- **TOC:** RTL cascading columns (`shared/tocColumns.js`). Top-level divisions are on the right; the
  selected one's sub-items open in a column to its left, and deeper levels add further columns. Tanach
  chapters without verse headings get a verse column built from their `(א)` lines. It opens synced to the
  reading position. A filter jumps by name, gematria, digits or chapter + verse (`כז טו`). On phones it is
  a slide-over drawer that closes after a jump; on screens ≥ 900 px it is docked beside the text.
  Columns fit their labels (`tocColumnWidth`: 108–220 px from the widest label and the `לתחילת …`
  header), and the drawer is the sum of the open columns (`tocPanelWidth`: at least 200 px, at most
  85% of a phone screen / 42% of a tablet screen, beyond which the columns scroll), so a one-level book
  gets one slim column and opening a verse column widens it only by that column. Labels are flush right
  with the `‹` sub-level arrow on the left.
- **Right alignment (forced RTL):** never write a raw `textAlign: 'right'` in `src/` (a self-test enforces
  it). React Native's native `<Text>` resolves `'right'` to the END edge in an RTL app, i.e. the LEFT on
  Android, so `<Text>` styles spread `alignRight` (`'left'` on native, `'right'` on web) from
  `src/lib/direction.ts`. `<TextInput>` is not mirrored on Android (`'right'` = Gravity.RIGHT), so inputs
  spread `inputAlignRight`. Centered messages, justified body text and the LTR URL input keep their own
  alignment.

## Commentaries: Otzaria reference alignment

Base books and their commentaries share parallel heading trees in Otzaria (פרק › פסוק, דף › עמוד,
סימן › סעיף). In the links phase (`shared/refAlign.js`, called from `shared/indexer.js indexRefLinks`):

- every heading becomes canonical unit labels, so each TOC node gets a reference path
  (`פרק א|פסוק א`, `דף ב|עמוד א` — `דף ב.` and `דף ב` › `עמוד א` are the same unit, `סימן שכח|סעיף ד`);
- commentaries are paired with their base book by `shared/pairing.js`, calibrated on the full library
  map (`otzaria_index_only.txt`: 7,674 books, 5,850 named `X על Y`). It pairs 99.7% of them, plus 197
  books named without `על`, in about 0.5 s:
  - bare names go to the right corpus (`תוספות על ברכות` → the Bavli);
  - explicit corpus prefixes are honoured (`ברטנורא על משנה ברכות`, `… על תלמוד ירושלמי, מסכת יומא`);
  - comma titles match (`… על משנה תורה, הלכות שבת`, `… על שולחן ערוך אורח חיים` → `שולחן ערוך, אורח חיים`);
  - commentaries on commentaries are followed through every ` על `
    (`הערות על חברותא על ברכות`, `קובץ על היד החזקה על משנה תורה, …`);
  - a commentary's `מפרשים` folder decides its base (`ריף/מפרשים/…/המאור הגדול על בבא קמא` → the Rif;
    `טור/מפרשים/בית יוסף` → `טור`);
  - `<series> <base>` titles without `על` pair by their suffix (`באר היטב אורח חיים`, `יכין ברכות`);
  - known standalone names pair directly (`משנה ברורה`, `מגן אברהם`, `בית שמואל`);
  - primary texts win over same-named commentaries (`אבן העוזר על זבים` → `משנה זבים`, not `יכין זבים`);
  - corpus-wide commentaries (`… על השס`, `… על התורה`, `… על סדר קדשים`) are aligned per top-level
    heading that names a base book (`מסכת ברכות`).
- every commentary unit with its own text (all its דיבורים המתחילים) is stored in `ref_links` with the
  base unit of the same path, as two line ranges. A base without verse headings gets the verse from
  `(א)` markers or one-verse-per-line. Leaves the base lacks (`סעיף קטן`) align at the siman.
  Verses never fall back to the whole chapter.

Halacha books in the real Otzaria sample (`otzaria_structure_sample.txt`: ערוך השולחן העתיד, חכמת אדם, הלכות
גדולות) mark seifim inline as `(א)`…`(כ)` under each `סימן` / `כלל`, so:

- a commentary whose דיבורים carry the same markers is split per seif (`סימן א|סעיף ב`), including the unmarked
  paragraphs that continue a seif; its text before the first marker links to the whole siman;
- a `סעיף` heading in a commentary is resolved to the base's inline `(ב)` line;
- unmarked paragraphs (ערוך השולחן) are never guessed to be seifim. Only Tanach verses fall back to
  one verse per line;
- commentaries on the Shulchan Aruch / Tur align at the siman: their `(א)` notes count seifim
  katanim, which is a different sequence from the base's seifim;
- TOC columns name inline units by context: סעיף in a סימן / כלל, פסוק in Tanach, משנה in Mishnah.

For each commentator the drawer shows the innermost unit covering the line: the seif's note, or the siman's
note when the seif has none. Lookups use covering `(book, partner, start, end)` indexes (schema v5;
`migrateSchema` replaces the v4 indexes), ~0.5 ms per line. The reader drawer shows
each commentator's **whole block** for the selected verse/amud, plus explicit Otzaria line links. Explicit
links that fall inside a block are merged into it and marked, never duplicated. **פתח בספר** (long-press a
paragraph) opens that paragraph in the commentary. From a commentary, the drawer shows the base text of its unit.
Schema v4; older read-only libraries keep working with line links only. Re-running the phase is idempotent.

Schema v6: every book's heading units are persisted in the books phase (`book_units`: `book_id`,
`ref_key`, `depth`, `start_line`, `end_line`, `own_end`, `heading_label`), in the same transaction as
the book. The links phase never loads the library's texts: it pairs commentaries on the metadata list
(id, title, aliases, folder) only, then aligns 20 commentaries per transaction from `book_units` (a few
base books cached), reading base text only when a verse / seif must be resolved inline. Its cursor
(`ingestion_state.links_done`) is committed with each batch, so a resume continues at the next batch.
Books indexed before v6 have no `book_units` rows and are aligned from `toc_nodes` (same result).

## Hebrew Torah linguistic engine (search)

`shared/hebrewTorahDict.js` is a zero-dependency module shared by search and Quick Jump. It works
at query time on the index's normalized form, so it needs no schema change or re-indexing:

- ~580 bidirectional abbreviation entries (books, Shulchan Aruch / Rambam sections, tractates,
  Tanach, midrash, sages, 300+ general phrases): `ב"ד` ↔ `בית דין`, `שו"ע` ↔ `שולחן ערוך`.
  `רמבם` / `רמב"ם` / `רמב״ם` resolve identically.
- Ktiv male/chaser variants (`שולחן` ↔ `שלחן`, `קידושין` ↔ `קדושין`, `תפילין` ↔ `תפלין`, `אלוקים` / `אלהים`).
- Proclitic prefixes (`ו ה ב כ ל מ ש`, `וב`, `וה`, `של`, `כש`…) and suffixes (FTS5 prefix queries `"שבת"*`).
  Words of 1–2 letters are never expanded.

## Simple vs Advanced Search

`shared/hebrewSearch.js` (pure JS, no schema change, no native module) builds one query plan for both
screens: `buildQuery(text)` (Simple Search, `SIMPLE_DEFAULTS`: literal) or
`buildQuery({ query, anyOf, exclude }, { ...ADVANCED_DEFAULTS, ... })`.

| Advanced Search control | Default | Meaning |
| --- | --- | --- |
| מילות החיפוש / ביטוי | — | main words; inline `א\|ב` (OR), `-מילה` (NOT), `מיל*` (prefix), `"ביטוי"` (exact, never expanded) |
| אחת מהמילים · או | — | at least one of these words (space / comma separated) |
| ללא המילים · שלילה | — | none of these words (FTS5 `NOT`, with the same morphology) |
| תחיליות וסופיות (`prefixesAndSuffixes`) | **on** | legal proclitics מש"ה וכל"ב + compounds (`וב`, `של`, `כש`, `ושב`… never `הב` / `בה`) and real suffixes (`ים ין ות י ו ה ך נו כם הם הן יו יה יהם`), feminine ה → ת construct (`תפילה` → `תפילת`, `לתפילתו`, `תפילות`; `מצוה` → `מצות`, `מצוות`, `מצותו`). Words of 1–2 letters are left alone. |
| כתיב מלא/חסר (`pleneDefective`) | off | curated pairs + medial-mater rules (`מצווה`/`מצוה`, `עניין`/`ענין`, `שולחן`/`שלחן`, `תפילה`/`תפלה`, `אלהים`/`אלוהים`); never an initial ו/י, a final letter, the final syllable (`שלום` ≠ `שלם`) or a 3-letter word (`שיר` ≠ `שר`/`שור`, `עיר` ≠ `ער`) |
| ראשי תיבות (`acronyms`) | off | bidirectional via `hebrewTorahDict.js` (`שו"ע` ↔ `שולחן ערוך`, `ק"ו` ↔ `קל וחומר`, `יו"ט` ↔ `יום טוב`) |
| עברית ↔ ארמית (`aramaicEquiv`) | off | curated Talmudic pairs (`מותר`↔`שרי`, `הלכה`↔`הלכתא`, `ספק`↔`ספיקא`, `אדם`↔`איניש`/`גברא`…), with the Aramaic ד-prefix |
| קרבת מילים | פסקה | `פסקה` (anywhere) · `ביטוי מדויק` (consecutive, in order) · `קרבה` 3 / 5 / 10 words (FTS5 `NEAR` semantics) + `שמור על סדר המילים` |
| סינון לפי מדור | הכל | `הספר הנוכחי`, `תנ"ך`, `משנה`, `בבלי`, `רמב"ם`, `שולחן ערוך`, `מפרשים` (`search.CORPORA`: Otzaria folder patterns on `category_path`, OR-ed) |

How a plan runs: its FTS5 expression is a candidate set (morphology uses bounded prefix queries,
≤ 220 terms per word / 640 per query); when needed, `hebrewSearch.evaluate()` decides each candidate
exactly from its `clean_text` tokens (inflections, proximity, word order, exclusions). Exact matches
(the typed words only) are always listed first, then the rows only a variant matches; paging uses a
`{ phase, afterId }` cursor. Result cards and the reader mark exact words and expanded variants alike
(`~תפילה` marks `לתפילתו`, `^שוע` marks `בשו"ע`).

## Library storage & updates

Nothing is bundled in the APK. On the device there are two SQLite databases in the app's
`FileSystem.documentDirectory + 'SQLite/'`:

| File | Contents | Where it comes from |
| --- | --- | --- |
| `core_library.db` | the main (Otzaria) library | downloaded from a GitHub Release, **or** built on the device from an Otzaria folder |
| `user_library.db` | personal books | imported on the device (`.txt` files or whole folders) |
| `local_library.db` | books downloaded on demand (one by one, by multi-select, or "download all") | one HTTP Range request per book from `books.pack` in the `library-latest` release |

* **One library in the UI.** `shared/sources.js` routes every per-book query (reader window,
  TOC, Quick Jump traversal, commentaries) to the database that owns the book, and merges
  library-wide ones (Quick Jump index, the tree, the search scope picker, full-text search with
  keyset paging across both databases). Personal books use ids above 1,000,000,000 for
  categories, books, TOC nodes and paragraphs, so ids never collide, and they all live under a
  "הספרים שלי" folder in the tree. (`ATTACH` + `UNION ALL` views were measured and rejected:
  SQLite materializes the whole `paragraphs` table when such a view is joined.)
* **Same indexer on the PC and the phone.** Parsing, `normalizeHebrew`, aliases, `extractRefKey`,
  link matching, batched paragraph + FTS inserts and link de-duplication live in
  `shared/indexer.js`. `scripts/build-db.js` and the on-device indexer
  (`src/services/localIndexer.ts`) both call it, so a book indexed on the phone behaves exactly
  like one from a release.
* **First launch** (no library on the device): no download wall. The Library screen shows the WHOLE
  cloud library tree (every book of `books-index.json`, ~6,100 books), installed books plain and the
  rest marked **☁ + size**; a tap on any book downloads it on the spot and opens it.
* **On-demand books** (`shared/bookPack.js`, `src/services/bookLibrary.ts`, `LibraryColumns.tsx`,
  `PickBar.tsx`) are the base infrastructure; there is no separate starter database. The "Build cloud
  library" workflow runs `scripts/build-book-pack.js --route-split` right after the ids are stabilized and
  publishes `books.pack` (every book = one independent gzip member of a JSON slice: text, TOC, `links`,
  `ref_links`) and `books-index.json` (per book: `appBookId`, title, category, role, `offset` / `length`,
  `sha256`, optional `filePath` / `totalLines`) next to the library packages.
  * *One tap*: the app downloads exactly that book's bytes (HTTP `Range`, `Content-Range` total checked
    against the index, SHA-256 per slice, retries with backoff, a corrupt slice is fetched again) and writes
    it in **one transaction** into `local_library.db` (same schema). Every book keeps its published
    `appBookId`, so tabs, history and links are identical whichever route brought it; `shared/sources.js`
    asks the local database first for the ids it holds. Reader, Commentary Drawer, TOC / parsha navigation,
    Quick Jump and search work exactly as on the full library.
  * *Everywhere a book is named*: the library tree, Quick Jump (`לא מותקן · הורד ופתח`), history, the daily
    study bar, and the commentary drawer (`זמינים להורדה`: one tap per commentary, or `הורד מפרשים עיקריים`).
  * *Multi-select*: `בחירת ספרים` ticks books or whole folders and a commentary level (ללא / עיקריים / הכל);
    `הורד הכל` downloads every missing book (or leaves a big gap to the all-in-one archive of the manager).
  * *By corpus* (settings → **הורדה לפי מאגרים**, also `מאגרים` in the tree toolbar and on the last onboarding
    screen): one list where every book belongs to exactly one corpus (תנ"ך, משנה, תוספתא, תלמוד בבלי, תלמוד ירושלמי,
    מדרש, הלכה with its works משנה תורה / שולחן ערוך / טור / שאר ספרי הלכה, שו"ת, קבלה, חסידות, ...), with a commentary
    level; each row shows what the device already holds, `מחק מהמכשיר` removes them.
  * *Full library later*: installing `core_library.db` / `extended_library.db` purges the local copies it
    covers (nothing else changes: tabs, history and settings stay). A new library version re-downloads only
    the books whose `sha256` changed (manager: **בדוק עדכוני ספרים** / **עדכן ספרים**). The index is cached on the
    device, so the whole tree shows offline. Self-tested (section 28) and in `e2e:library`.
* **ניהול ספרייה ועדכונים** (the **ניהול** button in the Library header):
  * *Core library*: installed version, build date, source, books / paragraphs / links / size.
    **בדוק עדכונים** reads the release manifest and shows whether a newer version exists;
    **הורד והתקן** downloads it with a live progress bar, checks the byte size and SHA-256
    (computed natively), stream-decompresses `.gz` / `.zip` in 1 MB chunks into
    `core_library.db.tmp`, opens it to check `meta.db_version` and the schema, then renames it
    over `core_library.db` (atomic) and reopens. Free space is checked first, the download can
    be cancelled, and `user_library.db` is never touched. The release URL is editable: a
    `manifest.json`, or a direct `.gz` / `.zip` / `.db` link (no SHA-256 check then). The
    default is `expo.extra.libraryManifestUrl` in `app.json`.
  * **בנה ספרייה מתיקיית אוצריא במכשיר**: pick the Otzaria folder (the one containing `אוצריא/`,
    or just a books folder; a `links/` folder is never read). The library is indexed into the staging file with live
    progress (file count + current book) and swapped in only when complete.
  * *Personal books*: **ייבוא קובץ ספר (.txt)** (one or more files) and **ייבוא תיקיית ספרים**
    (sub-folders become categories; `aliases.json` and `order.json` are honoured; commentaries
    are linked by path + headings). Re-importing the same file replaces it. Books or whole folders
    can be deleted (text, TOC, FTS rows and links are removed).
  * Jobs keep running if you leave the screen (a progress banner shows on the Library screen),
    and the device is kept awake (`expo-keep-awake`) while one runs.
  * **Android background execution.** Imports and builds run under a real foreground service
    (`modules/import-foreground-service`, `foregroundServiceType="dataSync"`, added to the manifest
    by `plugins/withImportForegroundService.js` with `FOREGROUND_SERVICE`,
    `FOREGROUND_SERVICE_DATA_SYNC`, `POST_NOTIFICATIONS`, `WAKE_LOCK`): an ongoing notification shows
    the phase and `מייבא ספרייה: 1,240 / 7,674` with a progress bar, and a partial WakeLock keeps the
    CPU running with the screen off, so leaving the app no longer pauses the import. Android 13+ is
    asked for the notification permission first (a refusal only hides the notification). The JS
    wrapper (`src/services/importForegroundService.ts`) is a no-op on web / iOS, where the app still
    pauses on background as before.
* **Resumable, crash-proof imports** (core builds and personal imports, built for 4GB+ Otzaria
  folders):
  * *Streaming phases* (`shared/pipeline.js`, schema v6): **scan** walks the folder breadth-first,
    one folder per transaction, persisting sub-folders and book files in the SQLite `import_queue`
    (no in-memory list of thousands of SAF URIs; non-text files are counted in `skipped_count` and
    never read); **books** takes the queue's next file in canonical order and writes it — lines,
    TOC, `book_units`, FTS rows, queue row `done`, checkpoint — in **one transaction per book**,
    then yields (15 ms) so the UI stays at 60fps; **links** and **finalize** as below. A kill at
    any statement resumes at the exact next folder / book / batch (self-tested by killing the
    import at every 9th SQL statement).
  * *Streamed books, no freezes* (`shared/bookStream.js`): on the device a book is never one
    string in memory. It is read in 64KB chunks through an expo-file-system `FileHandle` (also on
    SAF `content://` URIs), decoded incrementally (multi-byte characters split across chunks are
    handled), cut into lines and parsed line by line (`createBookParser`, the same parser behind
    `parseBook`), and its paragraphs are inserted 150 at a time; the book row, TOC, units and FTS
    rows (in 2,000-row statements) follow. The JS thread never runs more than a few milliseconds
    between native round trips, and memory per book is one chunk whatever its size (a 28MB test
    book: one 1.35s / 105MB block before, ≤ ~10ms slices now, measured on Node). A line over 4M
    characters fails that book instead of exhausting memory. Commentary pairing of the whole
    library (`pairCommentariesAsync`) yields every 150 books, and `ANALYZE` is bounded
    (`analysis_limit`). File names come from SAF URIs where they carry them, instead of one
    synchronous content-provider query per file.
  * *Crash-loop protection.* Before a book (or a links batch) starts, its key is committed as
    `inflight_key` with an attempt count. If the app dies on it (out of memory, a native fault,
    the OS), the next run retries it once — a links batch one job at a time, to isolate the
    faulty commentary — and if the app dies on it again it is skipped and logged ("הייבוא נעצר
    באמצע קובץ זה פעמיים…"). One bad file can never trap every later resume in a crash.
  * *Own write connection.* Personal imports write through a dedicated SQLite connection
    (`useNewConnection`, WAL, `busy_timeout`), so the reader keeps reading committed data instead
    of queueing behind import statements or running inside their open transaction.
  * *Foreground-service safety.* Android crashes an app whose started foreground service is
    stopped before it reached `startForeground()` (e.g. a one-file import that finishes in
    milliseconds). The module never calls `stopService()`: the service always reaches the
    foreground first and then honours a pending stop; a refused start (background start, missing
    permission) is caught, a stale stop never stops the next job, and after the Android 15
    `dataSync` time limit JS sees the service gone and pauses on background instead.
  * *Checkpoints.* Each target DB has an `ingestion_state` row (`source_uri`, `target_db`,
    `status` = `in_progress` / `paused` / `completed`, `phase` = scan / books / links / finalize,
    `processed_count` / `total_count`, `last_book_path`, `base_book_id`, `updated_at`) and an
    `ingestion_errors` log. They are written **in the same transaction** as the books they
    describe, so after a crash the checkpoint always matches what is on disk.
  * *Small commits.* On the device every book is its own transaction; every book is inserted with
    `books.is_complete = 0` and flipped to `1` only after its paragraphs, TOC, units and FTS rows
    are in. (The PC build and `indexBooks()` batch books and commit early once 20,000 paragraphs
    are pending.)
  * *Exact resume.* A queue row is marked `done` in the same transaction as its book, so a resumed
    import continues at the next pending row without re-reading anything finished. A finished
    scan, link or finalize phase is not repeated.
  * *Pause.* **השהה** in the progress card stops the job right after the current book commits
    (status `paused`). Where no foreground service is available (iOS / web), the app going to the
    background (`AppState`) pauses it the same way and it continues when the app is active again. If the OS
    killed the app instead, the next launch shows **המשך בנייה שנעצרה** / **המשך ייבוא שנעצר**
    (Library screen + manager) with `X / Y ספרים הושלמו` and **המשך** / **מחק ואפס**. If the
    folder permission did not survive the restart, you are asked to pick the same folder again.
    **ביטול** (after a confirmation) stops and discards the partial import.
  * *Error isolation.* Every book runs in a `SAVEPOINT`: a malformed or unreadable file is
    rolled back alone, logged (`ingestion_errors`, shown in the result card) and skipped.
    Hidden files, `__MACOSX`, `Thumbs.db`, Office lock files and every non-`.txt` file (pdf,
    jpg, epub, ...) are filtered by name before anything is read.
  * *Bounded memory.* A UI yield after every folder / book / link batch (a microtask hop in the
    background, where React Native pauses JS timers); import DBs use WAL with
    `synchronous = NORMAL`, `cache_size = -16000`, `temp_store = MEMORY`, a PASSIVE
    `wal_checkpoint` every 150 books and `TRUNCATE` between phases, so the WAL never grows unbounded. FTS rows are added per book and merged at the
    end with incremental FTS5 `merge` steps (each its own short transaction + WAL checkpoint)
    instead of one giant `optimize`.
  * The on-device core build lives in `SQLite/core_library.build.db` (kept across restarts) and
    is installed by renaming *that* file over `core_library.db` (same directory, an awaited
    `File.move()`, never a copy). The end of a build (`shared/coreFinalize.js`) runs named
    sub-steps: the optional optimizations (`finalize:fts_optimize`, `finalize:analyze`,
    `finalize:pragma_optimize`, `finalize:drop_queue`, `finalize:journal_mode`) are non-fatal
    and there is no on-device `VACUUM`; then `finalize:write_meta` (checkpoint `completed` +
    `finalize_step = 'meta'`), a verified `wal_checkpoint(TRUNCATE)` (`finalize:checkpoint`),
    `finalize:close_build_db`, and the swap: readers drained and the core connection closed
    (`finalize:close_db`), the old `-wal` / `-shm` deleted (`finalize:remove_sidecars`),
    `finalize:swap_file`, `finalize:reopen_db`. Until the rename the build file is untouched,
    so a failure leaves a "השלמת בניית ספריית הליבה" card whose "המשך" retries only these
    seconds (no folder, no book read). Failures show `step · message [code]` with a
    "העתק פרטי שגיאה" button, on the failure card and (from `ingestion_state.last_error`) the
    resume card. A transient error opening `core_library.db` never deletes it.
* Tabs and search scopes pointing at books that disappeared (core replaced, book deleted) are
  closed or reset automatically.
* Upgrading from a pre-M5 build: the old copied `library.db` is adopted as `core_library.db`.

## About screen & library license

`src/app/about.tsx` (`אודות`, from the library manager) shows the app version, that the app is free forever and non-profit
(no ads, no promotion of profit-making ventures, no donation links), the credit for the books (Otzaria's library, with the
Otzaria team's approval, link to https://www.otzaria.org; some Otzaria collections are left out at their owners' request; texts
from other sources keep their own terms), privacy and a short disclaimer. `shared/about.js` holds the URLs and the source
repositories; the self-test keeps them equal to the workflow's `SOURCE_REPOS`.

## Cloud library (GitHub Actions, multi-part release)

No PC needed: the **Build cloud library** workflow (`.github/workflows/build-library.yml`, *Run workflow*) indexes
the Otzaria library on a GitHub runner, splits it into **two disjoint databases** and publishes both to the release `library-latest`
(`library-manifest.json` describes each package with its own multipart zip and SHA-256s). Sources (fixed, with the Otzaria
team's approval): **Otzaria/otzaria-library** (the per-source folders Otzaria ships, in the order of its own packaging,
`BOOK_ROOTS` of `manual_links_packaging.py`: a later folder replaces an earlier one's file at the same path) and
**Otzaria/SefariaExport** (the Sefaria books: Tanakh, Mishnah, Talmud, Rambam, Shulchan Aruch and their commentaries, converted
on the runner by Otzaria's own converter, `sefariaToOtzaria/סקריפטים/from_export`, Python 3.12). Inputs: `include_extrabooks`
(default **off**; any run that is not a manual dispatch counts as off: Sivan22/otzaria-library `extraBooks/` is then not
downloaded, not indexed, and the audit fails if one got in), `sefaria_tag` (empty = latest SefariaExport release), `delta_history`.
The folders of `config/excluded_folders.txt` never enter the library: the otzaria-library clone is blob-less and its sparse
checkout lists exactly the allowed files (an excluded folder's books are never downloaded), the merge and build-db skip them
again, and the **Audit sources** step (`scripts/ci/library-sources.js audit`) fails on any book from an excluded folder, a
book with no allowed source, or ExtraBooks without the box, and prints the books included / excluded per folder + whether
ExtraBooks were included (also in the run summary). The on-demand `books.pack` + `books-index.json` are built from the same database (see "On-demand books").

| Stage | Database | Contents |
| --- | --- | --- |
| **ספריית יסוד** (small, fast) | `core_library.db` | תנ"ך + רש"י, רמב"ן, אבן עזרא, אונקלוס, מצודות · משנה + ברטנורא · תלמוד בבלי + רש"י, תוספות · תלמוד ירושלמי · משנה תורה · שולחן ערוך (with the Rema) + משנה ברורה · the siddurim + ברכת המזון |
| **הרחבה לספרייה מלאה** (optional, anytime) | `extended_library.db` | every other book and commentator (zero overlap with core); ids shifted by `EXTENDED_ID_BASE` |

Each database has its own FTS5 index and meta (`part` = `core` / `extended`). The app queries them through one router
(`shared/sources.js`; no on-device merge): library tree, TOC, reader, commentary drawer (links live with their commentary book and
may cross databases), cross-references and full-text search combine both. The library manager offers, on a fresh install,
**ספריית יסוד** (core size) or **ספרייה מלאה** (combined size: core then extended in one flow, one progress bar; core is installed as
soon as it is downloaded, so a cancellation keeps it usable); with core installed one button **הרחב לספרייה מלאה** downloads ONLY the
extended size. Both stages use per-part and whole-zip SHA-256: on Android the streaming download (on-the-fly extraction, no archive on
disk, see "Streaming download" below), elsewhere the resumable, pausable background download. Older monolithic
`core_library.db` installs (and the classic build) keep working and are offered the two-stage update.

Pipeline (each step deletes its input first, so the runner never holds two multi-GB copies; 35 GB free are enforced):
`scripts/ci/fetch-library-sources.sh` (otzaria-library: blob-less clone + `library-sources.js plan` + exact sparse checkout;
SefariaExport: `release_metadata.json` + parts, SHA-256 checked, `tar --zstd`, the flattened `<book>/merged.json` moved back under
`Hebrew/`, `export.py` then `links.py`; ExtraBooks only with `INCLUDE_EXTRABOOKS=1`; `library-sources.js merge` writes `אוצריא/` +
`links/` (+ `extraBooks/אוצריא/`), renames Sefaria's `תלמוד/בבלי` / `תלמוד/ירושלמי` to `תלמוד בבלי` / `תלמוד ירושלמי` like every
other source, and the report `library-sources.json`; local inputs `OTZARIA_LIBRARY_URL` / `EXTRABOOKS_URL` / `SEFARIA_ARCHIVE_DIR` /
`SEFARIA_CONVERTED`) → `build-db.js --scope=… --links=auto --extra-books=auto|none --lean`
(fails with 0 `links` rows, and with 0 extra books while `include_extrabooks` is on) → source deleted → `library-sources.js audit` → `cloud-release.js validate` (`PRAGMA integrity_check`, books /
paragraphs / `paragraphs_fts` / `ref_links` non-empty) → `core_library.db.zip` (deflate) → DB deleted → 1.5 GB parts
`core_library.db.zip.part-01…` (under GitHub's 2 GB per-file limit) → zip deleted → `library-manifest.json`
(`sourceRepo, scope, version, builtAt, bookCount, paragraphCount, uncompressedDbBytes, totalZipBytes, fullZipSha256,
parts[{name,sizeBytes,sha256}]`) → release upload (old manifest removed first, new manifest last).

In the app: *ניהול ספרייה ועדכונים* → **הורד ספרייה מוכנה מהענן**. The card shows books, size, parts and build date, warns
when free storage is below zip + extracted DB + 500 MB (DB + 500 MB with the Android streaming download), and downloads the parts one by one
(`חלק 2 מתוך 3 · 1.4 GB / 3.2 GB · 44%`). On Android the transfer is an OS-managed WorkManager job
(`modules/cloud-download`): it keeps running with the screen off, the app in the background or closed, waits for the
network (`ממתין לחיבור לרשת…`) and continues every part from the exact byte already on disk (HTTP Range, redirects followed
so the Range header is never lost). **השהה** stops it with its progress saved; **המשך הורדה** on the card continues from
there, also after a restart or reboot. Every part's SHA-256 is verified before it counts; a fatal error shows a readable
reason plus a copyable diagnostic (HTTP status, bytes downloaded vs. expected, host). Parts are appended into one zip in 1 MB chunks (each deleted once appended), verified against
`fullZipSha256`, streamed into `core_library.db.tmp`, checked (`PRAGMA quick_check` + meta) and installed with the
awaited `File.move()` swap. Logic: `shared/cloudDownload.js` + `shared/multipart.js` (self-tested), UI `src/components/library/CloudLibraryCard.tsx`.

### Incremental (delta) updates

A new cloud version no longer means downloading the whole library again. Every build publishes, next to the full packages
(unchanged, always the fallback), **delta packages**: `<kind>_library.delta.<fromVersion>.db.zip.part-NN`, one per package
(core / extended) and per previous version (input `delta_history`, default 3; `0` = no deltas), listed in `manifest.deltas[]`
(`kind, fromVersion, toVersion, schemaVersion, baseFingerprint, targetFingerprint, changedBooks, removedBooks, targetDbBytes,
uncompressedDbBytes, totalZipBytes, fullZipSha256, parts`). Older apps ignore the field.

How it works (`shared/libraryDelta.js`, `scripts/library-delta.js`):

1. **Stable ids** (`library-delta.js stabilize`, right after indexing, before validation / book pack / split):
   the fresh build is rewritten so that every category keeps its id by path, every book by `file_path`, and every book's
   paragraph / TOC rows keep their id block (each block has ~12.5% slack; a book that outgrows it moves above the high-water
   mark; ids are never reused). The previous layout comes from the newest `library-snapshot-<version>.json.gz` on the release.
2. **Snapshot + deltas** (`library-delta.js release`, after the split): per package a content hash of every book (book row,
   paragraphs, TOC, owned links / ref_links) + the package **fingerprint** -> `library-snapshot-<version>.json.gz`; against each
   previous snapshot a delta = a small SQLite database (`delta_info`, target `meta` + `categories`, `removed_books`, the rows of the
   changed / new books). A delta larger than 60% of its package (or whose zip is not smaller than the full zip) is not published.
3. **On the device** (`src/services/cloudLibrary.ts`): when a delta goes from the installed version / part / schema to the cloud
   version, the card shows `עדכון חלקי: 12 MB במקום 1.4 GB` and the flow downloads the delta with the same engines (WorkManager /
   streaming, per-part + whole-zip SHA-256, pause / resume, one progress bar), copies the installed database to the staging name,
   ATTACHes the delta and applies it in ONE transaction (FTS rows removed / added through the content view), checking the **base
   fingerprint** before and the **target fingerprint** after (meta, categories and books in full + COUNT / SUM aggregates over covering
   indexes), then `PRAGMA quick_check` + the meta checks, and installs it with the unchanged swap. The active database is never written.
   **Any** failure (another base, a tampered delta, no space, an apply error) deletes the delta + the copy, records the delta as failed for
   this flow and downloads the full package instead; a cancel / pause is never a fallback.
4. **Tabs & history**: ids are stable, so tabs and history keep their books; a book that moved is followed by title + folder
   (`shared/tabRemap.js`, `shared/readingHistory.js`), and a tab of the expansion is parked while the expansion is being replaced and
   comes back once it is installed.

Publishing the next version with deltas: just run **Build cloud library** again (default `delta_history` = 3). The first run after this
feature has no snapshot yet, so it publishes full packages + the first snapshot; every later run publishes deltas from the last 3 versions.
Locally: `node scripts/library-delta.js stabilize --db=full.db --snapshots-dir=prev --layout-out=layout.json`, `split-library.js`,
`library-delta.js release --core=… --extended=… --layout=layout.json --snapshots-dir=prev --out-dir=delta --stats=deltas.json`,
`cloud-release.js manifest … --deltas=deltas.json`; check a delta with `library-delta.js apply --base=old.db --delta=x.delta.db --out=new.db`.

### Streaming download (Android)

On Android builds the download is **true streaming with on-the-fly decompression** (`modules/streaming-download`, a local
Expo module in Kotlin, autolinked from `modules/` by `expo prebuild`; nothing to configure in `build-android-apk.yml`):

```
part-01 ─┐                    (manual redirects, Range on every hop,     (zip: own forward-only reader,
part-02 ─┼─ ONE HTTP stream ── SHA-256 per part + whole zip on the fly) ── raw Inflater + CRC-32; gzip:
part-03 ─┘                                                                GZIPInputStream; .db: as is)
           ── 64 KB buffer ──> SQLite/core_library.db.tmp.tmp ── size + `SQLite format 3` header + fsync
           ── rename(2) ──> core_library.db.tmp ── PRAGMA quick_check + meta ── installCore() swap
```

- No archive, part or partial file is ever written: free space needed = the database + 500 MB (the card's warning uses
  this rule when the module is present). RAM is constant (one 64 KB buffer + the decoder window); bytes never reach JS.
- Runs on a native background thread inside the module's own **dataSync foreground service**
  (`StreamingDownloadService`, declared by `plugins/withStreamingDownload.js`: `FOREGROUND_SERVICE`,
  `FOREGROUND_SERVICE_DATA_SYNC`, `POST_NOTIFICATIONS`, `WAKE_LOCK`) with a partial WakeLock, so switching apps or
  turning the screen off does not freeze or kill it. Its low-priority ongoing notification (`מוריד ספרייה… 42%`,
  `חלק 2 מתוך 3 · 1.4 GB / 3.2 GB`, a **ביטול** action) is updated at most once a second and shows the whole flow's
  percentage; the service stops on completion, error or cancellation. Android 13+: the notification permission is
  asked once; refusing it only hides the notification. A refused foreground start (Android 12+ from the background) or
  the Android 15 dataSync time limit never crashes the app: the stream continues without the service.
- Progress events every ~200 ms (`bytesDownloaded`, `totalBytes`, `bytesWritten`) drive the job card's bar
  (`shared/streamingDownload.js` `streamProgress`).
- On launch (`LibraryProvider`) a sweep deletes orphaned streaming temp files (`*.db.tmp.tmp`) a hard OS kill left
  behind — never while a library job or a native stream runs (`activeDownloads()`), never a file touched in the last
  2 minutes, never a library or the staged `*.db.tmp` (`cleanupOrphanedStreamTemps`).
- A dropped connection continues **in place** with `Range: bytes=<offset>-` (the decoder keeps its state); backoff
  2 s ... 30 s, offline = `ממתין לחיבור לרשת…`. **ביטול** aborts the request and deletes the temp file.
- Every failure (bad SHA-256, corrupt archive, wrong size, not a SQLite file, HTTP error) deletes `<dest>.tmp` and leaves
  the installed library untouched; the error card carries the usual `CLOUD_DOWNLOAD_<CODE>` diagnostic.
- Trade-off: nothing is kept across a pause / app kill, so the job offers **ביטול** only; an interrupted package restarts
  (a package already installed stays installed). A paused parts download of the same release that is already on disk
  is finished by the resumable pipeline instead.
- Fallbacks: iOS, Expo Go / builds without the module and the browser keep the resumable parts pipeline above
  (`chooseCloudStrategy`); the single-file `manifest.json` download (advanced section) streams too
  (`coreLibrary.ts`, `chooseReleaseStrategy`), else download -> verify -> extract.
- Tests: `npm test` section 19 runs `streamToFile` (the JS reference of the native contract) against a local release
  server (302 -> CDN, drops, Range-less servers, corrupt parts, cancel, temp cleanup, atomic swap);
  `node scripts/verify-streaming-kotlin.js --kotlinc=… --json-jar=…` compiles the Kotlin classes with kotlinc and runs
  them through the same scenarios on the JVM (and type-checks the Expo bridge against stubs).

`paragraphs_fts` is already an FTS5 *external-content* table (`content='paragraphs_fts_source'`), so paragraph text is
stored once; `npm test` asserts it returns the same rows as a duplicated-content table at ~1/4 of the FTS storage.

## Publishing a library release

Build the full library on a PC (Node ≥ 22.13) and upload two files to a GitHub Release.

```bash
# 1. Put the Otzaria sources in place (once)
#   Windows (PowerShell):  Copy-Item -Recurse "C:\otzaria\אוצריא\*" raw_library\full\
#   macOS / Linux:         cp -R ~/otzaria/אוצריא/* raw_library/full/
#   (no links folder needed: commentaries are linked by folder path + headings)

# 2. Build the DB and the release artifact
npm run db:release      # -> assets/db/library.db, dist/core_library.db.gz, dist/manifest.json
# (npm run db:release:sample does the same for the sample library)
```

`dist/manifest.json` looks like this (sample library shown):

```json
{
  "format": 1,
  "version": "e9c3bccb1437",
  "schemaVersion": 2,
  "builtAt": "2026-11-22T12:07:35.643Z",
  "source": "sample",
  "books": 9, "categories": 6, "paragraphs": 9083, "links": 26, "tocNodes": 530,
  "file": "core_library.db.gz",
  "compression": "gzip",
  "size": 2059320,
  "sha256": "<sha-256 of the .gz>",
  "dbSize": 7327744,
  "dbSha256": "<sha-256 of the .db>"
}
```

```bash
# 3. Publish: create a release and attach BOTH files (GitHub CLI shown; the web UI works too)
gh release create library-$(node -p "require('./dist/manifest.json').version") \
  dist/core_library.db.gz dist/manifest.json \
  --title "Library $(node -p "require('./dist/manifest.json').version")" --notes "Otzaria core library"
```

The app's default URL is `https://github.com/<owner>/<repo>/releases/latest/download/manifest.json`
(set in `app.json` → `expo.extra.libraryManifestUrl`). `releases/latest/download/<name>` always
points at the newest non-prerelease release, so publishing a new release is all it takes; the
app resolves `file` relative to the manifest URL. To host the `.gz` elsewhere, pass
`--release-url=<absolute url>` to `build-db.js` (stored as `url` in the manifest).

* Read the build output: `links: … stored (…)` and `WARNING: N unmatched book name(s)` (add
  spellings to `raw_library/aliases.json`, `{ "שם בספרייה": ["שם בקובץ הקישורים"] }`, and
  rebuild, or ignore them; those links are skipped).
* GitHub limits release assets to 2 GB each. A `.zip` containing one `.db` file also works
  (the app takes the first `*.db` entry).
* The phone needs free space for the download plus the extracted DB (the downloaded file is
  deleted after extraction). The manager checks this before starting.
* To ship a smaller library, build from a subset: `raw_library/full` can hold any subset of
  Otzaria's folders, with or without their link files.

## Building the Android APK

The APK contains no library, so every profile builds the same lightweight app (no DB step):

| Command | Output |
| --- | --- |
| `npm run eas:preview` (EAS `preview` profile) | installable APK (internal distribution), built in the cloud |
| `npm run apk` | APK built locally with Gradle |
| `eas.json` → `production` | AAB for Google Play (the library is downloaded after install, so Play's size limit is not a concern) |

Settings (already configured):

* `app.json`: `android.package` `com.kerenzavit.app` (display name `קרן זוית`, scheme `kerenzavit`), `versionCode` (bump it for every
  release), `expo-sqlite` `enableFTS`, `minSdkVersion` 24, `expo-updates` for the first-launch
  RTL reload, `extra.libraryManifestUrl` (where **הורד** looks for a library).
* **Google Play device reach** (the `.aab`):
  * `minSdkVersion` **24** (Android 7.0): the floor of the installed React Native 0.88 (its version catalog and the
    ReactAndroid AARs declare minSdk 24, and so does Expo's autolinking default); a lower value fails the manifest merger.
  * **All four ABIs** `armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64`: `expo-build-properties` `android.buildArchs` (what
    React Native / Expo modules compile, `reactNativeArchitectures`) and `plugins/withAndroidAbiFilters.js`
    (`defaultConfig { ndk { abiFilters ... } }`, so prebuilt AAR libraries match), so 32-bit ARM phones and x86 tablets /
    Chromebooks are eligible. `build-android-aab.yml` fails a bundle that lacks any of them.
  * `plugins/withAndroidDeviceCompat.js`: `<supports-screens>` small / normal / large / xlarge + `anyDensity`,
    `android:largeHeap="true"` (low-RAM phones), every hardware `<uses-feature>` Play could infer (touchscreen,
    `screen.portrait` from the portrait activity, wifi, telephony, camera, location ...) declared `required="false"`, and
    `bundle { abi / density / language { enableSplit = true } }`: Play delivers each device only its own ABI, density
    and language, so the four ABIs cost a device nothing.
  * **No orientation lock in the manifest** (Android 16 ignores `android:screenOrientation` on large screens and Play
    flags it): `app.json` `orientation: "default"` + `plugins/withLargeScreenOrientation.js` (strips any
    `screenOrientation` from the manifest; `MainActivity` sets portrait at runtime, before `super.onCreate`, only on
    phones, smallest width < 600dp, and re-applies it in `onConfigurationChanged` for foldables; tablets rotate freely).
  * R8 + resource shrinking in release (`enableMinifyInReleaseBuilds`, `enableShrinkResourcesInReleaseBuilds`) with
    `extraProguardRules` keeping `expo.modules.sqlite.**`, the three local modules' packages and WorkManager worker
    constructors (JNI / reflection); the modules' notification icons are framework resources, so shrinking is safe.
* **Side-loaded APK stays arm64-v8a** (~35-40 MB instead of ~100 MB): `build-android-apk.yml` narrows the ABIs at build
  time (`KODESHREAD_ABIS=arm64-v8a` for prebuild + `-PreactNativeArchitectures=arm64-v8a` for Gradle) without touching
  `app.json`. Locally: `KODESHREAD_ABIS=arm64-v8a,x86_64 npx expo prebuild --platform android --clean` for an emulator
  build (EAS: set `KODESHREAD_ABIS` in the build profile's `env`).
* **App icon** (`scripts/render-icons.js`, dev-time only: Playwright Chromium + Pillow): an open book whose outer
  page corner is folded over (the "זוית"), parchment + gold on navy `#16263B`. SVG sources in `assets/icon-src/`
  (generated by the script: edit the script, then `node scripts/render-icons.js`; `--check` only verifies).
  Outputs: `icon.png` (1024, opaque), `play-store-icon-512.png` (Play Console), `adaptive-icon.png` /
  `adaptive-icon-monochrome.png` (transparent, inside the 66 % safe circle; Android 13+ themed icon),
  `splash-icon.png` (`expo-splash-screen` on the same navy), `favicon.png` (64, web).
* `metro.config.js`: `db` in `resolver.assetExts` (only the web preview imports the sample DB
  asset, via `src/db/webSeed.web.ts`; native bundles never reference it), `raw_library/` and
  `raw_links/` blocked from the bundler.

### Local Gradle build

Needs the Android SDK and JDK 17 (installing Android Studio provides both; set
`ANDROID_HOME`).

```bash
npm install
npm run apk
```

This runs `expo prebuild --platform android --clean` (generates `android/`, which is
git-ignored, so never edit it by hand) and `./gradlew assembleRelease`. The APK is at
`android/app/build/outputs/apk/release/app-release.apk`. Install it with
`adb install -r android/app/build/outputs/apk/release/app-release.apk` or copy it to the
phone. The generated project signs release builds with the debug keystore, which is fine for
side-loading; for a store release use EAS, which manages a real keystore.

### GitHub Actions build (no EAS queue)

`.github/workflows/build-android-apk.yml` builds the same APK on a GitHub runner (Node 22, Java 17,
Gradle cache; `npm ci` -> `npm run db:ensure` -> `expo prebuild` -> `assembleRelease`).

1. GitHub -> **Actions** -> **Build Android APK** -> **Run workflow**.
2. `publish_release` off (default): download `keren-zavit-<short-sha>.apk` from the run's **Artifacts**.
   On: the APK is also attached to the `app-latest` release (`keren-zavit-latest.apk` = stable link for the
   phone). That release is never marked "latest", so the library manifest URL is unaffected.

Signing: with no secrets the release APK is signed with the debug keystore (installs fine, but a later
build signed with a different key cannot upgrade it in place). For persistent upgrades add four repository
secrets (Settings -> Secrets and variables -> Actions): `ANDROID_KEYSTORE_BASE64` (`base64 -w0 my.keystore`),
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. The workflow then decodes the
keystore and `plugins/withAndroidReleaseSigning.js` signs `assembleRelease` with it (passwords are read from
the environment by Gradle, never written to disk). Keep the same keystore for every build.

### EAS build

```bash
npx eas-cli@latest login
npx eas-cli@latest build:configure      # first time only: links the project to your Expo account
npm run eas:preview                     # cloud build -> APK download link
```

After installing, open the app and choose **הורד ספרייה מוכנה מהענן** (after you have
published a library release) or import books from the device.
