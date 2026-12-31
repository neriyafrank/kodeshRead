# Project Specification: Mobile Torah & Text Library (Otzaria-Compatible)

> **Docs reminder:** `README.he.md` is the Hebrew README (language switchers at the top of both files). Keep it updated
> alongside `README.md` whenever a major feature, npm script, file path or build / release step changes.

## 1. Vision & Core Architecture
An ultra-fast, offline-first **Android** mobile application built with **Expo (React Native)** and **TypeScript**, inspired by **Bar-Ilan Responsa (פרויקט השו"ת)** and powered by **Otzaria (אוצריא)** structured text files.

> **Milestone 5 supersedes the bundling decision below:** the APK bundles no database. The app keeps
> `core_library.db` (downloaded from a GitHub Release manifest, or built on-device from an Otzaria folder)
> and `user_library.db` (personal imports, ids >= 1,000,000,000) in `documentDirectory + 'SQLite/'`, and
> queries both through `shared/sources.js`. Ingestion logic lives in `shared/indexer.js`, shared by
> `scripts/build-db.js` and `src/services/localIndexer.ts`. See section 5 and README "Library storage & updates".
>
> **Resumable ingestion (schema v3):** `books.is_complete` plus `ingestion_state` / `ingestion_errors`
> checkpoint tables (written in the same transaction as the books); per-book SAVEPOINT error isolation;
> pause on `AppState` background + auto-resume; `expo-keep-awake` during jobs; on-device core builds in
> `core_library.build.db` until complete. The Play bundle (`.aab`) targets all four ABIs (`armeabi-v7a` / `arm64-v8a` / `x86` /
> `x86_64`, `app.json` `buildArchs` + `plugins/withAndroidAbiFilters.js`); the side-loaded APK workflow narrows it to `arm64-v8a`
> (`KODESHREAD_ABIS` + `-PreactNativeArchitectures`). See "Google Play device reach".

> **Commentary reference alignment (schema v4):** `ref_links` (base/commentary line ranges + canonical
> `ref_key` like `פרק א|פסוק א`) is built in the links phase by `shared/refAlign.js` (`indexer.indexRefLinks`,
> idempotent per commentary book, pause-safe). `shared/commentary.js` merges it with `links`; the drawer shows
> whole commentary blocks per unit (schema v5: covering `(book, partner, start, end)` indexes). Commentary <->
> base pairing: `shared/pairing.js`, calibrated on the full library map `otzaria_index_only.txt` (regression-tested
> in `scripts/selftest.js`). Query-time Hebrew abbreviation/morphology engine: `shared/hebrewTorahDict.js`.

> **Commentary links Phase 1a (no schema change):** in `shared/commentary.js`, a commentary's exact `links` rows for the
> tapped line replace its COARSE `ref_links` block (base range with more than one body paragraph); a parent-level row
> (chapter intro / siman lead) of a commentary that also has finer rows under it is shown only on the parent's start line
> (no bleed onto sibling verses); coarse blocks carry `block.coarse` + `block.scope` (`ברמת הפרק` / `הסימן` / `העמוד` …,
> `scopeLabel`), blocks cut at `MAX_BLOCK_LINES` (400) carry `truncated` + `continueBookId` / `continueLine` (CommentaryPane:
> `commentary-scope` badge, `commentary-continue` "המשך בספר"). `fetchLinkCounts` counts every line a block is SHOWN on
> (`overlapRows` + `forEachVisible`, the same rule as `fetchUnitLinks`). Builds log one `alignment heuristics:` summary line
> (`refAlign.newAlignStats`: `שורה N` clamps, verses aligned by line position; `indexer.formatHeuristics`). The library
> workflow's sources are fixed (see "Library sources"). Self-tested (`links 1a:` checks), `e2e:commentary`.
>
> **Phase 1b (line-exact Otzaria links):** `scripts/ci/fetch-library-sources.sh` writes `links/` next to `אוצריא/` (see "Library
> sources"); `build-db.js --links=auto` (default for `--scope`) ingests it via `indexer.indexLinks`: every known Otzaria
> connection type (`linkCategories.KEPT_LINK_TYPES`, case-insensitive; untyped rows kept, except with `--untyped-links=paired` (the cloud workflow: only between a commentary and its base book, `indexer.untypedPairTester` over the `refLinkJobs` pairing, a corpus-wide commentary only with its scope's base books; SefariaExport's ~6.4M untyped auto-citations -> ~0.6M, core download ~186 -> ~130 MB) / `none`; unknown types skipped; a pair typed both ways keeps its most direct type, see "Cross-references by category"), both books must exist (`makeBookMatcher` resolves `path_2` by its
> longest path suffix first), lines inside `1..total_lines` and real paragraphs, `heRef_2` must share a significant word with the
> target (`heRefMatchesBook`), pairs deduplicated in canonical orientation. `formatLinkStats` + `linksTableBytes` (dbstat, after
> VACUUM) print the `links:` summary; the workflow fails on 0 rows; `split-library.js` checks core + extended links == full and both
> `idx_links_a/b`. The device never reads `links/`. Self-tested (`links 1b:`, `two-stage: line-exact links`).

> **Commentary drawer speed & book-scoped filter (no schema change):** `shared/commentary.js` issues a CONSTANT number of
> statements per paragraph (was one per explicit link + per block + per coarse check: ~220 on a busy verse of the full library):
> explicit-link rows + `ref_links` units of every holder at once, then batched `(VALUES ...)` lookups per owning database
> (`coarseRanges` = 2nd body paragraph via LIMIT 1 OFFSET 1, `blockRows`, `explicitLinkTexts` only for links outside a kept
> block), `coarseKinds` memoized per database: the heading facts of every coarse range of a paragraph in ONE `(VALUES ...)` statement per database (was one TOC query per coarse link: ~2,200 statements on a שו"ע או"ח seif of the full library; the memo holds 20,000 keys, so a busy paragraph never clears it mid-load). The `finer` test of `overlapRows` is two index seeks (same start + shorter end, or a later start inside the range) instead of a range walk (~230 ms -> ~14 ms per window on שו"ע או"ח). `refPartners` caches each partner's widest range (`span`, one covering-index pass per
> book) so `overlapRows` seeks `start BETWEEN from - span AND to` instead of walking every earlier unit; link counts read only
> covering-index columns (`lean`). `dedupeCommentaryGroups` normalizes text only for same-name groups. `opts.isStale()` ->
> `StaleLoadError` / `isStaleError` (rapid ‹ ›: abandoned loads stop at their next statement). `CommentaryPane`: live keys = shown
> paragraph + `prefetchLines` (BookReader's ‹ › neighbours, loaded in the background), per-library LRU `commentaryCache`, memoized
> entry HTML. Commentator selection is book-scoped (`commentaryStore.selectionBookId`, `commentaryRank.scopeSelection`): on another
> book only the keys present on its first shown paragraph are kept (none = הכל, never a stale empty state); in the same book the
> filter stays and the empty state offers `הצג את כל המפרשים לפסקה זו` (`commentary-show-all-here`, one paragraph, `commentary-override-note`)
> + `בטל את הסינון`. A covered reader ignores `onScroll` and restores its reading line on refocus (web resets hidden scroll offsets).
> Benchmark: `npm run perf:commentary` (`scripts/perf-commentary.js` + `scripts/perf/synthCommentary.js`, core + extended, ~88
> commentators / verse, 2.7M link rows; `--code=` / `--compare=` / `--explain`). Self-tested (`drawer perf:` vs the pre-optimization
> reference, `commentator filter:`), `e2e:commentary`.

> **Progressive commentary drawer (no schema change):** `shared/commentary.js` `fetchLinkedEntries` = `planLinkedEntries`
> (link rows, units, coarse checks, scope kinds; with `opts.meta` the linked books' titles; no paragraph text) + `loadPlanEntries(plan,
> bookIds)` (text of any subset; every rule works within one book, so any partition == one full load); `pendingGroups` = header-only
> groups (`pending: true`, merged by `groupLinkedEntries(entries, pending)`). `shared/commentaryLoad.js` `createCommentaryLoad` = the
> drawer's session: phase 1 = plan + text of the `prioritize(skeleton)` books only (`framePriority` in shared/commentaryLoad.js: the commentator
> selection, else the top `FIRST_FRAME_BOOKS` = 2 open cards; same-name duplicates too; parallels too when a parallel work is selected or
> the paragraph has nothing else), one snapshot; then `yieldFn` (next painted frame; e2e `__KODESHREAD_COMMENTARY_DELAY_MS__`), parallel
> works + the rest in `batchBooks` batches; `want(ids)` (commentator picked / card opened) reads at once; `isStale` PAUSES (plan + loaded kept,
> `start()` resumes); complete == mergeParallelGroups(groupLinkedEntries(full), parallelGroups(findParallels)). Sessions cached per
> library generation (`readerCaches.commentaryLoads`, `createCommentaryLoadCache`; a failed one is replaced). `CommentaryPane`: cards in a
> virtualized `FlatList` (`initialNumToRender` 4), pending cards show `commentary-card-loading` (never an empty state before `complete`),
> scopeSelection only once the selection's keys are known. No vocalization detection on the drawer path. Self-tested
> (`progressive drawer:`), `e2e:commentary` (first frame, dropdown entries over 8 -> 7 -> 8 commentators), `perf:commentary`
> (`first frame (progressive, cold)` rows). (The horizontal RTL chip bar is gone: see "Commentator dropdown" below.)
>
> **Background commentary preload:** sessions are built by `src/services/commentarySessions.ts` `commentarySession` (shared by the
> drawer and the reader); a session pauses unless some owner of the shared `commentaryLive` registry (`createLiveKeys`) wants its
> paragraph (drawer: shown + ‹ › neighbours; preloader: its targets), so a session started by one is resumed by the other, never left
> paused. `shared/commentaryPreload.js` `preloadTargets` = the linked paragraphs on screen in the reading direction, then AHEAD 3 past it,
> BEHIND 1 behind, at most 8; `createCommentaryPreloader` reads one target at a time after scroll idle (`BookReader` PRELOAD_IDLE_MS 350,
> first PRELOAD_START_MS 800 after the book opens, never during a jump settle), the nearest FULL_TARGETS 2 complete, the rest only their
> first frame (`start({ firstOnly: true })`); off while the drawer is open or the reader unfocused. e2e: `__KODESHREAD_COMMENTARY_PRELOAD__
> = false` disables it, `__KODESHREAD_COMMENTARY_PRELOAD_STATS__`. Self-tested (`commentary preload:`), `e2e:commentary` (`background preload`),
> `perf:commentary` (`preloaded paragraph` rows).
>
> **Commentator dropdown (replaces the chip strip and the `סנכרון` toggle, no schema change):** the drawer ALWAYS follows the reading
> line while the user scrolls (`BookReader` `followRef = drawer open`; the app's own scroll, a tapped paragraph revealed above the drawer,
> is skipped through `settleUntil`); `settingsStore.commentaryFollow` is gone. Sync trigger = `shared/readerSync.js` `syncRowIndex`: the
> synced row is the first non-heading row whose LAST text line is fully visible under the viewport's top edge, i.e.
> `viewTop <= rowTop + rowHeight - ROW_PADDING_Y (6) - lineHeight + SYNC_CLIP_EPSILON_PX (3)` with `lineHeight = textLineHeightPx(Aa font
> size, effective leading)` (the rows use the same function + padding); clipping that line hands over to the next paragraph, scrolling back
> restores it. `trackSync` runs on every scroll event from FlashList's measured layouts, records the synced line in a ref and calls
> `followReadingLine` only when it changes (silently during a jump's settle / a tap's reveal). Rows expose `aria-selected`. Self-tested
> (`auto-sync:`), `e2e:commentary` (edge set to half of verse ב's last line -> ג, back -> ב, 1-line ג -> ד). Where `סנכרון` was, the title bar has the trigger
> `CommentatorPicker.tsx` (`commentary-picker-trigger`): `הכל ▾` / `רש"י ▾` / `רש"י +2 ▾` (`commentaryRank.selectionLabel`: first selected
> name in rank order + the count of the others, the `+N` in an LTR isolate; names remembered at pick time in `commentaryStore.names` name a
> selection absent from the paragraph). It opens `Overlay.tsx` `Popover` (own Modal window: never clipped by the drawer on Android / web;
> measured with `measureInWindow`, right-aligned under the trigger, above it only with clearly more room; closed by Back / Escape, a tap
> outside, a second tap on the trigger) holding a vertical `FlatList`: `הכל` first (resets + closes), then every commentator in priority
> order (⭐), then, under the divider `ספרים מקושרים · לא מפרשים` (`commentary-picker-others`), the books that are NOT commentators (parallel
> works, then cross-references by category), each tagged (`⇄ מקביל` / `תלמוד` ...) and pickable like a commentator. A row = a 44x44 checkbox at the RIGHT (RTL start, `commentary-picker-check`: `nextSelection(...,
> 'toggle')`, from הכל it starts the set, unchecking the last one = הכל, the list stays open) + the name (`commentary-picker-name`:
> `'only'`, replaces the selection, closes). Selection = `commentaryStore.selection` (list, empty = הכל), book-scoped as before
> (`scopeSelection`; "הצג את כל המפרשים לפסקה זו" keeps the set). The sliders button now folds only the name filter / open-all row.
> Self-tested (`commentator dropdown:` checks), `e2e:commentary` (open / close, name = only, checkboxes additive with `רש"י +1 ▾`,
> unchecking the last = הכל, geometry + RTL checkboxes, sticky across verses), `e2e:reader`.

> **Streaming ingestion (schema v6):** `shared/pipeline.js` runs scan -> books -> links -> finalize. The scan
> persists folders/files breadth-first in the SQLite `import_queue` (one folder per transaction, non-text files
> counted in `skipped_count`, never read); books are written one per transaction (lines, TOC, FTS and the
> heading units in `book_units`) with the queue row marked done in the same transaction; the links phase pairs
> commentaries by folder path + title only (no external link files; `links/` is never read) and aligns them
> from `book_units`, 20 per transaction with a committed cursor. Android imports run under a foreground service
> (`modules/import-foreground-service` + `plugins/withImportForegroundService.js`, dataSync + WakeLock + progress
> notification; JS wrapper `src/services/importForegroundService.ts`, no-op on web). Kill/resume is self-tested
> at every 9th SQL statement in `scripts/selftest.js`.

> **Home screen (daily study + the whole library tree):** `shared/homeLayout.js` decides the layout: the `לימוד יומי` bar is ALWAYS shown,
> first, above the library tree (every state); the tree is ALWAYS the whole cloud library (see "On-demand books") with installed books plain and the
> rest marked `☁ <size>`; there is no separate starter section. `notice: 'index-error'` (no index, none cached: offline first launch) shows
> `index-error` + `index-retry`. A study item whose book is not on the device downloads it on tap when the cloud index has it
> (`dailyLearningNav.useDownloadLearningTarget`: download, re-resolve today's schedule, open the exact line), else prompts to open the library
> manager. The welcome card (`OnboardingCard`) is only for legacy (non on-demand) libraries. Self-tested (`home layout:`), `e2e:library`.
>
> **Daily-study location & reader margins:** ארץ ישראל / חו"ל is no longer a setting or a chip: `dailyLearning.detectIl()` reads the device
> time zone (`Asia/Jerusalem` = Israel, any other zone = Diaspora, unreadable = Israel; `globalThis.__KODESHREAD_TZ__` overrides it in e2e;
> `dailyLearningNav.deviceIsIsrael`). In `BookReader.tsx` the verse / seif / halacha margin letter lives in a gutter that runs from the
> screen edge to the text start (`EDGE_INSET`; the verse row spans the full width with a symmetric negative margin + a trailing spacer, so
> it needs no start/end margins), exactly one line high (`lineHeightPx`) with the letter centred both ways. The per-paragraph circular
> commentary-count badge is gone (tapping a linked paragraph still opens the drawer). Self-tested, `e2e:reader` / `e2e:library`.

> **Scan safety (Android SAF):** `shared/pipeline.js` `scanPhase` never scans a folder twice (canonical, decoded URI in a visited
> set seeded from `import_queue`), stops descending at depth 12 (`MAX_SCAN_DEPTH`), skips hidden (`.x`) / `Android` folders, and a
> name with a file extension is a FILE even when the provider reports a Directory (`indexer.looksLikeFileName`, URL-decoded; in
> `localIndexer.deviceFs.list`). More than 500 folders with 0 `.txt` files throws `NoBooksFoundError` (Hebrew message: pick the
> `אוצריא` folder; run marked `failed`, queue dropped, build file removed). `coreFinalize.coreBuildStart` decides what a core build does:
> a "resume" without a build file (pause / cancel during the scan) starts clean, finalize-only without one is a quiet no-op: the
> `קובץ הבנייה לא נמצא` error is gone. Self-tested (`scan safety:` checks).

> **Import stability:** books are streamed (`shared/bookStream.js`: 64KB `FileHandle` chunks -> incremental UTF-8
> -> lines -> `indexer.createBookParser`, 150-paragraph inserts, 2,000-row FTS statements), never held whole.
> `shared/pipeline.js` commits `ingestion_state.inflight_key/inflight_attempts` before each book / links batch and
> skips a unit the app died on twice (`CRASH_MESSAGE`). Pairing yields (`pairCommentariesAsync`). Personal imports
> use their own SQLite connection. The foreground service never `stopService()`s before `startForeground()`.
> Self-tested: streamed == whole-file builds, poison book / poison commentary, kill at every 9th statement.

> **End of a core build (finalize + swap):** `shared/coreFinalize.js` runs named sub-steps
> (`finalize:fts_optimize` ... `finalize:swap_file`, `finalize:reopen_db`); optimizations are non-fatal, no
> on-device VACUUM. `ingestion_state.finalize_step` ('index' / 'meta') + `last_error` make a failed finish retry
> only finalize (`localIndexer.finalizeCoreBuild`). The build installs by an awaited same-directory rename of
> `core_library.build.db` (`installCore(CORE_BUILD_DB)`), after draining readers, closing the core connection
> and deleting its `-wal` / `-shm`. Every `File.move()` must be awaited (async in expo-file-system 58).
> Failures carry `JobResult.diagnostic` (`ErrorDetails.tsx`, "העתק פרטי שגיאה").

> **Library handoff (core update / first full install):** every connection of the outgoing library (core, extended) is drained (`coreGate`), released (`shared/dbPragmas.js` `releaseForSwap` /
> `releaseConnection`: `PRAGMA mmap_size = 0`, `wal_checkpoint(TRUNCATE)` for a WAL database, explicit close; a core / extended close
> failure stops the swap before any file is touched; the on-demand local library is another file and stays open) BEFORE the swap
> (`LibraryContext.installCore`, then `purgeLocal` drops the local copies the new package covers). `coreFinalize.installFile` writes a `<to>.swap` marker, verifies the moved file's size,
> removes a truncated copy left by expo's copy fallback and keeps the validated staged file; `recoverInterruptedSwap` (run by
> `openCoreDatabase` / `openExtendedDatabase` first) finishes a swap that crashed or failed. `indexer.ensureReadIndexes` never runs
> `CREATE INDEX` on a database with more than `READ_INDEX_MAX_TOC_NODES` TOC nodes and never fails an open / migration; the downloaded
> core / extended DBs are opened read-only and never reach schema DDL. Self-tested (section 23 `library handoff:`).

> **Quoting commentary (`פרשנות מצטטת`, no schema change, no rebuild):** a commentary on ANOTHER passage that cites the one being
> read (reading בראשית לט:ז, רש"י on לז:ב). Builds keep Otzaria's `quoting commentary` rows typed as such; the published cloud DB
> only has them typed plain `commentary`, so `shared/quotingCommentary.js` `classifyLinkedRef` decides app-side (pure): the paragraph's
> own base text = never; explicit type = quoting; else the linked commentary line's innermost own `ref_links` unit per base book
> (`commentary.ownUnitsOf`: batched comm partners + one span-bounded seek per holder): a range on this book CONTAINING the line =
> direct (chapter-level `אונקלוס · פרק לט` with inline `(ז)`: the false-positive guard), else quoting only when its ref labels conflict
> (`labelsConflict`: פרק / פסוק / דף / עמוד / סימן / סעיף / הלכה ...; `שורה` and untyped labels never decide); a related book (this book's
> commentary / base) = quoting on a conflict; an unrelated base book = quoting (`otherBase`); no unit = the breadcrumb vs the passage,
> commentaries only. Links into a unit already shown for the paragraph skip the lookup (usually zero extra statements).
> `commentary.planLinkedEntries` (`classifyRefs`) marks refs `quoting` BEFORE the exact-link rule: a quoting link never replaces the
> commentator's coarse direct block. Entries: `link_type 'quoting'`, `quoting`, `quote { refKey, otherBase, location }`; groups keyed
> by `groupKey(bookId, quoting)` (own card next to the direct one, never deduplicated against it; `pendingGroups` too).
> `commentaryRank`: kind `quoting` / `isQuoting`, sort section direct (+ pinned parallels) -> quoting -> parallels (a ⭐ never lifts a
> quoting card), same commentator `key` (dropdown selection / ⭐ cover both), `expandKey` (`quoting:` prefix; every quoting card OPEN by default via `defaultExpandedKeys`, outside the top-3 rule),
> `pickerItems` (one dropdown row per commentator, `· מצטט` when quoting only), `kindCounts().quoting`.
> `CommentaryPane`: quoting cards are ALWAYS shown (the `showQuoting` switch / `commentary-quoting-toggle` / `commentary-quoting-show`
> and `withoutQuoting` are gone; `commentaryStore` v2 drops the stored flag): `quoting-section` = a full-width rule `quoting-divider`
> (only when direct cards precede it; quoting-only paragraph = header at the top) + header `פרשנים מצטטים (N)` after the direct cards,
> `quoting-group` cards with `quoting-badge` (`פרשנות מצטטת`) + `quoting-location` (`פרק לז · פסוק ב`, prefixed with the base book when
> `otherBase`), title `מפרשים (2) · מצטטים (1) · מקבילים (1)`; the sliders row (name filter + bulk toggle) is offered whenever quoting
> cards exist. Bulk toggle = `commentaryRank.bulkToggleState(visible, isOpen)` from the cards as rendered: any open -> `סגור הכל`,
> all folded -> `פתח הכל` (`commentary-toggle-all`, patch over direct + quoting keys). Self-tested (`quoting commentary:`, `commentary
> bulk toggle:`), `e2e:commentary` (sample בראשית לט:ז, stored as plain `commentary`).
>
> **Cross-references by category (`shared/linkCategories.js`, no schema change, no rebuild):** measured on Sivan22/otzaria-library
> `links/` (4.9M rows): `commentary` 3.72M, untyped 1.07M, `ein mishpat / ner mitsvah`, `mesorat hashas`, `targum`, `super_commentary`,
> `related passage`, `quotation_auto(_tanakh)`, `related`, `midrash`, `sifrei mitzvot`, `quotation`, `parshanut`, `dibur_hamatchil`,
> `reference`, `mishnah in talmud`, `footnotes`, `allusion` ...; no `quoting commentary` rows. The type is unreliable (Midrash / Talmud /
> Chassidut books are typed `commentary` or untyped), so the drawer decides by the LINKED BOOK: `commentary.classifyRefs` ->
> `quotingCommentary.classifyLinkedRef` rule 4: a commentary (`isCommentaryBook`: aligned `ref_links`, commentator title via
> `pairing.isCommentaryTitle` / `תרגום`, or an Otzaria commentary shelf = `bookRoles.commentaryContext(pairing.placeOf(path))`) on the
> same corpus (`corpusOf`: top folder; under `הלכה` the work: שולחן ערוך / משנה תורה / טור) = the existing direct / quoting rules (nosei
> kelim stay direct); on another corpus = quoting (`reason: 'corpus'`, unless aligned with this book); any other book = cross-reference
> (`reference: true`, a `targum`-typed row stays direct). Entries: `link_type 'reference'`, `reference { category, label }` (`categoryOf`:
> Sefaria-style `LINK_CATEGORIES` from the top folder, wrapper folders skipped: תנ"ך, משנה, תוספתא, תלמוד, מדרש, הלכה, שו"ת, קבלה,
> חסידות, מחשבת ישראל, ספרי מוסר, סדר התפילה, מילונים וספרי יעץ, ספרים נוספים); groups keyed `r:<bookId>` (`groupKey(bookId, quoting,
> reference)`), pending groups too; reference rows never replace a direct block (`isDirect`). `commentaryRank`: kind `reference` /
> `isReference`, sections direct -> quoting -> parallels -> references by `categoryOrder` (a ⭐ never lifts one; no ⭐ button),
> folded by default, `referenceSections`, `kindCounts().reference`; `pickerItems` = commentators first, then the flagged parallels / references (the
> dropdown shows with 2+ rows). `CommentaryPane`: `reference-section` (`<label> (N)`) before each category's first card,
> `reference-group` / `-header` / `-name` / `-entry` / `-open`, title `… · קישורים (N)`. Build (future libraries): `indexLinks` keeps
> every known type (`KEPT_LINK_TYPES`, families commentary / targum / quoting / reference, + untyped; unknown = skipped), a pair keeps
> its most direct type (`linkTypeRank`), log line `links: by family:` (~+8% link rows). Sample: `raw_links/sample/תענית_links.json`
> (real untyped rows). Self-tested (`link categories:`), `e2e:commentary` (בראשית א:יד -> `תלמוד (1)` תענית, reverse `תנ"ך (1)`).
>
> **Commentary drawer priority & accordion:** `shared/commentaryRank.js` orders linked commentaries
> (⭐ pins from `src/state/commentaryStore.ts` -> base text -> per-corpus canonical core lists -> Otzaria era
> folders תרגומים/ראשונים/אחרונים/מחברי זמננו -> alphabetical), assigns tier badges, picks the default-open
> cards (pins + top 3) and filters by name with Torah abbreviations. `CommentaryPane.tsx` renders collapsible
> cards with a commentator dropdown + a foldable filter row. The drawer shows NO עיקריים / נוספים
> distinction (uniform cards and dropdown rows, no tier badge, no primary-only view): canonical order is the only priority signal; only
> תרגומים / מקבילים / מקור are badged. The toolbar (sliders) button folds the
> name-filter / open-all row; commentators are picked in the title bar's dropdown (see "Commentator dropdown"), which has no category
> entries (no מפרשים / תרגומים / מקבילים): commentators, targumim and parallels are all plain rows in priority order.
>
> **Text-first commentary cards (no schema change):** `CommentaryPane.tsx` card header = one row: `ChevronIcon` (∨ open, rotated 90°
> = pointing along the RTL reading direction when folded, `commentary-chevron`) + bold name at the start, ⭐ (`commentary-pin`, hitSlop 10)
> at the end; the texts (name, role, scope, place) are spans of ONE `Text` line (`commentary-header-line`, `inlineParts`: one baseline =
> the same height whatever their font / size; ⭐ on the same `HEADER_LINE` line height); no shaded bar, no count badge, no boxed badges (role / scope names = quiet text: `commentary-tier`, `parallel-tier`,
> `quoting-badge`, `commentary-scope`). A DIRECT card never shows its own location (`commentary-block` is gone; the header's
> accessibilityLabel still reads it); `quoting-location` / `parallel-block` / `reference-block` stay; explicit-link entries name their
> place (`commentary-entry-location`) only when they come from different places. No header `פתח בספר ↗` (`commentary-open-block` /
> `-group`, `parallel-open`, `quoting-open`, `reference-open` are gone): a long-press on an entry opens the toolbar, whose `פתח בספר`
> (`copy-open-in-book`) opens THAT entry's book + line; entries also expose the `open-in-book` / `longpress` accessibility actions
> (`unstable_pressDelay` 120 = no pressed flash while scrolling). `המשך בספר ↗` (truncated block) stays. Self-tested (`text-first
> cards:`), `e2e:commentary`.
>
> **Long-press paragraph toolbar (reader + commentary drawer):** `CopyToolbar.tsx` (`useCopyMode`: idle -> actions -> select,
> `ParagraphToolbar`, `useCopyToast` = clipboard + `הועתק ללוח`) is used by `BookReader.tsx` and `CommentaryPane.tsx`. A long-press
> opens `העתק` / `העתק עם מקור` / `בחירת טקסט` (the drawer adds `פתח בספר` for that exact paragraph); a tap never opens it
> (the reader tap still opens the drawer). `בחירת טקסט`: native-selectable text, taps toggle paragraphs, a long-press selects the range
> from the last one, `סיום` leaves. The per-paragraph `↗` icons and the card-level `פתח בספר ↗` are gone (see "Text-first commentary cards"). Text/citation formatting:
> `shared/copyFormat.js` (`plainText`, `formatCopy`: `«text»\n— book, location`). Self-tested (`copy:` checks), `e2e:reader` / `e2e:commentary`.
>
> **Shulchan Aruch seif 1:** `refAlign.inlineUnits` (base side of `סימן X סעיף N` links) reads seif markers `(א)` / `[א]` /
> `סעיף א` / `א.` (`seifMarkerKey`), the text after a heading tag on the same line (`<h2>סימן א</h2>(א) ...`: kept in `clean_text`,
> read back by `indexer.indexRefLinks` via `headingLeadText`, shown by `commentary.fetchLinkedEntries` as the unit's first paragraph),
> and an unmarked first seif before `(ב)` = seif א. Seif 2+ are unchanged; separate-paragraph seif 1 works as before. Regression-tested in `scripts/selftest.js`.

> **Reading typography & themes:** `shared/typography.js` (font keys, vocalization-aware line height:
> slider = plain leading 1.55x, +0.2 niqqud / +0.3 te'amim; margin verse numbers via `splitVerseMarker`;
> persisted-settings migrate/sanitize, `APPEARANCE_VERSION` 3). Default reader font: bundled Taamey Frank CLM
> (`assets/fonts/`, GPOS mark/mkmk; `expo-font` plugin in `app.json` + `useFonts`), plus Frank Ruhl /
> David / Assistant / Heebo / `system` ("מערכת"). Themes בהיר / ספיה / כהה (Dark = charcoal `#212121`,
> text `#E8E6E3`, `selection` slate-indigo). Self-tested in `scripts/selftest.js`, e2e in `e2e:reader`.

> **Torah study (parshiot & daily learning):** `shared/torahParshiot.js` is the static dataset of the 54
> parshiot (7 aliyot + maftir, Hebrew chapter / verse numbering, cross-checked with hebcal) plus
> `chumashVerseLines()` (verse -> line from the `פרק` TOC + `(א)` markers). The reader draws centered
> parsha / aliyah dividers above the verse rows of a Chumash book (`BookReader.tsx`, outside the rows' press
> targets: no line index or link changes); the TOC drawer has a persisted `פרקים | פרשות` switch
> (`src/state/learningStore.ts`). `shared/dailyLearning.js` computes פרשת השבוע + today's aliyah, Daf Yomi,
> Mishna Yomit and Rambam 1 / 3 offline (deep imports of `@hebcal/core/dist/esm/sedra`,
> `@hebcal/learning/*Base`, `@hebcal/hdate`; ארץ ישראל default / חו"ל) and maps each onto a real Otzaria path,
> resolved via `quickJump.resolveInBook` (`src/services/dailyLearningNav.ts`; missing books = unavailable).
> UI: `src/components/learning/DailyLearning.tsx` (Library screen card only: the TOC drawer stays on the
> current book). e2e pins today with `globalThis.__KODESHREAD_TODAY__`. Quick Jump understands parshiot /
> aliyot (`torah.parseParshaQuery`, merged in `quickJump.resolveReference`; the 5 book names stay book
> references unless `פרשת` / an aliyah word / `מפטיר` is typed).

> **Simple vs Advanced Search:** `shared/hebrewSearch.js` builds every query plan (pure JS, over the existing
> `paragraphs_fts`, no schema change). Simple Search (`src/app/search.tsx`) is literal (`SIMPLE_DEFAULTS`:
> no expansion, no operators) with a "חיפוש מתקדם" button; Advanced Search (`src/app/advanced-search.tsx`)
> has ONE query input (inline `a|b`, `-word`, `word*`, `"exact"`; a `?` next to its label opens / dismisses the operators guide;
> header = ← + title only), toggles
> (`ADVANCED_DEFAULTS`: prefixesAndSuffixes on; pleneDefective, acronyms off; the Hebrew <-> Aramaic expansion and the old "any of" / "exclude" fields were removed), proximity
> (פסקה / ביטוי מדויק / קרבה 3·5·10 + order) and corpus chips (`search.CORPORA`). `shared/search.js`
> `searchPlan` / `countPlan` run plans: FTS5 candidates, `hebrewSearch.evaluate()` for exactness, exact
> matches first (`{ phase, afterId }` cursor); the no-FTS5 web fallback returns identical results.
> Highlight patterns `~x` / `^x` / `%x` go through `makeTermMatcher`. Self-tested in `scripts/selftest.js`
> (section 10), e2e in `e2e:search`.

> **Search progress UI:** `shared/searchLifecycle.js` (pure state machine: idle -> searching -> done | cancelled; every action
> carries a monotonic request id so stale / post-cancel results are ignored; Hebrew elapsed formatting with LTR-isolated numbers)
> drives `usePlanResults` (`src/components/search/`): loading state dispatched first, work starts after the next paint, an
> `AbortController` per run (`shared/search.js` `signal` / `onProgress`: real verify batch counts), first batch shown while
> the rest streams in (`streaming`, see "Progressive search" below). `SearchProgress.tsx` = native-driver sweep bar + banner (scope / stage, live timer and `ביטול`
> after 300 ms, `החיפוש בוטל` + `חפש שוב`) + `LoadingMoreFooter`, used by Simple and Advanced Search. e2e slows runs with
> `globalThis.__KODESHREAD_SEARCH_DELAY_MS__` / `__KODESHREAD_STREAM_DELAY_MS__` (older alias `__KODESHREAD_COUNT_DELAY_MS__`). Self-tested (section 13), e2e in `e2e:search`.

> **Progressive search, result groups, search -> reader jumps:** `shared/searchStream.js` `streamPlan` streams plan results
> (exact phase first; core -> extended -> user/local, each database's rows emitted before the next is queried; first batch 20,
> then 100; only the first `TEXT_ROWS` = 120 rows carry `display_text`, later rows come in batches of `LATE_BATCH` = 500 without it and
> `ResultCard` reads the text when the card is drawn (`shared/resultText.js` + `src/services/resultText.ts`: batched per frame, one
> `WHERE id IN (...)` per database, LRU of 600 texts per library generation): a 40,000-row search no longer reads and holds 40,000
> paragraphs (full library: ~4 s -> ~0.4 s for "שבת", ~+115 MB -> ~+16 MB); cap `STREAM_CAP` = `COUNT_CAP` = 40,000 (the group tracker in `useResultGroups` is incremental: O(batch) per batch), cursor continues in `searchPlan`) under a `createSearchSession` searchId + AbortController
> (a newer query / ביטול stops at the next batch, `lifecycleReducer` 'batch' / 'end' drop stale ids; `streaming` flag, "N+ · מחפש עוד…",
> dimmed sweep bar). `usePlanResults` runs only while its screen is focused (a covered copy never re-searches). `shared/resultGroups.js`
> + `ResultGroupsBar.tsx`: jump / filter pills with live counts above the results (whole library -> broad categories, משנה תורה preset ->
> Hilchot books, several presets -> presets, one preset / picked books -> books, folder -> sub-folders, one book -> top TOC level;
> append-only order, fixed 40px row). Reader jumps (`BookReader.tsx`): a request (fresh `nonce` per `openBook`) is consumed only by the
> FOCUSED reader once its window is loaded; search jumps (with terms) re-centre the window; in-window jumps are verified after layout;
> the saved position never overrides a jump. Searched words glow (`termGlow` palette, ~1.5 s hold + 1 s stepped fade) via `markTerms`,
> which wraps only a word's letters + niqqud / te'amim (`search.wordCoreSpan` / `highlightRanges`). Prefetch: `shared/prefetchCache.js`
> (bounded LRU 8 windows / 1.5M chars, sequential queue, `loadReaderWindow` 40 above / 80 below) + `src/services/searchPrefetch.ts`
> (per library generation; `useResultPrefetch` after the search settles, paused on fast scroll, cancelled by a new search / opening a
> book); `BookReader` hydrates its first render from `takePrefetched`. e2e hooks: `__KODESHREAD_STREAM_DELAY_MS__` /
> `__KODESHREAD_STREAM_BATCH__`, `__KODESHREAD_PREFETCH__`, `term-glow-<line>`, result card `id="result-<book>-<line>"`. Self-tested
> (section 18), `e2e:search` / `e2e:reader`.

> **Canonical library catalog & multi-select scope:** `shared/libraryCatalog.js` (pure JS, no schema change) is the
> single tree behind the Library screen (`LibraryColumns.tsx`, see "One Home tree" below) and the search Scope Picker (`ScopeSheet.tsx`, multi-select). `is_commentary` is derived: a book
> paired by `shared/pairing.js` (same pairing as the `ref_links` phase) with a base book is a commentary and is grouped
> under its root base book in `shared/commentaryRank.js` order (תרגומים / ראשונים / אחרונים together); corpus-wide or
> unpaired commentary-folder books go to "מפרשים כלליים". Base books use the traditional order (תנ"ך, משנה + תוספתא,
> Shas, ירושלמי, מדרש, הלכה with Rambam's 14 ספרים / ארבעה טורים / שו"ע, ...); empty sections are hidden. Built once per
> library generation (`src/db/useLibraryCatalog.ts`, async pairing). Search scope kind `books` (`booksScope`,
> `bookIdsCondition`) is one `book_id IN (...)` condition in FTS5 and the web fallback; chips: `ScopeChips.tsx`.
> Daf/amud spellings (`דף ב, א`, `דף ב - עמוד ב`, `ע"ב`, `דף ב עמוד א.`) normalize in `refAlign.unitLabels`.

> **Bavli paragraph-level commentary (`שורה N`):** in Otzaria's Bavli commentaries (רש"י, ...) the sub-headings
> `שורה א` / `שורה ה` / `שורה טו` (also `שורה א'`, `א:`, `12`, `פסקה ה`) under a daf / amud mean the **N-th body
> (non-heading) paragraph of that amud** in the base Gemara, not a visual line (`refAlign.paragraphNumber`, canonical
> gematria). `refAlign.alignUnits` links each `שורה N` block to that single base paragraph (`ref_links`, no schema change;
> N beyond the paragraph count clamps to the last paragraph), the amud's text before the first `שורה` to paragraph 1, and
> also splits plain-paragraph `שורה N` markers (stored as lines, not headings). A commentary without `שורה` headings keeps
> the amud-level link. Both directions are paragraph-exact (רש"י שורה ה <-> Gemara paragraph 5); the drawer shows only that
> block (heading rows are never entries; plain marker lines are filtered in `commentary.fetchLinkedEntries`), labelled
> "רש"י על שבת ‹ דף ב. ‹ שורה ה". The sample `רש"י על שבת` uses this format. Self-tested (gematria, fixtures, sample dibur
> hamatchil <-> Gemara paragraph) and in `e2e:commentary`.

> **Preset corpora (Simple + Advanced Search):** `shared/corpora.js` is the single source of truth for the presets
> (תנ"ך, משנה, בבלי, ירושלמי, משנה תורה, שולחן ערוך = base books only; מפרשים = commentaries). It never matches exact folder paths:
> a book qualifies when its corpus root (first folder after wrapper folders like `אוצריא/`) is recognised, its title is a canonical
> book of THAT corpus (`libraryCatalog.CANON`), and strict commentary exclusion passes (commentary / translation folders, "X על Y" /
> פירוש / תרגום titles, known commentators, the catalog's `isCommentary`). A selection resolves to a `books` scope
> (`corpusScope`, `scope.corpora` remembers the presets; name "בבבלי (37 ספרים)" feeds the progress banner) - the SQL folder-pattern
> scope is gone. UI: `CorpusPresets.tsx` (names only: no book counts on the pills; result counts live on `ResultGroupsBar`) + `src/db/useCorpora.ts`. Self-tested (section 15, incl. the real
> `otzaria_index_only.txt`: 39 / 63 / 37 / 39 / 83+ / 4 books), e2e in `e2e:search`.

> **Cloud library (multi-part release):** `.github/workflows/build-library.yml` (workflow_dispatch: `source_repo`,
> `library_scope` was removed: always `all`) builds `core_library.db` on a runner (`scripts/ci/fetch-library-sources.sh`,
> `build-db.js --scope --lean`, `scripts/cloud-release.js validate|manifest`), zips it, splits it into 1.5 GB
> `core_library.db.zip.part-NN` and publishes them with `library-manifest.json` to the `library-latest` release. The app
> side is `shared/multipart.js` (manifest validation, resumable part download, streaming assembly, extraction;
> pure, io-injected) + `src/services/cloudLibrary.ts` + `CloudLibraryCard.tsx`. `paragraphs_fts` was already an
> external-content table (no duplicated text). Scope filter: `shared/libraryScope.js`. Self-tested (section 12) and
> covered by `e2e:library` (mocked 2-chunk release over in-memory storage).

> **On-demand books (the ONLY base infrastructure; replaces `starter_library.db`, no schema change):** the library release also publishes
> `books.pack` (every book = one independent gzip member of a JSON slice) + `books-index.json` (per book: `appBookId`, title, category, role,
> `offset` / `length` in the pack, `sha256`, optional `filePath` / `totalLines`; plus `dbVersion`, `packBytes`, `extendedIdBase`), built by
> `scripts/build-book-pack.js --route-split` after `stabilize`. `shared/bookPack.js` (pure, io-injected) = index validation, `catalogDataFromIndex`
> (the WHOLE tree of ~6,100 books from the index alone), `planDownload` (coalesced Range requests: gap <= 128 KB, request <= 6 MB), `downloadSlices`
> (206 + `Content-Range` total must equal `packBytes` else `StaleIndexError`; status != 206 refused without reading the body; SHA-256 per slice, a corrupt slice
> is fetched again twice then fails ALONE; retries 1/2/4 s; cancel), `importBookSlice` (ONE transaction into `local_library.db`: book, categories, paragraphs +
> FTS, TOC, `links` / `ref_links`; importing again replaces the book, so updates never duplicate rows), `expandWithCommentaries` (none / main / all),
> `chooseDownloadAll` (slices when <= 150 MB are missing, else the all-in-one archive), `planUpdates` (only books whose `sha256` changed). Every book keeps its
> published `appBookId` (core as built, extended + 500,000,000), so tabs, history and links are identical whichever route brought a book. Router:
> `shared/sources.js` asks the `local` source FIRST for the ids it holds (`ids` set; no third id range), then the range sources; `LibraryContext` attaches it when
> `onDemand` (= no core, or a core built by the cloud workflow: `core.info.part != null`; older monolithic / on-device libraries keep the old behaviour and tree).
> Installing a full package (`installCore` / `installExtended`) purges the local copies it covers (`purgeCovered`), `removeCore` keeps the local books. Link rows
> follow the build's home rule (links with book_a, ref_links with the commentary) and rows to books that are not installed are KEPT: the commentary drawer
> (`shared/missingLinks.js` `findMissingPartners` + `MissingBooks.tsx`: `זמינים להורדה`, `הורד מפרשים עיקריים` = the top 3 by canonical rank) offers them.
> App: `src/state/bookLibraryStore.ts` (index, jobs, busy / failed), `src/services/bookIndexCache.ts` (the index is cached on the device: the tree shows offline),
> `src/services/bookLibrary.ts` (`useBookIndex`, `useBookDownloads`: `download` / `cancel` / `remove` / `update` / `outdated`, Range `fetch`, one request per
> book), `openBook.ts` (`useOpenBook`: installed opens, else download then open), `bookAvailability.ts`, `BookDownloadBanner.tsx` (global progress + ביטול),
> `LibraryColumns.tsx` (`☁ size` markers, tap = download + open, `בחירת ספרים` multi-select with `PickBar.tsx`: ticked books / folders + commentary level
> ללא / עיקריים / הכל, `הורד הכל`), Quick Jump `quick-jump-remote-<id>` cards (download, re-resolve the typed reference, open it), history entries of a book not
> on the device (download + open), the manager's `DownloadedBooksCard` (count, `בדוק עדכוני ספרים` / `עדכן ספרים` = fresh index then sha256, remove; index retry). `useLibraryCatalog` builds the tree from
> the index (`remote` option of `catalogCache`). The legacy `starter_library.db` is deleted on first launch (`removeLegacyStarterDatabase`). CI fails loudly when
> the book pack is missing. Self-tested (section 28 `on-demand:` in `scripts/selftest-ondemand.js`: row-for-row parity with the source, Range plan, network
> faults, corrupt slice, cancel + rollback, router ownership, partial downloads), `e2e:library` (mocked Range CDN: tree with `☁`, tap-download-open, drawer, multi-select).

> **Canonical book roles & parallel works:** `shared/bookRoles.js` classifies every book as base / parallel /
> commentary / targum (commentary only when explicitly matched by `shared/pairing.js`; series / owner pairs only in a
> commentary context; unpaired era-folder books stay standalone). `shared/parallelWorks.js` = allow-listed families linked
> bidirectionally at one level: turim (טור / שו"ע / לבוש / ערוך השולחן / שו"ע הרב by part + סימן, never סעיף; never
> קיצור שו"ע / חיי אדם / חכמת אדם / בן איש חי), shas (משנה / בבלי / ירושלמי / תוספתא / רי"ף / רא"ש by canonical tractate +
> perek; Bavli perakim cut at "הדרן עלך"; Megillah / Sanhedrin / Menachot / Tamid order divergences matched by perek name
> only), parasha (חומש / מדרש רבה / תנחומא / זוהר / ספר החינוך; never by mitzvah number). Resolved at query time from
> `toc_nodes` (`findParallels`, cached per router; no schema change, no rebuild). Drawer: `commentary.parallelGroups` /
> `mergeParallelGroups`, `commentaryRank` kinds (מפרשים / תרגומים / מקבילים pills, parallels last + folded),
> `CommentaryPane` `parallel-*` test ids. Library: `⇄ מקביל` tag, רי"ף / רא"ש sections, "ספרים מקבילים לטור ולשולחן
> ערוך". Audit: `node scripts/audit-parallels.js [--db=…]` (also in `build-library.yml`). Self-tested (section 16),
> e2e in `e2e:commentary` / `e2e:library` (sample `משנה שבת` excerpt).

> **Two-stage cloud library (core + extended):** `shared/coreLibrary.js` selects the foundational books (`selectCoreBooks`: Tanakh + רש"י /
> רמב"ן / אבן עזרא / אונקלוס / מצודות, Mishnah + ברטנורא, Bavli + רש"י / תוספות, Mishneh Torah, Shulchan Aruch + Rema + משנה ברורה);
> `scripts/split-library.js` (CI, after the full `all` build) writes two DISJOINT databases with their own FTS + meta (`part`): `core_library.db`
> (ids as built) and `extended_library.db` (every id shifted by `EXTENDED_ID_BASE` = 500,000,000; `ref_links` / `links` live with their commentary
> / first book and may point across). `shared/sources.js` routes by id range (core 0 / extended 5e8 / user 1e9; no ATTACH, no on-device merge);
> `loadCatalog` folds equal folder paths, `shared/commentary.js` consults every installed database for link rows and reads each linked block from
> the database owning it. One `library-manifest.json` (top level = core package, `extended` = the expansion, each with parts + SHA-256).
> `shared/libraryRelease.js`: `libraryState` (none / core / full / partial; a monolithic older install = full, `classical_full` = partial),
> `libraryAction` (choose: ספריית יסוד | ספרייה מלאה; expand: ONLY the extended size; update; current), `flowOf` / `runStagedFlow` (fresh full:
> core -> extended, core installed as soon as staged; update: stage both, then swap), one overall progress bar (`stageCloudLibrary` `window`).
> App: `LibraryContext` (`extended` source, `installExtended`, a new core drops a stale extended), `CloudLibraryCard.tsx`, `runCloudFlow`.
> `installedCloud` = `{ version, stage? }` (store v2 migrates older `{ edition, version }`). Self-tested (section 12 "two-stage"), `e2e:library`.

> **Cloud download engine (pause / resume / background):** `shared/cloudDownload.js` = the pure controller `downloadPackage`
> (states `idle` / `downloading` / `waiting_for_network` / `verifying` / `paused` / `completed` / `error`, strictly monotonic
> cumulative bytes, SHA-256 of every part before it counts (a corrupt part is re-fetched `verifyRetries` times, then
> `CLOUD_DOWNLOAD_CHECKSUM`), state persisted in `cloud-download.json` next to the parts: partials of another `fullZipSha256` are
> dropped) + the transfer-engine contract (`start` / `stop` / `poll`). Engines stream each part into `<part>.partial` with
> `Range: bytes=<size on disk>-`, follow redirects BY HAND so the Range header reaches the CDN hop, back off 2/4/8/16/30 s (budget
> of 8 attempts without a new byte, refilled by progress), treat offline as `waiting_for_network` (not an attempt), never delete
> bytes on a network error, and fail fatal answers (4xx, size mismatch, disk) with a `DownloadError` whose `.diagnostic` is
> `CLOUD_DOWNLOAD_<CODE> · part · HTTP n · bytes / expected · attempts · host · reason`. Engines: `createHttpEngine` (web preview,
> self-tests); Android = WorkManager (`modules/cloud-download`: `CloudDownloadWorker` long-running worker, dataSync foreground
> service + "השהה" notification action, CONNECTED constraint, unique work `kodeshread-cloud-download`, attach-don't-double;
> `plugins/withCloudDownload.js` merges `SystemForegroundService` `foregroundServiceType="dataSync"`; `androidx.work:work-runtime`
> in the module's build.gradle); iOS / Android without the module = expo-file-system `DownloadTask` (background session, resume
> data persisted on pause) - all in `src/services/backgroundDownload.ts`. Pause = job `pausable` ("השהה" -> `DownloadPausedError`
> -> paused result; the card's `cloud-pending` block offers "המשך הורדה" / "בטל הורדה"); cancel deletes the package's bytes;
> `CloudDownloadLifecycle` re-attaches on launch to a download that was running when the app died. The JS chunk-and-append loop
> (`downloadRangeChunks`, `.chunk` files) is gone (a legacy `.partial.id`-matched partial is adopted once). Assembly / extraction /
> install run under the job foreground service (`src/services/jobService.ts`). Self-tested (section 12, "cloud download:"), `e2e:library`
> (drop -> Range resume, pause, airplane mode, resume).

> **Streaming download (Android):** `modules/streaming-download` (local Expo module, Kotlin, autolinked: `expo-module.config.json`
> + `expo-module-gradle-plugin`) streams the library straight into the staging DB: HTTP source(s) (the cloud parts back to back as ONE
> stream; manual redirects, Range on every hop, in-place Range continuation after a drop, per-part + whole-zip SHA-256 on the fly) ->
> decoder (`ZipEntryInputStream`: own forward-only zip reader, raw Inflater + CRC-32, data descriptors / ZIP64; `GZIPInputStream`; none)
> -> `<dest>.tmp` (64 KB buffer, fsync) -> size + SQLite header checks -> `renameTo(dest)`; any failure / cancel deletes `<dest>.tmp`.
> Native thread inside the module's own dataSync foreground service (`StreamingDownloadService` + `plugins/withStreamingDownload.js`;
> WakeLock, low-priority `מוריד ספרייה… N%` notification with ביטול (`cancelledBy: 'notification'` = the app's ביטול), updated <= 1/s
> (`NotificationThrottle`), stopped when the last stream ends; same crash-safety rules as import-foreground-service; the stream is NOT
> wrapped in the job service). `onStreamProgress` events ~200 ms. Startup sweep (`cleanupOrphanedStreamTempsOnStartup`, LibraryProvider):
> orphaned `*.db.tmp.tmp` deleted only when no JS job and no native stream (`activeDownloads()`) runs and the file is >= 2 min old. `shared/streamingDownload.js` = spec builders (`specForCloudPackage`, `specForRelease`),
> `streamProgress` / `createProgressMapper` / `createThrottle`, `chooseCloudStrategy` / `chooseReleaseStrategy` (fallbacks: resumable parts
> pipeline on iOS / Expo Go / when resumable bytes of the release exist; browser preview unchanged), `streamErrorFrom` (DownloadError
> diagnostics) and `streamToFile`, the JS reference of the native contract. App: `src/services/streamingDownload.ts`, `cloudLibrary.ts`
> `streamPackage` (job `streaming`, not pausable: only ביטול; storage rule = DBs + 500 MB), `coreLibrary.ts` `streamAndStageCore`.
> A stream that fails on its DATA (`isStreamIntegrityError`: the decoded DB over / under its exact size = `size` of `database`, `format`,
> `checksum`; bytes damaged in transit trip the decoder before the part's SHA-256 is known) is not streamed again: `downloadPackageTo`
> records the package's `fullZipSha256` in the download state's `streamFailed` (kept across flows) and falls through, in the same flow, to
> the resumable parts pipeline (every part verified, a corrupt part re-fetched alone; `chooseCloudStrategy({ streamFailed })` = resumable),
> when zip + DB + margin fit. Self-tested (`streaming: a stream that failed on its DATA`).
> Self-tested (section 19 `streaming:`), Kotlin on the JVM via `scripts/verify-streaming-kotlin.js`, `e2e:library`.

> **Background library finalization (Android, no schema change):** a cloud download no longer stalls after its last byte. The whole flow
> (download -> SHA-256 -> unzip -> `PRAGMA quick_check` -> install / swap, every package) runs inside ONE **library session**
> (`shared/finalizeSession.js` = pure stage machine + Hebrew notification texts + install handoff; app wrapper `src/services/librarySession.ts`
> `withLibrarySession`, used by `libraryActions.downloadCloud` / `downloadCore`; native `LibrarySession.kt` + `StreamingDownloadService`
> `beginSession` / `updateSession` / `endSession` / `isSessionActive`): the dataSync foreground service is begun with the download tap (Android 12+
> refuses starting one from the background) and held across streams, native jobs and JS steps until JS ends it; the end posts
> `הספרייה הותקנה ומוכנה לשימוש` / `התקנת הספרייה נכשלה` (`CompletionNotification.showOutcome`, own ids) BEFORE the ongoing one goes, nothing on
> cancel / pause. Before: the stream's service stopped with the last byte, the JS quick_check / install / next stream ran with no service and the
> app freezer suspended them; `withJobService` started from the background was refused. Ongoing stages: `מוריד ספרייה… N%`, `מחבר את חלקי
> הספרייה…`, `פורס את הספרייה… N%`, `מאמת את תקינות הקובץ…`, `בודק את תקינות מסד הנתונים…`, `מתקין את הספרייה…`, `הספרייה מוכנה להתקנה`.
> Native finalize: stream specs take `file://` sources (`specForLocalParts`: the WorkManager parts -> per-part + whole-zip SHA-256 -> unzip, no
> assembled zip; `SourceInputStream.openLocal`, read errors = `disk`) and `validateSqlite` (`SqliteValidator` quick_check after the rename,
> phase `validating`, result `validated`; JS skips only its own quick_check when it passed). Handoff: a validated staging DB is recorded in
> `cloud-download.json` `staged[kind]` (`stagedRecord` / `isStagedReady`: release + version + exact size); `install` waits in
> `waitForInstallWindow` (`installDecision`: session service active or app `active`); launch keeps that file (`library.stagedDownloadPending` in
> `salvageOrRemoveStaging` / `openExtendedDatabase`) and `shouldAutoResumeCloudDownload` resumes it straight to the install. `onTimeout`
> (Android 15+) -> stopForeground + stopSelf + "פתחו את האפליקציה כדי להשלים". No new permission. Self-tested (`finalize session:`), Kotlin via
> `scripts/verify-streaming-kotlin.js` (local-part scenarios, session units), `e2e:library`.

> **Background-safe completion (JS timers are frozen in the background):** React Native drives `setTimeout` / `setInterval` / `requestAnimationFrame` from
> the Choreographer, which stops while the Activity is paused, foreground service or not. Any `await` on a timer on the completion path therefore
> hangs until the user returns: `coreFinalize.installFile`'s settle pause after `closeCore` (`finalize:close_db`) was exactly that, so the swap and
> `endSession` waited for the foreground. Rule: nothing between a native job's end and `endSession` may wait on a timer / frame. `shared/safeSleep.js`
> (`createSafeSleep`) + `src/lib/safeSleep.ts` = a wait done by a native thread (`StreamingDownload.sleep`, answered through the module promise);
> used by `library.swapFs.sleep` (swap settle + WAL checkpoint retries), `coreGate.drain`, the cloud poll (`stageCloudLibrary` `sleep` + `yieldFn`) and
> the WorkManager engine backoff. `setSessionStage(..., { force: true })` = the first JS step after a native job reaches the service at once.
> Native fallback `JsWatchdog.kt` (+ `StreamingDownloadService`): armed when the last native job of an open session ends (20 s; 10 min when the
> native quick_check did not pass and JS must run it), cancelled by any JS session call (`beginSession` / `updateSession` / `endSession`, a new
> stream); on expiry it marks the session `frozen` (`isSessionActive()` false, JS holds the install for the foreground), posts `הספרייה ירדה ומוכנה`
> / `פתחו את האפליקציה להשלמה` (`OutcomeText` "ready", own notification id, cleared by a later success), releases the WakeLock and stops the service;
> the staged database is untouched. Self-tested (`background completion:`, `finalize session: native frozen-JS watchdog`), Kotlin units.

> **Library cold start (< 500 ms target):** the Library screen no longer waits on pairing the whole library. `shared/libraryCatalog.js`
> splits `assembleCatalog` into analyse (`derive` / `buildTrees`) and `finish`, and `catalog.toSnapshot()` / `catalogFromSnapshot()` persist
> everything derived (compact JSON, ~0.7 MB for 7,700 books: restore ~12 ms vs ~800 ms desktop / seconds on Hermes). `shared/catalogCache.js`
> (`loadCatalogCached`, storage injected; app store `src/services/catalogCache.ts` = a file in the cache dir, none on web) keys the snapshot by
> `CATALOG_VERSION` (bump it when pairing / roles / placement / ranking change) + installed stages (`useLibraryCatalog.stagesOf`) + per-source
> aggregates (COUNT / MAX id; id / title checksums for the mutable user + local DBs), so core -> core + extended, imports, deletions and new
> builds are clean misses; damaged / foreign files are misses too. The write is deferred past the first paint (`src/lib/perf.ts` `runAfterRender`;
> RN 0.88 has no `InteractionManager`). `loadBookIndex(db, { lazyAliases: true })` loads only id / title / folder / lines before the first render;
> the Quick Jump alias index (`ensureAliases`, cooperative) is built after the first paint or on first `resolveReference`. `LibraryProvider` opens
> core / user / extended in parallel, read-only connections set `cache_size` + `temp_store`, `ensureSchema` skips migration DDL when
> `meta.script_version` is current. `[perf] library-open` / `library-load` (dbOpen, bookIndex, key, cacheRead, query, buildTree, total, cache,
> sinceStart) / `quickjump-aliases` are logged in dev builds and kept in `globalThis.__KODESHREAD_PERF__`. Self-tested (section 17 `cold start:`).

> **Tanach order, daily cards, manager layout:** `shared/commentaryRank.js` ranks Onkelos #1, Rashi #2 and puts תרגום יונתן LAST of all
> commentaries (`LATE_DISPLAY`; `CATALOG_VERSION` 2). Daily-learning cards are two lines (label + title; a missing book appends
> `· לא נמצא בספרייה` to the label). `library-manager.tsx` = one primary card (`CloudLibraryCard`: human-readable installed stage, book
> count, size, build date, the main download / expand / resume action, `בדוק עדכונים`) + a collapsed-by-default `מתקדם / ייבוא ידני`
> accordion (`advanced-toggle`: technical stats, `CloudPackageDetails`, custom URL + `הורד והתקן`, build from Otzaria folder, destructive remove).
>
> **Download by corpus (`הורדה לפי מאגרים`, on-demand libraries, no schema change):** `shared/corpusDownload.js` = ONE non-overlapping list
> (every cloud book in exactly one corpus, `leafOf(folder)`): each `linkCategories.LINK_CATEGORIES` top section is one corpus, except תלמוד =
> `bavli` | `yerushalmi` (top folder) and הלכה = a PARENT row over its works (`corpusOf`: `rambam` משנה תורה | `shulchan-aruch` | `tur` |
> `halacha-other` שאר ספרי הלכה; the selection is a set of leaves, `toggleSelection` / `checkState` on / some / off). No preset list next to the
> sections (it duplicated תנ"ך / בבלי vs תלמוד). Levels = the tree's ללא / עיקריים / הכל (`expandWithCommentaries`; `all` also brings the corpus's
> other books); `groupStatus` = installed / partial / none + missing bytes. `CorpusDownloadCard.tsx` (manager, after `CloudLibraryCard`):
> `corpus-level-*`, `corpus-row-<id>` checkboxes (works indented under הלכה) with `corpus-status-<id>`, `corpus-summary` (`נבחרו: <names>`),
> `corpus-download` (missing books only, one bulk job; confirm above `SLICES_MAX_BYTES`), `corpus-remove` (downloaded copies of the ticked corpora;
> `Library.localIds`), `corpus-clear`. Entry points: the tree
> toolbar `open-corpus-download` (`מאגרים`), onboarding screen 3 `onboarding-pick-corpora` (marks seen, Home + manager). Manager audit: the
> advanced URL defaults to the cloud `library-manifest.json` (`releases/latest` is the APK release: the old `manifest.json` default was a 404);
> `fetchReleaseInfo` returns a multi-part cloud manifest as `cloud` and `הורד והתקן מהכתובת` installs it through `downloadCloud` (checks the
> URL first when it was not checked); `remove-core` = `הסר את חבילת הספרייה` (on-demand books stay); the cloud card's `בדוק עדכונים` also
> refreshes the book index; onboarding screen 3 says so when books were already downloaded (`subtitleSome`). Self-tested (`on-demand: download
> by corpus`, incl. the partition of `otzaria_index_only.txt`), `e2e:library` (no duplicate rows, הלכה parent, status, בבלי download, remove,
> onboarding shortcut).

> **One Home tree & nothing-to-download state (no schema change):** the Home library has NO `ספרי בסיס` | `מפרשים לפי ספר` switch
> (`useLibraryUi.catalogMode` is gone, store v2 drops it; `catalogPath` keeps the same section ids). `libraryCatalog.homeSections` = the base
> sections + `מפרשים כלליים`; a book row opens the book on tap, and a book with commentaries has a `מפרשים (N)` pill on its own line under the
> title (`tree-comm-<id>`, `aria-expanded`) that opens the next column: `tree-open-base-<id>` + every commentary in rank order
> (`tree-commentary-<id>`). `libraryCatalog.filterHome` = the live filter: matching books (tree order), then the commentaries of every base book
> whose title or commentator name matches (`רש"י` -> each רש"י under its base book); a result's pill leaves the filter for the tree at that book.
> Every book on the device = `bookPack.allBooksInstalled(index, installed)` -> `BookAvailability.allInstalled` (index loaded, every index book in
> any database). Then: Home hides the toolbar (`pick-toggle` / `download-all` / `open-corpus-download`, PickBar; a running selection closes);
> `CloudLibraryCard` shows `cloud-all-installed` (`✓ כל הספרים במכשיר`, + the version line when current) instead of the core / full / expand /
> `הורד שוב` buttons (also for a full package at the cloud version); updates (`cloud-download-update-*`) and `בדוק עדכונים` stay;
> `DownloadedBooksCard` drops `downloaded-all`; `CorpusDownloadCard` becomes `מאגרים במכשיר` (no levels, no download, level `all`: tick to
> remove) and disappears when no book was downloaded one by one. Self-tested (`home tree` in the catalog checks, `allBooksInstalled` in
> `on-demand: download-all strategy`, UI source guards), `e2e:library` (pill -> commentaries, filter, everything downloaded -> no buttons ->
> remove -> buttons back).

> **Google Play device reach (`.aab`, no schema change):** `minSdkVersion` 24 = the React Native 0.88 floor (version catalog,
> ReactAndroid AARs; lower fails the manifest merger), `buildArchs` + `abiFilters` = all four ABIs, `enableMinifyInReleaseBuilds` +
> `enableShrinkResourcesInReleaseBuilds` with `extraProguardRules` (keep `expo.modules.sqlite.**`, the 3 local modules, WorkManager
> worker constructors). `plugins/withAndroidDeviceCompat.js`: `<supports-screens>` every size + `anyDensity` + `resizeable`,
> `application android:largeHeap="true"`, every inferable hardware `<uses-feature>` `required="false"` (existing ones downgraded),
> `bundle { abi / density / language { enableSplit = true } }`. `build-android-aab.yml` fails a bundle missing an ABI. Self-tested
> (`android device reach:`). No manifest orientation lock (Android 16 large screens, Play warning): `app.json` `orientation: "default"` +
> `plugins/withLargeScreenOrientation.js` (`stripOrientation`; `patchMainActivity`: portrait set at runtime before `super.onCreate` only when
> `smallestScreenWidthDp` < 600, re-applied in `onConfigurationChanged`; tablets / unfolded foldables rotate). Self-tested (`android large screens:`).
> The Play "deprecated edge-to-edge APIs" notice comes from library code (React Native `WindowUtilKt.enableEdgeToEdge`, SDK-guarded calls
> in expo-navigation-bar / react-native-screens / androidx): nothing in the app's own code calls them.
>
> **APK on GitHub Actions:** `.github/workflows/build-android-apk.yml` (workflow_dispatch, `publish_release` input) builds the
> arm64 APK on `ubuntu-latest` without EAS (`db:ensure` -> `expo prebuild` -> `assembleRelease` -> `keren-zavit-<short-sha>.apk`,
> uploaded as an artifact; with `publish_release` also attached to the non-"latest" `app-latest` release). Optional secrets
> `ANDROID_KEYSTORE_BASE64` / `_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD` switch release signing from the debug
> keystore to a real one via `plugins/withAndroidReleaseSigning.js` (env-driven, no-op without them). See README "GitHub Actions build".

> **Navigation history & Back:** `shared/navHistory.js` is the pure model; `src/lib/appNav.ts` (`useAppNav`) is the only way screens navigate.
> `open` returns to an existing occurrence of a screen with `dismissTo` (else `push`), so each screen is in the back stack at most once
> (no `Search <-> Reader` build-up). Android system Back = the stack's native pop (overlays' `Modal.onRequestClose` close first; Home -> OS exit).
> **Reader header: no Back button, `היסטוריה` instead.** The Reader header has no in-app Back (Android system Back / gesture pops the stack); its
> `reader-history` button opens `HistorySheet.tsx` (recent sources, newest first, tap = jump to that book + location, Hebrew empty state).
> `shared/readingHistory.js` (cap 40, identical book+line opens collapse, scrolling only refines the newest entry) + `src/state/historyStore.ts`
> (`kodeshread.history`), recorded by `tabsStore` `openBook` / `activate` / `updatePosition`. Self-tested (`reading history:`), `e2e:reader`.
>
> In-app header Back (legacy note, the Reader no longer has one): Simple Search, Advanced Search,
> Library Manager and any other screen (`HomeBackButton` / adv-back) use `nav.back` = one normal deduplicated pop (`router.back()`, Home when there
> is no previous screen): Reader > Search > Back = Reader, Search > Advanced > Back = Search, Home > Search > Back = Home.
> Self-tested (`nav history:` checks, `shared/navHistory.appBackOne`), `e2e:search` / `e2e:reader` / `e2e:library`.

> **Responsiveness layer (no frozen taps, no typing lag):** `shared/queryCache.js` = bounded per-library async cache
> (`createQueryCache`: owner = the router of one library generation, concurrent loads shared, LRU, failures never cached)
> + `createLatest` (latest-request-wins) + `createTapGuard`; `src/services/readerCaches.ts` caches the built TOC tree
> (`TocDrawer`, 24 books) and the commentary drawer's entries (`CommentaryPane`, 48 paragraphs), rendered from `peek()`
> on the first frame. `BookReader` is memoized on tab id / book (the tab object changes on every saved position) and
> reads `total_lines` from `bookIndex`. Live filters: `hebrewTorahDict.bookMatcher(q)` / `libraryCatalog.titleMatcher(q)`
> compute the query's abbreviation forms ONCE per keystroke (was once per title: 60-260 ms per key on desktop V8),
> memoized name keys, `warmFilterKeys` pre-warms them after the first paint; `LibraryColumns` / `ScopeSheet` filter on
> `useDeferredValue`. Quick Jump: `quickJump.warmQuickJump` builds the abbreviation index + Chumash / Rambam / SA book
> lists cooperatively after the first paint (`LibraryContext.publish`); a keystroke during the build awaits it (first
> keystroke ~360 ms -> ~35 ms desktop). Navigation: `navHistory.createNavGuard` in `appNav` drops a repeat of the same
> open / back while the navigation state is unchanged (react-navigation's `getRootState()` is stale until re-render, so a
> double tap used to push a screen twice). `shared/deferredStorage.js` coalesces the search store's persistence (one
> write per typing pause, flushed on background). One system picker at a time (`libraryActions.onePicker`); a book opens
> only for the latest tap while Home is focused. Self-tested (section 20 `query cache:` / `nav guard:` /
> `live filter:` / `Quick Jump warm-up`).

> **Filter acronyms without gershayim, offline settings, no Quick Jump chips (no schema change):** a typed word that is a dictionary
> abbreviation (`hebrewTorahDict.isAbbreviationWord`: `רשי` / `רש"י`, `שוע`, `בק`, `מב` ...) is matched as a WHOLE word in book / section names
> (`libraryCatalog.nameTester`: word start + one proclitic ו/ה/ב/ל/מ, word end when it is the last word; `bookMatcher` probes ending on the
> unexpanded abbreviation need a word boundary), so marked and unmarked forms give identical results and never match inside another word
> (`ישועה`, `חבקוק`, the section `מדרשי הלכה`). `shared/networkStatus.js` (`isOfflineError`, `friendlyErrorMessage`, `offlineError`):
> `fetchCloudManifest` marks a request with no answer as offline; `useCloudManifest` state `error.offline` -> `CloudLibraryCard` `cloud-offline`
> (`אין חיבור לאינטרנט` + what still works + נסה שוב; re-fetched on AppState `active` / `online`), onboarding / URL check / `DownloadedBooksCard`
> use the Hebrew line (a check while offline never says `כל הספרים מעודכנים`). The Quick Jump example chips are gone. Self-tested (`live filter:
> abbreviations typed WITHOUT gershayim`, `offline:`, `quick jump: no example chips`), `e2e:library` (`no internet:` step), `e2e:reader`.

> **Startup & tap responsiveness (no schema change):** `shared/bootPlan.js` is the boot rule set. The root layout (`_layout.tsx`)
> holds the native splash (`SplashScreen.preventAutoHideAsync`) only until `bootReady` (RTL check + persisted stores), hides it
> then (cap `BOOT_SPLASH_MAX_MS`), and never waits for fonts or the library: fonts load from module scope (`fonts.ts`
> `loadReaderFonts`; reader surfaces use `useReaderFont`, which re-renders once they are registered; the natively embedded Taamey
> Frank is usable at once) and `src/components/BootShell.tsx` (`boot-shell`, themed Home frame, no data) is the LibraryProvider
> fallback (e2e hold: `__KODESHREAD_BOOT_DELAY_MS__`). `LibraryProvider` opens core / user / extended / local in parallel (local
> after the others on web only). Cloud book index: the cached copy paints first, the network refresh waits
> `indexRefreshDelay` (none on first launch / `force`), `reuseIndexText` keeps the parsed object for an unchanged answer (no
> parse, no cache rewrite). `catalogCache.loadCatalogCached` takes `remote.data` as a function (index rows built only on a miss).
> Preset corpora: `corpora.corpusIndex` / `corpusIndexAsync` (once per catalog, `src/services/corpusIndexCache.ts`, warmed after
> the catalog + filter keys), never in the Search first render. TOC: `TocDrawer` `loadTocData` / `prefetchToc` (reader idle
> `TOC_PREFETCH_MS` + TOC button press-in; an uncached load starts after the drawer frame); `buildTocTree` / `normalizeTocNodes`
> skip the sort for SQL-ordered rows and allocate nothing per leaf. `CloudDownloadLifecycle` reads its state after the first
> paint. Header buttons (Home, Reader toolbar) have pressed states. Self-tested (section 27 `startup:` / `TOC:` / `search:` /
> `tap feedback:`), `e2e:library` (boot shell), `e2e:reader` (cached TOC re-open, rapid open / close), `e2e:commentary` (rapid
> paragraph taps), `e2e:search` (rapid typing).

> **Home taps right after startup (no schema change):** the background work that starts after the first paint never holds the
> JS thread in one long piece (it used to: Home buttons did not react for a while after the app opened). `libraryCatalog.warmFilterKeys`
> slices on a time budget (`budgetMs`, default 8 ms; `now` injectable) as well as by count, and collecting the names (ranking every
> base book's commentators, ~170 ms desktop in one piece) is sliced too. Quick Jump warm-up: `buildAliasIndex` / `canonicalIndexAsync`
> also yield on `WARM_BUDGET_MS`; `chumashBooks` / `rambamBooks` / `topicBooks` / `toseftaBooks` / `bucketsOf` are step generators
> (`STEP_BOOKS`; `runSteps` on demand, `runStepsAsync` + `warmSteps` in `warmQuickJump`, same results). `hebrew.aliasKey` and
> `canonLists.canon` memoize short strings (bounded maps; cut the catalog build on a cache miss ~1.2 s -> ~0.55 s desktop, its
> synchronous assembly ~600 -> ~90 ms). Self-tested (`startup taps:` checks).

> **Performance benchmark & hot paths (`npm run perf:bench`):** `scripts/perf-bench.js` times the 4 core flows (library open /
> catalog / filter / Quick Jump warm-up, daily-study resolve + jump, reader first window / scroll / on-open background work, Quick
> Jump lookups / typing / deep jump) cold + warm over node:sqlite with the app's read PRAGMAs (`shared/dbPragmas.js`: query_only,
> temp_store MEMORY, cache_size, `mmap_size` 256 MB). Default DB = deterministic synthetic full-scale library
> (`scripts/perf/synthLibrary.js`, every path of `otzaria_index_only.txt`, built once into git-ignored `dist/perf/`); `--db=`,
> `--explain` (query plans), `--json=` / `--compare=` (before / after table; results in `scripts/perf/results/`), `--code=<worktree>`
> (measure an older commit's `shared/`). Hot-path rules: daily study = `dailyLearning.createDailyLearningCache` (sync `peek` on Home
> remount) + ONE batched fallback lookup; `quickJump.resolveInBook` reads a book's TOC once per library generation (router-keyed LRU,
> books <= `TOC_MEMO_MAX_LINES`; larger books keep the indexed SQL steps), prefix suggestions use first-two-letter buckets in insertion
> order, `canonicalForms` memoizes per token; the reader's nikud / taamim scan is `scanBookVocalizationSql` (EXISTS + GLOB, no text to
> JS) and, like `parallelMember(..., { book })` (no family index), runs after the first window. Schema (no version bump): toc indexes
> `idx_toc_book_ref (book_id, ref_key, start_line)` + `idx_toc_book_line (book_id, start_line, level)` replace
> `idx_toc_book_parent_ref` (`indexer.ensureReadIndexes` upgrades writable v6 DBs on open). Self-tested (section 22 `perf:`).

> **About screen:** `src/app/about.tsx` (`אודות`, entry: library manager `manager-open-about`; header Back = `nav.back`) = the text the
> owner approved: about the app (free forever, non-profit, no ads / promotion of profit-making ventures, version, onboarding link), `מקור
> הספרים` (Otzaria's library with the Otzaria team's approval + thanks, `about-otzaria-link` = https://www.otzaria.org, some collections left
> out at their owners' request, texts from other sources keep their terms), privacy, a one-line disclaimer. NEVER add ads, donation links or
> referrals to other ventures. `shared/about.js` `sourceRepos` = the workflow's `SOURCE_REPOS`. Self-tested (`about:`), `e2e:library`.

> **Library sources (cloud build, no schema change):** `build-library.yml` builds from Otzaria/otzaria-library + Otzaria/SefariaExport
> (fixed; Otzaria approved) and, ONLY when the manual-dispatch checkbox `include_extrabooks` (default false; any other trigger = off, env
> `INCLUDE_EXTRABOOKS`) is ticked, Sivan22/otzaria-library `extraBooks/`. `scripts/ci/fetch-library-sources.sh` + `scripts/ci/library-sources.js`:
> `plan` reads Otzaria's own `manual_links_packaging.py` `BOOK_ROOTS` (order; later root replaces an earlier root's file at the same path;
> throws when the layout changes) + `manual_links_sync.json` `links_roots` (`present`) from a blob-less, no-checkout clone, and writes an
> exact non-cone sparse list (`sparsePattern`) of the allowed `.txt` / `.json` files + `sefariaToOtzaria/סקריפטים` (the converter;
> `DictaToOtzaria/לא ערוך` is not a root = out). SefariaExport: `release_metadata.json` parts (size + SHA-256), `tar --zstd` when the
> zstd CLI exists (NEVER probe with an empty input: zstd rejects it), else Python `zstandard` (pip-installed on demand; `SEFARIA_UNPACK`
> forces one; `textimages/` skipped), the flattened `<book>/merged.json` moved under `Hebrew/`, Otzaria's `export.py` then
> `links.py` (Python 3.12). `merge` puts the Sefaria books in the `sefaria_export` slot of BOOK_ROOTS, renames `תלמוד/בבלי` /
> `תלמוד/ירושלמי` -> `תלמוד בבלי` / `תלמוד ירושלמי` (`renameFolders`), writes `library-sources.json` (provenance per book + counts per
> source / excluded folder). Exclusions: `config/excluded_folders.txt` (`shared/excludedFolders.js`: one name per line, any depth,
> case-insensitive; MoreBooks, hameshivToOtzaria, National-LibraryToOtzaria, wikiJewishBooksToOtzaria, BeitAharonVeYisraelToOtzaria,
> tashmaToOtzaria, yam-HaHachmaToOtzaria) are applied by the plan (never downloaded), the merge, `build-db.js --excluded-folders`
> (default the config; `scopedFs` `opts.excluded`, log `excluded folders:`, meta `excluded_folders` / `excluded_books`) and the workflow
> step `Audit sources` (`library-sources.js audit`: fails on a book from an excluded folder / source, a book without allowed provenance,
> ExtraBooks without the box; prints included / excluded per folder + ExtraBooks yes / no + count, also in the run summary). Otzaria's
> `source` link type (its newer collections) = family commentary (`linkCategories`). Self-tested (`library sources:`: real git fixtures,
> excluded blobs verified missing from the clone, audit pass / fail).

> **First-launch onboarding (3 screens):** `src/app/onboarding.tsx` (route `/onboarding`, no header, swipeable RTL pager: page 1 at the right,
> pagination dots, `דלג` top-end on screens 1-2) with copy + the gate in `shared/onboarding.js`. `src/app/index.tsx` redirects to it while
> `libraryStore.onboardingSeen` (persisted in `kodeshread.librarySettings`) is false AND the device has no library (no core / extended / on-demand books /
> personal books) and no job runs (`shouldShowOnboarding`; e2e: `globalThis.__KODESHREAD_SKIP_ONBOARDING__`). Screen 3 is honest (no library
> on the device until downloaded), reads size + book count from the cloud manifest (`useCloudManifest`, `planPackages`) and its `הורד ספריית
> יסוד` / `הורד ספרייה מלאה` buttons run the manager's `actions.downloadCloud(manifest, url, plan)` (after the free-space check), mark onboarding
> seen and go Home (`JobStatus` banner shows progress); `אוריד מאוחר יותר` / `דלג` only mark it seen; with a library installed screen 3 offers
> `כניסה לספרייה`. Re-open: About `מדריך פתיחה` (`about-open-onboarding`). Self-tested (`onboarding:`), `e2e:library`.

> **App identity (קרן זוית):** display name `קרן זוית` (`app.json` `name` / `web.name`, `shared/about.js` `ABOUT.appName`, About
> screen), Play package + iOS bundle id `com.kerenzavit.app`, scheme `kerenzavit`, slug `keren-zavit` (EAS `projectId` kept).
> The repo / release URLs stay `neriyafrank/kodeshRead`; AsyncStorage keys (`kodeshread.*`), `__KODESHREAD_*` e2e hooks,
> `KODESHREAD_*` build env vars, notification channel / WorkManager ids are internal and unchanged.
> Native modules use `context.packageName` (no hard-coded package). Icon set: `scripts/render-icons.js` -> `assets/icon-src/*.svg` +
> `icon.png`, `play-store-icon-512.png`, `adaptive-icon(-monochrome).png` (66% safe circle), `splash-icon.png`
> (`expo-splash-screen`, navy `#16263B` = adaptive background), `favicon.png`. Self-tested (`app identity:`).

> **Exact reader jumps (Quick Jump / TOC / daily study / search / links, no schema change):** `shared/readerJump.js` is the model.
> `openBookState` / `requestJumpState` (used by `tabsStore.openBook` / `requestJump`): a fresh nonce per request (the same book, the
> same line again = a new request) and an existing tab's saved line preset to the target. `planJump`: in-window scroll only with
> `JUMP_ROOM_BELOW` (40) rows after the target (or the window ends the book), else re-centre. `createJumpController` (one per
> `BookReader`): monotonic tokens (only the latest may commit a window / scroll / verify / highlight), `settling()` (scroll events
> never move the saved position meanwhile), `userScroll()` (a drag ends verification), `shouldRestore` (refocus restore never over a
> pending / loading jump; it restores the position held at refocus). Landing = the row's top on the reading line (`isLanded`, 3 px),
> corrected by `scrollToOffset` (FlashList's `scrollToIndex` is clamped to the end of its items, ignoring the footer) for up to
> `VERIFY_ATTEMPTS`; the scrollToIndex promise is bounded (`scrollSettled`); the end footer gives the last line a full viewport; the
> landed line is flushed at once. e2e hook `__KODESHREAD_READER_DELAY_MS__` (slow window loads). Self-tested (`reader jumps:`, incl. a
> simulated reader replaying the races), `e2e:reader` (`jumps:` steps).

> **TOC columns never use `initialScrollIndex` (Android blank-rows fix):** RN 0.88's VirtualizedList (`@react-native/virtualized-lists`)
> with `initialScrollIndex > 0` mounts only the rows from that index (`pendingScrollUpdateCount: 1`, a blank spacer above) and keeps that
> window until a scroll event; a TOC column that fits the screen (Mishnah נגעים, 14 chapters, opened at פרק י) or whose scroll clamps gets
> none on Android / Fabric, so the chapters above the current one were blank and unreachable (react-native-web's older copy releases the
> window when the list end is visible: web never showed it). `TocDrawer.tsx` `TocList`: up to `tocColumns.TOC_PLAIN_MAX` (400) rows = a
> plain ScrollView with every row mounted, longer = FlatList without initialScrollIndex; every vertical TOC list has
> `removeClippedSubviews={false}`; one post-layout scroll to `tocScrollOffset` (0 when the row is visible at offset 0 / everything fits,
> else clamped to [0, content - viewport]). Self-tested (`TOC columns: every row above the current chapter`, incl. a source guard), `e2e:reader`.

> **Tur: no redundant `סעיף א` (`shared/undividedSiman.js`, no schema change, no rebuild):** Otzaria's `הלכה/טור/טור.txt` is ONE book
> (`<h2>` = the four parts, an empty `<h3></h3>`, `<h4>סימן N</h4>`); 1,312 of its 1,704 simanim are a single paragraph opening with `(א)`,
> a paragraph number (the Tur has no se'ifim) that the generic inline-unit rules showed as a lone `סעיף א`. `isUndividedSimanBook` (title
> `טור` / `טור <part>` / `ארבעה טורים`, or a `טור` folder; never a commentary folder, `X על Y` or `טורי זהב`) drives: `tocInlineUnits`
> (TocDrawer `versesFor`: no column for a lone `(א)`, the tap jumps to the siman), `redundantSeifLines` (BookReader `soleSeif`: no margin
> letter / `(א)` on a siman's only paragraph; a window edge keeps it), Quick Jump (`turPartKey`: `או"ח` / `יו"ד` / `אה"ע` / `חו"מ` / full
> names -> the part; `טור או"ח א` = `טור או"ח א:א` = the siman, `marker` null; a multi-paragraph siman keeps `(ב)` ...), `stripSoleSeif`
> (drawer card labels, tab subtitles via `tabs.tabLocation(..., book)`), the drawer title (`CommentaryPane` `where`: the Tur shows the
> leaf `סימן א`, not the part). Build: `createBookParser(title, { categoryPath })` -> `dropSoleSeifNodes` (an explicit sole `סעיף א`
> heading under a סימן is no TOC node). The Shulchan Aruch (even a one-se'if siman) keeps `סעיף א`. Sample: real excerpts
> `raw_library/sample/הלכה/טור/טור.txt` (id 18; `order.json` keeps שולחן ערוך 17 first) + `מפרשים/בית יוסף.txt` (19). Self-tested
> (`tur:`), `e2e:reader` (Quick Jump, margin, TOC, SA regression), `e2e:commentary` (drawer title).

> **Tur parts as books + Library level-1 TOC (no schema change, no rebuild):** `shared/bookParts.js`: the one-book Tur
> (`isCombinedTur`: `isUndividedSimanBook` without a part in the title) is surfaced as `טור אורח חיים` / `טור יורה דעה` / `טור אבן העזר` /
> `טור חושן משפט`. Parts = its top-level part headings (`partsFromNodes`, each to the line before the next; `fetchBookParts` = one query per
> library generation, `knownParts` sync). `libraryCatalog.homeSections` (memoized) expands the Tur leaf into 4 part leaves (same `bookId`,
> `part` / `partIndex` / `bookTitle`, id `book:<id>:p<i>`, the Tur's commentaries); `catalog.sections` (search ScopeSheet) keeps one book;
> a library whose Tur is already split keeps four ordinary books (placed by `partIndexOf`, `CATALOG_VERSION` 3). Tabs: `ReaderTab.part`
> (`bookTitle` stays `טור`; shown as `partBookTitle`), `openBookState` matches tabs by part, `tabsStore.openBook` picks the part of the
> target line (`src/services/bookParts.ts` `partForOpen`, filled in `LibraryContext.publish`; a new part tab without a target starts at the
> part, `startLine`), so search / links / history / Quick Jump / bookmarks open the right part with REAL book ids + lines. Reader: keyed by
> part; window bounded to `[part.start, part.end]` (`windowAround` / `nextChunk` `firstLine`, `planJump` `first`), a jump outside the part
> moves the tab there (`setTabPart`, the re-mounted reader consumes the request), end mark `— סוף <part> —`. `TocDrawer` `part`:
> `scopeTocNodes` (descendants only, part heading + empty `<h3></h3>` wrapper dropped), cache key `<id>:<part>`, title `טור <part>`,
> topics grouped by the part title. `tabs.tabLocation(..., { part })` drops the part crumb. Library level-1 TOC (`shared/libraryToc.js`):
> `tocPresence` (>= 2 TOC rows; one batched `LIMIT 1 OFFSET 1` probe per database for the rows a column shows, cached per router),
> `fetchLevel1` (`bookParts.level1Nodes`: empty wrappers / a lone root skipped; per part; LRU 200 per router), `hasLevel1` (>= 2 entries).
> Shulchan Aruch books (`halachaTopics.tocSectionOfBook` kind `sa`: the SA parts + works on its simanim, title + folder passed by
> `LibraryColumns`) list their HALACHOT (`halachaEntries` = `groupTocTree` topic headers, `topic` + `range` `סימן ח – סימן כד` shown as
> `tree-toc-range-<key>-<line>`; a tap opens the first siman); no topic data / nothing grouped = simanim; Tur parts keep simanim.
> `LibraryColumns`: a `תוכן` pill (a11y `תוכן עניינים`) `tree-toc-toggle-<id>` / `-<id>-p<i>` = the `מפרשים (N)` pill's look and behaviour, beside it
> under the title (`הרחב תוכן עניינים` / `כווץ תוכן עניינים`, `aria-expanded`; book rows and commentary rows, installed books only, hidden
> while picking): it opens the entries in the NEXT column (path id `toc:<id>` / `toc:<id>-p<i>`, persisted like any column, title
> `תוכן עניינים: <book>`, `tree-open-base-<id>` first, then `tree-toc-item-<key>-<line>` = `onOpenBook(id, title, { part, line })`); a second
> tap closes it, `מפרשים` replaces it; from a filter result = the tree at that book with its TOC open. Part rows `tree-part-<id>-<i>` (pill
> `tree-comm-<id>-p<i>`). Sample: the Tur
> excerpt now has all four parts (או"ח 3-16, יו"ד 17-24, אה"ע 25-32, חו"מ 33-42). Self-tested (`tur parts:`), `e2e:library`, `e2e:reader`.

> **Rambam (Mishneh Torah) navigation (no schema change, no rebuild):** audited against all 88 real Otzaria (Sivan22) Mishneh
> Torah files (`<h2>פרק N</h2>`, byline `רמב"ם`, one `(א)` line per halacha; the הקדמה / מניין המצוות texts are separate books)
> + 5 real commentaries: indexing, `ref_links` (1,652 / 1,652 units exact) and the TOC were correct; chapters resolve by `ref_key`
> (never by position). Fixed in `shared/quickJump.js`: `ה"ל` (halacha 30) was dropped as the structure word `הל'` (`combinedNumber`);
> number ranges `כה-כז` / `כה – כז` keep only their start (`rawTokens` `rangeEnd`); the `רמבם` scoped matcher compares name words
> spelling-insensitively (`rambamKey`: no ו- / ה- prefix, `dict.skeleton`; a literal match always beats a variant: `ברכות` never
> `וברכת`), reads traditional names (`RAMBAM_SYNONYMS`: עבודת כוכבים, וחוקותיהם, ומלחמותיהם, אבילות, יוה"כ) and dictionary
> abbreviations (`rambamReadings`: ע"ז, מאכ"א, ת"ת), and ranks a Mishneh Torah title that STARTS with the name with a whole-name
> פירוש המשנה match (`רמבם סנהדרין` = הלכות סנהדרין..., `רמבם אבות` stays פירוש המשנה); an unprefixed `הלכות <name>` that the
> aliases miss falls back to the Rambam matcher. Counted plain markers `א.` / `א ` / `הלכה א` (other editions, imports):
> `tocColumns.plainMarkerLines` (must count up from א) in Quick Jump (`findPlainMarker`) and the TOC halacha column.
> `shared/dailyLearning.js` `rambamLoc`: the הקדמה readings open where they start (מצוות עשה / לא תעשה `167-248` = mitzva
> `(קסז)`, תוכן החיבור `10:1` = פרק י, מסירת תורה שבעל פה `34-45` = its 34th paragraph, byline excluded) instead of line 1.
> Self-tested (`rambam navigation:`: Otzaria-format fixture with intro nodes, multi-paragraph halachot, a sub-heading, `(א)` / `א.` /
> `<h3>הלכה א</h3>`, ספר המצוות, כסף משנה, פירוש המשנה lookalikes; Quick Jump, daily study 2026-12-02 / cross-book / הקדמה, TOC, commentary).

> **System bars & bottom inset (Android edge-to-edge, 3-button navigation):** `shared/systemBars.js` `systemBarStyles(theme)` = Light /
> Sepia -> dark status + navigation buttons, Dark -> light (`theme.ts` palettes spread `bars(name)`). `expo-navigation-bar` plugin
> (`enforceContrast: false`, `style: 'dark'` = `windowLightNavigationBar` from the first frame) + `<NavigationBar style={theme.navigationBar} />`
> next to `<StatusBar>` in `_layout.tsx` (`expo-status-bar` never touched the navigation buttons: they stayed white on cream). The root
> reserves the bottom inset ONCE (`SafeAreaView edges={['bottom']}`, theme background, around the Stack): screens never add `insets.bottom`;
> only `Overlay.tsx` Modals (own windows, `navigationBarTranslucent`) pad it. Self-tested (`system bars:` / `bottom inset:` incl. source guards).

> **Audit fixes (Quick Jump accuracy, error screen, history ids, reader Back, permissions; no schema change):** `shared/quickJump.js`
> reads a trailing `.` / `:` as an amud only under a daf heading (`isDafNode`: `דף ב` > `עמוד א/ב`) with no number after it, so
> `בראשית לט:ז` / `39:7` = chapter + verse (was verse ב); a number at the top of a book with numbered sections (`hasNumberedSections`)
> never falls back to a whole-book `(נא)` marker: results carry `notFound` (`QuickJumpBar`: `quick-jump-notfound` "לא נמצא: …", no card).
> Enter goes through `submit(text)`: the field's own text is resolved when the shown results belong to another query (no stale jump).
> Every route + the root layout export expo-router `ErrorBoundary` = `src/components/AppErrorBoundary.tsx` (Hebrew, theme-aware:
> `נסה שוב` / `חזור לספרייה` / folded `פרטי שגיאה` + copy; report text `shared/errorReport.js`; e2e hook
> `__KODESHREAD_FORCE_RENDER_ERROR__` via `useCrashTestHook`; no tracking SDK). History entries keep `bookPath` (folder) and are re-pointed
> by title + folder on every library publish (`readingHistory.resolveEntryBook` / `remapHistory`, `historyStore.setHistoryBooks`); a gone or
> ambiguous book is shown as `לא נמצא בספרייה` and never opened. "פתח בספר" pushes the origin tab + line on `shared/readerReturn.js` /
> `src/state/readerReturnStore.ts` (in-session); Android Back in the focused Reader and the `reader-return` pill (`↩ <book>`) pop it before
> Back leaves the Reader. `app.json` `blockedPermissions`: SYSTEM_ALERT_WINDOW, VIBRATE, READ/WRITE_EXTERNAL_STORAGE. Self-tested (section 26),
> `e2e:reader` (colon form, fast Enter, לא נמצא, error screen), `e2e:commentary` (פתח בספר -> Back).

> **Extra books (`extraBooks`, no schema change):** Sivan22/otzaria-library keeps a second books tree `extraBooks/אוצריא/<category>/...`
> next to `אוצריא/` (175 books, ~222 MB: פניני הלכה, ביאור שטיינזלץ on Bavli / Yerushalmi, משנת ארץ ישראל, Rav Kook / Amiel / Shagar,
> שו"ת במראה הבזק / בני בנים, ...; not in Otzaria's `files_manifest.json`; their line-exact links are already in the main `links/`).
> The cloud build fetches it only with `include_extrabooks` (see "Library sources": sparse checkout of the allowed `extraBooks/` books +
> their `links/<title>_links.json`, exclusions apply; a ticked box with 0 extra books indexed fails the build). Then `build-db.js --extra-books=auto` (default; `none` / `<dir>`) merges it as an OVERLAY: same category paths
> (no `extraBooks` level), books appended after the main books (main ids unchanged), a path the main tree holds is skipped (main wins),
> scope filter applied (`shared/libraryScope.js` `isExtraBooksDir` / `findExtraBooksRoots` / `mergeExtraTrees`; `scopedFs` never walks
> an extra-books folder; `findBooksRoot` never picks `extraBooks/אוצריא`); `extra books:` log line + meta `extra_books`. Workflow input
> `include_extrabooks` (default false). Extra books are never core (`selectCoreBooks`): they ship in `extended_library.db`. Empty headings
> (`<h2></h2>`, e.g. אורות התשובה) are left out of `toc_path` (`indexer.crumbOf`) and are no TOC entries (see "Empty TOC headings"). Sample fixture: the real
> `raw_library/sample/extraBooks/.../אורות התשובה.txt` (id 20, section מחשבה ומוסר). Self-tested (`extra books:`), `e2e:library` / `e2e:search`.

> **Empty TOC headings (`shared/tocNormalize.js`, no schema change, no rebuild):** a heading whose title is empty / whitespace / bidi
> marks only (`isBlankTitle`; SQL twin `sqlBlank(col)`) is NOT a TOC entry. `normalizeTocNodes(rows)` drops it and promotes its children to its
> parent and level (descendants keep their distance; chained empties collapse; a leaf empty goes; start lines and document order kept;
> idempotent, the input itself when nothing is blank). Used at query time by every TOC consumer: `tocColumns.buildTocTree` (Reader TOC drawer,
> active-section tracking; the old `labelUntitled` "פרק א – פרק ג" label is gone), `bookParts.partsFromNodes` / `scopeTocNodes` / `level1Nodes`
> (Tur parts, Library level-1 TOC; `fetchBookParts` also reads the children of an empty root), `libraryToc.tocPresence` (counts titled rows
> only). Breadcrumbs: `tocCrumbs` / `formatCrumbs` (empty `toc_path` segments of older builds dropped) in `tabs.tabLocation`,
> `search.formatTocPath`, `resultGroups.topSection`, `CommentaryPane` and the reader's heading depth. Build: `indexer.createBookParser` keeps an
> empty heading as a ghost on the stack (it still closes its level) and writes no row; its sub-headings hang on the nearest titled ancestor at
> the ghost's level (== `normalizeTocNodes` over an older build's rows). Self-tested (`empty headings:`), `e2e:library` (אורות התשובה level-1 +
> Reader TOC), `e2e:reader` (a patched copy of the sample DB with the older rows).

> **Incremental (delta) library updates (no schema change):** `shared/libraryDelta.js` + `scripts/library-delta.js`. CI: `stabilize`
> (after build-db, before validate / book pack / split) rewrites the full build with STABLE ids from the newest
> `library-snapshot-<version>.json.gz` on `library-latest` (`planLayout`: categories by path, books by file_path, per-book paragraph /
> TOC id blocks with `slackOf` slack, moved above the high-water mark when outgrown, ids never reused; links / ref_links ids unused);
> `release` (after the split, `continue-on-error`) writes the new snapshot (per package: book content hashes + `fingerprint`) and per
> previous snapshot (input `delta_history`, default 3) a delta SQLite DB per package (`DELTA_SCHEMA`: delta_info, meta, categories,
> removed_books, rows of changed books; skipped above `MAX_DELTA_RATIO`), zipped + split as `<kind>_library.delta.<from>.db.zip.part-NN`,
> listed by `cloud-release.js manifest --deltas=` in `manifest.deltas` (`multipart.validateCloudManifest` drops broken entries).
> App: `cloudLibrary.ts` `stagePackage` -> `stageWithFallback`: `pickDelta` (`chooseDelta`: installed version / part / schema /
> not local / not failed this flow / smaller) -> `stageViaDelta` (same download engines into `<kind>_library.delta.db`, copy of the
> installed DB to the staging name, ATTACH, `applyDelta`: base fingerprint, one transaction, target fingerprint, then quick_check +
> `validateStagedCloud` + `markStaged`); any failure but cancel / pause -> `discardDelta`, `deltaFailed` in the download state, full
> package (window re-scaled; `runStagedFlow` `bytesOf` / `{ bytes, via }`). Card: `deltaPlanBytes` (`עדכון חלקי: X במקום Y`).
> Tabs: `shared/tabRemap.js` `reconcileTabs` in `LibraryContext.publish` (same id, else title + folder, else parked until the book is
> back: the expansion during an update). Self-tested (`scripts/selftest-delta.js`, `delta:` / `tabs:` checks: two real builds, apply ==
> published package row for row, integrity failures, rollback, manifest, CI order), `e2e:library` (manifest with deltas, web = full).

### Key Architectural Decision: Pre-Built Bundled SQLite Database
- The entire library is **bundled inside the APK** (zero runtime file importing needed on the device).
- A build-time Node.js ingestion script (`scripts/build-db.js`) runs on the developer's PC before building the app. It parses Otzaria folders, `.txt` files (with HTML heading tags), and commentary links into a single pre-indexed SQLite database (`assets/db/library.db`) with **SQLite FTS5**, book acronyms/aliases, and clean TOC reference keys.
- At runtime, the app opens `library.db` via `expo-sqlite` for instant (under 15ms) queries and reference jumps.

---

## 2. Tech Stack & Libraries
- **Framework:** Expo (SDK 52+), React Native, TypeScript, Expo Router (file-based routing).
- **Target Platform:** Android (standalone APK via EAS Build `preview` profile or local Gradle).
- **Database:** `expo-sqlite` (with FTS5 enabled) + `expo-build-properties` (`noCompress: ["db"]`).
- **Performance Lists:** `@shopify/flash-list` for 120fps virtualized rendering of massive books.
- **State & Persistence:** `zustand` + `react-native-mmkv` (or `AsyncStorage`) for persisting open tabs, exact scroll positions, DB version, and typography preferences.
- **RTL & Lifecycle:** `I18nManager.forceRTL(true)` + `expo-updates` (`Updates.reloadAsync()`) to enforce RTL layout immediately on very first app launch.
- **Fonts:** Bundled Hebrew fonts (`FrankRuhlLibre`, `DavidLibre`, `Assistant`, `Heebo`).

---

## 3. Data Structure & Ingestion Pipeline (`scripts/build-db.js`)

### Input Format & Sanitization
1. **Folder Hierarchy:** `raw_library/<Category>/<SubCategory>/<BookTitle>.txt` defines the library tree.
2. **File Hygiene:** Strip UTF-8 BOM (`\uFEFF`), normalize `\r\n` to `\n`, and sanitize raw HTML tags (preserve safe inline tags like `<b>` and `<small>` for rich text rendering; strip unsupported tags).
3. **Book Text Files (`.txt`, UTF-8):**
   - `<h1>` = Book Title
   - `<h2>` = Major Division (Part / Seder / Parasha)
   - `<h3>` = Chapter / Siman / Daf
   - `<h4>` = Section / Seif / Mishnah / Amud
   - Plain lines / `<p>` = Content paragraphs (sequentially numbered `line_index` starting at 1).
4. **Links / Commentaries (Optional CSV/JSON in `raw_links/`):**
   - Maps `(source_book, source_line)` <-> `(target_book, target_line)`. Use normalized fuzzy title matching when linking books, and log any unmatched book names to the console during build.

### Hebrew Normalization & Reference Key Extraction
- **`normalizeHebrew(text)`** (used for both `clean_text` indexing and user search queries):
  - Strip Hebrew Niqqud and Cantillation marks (Unicode range `\u0591-\u05C7`).
  - Strip HTML tags, Gershayim (`"` / `״`), and Geresh (`'` / `׳`).
  - Normalize final letters (`ך->כ`, `ם->מ`, `ן->נ`, `ף->פ`, `ץ->צ`) consistently across index and query.
- **Book Shorthand & Aliases (`generateBookAliases(categoryPath, bookTitle)`):**
  - Auto-generate Hebrew acronyms and shorthand aliases for every book (e.g., `"שולחן ערוך"` + `"אורח חיים"` -> `"שוע אוח"`, `"שולחן ערוך אורח חיים"`, `"אוח"`; `"משנה תורה"` + `"הלכות שבת"` -> `"רמבם שבת"`), plus support an optional `raw_library/aliases.json` override map.
- **TOC Reference Keys (`extractRefKey(headingTitle)`):**
  - Strip structural prefixes (`סימן`, `סעיף`, `פרק`, `הלכה`, `משנה`, `דף`, `עמוד`) and punctuation so `"סימן כה"` -> `ref_key = "כה"`, `"סעיף ה"` -> `ref_key = "ה"`, and Talmudic Amud notation (`"דף ב עמוד א"` / `"ב."`) normalizes to `"ב א"` / `"ב."` and `"ב ב"` / `"ב:"`.

### SQLite Database Schema (`library.db`)
Run `VACUUM;` and `PRAGMA optimize;` at the end of `scripts/build-db.js` to minimize APK size.

CREATE TABLE categories (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER REFERENCES categories(id),
  name TEXT NOT NULL,
  path TEXT UNIQUE NOT NULL
);

CREATE TABLE books (
  id INTEGER PRIMARY KEY,
  category_id INTEGER REFERENCES categories(id),
  title TEXT NOT NULL,
  aliases TEXT NOT NULL,
  file_path TEXT UNIQUE NOT NULL,
  total_lines INTEGER NOT NULL
);

CREATE TABLE toc_nodes (
  id INTEGER PRIMARY KEY,
  book_id INTEGER REFERENCES books(id),
  parent_id INTEGER REFERENCES toc_nodes(id),
  level INTEGER NOT NULL,
  title TEXT NOT NULL,
  ref_key TEXT NOT NULL,
  start_line INTEGER NOT NULL
);
CREATE INDEX idx_toc_book_parent_ref ON toc_nodes(book_id, parent_id, ref_key);

CREATE TABLE paragraphs (
  id INTEGER PRIMARY KEY,
  book_id INTEGER REFERENCES books(id),
  line_index INTEGER NOT NULL,
  toc_path TEXT,
  display_text TEXT NOT NULL,
  clean_text TEXT NOT NULL,
  is_heading INTEGER DEFAULT 0
);
CREATE INDEX idx_paragraphs_book_line ON paragraphs(book_id, line_index);

CREATE VIRTUAL TABLE paragraphs_fts USING fts5(
  clean_text,
  book_id UNINDEXED,
  category_path UNINDEXED,
  line_index UNINDEXED,
  content='paragraphs',
  content_rowid='id'
);

CREATE TABLE links (
  id INTEGER PRIMARY KEY,
  book_a_id INTEGER NOT NULL,
  line_a INTEGER NOT NULL,
  book_b_id INTEGER NOT NULL,
  line_b INTEGER NOT NULL,
  link_type TEXT
);
CREATE INDEX idx_links_a ON links(book_a_id, line_a);
CREATE INDEX idx_links_b ON links(book_b_id, line_b);

---

## 4. Core Features & UX Specifications

### A. Quick Source Reference Jump ("קפיצה מהירה למקור")
- Prominent input bar at the top of the Library screen allowing shorthand navigation such as `"שוע אוח כה ה"`, `"רמבם שבת א א"`, or `"ברכות ב."`.
- Normalize input (`normalizeHebrew`), preserving `.` and `:` for Talmudic Amud shorthand. Match the longest leading token sequence against `books.title` and `books.aliases`, traverse `toc_nodes` using `ref_key`, and display an instant clickable preview card jumping directly to `start_line` with a 2-second highlight.

### B. Library Browser (Tree View)
- Collapsible, indented RTL folder tree matching `categories` and `books`.

### C. Advanced Full-Text Search Engine (FTS5)
- **Query Sanitization:** Strip all FTS5 reserved syntax characters (`"`, `'`, `-`, `*`, `(`, `)`, `:`, `^`) after `normalizeHebrew()` so user punctuation never throws `fts5: syntax error`.
- **Facet Filtering:** Restrict search scope to Entire Library, specific Category/Folder (`category_path LIKE 'folder/%'`), or specific Book (`book_id = ?`).
- **Results View (KWIC):** Compact cards showing `Book Title + toc_path` and a highlighted snippet. Tapping opens the book in a tab, jumps to `line_index`, and highlights the target paragraph for 2 seconds.

### D. High-Speed Windowed Reader Screen
- **Windowed DB Loading (OOM Prevention):** Load a sliding window of ~400 lines around `currentLineIndex` (`WHERE line_index BETWEEN ? AND ?`) and seamlessly fetch adjacent chunks as the user scrolls.
- **Virtualized Rendering:** Use `FlashList` with dynamic `estimatedItemSize` calculated from the active font size.
- **BiDi Safety:** Prepend Unicode Right-to-Left Mark (`\u200F`) to paragraphs containing parentheses or numbers.
- **Breadcrumb Header & TOC Drawer:** Sticky auto-hiding breadcrumb header + slide-over hierarchical `toc_nodes` drawer.

### E. Multi-Tab Workspace (Tabs)
- Tab switcher allowing multiple open books and search sessions simultaneously, persisting `{ tabId, bookId, bookTitle, currentLineIndex, tocPath }` in local storage.

### F. Live Typography & Appearance Panel (`Aa` Bottom Sheet)
- Font Family (`Frank Ruhl Libre`, `David Libre`, `Assistant`, `Heebo`), Font Size & Line Height sliders, Themes (Light, Sepia, OLED Dark), and live Niqqud Toggle (`\u0591-\u05C7`).

### G. Parallel Commentaries & Links (Otzaria-Style)
- Subtle indicator badge on paragraphs with linked commentaries. Tapping opens a resizable bottom/split drawer grouped by commentator book synchronized to the active paragraph.

---

## 5. Phased Implementation Milestones (Build Order)
Execute one milestone per clean session:
1. **Milestone 1:** Expo TypeScript setup, `metro.config.js` (`assetExts: ['db']`), `app.json` (`noCompress: ["db"]`), `DB_VERSION` copy check, first-launch `forceRTL(true)` + `Updates.reloadAsync()`, `scripts/build-db.js` (`--source=sample` / `--source=full`), and Library screen with Quick Source Jump + RTL tree.
2. **Milestone 2:** Sliding-window reader (`FlashList`), BiDi `\u200F` safety, target-line highlight, TOC drawer, Multi-Tab manager, and `Aa` typography bottom sheet.
3. **Milestone 3:** Hebrew FTS5 search with syntax sanitization, Folder/Book scope modal, and KWIC highlighted results.
4. **Milestone 4:** Synchronized commentaries drawer (`links` table) and standalone Android APK build configuration.
5. **Milestone 5:** Lightweight APK (no bundled DB); dual `core_library.db` / `user_library.db` with a unified query router; GitHub Release download (manifest + `.gz`/`.zip`, SHA-256, atomic swap); on-device indexer for personal books and core rebuilds; "ניהול ספרייה ועדכונים" manager + first-launch onboarding; `build-db.js --release` artifacts.

---

## 6. Strict Coding Guardrails
- **Metro Bundler Asset Config:** Ensure `metro.config.js` includes `'db'` in `resolver.assetExts`.
- **No Full-Book State:** Query by `book_id` using sliding windows; never load massive books entirely into React state.
- **RTL Consistency:** Always use `paddingStart`/`paddingEnd` and `marginStart`/`marginEnd` instead of `Left`/`Right`.
- **Git & Large Library Separation:** Configure `.gitignore` to ignore `assets/db/*.db` and `raw_library/full/**` while keeping `raw_library/sample/` tracked in Git. Make `scripts/build-db.js` accept `--source=sample` vs `--source=full`.
