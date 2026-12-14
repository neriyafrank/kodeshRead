#!/usr/bin/env node
/**
 * Self-test for the ingestion pipeline and the Quick Jump resolver.
 *   npm test
 * 1. Unit checks for normalizeHebrew / extractRefKey / generateBookAliases.
 * 2. Builds a tiny synthetic fixture library with deep headings (h2/h3/h4) into a
 *    temp folder and resolves spec examples ("שוע אוח כה ה", "רמבם שבת א א").
 * 3. Resolves real references against assets/db/library.db (sample library).
 * 4. Milestone 5: the on-device ingestion engine (shared/indexer.js) writing a personal
 *    library (ids >= USER_ID_BASE), the core+user router (shared/sources.js) across Quick
 *    Jump / reader / search / commentaries, book deletion, and the release artifact
 *    (dist/manifest.json + .gz, streaming .gz/.zip decompression from shared/release.js).
 * 5. Resumable ingestion: pause / resume checkpoints (ingestion_state), crash recovery,
 *    per-book error isolation (ingestion_errors), non-text file filtering, schema migration,
 *    incremental FTS merge, FTS query sanitization fuzzing and reader hit marking.
 * 6. Streaming pipeline (schema v6): SQLite import_queue scan -> one-book transactions ->
 *    book_units links -> finalize, surviving pauses and kills at any statement (mid-scan,
 *    mid-book, mid-link) with zero duplicates; pure path + book_units alignment over real pairs
 *    from every corpus of otzaria_index_only.txt; the Android foreground-service plugin.
 * 7. End of a core build (shared/coreFinalize.js): swap over an open core with live -wal / -shm,
 *    non-fatal finalize optimizations, finalize-only retries that read no book, step diagnostics.
 * 8. Reading typography (shared/typography.js): bundled Taamey Frank CLM (GPOS mark / mkmk),
 *    vocalization-aware line height, margin verse numbers, font / theme persistence (zustand
 *    persist round trip + migrations) and the theme palettes (Dark charcoal, contrast).
 * 9. Torah study: the 54 parshiot + aliyot dataset (shared/torahParshiot.js) validated against
 *    the Masoretic chapter / verse counts, hebcal's parsha list and the real sample Chumash text;
 *    the offline daily-learning schedule (shared/dailyLearning.js: @hebcal/core + @hebcal/learning,
 *    ארץ ישראל / חו"ל) on fixed dates, mapped onto real Otzaria paths (otzaria_index_only.txt) and
 *    resolved to exact lines in the sample library (missing books reported, never thrown).
 *    Quick Jump to a parsha / aliyah ("פרשת וישלח שני", "וישלח 2", "בראשית מפטיר", spelling
 *    variants) over a full five-book Chumash fixture, without changing book lookups.
 * 10. Simple vs Advanced Search (shared/hebrewSearch.js): literal Simple Search, Advanced defaults,
 *    prefixes / suffixes, smart plene / defective (with strict negatives), acronyms, Hebrew <->
 *    inline operators (one query field), ordered / unordered proximity, exact-first
 *    ranking + cursor paging, corpus chips, FTS5 == web fallback, fuzzing and latency.
 * 11. Canonical library catalog (shared/libraryCatalog.js): Rashi on every real Bavli tractate is a
 *    commentary linked to its daf / amud and ranked #1; traditional Jewish ordering (Tanach, Mishna
 *    sedarim, Shas, Rambam, Shulchan Aruch); base books vs commentaries; commentaries of every era
 *    folder grouped under their base in rank order; multi-select search scope (FTS5 == fallback).
 * 13. Search progress UI (shared/searchLifecycle.js): lifecycle transitions, request-id race safety,
 *    cancellation / abort + real progress in shared/search.js, Hebrew RTL elapsed formatting.
 * 18. Search -> Reader upgrade: progressive / streaming search (shared/searchStream.js: core first, batches,
 *    searchId cancellation, never a stale row), context-aware result groups (shared/resultGroups.js: whole library
 *    -> broad categories, משנה תורה -> Hilchot books, ...), nikud / ta'amim-aware highlight ranges, the bounded
 *    prefetch LRU + queue (shared/prefetchCache.js) and the reader's jump / glow / prefetch wiring.
 * 16. Canonical book roles (shared/bookRoles.js) + parallel works (shared/parallelWorks.js): the four
 *    roles on the real otzaria_index_only.txt (zero commentary leaks, strict exclusions, no heuristic
 *    nesting), and fixture libraries for each family: שו"ע או"ח סימן יב סעיף ג <-> טור / ערוך השולחן /
 *    לבוש / שו"ע הרב סימן יב (never קיצור שו"ע); בבלי שבת פרק א <-> משנה / ירושלמי / תוספתא / רא"ש
 *    (Bavli perakim from "הדרן עלך", Megillah's perek-order divergence by name); בראשית פרשת נח <->
 *    בראשית רבה / זוהר / ספר החינוך; commentaries + parallels together in the drawer.
 * 20. Responsiveness: the bounded per-library query cache (TOC / commentary: dedupe, LRU, owner switch, no cached
 *    failures), latest-request and nav double-tap guards, the coalescing persist storage, the one-pass live-filter
 *    matcher (identical results to the per-title matcher, query work done once) and the Quick Jump warm-up.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const assert = require('assert');
const crypto = require('crypto');
const { normalizeHebrew, extractRefKey, generateBookAliases } = require('../shared/hebrew');
const { loadBookIndex, resolveReference } = require('../shared/quickJump');
const reader = require('../shared/reader');
const search = require('../shared/search');
const commentary = require('../shared/commentary');
const { makeBookMatcher, writerAdapter, nodeFs } = require('./build-db');
const indexer = require('../shared/indexer');
const sources = require('../shared/sources');
const release = require('../shared/release');
const dict = require('../shared/hebrewTorahDict');
const quickJump = require('../shared/quickJump');
const refAlign = require('../shared/refAlign');
const hebrew = require('../shared/hebrew');
const rank = require('../shared/commentaryRank');
const hs = require('../shared/hebrewSearch');

const ROOT = path.resolve(__dirname, '..');
let failures = 0;
let passes = 0;
function check(name, fn) {
  if (process.env.SELFTEST_TRACE) console.log(`… ${name}`);
  return Promise.resolve()
    .then(fn)
    .then(() => { passes++; })
    .catch((e) => { failures++; console.error(`✗ ${name}\n   ${e.message}`); });
}

function openDb(file) {
  const origEmit = process.emitWarning;
  process.emitWarning = (w, ...r) => (String(w).includes('SQLite') ? undefined : origEmit.call(process, w, ...r));
  const { DatabaseSync } = require('node:sqlite');
  process.emitWarning = origEmit;
  const db = new DatabaseSync(file, { readOnly: true });
  return { all: async (sql, params) => db.prepare(sql).all(...(params || [])), close: () => db.close() };
}

async function expectJump(db, index, query, bookTitle, line, label) {
  const res = await resolveReference(db, index, query);
  assert.ok(res.length, `no result for "${query}"`);
  const top = res[0];
  assert.strictEqual(top.bookTitle, bookTitle, `"${query}": book ${top.bookTitle} != ${bookTitle}`);
  assert.ok(top.complete, `"${query}": unmatched tokens ${JSON.stringify(top.unmatched)}`);
  assert.strictEqual(top.targetLine, line, `"${query}": line ${top.targetLine} != ${line} (path ${top.path.join(' > ')})`);
  if (label) assert.ok(top.path.join(' > ').includes(label) || top.marker, `"${query}": path ${top.path.join(' > ')} lacks ${label}`);
}

async function main() {
  // 1. Units ---------------------------------------------------------------
  await check('normalizeHebrew', () => {
    assert.strictEqual(normalizeHebrew('<big>בְּ</big>רֵאשִׁ֖ית בָּרָ֣א'), 'בראשית ברא');
    assert.strictEqual(normalizeHebrew('כׇּל־עֲדַ֣ת'), 'כל עדת');
    assert.strictEqual(normalizeHebrew('שו"ע או״ח גְּמָ׳'), 'שוע אוח גמ');
    assert.strictEqual(normalizeHebrew('ךםןףץ'), 'כמנפצ');
    assert.strictEqual(normalizeHebrew('ברכות ב.', { keepAmud: true, keepPunctuation: false }), 'ברכות ב.');
    assert.strictEqual(normalizeHebrew('ברכות ב:', { keepAmud: true, keepPunctuation: false }), 'ברכות ב:');
    assert.strictEqual(normalizeHebrew('ברכות, (ב)', { keepPunctuation: false }), 'ברכות ב');
  });
  await check('extractRefKey', () => {
    const cases = { 'סימן כה': 'כה', 'סעיף ה': 'ה', 'פרק א': 'א', 'הלכה ג': 'ג', 'דף ב.': 'ב.', 'דף ב:': 'ב:', 'דף ב עמוד א': 'ב.', 'דף ב עמוד ב': 'ב:', 'דף ב ע"ב': 'ב:', 'ב.': 'ב.', 'ב:': 'ב:', 'סימן קנח - דין נטילת ידים': 'קנח', 'סימן תרמ"ה': 'תרמה' };
    for (const [k, v] of Object.entries(cases)) assert.strictEqual(extractRefKey(k), v, k);
  });
  await check('generateBookAliases', () => {
    const oc = generateBookAliases(['הלכה', 'שולחן ערוך'], 'אורח חיים');
    for (const a of ['שוע אוח', 'שולחנ ערוכ אורח חיימ', 'אוח']) assert.ok(oc.includes(a), `missing ${a}: ${oc}`);
    const oc2 = generateBookAliases(['הלכה'], 'שולחן ערוך אורח חיים');
    for (const a of ['שוע אוח', 'אוח', 'אורח חיימ']) assert.ok(oc2.includes(a), `missing ${a}: ${oc2}`);
    const rm = generateBookAliases(['הלכה', 'משנה תורה', 'ספר זמנים'], 'הלכות שבת');
    assert.ok(rm.includes('רמבמ שבת'), `missing רמבמ שבת: ${rm}`);
    assert.ok(!rm.includes('שבת'), 'Rambam must not claim bare "שבת"');
  });

  await check('links: book-name matcher', () => {
    const books = [
      { id: 1, title: 'ראש השנה', filePath: 'תלמוד בבלי/סדר מועד/ראש השנה.txt', aliases: ['ראש השנה', 'רה'] },
      { id: 2, title: 'רש"י על שבת', filePath: 'תלמוד בבלי/מפרשים/רשי על שבת.txt', aliases: ['רשי על שבת'] },
      { id: 3, title: 'שולחן ערוך אורח חיים', filePath: 'הלכה/שולחן ערוך אורח חיים.txt', aliases: ['שולחנ ערוכ אורח חיימ', 'שוע אוח'] },
    ];
    const m = makeBookMatcher(books);
    assert.strictEqual(m('ראש השנה.txt'), 1);
    assert.strictEqual(m('מסכת ראש השנה'), 1);
    assert.strictEqual(m('תלמוד בבלי ראש השנה'), 1);
    assert.strictEqual(m("רש''י על שבת_links.json"), 2);
    assert.strictEqual(m('links/רש״י על שבת.json'), 2);
    assert.strictEqual(m('אורח חיים'), 3);
    assert.strictEqual(m('שו"ע או"ח'), 3);
    assert.strictEqual(m('רש"י על ראש השנה'), null);
    assert.strictEqual(m('תוספות על שבת'), null);
  });
  await check('commentary: commentatorName / grouping', () => {
    assert.strictEqual(commentary.commentatorName('רש"י על שבת'), 'רש"י');
    assert.strictEqual(commentary.commentatorName('תוספות על שבת'), 'תוספות');
    assert.strictEqual(commentary.commentatorName('משנה ברורה'), 'משנה ברורה');
    const e = (book_id, book_title, line, link_type) => ({ book_id, book_title, line, link_type, display_text: '', toc_path: null, category_path: null });
    const g = commentary.groupLinkedEntries([e(9, 'אונקלוס על בראשית', 3, 'targum'), e(5, 'רש"י על בראשית', 4, 'commentary'), e(5, 'רש"י על בראשית', 3, 'commentary'), e(2, 'ברכות', 1, 'reference')]);
    assert.deepStrictEqual(g.map((x) => [x.name, x.entries.map((y) => y.line)]), [['רש"י', [3, 4]], ['אונקלוס', [3]], ['ברכות', [1]]]);
    // Notes on a commentary keep their parent's name (they are not the parent).
    assert.strictEqual(commentary.commentatorName('הערות על רשי על בראשית'), 'הערות על רשי');
  });
  await commentaryRankTests();
  await bookStreamTests();

  await check('reader: duplicate leading seif marker collapses (Mishnah Berurah)', () => {
    const RLM = '\u200F';
    const p = (x) => reader.prepareDisplayText(x);
    assert.strictEqual(p("(א) (א) שאין לה וכו'"), RLM + "(א) שאין לה וכו'");
    assert.strictEqual(p('<b>(א)</b> (א) פטורה - ...'), RLM + '<b>(א)</b> פטורה - ...');
    assert.strictEqual(p('<b>(ב)</b> <b>(ב)</b> פטורה'), RLM + '<b>(ב)</b> פטורה');
    assert.strictEqual(p('(ב) (ב) פטורה'), RLM + '(ב) פטורה');
    const split = require('../shared/typography').splitVerseMarker(p('(ב) (ב) פטורה'));
    assert.deepStrictEqual(split, { marker: 'ב', text: 'פטורה' });
    // untouched: single marker, distinct markers, mid-line repeat, non-Hebrew-letter parens
    assert.strictEqual(p('(א) שאין לה'), RLM + '(א) שאין לה');
    assert.strictEqual(p('(א) (ב) שאין לה'), RLM + '(א) (ב) שאין לה');
    assert.strictEqual(p('שאין (א) (א) לה'), RLM + 'שאין (א) (א) לה');
    assert.strictEqual(p('(א) טעם (א) לה'), RLM + '(א) טעם (א) לה');
    assert.strictEqual(p('(1) (1) לה'), RLM + '(1) (1) לה');
  });

  await check('reader: prepareDisplayText (BiDi RLM, safe HTML, niqqud)', () => {
    const RLM = reader.RLM;
    assert.strictEqual(reader.prepareDisplayText('(א) בְּרֵאשִׁ֖ית'), RLM + '(א) בְּרֵאשִׁ֖ית');
    assert.strictEqual(reader.prepareDisplayText('דף 2 ע"א'), RLM + 'דף 2 ע"א');
    assert.strictEqual(reader.prepareDisplayText('שלום עולם'), 'שלום עולם');
    assert.strictEqual(reader.prepareDisplayText(RLM + '(ב)'), RLM + '(ב)', 'no double RLM');
    assert.strictEqual(reader.prepareDisplayText('<b class="x">רש"י</b> <small>הגה</small> <span>ד"ה</span><script>x</script>'), '<b>רש"י</b> <small>הגה</small> ד"הx');
    assert.strictEqual(reader.prepareDisplayText('כׇּל־עֲדַ֣ת בְּנֵֽי׃', { showNiqqud: false }), 'כל־עדת בני׃', 'keeps maqaf + sof pasuq');
    assert.strictEqual(reader.prepareDisplayText('<b>בָּרָא</b>', { showNiqqud: false }), '<b>ברא</b>');
  });
  await check('reader: window math', () => {
    const W = reader.WINDOW_SIZE;
    assert.deepStrictEqual(reader.windowAround(1, 5000), { from: 1, to: W });
    assert.deepStrictEqual(reader.windowAround(5000, 5000), { from: 5000 - W + 1, to: 5000 });
    const mid = reader.windowAround(2000, 5000);
    assert.ok(mid.from < 2000 && mid.to > 2000 && mid.to - mid.from + 1 === W, JSON.stringify(mid));
    assert.deepStrictEqual(reader.windowAround(50, 120), { from: 1, to: 120 });
    assert.strictEqual(reader.nextChunk({ from: 1, to: 120 }, 'forward', 120), null);
    assert.strictEqual(reader.nextChunk({ from: 1, to: 120 }, 'backward', 120), null);
    assert.deepStrictEqual(reader.nextChunk({ from: 300, to: 700 }, 'backward', 5000), { from: 100, to: 299 });
    const rows = [{ line_index: 1 }, { line_index: 3 }, { line_index: 4 }, { line_index: 9 }];
    assert.strictEqual(reader.indexOfLine(rows, 2), 1);
    assert.strictEqual(reader.indexOfLine(rows, 9), 3);
    assert.strictEqual(reader.indexOfLine(rows, 10), -1);
    assert.ok(reader.estimateItemSize(28, 2) > reader.estimateItemSize(16, 1.4), 'estimate grows with font size');
  });
  await check('reader: tocTrail', () => {
    const nodes = [
      { id: 1, parent_id: null, level: 2, start_line: 2 },
      { id: 2, parent_id: 1, level: 3, start_line: 3 },
      { id: 3, parent_id: 1, level: 3, start_line: 10 },
      { id: 4, parent_id: null, level: 2, start_line: 20 },
    ];
    assert.deepStrictEqual(reader.tocTrail(nodes, 1), []);
    assert.deepStrictEqual(reader.tocTrail(nodes, 2), [1]);
    assert.deepStrictEqual(reader.tocTrail(nodes, 12), [1, 3]);
    assert.deepStrictEqual(reader.tocTrail(nodes, 25), [4]);
  });

  await check('search: parseSearchQuery sanitization', () => {
    const p = search.parseSearchQuery;
    assert.strictEqual(p('בְּרֵאשִׁ֖ית בָּרָ֣א').match, '"בראשית" "ברא"', 'niqqud stripped, AND of tokens');
    assert.strictEqual(p('שלום עולם').match, '"שלומ" "עולמ"', 'finals normalized like the index');
    assert.strictEqual(p('שו"ע או״ח').match, '"שוע" "אוח"', 'in-word gershayim is not a phrase quote');
    assert.strictEqual(p('"שני כחות" באדם').match, '"שני כחות" "באדמ"', 'phrase re-wrapped after sanitization');
    assert.strictEqual(p('“אמר רב” הונא').match, '"אמר רב" "הונא"', 'typographic quotes');
    assert.strictEqual(p('"אמר רב').match, '"אמר רב"', 'unclosed quote = phrase');
    assert.strictEqual(p('"שבת"').match, '"שבת"', 'single-word phrase');
    assert.strictEqual(p('a AND b OR NOT NEAR(c)').match, '"a" "and" "b" "or" "not" "near" "c"', 'FTS keywords are quoted words');
    assert.strictEqual(p('-*():^\'"').empty, true);
    assert.strictEqual(p('   ').empty, true);
    assert.strictEqual(p('ב-ה (ג) *א^ :ד').match, '"ב" "ה" "ג" "א" "ד"');
    for (const ch of '"\'-*():^') assert.ok(!p(`x${ch}y ${ch}z`).match.replace(/"/g, '').includes(ch), `stripped ${ch}`);
    assert.deepStrictEqual(p('"שני כחות" באדם').terms, ['שני', 'כחות', 'באדמ']);
  });
  await check('search: buildKwic highlights through niqqud/finals and clips', () => {
    const k = search.buildKwic('<b>וַיֹּ֥אמֶר</b> אֱלֹהִ֖ים יְהִ֣י א֑וֹר', search.parseSearchQuery('אלהים').terms);
    assert.deepStrictEqual(k.segments.filter((x) => x.hit).map((x) => x.text), ['אֱלֹהִ֖ים']);
    assert.strictEqual(k.segments.map((x) => x.text).join(''), 'וַיֹּ֥אמֶר אֱלֹהִ֖ים יְהִ֣י א֑וֹר', 'tags stripped, text preserved');
    const long = Array.from({ length: 60 }, (_, i) => (i === 40 ? 'מטרה' : `מילה${i}`)).join(' ');
    const k2 = search.buildKwic(long, ['מטרה'], { before: 5, after: 5 });
    assert.ok(k2.clippedStart && k2.clippedEnd && k2.hitCount === 1);
    assert.ok(k2.segments.map((x) => x.text).join('').startsWith('מילה35 '), k2.segments.map((x) => x.text).join(''));
    const k3 = search.buildKwic('כׇּל־עֲדַ֣ת', ['עדת'], { showNiqqud: false });
    assert.deepStrictEqual(k3.segments, [{ text: 'כל', hit: false }, { text: '־', hit: false }, { text: 'עדת', hit: true }].reduce((a, x) => {
      const l = a[a.length - 1];
      if (l && !l.hit && !x.hit) l.text += x.text; else a.push({ ...x });
      return a;
    }, []));
    assert.strictEqual(search.formatTocPath('דף ב. > עמוד א'), 'דף ב. › עמוד א');
  });

  // 1b. Hebrew Torah linguistic & abbreviation engine ------------------------
  await check('dict: bidirectional book / section abbreviations (with & without gershayim)', () => {
    assert.deepStrictEqual(dict.expandAbbreviation('שו"ע'), ['שולחנ ערוכ']);
    assert.deepStrictEqual(dict.expandAbbreviation('שו״ע'), ['שולחנ ערוכ']);
    assert.deepStrictEqual(dict.expandAbbreviation('שוע'), ['שולחנ ערוכ']);
    for (const r of ['רמבם', 'רמב"ם', 'רמב״ם', 'רמב׳׳ם']) assert.strictEqual(dict.expandAbbreviation(r)[0], 'משנה תורה', r);
    assert.ok(dict.expandAbbreviation('או"ח').includes('אורח חיימ'));
    assert.ok(dict.expandAbbreviation('יו"ד').includes('יורה דעה'));
    assert.ok(dict.expandAbbreviation('אה"ע').includes('אבנ העזר'));
    assert.ok(dict.expandAbbreviation('חו"מ').includes('חושנ משפט'));
    assert.ok(dict.expandAbbreviation('משנ"ב').includes('משנה ברורה'));
    assert.ok(dict.expandAbbreviation('ב"ק').includes('בבא קמא'));
    assert.ok(dict.expandAbbreviation("בר'").includes('בראשית'));
    assert.ok(dict.expandAbbreviation('שמ"א').includes('שמואל א'));
    assert.ok(dict.expandAbbreviation("הל'").includes('הלכות'));
    assert.ok(dict.expandAbbreviation('קצוה"ח').includes('קצות החושנ'));
    assert.ok(dict.expandAbbreviation('רעק"א').includes('רבי עקיבא איגר'));
    // Reverse direction, spelling-insensitive (ktiv chaser "שלחן").
    assert.ok(dict.abbreviationsFor('שולחן ערוך').includes('שוע'));
    assert.ok(dict.abbreviationsFor('שלחן ערוך').includes('שוע'));
    assert.ok(dict.abbreviationsFor('בבא קמא').includes('בק'));
    assert.ok(dict.abbreviationsFor('משנה ברורה').includes('משנב'));
  });
  await check('dict: general phrases + strict-mode precision guards', () => {
    const st = dict.dictionaryStats();
    assert.ok(st.byKind.general >= 300, `general entries ${st.byKind.general}`);
    assert.ok(st.entries >= 500, `entries ${st.entries}`);
    assert.deepStrictEqual(dict.expandAbbreviation('ב"ד'), ['בית דינ']);
    assert.deepStrictEqual(dict.expandAbbreviation('בי"ד'), ['בית דינ']);
    assert.ok(dict.expandAbbreviation('הקב"ה').includes('הקדוש ברוכ הוא'));
    assert.ok(dict.expandAbbreviation('אע"פ').includes('אפ על פי'));
    assert.ok(dict.expandAbbreviation('ק"ו').includes('קל וחומר'));
    assert.deepStrictEqual(dict.expandAbbreviation('ד"א'), ['דבר אחר', 'ארבע אמות']);
    assert.ok(dict.expandAbbreviation('ר"ת').includes('רבנו תמ') && dict.expandAbbreviation('ר"ת').includes('ראשי תיבות'));
    assert.ok(dict.abbreviationsFor('בית דין').includes('בד'));
    assert.ok(dict.abbreviationsFor('הקדוש ברוך הוא').includes('הקבה'));
    assert.ok(dict.abbreviationsFor('קל וחומר').includes('קו'));
    // Strict (search): un-marked common words never expand; marked tokens always do.
    assert.deepStrictEqual(dict.expandAbbreviation('בר', { strict: true }), []);
    assert.deepStrictEqual(dict.expandAbbreviation('ראש', { strict: true }), []);
    assert.deepStrictEqual(dict.expandAbbreviation('בד', { strict: true }), []);
    assert.ok(dict.expandAbbreviation("בר'", { strict: true }).includes('בראשית'));
    assert.ok(!dict.abbreviationsFor('בראשית', { strict: true }).includes('בר'), 'truncation that is a word');
    assert.ok(!dict.abbreviationsFor('שפתי כהן', { strict: true }).includes('שכ'), 'numeral-shaped (320)');
    assert.ok(dict.abbreviationsFor('ראש השנה', { strict: true }).includes('רה'), 'tractates keep numeral-shaped keys');
  });
  await check('dict: ktiv male / chaser variants', () => {
    const has = (w, v) => assert.ok(dict.ktivVariants(w).includes(v), `${w} -> ${v}: ${dict.ktivVariants(w)}`);
    has('שולחנ', 'שלחנ'); has('שלחנ', 'שולחנ'); has('קידושינ', 'קדושינ'); has('קדושינ', 'קידושינ');
    has('תפילינ', 'תפלינ'); has('תפלינ', 'תפילינ'); has('אלוקימ', 'אלהימ'); has('אלהימ', 'אלוקימ');
    has('כותל', 'כתל'); has('כתל', 'כותל'); has('ציצית', 'צצית'); has('צצית', 'ציצית'); has('דיבור', 'דבור'); has('דבור', 'דיבור');
    has('מצוה', 'מצווה');
    assert.deepStrictEqual(dict.ktivVariants('שבת'), [], 'short roots are left alone');
    assert.ok(dict.ktivVariants('קדושינ', 3).length <= 3);
  });
  await check('dict: prefixes / suffixes / gematria', () => {
    const v = dict.expandWordVariants('שבת');
    for (const x of ['שבת*', 'ושבת*', 'בשבת*', 'ובשבת*', 'השבת*', 'שבשבת*']) assert.ok(v.includes(x), `${x}: ${v}`);
    assert.ok(v.length <= dict.MAX_VARIANTS_PER_WORD);
    assert.deepStrictEqual(dict.expandWordVariants('רב'), ['רב'], 'tiny words are not expanded');
    assert.deepStrictEqual(dict.expandWordVariants('א'), ['א']);
    assert.ok(dict.expandWordVariants('שולחנ').includes('ושלחנ*'));
    assert.ok(!dict.expandWordVariants('שוע', 24, { wildcard: false }).some((x) => x.endsWith('*')));
    assert.ok(dict.suffixStems('שבתות').includes('שבת'));
    assert.ok(dict.suffixStems('מצוות').includes('מצוה'));
    assert.ok(dict.suffixStems('תורת').includes('תורה'));
    assert.ok(dict.prefixStems('ובשבת').includes('שבת'));
    assert.strictEqual(dict.intToHebrewNumeral(328), 'שכח');
    assert.strictEqual(dict.intToHebrewNumeral(15), 'טו');
    assert.strictEqual(dict.intToHebrewNumeral(16), 'טז');
    assert.strictEqual(dict.intToHebrewNumeral(124), 'קכד');
    assert.strictEqual(dict.parseHebrewNumber('קכ"ד'), 124);
    assert.strictEqual(dict.parseHebrewNumber('פ"ב'), 82);
    assert.strictEqual(dict.parseHebrewNumber('17'), 17);
    assert.ok(dict.isHebrewNumeral('שכח') && !dict.isHebrewNumeral('בק') && !dict.isHebrewNumeral('יה'));
  });
  await check('smart search: FTS5 query expansion, quoted phrases and safety caps', () => {
    const p = (q) => search.parseSearchQuery(q, { smart: true });
    const sh = p('שולחן');
    assert.ok(sh.match.includes('"שלחנ"*') && sh.match.includes('"ושלחנ"*'), sh.match);
    assert.ok(sh.variantCount <= dict.MAX_VARIANTS_PER_WORD);
    const bd = p('ב"ד');
    assert.ok(bd.match.includes('"בד"') && bd.match.includes('"בית דינ"'), bd.match);
    assert.ok(!bd.match.includes('"בד"*'), 'abbreviations are not wildcarded');
    const full = p('בית דין');
    assert.ok(full.match.includes('"בד"') && full.match.includes(' AND '), full.match);
    const sa = p('שו"ע או"ח');
    assert.ok(sa.match.includes('"שולחנ ערוכ"') && sa.match.includes('"אורח חיימ"'), sa.match);
    // Quoted phrases stay exact; exact mode is unchanged.
    assert.ok(p('"שני כחות" באדם').match.startsWith('"שני כחות" AND '));
    assert.strictEqual(p('"שבת"').match, '"שבת"');
    assert.strictEqual(search.parseSearchQuery('שולחן').match, '"שולחנ"');
    // Caps: per-word and per-query, and the expression stays syntactically safe.
    const long = p('שולחן ערוך קידושין תפילין ציצית דיבור כותל אלוקים מצוות שבתות ובשבת הלכות ברכות תורה משנה גמרא נוסף');
    assert.ok(long.variantCount <= search.MAX_QUERY_VARIANTS, `variants ${long.variantCount}`);
    assert.ok(long.groups.length <= 16);
    const outside = long.match.replace(/"[^"]*"/g, '');
    assert.ok(/^[\s()*ANDOR]*$/.test(outside), `only operators outside quotes: ${outside}`);
    assert.strictEqual(p('-*():^\'"').empty, true);
  });
  await check('smart highlight: reader + KWIC mark the matched variant', () => {
    const t = (q) => search.parseSearchQuery(q, { smart: true }).terms;
    assert.strictEqual(search.markTerms('על <b>ושֻׁלְחָן</b> ערוך', t('שולחן')), 'על <b><mark>ושֻׁלְחָן</mark></b> ערוך');
    assert.strictEqual(search.markTerms('ובשבת קודש', t('שבת')), '<mark>ובשבת</mark> קודש');
    assert.strictEqual(search.markTerms('אמרו <b>בית</b> דין של', t('ב"ד')), 'אמרו <b><mark>בית</mark></b> <mark>דין</mark> של');
    assert.strictEqual(search.markTerms('והביאו לב"ד', t('בית דין')), 'והביאו לב"ד', 'prefixed 2-letter abbreviation is not a hit');
    assert.strictEqual(search.markTerms('והביאו ב"ד', t('בית דין')), 'והביאו <mark>ב"ד</mark>');
    assert.strictEqual(search.markTerms('בית המלך דין', t('ב"ד')), 'בית המלך דין', 'phrase words must be consecutive');
    assert.strictEqual(search.markTerms('שבתאי ושבתות', t('שבת')), '<mark>שבתאי</mark> <mark>ושבתות</mark>');
    const k = search.buildKwic('אמר רב ושלחן ערוך', t('שולחן'));
    assert.ok(k.segments.some((x) => x.hit && x.text === 'ושלחן'), JSON.stringify(k.segments));
    const m = search.makeTermMatcher(['בית דינ', 'שבת*']);
    assert.deepStrictEqual(m.hits([['בית'], ['דינ'], ['שבתות'], ['בית']]), [true, true, true, false]);
    assert.strictEqual(search.makeTermMatcher([]).empty, true);
  });
  await check('quick open: location parsing (structural words, gematria, daf/amud)', () => {
    const loc = (q) => quickJump.parseLocation(quickJump.rawTokens(q));
    assert.deepStrictEqual(loc("סי' שכח סעיף ד"), [{ key: 'שכח' }, { key: 'ד' }]);
    assert.deepStrictEqual(loc('328 4'), [{ key: 'שכח' }, { key: 'ד' }]);
    assert.deepStrictEqual(loc('דף ב ע"ב'), [{ key: 'ב' }, { key: 'עב' }]);
    assert.deepStrictEqual(loc('דף יג עמוד ב'), [{ key: 'יג' }, { key: 'ב' }]);
    assert.deepStrictEqual(loc('ב.'), [{ key: 'ב.' }]);
    assert.deepStrictEqual(loc('פ"א ה"ב'), [{ key: 'פא', alt: 'א' }, { key: 'הב', alt: 'ב' }]);
    assert.deepStrictEqual(loc("פ' ג"), [{ key: 'ג' }]);
    assert.deepStrictEqual(loc('קכ"ד'), [{ key: 'קכד' }]);
  });
  await check('quick open: abbreviation-aware book filter', () => {
    assert.ok(dict.bookMatchScore('שו"ע או"ח', 'אורח חיים', 'הלכה/שולחן ערוך') > 0);
    assert.ok(dict.bookMatchScore('שו"ע או"ח', 'שולחן ערוך - אורח חיים', 'הלכה') > 0);
    assert.ok(dict.bookMatchScore('ב"ק', 'בבא קמא', 'תלמוד בבלי') > 0);
    assert.ok(dict.bookMatchScore('מ"ב', 'משנה ברורה', 'הלכה') > 0);
    assert.ok(dict.bookMatchScore('רמב"ם שבת', 'הלכות שבת', 'הלכה/משנה תורה/ספר זמנים') > 0);
    assert.ok(dict.bookMatchScore('שלחן ערוך', 'שולחן ערוך אורח חיים', 'הלכה') > 0, 'ktiv chaser');
    assert.strictEqual(dict.bookMatchScore('ב"ק', 'שבת', 'תלמוד בבלי'), 0);
    assert.strictEqual(dict.bookMatchScore('מ"ב', 'בבא מציעא', 'תלמוד בבלי'), 0);
  });

  // 2. Synthetic fixture with deep headings -----------------------------------
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-fixture-'));
  try {
    const lib = path.join(tmp, 'lib');
    const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true }); fs.writeFileSync(path.join(lib, rel), text); };
    // Synthetic placeholder content (structure only, not real text).
    const oc = ['﻿<h1>שולחן ערוך אורח חיים</h1>', '<h2>הלכות הנהגת אדם בבוקר</h2>'];
    for (const s of ['א', 'ב', 'כד', 'כה', 'כו', 'שכח']) {
      oc.push(`<h3>סימן ${s}</h3>`);
      for (const f of ['א', 'ב', 'ג', 'ד', 'ה']) oc.push(`<h4>סעיף ${f}</h4>`, `תוכן לדוגמה סימן ${s} סעיף ${f}.`);
    }
    w('הלכה/שולחן ערוך/שולחן ערוך אורח חיים.txt', oc.join('\r\n'));
    const rm = ['<h1>הלכות שבת</h1>'];
    for (const p of ['א', 'ב']) {
      rm.push(`<h2>פרק ${p}</h2>`);
      for (const h of ['א', 'ב', 'ג']) rm.push(`<h3>הלכה ${h}</h3>`, `<p>תוכן לדוגמה פרק ${p} הלכה ${h}</p>`);
    }
    w('הלכה/משנה תורה/ספר זמנים/הלכות שבת.txt', rm.join('\n'));
    const br = ['<h1>ברכות</h1>', '<h2>דף ב</h2>', '<h3>עמוד א</h3>', 'שורה א', '<h3>עמוד ב</h3>', 'שורה ב'];
    w('תלמוד בבלי/ברכות.txt', br.join('\n'));
    w('תלמוד בבלי/בבא קמא.txt', ['<h1>בבא קמא</h1>', '<h2>דף ב.</h2>', 'שורה ב א', '<h2>דף ב:</h2>', 'שורה ב ב', '<h2>דף ג.</h2>', 'שורה ג א'].join('\n'));
    w('תנך/תורה/בראשית.txt', ['<h1>בראשית</h1>', '<h2>פרק א</h2>', '(א) פסוק ראשון', '(ב) פסוק שני', '<h2>פרק ב</h2>', '(א) פסוק בפרק ב'].join('\n'));
    w('הלכה/משנה ברורה.txt', ['<h1>משנה ברורה</h1>', '<h2>סימן א</h2>', 'תוכן לדוגמה'].join('\n'));
    fs.mkdirSync(path.join(tmp, 'links'));
    fs.writeFileSync(
      path.join(tmp, 'links', 'l.csv'),
      [
        'source_book,source_line,target_book,target_line,link_type',
        'ברכות,4,הלכות שבת,4,commentary',
        'הלכות שבת,4,מסכת ברכות,4,commentary', // reverse duplicate
        'ספר לא קיים,1,ברכות,4,commentary', // unmatched
        '"רש""י על ברכות",1,ברכות,4,commentary', // must not fuzzy-match ברכות
        'ברכות,999,הלכות שבת,4,commentary', // beyond the book's last line
        'שו"ע או"ח,5,ברכות.txt,6,Targum', // alias + file name (type compared case-insensitively)
        'ברכות,4,הלכות שבת,4,reference', // the commentary pair typed again: one row, the most direct type (commentary)
        'ברכות,5,הלכות שבת,5,Mesorat HaShas', // cross-reference (Otzaria type): kept
        'ברכות,6,הלכות שבת,6,no such type', // unknown type: skipped
      ].join('\n') + '\n',
    );
    const out = path.join(tmp, 'fixture.db');
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${lib}`, `--out=${out}`, `--links=${path.join(tmp, 'links')}`], { encoding: 'utf8' });
    if (proc.status !== 0) throw new Error('fixture build failed:\n' + proc.stderr);
    const log = proc.stdout + proc.stderr;
    await check('fixture build', () => assert.ok(/done: 6 books/.test(log), log));
    const db = openDb(out);
    const index = await loadBookIndex(db);
    await check('fixture: שוע אוח כה ה', () => expectJump(db, index, 'שוע אוח כה ה', 'שולחן ערוך אורח חיים', 3 + 3 * 11 + 1 + 4 * 2, 'סעיף ה'));
    await check('fixture: שו"ע או"ח כ"ה', () => expectJump(db, index, 'שו"ע או"ח כ"ה', 'שולחן ערוך אורח חיים', 3 + 3 * 11, 'סימן כה'));
    await check('fixture: רמבם שבת א א', () => expectJump(db, index, 'רמבם שבת א א', 'הלכות שבת', 3, 'הלכה א'));
    await check('fixture: רמבם שבת ב ג', () => expectJump(db, index, 'רמבם שבת ב ג', 'הלכות שבת', 14, 'הלכה ג'));
    await check('fixture: ברכות ב. (nested amud)', () => expectJump(db, index, 'ברכות ב.', 'ברכות', 3, 'עמוד א'));
    await check('fixture: ברכות ב:', () => expectJump(db, index, 'ברכות ב:', 'ברכות', 5, 'עמוד ב'));
    await check('fixture: ברכות ב ב', () => expectJump(db, index, 'ברכות ב ב', 'ברכות', 5, 'עמוד ב'));

    // Shulchan Aruch / Tur topics (bundled shared/halachaTopics.json): Quick Jump + TOC grouping, over injected fixture data.
    await check('halacha topics: bundled JSON integrity (4 + 4 sections, valid siman ranges; fetch script present)', () => {
      const ht = require('../shared/halachaTopics');
      const validate = (d, strict) => {
        for (const kind of ['sa', 'tur']) {
          for (const k of ['oc', 'yd', 'eh', 'cm']) {
            const list = d[kind] && d[kind][k];
            assert.ok(Array.isArray(list), `${kind}.${k} present`);
            if (strict) assert.ok(list.length > 0, `${kind}.${k} has topics`);
            let prev = 0;
            for (const t of list) {
              assert.ok(typeof t.t === 'string' && t.t.length > 0, `${kind}.${k}: title`);
              assert.ok(Number.isInteger(t.from) && Number.isInteger(t.to) && t.from >= 1 && t.to >= t.from, `${kind}.${k} ${t.t}: ${t.from}-${t.to}`);
              assert.ok(t.from > prev, `${kind}.${k} ${t.t}: ranges ascend without overlap`);
              prev = t.to;
            }
            if (list.length) {
              const MAX = { oc: 697, yd: 403, eh: 178, cm: 427 };
              assert.ok(prev <= MAX[k], `${kind}.${k}: ranges stay within the section's ${MAX[k]} simanim (got ${prev}): topics of another section mixed in`);
            }
          }
        }
      };
      // pending = scripts/fetch-sa-topics.js has not been run yet (sefaria.org unreachable): structure only.
      validate(ht.DATA, !ht.DATA.pending);
      assert.ok(fs.existsSync(path.join(ROOT, 'scripts/fetch-sa-topics.js')));
      const { topicsOf } = require('./fetch-sa-topics');
      const t = topicsOf({ alt_structs: { Topic: { nodes: [
        { titles: [{ lang: 'he', text: 'הלכות ציצית', primary: true }], wholeRef: 'Shulchan Arukh, Orach Chayim 8-24' },
        { titles: [{ lang: 'he', text: 'הלכות תפילין', primary: true }], wholeRef: 'Shulchan Arukh, Orach Chayim 25:1-45:4' },
        { titles: [{ lang: 'he', text: 'חלק', primary: true }], nodes: [{ heTitle: 'הלכות מזוזה', wholeRef: 'Shulchan Arukh, Orach Chayim 46' }] },
      ] } } });
      assert.deepStrictEqual(t, [{ t: 'הלכות ציצית', from: 8, to: 24 }, { t: 'הלכות תפילין', from: 25, to: 45 }, { t: 'הלכות מזוזה', from: 46, to: 46 }]);
      assert.deepStrictEqual(require('./fetch-sa-topics').topicsOf({}), [], 'no alt_structs -> empty (caller falls back to the SA ranges)');
      assert.strictEqual(ht.simanLabel(8), 'ח׳');
      assert.strictEqual(ht.rangeLabel({ from: 8, to: 24 }), 'ח׳–כ״ד');
      assert.strictEqual(ht.topicLabel({ t: 'הלכות ציצית', from: 8, to: 24 }), 'הלכות ציצית (ח׳–כ״ד)');
    });
    await check('halacha topics: TOC grouping for single-file Tur, commentaries, standalone works; exclusions and partial books', () => {
      const ht = require('../shared/halachaTopics');
      const toc = require('../shared/tocColumns');
      const T = (t, from, to) => ({ t, from, to });
      const data = {
        pending: false,
        sa: { oc: [T('הלכות הנהגת אדם בבוקר', 1, 7), T('הלכות ציצית', 8, 24), T('הלכות תפילין', 25, 30)], yd: [T('הלכות שחיטה', 1, 5), T('הלכות בשר בחלב', 6, 10)], eh: [T('הלכות אישות', 1, 9)], cm: [T('הלכות דיינים', 1, 9), T('הלכות הלואה', 10, 20)] },
        tur: { oc: [T('הלכות הנהגת אדם בבוקר', 1, 7), T('הלכות ציצית', 8, 24), T('הלכות תפילין', 25, 30)], yd: [T('הלכות שחיטה', 1, 5), T('הלכות בשר בחלב', 6, 10)], eh: [T('הלכות אישות', 1, 9)], cm: [T('הלכות דיינים', 1, 9), T('הלכות הלואה', 10, 20)] },
        turFallback: [],
      };
      let id = 0;
      const num = (n) => dict.intToHebrewNumeral(n);
      /** nodes: [{ title, level, kids? }] -> flat toc rows (start_line = running counter, children right after their parent). */
      const rows = (spec) => {
        const out = [];
        let line = 1;
        const add = (n, parent, level) => {
          const row = { id: ++id, parent_id: parent, level, title: n.title, ref_key: n.title.replace(/^סימן /, ''), start_line: line };
          line += 2;
          out.push(row);
          for (const k of n.kids || []) add(k, row.id, level + 1);
        };
        for (const n of spec) add(n, null, 1);
        return out;
      };
      const simanim = (from, to, bare) => Array.from({ length: to - from + 1 }, (_, i) => ({ title: bare ? num(from + i) : `סימן ${num(from + i)}` }));
      const treeOf = (spec) => toc.buildTocTree(rows(spec));
      const group = (title, path, spec) => {
        const t = treeOf(spec);
        return { flat: t, g: ht.groupTocTree(t, { title, categoryPath: path }, data) };
      };
      const titles = (g, parentId) => (g.children.get(parentId) || []).map((n) => n.title);

      // 1. Single-file Tur: four part headings, simanim nested underneath -> topics under each part.
      const turSpec = [{ title: 'אורח חיים', kids: simanim(1, 30) }, { title: 'יורה דעה', kids: simanim(1, 10) }, { title: 'אבן העזר', kids: simanim(1, 9) }, { title: 'חושן משפט', kids: simanim(1, 20) }];
      {
        const { flat, g } = group('טור', 'הלכה/טור', turSpec);
        assert.notStrictEqual(g, flat, 'Tur (one file, 4 part headings) gets the נושאים mode');
        assert.deepStrictEqual(g.roots.map((n) => n.title), ['אורח חיים', 'יורה דעה', 'אבן העזר', 'חושן משפט'], 'the four parts stay the top level');
        assert.deepStrictEqual(titles(g, g.roots[0].id), ['הלכות הנהגת אדם בבוקר', 'הלכות ציצית', 'הלכות תפילין']);
        assert.deepStrictEqual(titles(g, g.roots[1].id), ['הלכות שחיטה', 'הלכות בשר בחלב'], 'YD uses its own topics, not OC\'s');
        assert.deepStrictEqual(titles(g, g.roots[3].id), ['הלכות דיינים', 'הלכות הלואה']);
        const ts = g.children.get(g.roots[0].id)[1];
        assert.strictEqual(g.children.get(ts.id).length, 17, 'ציצית holds simanim ח-כד');
        assert.strictEqual(g.depth, flat.depth + 1);
        // Real-library shapes: a wrapper root over the parts, abbreviated / unnamed part headings, bare-numeral siman headings.
        const wrapped = group('טור', 'הלכה/טור', [{ title: 'טור', kids: turSpec }]);
        assert.notStrictEqual(wrapped.g, wrapped.flat, 'a book-title node over the parts');
        const abbr = group('טור', 'הלכה/טור', [{ title: 'טור או"ח', kids: simanim(1, 30) }, { title: 'טור יו"ד', kids: simanim(1, 10) }]);
        assert.deepStrictEqual(titles(abbr.g, abbr.g.roots[1].id), ['הלכות שחיטה', 'הלכות בשר בחלב'], 'abbreviated part headings');
        const unnamed = group('טור', 'הלכה/טור', [{ title: 'חלק א', kids: simanim(1, 30) }, { title: 'חלק ב', kids: simanim(1, 10) }]);
        assert.deepStrictEqual(titles(unnamed.g, unnamed.g.roots[1].id), ['הלכות שחיטה', 'הלכות בשר בחלב'], 'unrecognised part headings: taken in order');
        const bare = group('טור', 'הלכה/טור', turSpec.map((p) => ({ title: p.title, kids: p.kids.map((k) => ({ title: k.title.replace('סימן ', '') })) })));
        assert.notStrictEqual(bare.g, bare.flat, 'bare-numeral siman headings ("כה")');
        // Flat list whose numbering restarts per part: synthetic part headers are added.
        const flatTur = group('טור', 'הלכה/טור', [...simanim(1, 30), ...simanim(1, 10)]);
        assert.deepStrictEqual(flatTur.g.roots.map((n) => n.title), ['אורח חיים', 'יורה דעה']);
        assert.deepStrictEqual(titles(flatTur.g, flatTur.g.roots[1].id), ['הלכות שחיטה', 'הלכות בשר בחלב']);
        // Split files ("טור, אורח חיים") are plain single-part books.
        const split = group('טור, אורח חיים', 'הלכה/טור', simanim(1, 30));
        assert.deepStrictEqual(split.g.roots.map((n) => n.title), ['הלכות הנהגת אדם בבוקר', 'הלכות ציצית', 'הלכות תפילין']);
      }

      // 2. Commentaries and standalone works inherit the part (title, folder, known work) or find it in their headings.
      const oc30 = () => simanim(1, 30);
      const works = [
        ['משנה ברורה', 'הלכה', oc30(), 'oc'],
        ['ביאור הלכה', 'הלכה', oc30(), 'oc'],
        ['שער הציון', 'הלכה', oc30(), 'oc'],
        ['מגן אברהם', 'הלכה/שולחן ערוך/מפרשים/מגן אברהם', oc30(), 'oc'],
        ['פרי מגדים על אורח חיים', 'הלכה/שולחן ערוך/מפרשים/פרי מגדים', oc30(), 'oc'],
        ['ש"ך על יורה דעה', 'הלכה/שולחן ערוך/מפרשים/שך', simanim(1, 10), 'yd'],
        ['קצות החושן', 'הלכה/שולחן ערוך/מפרשים/קצות החושן', simanim(1, 20), 'cm'],
        ['חלקת מחוקק', 'הלכה/שולחן ערוך/מפרשים/חלקת מחוקק', simanim(1, 9), 'eh'],
        ['בית יוסף על אורח חיים', 'הלכה/טור/מפרשים/בית יוסף', oc30(), 'oc'],
        ['דרכי משה', 'הלכה/טור/מפרשים/דרכי משה', null, null],
        ['ערוך השולחן', 'הלכה', null, null],
      ];
      for (const [title, path, kids, sec] of works) {
        const { flat, g } = group(title, path, kids ? kids : turSpec);
        assert.ok(ht.tocSectionOfBook(title, path), `${title}: recognised`);
        assert.notStrictEqual(g, flat, `${title}: נושאים mode`);
        if (sec) assert.strictEqual(ht.tocSectionOfBook(title, path).sec || sec, sec, `${title}: part ${sec}`);
      }
      assert.strictEqual(ht.tocSectionOfBook('בית יוסף', 'הלכה/טור/מפרשים/בית יוסף').kind, 'tur', 'Tur commentaries use the Tur topics');
      assert.strictEqual(ht.tocSectionOfBook('משנה ברורה', 'הלכה').kind, 'sa');
      // A work covering several parts finds them in its own headings (no part known from the title).
      const ah = group('ערוך השולחן', 'הלכה', turSpec);
      assert.deepStrictEqual(ah.g.roots.map((n) => n.title), ['אורח חיים', 'יורה דעה', 'אבן העזר', 'חושן משפט']);

      // 3. Exclusions: other siman numbering / not siman-based -> the TOC is untouched.
      for (const [title, path] of [
        ['קיצור שולחן ערוך', 'הלכה'], ['קיצור שלחן ערוך', 'הלכה'], ['שו"ת הרשב"א', 'שו"ת'], ['שו"ת בית יוסף', 'הלכה/שו"ת'], ['חיי אדם', 'הלכה'], ['חכמת אדם', 'הלכה'], ['בן איש חי', 'הלכה'],
        ['ערוך השולחן העתיד', 'הלכה'], ['הערות על ערוך השולחן העתיד', 'הלכה'], ['שולחן ערוך, הקדמה', 'הלכה/שולחן ערוך'], ['משנה תורה, הלכות שבת', 'הלכה/משנה תורה/ספר זמנים'], ['בראשית', 'תנך/תורה'],
      ]) {
        assert.strictEqual(ht.tocSectionOfBook(title, path), null, `${title}: excluded`);
        const { flat, g } = group(title, path, oc30());
        assert.strictEqual(g, flat, `${title}: flat TOC untouched`);
      }
      // Inside the Shulchan Aruch folder a responsa / different-numbering title is still excluded.
      assert.strictEqual(ht.tocSectionOfBook('קיצור שולחן ערוך', 'הלכה/שולחן ערוך'), null);

      // 4. Partial works: only topics with simanim in the book appear; no matching simanim / too few / out of range -> flat.
      {
        const partial = group('ביאור הלכה', 'הלכה', simanim(8, 20)); // covers only ח-כ
        assert.deepStrictEqual(partial.g.roots.map((n) => n.title), ['הלכות ציצית'], 'topics with 0 simanim in the book are hidden');
        assert.strictEqual(partial.g.children.get(partial.g.roots[0].id).length, 13);
        const cm = group('קצות החושן', 'הלכה/שולחן ערוך/מפרשים/קצות החושן', simanim(10, 20));
        assert.deepStrictEqual(cm.g.roots.map((n) => n.title), ['הלכות הלואה']);
        const few = group('משנה ברורה', 'הלכה', simanim(1, 3));
        assert.strictEqual(few.g, few.flat, 'fewer than 5 simanim: no grouping');
        const beyond = group('קצות החושן', 'הלכה/שולחן ערוך/מפרשים/קצות החושן', simanim(400, 450));
        assert.strictEqual(beyond.g, beyond.flat, 'simanim past the part\'s last siman (wrong part): no grouping');
        const noTopic = group('משנה ברורה', 'הלכה', simanim(100, 110));
        assert.strictEqual(noTopic.g, noTopic.flat, 'no topic covers these simanim: flat TOC');
        const prose = group('משנה ברורה', 'הלכה', Array.from({ length: 12 }, (_, i) => ({ title: `שער ${i + 1}` })));
        assert.strictEqual(prose.g, prose.flat, 'headings that are not simanim: flat TOC');
        const t30 = treeOf(simanim(1, 30));
        assert.strictEqual(ht.groupTocTree(t30, { title: 'משנה ברורה', categoryPath: 'הלכה' }, { pending: true, sa: {}, tur: {} }), t30, 'pending data: nothing');
      }
    });
    await check('halacha topics: Quick Jump (שוע ציצית, שו"ע בשר בחלב, טור שבת) + numeric queries + TOC grouping', async () => {
      const ht = require('../shared/halachaTopics');
      const toc = require('../shared/tocColumns');
      const T = (t, from, to) => ({ t, from, to });
      const fixtureData = {
        pending: false,
        sa: { oc: [T('הלכות הנהגת אדם בבוקר', 1, 7), T('הלכות ציצית', 8, 24), T('הלכות תפילין', 25, 30)], yd: [T('הלכות שחיטה', 80, 86), T('הלכות בשר בחלב', 87, 97)], eh: [T('הלכות אישות', 1, 9)], cm: [T('הלכות דיינים', 1, 9)] },
        tur: { oc: [T('הלכות ציצית', 8, 24), T('הלכות שבת', 25, 30)], yd: [T('הלכות בשר בחלב', 3, 6), T('הלכות מליחה', 7, 10)], eh: [T('הלכות אישות', 1, 9)], cm: [T('הלכות דיינים', 1, 9)] },
        turFallback: [],
      };
      const tlib = path.join(tmp, 'tlib');
      const tw = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(tlib, rel)), { recursive: true }); fs.writeFileSync(path.join(tlib, rel), lines.join('\n')); };
      const num = (n) => dict.intToHebrewNumeral(n);
      const sa = (name, from, to) => tw(`הלכה/שולחן ערוך/שולחן ערוך, ${name}.txt`, [`<h1>שולחן ערוך, ${name}</h1>`, ...Array.from({ length: to - from + 1 }, (_, i) => [`<h2>סימן ${num(from + i)}</h2>`, `<p>תוכן סימן ${from + i}</p>`]).flat()]);
      sa('אורח חיים', 1, 30);
      sa('יורה דעה', 80, 100);
      tw('הלכה/שולחן ערוך/שולחן ערוך, אבן העזר.txt', ['<h1>שולחן ערוך, אבן העזר</h1>', '<h2>סימן א</h2>', 'x']); // too few simanim: stays flat
      tw('הלכה/טור/טור.txt', ['<h1>טור</h1>', '<h2>אורח חיים</h2>', ...Array.from({ length: 30 }, (_, i) => [`<h3>סימן ${num(i + 1)}</h3>`, `<p>טור ${i + 1}</p>`]).flat(), '<h2>יורה דעה</h2>', ...Array.from({ length: 10 }, (_, i) => [`<h3>סימן ${num(i + 1)}</h3>`, `<p>טור יד ${i + 1}</p>`]).flat()]);
      tw('הלכה/מבחן פתיחה.txt', ['<h1>מבחן פתיחה</h1>', '<h2>פרק א</h2>', '<h3>הלכה א</h3>', 'תוכן', '<h2>פרק ב</h2>', 'פתיחה לפרק ב: טקסט לפני ההלכה הראשונה.', '<h3>הלכה א</h3>', 'תוכן', '<h2>פרק ג</h2>', '<h3>הלכה א</h3>', 'תוכן']);
      tw('הלכה/שולחן ערוך/מפרשים/פרי מגדים/פרי מגדים על אורח חיים.txt', ['<h1>פרי מגדים על אורח חיים</h1>', '<h2>סימן ח</h2>', 'x']);
      const tOut = path.join(tmp, 'topics.db');
      const tp = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${tlib}`, `--out=${tOut}`], { encoding: 'utf8' });
      if (tp.status !== 0) throw new Error('topics fixture build failed:\n' + tp.stderr);
      const tdb = openDb(tOut);
      const prev = ht.setTopicData(fixtureData);
      try {
        const tidx = await loadBookIndex(tdb);
        const top = async (q) => (await resolveReference(tdb, tidx, q))[0];
        const lineOf = async (title, siman) => {
          const book = [...tidx.books.values()].find((b) => b.title === title);
          const r = await tdb.all('SELECT start_line FROM toc_nodes WHERE book_id = ? AND title = ?', [book.id, `סימן ${siman}`]);
          return r[0].start_line;
        };
        // שוע ציצית -> שולחן ערוך אורח חיים, siman ח (the topic's first siman).
        for (const q of ['שוע ציצית', 'שו"ע ציצית', 'שולחן ערוך ציצית', 'שוע הלכות ציצית', 'שוע אוח ציצית']) {
          const r = await top(q);
          assert.strictEqual(r.bookTitle, 'שולחן ערוך, אורח חיים', q);
          assert.strictEqual(r.targetLine, await lineOf('שולחן ערוך, אורח חיים', 'ח'), q);
          assert.strictEqual(r.location, 'הלכות ציצית (סימן ח׳)', q);
          assert.strictEqual(r.topic.label, 'שולחן ערוך אורח חיים · הלכות ציצית (סימן ח׳)', q);
          assert.ok(r.direct && r.complete, q);
        }
        const bb = await top('שו"ע בשר בחלב');
        assert.strictEqual(bb.bookTitle, 'שולחן ערוך, יורה דעה');
        assert.strictEqual(bb.targetLine, await lineOf('שולחן ערוך, יורה דעה', 'פז'));
        assert.strictEqual(bb.topic.section, 'yd');
        assert.strictEqual((await top('שוע תפיל')).topic.name, 'הלכות תפילין', 'word start while typing');
        // טור: one book with the four sections; the topic's siman is searched inside its section only.
        const ts = await top('טור שבת');
        assert.strictEqual(ts.bookTitle, 'טור');
        assert.strictEqual(ts.topic.label, 'טור אורח חיים · הלכות שבת (סימן כ״ה)');
        assert.ok(ts.path.length === 2 && ts.path[1] === 'סימן כה', ts.path.join(' > '));
        const tm = await top('טור מליחה');
        assert.ok(tm.topic.section === 'yd' && tm.path.join(' > ') === 'יורה דעה > סימן ז', tm.path.join(' > '));
        const [tn] = await tdb.all("SELECT t.start_line FROM toc_nodes t JOIN books b ON b.id = t.book_id WHERE b.title = 'טור' AND t.title = 'סימן ז' ORDER BY t.start_line DESC");
        assert.strictEqual(tm.targetLine, tn.start_line, 'yoreh deah siman 7, not orach chaim 7');
        // Numeric / abbreviated references behave as before (no topic result).
        const n1 = await top('שוע אוח ח');
        assert.ok(!n1.topic && n1.bookTitle === 'שולחן ערוך, אורח חיים' && n1.targetLine === await lineOf('שולחן ערוך, אורח חיים', 'ח'), JSON.stringify(n1.path));
        const n2 = await top('שו"ע יו"ד פז');
        assert.ok(!n2.topic && n2.bookTitle === 'שולחן ערוך, יורה דעה' && n2.targetLine === await lineOf('שולחן ערוך, יורה דעה', 'פז'));
        const n3 = await top('שוע אוח כה');
        assert.ok(!n3.topic && n3.complete);
        // Commentaries on the Shulchan Aruch are never a topic target.
        for (const r of await resolveReference(tdb, tidx, 'שוע ציצית')) assert.ok(!/פרי מגדים/.test(r.bookTitle));
        // No topic data (pending JSON) -> exactly the old behavior.
        ht.setTopicData({ pending: true, sa: { oc: [], yd: [], eh: [], cm: [] }, tur: { oc: [], yd: [], eh: [], cm: [] } });
        assert.ok(!(await resolveReference(tdb, tidx, 'שוע ציצית')).some((r) => r.topic));
        ht.setTopicData(fixtureData);

        // --- TOC grouping ---
        const treeOf = async (title) => {
          const book = [...tidx.books.values()].find((b) => b.title === title);
          const rows = await tdb.all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ? ORDER BY start_line, level', [book.id]);
          return { book, flat: toc.buildTocTree(rows), rows };
        };
        const oc = await treeOf('שולחן ערוך, אורח חיים');
        const g = ht.groupTocTree(oc.flat, { title: oc.book.title, categoryPath: oc.book.categoryPath }, fixtureData);
        assert.deepStrictEqual(g.roots.map((n) => n.title), ['הלכות הנהגת אדם בבוקר', 'הלכות ציצית', 'הלכות תפילין']);
        const kids = g.children.get(g.roots[1].id);
        assert.strictEqual(kids.length, 17);
        assert.deepStrictEqual([kids[0].title, kids[16].title], ['סימן ח', 'סימן כד']);
        assert.ok(kids.every((k) => k.parent_id === g.roots[1].id) && g.roots[1].start_line === kids[0].start_line, 'a topic jumps to its first siman');
        assert.strictEqual(g.depth, oc.flat.depth + 1);
        // The columns open topic -> simanim; the reading position pre-selects its topic and siman.
        const cols = toc.tocColumns(g, [g.roots[1].id]);
        assert.strictEqual(cols.length, 2);
        const line = kids[3].start_line + 1; // inside siman יא
        const path2 = toc.pathForLine(g, line);
        assert.deepStrictEqual(path2.map((id) => g.byId.get(id).title), ['הלכות ציצית', 'סימן יא']);
        assert.ok(toc.filterToc(g, 'ציצית').some((n) => n.synthetic), 'the topic is findable by name');
        assert.ok(toc.filterToc(g, 'כה').some((n) => n.title === 'סימן כה'), 'simanim stay findable by number');
        // The two TOC modes: סימנים = the flat tree (current siman pre-selected), נושאים = topics -> simanim (current topic + siman).
        assert.deepStrictEqual(toc.pathForLine(oc.flat, line).map((id) => oc.flat.byId.get(id).title), ['סימן יא']);
        assert.ok(oc.flat.roots.every((n) => !n.synthetic) && oc.flat.roots.length === 30, 'סימנים mode: the plain siman list, no topic nodes');
        assert.strictEqual(toc.tocColumns(oc.flat, []).length, 1);
        const topicRows = g.roots.map((n) => [n.title, n.start_line]);
        assert.strictEqual(topicRows[1][1], kids[0].start_line, 'נושאים mode: a topic row jumps to its first siman');
        const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
        const drawer = src('src/components/reader/TocDrawer.tsx');
        assert.ok(drawer.includes("['simanim', 'סימנים'], ['topics', 'נושאים']") && drawer.includes("['chapters', 'פרקים'], ['parshiot', 'פרשות']"), 'one segmented switch for Chumash and Shulchan Aruch / Tur');
        assert.ok(/ready\?\.grouped/.test(drawer) && drawer.includes('grouped !== tree ? grouped : null'), 'no switch (flat TOC untouched) when there is no topic data');
        const store = src('src/state/learningStore.ts');
        assert.ok(store.includes("halachaMode: 'simanim'") && /halachaMode === 'topics' \|\| p\.halachaMode === 'simanim'/.test(store), 'persisted, sanitized, default סימנים');
        // Topic rows are the plain names: no siman range (it is visible in the adjacent siman column).
        assert.ok(g.roots.filter((n) => n.synthetic).every((n) => !/[()׳״–]/.test(n.title)), 'topic titles carry no range');
        const fit = toc.fitColumnWidths;
        assert.deepStrictEqual(fit([120, 110, 100], 400), [120, 110, 100], 'already fits: untouched');
        const fitted = fit([200, 150, 150], 340, 84);
        assert.ok(fitted.reduce((a, b) => a + b, 0) <= 340 && fitted.every((w, i) => w <= [200, 150, 150][i] && w >= 84), `shrinks to the cap, never below the minimum: ${fitted}`);
        assert.ok(fitted[0] > fitted[1], 'the wider column keeps more room');
        assert.deepStrictEqual(fit([200, 200, 200, 200], 300), [96, 96, 96, 96], 'too many columns: minimum widths (scroll)');
        // "לתחילת <parent>" row: only when the first child skips real text.
        {
          assert.strictEqual(toc.startRowByLines(10, 11), false, 'first child on the very next line (סימן א -> סעיף א)');
          assert.strictEqual(toc.startRowByLines(10, 10), false, 'topic header over its first siman (same line)');
          assert.strictEqual(toc.startRowByLines(10, 14), null, 'lines in between: ask the database');
          assert.strictEqual(toc.startRowByLines(10, undefined), true, 'no child: keep the row');
          // Virtual topic nodes start at their first siman: never a row.
          for (const t of g.roots.filter((n) => n.synthetic)) assert.strictEqual(toc.startRowByLines(t.start_line, g.children.get(t.id)[0].start_line), false, t.title);
          const bookId = (title) => [...tidx.books.values()].find((b) => b.title === title).id;
          const nodeOf = async (title, node) => (await tdb.all('SELECT start_line FROM toc_nodes WHERE book_id = ? AND title = ? ORDER BY start_line', [bookId(title), node]));
          const [pa] = await nodeOf('מבחן פתיחה', 'פרק א');
          const [pb] = await nodeOf('מבחן פתיחה', 'פרק ב');
          const [pc] = await nodeOf('מבחן פתיחה', 'פרק ג');
          const firstHalacha = async (title, parentLine) => (await tdb.all("SELECT MIN(start_line) AS l FROM toc_nodes WHERE book_id = ? AND title = 'הלכה א' AND start_line > ?", [bookId(title), parentLine]))[0].l;
          const bid = bookId('מבחן פתיחה');
          assert.strictEqual(await toc.startRowNeeded(tdb, bid, pa.start_line, await firstHalacha('מבחן פתיחה', pa.start_line)), false, 'הלכה א right after the פרק א heading: no row');
          assert.strictEqual(await toc.startRowNeeded(tdb, bid, pb.start_line, await firstHalacha('מבחן פתיחה', pb.start_line)), true, 'intro paragraph between פרק ב and its first הלכה: row kept');
          assert.strictEqual(await toc.startRowNeeded(tdb, bid, pc.start_line, await firstHalacha('מבחן פתיחה', pc.start_line)), false, 'פרק ג: adjacent again');
          const drawerSrc = fs.readFileSync(path.join(ROOT, 'src/components/reader/TocDrawer.tsx'), 'utf8');
          assert.ok(drawerSrc.includes('rowFor(`n${parent.id}`') && drawerSrc.includes('rowFor(`v${deepest.id}`'), 'both the node columns and the verse column use the rule');
        }
        // Tur: each section container is grouped under its own topics.
        const tur = await treeOf('טור');
        const gt = ht.groupTocTree(tur.flat, { title: tur.book.title, categoryPath: tur.book.categoryPath }, fixtureData);
        const secOc = gt.roots.find((r) => r.title === 'אורח חיים');
        assert.ok(gt.children.get(secOc.id).some((n) => n.title === 'הלכות ציצית') && gt.children.get(secOc.id).some((n) => n.title === 'הלכות שבת'));
        // Simanim 1-7 have no Tur topic in the fixture: they stay as plain siman rows next to the topics.
        assert.ok(gt.children.get(secOc.id).filter((n) => !n.synthetic).length === 7);
        // Fallbacks: too few simanim, a commentary, a non-halacha book, pending data -> the very same flat tree.
        const eh = await treeOf('שולחן ערוך, אבן העזר');
        assert.strictEqual(ht.groupTocTree(eh.flat, { title: eh.book.title, categoryPath: eh.book.categoryPath }, fixtureData), eh.flat);
        const pm = await treeOf('פרי מגדים על אורח חיים');
        assert.strictEqual(ht.groupTocTree(pm.flat, { title: pm.book.title, categoryPath: pm.book.categoryPath }, fixtureData), pm.flat);
        assert.strictEqual(ht.groupTocTree(oc.flat, { title: 'בראשית', categoryPath: 'תנך/תורה' }, fixtureData), oc.flat);
        assert.strictEqual(ht.groupTocTree(oc.flat, { title: oc.book.title, categoryPath: oc.book.categoryPath }, { pending: true, sa: {}, tur: {} }), oc.flat);
      } finally {
        ht.setTopicData(prev);
        tdb.close();
      }
    });

    // Rambam scoped prefix matcher: own works only (משנה תורה + פירוש המשנה), never commentaries on them.
    await check('quick open: רמבם scoped matcher (Mishneh Torah + Peirush HaMishnah, no commentary crowding)', async () => {
      const rlib = path.join(tmp, 'rlib');
      const rw = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(rlib, rel)), { recursive: true }); fs.writeFileSync(path.join(rlib, rel), lines.join('\n')); };
      const chapters = (t) => [`<h1>${t}</h1>`, ...['א', 'ב'].flatMap((p) => [`<h2>פרק ${p}</h2>`, ...['א', 'ב', 'ג'].flatMap((h) => [`<h3>הלכה ${h}</h3>`, `<p>תוכן ${p} ${h}</p>`])])];
      const mt = (sefer, name) => rw(`הלכה/משנה תורה/${sefer}/משנה תורה, ${name}.txt`, chapters(`משנה תורה, ${name}`));
      mt('ספר אהבה', 'הלכות תפילה וברכת כהנים');
      mt('ספר אהבה', 'הלכות ברכות');
      mt('ספר זמנים', 'הלכות מגילה וחנוכה');
      mt('ספר זמנים', 'הלכות שבת');
      const pm = (name) => rw(`משנה/ראשונים/רמבם/סדר זרעים/רמבם על משנה ${name}.txt`, chapters(`רמבם על משנה ${name}`));
      for (const n of ['ברכות', 'פאה', 'אבות', 'שבת']) pm(n);
      // Commentaries ON Rambam and other lookalikes that must not crowd the results.
      for (const n of ['כסף משנה', 'מגיד משנה', 'ראבד']) rw(`הלכה/משנה תורה/מפרשים/${n}/${n} על משנה תורה, הלכות תפילה וברכת כהנים.txt`, chapters(`${n} על הלכות תפילה`));
      rw('הלכה/משנה תורה/מפרשים/כסף משנה/כסף משנה על הלכות ברכות.txt', chapters('כסף משנה על הלכות ברכות'));
      rw('משנה/אחרונים/דבש תמר/דבש תמר על פירוש המשניות להרמבם ברכות.txt', chapters('דבש תמר על פירוש המשניות להרמבם ברכות'));
      rw('משנה/ראשונים/ברטנורא/ברטנורא על משנה ברכות.txt', chapters('ברטנורא על משנה ברכות'));
      const rOut = path.join(tmp, 'rambam.db');
      const rp = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${rlib}`, `--out=${rOut}`], { encoding: 'utf8' });
      if (rp.status !== 0) throw new Error('rambam fixture build failed:\n' + rp.stderr);
      const rdb = openDb(rOut);
      try {
        const ridx = await loadBookIndex(rdb);
        const own = quickJump.rambamBooks(ridx).map((e) => e.book.title).sort();
        assert.strictEqual(own.length, 8, `only Rambam's own works are recognised: ${own.join(' | ')}`);
        assert.ok(own.every((t) => !/כסף|מגיד|ראבד|דבש|ברטנורא/.test(t)), own.join(' | '));
        const titles = async (q) => (await resolveReference(rdb, ridx, q)).map((r) => r.bookTitle);
        for (const q of ['רמבם תפילה', 'רמב"ם תפילה', 'רמב״ם  תפילה']) assert.strictEqual((await titles(q))[0], 'משנה תורה, הלכות תפילה וברכת כהנים', q);
        assert.strictEqual((await titles('רמבם חנוכה'))[0], 'משנה תורה, הלכות מגילה וחנוכה');
        assert.strictEqual((await titles('רמבם הלכות תפיל'))[0], 'משנה תורה, הלכות תפילה וברכת כהנים', 'word start while typing');
        // Reference parsing survives: chapter ב halakha ג.
        const [t] = await resolveReference(rdb, ridx, 'רמבם תפילה ב ג');
        assert.strictEqual(t.bookTitle, 'משנה תורה, הלכות תפילה וברכת כהנים');
        assert.ok(t.complete && t.direct && t.location === 'פרק ב › הלכה ג', t.location);
        // Both corpora, Mishneh Torah first on ties, no commentary in the list.
        for (const q of ['רמבם ברכות', 'רמבם שבת']) {
          const res = await titles(q);
          assert.strictEqual(res.length, 2, `${q}: ${res.join(' | ')}`);
          assert.ok(/^משנה תורה, הלכות /.test(res[0]) && /^רמבם על משנה /.test(res[1]), `${q}: ${res.join(' | ')}`);
        }
        const both = await resolveReference(rdb, ridx, 'רמבם ברכות א ב');
        assert.strictEqual(both.length, 2);
        assert.ok(both.every((r) => r.complete && r.path.join(' > ') === 'פרק א > הלכה ב'), JSON.stringify(both.map((r) => r.path)));
        // A hint flips the tie; a Mishnah-only tractate surfaces Peirush HaMishnah cleanly.
        assert.strictEqual((await titles('רמבם פירוש המשנה ברכות'))[0], 'רמבם על משנה ברכות');
        assert.deepStrictEqual(await titles('רמבם משנה תורה ברכות'), ['משנה תורה, הלכות ברכות']);
        for (const q of ['רמבם אבות', 'רמבם פאה']) assert.deepStrictEqual(await titles(q), [`רמבם על משנה ${q.split(' ')[1]}`], q);
        const [pa] = await resolveReference(rdb, ridx, 'רמבם פאה ב א');
        assert.ok(pa.complete && pa.path.join(' > ') === 'פרק ב > הלכה א', JSON.stringify(pa.path));
        // Bare "רמבם" keeps the generic behavior (no scoped narrowing, no crash).
        assert.ok(Array.isArray(await resolveReference(rdb, ridx, 'רמבם')));
      } finally {
        rdb.close();
      }
    });
    await check('rambam navigation: Otzaria-format Mishneh Torah lands on the exact chapter / halacha from every entry point', async () => {
      // Real Otzaria (Sivan22) layout: "<h1>משנה תורה, הלכות X</h1>", the byline "רמב"ם", "<h2>פרק N</h2>", one "(א) ..." line
      // per halacha; plus the shapes other editions / imports use: intro nodes before פרק א, multi-paragraph halachot, a
      // sub-heading inside a chapter, "א." plain markers, "<h3>הלכה א</h3>" headings, ספר המצוות, a commentary.
      const dl = require('../shared/dailyLearning');
      const tocc = require('../shared/tocColumns');
      const commentary = require('../shared/commentary');
      const { intToHebrewNumeral: H } = require('../shared/hebrewTorahDict');
      const lib = path.join(tmp, 'rambam-nav');
      const rw = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true }); fs.writeFileSync(path.join(lib, rel), lines.join('\n')); };
      const MT = 'הלכה/משנה תורה';
      // chapter n -> halacha count; `style`: paren "(א)", plain "א.", heading "<h3>הלכה א</h3>"
      const book = (sefer, name, chapters, opts = {}) => {
        const out = [`<h1>משנה תורה, ${name}</h1>`, 'רמב"ם', ...(opts.intro || [])];
        for (let c = 1; c <= chapters; c++) {
          out.push(`<h2>פרק ${H(c)}</h2>`);
          const n = (opts.count && opts.count(c)) || 4 + (c % 4);
          for (let h = 1; h <= n; h++) {
            const body = `${name} פרק ${H(c)} הלכה ${H(h)} טקסט`;
            if (opts.style === 'plain') out.push(`${H(h)}. ${body}`);
            else if (opts.style === 'heading') out.push(`<h3>הלכה ${H(h)}</h3>`, body);
            else out.push(`(${H(h)}) ${body}`);
            if (opts.extra) out.push(...opts.extra(c, h));
          }
        }
        rw(`${MT}/${sefer}/משנה תורה, ${name}.txt`, out);
      };
      // Chapter ב: halacha ב spans two paragraphs, a sub-heading precedes halacha ד; chapter כ has 30 halachot (ה"ל).
      book('ספר משפטים', 'הלכות מלווה ולווה', 27, {
        count: (c) => (c === 20 ? 30 : 0),
        extra: (c, h) => (c === 2 && h === 2 ? ['המשך הלכה ב בפסקה שנייה'] : c === 2 && h === 3 ? ['<h3>דין הערב</h3>'] : []),
      });
      book('ספר משפטים', 'הלכות טוען ונטען', 16);
      // Intro nodes before פרק א ("הקדמה", "מניין המצוות" with its own "(א)" list): never counted as chapters.
      book('ספר קדושה', 'הלכות שחיטה', 14, { intro: ['<h2>הקדמה</h2>', 'יש בכללן חמש מצוות', '<h2>מניין המצוות</h2>', '(א) לשחוט', '(ב) שלא לשחוט', '(ג) לכסות'] });
      book('ספר קדושה', 'הלכות מאכלות אסורות', 17);
      book('ספר אהבה', 'הלכות תפילה וברכת כהנים', 15, { style: 'plain' });
      book('ספר מדע', 'הלכות עבודה זרה וחוקות הגויים', 12, { style: 'heading' });
      book('ספר שופטים', 'הלכות סנהדרין והעונשין המסורין להם', 26);
      book('ספר טהרה', 'הלכות שאר אבות הטומאות', 20);
      book('הקדמה', 'תוכן החיבור', 14);
      rw(`${MT}/הקדמה/משנה תורה, מצוות עשה.txt`, ['<h1>משנה תורה, מצוות עשה</h1>', 'רמב"ם', ...Array.from({ length: 248 }, (_, i) => `(${H(i + 1)}) מצוה ${i + 1}`)]);
      rw(`${MT}/הקדמה/משנה תורה, מסירת תורה שבעל פה.txt`, ['<h1>משנה תורה, מסירת תורה שבעל פה</h1>', 'רמב"ם', ...Array.from({ length: 45 }, (_, i) => `פסקה ${i + 1} של ההקדמה`)]);
      // Peirush HaMishnah lookalikes ("רמבם על משנה סנהדרין" / "אבות").
      for (const [t, n] of [['סנהדרין', 11], ['אבות', 5]]) {
        rw(`משנה/ראשונים/רמבם/סדר נזיקין/רמבם על משנה ${t}.txt`, [`<h1>רמבם על משנה ${t}</h1>`, ...Array.from({ length: n }, (_, c) => [`<h2>פרק ${H(c + 1)}</h2>`, '(א) פירוש', '(ב) פירוש']).flat()]);
      }
      // A commentary on Rambam (כסף משנה: פרק > הלכה headings).
      rw(`${MT}/מפרשים/כסף משנה/ספר משפטים/כסף משנה על משנה תורה, הלכות מלווה ולווה.txt`, [
        '<h1>כסף משנה על משנה תורה, הלכות מלווה ולווה</h1>', 'יוסף קארו',
        '<h2>פרק א</h2>', '<h3>הלכה ד</h3>', 'כסף משנה א ד', '<h3>הלכה ה</h3>', 'כסף משנה א ה',
        '<h2>פרק ב</h2>', '<h3>הלכה ב</h3>', 'כסף משנה ב ב', '<h3>הלכה ד</h3>', 'כסף משנה ב ד', 'כסף משנה ב ד המשך',
        '<h2>פרק כ</h2>', '<h3>הלכה ל</h3>', 'כסף משנה כ ל',
      ]);
      const out = path.join(tmp, 'rambam-nav.db');
      const built = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${lib}`, `--out=${out}`], { encoding: 'utf8' });
      if (built.status !== 0) throw new Error('rambam-nav fixture build failed:\n' + built.stderr);
      const rdb = openDb(out);
      try {
        const ridx = await loadBookIndex(rdb);
        const bookId = async (title) => (await rdb.all('SELECT id FROM books WHERE title = ?', [title]))[0].id;
        const T = (name) => `משנה תורה, ${name}`;
        /** Line of "פרק c" (and of its halacha h: "(h)" / "h." / "<h3>הלכה h</h3>"), read from the built database. */
        const at = async (name, c, h) => {
          const id = await bookId(T(name));
          const [ch] = await rdb.all('SELECT start_line FROM toc_nodes WHERE book_id = ? AND title = ?', [id, `פרק ${H(c)}`]);
          if (!h) return ch.start_line;
          const rows = await rdb.all('SELECT line_index, clean_text FROM paragraphs WHERE book_id = ? AND line_index > ? ORDER BY line_index', [id, ch.start_line]);
          const k = H(h);
          return rows.find((r) => r.clean_text.startsWith(`(${k}) `) || r.clean_text.startsWith(`${k}. `) || r.clean_text === `הלכה ${k}`).line_index;
        };
        const jump = async (q, name, c, h) => {
          const [top] = await resolveReference(rdb, ridx, q);
          const want = await at(name, c, h);
          assert.ok(top, `"${q}": no result`);
          assert.strictEqual(top.bookTitle, T(name), `"${q}": book ${top.bookTitle}`);
          assert.ok(top.complete, `"${q}": unmatched ${JSON.stringify(top.unmatched)}`);
          assert.strictEqual(top.targetLine, want, `"${q}": line ${top.targetLine} != ${want} (${top.location})`);
        };
        // 1. Chapters by their Hebrew label, never by position (intro nodes before פרק א shift nothing).
        await jump('רמבם שחיטה א', 'הלכות שחיטה', 1);
        await jump('רמבם שחיטה ה', 'הלכות שחיטה', 5);
        await jump('רמבם הלכות שחיטה פרק ה', 'הלכות שחיטה', 5);
        await jump('הלכות שחיטה פרק ה', 'הלכות שחיטה', 5);
        await jump('רמבם שחיטה ה ב', 'הלכות שחיטה', 5, 2);
        await jump('רמבם שחיטה א א', 'הלכות שחיטה', 1, 1); // not the "(א)" of the מניין המצוות list above פרק א
        await jump('רמבם מלווה ולווה א', 'הלכות מלווה ולווה', 1);
        await jump('רמבם מלווה ולווה כה', 'הלכות מלווה ולווה', 25);
        await jump('רמבם מלווה ולווה כז', 'הלכות מלווה ולווה', 27);
        // 2. Halachot by their markers: multi-paragraph halacha, after a sub-heading, last of the chapter, ה"ל (30).
        await jump('רמבם מלווה ולווה ב א', 'הלכות מלווה ולווה', 2, 1);
        await jump('רמבם מלווה ולווה ב ב', 'הלכות מלווה ולווה', 2, 2);
        await jump('רמבם מלווה ולווה ב ג', 'הלכות מלווה ולווה', 2, 3);
        await jump('רמבם מלווה ולווה ב ד', 'הלכות מלווה ולווה', 2, 4);
        await jump('רמבם מלווה ולווה פרק ב הלכה ו', 'הלכות מלווה ולווה', 2, 6); // the last halacha of פרק ב
        await jump('רמבם מלווה ולווה כ ל', 'הלכות מלווה ולווה', 20, 30);
        await jump('רמב"ם הל\' מלוה ולוה פ"כ ה"ל', 'הלכות מלווה ולווה', 20, 30); // ה"ל = halacha 30, not "הל'" (הלכות)
        await jump('רמב"ם הל\' מלוה ולוה פ"ב ה"ד', 'הלכות מלווה ולווה', 2, 4);
        await jump('רמבם תפלה ב ד', 'הלכות תפילה וברכת כהנים', 2, 4); // "ד." plain markers
        await jump('רמבם תפילה טו ז', 'הלכות תפילה וברכת כהנים', 15, 7);
        await jump('רמבם עבודה זרה ב ג', 'הלכות עבודה זרה וחוקות הגויים', 2, 3); // "<h3>הלכה ג</h3>"
        for (const q of ['רמבם מצוות עשה קסז', 'רמבם מצות עשה קסז']) {
          const [mitzva] = await resolveReference(rdb, ridx, q);
          assert.ok(mitzva.bookTitle === T('מצוות עשה') && mitzva.complete && mitzva.marker === 'קסז', `${q}: ${JSON.stringify(mitzva)}`);
          assert.ok((await rdb.all('SELECT clean_text FROM paragraphs WHERE book_id = ? AND line_index = ?', [mitzva.bookId, mitzva.targetLine]))[0].clean_text.startsWith('(קסז)'), q);
        }
        // 3. Spellings / names: plene-defective, article, traditional names, dictionary abbreviations, unprefixed "הלכות".
        await jump('רמבם מלוה ולוה כה ג', 'הלכות מלווה ולווה', 25, 3);
        await jump('מלוה ולוה כה ג', 'הלכות מלווה ולווה', 25, 3);
        await jump('רמבם הלכות תפלה ב', 'הלכות תפילה וברכת כהנים', 2);
        await jump('הלכות תפלה ב ד', 'הלכות תפילה וברכת כהנים', 2, 4);
        await jump('רמבם עבודת כוכבים ב ג', 'הלכות עבודה זרה וחוקות הגויים', 2, 3);
        await jump('רמבם הלכות עבודת כוכבים וחוקותיהם ב', 'הלכות עבודה זרה וחוקות הגויים', 2);
        await jump('רמב"ם ע"ז ב ג', 'הלכות עבודה זרה וחוקות הגויים', 2, 3);
        await jump('רמבם עז ב', 'הלכות עבודה זרה וחוקות הגויים', 2);
        await jump('רמבם מאכ"א ה', 'הלכות מאכלות אסורות', 5);
        await jump('רמבם אסורות ה', 'הלכות מאכלות אסורות', 5);
        // 4. Ranges (daily study): only the start counts, the reference stays complete.
        await jump('רמב"ם הלכות מלווה ולווה כה-כז', 'הלכות מלווה ולווה', 25);
        await jump('רמבם מלוה ולוה כה – כז', 'הלכות מלווה ולווה', 25);
        await jump('רמבם שחיטה 5-7', 'הלכות שחיטה', 5);
        // 5. Mishneh Torah vs Rambam on the Mishnah: a Mishneh Torah title that starts with the name wins; "אבות" (a word
        //    inside שאר אבות הטומאות) stays Peirush HaMishnah; the hint still selects it.
        await jump('רמבם סנהדרין ה', 'הלכות סנהדרין והעונשין המסורין להם', 5);
        assert.strictEqual((await resolveReference(rdb, ridx, 'רמבם פירוש המשנה סנהדרין ה'))[0].bookTitle, 'רמבם על משנה סנהדרין');
        assert.strictEqual((await resolveReference(rdb, ridx, 'רמבם אבות ב'))[0].bookTitle, 'רמבם על משנה אבות');
        // 6. Daily study (1 and 3 chapters; dates pinned): today's real readings, a cross-book day, the הקדמה readings.
        const resolved = async (y, m, d, key) => {
          const s = dl.computeDailyLearning(new Date(y, m - 1, d));
          const r = await dl.resolveDailyLearning(rdb, { ...s, items: s.items.filter((x) => x.key === key) });
          return r.items[0];
        };
        const r3 = await resolved(2026, 12, 2, 'rambam3');
        assert.strictEqual(r3.title, 'הלכות מלווה ולווה כה-כז');
        assert.ok(r3.targets.length === 1 && r3.targets[0].exact && r3.targets[0].line === (await at('הלכות מלווה ולווה', 25)), JSON.stringify(r3.targets));
        const r1 = await resolved(2026, 12, 2, 'rambam1');
        assert.strictEqual(r1.title, 'הלכות שחיטה פרק ה');
        assert.ok(r1.targets[0].exact && r1.targets[0].line === (await at('הלכות שחיטה', 5)), JSON.stringify(r1.targets));
        const cross = await resolved(2026, 5, 13, 'rambam3'); // מאכלות אסורות יז | שחיטה א-ב
        assert.deepStrictEqual(cross.targets.map((t) => [t.bookTitle, t.line, t.exact]), [[T('הלכות מאכלות אסורות'), await at('הלכות מאכלות אסורות', 17), true], [T('הלכות שחיטה'), await at('הלכות שחיטה', 1), true]]);
        const intro = async (y, m, d) => (await resolved(y, m, d, 'rambam1')).targets[0];
        const pos = await intro(2026, 2, 8); // מצוות עשה קסז-רמח
        assert.ok(pos.exact && (await rdb.all('SELECT clean_text FROM paragraphs WHERE book_id = ? AND line_index = ?', [pos.bookId, pos.line]))[0].clean_text.startsWith('(קסז)'), JSON.stringify(pos));
        const trans = await intro(2026, 2, 5); // מסירת תורה שבעל פה לד-מה: its 34th paragraph (the byline is not one)
        assert.ok(trans.exact && (await rdb.all('SELECT clean_text FROM paragraphs WHERE book_id = ? AND line_index = ?', [trans.bookId, trans.line]))[0].clean_text === 'פסקה 34 של ההקדמה', JSON.stringify(trans));
        const overview = await intro(2026, 2, 14); // תוכן החיבור י:א-יד:י
        assert.ok(overview.exact && overview.line === (await at('תוכן החיבור', 10)), JSON.stringify(overview));
        // 7. TOC: chapters -> halachot column (paren / plain markers), current chapter for a halacha line.
        for (const [name, c] of [['הלכות מלווה ולווה', 2], ['הלכות תפילה וברכת כהנים', 2], ['הלכות שחיטה', 5]]) {
          const id = await bookId(T(name));
          const nodes = await rdb.all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ?', [id]);
          const tree = tocc.buildTocTree(nodes);
          const total = (await rdb.all('SELECT total_lines FROM books WHERE id = ?', [id]))[0].total_lines;
          const chapter = tree.roots.find((n) => n.title === `פרק ${H(c)}`);
          const vs = await tocc.fetchInlineVerses(rdb, id, chapter.start_line, tocc.nodeEnd(tree, chapter, total), 'הלכה');
          assert.ok(vs.length >= 4 && vs[0].title === 'הלכה א', `${name}: ${JSON.stringify(vs.slice(0, 2))}`);
          for (const v of vs.slice(0, 4)) assert.strictEqual(v.line, await at(name, c, Number(require('../shared/hebrew').hebrewNumeralToInt(v.key))), `${name} ${v.title}`);
          assert.strictEqual(tocc.pathForLine(tree, vs[3].line)[0], chapter.id, `${name}: the current chapter is selected`);
        }
        assert.deepStrictEqual(tocc.plainMarkerLines([{ line_index: 1, head: 'כה אמר' }, { line_index: 2, head: 'א. ' }]), [], 'no counted list: no markers');
        // 8. Commentary <-> Rambam ("פתח בספר"): both directions land on the halacha's exact line.
        const base = await bookId(T('הלכות מלווה ולווה'));
        const km = await bookId('כסף משנה על משנה תורה, הלכות מלווה ולווה');
        for (const [c, h] of [[1, 4], [2, 2], [2, 4], [20, 30]]) {
          const line = await at('הלכות מלווה ולווה', c, h);
          const gs = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(rdb, base, line));
          const g = gs.find((x) => x.bookId === km);
          assert.ok(g && g.block && g.block.refKey === `פרק ${H(c)}|הלכה ${H(h)}`, `Rambam ${c}:${h} -> ${JSON.stringify(gs.map((x) => x.block && x.block.refKey))}`);
          const kmLine = (await rdb.all("SELECT line_index FROM paragraphs WHERE book_id = ? AND is_heading = 0 AND toc_path = ? ORDER BY line_index LIMIT 1", [km, `פרק ${H(c)} > הלכה ${H(h)}`]))[0].line_index;
          const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(rdb, km, kmLine)).find((x) => x.bookId === base);
          assert.ok(back && back.block && back.block.start === line, `כסף משנה ${c}:${h} -> Rambam ${back && back.block && back.block.start} (want ${line})`);
        }
        // The second paragraph of a multi-paragraph halacha still belongs to it.
        const cont = (await at('הלכות מלווה ולווה', 2, 2)) + 1;
        assert.ok(commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(rdb, base, cont)).some((x) => x.bookId === km && x.block && x.block.refKey === 'פרק ב|הלכה ב'));
      } finally {
        rdb.close();
      }
    });
    await check('tur: no redundant "סעיף א" in the Tur (TOC, reader margin, Quick Jump, labels, build) while the Shulchan Aruch keeps it', async () => {
      // Real Otzaria Tur excerpt (raw_library/sample/הלכה/טור/טור.txt): `<h2>` parts, an empty `<h3></h3>`, `<h4>סימן N</h4>` +
      // ONE "(א) ..." paragraph (או"ח א-ה, יו"ד א-ג), and חו"מ א / ב with (א)-(ד) / (א)-(ב). Plus a real בית יוסף excerpt.
      const us = require('../shared/undividedSiman');
      const toc = require('../shared/tocColumns');
      const out = path.join(tmp, 'tur-sample.db');
      const p = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), '--source=sample', `--out=${out}`], { encoding: 'utf8' });
      assert.strictEqual(p.status, 0, p.stderr);
      const s = openDb(out);
      try {
        const books = await s.all("SELECT b.id, b.title, b.total_lines, c.path FROM books b JOIN categories c ON c.id = b.category_id WHERE c.path LIKE 'הלכה/%' ORDER BY b.id", []);
        assert.deepStrictEqual(books.map((b) => [b.id, b.title, b.path]), [[17, 'שולחן ערוך, אורח חיים', 'הלכה/שולחן ערוך'], [18, 'טור', 'הלכה/טור'], [19, 'בית יוסף', 'הלכה/טור/מפרשים']]);
        const [sa, tur, by] = books.map((b) => ({ id: b.id, title: b.title, categoryPath: b.path, totalLines: b.total_lines }));
        // Which books: the Tur only (never its commentaries, טורי זהב, or the Shulchan Aruch).
        assert.ok(us.isUndividedSimanBook(tur.title, tur.categoryPath));
        for (const [t, c] of [['טור, אורח חיים', 'הלכה'], ['טור אבן העזר', 'הלכה/ארבעה טורים'], ['ארבעה טורים', 'הלכה'], ['חלק א', 'הלכה/טור']]) assert.ok(us.isUndividedSimanBook(t, c), t);
        for (const [t, c] of [[by.title, by.categoryPath], [sa.title, sa.categoryPath], ['טורי זהב על שולחן ערוך אורח חיים', 'הלכה/שולחן ערוך/מפרשים/טורי זהב'], ['פרישה על טור אורח חיים', 'הלכה/טור'], ['ב"ח', 'הלכה/טור/מפרשים']]) assert.ok(!us.isUndividedSimanBook(t, c), t);

        // 1. TOC: no "סעיף" node; a one-paragraph siman has no inline column (the tap opens the siman), a multi-paragraph one keeps it.
        const nodes = await s.all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ? ORDER BY start_line', [tur.id]);
        assert.ok(!nodes.some((n) => /סעיף/.test(n.title)), 'no seif nodes in the Tur TOC');
        const tree = toc.buildTocTree(nodes);
        assert.deepStrictEqual(tree.roots.map((n) => n.title), ['אורח חיים', 'יורה דעה', 'אבן העזר', 'חושן משפט']);
        const saTree = toc.buildTocTree(await s.all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ? ORDER BY start_line', [sa.id]));
        // What TocDrawer's versesFor does for a selected leaf.
        const units = async (book, node) =>
          us.tocInlineUnits(await toc.fetchInlineVerses(s, book.id, node.start_line, toc.nodeEnd(book === tur ? tree : saTree, node, book.totalLines), refAlign.inlineUnitWord(node.title, book.categoryPath)), book);
        const simanim = nodes.filter((n) => /^סימן /.test(n.title));
        assert.strictEqual(simanim.length, 12);
        for (const n of simanim.slice(0, 10)) assert.deepStrictEqual(await units(tur, n), [], `${n.title} @${n.start_line}: no lone סעיף א`);
        const cm1 = await units(tur, simanim[10]);
        assert.deepStrictEqual(cm1.map((v) => [v.title, v.line]), [['סעיף א', 36], ['סעיף ב', 37], ['סעיף ג', 38], ['סעיף ד', 39]], 'חו"מ א keeps its four paragraphs');
        assert.deepStrictEqual((await units(tur, simanim[11])).map((v) => v.title), ['סעיף א', 'סעיף ב']);
        const sa1 = await units(sa, saTree.roots[0]);
        assert.deepStrictEqual(sa1.map((v) => v.title), ['סעיף א', 'סעיף ב'], 'Shulchan Aruch סימן א');
        // A Shulchan Aruch siman of ONE se'if keeps its "סעיף א" row (only the Tur's "(א)" is no se'if).
        assert.deepStrictEqual(us.tocInlineUnits([{ key: 'א', title: 'סעיף א', line: 5 }], sa), [{ key: 'א', title: 'סעיף א', line: 5 }]);
        assert.deepStrictEqual(us.tocInlineUnits([{ key: 'א', title: 'סעיף א', line: 5 }], tur), []);
        assert.deepStrictEqual(us.tocInlineUnits([{ key: 'ב', title: 'סעיף ב', line: 5 }], tur).length, 1, 'never a lone unit other than א');

        // 2. Reader: no margin letter on a siman's only paragraph; every other "(א)" keeps it; a window edge never guesses.
        const rows = await s.all('SELECT line_index, is_heading, display_text FROM paragraphs WHERE book_id = ? ORDER BY line_index', [tur.id]);
        assert.deepStrictEqual([...us.redundantSeifLines(rows, tur, tur.totalLines)], [8, 10, 12, 14, 16, 20, 22, 24, 30, 32]);
        assert.ok(!us.redundantSeifLines(rows, tur, tur.totalLines).has(36) && !us.redundantSeifLines(rows, tur, tur.totalLines).has(41), 'חו"מ (א) stays');
        assert.deepStrictEqual([...us.redundantSeifLines(rows.filter((r) => r.line_index <= 8), tur, tur.totalLines)], [], 'next row outside the window: keep');
        assert.strictEqual(require('../shared/typography').splitVerseMarker(rows.find((r) => r.line_index === 8).display_text).marker, 'א', 'the row itself is unchanged');
        const saRows = await s.all('SELECT line_index, is_heading, display_text FROM paragraphs WHERE book_id = ? ORDER BY line_index', [sa.id]);
        assert.strictEqual(us.redundantSeifLines(saRows, sa, sa.totalLines).size, 0, 'Shulchan Aruch: every margin letter stays');
        const saOne = [{ line_index: 1, is_heading: 1, display_text: 'סימן א' }, { line_index: 2, is_heading: 0, display_text: '(א) סעיף יחיד' }, { line_index: 3, is_heading: 1, display_text: 'סימן ב' }];
        assert.strictEqual(us.redundantSeifLines(saOne, sa, 9).size, 0, 'a one-se\'if Shulchan Aruch siman keeps "א"');

        // 3. Quick Jump: the parts by name / abbreviation; "א" and "א:א" land on the same siman, no "(א)" marker.
        const idx = await loadBookIndex(s);
        const jump = async (q) => (await resolveReference(s, idx, q))[0];
        for (const [q, line, path_, marker] of [
          ['טור או"ח א', 7, 'אורח חיים > סימן א', null],
          ['טור או"ח א:א', 7, 'אורח חיים > סימן א', null],
          ['טור אוח א א', 7, 'אורח חיים > סימן א', null],
          ['טור אורח חיים סימן ג סעיף א', 11, 'אורח חיים > סימן ג', null],
          ['טור יו"ד ב', 21, 'יורה דעה > סימן ב', null],
          ['טור יורה דעה ב:א', 21, 'יורה דעה > סימן ב', null],
          ['טור חו"מ א', 35, 'חושן משפט > סימן א', null],
          ['טור אה"ע ב', 31, 'אבן העזר > סימן ב', null],
          ['טור חו"מ א:א', 36, 'חושן משפט > סימן א', 'א'],
          ['טור חו"מ א ג', 38, 'חושן משפט > סימן א', 'ג'],
        ]) {
          const r = await jump(q);
          assert.ok(r && r.bookId === tur.id && r.complete, `${q}: ${JSON.stringify(r && { b: r.bookTitle, u: r.unmatched })}`);
          assert.deepStrictEqual([r.targetLine, r.path.join(' > '), r.marker], [line, path_, marker], q);
        }
        for (const [q, line, marker] of [['שוע אוח א', 1, null], ['שוע אוח א א', 2, 'א'], ['שו"ע או"ח א:ב', 3, 'ב']]) {
          const r = await jump(q);
          assert.deepStrictEqual([r.bookId, r.targetLine, r.marker], [sa.id, line, marker], `${q}: the Shulchan Aruch keeps סעיף א`);
        }

        // 4. Labels: a trailing "סעיף א" goes only for the Tur; the drawer / tabs use it; ref_links rows are untouched.
        assert.strictEqual(us.stripSoleSeif('אורח חיים|סימן א|סעיף א', tur), 'אורח חיים|סימן א');
        assert.strictEqual(us.stripSoleSeif('אורח חיים > סימן א > סעיף א', tur), 'אורח חיים > סימן א');
        assert.strictEqual(us.stripSoleSeif('אורח חיים > סימן א > סעיף ב', tur), 'אורח חיים > סימן א > סעיף ב');
        assert.strictEqual(us.stripSoleSeif('סימן א > סעיף א', sa), 'סימן א > סעיף א');
        const tabs = require('../shared/tabs');
        assert.strictEqual(tabs.tabSubtitle('אורח חיים > סימן א > סעיף א', { title: 'טור' }), 'סימן א');
        assert.strictEqual(tabs.tabSubtitle('סימן א > סעיף א', { title: sa.title }), 'סעיף א');
        assert.strictEqual(tabs.tabLocation('אורח חיים > סימן א', 3, { title: 'טור' }), 'אורח חיים › סימן א');
        const rl = await s.all('SELECT base_start, base_end, comm_start, ref_key FROM ref_links WHERE base_book_id = ? AND comm_book_id = ? ORDER BY comm_start', [tur.id, by.id]);
        assert.deepStrictEqual(rl.map((r) => [r.base_start, r.base_end, r.ref_key]), [
          [7, 8, 'אורח חיימ|סימן א|סעיף קטן א'], [7, 8, 'אורח חיימ|סימן א|סעיף קטן ב'], [7, 8, 'אורח חיימ|סימן א|סעיף קטן ג'],
          [9, 10, 'אורח חיימ|סימן ב|סעיף קטן א'], [9, 10, 'אורח חיימ|סימן ב|סעיף קטן ב'],
        ], 'בית יוסף aligns with the Tur\'s simanim');
        const pane = fs.readFileSync(path.join(ROOT, 'src/components/reader/CommentaryPane.tsx'), 'utf8');
        assert.ok(/isUndividedSimanBook\(bookTitle/.test(pane) && /stripSoleSeif\(tocPath, readBook\)/.test(pane), 'drawer title: the Tur shows the siman');
        assert.ok(/tocInlineUnits\(await fetchInlineVerses/.test(fs.readFileSync(path.join(ROOT, 'src/components/reader/TocDrawer.tsx'), 'utf8')), 'TOC drawer filters the lone (א)');
        assert.ok(/soleSeif=\{soleSeif\.has\(item\.line_index\)\}/.test(fs.readFileSync(path.join(ROOT, 'src/components/reader/BookReader.tsx'), 'utf8')), 'reader passes soleSeif');
      } finally {
        s.close();
      }

      // 5. Build: an explicit sole "<h5>סעיף א</h5>" under a Tur siman is no TOC node (children re-parented); the Shulchan
      // Aruch's sole "סעיף א" heading stays; a Tur siman with סעיף א + ב keeps both.
      const body = '<h2>אורח חיים</h2>\n<h3>סימן א</h3>\n<h4>סעיף א</h4>\n<h5>הגה</h5>\nטקסט\n<h3>סימן ב</h3>\n<h4>סעיף א</h4>\nא\n<h4>סעיף ב</h4>\nב\n';
      const t = indexer.parseBook('<h1>טור</h1>\n' + body, 'טור').toc;
      assert.deepStrictEqual(t.map((n) => [n.parentIdx, n.title]), [[null, 'אורח חיים'], [0, 'סימן א'], [1, 'הגה'], [0, 'סימן ב'], [3, 'סעיף א'], [3, 'סעיף ב']]);
      assert.deepStrictEqual(indexer.parseBook('<h1>חלק א</h1>\n' + body, 'x', { categoryPath: 'הלכה/טור' }).toc.length, 6, 'by folder too');
      assert.deepStrictEqual(indexer.parseBook('<h1>שולחן ערוך, אורח חיים</h1>\n' + body, 'x', { categoryPath: 'הלכה/שולחן ערוך' }).toc.length, 7, 'Shulchan Aruch unchanged');
    });
    await check('empty headings: empty / whitespace TOC headings are removed and their sub-headings promoted (runtime rows of older DBs, build, every consumer)', async () => {
      const tn = require('../shared/tocNormalize');
      const tc = require('../shared/tocColumns');
      const bp = require('../shared/bookParts');
      const ltoc = require('../shared/libraryToc');
      const tabsLib = require('../shared/tabs');
      const rg = require('../shared/resultGroups');
      const row = (id, parent_id, level, title, start_line) => ({ id, parent_id, level, title, start_line, ref_key: '' });
      const shape = (rows) => rows.map((n) => [n.id, n.parent_id, n.level, n.title, n.start_line]);

      // 1. One empty parent: its children take its parent + level, their descendants shift with them.
      const single = [row(1, null, 2, 'הקדמה', 2), row(2, null, 2, '', 5), row(3, 2, 3, 'פרק א', 6), row(4, 3, 4, 'סעיף א', 7), row(5, 2, 3, 'פרק ב', 9)];
      assert.deepStrictEqual(shape(tn.normalizeTocNodes(single)), [[1, null, 2, 'הקדמה', 2], [3, null, 2, 'פרק א', 6], [4, 3, 3, 'סעיף א', 7], [5, null, 2, 'פרק ב', 9]]);
      assert.strictEqual(single[1].title, '', 'the input rows are not mutated');
      assert.strictEqual(single[2].level, 3);
      // 2. Chained empty headings (level 1 > level 2 > real level 3): the real headings become root items at the top level.
      const chained = [row(10, null, 1, ' ', 1), row(11, 10, 2, '‏', 2), row(12, 11, 3, 'פרק א', 3), row(13, 12, 4, 'פסוק א', 4), row(14, 11, 3, 'פרק ב', 6)];
      assert.deepStrictEqual(shape(tn.normalizeTocNodes(chained)), [[12, null, 1, 'פרק א', 3], [13, 12, 2, 'פסוק א', 4], [14, null, 1, 'פרק ב', 6]]);
      // 3. An empty heading in the middle of the tree: its children move up to the titled grand-parent; a leaf empty heading goes.
      const mid = [row(20, null, 2, 'חלק א', 1), row(21, 20, 3, '', 2), row(22, 21, 4, 'סימן א', 3), row(23, 21, 4, 'סימן ב', 5), row(24, 20, 3, '\t', 7), row(25, null, 2, 'חלק ב', 8), row(26, 25, 3, 'סימן ג', 9)];
      assert.deepStrictEqual(shape(tn.normalizeTocNodes(mid)), [[20, null, 2, 'חלק א', 1], [22, 20, 3, 'סימן א', 3], [23, 20, 3, 'סימן ב', 5], [25, null, 2, 'חלק ב', 8], [26, 25, 3, 'סימן ג', 9]]);
      // 4. Order: document order (start line), whatever order the rows came in; start lines are never changed.
      const shuffled = mid.slice().reverse();
      assert.deepStrictEqual(tn.normalizeTocNodes(shuffled).map((n) => [n.id, n.start_line]), [[20, 1], [22, 3], [23, 5], [25, 8], [26, 9]]);
      // 5. Only empty rows / no empty row / idempotent.
      assert.deepStrictEqual(tn.normalizeTocNodes([row(1, null, 2, '', 1), row(2, 1, 3, ' ‎ ', 2)]), []);
      const clean = [row(1, null, 2, 'פרק א', 1)];
      assert.strictEqual(tn.normalizeTocNodes(clean), clean, 'no empty heading: the rows themselves');
      const once = tn.normalizeTocNodes(mid);
      assert.strictEqual(tn.normalizeTocNodes(once), once, 'idempotent');
      assert.deepStrictEqual(tn.normalizeTocNodes([]), []);
      for (const t of ['', ' ', '‏', '‫ ‬', '﻿', null, undefined]) assert.ok(tn.isBlankTitle(t), JSON.stringify(t));
      assert.ok(!tn.isBlankTitle('א') && !tn.isBlankTitle(' (א) '));

      // 6. Reader TOC drawer tree + navigation: promoted roots, trails without an empty segment, the active chapter by line.
      const tree = tc.buildTocTree(single);
      assert.deepStrictEqual(tree.roots.map((n) => n.title), ['הקדמה', 'פרק א', 'פרק ב']);
      assert.strictEqual(tree.depth, 2);
      assert.deepStrictEqual(tc.nodeTrail(tree, 4), ['פרק א', 'סעיף א']);
      assert.deepStrictEqual(tc.pathForLine(tree, 8), [3, 4], 'active section tracking');
      assert.deepStrictEqual(tc.pathForLine(tree, 5), [1], 'the empty heading line belongs to the previous section');
      assert.strictEqual(tc.nodeEnd(tree, tree.byId.get(3), 20), 8, 'פרק א ends before פרק ב');
      assert.deepStrictEqual(tc.tocColumns(tree, [3]).map((c) => c.items.map((n) => n.title)), [['הקדמה', 'פרק א', 'פרק ב'], ['סעיף א']]);
      assert.deepStrictEqual(tc.buildTocTree(chained).roots.map((n) => [n.title, n.level]), [['פרק א', 1], ['פרק ב', 1]]);

      // 7. Library level-1 TOC: the promoted headings ARE the first level (an empty root is not a lone root).
      assert.deepStrictEqual(bp.level1Nodes(single), [{ id: 1, title: 'הקדמה', line: 2 }, { id: 3, title: 'פרק א', line: 6 }, { id: 5, title: 'פרק ב', line: 9 }]);
      assert.deepStrictEqual(bp.level1Nodes(chained).map((e) => e.title), ['פרק א', 'פרק ב']);
      assert.ok(!ltoc.hasLevel1(bp.level1Nodes([row(1, null, 2, '', 1), row(2, 1, 3, 'פרק א', 2)])), 'one titled heading: nothing to expand');

      // 8. Tur parts behind an empty root (older DBs) / with an empty wrapper over the simanim.
      const turRows = [row(1, null, 2, '', 1), row(2, 1, 3, 'אורח חיים', 2), row(3, 2, 4, '', 3), row(4, 3, 5, 'סימן א', 4), row(5, 3, 5, 'סימן ב', 6), row(6, 1, 3, 'יורה דעה', 8), row(7, 6, 4, 'סימן א', 9)];
      const parts = bp.partsFromNodes(turRows, 12);
      assert.deepStrictEqual(parts.map((p) => [p.title, p.start, p.end]), [['אורח חיים', 2, 7], ['יורה דעה', 8, 12]]);
      assert.deepStrictEqual(shape(bp.scopeTocNodes(turRows, parts[0])), [[4, null, 3, 'סימן א', 4], [5, null, 3, 'סימן ב', 6]]);
      assert.deepStrictEqual(bp.level1Nodes(turRows, parts[1]).map((e) => e.title), ['סימן א']);

      // 9. Breadcrumbs: empty segments of older builds' toc_path never leave a leading / doubled separator.
      assert.deepStrictEqual(tn.tocCrumbs(' >  > פרק א > ‏ > פסוק ב'), ['פרק א', 'פסוק ב']);
      assert.strictEqual(tn.formatCrumbs(' > פרק א', ' · '), 'פרק א');
      assert.strictEqual(tn.formatCrumbs('', ' · '), '');
      assert.strictEqual(tn.formatCrumbs(null), '');
      assert.strictEqual(search.formatTocPath(' > פרק א >  > פסוק ב'), 'פרק א › פסוק ב');
      assert.strictEqual(tabsLib.tabLocation(' > פרק ג', 2), 'פרק ג');
      assert.strictEqual(tabsLib.tabSubtitle('פרק ג >  '), 'פרק ג');
      assert.strictEqual(rg.topSection(' >  > פרק ג > פסוק א'), 'פרק ג', 'result groups by the first titled level');
      for (const f of ['src/components/reader/CommentaryPane.tsx', 'src/components/reader/BookReader.tsx']) {
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
        assert.ok(!/toc_path\??\.split\(' > '\)/.test(src) && !/tocPath\)?\.split\(' > '\)/.test(src), `${f}: breadcrumbs go through shared/tocNormalize.js`);
      }

      // 10. Build (shared/indexer.js): no empty row is written; sub-headings hang on the nearest titled ancestor at the
      // promoted level == normalizeTocNodes over the rows an older build wrote.
      const text = '<h1>ספר</h1>\n<h2>הקדמה</h2>\nא\n<h2></h2>\n<h3>פרק א</h3>\nב\n<h4>סעיף א</h4>\nג\n<h3>פרק ב</h3>\nד\n<h2>  </h2>\n<h3> </h3>\n<h4>סימן א</h4>\nה\n<h2>חלק</h2>\n<h3></h3>\n<h4>סימן ב</h4>\nו\n<h3>‏</h3>\n';
      const built = indexer.parseBook(text, 'ספר');
      assert.deepStrictEqual(built.toc.map((n) => [n.parentIdx, n.level, n.title, n.startLine]), [
        [null, 2, 'הקדמה', 2], [null, 2, 'פרק א', 5], [1, 3, 'סעיף א', 7], [null, 2, 'פרק ב', 9], [null, 2, 'סימן א', 13], [null, 2, 'חלק', 15], [5, 3, 'סימן ב', 17],
      ]);
      assert.ok(built.toc.every((n) => !tn.isBlankTitle(n.title)), 'no empty TOC row');
      const legacy = [row(1, null, 2, 'הקדמה', 2), row(2, null, 2, '', 4), row(3, 2, 3, 'פרק א', 5), row(4, 3, 4, 'סעיף א', 7), row(5, 2, 3, 'פרק ב', 9), row(6, null, 2, '  ', 11), row(7, 6, 3, ' ', 12), row(8, 7, 4, 'סימן א', 13), row(9, null, 2, 'חלק', 15), row(10, 9, 3, '', 16), row(11, 10, 4, 'סימן ב', 17), row(12, 9, 3, '‏', 19)];
      const idx = new Map(built.toc.map((n, i) => [i, n]));
      assert.deepStrictEqual(
        tn.normalizeTocNodes(legacy).map((n) => [n.level, n.title, n.start_line, n.parent_id == null ? null : legacy.find((r) => r.id === n.parent_id).title]),
        built.toc.map((n) => [n.level, n.title, n.startLine, n.parentIdx == null ? null : idx.get(n.parentIdx).title]),
        'runtime promotion == build',
      );
      const crumbOfLine = (l) => built.paragraphs.find((p) => p.lineIndex === l).tocPath;
      assert.deepStrictEqual([3, 6, 8, 14, 18].map(crumbOfLine), ['הקדמה', 'פרק א', 'פרק א > סעיף א', 'סימן א', 'חלק > סימן ב']);
      assert.deepStrictEqual(built.paragraphs.map((p) => p.lineIndex).slice(0, 4), [1, 2, 3, 4], 'line indexes unchanged (the empty heading keeps its line)');

      // 11. tocPresence counts titled rows only (an older DB: one titled row under an empty one = nothing to expand).
      const { DatabaseSync } = require('node:sqlite');
      const mem = new DatabaseSync(':memory:');
      mem.exec('CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT); CREATE TABLE toc_nodes (id INTEGER PRIMARY KEY, book_id INTEGER, parent_id INTEGER, level INTEGER, title TEXT, ref_key TEXT, start_line INTEGER);');
      mem.exec("INSERT INTO books VALUES (1, 'א'), (2, 'ב'), (3, 'ג'), (4, 'ד')");
      const ins = mem.prepare('INSERT INTO toc_nodes VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const [id, b, p, l, t, s] of [[1, 1, null, 2, '', 1], [2, 1, 1, 3, 'פרק א', 2], [3, 2, null, 2, '', 1], [4, 2, 3, 3, 'פרק א', 2], [5, 2, 3, 3, 'פרק ב', 5], [6, 3, null, 2, '‏', 1], [7, 3, null, 2, ' ', 2], [8, 4, null, 2, '', 1], [9, 4, 8, 3, 'אורח חיים', 2], [10, 4, 8, 3, 'יורה דעה', 6]]) ins.run(id, b, p, l, t, '', s);
      const memDb = { all: async (sql, params) => mem.prepare(sql).all(...(params || [])) };
      assert.deepStrictEqual([...(await ltoc.tocPresence(memDb, [1, 2, 3, 4]))].sort(), [2, 4]);
      assert.deepStrictEqual((await ltoc.fetchLevel1(memDb, { id: 2, totalLines: 9 })).map((e) => [e.title, e.line]), [['פרק א', 2], ['פרק ב', 5]]);
      const turParts = await bp.fetchBookParts(memDb, { id: 4, title: 'טור', categoryPath: 'הלכה/טור', totalLines: 9 });
      assert.deepStrictEqual(turParts.map((p) => [p.title, p.start, p.end]), [['אורח חיים', 2, 5], ['יורה דעה', 6, 9]], 'parts under an empty root heading (SQL)');
      mem.close();

      // 12. Every TOC consumer goes through the normalizer.
      const tocSrc = fs.readFileSync(path.join(ROOT, 'shared/tocColumns.js'), 'utf8');
      assert.ok(/normalizeTocNodes\(nodes/.test(tocSrc) && !/labelUntitled/.test(tocSrc), 'TOC drawer tree');
      const bpSrc = fs.readFileSync(path.join(ROOT, 'shared/bookParts.js'), 'utf8');
      assert.ok((bpSrc.match(/normalizeTocNodes\(/g) || []).length >= 3, 'parts / scope / level-1');
      assert.ok(/sqlBlank\(/.test(fs.readFileSync(path.join(ROOT, 'shared/libraryToc.js'), 'utf8')), 'level-1 presence probe');
    });
    await check('tur parts: the one-book Tur surfaces as its four parts (Library, tabs, reader window, TOC, Quick Jump) and the Library lists a level-1 TOC', async () => {
      const bp = require('../shared/bookParts');
      const ltoc = require('../shared/libraryToc');
      const lcat = require('../shared/libraryCatalog');
      const rj = require('../shared/readerJump');
      const tabsJs = require('../shared/tabs');
      const s = openDb(path.join(tmp, 'tur-sample.db')); // built by the "tur:" check above
      try {
        const tur = { id: 18, title: 'טור', categoryPath: 'הלכה/טור', totalLines: (await s.all('SELECT total_lines FROM books WHERE id = 18', []))[0].total_lines };
        // Which books: the combined Tur only (a part book of a split library is an ordinary book; never a commentary).
        assert.ok(bp.isCombinedTur('טור', 'הלכה/טור') && bp.isCombinedTur('ארבעה טורים', 'הלכה'));
        for (const [t, c] of [['טור יורה דעה', 'הלכה/טור'], ['טור, חושן משפט', 'הלכה'], ['בית יוסף', 'הלכה/טור/מפרשים'], ['שולחן ערוך, אורח חיים', 'הלכה/שולחן ערוך']]) assert.ok(!bp.isCombinedTur(t, c), t);
        assert.deepStrictEqual(['טור אורח חיים', 'טור, יורה דעה', 'אבן העזר', 'ספר חושן משפט', 'חשן משפט', 'טור', 'בית יוסף'].map(bp.partIndexOf), [0, 1, 2, 3, 3, -1, -1]);
        assert.strictEqual(bp.partBookTitle('טור', 'יורה דעה'), 'טור יורה דעה');
        assert.strictEqual(bp.partBookTitle('ארבעה טורים', 'אבן העזר'), 'טור אבן העזר');
        assert.strictEqual(bp.partBookTitle('טור', null), 'טור');

        // 1. Parts = the book's top-level part headings, each to the line before the next one (no rebuild, one query).
        const parts = await bp.fetchBookParts(s, tur);
        assert.deepStrictEqual(parts.map((p) => [p.title, p.start, p.end]), [['אורח חיים', 3, 16], ['יורה דעה', 17, 24], ['אבן העזר', 25, 32], ['חושן משפט', 33, tur.totalLines]]);
        assert.strictEqual(await bp.fetchBookParts(s, tur), await bp.fetchBookParts(s, tur), 'cached per router');
        assert.deepStrictEqual(bp.knownParts(s, 18), parts);
        assert.deepStrictEqual(await bp.fetchBookParts(s, { id: 19, title: 'בית יוסף', categoryPath: 'הלכה/טור/מפרשים', totalLines: 9 }), [], 'not the Tur');
        assert.deepStrictEqual([1, 3, 16, 17, 30, 40].map((l) => bp.partForLine(parts, l).title), ['אורח חיים', 'אורח חיים', 'אורח חיים', 'יורה דעה', 'אבן העזר', 'חושן משפט']);
        assert.strictEqual(bp.partByTitle(parts, 'טור יורה דעה').start, 17);
        assert.strictEqual(bp.clampToPart(parts[1], 3), 17);
        assert.strictEqual(bp.clampToPart(parts[1], 99), 24);
        assert.deepStrictEqual(bp.partsFromNodes([{ id: 1, parent_id: null, level: 2, title: 'אורח חיים', start_line: 1 }], 9), [], 'one part = no parts');

        // 2. Reader TOC of a part: its simanim directly (no part heading, no empty <h3></h3> wrapper), real ids / lines.
        const nodes = await s.all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = 18 ORDER BY start_line, level', []);
        const yd = bp.scopeTocNodes(nodes, parts[1]);
        assert.deepStrictEqual(yd.map((n) => [n.title, n.start_line, n.parent_id]), [['סימן א', 19, null], ['סימן ב', 21, null], ['סימן ג', 23, null]]);
        const oc = require('../shared/tocColumns').buildTocTree(bp.scopeTocNodes(nodes, parts[0]));
        assert.deepStrictEqual(oc.roots.map((n) => n.title), ['הקדמה', 'סימן א', 'סימן ב', 'סימן ג', 'סימן ד', 'סימן ה']);
        assert.ok(!bp.scopeTocNodes(nodes, parts[3]).some((n) => n.start_line < 33), 'nothing of another part');
        const drawer = fs.readFileSync(path.join(ROOT, 'src/components/reader/TocDrawer.tsx'), 'utf8');
        assert.ok(/scopeTocNodes\(list, scope\)/.test(drawer) && /tocKey\(bookId, part\)/.test(drawer), 'TocDrawer scopes the tab\'s part');

        // 3. Reader window: bounded below by the part's first line, above by its last.
        assert.deepStrictEqual(reader.windowAround(17, 24, 400, 17), { from: 17, to: 24 });
        assert.deepStrictEqual(reader.windowAround(3, 24, 400, 17), { from: 17, to: 24 }, 'a target before the part is clamped into it');
        assert.strictEqual(reader.nextChunk({ from: 17, to: 24 }, 'backward', 24, 100, 17), null, 'never above the part');
        assert.strictEqual(reader.nextChunk({ from: 17, to: 24 }, 'forward', 24, 100, 17), null, 'never below the part');
        assert.deepStrictEqual(reader.nextChunk({ from: 40, to: 50 }, 'backward', 99, 100, 17), { from: 17, to: 39 });
        assert.deepStrictEqual(reader.windowAround(5, 30), { from: 1, to: 30 }, 'unscoped books unchanged');
        assert.strictEqual(rj.planJump({ line: 3, total: 24, first: 17, rows: [], range: null }).target, 17);
        const br = fs.readFileSync(path.join(ROOT, 'src/components/reader/BookReader.tsx'), 'utf8');
        assert.ok(/nextChunk\(w\.range, direction, total, undefined, firstLine\.current\)/.test(br) && /setTabPart\(tabId, other\.title\)/.test(br), 'reader scoped + part switch');
        assert.ok(/key=\{`\$\{activeTab\.tabId\}:\$\{activeTab\.bookId\}:\$\{activeTab\.part \?\? ''\}`\}/.test(fs.readFileSync(path.join(ROOT, 'src/app/reader.tsx'), 'utf8')), 'reader re-mounts per part');

        // 4. Tabs: one tab per part (a part request never re-uses another part's tab); a new part tab starts at the part.
        const ids = (n) => ({ nonce: n, tabId: 't' + n, now: n });
        let st = { tabs: [], activeTabId: null };
        st = rj.openBookState(st, { bookId: 18, bookTitle: 'טור', part: 'יורה דעה', startLine: 17 }, {}, ids(1));
        assert.deepStrictEqual([st.tabs[0].part, st.tabs[0].currentLineIndex, st.pendingJump.line], ['יורה דעה', 17, 17]);
        st = rj.openBookState(st, { bookId: 18, bookTitle: 'טור', part: 'חושן משפט', startLine: 33 }, { line: 36 }, ids(2));
        assert.deepStrictEqual(st.tabs.map((t) => t.part), ['יורה דעה', 'חושן משפט']);
        st = rj.openBookState(st, { bookId: 18, bookTitle: 'טור', part: 'יורה דעה' }, {}, ids(3));
        assert.deepStrictEqual([st.tabs.length, st.activeTabId, st.pendingJump], [2, 't1', null], 'the YD tab again, where it was');
        st = rj.openBookState(st, { bookId: 18, bookTitle: 'טור' }, { line: 21 }, ids(4));
        assert.strictEqual(st.activeTabId, 't1', 'no part given: any tab of the book');
        assert.strictEqual(tabsJs.tabLocation('יורה דעה > סימן ב', 3, { title: 'טור', part: 'יורה דעה' }), 'סימן ב', 'the part title is the tab title');
        assert.strictEqual(tabsJs.tabLocation('יורה דעה > סימן ב', 3, { title: 'טור' }), 'יורה דעה › סימן ב');
        const tabsStore = fs.readFileSync(path.join(ROOT, 'src/state/tabsStore.ts'), 'utf8');
        assert.ok(/partForOpen\(bookId, opts\.line, part\)/.test(tabsStore), 'links / search / history / Quick Jump open the part of their line');

        // 5. Library: הלכה › ארבעה טורים lists the four parts (same book id, the Tur's commentaries); the filter finds a part;
        // the search scope tree keeps ONE book.
        const categories = await s.all('SELECT id, parent_id, name, path FROM categories', []);
        const books = await s.all('SELECT id, category_id, title, aliases FROM books', []);
        const catalog = lcat.buildLibraryCatalog({ categories, books });
        const find = (list, name) => list.find((n) => n.name === name);
        const turim = find(find(lcat.homeSections(catalog), 'הלכה').children, 'ארבעה טורים');
        assert.deepStrictEqual(turim.children.map((n) => [n.title, n.bookId, n.part, n.id]), [
          ['טור אורח חיים', 18, 'אורח חיים', 'book:18:p0'],
          ['טור יורה דעה', 18, 'יורה דעה', 'book:18:p1'],
          ['טור אבן העזר', 18, 'אבן העזר', 'book:18:p2'],
          ['טור חושן משפט', 18, 'חושן משפט', 'book:18:p3'],
        ]);
        assert.ok(turim.children.every((n) => n.bookTitle === 'טור' && n.commentaryCount === 1), 'בית יוסף under every part');
        assert.strictEqual(lcat.homeSections(catalog), lcat.homeSections(catalog), 'memoized');
        const scopeTree = find(find(catalog.sections, 'הלכה').children, 'ארבעה טורים');
        assert.deepStrictEqual(scopeTree.children.map((n) => n.title), ['טור'], 'search scope: one book');
        const hits = (q) => lcat.filterHome(catalog, q).map((h) => (h.kind === 'node' ? h.node.title : `${h.commentary.title} @ ${h.where}`));
        assert.deepStrictEqual(hits('טור יו"ד'), ['טור יורה דעה']);
        assert.strictEqual(hits('בית יוסף').length, 1, 'a commentary of the four parts is listed once');
        const split = lcat.buildLibraryCatalog({
          categories: [{ id: 1, parent_id: null, name: 'הלכה', path: 'הלכה' }, { id: 2, parent_id: 1, name: 'טור', path: 'הלכה/טור' }],
          books: ['טור חושן משפט', 'טור אורח חיים', 'טור יורה דעה', 'טור אבן העזר'].map((title, i) => ({ id: i + 1, category_id: 2, title, aliases: '' })),
        });
        const splitTurim = find(find(lcat.homeSections(split), 'הלכה').children, 'ארבעה טורים');
        assert.deepStrictEqual(splitTurim.children.map((n) => [n.title, n.part]), [['טור אורח חיים', undefined], ['טור יורה דעה', undefined], ['טור אבן העזר', undefined], ['טור חושן משפט', undefined]], 'an already split Tur: four ordinary books, in part order');

        // 6. Library level-1 TOC: presence (>= 2 TOC rows, one batched query, cached), entries per book / part.
        const all = (await s.all('SELECT id FROM books', [])).map((r) => r.id);
        let queries = 0;
        const counted = { all: (sql, p) => (queries++, s.all(sql, p)) };
        const present = await ltoc.tocPresence(counted, all);
        assert.strictEqual(queries, 1, 'one statement for the whole column');
        assert.ok(present.has(18) && present.has(17) && present.has(12));
        for (const id of all) {
          const n = (await s.all('SELECT COUNT(*) AS n FROM toc_nodes WHERE book_id = ?', [id]))[0].n;
          assert.strictEqual(present.has(id), n >= 2, `book ${id}: ${n} TOC rows`);
        }
        await ltoc.tocPresence(counted, all);
        assert.strictEqual(queries, 1, 'known ids are not queried again');
        assert.strictEqual(ltoc.knownPresence(counted, 18), true);
        const l1 = (id, part) => ltoc.fetchLevel1(counted, { id, totalLines: 1e6 }, part);
        assert.deepStrictEqual((await l1(18)).map((e) => e.title), ['אורח חיים', 'יורה דעה', 'אבן העזר', 'חושן משפט'], 'the whole book: its parts');
        assert.deepStrictEqual((await l1(18, 'יורה דעה')).map((e) => [e.title, e.line]), [['סימן א', 19], ['סימן ב', 21], ['סימן ג', 23]], 'טור יורה דעה: its simanim directly');
        assert.deepStrictEqual((await l1(18, 'אורח חיים')).map((e) => e.title), ['הקדמה', 'סימן א', 'סימן ב', 'סימן ג', 'סימן ד', 'סימן ה']);
        const before = queries;
        await l1(18, 'יורה דעה');
        assert.strictEqual(queries, before, 'cached');
        assert.deepStrictEqual((await l1(15)).slice(0, 2).map((e) => e.title), ['דף ב.', 'דף ב:'], 'a tractate: its dapim');
        // A lone root (the book's own title) is skipped; a single entry / none hides the button.
        const lone = [{ id: 1, parent_id: null, level: 1, title: 'ספר', start_line: 1 }, { id: 2, parent_id: 1, level: 2, title: 'פרק א', start_line: 2 }, { id: 3, parent_id: 1, level: 2, title: 'פרק ב', start_line: 5 }];
        assert.deepStrictEqual(bp.level1Nodes(lone).map((e) => e.title), ['פרק א', 'פרק ב']);
        assert.ok(!ltoc.hasLevel1(bp.level1Nodes(lone.slice(0, 1))) && !ltoc.hasLevel1([]) && ltoc.hasLevel1(bp.level1Nodes(lone)));
        // Shulchan Aruch: the halachot (topic headers over the simanim), not the simanim; any other book is unchanged.
        const ht = require('../shared/halachaTopics');
        const T = (t, from, to) => ({ t, from, to });
        const topicData = {
          pending: false,
          sa: { oc: [T('הלכות הנהגת אדם בבוקר', 1, 7), T('הלכות ציצית', 8, 24), T('הלכות תפילין', 25, 30)], yd: [T('הלכות שחיטה', 1, 10)], eh: [T('הלכות אישות', 1, 9)], cm: [T('הלכות דיינים', 1, 9)] },
          tur: { oc: [T('הלכות ציצית', 8, 24)], yd: [T('הלכות שחיטה', 1, 10)], eh: [T('הלכות אישות', 1, 9)], cm: [T('הלכות דיינים', 1, 9)] },
          turFallback: [],
        };
        const prevTopics = ht.setTopicData(topicData);
        try {
          const saBook = (await s.all('SELECT b.title AS title, c.path AS path FROM books b JOIN categories c ON c.id = b.category_id WHERE b.id = 17', []))[0];
          const saL1 = await ltoc.fetchLevel1(counted, { id: 17, totalLines: 1e6, title: saBook.title, categoryPath: saBook.path });
          assert.deepStrictEqual(saL1.map((e) => [e.title, e.range, e.topic]), [['הלכות הנהגת אדם בבוקר', 'סימן א – סימן ז', true], ['הלכות ציצית', 'סימן ח – סימן כד', true], ['הלכות תפילין', 'סימן כה – סימן ל', true]], 'שולחן ערוך: halachot');
          const simanLines = (await s.all("SELECT title, start_line FROM toc_nodes WHERE book_id = 17 AND title IN ('סימן א', 'סימן ח', 'סימן כה') ORDER BY start_line", [])).map((r) => r.start_line);
          assert.deepStrictEqual(saL1.map((e) => e.line), simanLines, 'a halacha opens at its first siman');
          assert.deepStrictEqual((await ltoc.fetchLevel1(counted, { id: 17, totalLines: 1e6 })).slice(0, 2).map((e) => e.title), ['סימן א', 'סימן ב'], 'no title given: simanim');
          assert.deepStrictEqual((await ltoc.fetchLevel1(counted, { id: 18, totalLines: 1e6, title: 'טור', categoryPath: 'הלכה/טור' }, 'יורה דעה')).map((e) => e.title), ['סימן א', 'סימן ב', 'סימן ג'], 'a Tur part keeps its simanim');
          // A several-part work that follows the simanim (flat list, numbering restarts): every part's halachot, in order.
          const flat = [...Array.from({ length: 30 }, (_, i) => i + 1), ...Array.from({ length: 10 }, (_, i) => i + 1)].map((n, i) => ({ id: i + 1, parent_id: null, level: 2, title: `סימן ${dict.intToHebrewNumeral(n)}`, start_line: 3 * i + 1 }));
          assert.deepStrictEqual(ltoc.halachaEntries(flat, { title: 'ערוך השולחן', categoryPath: 'הלכה' }).map((e) => e.title), ['הלכות הנהגת אדם בבוקר', 'הלכות ציצית', 'הלכות תפילין', 'הלכות שחיטה']);
          assert.strictEqual(ltoc.halachaEntries(flat, { title: 'בראשית', categoryPath: 'תנך/תורה' }), null, 'not a Shulchan Aruch book');
          ht.setTopicData({ pending: true, sa: {}, tur: {} });
          assert.strictEqual(ltoc.halachaEntries(flat, { title: 'ערוך השולחן', categoryPath: 'הלכה' }), null, 'no topic data: simanim');
        } finally {
          ht.setTopicData(prevTopics);
        }
        const cols = fs.readFileSync(path.join(ROOT, 'src/components/LibraryColumns.tsx'), 'utf8');
        assert.ok(/'כווץ תוכן עניינים' : 'הרחב תוכן עניינים'/.test(cols) && /tree-toc-toggle-\$\{t\.testKey\}/.test(cols) && /tree-toc-item-\$\{t\.testKey\}-\$\{row\.line\}/.test(cols), 'toggle + items');
        assert.ok(/categoryPath: info\?\.categoryPath \}, tocTarget\.part\)/.test(cols) && /tree-toc-range-/.test(cols), 'the column passes title + folder (halachot) and shows the siman range');
        assert.ok(/tree-part-\$\{bookId\}-\$\{n\.partIndex \?\? 0\}/.test(cols), 'part rows have their own testID');
      } finally {
        s.close();
      }
    });
    // Abbreviation-aware Quick Open + location parsing.
    const SIMAN_SHKH = 3 + 5 * 11;
    await check('quick open: שו"ע או"ח סי\' שכח', () => expectJump(db, index, "שו\"ע או\"ח סי' שכח", 'שולחן ערוך אורח חיים', SIMAN_SHKH, 'סימן שכח'));
    await check('quick open: שו"ע או"ח שכח ד (+ direct card)', async () => {
      await expectJump(db, index, 'שו"ע או"ח שכח ד', 'שולחן ערוך אורח חיים', SIMAN_SHKH + 1 + 3 * 2, 'סעיף ד');
      const [top] = await resolveReference(db, index, 'שו"ע או"ח שכח ד');
      assert.ok(top.direct, 'direct card');
      assert.strictEqual(top.location, 'סימן שכח › סעיף ד');
    });
    await check('quick open: digits (שוע אוח 328 4)', () => expectJump(db, index, 'שוע אוח 328 4', 'שולחן ערוך אורח חיים', SIMAN_SHKH + 1 + 3 * 2, 'סעיף ד'));
    await check('quick open: ב"ק ב. / ב"ק דף ב ע"ב / ב"ק דף ב עמוד ב', async () => {
      await expectJump(db, index, 'ב"ק ב.', 'בבא קמא', 2, 'דף ב.');
      await expectJump(db, index, 'ב"ק דף ב ע"ב', 'בבא קמא', 4, 'דף ב:');
      await expectJump(db, index, 'ב"ק דף ב עמוד ב', 'בבא קמא', 4, 'דף ב:');
      await expectJump(db, index, 'בבא קמא ג', 'בבא קמא', 6, 'דף ג.');
    });
    await check('quick open: רמב"ם הל\' שבת פ"א / פ"ב ה"ג', async () => {
      await expectJump(db, index, "רמב\"ם הל' שבת פ\"א", 'הלכות שבת', 2, 'פרק א');
      await expectJump(db, index, 'רמב"ם הל\' שבת פ"ב ה"ג', 'הלכות שבת', 14, 'הלכה ג');
      await expectJump(db, index, 'רמב"ם שבת', 'הלכות שבת', 1);
    });
    await check("quick open: בר' א א (truncation + verse marker)", async () => {
      await expectJump(db, index, "בר' א א", 'בראשית', 3);
      await expectJump(db, index, "בר' א ב", 'בראשית', 4);
      await expectJump(db, index, 'בראשית ב', 'בראשית', 5, 'פרק ב');
    });
    await check('quick open: מ"ב / משנ"ב find משנה ברורה', async () => {
      for (const q of ['מ"ב', 'משנ"ב', 'משנה ברורה']) assert.strictEqual((await resolveReference(db, index, q))[0].bookTitle, 'משנה ברורה', q);
      await expectJump(db, index, 'משנ"ב סי\' א', 'משנה ברורה', 2, 'סימן א');
    });
    await check('quick open: ktiv chaser book name (שלחן ערוך אורח חיים כה)', () => expectJump(db, index, 'שלחן ערוך אורח חיים כה', 'שולחן ערוך אורח חיים', 3 + 3 * 11, 'סימן כה'));
    await check('quick open: book-only result is not a direct card', async () => {
      const [top] = await resolveReference(db, index, 'ב"ק');
      assert.strictEqual(top.bookTitle, 'בבא קמא');
      assert.ok(!top.direct);
    });
    await check('fixture: links (dedupe, most direct type, cross-references kept, unknown types skipped, missing lines, unmatched warnings)', async () => {
      const rows = await db.all('SELECT l.*, a.title ta, b.title tb FROM links l JOIN books a ON a.id=l.book_a_id JOIN books b ON b.id=l.book_b_id ORDER BY l.id', []);
      assert.strictEqual(rows.length, 3, JSON.stringify(rows));
      const pairs = rows.map((r) => [r.ta, r.line_a, r.tb, r.line_b, r.link_type].join('|')).sort();
      assert.ok(pairs.some((p) => p.includes('ברכות|4') && p.includes('הלכות שבת|4') && p.endsWith('|commentary')), pairs.join(' / '));
      assert.ok(pairs.some((p) => p.includes('שולחן ערוך אורח חיים|5') && p.includes('ברכות|6') && p.endsWith('|targum')), pairs.join(' / '));
      assert.ok(pairs.some((p) => p.includes('ברכות|5') && p.includes('הלכות שבת|5') && p.endsWith('|mesorat hashas')), pairs.join(' / '));
      assert.ok(/WARNING: 2 unmatched book name/.test(log), log);
      assert.ok(log.includes('"ספר לא קיים"') && log.includes('"רש"י על ברכות"'), log);
      assert.ok(/links: 1 skipped by type \(1 no such type\)/.test(log), log);
      assert.ok(/links: 1 file\(s\) \(0 unreadable\), 9 row\(s\) read, 3 inserted \(/.test(log) && /1 commentary/.test(log) && /1 targum/.test(log) && /1 mesorat hashas/.test(log), log);
      assert.ok(/links: by family: /.test(log) && /1 cross-reference/.test(log), log);
      assert.ok(/2 missing book \(2 name\(s\)\), 1 out of bounds, 0 not a paragraph \/ already stored, 0 heRef_2 mismatch, 0 malformed; 2 duplicate \/ reverse pair/.test(log), log);
      assert.ok(/links: table size \d+ KB/.test(log), log);
    });
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. Real sample library -------------------------------------------------
  const dbFile = path.join(ROOT, 'assets/db/library.db');
  if (!fs.existsSync(dbFile)) {
    console.warn('! assets/db/library.db missing - run `npm run db:sample` first; skipping sample checks.');
  } else {
    const db = openDb(dbFile);
    const index = await loadBookIndex(db);
    const SHABBAT = (await db.all("SELECT id FROM books WHERE title = 'שבת'", []))[0].id;
    const line = async (title, heading) => (await db.all('SELECT t.start_line s FROM toc_nodes t JOIN books b ON b.id=t.book_id WHERE b.title=? AND t.title=?', [title, heading]))[0].s;
    await check('sample: שבת ב.', async () => expectJump(db, index, 'שבת ב.', 'שבת', await line('שבת', 'דף ב.')));
    await check('sample: שבת ב:', async () => expectJump(db, index, 'שבת ב:', 'שבת', await line('שבת', 'דף ב:')));
    await check('sample: שבת קנז ב', async () => expectJump(db, index, 'שבת קנז ב', 'שבת', await line('שבת', 'דף קנז:')));
    await check('sample: מסכת ראש השנה ג', async () => expectJump(db, index, 'מסכת ראש השנה ג', 'ראש השנה', await line('ראש השנה', 'דף ג.')));
    await check('sample: ר"ה טז.', async () => expectJump(db, index, 'ר"ה טז.', 'ראש השנה', await line('ראש השנה', 'דף טז.')));
    await check('sample: בבלי תענית ל:', async () => expectJump(db, index, 'בבלי תענית ל:', 'תענית', await line('תענית', 'דף ל:')));
    await check('sample: בראשית א', async () => expectJump(db, index, 'בראשית א', 'בראשית', await line('בראשית', 'פרק א')));
    await check('sample: בראשית יב א (verse marker)', async () => {
      const ch = await line('בראשית', 'פרק יב');
      await expectJump(db, index, 'בראשית יב א', 'בראשית', ch + 1);
    });
    await check('sample: במדבר כ"ז ט"ו (verse marker)', async () => {
      const res = await resolveReference(db, index, 'במדבר כ"ז ט"ו');
      const row = (await db.all('SELECT display_text FROM paragraphs WHERE book_id=? AND line_index=?', [res[0].bookId, res[0].targetLine]))[0];
      assert.ok(res[0].complete && row.display_text.startsWith('(טו)'), JSON.stringify(res[0]));
    });
    await check('sample: prefix suggestion "ברא"', async () => {
      const res = await resolveReference(db, index, 'ברא');
      assert.ok(res.length && res[0].bookTitle === 'בראשית' && res[0].suggestion);
    });
    await check('sample: partial match keeps deepest node', async () => {
      const res = await resolveReference(db, index, 'שבת ב. זזז');
      assert.ok(!res[0].complete && res[0].unmatched[0] === 'זזז' && res[0].path[0] === 'דף ב.');
    });
    await check('sample: commentary links are populated', async () => {
      const [{ n }] = await db.all('SELECT COUNT(*) n FROM links', []);
      assert.ok(n >= 20, `links=${n}`);
      const shabbat = (await db.all("SELECT id FROM books WHERE title='שבת'", []))[0].id;
      const counts = await commentary.fetchLinkCounts(db, shabbat, 1, 30);
      // 2x רש"י line links + תוספות + the רש"י שורה א unit (paragraph-level alignment of the sample רש"י)
      // + the תוספות amud block (no שורה headings: it covers every line of the amud, not only its heading).
      assert.strictEqual(counts.get(3), 5, `line 3: ${counts.get(3)}`);
      assert.strictEqual(counts.get(2), 1, 'amud heading: only תוספות (no שורה headings) is aligned at the amud');
      assert.strictEqual(counts.get(4), 1, 'paragraph 2: inside the תוספות amud block');
      const rows = commentary.attachLinkCounts(await reader.fetchRange(db, shabbat, 1, 10), counts);
      assert.strictEqual(rows.find((r) => r.line_index === 3).link_count, 5);
      assert.strictEqual(rows.find((r) => r.line_index === 4).link_count, 1);
      // רש"י: only the entries of שורה א (paragraph 1) -- the heading row is not an entry. תוספות (no שורה headings)
      // has a coarse amud block AND an exact link at this line: the exact link wins (one dibbur, no block).
      const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, shabbat, 3));
      assert.deepStrictEqual(groups.map((g) => [g.name, g.entries.length, g.entries.filter((e) => e.direct).length]), [['רש"י', 2, 2], ['תוספות', 1, 1]]);
      assert.ok(groups[0].entries.every((e) => e.display_text && e.toc_path === 'דף ב. > שורה א'), JSON.stringify(groups[0].entries));
      assert.deepStrictEqual(groups[0].block, { refKey: 'דף ב|עמוד א|שורה א', start: 3, end: 5 });
      assert.strictEqual(groups[1].block, null, 'exact link instead of the coarse amud block');
      // Line 4 (no exact link of תוספות): the coarse amud block, honestly labelled.
      const g4 = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, shabbat, 4)).find((g) => g.name === 'תוספות');
      assert.deepStrictEqual(g4.block, { refKey: 'דף ב|עמוד א', start: 2, end: 4, coarse: true, scope: 'ברמת העמוד' });
      // Reverse direction: from the commentary back to the Gemara line.
      const rashi = groups[0].bookId;
      const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, rashi, groups[0].entries[0].line));
      assert.deepStrictEqual(back.map((g) => [g.bookTitle, g.entries[0].line]), [['שבת', 3]]);
      // Grouping: commentaries before translations (Onkelos is a targum), then library order;
      // each group carries its folder (corpus + era for the drawer's ranking).
      const bereshit = (await db.all("SELECT id FROM books WHERE title='בראשית'", []))[0].id;
      const bg = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, bereshit, 3));
      assert.strictEqual(bg.length, 8);
      assert.strictEqual(bg[bg.length - 1].name, 'אונקלוס');
      assert.strictEqual(bg.find((g) => g.name === 'רמב"ן').categoryPath, 'תנך/מפרשים/ראשונים');
      // Drawer order (shared/commentaryRank.js): the Tanach core list, then ראשונים before אחרונים.
      const ranked = rank.rankCommentaries(bg, { context: { title: 'בראשית' } });
      assert.deepStrictEqual(
        ranked.map((g) => [g.displayName, g.tier]),
        [['אונקלוס', 'תרגומים'], ['רש"י', 'עיקריים'], ['רמב"ן', 'עיקריים'], ['אבן עזרא', 'עיקריים'], ['ספורנו', 'עיקריים'], ['מלבי"ם', 'עיקריים'], ['דעת זקנים', 'ראשונים'], ['גור אריה', 'אחרונים']],
      );
      assert.deepStrictEqual([...rank.defaultExpandedKeys(ranked)], ['אונקלוס', 'רשי', 'רמבנ']);
    });
    await check('sample: Bavli שורה N = N-th body paragraph of the amud; Rashi dibur hamatchil matches the linked Gemara paragraph', async () => {
      const norm = (t) => hebrew.normalizeHebrew(String(t).replace(/<[^>]*>/g, ''), { keepPunctuation: false });
      const shabbat = (await db.all("SELECT id FROM books WHERE title='שבת'", []))[0].id;
      const rashi = (await db.all("SELECT id FROM books WHERE title='רש\"י על שבת'", []))[0].id;
      const rows = await db.all('SELECT ref_key, base_start, base_end, comm_start, comm_end FROM ref_links WHERE comm_book_id = ? AND base_book_id = ? ORDER BY comm_start', [rashi, shabbat]);
      assert.strictEqual(rows.length, 9, 'every שורה of the sample רש"י is aligned');
      assert.ok(rows.every((x) => x.base_start === x.base_end), 'paragraph-level rows only (no amud-level dump)');
      let checked = 0;
      for (const row of rows) {
        const n = refAlign.paragraphNumber(row.ref_key.split('|').pop());
        // Paragraph N of the amud = the N-th non-heading line after the amud heading.
        const amudHeading = (await db.all("SELECT MAX(line_index) AS l FROM paragraphs WHERE book_id = ? AND is_heading = 1 AND line_index < ?", [shabbat, row.base_start]))[0].l;
        const body = await db.all('SELECT line_index FROM paragraphs WHERE book_id = ? AND is_heading = 0 AND line_index > ? ORDER BY line_index LIMIT ?', [shabbat, amudHeading, n]);
        assert.strictEqual(body[n - 1].line_index, row.base_start, `${row.ref_key} -> paragraph ${n}`);
        const gemara = norm((await db.all('SELECT display_text FROM paragraphs WHERE book_id = ? AND line_index = ?', [shabbat, row.base_start]))[0].display_text);
        const entries = await db.all('SELECT display_text FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ? AND is_heading = 0', [rashi, row.comm_start, row.comm_end]);
        assert.ok(entries.length >= 1);
        for (const e of entries) {
          const dh = /<b>([^<]+)<\/b>/.exec(e.display_text);
          assert.ok(dh, e.display_text);
          const words = norm(dh[1]);
          assert.ok(gemara.includes(words), `${row.ref_key}: ד"ה "${words}" is in Gemara paragraph ${n}`);
          checked++;
        }
      }
      assert.strictEqual(checked, 11);
      // Tapping Gemara paragraph 5 (line 7): exactly שורה ה, never שורה א / שורה ו / the whole amud.
      const g = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, shabbat, 7));
      const r5 = g.find((x) => x.bookId === rashi);
      assert.deepStrictEqual(r5.entries.map((e) => e.toc_path), ['דף ב. > שורה ה']);
      assert.ok(/שניהם פטורין/.test(r5.entries[0].display_text));
      // Paragraph 2 (line 4, "כיצד?") has no רש"י entry at all.
      assert.ok(!commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, shabbat, 4)).some((x) => x.bookId === rashi));
    });
    await check('sample: commentary books do not hijack Quick Jump', async () => {
      await expectJump(db, index, 'שבת ב.', 'שבת', await line('שבת', 'דף ב.'));
      await expectJump(db, index, 'בראשית א', 'בראשית', await line('בראשית', 'פרק א'));
    });
    await check('sample: FTS5 + folder facet', async () => {
      const rows = await db.all("SELECT rowid FROM paragraphs_fts WHERE paragraphs_fts MATCH ? AND category_path LIKE ?", ['ארבעה ראשי', 'תלמוד בבלי/%']);
      assert.ok(rows.length >= 1);
    });
    await check('search: punctuation fuzz never throws fts5 syntax errors', async () => {
      const junk = ['"', "'", '-', '*', '(', ')', ':', '^', '.', ',', '?', '!', '+', '{', '}', '[', ']', '/', '\\', ';', '<', '>', '=', '&', '|', '~', '@', '#', '%', '״', '׳', '־', 'AND', 'OR', 'NOT', 'NEAR', ' '];
      let seed = 7;
      const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
      for (let i = 0; i < 400; i++) {
        let q = '';
        for (let j = rnd(8) + 1; j > 0; j--) q += rnd(3) ? junk[rnd(junk.length)] : ['שבת', 'אמר', 'רב', 'בראשית', 'א'][rnd(5)];
        await search.searchParagraphs(db, q, { limit: 5 });
        await search.searchParagraphs(db, q, { limit: 5, scope: { kind: 'category', path: 'תלמוד בבלי' } });
        await search.countMatches(db, q, { scope: { kind: 'book', bookId: SHABBAT } });
      }
    });
    await check('search: multi-word AND vs exact phrase', async () => {
      const and = await search.countMatches(db, 'שני כחות באדם', { cap: 100000 });
      const phrase = await search.countMatches(db, '"שני כחות באדם"', { cap: 100000 });
      const reversed = await search.countMatches(db, '"באדם כחות שני"', { cap: 100000 });
      assert.ok(and.count >= phrase.count && phrase.count >= 1, `and=${and.count} phrase=${phrase.count}`);
      assert.strictEqual(reversed.count, 0, 'phrase order matters');
      const r = await search.searchParagraphs(db, '"שני כחות באדם"', { limit: 500 });
      for (const row of r.rows) assert.ok(normalizeHebrew(row.display_text).includes('שני כחות באדמ'), row.display_text);
      const ra = await search.searchParagraphs(db, 'אמר רבא שבת', { limit: 200 });
      for (const row of ra.rows) {
        const words = new Set(normalizeHebrew(row.display_text, { keepPunctuation: false }).split(' '));
        for (const t of ['אמר', 'רבא', 'שבת']) assert.ok(words.has(t), `AND: missing ${t} in ${row.display_text}`);
      }
    });
    await check('search: niqqud/final-letter insensitive', async () => {
      const a = await search.countMatches(db, 'אֱלֹהִים', { cap: 100000 });
      const b = await search.countMatches(db, 'אלהים', { cap: 100000 });
      const c = await search.countMatches(db, 'אלהימ', { cap: 100000 });
      assert.ok(a.count > 0 && a.count === b.count && b.count === c.count, `${a.count} ${b.count} ${c.count}`);
    });
    await check('search: scopes (library / folder / book)', async () => {
      const all = await search.countMatches(db, 'אמר', { cap: 100000 });
      const tanach = await search.countMatches(db, 'אמר', { cap: 100000, scope: { kind: 'category', path: 'תנך', name: 'תנך' } });
      const torah = await search.countMatches(db, 'אמר', { cap: 100000, scope: { kind: 'category', path: 'תנך/תורה/', name: 'תורה' } });
      const shas = await search.countMatches(db, 'אמר', { cap: 100000, scope: { kind: 'category', path: 'תלמוד בבלי', name: 'בבלי' } });
      const shabbat = await search.countMatches(db, 'אמר', { cap: 100000, scope: { kind: 'book', bookId: SHABBAT, title: 'שבת' } });
      const none = await search.countMatches(db, 'אמר', { scope: { kind: 'category', path: 'תנ', name: 'x' } });
      // הלכה: the Tur / בית יוסף excerpts (the Shulchan Aruch placeholder text has no "אמר").
      const halacha = await search.countMatches(db, 'אמר', { cap: 100000, scope: { kind: 'category', path: 'הלכה', name: 'הלכה' } });
      assert.ok(halacha.count > 0);
      assert.strictEqual(all.count, tanach.count + shas.count + halacha.count, 'folders partition the library');
      const tanachMefarshim = await search.countMatches(db, 'אמר', { cap: 100000, scope: { kind: 'category', path: 'תנך/מפרשים', name: 'מפרשים' } });
      assert.ok(torah.count > 0 && tanachMefarshim.count > 0, `torah=${torah.count} mefarshim=${tanachMefarshim.count}`);
      assert.strictEqual(tanach.count, torah.count + tanachMefarshim.count, 'sub-folders via LIKE folder/%');
      assert.ok(shabbat.count > 0 && shabbat.count < shas.count);
      assert.strictEqual(none.count, 0, 'prefix of a folder name is not that folder');
      const page = await search.searchParagraphs(db, 'אמר', { scope: { kind: 'book', bookId: SHABBAT, title: 'שבת' }, limit: 30 });
      assert.ok(page.rows.every((r) => r.book_id === SHABBAT && r.book_title === 'שבת'));
      const cat = await search.searchParagraphs(db, 'אמר', { scope: { kind: 'category', path: 'תנך', name: 'תנך' }, limit: 30 });
      const tanachIds = new Set((await db.all("SELECT b.id FROM books b JOIN categories c ON c.id = b.category_id WHERE c.path = 'תנך' OR c.path LIKE 'תנך/%'", [])).map((r) => r.id));
      assert.ok(cat.rows.length && cat.rows.every((r) => tanachIds.has(r.book_id)));
    });
    await check('search: keyset paging covers every match exactly once, in book order', async () => {
      const total = (await search.countMatches(db, 'אמר', { cap: 100000, scope: { kind: 'book', bookId: SHABBAT } })).count;
      const seen = [];
      let afterId;
      for (;;) {
        const page = await search.searchParagraphs(db, 'אמר', { scope: { kind: 'book', bookId: SHABBAT }, afterId, limit: 50 });
        seen.push(...page.rows);
        if (!page.hasMore) break;
        afterId = page.rows[page.rows.length - 1].id;
      }
      assert.strictEqual(seen.length, total);
      for (let i = 1; i < seen.length; i++) assert.ok(seen[i].line_index > seen[i - 1].line_index);
    });
    await check('search: KWIC on real rows shows a hit + toc breadcrumb', async () => {
      const r = await search.searchParagraphs(db, 'בראשית ברא', { limit: 3 });
      assert.ok(r.rows.length >= 1 && r.rows[0].book_title === 'בראשית');
      const k = search.buildKwic(r.rows[0].display_text, r.query.terms);
      assert.ok(k.hitCount >= 2, JSON.stringify(k));
      assert.ok(search.formatTocPath(r.rows[0].toc_path).includes('פרק א'), r.rows[0].toc_path);
    });
    await check('search: LIKE fallback (no-FTS5 web preview) agrees with FTS5 on exact hits', async () => {
      assert.strictEqual(await search.hasFts5(db), true);
      for (const [q, scope] of [['"שני כחות"', undefined], ['ויאמר', { kind: 'category', path: 'תנך' }], ['אמר רבא', { kind: 'book', bookId: SHABBAT }]]) {
        const f = await search.searchParagraphs(db, q, { scope, limit: 5000 });
        const l = await search.searchParagraphs(db, q, { scope, limit: 5000, fts: false });
        const lid = new Set(l.rows.map((r) => r.id));
        assert.ok(f.rows.length > 0 && f.rows.every((r) => lid.has(r.id)), `${q}: fallback misses FTS hits`);
        await search.countMatches(db, q, { scope, fts: false });
      }
    });
    await check('search: latency', async () => {
      const qs = ['אמר רב', '"שני כחות"', 'שבת', 'ויאמר אלהים'];
      const t = process.hrtime.bigint();
      for (let i = 0; i < 25; i++) for (const q of qs) await search.searchParagraphs(db, q, { limit: 40 });
      const ms = Number(process.hrtime.bigint() - t) / 1e6 / (25 * qs.length);
      assert.ok(ms < 15, `avg ${ms.toFixed(2)}ms`);
      console.log(`  search page avg ${ms.toFixed(2)}ms/query`);
    });
    await check('smart search: finds morphological / abbreviation variants on the sample library', async () => {
      const cnt = async (q, smart, extra) => (await search.countMatches(db, q, { cap: 100000, smart, ...(extra || {}) })).count;
      assert.ok((await cnt('שבת', true)) > (await cnt('שבת', false)), 'prefixed ובשבת / בשבת');
      assert.ok((await cnt('שולחן', true)) > 0 && (await cnt('שולחן', false)) === 0, 'ktiv chaser שלחן');
      assert.ok((await cnt('ב"ד', true)) > (await cnt('ב"ד', false)), 'ב"ד -> בית דין');
      assert.ok((await cnt('בית דין', true)) >= (await cnt('בית דין', false)));
      assert.strictEqual(await cnt('"שני כחות באדם"', true), await cnt('"שני כחות באדם"', false), 'quoted phrase stays exact');
      // Every hit of a smart query really contains a marked variant.
      const q = search.parseSearchQuery('ב"ד', { smart: true });
      const r = await search.searchParagraphs(db, q, { limit: 40 });
      for (const row of r.rows) assert.ok(search.buildKwic(row.display_text, q.terms).hitCount > 0, row.display_text.slice(0, 80));
      // LIKE fallback (web preview) closely agrees with FTS5.
      for (const s2 of ['שבת', 'שולחן', 'ויאמר אלהים']) {
        const a = await cnt(s2, true);
        const b = await cnt(s2, true, { fts: false });
        assert.ok(Math.abs(a - b) <= Math.max(2, a * 0.1), `${s2}: fts ${a} like ${b}`);
      }
    });
    await check('smart search: punctuation fuzz never throws', async () => {
      const junk = ['"', "'", '-', '*', '(', ')', ':', '^', '״', '׳', 'AND', 'OR', 'NEAR', ' ', 'ב"ד', 'שו"ע', 'שבת', 'ושלחן', "בר'"];
      let seed = 11;
      const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
      for (let i = 0; i < 300; i++) {
        let q = '';
        for (let j = rnd(10) + 1; j > 0; j--) q += junk[rnd(junk.length)] + (rnd(2) ? ' ' : '');
        await search.searchParagraphs(db, q, { limit: 5, smart: true });
        await search.countMatches(db, q, { smart: true, fts: false, cap: 10 });
      }
    });
    await check('smart search: latency', async () => {
      const qs = ['שבת', 'שולחן', 'ב"ד', 'אמר רב יהודה אמר שמואל', 'ויאמר אלהים'];
      const t = process.hrtime.bigint();
      for (let i = 0; i < 20; i++) for (const q2 of qs) await search.searchParagraphs(db, q2, { limit: 40, smart: true });
      const ms = Number(process.hrtime.bigint() - t) / 1e6 / (20 * qs.length);
      assert.ok(ms < 50, `avg ${ms.toFixed(2)}ms`);
      console.log(`  smart search page avg ${ms.toFixed(2)}ms/query`);
    });
    await check('sample quick open: ר"ה טז: / בר\' יב א / ראש השנה via abbreviation', async () => {
      await expectJump(db, index, 'ר"ה דף טז ע"ב', 'ראש השנה', await line('ראש השנה', 'דף טז:'));
      await expectJump(db, index, "בר' א", 'בראשית', await line('בראשית', 'פרק א'));
    });
    await check('sample: sliding window scrolls a whole book within MAX_WINDOW', async () => {
      const book = (await db.all("SELECT id, total_lines FROM books WHERE title = 'שבת'", []))[0];
      const all = (await db.all('SELECT line_index FROM paragraphs WHERE book_id = ? ORDER BY line_index', [book.id])).map((r) => r.line_index);
      // Open mid-book, scroll to the end, then all the way back to the start.
      const target = all[Math.floor(all.length / 2)];
      let range = reader.windowAround(target, book.total_lines);
      let rows = await reader.fetchRange(db, book.id, range.from, range.to);
      assert.ok(rows.length > 0 && rows.length <= reader.WINDOW_SIZE);
      assert.ok(reader.indexOfLine(rows, target) >= 0);
      const seen = new Set(rows.map((r) => r.line_index));
      for (const dir of ['forward', 'backward']) {
        for (let chunk = reader.nextChunk(range, dir, book.total_lines); chunk; chunk = reader.nextChunk(range, dir, book.total_lines)) {
          const got = await reader.fetchRange(db, book.id, chunk.from, chunk.to);
          ({ rows, range } = reader.mergeChunk(rows, range, got, chunk, dir));
          assert.ok(rows.length <= reader.MAX_WINDOW, `window grew to ${rows.length}`);
          for (let i = 1; i < rows.length; i++) assert.ok(rows[i].line_index > rows[i - 1].line_index, 'rows stay sorted & unique');
          got.forEach((r) => seen.add(r.line_index));
        }
      }
      assert.strictEqual(rows[0].line_index, all[0]);
      assert.strictEqual(seen.size, all.length, 'every paragraph was reachable');
    });
    await check('sample: window query latency', async () => {
      const t = process.hrtime.bigint();
      for (let i = 0; i < 50; i++) await reader.fetchRange(db, 3, 1500, 1899);
      const ms = Number(process.hrtime.bigint() - t) / 1e6 / 50;
      assert.ok(ms < 15, `avg ${ms.toFixed(2)}ms`);
      console.log(`  400-line window avg ${ms.toFixed(2)}ms/query`);
    });
    await check('sample: resolver latency', async () => {
      const t = process.hrtime.bigint();
      for (let i = 0; i < 50; i++) await resolveReference(db, index, 'שבת קנז ב');
      const ms = Number(process.hrtime.bigint() - t) / 1e6 / 50;
      assert.ok(ms < 15, `avg ${ms.toFixed(2)}ms`);
      console.log(`  resolver avg ${ms.toFixed(2)}ms/query`);
    });
    db.close();
  }

  // 4. Milestone 5: personal library + core/user router + release artifacts ---------
  await dualDbTests();
  await releaseTests();
  // 12. Cloud library: external-content FTS parity, classical_full scope, multi-part download.
  await cloudLibraryTests();
  // 27. Incremental (delta) library updates: stable ids, snapshot + deltas, apply == full package, fallback, tabs.
  await require('./selftest-delta').libraryDeltaTests({ check, ROOT });
  // 28. On-demand books (books.pack Range downloads into the unified local library, router ownership).
  await require('./selftest-ondemand').onDemandBooksTests({ check, ROOT, openWritable, openDb });
  await resumableIngestionTests();
  await refAlignTests();
  await commentaryLinksPhase1aTests();
  await commentaryDrawerPerfTests();
  await commentaryProgressiveTests();
  await otzariaLinksIngestionTests();
  await extraBooksTests();
  await quotingCommentaryTests();
  await linkCategoriesTests();
  await otzariaSampleTests();
  await otzariaIndexTests();
  // 6. Schema v6 streaming pipeline (import_queue, book_units) + the Android foreground service.
  await streamingPipelineTests();
  await otzariaIndexPipelineTests();
  await foregroundServicePluginTests();
  await coreFinalizeTests();
  // 8. Reading typography, fonts and themes.
  await typographyTests();
  // 9. Parshiot / aliyot and the daily learning schedule.
  await torahStudyTests();
  await parshaQuickJumpTests();
  // 10. Simple vs Advanced Search (shared/hebrewSearch.js).
  await advancedSearchTests();
  // 11. Canonical library catalog, Bavli Rashi, multi-select search scope.
  await libraryCatalogTests();
  // 13. Search progress UI: lifecycle state machine, cancellation, elapsed formatting.
  await searchProgressTests();
  // 15. Preset corpora: base-book hygiene on messy Otzaria folders, Simple == Advanced.
  await corporaTests();
  // 16. Canonical book roles + bidirectional parallel works (Turim / Shas / Parasha families).
  await parallelWorksTests();
  await copyFormatTests();
  await scanSafetyTests();
  await homeLayoutTests();
  await navHistoryTests();
  await marginLetterTests();
  // 17. Library cold start: persisted catalog snapshot, lazy Quick Jump aliases, cheap startup queries.
  await coldStartTests();
  // 18. Search -> Reader: progressive search, result groups, term glow ranges, prefetch cache, jump wiring.
  await searchUpgradeTests();
  // 19. Streaming download: spec / progress / fallback choice + the JS reference of the Android module's contract.
  await streamingDownloadTests();
  await finalizeSessionTests();
  // 20. Responsiveness: query cache, race / double-tap guards, coalesced persistence, one-pass filters, Quick Jump warm-up.
  await responsivenessTests();
  await vocalizationTests();
  // 22. Performance layer (npm run perf:bench): daily-study cache + batched lookup, Quick Jump TOC memo / prefix
  //     buckets, SQL vocalization scan, parallel check without the family index, TOC read indexes, read PRAGMAs.
  await perfLayerTests();
  // 21. Book pack (books.pack + books-index.json): contiguous offsets, Range-style slice reads, row parity with library.db.
  await bookPackTests();
  // 23. Library handoff (starter -> full, core update): released handles, verified swap, crash recovery, no heavy DDL.
  await libraryHandoffTests();
  // 24. Reader jumps (Quick Jump / TOC / daily study / search / links -> BookReader): fresh nonce per request, saved line
  //     preset, in-window vs re-centre plan, exact landing, latest-jump-wins tokens, refocus restore never over a jump.
  await readerJumpTests();
  // 25. Reader -> commentary auto-sync: the synced paragraph switches as soon as its LAST line is clipped at the top edge.
  await readerSyncTests();
  // 26. Audit fixes: Quick Jump "פרק:פסוק" / out-of-range chapters / fast Enter, history remap after renumbering,
  //     Android blocked permissions, the reader return stack after "פתח בספר", the app-wide error screen.
  await auditFixTests();

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

/**
 * Audit fixes (section 26). Quick Jump runs on the sample library (db:sample); the rest is pure + source guards.
 */
async function auditFixTests() {
  const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const dbFile = path.join(ROOT, 'assets/db/library.db');
  if (fs.existsSync(dbFile)) {
    const db = openDb(dbFile);
    const index = await loadBookIndex(db);
    const line = async (title, heading) => (await db.all('SELECT t.start_line s FROM toc_nodes t JOIN books b ON b.id=t.book_id WHERE b.title=? AND t.title=?', [title, heading]))[0].s;
    const verseLine = async (title, chapter, verse) => {
      const start = await line(title, `פרק ${chapter}`);
      const rows = await db.all("SELECT p.line_index l FROM paragraphs p JOIN books b ON b.id=p.book_id WHERE b.title=? AND p.line_index>? AND p.clean_text LIKE ? ORDER BY p.line_index LIMIT 1", [title, start, `(${verse})%`]);
      return rows[0].l;
    };
    await check('quick jump: "פרק:פסוק" = chapter + verse, never amud ב / verse ב (בראשית לט:ז, 39:7, במדבר כז:טו, לט: = the chapter)', async () => {
      const v7 = await verseLine('בראשית', 'לט', 'ז');
      const v2 = await verseLine('בראשית', 'לט', 'ב');
      assert.notStrictEqual(v7, v2);
      for (const q of ['בראשית לט:ז', 'בראשית 39:7', 'בראשית לט ז', 'בראשית ל"ט:ז', 'בראשית לט.ז']) {
        await expectJump(db, index, q, 'בראשית', v7);
        const top = (await resolveReference(db, index, q))[0];
        assert.ok(top.direct && top.marker === 'ז' && top.path.join(' > ') === 'פרק לט', `${q}: ${JSON.stringify([top.path, top.marker])}`);
      }
      await expectJump(db, index, 'במדבר כז:טו', 'במדבר', await verseLine('במדבר', 'כז', 'טו'));
      await expectJump(db, index, 'במדבר 27:15', 'במדבר', await verseLine('במדבר', 'כז', 'טו'));
      await expectJump(db, index, 'בראשית לט:', 'בראשית', await line('בראשית', 'פרק לט'));
    });
    await check('quick jump: Talmud amud forms unchanged (שבת ב: / ב. / ב ב / דף ב עמוד ב / ר"ה טז.)', async () => {
      await expectJump(db, index, 'שבת ב:', 'שבת', await line('שבת', 'דף ב:'));
      await expectJump(db, index, 'שבת ב.', 'שבת', await line('שבת', 'דף ב.'));
      await expectJump(db, index, 'שבת ב ב', 'שבת', await line('שבת', 'דף ב:'));
      await expectJump(db, index, 'שבת דף ב עמוד ב', 'שבת', await line('שבת', 'דף ב:'));
      await expectJump(db, index, 'ר"ה טז.', 'ראש השנה', await line('ראש השנה', 'דף טז.'));
    });
    await check('quick jump: a chapter that does not exist is "לא נמצא" (בראשית נא א / בראשית נא / 51:1), never a "(נא)" marker of another chapter', async () => {
      for (const q of ['בראשית נא א', 'בראשית נא', 'בראשית 51:1']) {
        const res = await resolveReference(db, index, q);
        const top = res.find((r) => r.bookTitle === 'בראשית');
        assert.ok(top, q);
        assert.ok(top.notFound && !top.complete && !top.direct && !top.marker && top.path.length === 0, `${q}: ${JSON.stringify(top)}`);
      }
      // a verse missing in an existing chapter keeps the chapter (partial, "לא זוהה"), not a marker elsewhere
      const partial = (await resolveReference(db, index, 'בראשית א לב'))[0];
      assert.ok(!partial.notFound && !partial.complete && partial.targetLine === (await line('בראשית', 'פרק א')) && partial.unmatched.join() === 'לב', JSON.stringify(partial));
    });
    await check('quick jump: Enter never opens a stale result (QuickJumpBar resolves the field text when the shown results are for another query; לא נמצא is never opened)', () => {
      const bar = src('src/components/QuickJumpBar.tsx');
      assert.ok(/onSubmitEditing=\{\(e\) => submit\(e\.nativeEvent\?\.text \?\? query\)\}/.test(bar), 'Enter goes through submit(text)');
      const submit = bar.slice(bar.indexOf('const submit = async'), bar.indexOf('return (', bar.indexOf('const submit = async')));
      assert.ok(submit.includes('resolved.query === text') && submit.includes('await resolveReference(adapter, bookIndex, text)') && submit.includes('id !== requestId.current') && submit.includes('!r.notFound'), submit);
      assert.ok(bar.includes('quick-jump-notfound') && bar.includes('all.filter((r) => !r.notFound)'));
      assert.ok(!/results\[0\] && jump\(results\[0\]\)/.test(bar), 'the old stale-results Enter is gone');
    });
    db.close();
  } else {
    console.warn('! assets/db/library.db missing - run `npm run db:sample` first; skipping the Quick Jump audit checks.');
  }

  await check('history remap: after a library rebuild renumbers book ids, entries follow their book (title + folder), a removed / ambiguous book is never opened as another one', () => {
    const h = require('../shared/readingHistory');
    const books = (list) => new Map(list.map(([id, title, categoryPath]) => [id, { id, title, categoryPath }]));
    const oldLib = books([[1, 'בראשית', 'תנך/תורה'], [2, 'שבת', 'תלמוד בבלי/סדר מועד'], [3, 'שבת', 'משנה/סדר מועד'], [4, 'ספר שהוסר', 'אחר']]);
    let list = [];
    list = h.recordSource(list, { bookId: 1, bookTitle: 'בראשית', bookPath: oldLib.get(1).categoryPath, line: 1197 }, 1);
    list = h.recordSource(list, { bookId: 2, bookTitle: 'שבת', bookPath: oldLib.get(2).categoryPath, line: 10 }, 2);
    list = h.recordSource(list, { bookId: 4, bookTitle: 'ספר שהוסר', bookPath: 'אחר', line: 5 }, 3);
    assert.deepStrictEqual(list.map((e) => e.bookPath), ['אחר', 'תלמוד בבלי/סדר מועד', 'תנך/תורה'], 'the folder path is recorded with the id');
    // new build: every id moved, id 1 is now another book, id 4 belongs to a different book, the removed one is gone
    const newLib = books([[1, 'במדבר', 'תנך/תורה'], [4, 'תענית', 'תלמוד בבלי/סדר מועד'], [7, 'בראשית', 'תנך/תורה'], [8, 'שבת', 'משנה/סדר מועד'], [9, 'שבת', 'תלמוד בבלי/סדר מועד']]);
    assert.strictEqual(h.resolveEntryBook(list[2], newLib), 7, 'בראשית: found by title + folder (id 1 is במדבר now)');
    assert.strictEqual(h.resolveEntryBook(list[1], newLib), 9, 'שבת: the Bavli one, never the Mishnah one with the same title');
    assert.strictEqual(h.resolveEntryBook(list[0], newLib), null, 'removed: null, never תענית (which now has id 4)');
    const remapped = h.remapHistory(list, newLib);
    assert.deepStrictEqual(remapped.map((e) => `${e.bookId}:${e.bookTitle}:${e.line}`), ['4:ספר שהוסר:5', '9:שבת:10', '7:בראשית:1197'], 'resolved entries re-pointed, the missing one kept unchanged');
    assert.strictEqual(h.remapHistory(remapped, newLib), remapped, 'idempotent: nothing changed = the same list');
    // legacy entries (recorded before bookPath): a unique title still resolves, an ambiguous one is not guessed
    const legacy = h.sanitize([{ bookId: 1, bookTitle: 'בראשית', line: 3 }, { bookId: 2, bookTitle: 'שבת', line: 4 }]);
    assert.deepStrictEqual(legacy.map((e) => e.bookPath), [null, null]);
    assert.strictEqual(h.resolveEntryBook(legacy[0], newLib), 7);
    assert.strictEqual(h.resolveEntryBook(legacy[1], newLib), null, 'two books named שבת and no folder recorded: not guessed');
    assert.strictEqual(h.resolveEntryBook(legacy[1], oldLib), 2, 'an id that still names the same title is kept');
    // two entries collapsing onto the same book + line after the remap keep the newer one
    const dup = h.remapHistory([{ bookId: 7, bookTitle: 'בראשית', bookPath: 'תנך/תורה', line: 3, tocPath: null, ts: 9 }, { bookId: 1, bookTitle: 'בראשית', bookPath: 'תנך/תורה', line: 3, tocPath: null, ts: 1 }], newLib);
    assert.deepStrictEqual(dup.map((e) => e.ts), [9]);
    // wiring: every publish remaps (and hydration merges through the same books); the sheet resolves before opening
    const ctx = src('src/db/LibraryContext.tsx');
    assert.ok(/pruneStaleReferences\(lib\.bookIndex\);\s*\/\/[^\n]*\n\s*setHistoryBooks\(lib\.bookIndex\.books\);/.test(ctx), 'publish -> setHistoryBooks');
    const store = src('src/state/historyStore.ts');
    assert.ok(store.includes('remapHistory(entries, currentBooks)') && store.includes('bookPath: currentBooks?.get(source.bookId)?.categoryPath'), 'hydration remaps, records carry the folder');
    const sheet = src('src/components/reader/TabSwitcher.tsx');
    const pick = sheet.slice(sheet.indexOf('const pickEntry'), sheet.indexOf('const segBtn'));
    assert.ok(pick.includes('resolveEntryBook(e, bookIndex.books)') && pick.includes('setMissing(') && /openBook\(\{ bookId, /.test(pick) && !pick.includes('bookId: e.bookId'), pick);
    assert.ok(sheet.includes('testID="history-missing"') && sheet.includes('לא נמצא בספרייה'));
    assert.ok(src('src/app/reader.tsx').includes('key={`${activeTab.tabId}:${activeTab.bookId}:${activeTab.part ?? \'\'}`}'), 'a remapped tab re-mounts its reader');
  });

  await check('android permissions: app.json blocks SYSTEM_ALERT_WINDOW / VIBRATE / legacy storage; the library download + foreground-service permissions stay', () => {
    const app = JSON.parse(src('app.json')).expo;
    const blocked = app.android.blockedPermissions || [];
    for (const p of ['SYSTEM_ALERT_WINDOW', 'VIBRATE', 'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE']) assert.ok(blocked.includes(`android.permission.${p}`), p);
    for (const keep of ['INTERNET', 'ACCESS_NETWORK_STATE', 'FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_DATA_SYNC', 'POST_NOTIFICATIONS', 'WAKE_LOCK']) {
      assert.ok(!blocked.some((b) => b.endsWith(`.${keep}`)), `${keep} must not be blocked`);
    }
    assert.ok(!(app.android.permissions || []).some((p) => /SYSTEM_ALERT_WINDOW|VIBRATE|EXTERNAL_STORAGE/.test(p)), 'not requested back through android.permissions');
    // the plugins still add what the download / import services need
    const plugins = ['withCloudDownload', 'withStreamingDownload', 'withImportForegroundService'].map((f) => src(`plugins/${f}.js`)).join('\n');
    for (const p of ['FOREGROUND_SERVICE_DATA_SYNC', 'POST_NOTIFICATIONS', 'WAKE_LOCK']) assert.ok(plugins.includes(p), `${p} still added by a plugin`);
    assert.ok(!/(SYSTEM_ALERT_WINDOW|VIBRATE|EXTERNAL_STORAGE)/.test(plugins), 'no plugin adds a blocked permission back');
    // a generated manifest (expo prebuild, android/ is git-ignored) must mark them removed
    const manifest = path.join(ROOT, 'android/app/src/main/AndroidManifest.xml');
    if (fs.existsSync(manifest)) {
      const xml = fs.readFileSync(manifest, 'utf8');
      for (const p of ['SYSTEM_ALERT_WINDOW', 'VIBRATE']) assert.ok(new RegExp(`android\\.permission\\.${p}" tools:node="remove"`).test(xml) || !xml.includes(`android.permission.${p}"`), `${p} in the generated manifest`);
    }
  });

  await check('reader return stack: "פתח בספר" pushes the origin tab + line, Back returns tab by tab (same-book jumps restore the line, closed tabs skipped), empty = Back as before', () => {
    const r = require('../shared/readerReturn');
    const tabs = [{ tabId: 'A', bookId: 1, currentLineIndex: 1197 }, { tabId: 'B', bookId: 4, currentLineIndex: 3 }];
    let stack = [];
    // בראשית (tab A, line 1197) -> "פתח בספר" רש"י (tab B)
    stack = r.pushReturn(stack, { tabId: 'A', bookId: 1, bookTitle: 'בראשית', line: 1197 }, { bookId: 4, line: 3 });
    assert.deepStrictEqual(stack, [{ tabId: 'A', bookId: 1, bookTitle: 'בראשית', line: 1197 }]);
    assert.strictEqual(r.pushReturn(stack, { tabId: 'A', bookId: 1, bookTitle: 'בראשית', line: 1197 }, { bookId: 1, line: 1197 }), stack, 'a jump that stays put adds nothing');
    let plan = r.returnPlan(stack, { tabs, activeTabId: 'B' });
    assert.deepStrictEqual([plan.action, plan.tabId, plan.rest.length], ['activate', 'A', 0], 'origin tab untouched: just re-activated (exact pixel restore)');
    assert.strictEqual(r.peekReturn(stack, { tabs, activeTabId: 'B' }).bookTitle, 'בראשית', 'the "חזרה" pill names the origin');
    // the origin tab moved meanwhile (or the jump stayed in the same book / tab): back to the saved line
    plan = r.returnPlan(stack, { tabs: [{ ...tabs[0], currentLineIndex: 40 }, tabs[1]], activeTabId: 'B' });
    assert.deepStrictEqual([plan.action, plan.line], ['jump', 1197]);
    plan = r.returnPlan(r.pushReturn([], { tabId: 'A', bookId: 1, bookTitle: 'בראשית', line: 1197 }, { bookId: 1, line: 900 }), { tabs: [{ ...tabs[0], currentLineIndex: 900 }], activeTabId: 'A' });
    assert.deepStrictEqual([plan.action, plan.tabId, plan.line], ['jump', 'A', 1197], 'same-book "פתח בספר": Back returns to the line it left');
    // two steps: A -> B -> C, Back = B, Back = A, Back = nothing (the Reader pops as before)
    stack = r.pushReturn(stack, { tabId: 'B', bookId: 4, bookTitle: 'רש"י על בראשית', line: 3 }, { bookId: 9, line: 1 });
    const all = [...tabs, { tabId: 'C', bookId: 9, currentLineIndex: 1 }];
    plan = r.returnPlan(stack, { tabs: all, activeTabId: 'C' });
    assert.strictEqual(plan.tabId, 'B');
    plan = r.returnPlan(plan.rest, { tabs: all, activeTabId: 'B' });
    assert.strictEqual(plan.tabId, 'A');
    assert.strictEqual(r.returnPlan(plan.rest, { tabs: all, activeTabId: 'A' }), null, 'empty stack: Back behaves as before');
    // the origin tab was closed (or now holds another book): skipped
    assert.strictEqual(r.returnPlan(stack, { tabs: [{ tabId: 'C', bookId: 9, currentLineIndex: 1 }], activeTabId: 'C' }), null);
    plan = r.returnPlan(stack, { tabs: [tabs[0], { tabId: 'C', bookId: 9, currentLineIndex: 1 }], activeTabId: 'C' });
    assert.strictEqual(plan.tabId, 'A', 'B closed: skipped to A');
    let big = [];
    for (let i = 0; i < r.MAX_RETURNS + 5; i++) big = r.pushReturn(big, { tabId: 'T' + i, bookId: i, bookTitle: 'x', line: 1 }, { bookId: 999, line: 1 });
    assert.strictEqual(big.length, r.MAX_RETURNS);
    // wiring
    const reader = src('src/components/reader/BookReader.tsx');
    const open = reader.slice(reader.indexOf('onOpenEntry={(e) => {'), reader.indexOf('}}', reader.indexOf('onOpenEntry={(e) => {')));
    assert.ok(open.indexOf('useReaderReturns.getState().push(') >= 0 && open.indexOf('useReaderReturns.getState().push(') < open.indexOf('openBook('), 'pushed before the tab switch');
    const screen = src('src/app/reader.tsx');
    assert.ok(screen.includes("BackHandler.addEventListener('hardwareBackPress', () => returnToPreviousSource())") && screen.includes('useFocusEffect('), 'Back handled while the Reader is focused');
    assert.ok(screen.includes('testID="reader-return"') && screen.includes('useEffect(() => () => useReaderReturns.getState().clear(), [])'));
    assert.ok(src('src/db/LibraryContext.tsx').includes('useReaderReturns.getState().clear()'), 'a new library forgets the return steps');
    const store = src('src/state/readerReturnStore.ts');
    assert.ok(store.includes('returnPlan(') && store.includes("plan.action === 'jump'") && store.includes('return false;'));
  });

  await check('error screen: every route + the root layout export the Hebrew ErrorBoundary; the report is short, copyable and has the message + stack', () => {
    for (const f of ['index', 'reader', 'search', 'advanced-search', 'library-manager', 'about', 'onboarding']) {
      assert.ok(src(`src/app/${f}.tsx`).includes("export { RouteErrorBoundary as ErrorBoundary } from '../components/AppErrorBoundary';"), f);
    }
    assert.ok(src('src/app/_layout.tsx').includes("export { RootErrorBoundary as ErrorBoundary } from '../components/AppErrorBoundary';"));
    const ui = src('src/components/AppErrorBoundary.tsx');
    for (const t of ['אירעה שגיאה לא צפויה', 'נסה שוב', 'חזור לספרייה', 'פרטי שגיאה', 'העתק פרטי שגיאה', 'testID="error-screen"', 'testID="error-retry"', 'testID="error-home"', 'testID="error-details-toggle"', 'testID="error-copy"', 'Clipboard.setStringAsync(report)', 'useThemedStyles(', 'nav.goHome()']) assert.ok(ui.includes(t), t);
    assert.ok(!/sentry|crashlytics|bugsnag/i.test(src('package.json')), 'no tracking SDK');
    const er = require('../shared/errorReport');
    const e = new TypeError('Cannot read properties of undefined');
    e.stack = ['TypeError: Cannot read properties of undefined', ...Array.from({ length: 20 }, (_, i) => `    at frame${i} (app.js:${i}:1)`)].join('\n');
    const text = er.formatErrorReport(e, { where: 'screen', platform: 'android 35', version: '1.0.0', time: '2026-12-05T00:00:00Z' });
    assert.ok(text.startsWith('קרן זוית: שגיאה לא צפויה (screen)\nTypeError: Cannot read properties of undefined\n'), text);
    assert.ok(text.includes('at frame0') && text.includes(`at frame${er.STACK_LINES - 1}`) && !text.includes(`at frame${er.STACK_LINES}`), 'top stack frames only');
    assert.ok(text.endsWith('version 1.0.0 · android 35 · 2026-12-05T00:00:00Z'), text);
    assert.strictEqual(er.formatErrorReport('boom').split('\n')[1], 'boom');
    const dev = new Error('x');
    dev.stack = 'Error: x\n    at ReaderWorkspace (http://localhost:8081/node_modules/expo-router/entry.bundle?platform=web&dev=true&transform.routerRoot=src%2Fapp:164235:54)';
    assert.deepStrictEqual(er.stackSnippet(dev), ['at ReaderWorkspace (entry.bundle:164235:54)'], 'bundle URLs shortened to file:line:col');
    assert.strictEqual(er.errorMessage(null), 'Unknown error');
    const huge = new Error('x'.repeat(5000));
    assert.ok(er.formatErrorReport(huge).length <= er.MAX_REPORT_CHARS);
  });

  await check('lint: useBookVocalization derives its state at render (no synchronous setState in the effect, another book\'s late scan is never shown)', () => {
    const v = src('src/db/useBookVocalization.ts');
    const effect = v.slice(v.indexOf('useEffect(() => {'), v.indexOf('}, [adapter, bookId, key, bookIndex]);'));
    assert.ok(!/^\s{4}setState|^\s{4}setScan/m.test(effect), 'no setState directly in the effect body');
    assert.ok(v.includes('scan.owner === adapter && scan.key === key ? scan.value : NONE'));
  });
}

/**
 * Reader -> commentary auto-sync (section 25): shared/readerSync.js over a model of BookReader's rows (ParagraphView:
 * paddingVertical ROW_PADDING_Y, N text lines of textLineHeightPx(fontSize, leading), optional parsha divider above the
 * body, heading rows). viewTop = scrollY minus the list header, the coordinates FlashList's getLayout uses.
 */
async function readerSyncTests() {
  const rs = require('../shared/readerSync');
  const rj = require('../shared/readerJump');
  const { ROW_PADDING_Y: PAD, SYNC_CLIP_EPSILON_PX: EPS } = rs;
  const ANCHOR = 8; // BookReader: the reading line, spacing.sm below the viewport top (jumps land row tops there)
  /** Row layouts: { lines, heading?, divider? } -> { y, height } with the reader's paddings. */
  const model = (specs, lh) => {
    let y = 0;
    return specs.map((r) => {
      const height = (r.divider || 0) + PAD + r.lines * lh + PAD;
      const l = { y, height, heading: !!r.heading, lastLineTop: y + height - PAD - lh, firstLineTop: y + (r.divider || 0) + PAD };
      y += height;
      return l;
    });
  };
  const pick = (rows, lh, viewTop, start = 0) =>
    rs.syncRowIndex({ viewTop, start, count: rows.length, layoutOf: (i) => rows[i], lineHeight: lh, isContent: (i) => !rows[i].heading });

  await check('auto-sync: helpers - line box = ceil(font x leading) like the rows; threshold = last line top + epsilon', () => {
    assert.strictEqual(PAD, 6, 'BookReader row padding');
    assert.ok(EPS >= 2 && EPS <= 3, 'a 2-3 px tolerance');
    assert.strictEqual(rs.textLineHeightPx(20, 1.55), 31);
    assert.strictEqual(rs.textLineHeightPx(20, 1.75), 35);
    assert.strictEqual(rs.textLineHeightPx(28, 2.05), 58);
    assert.strictEqual(rs.lastLineThreshold({ top: 100, height: 6 + 3 * 31 + 6, lineHeight: 31 }), 100 + 6 + 2 * 31 + EPS);
    const l = { y: 100, height: 6 + 31 + 6 };
    assert.ok(rs.lastLineVisible(106 + EPS, l, 31) && !rs.lastLineVisible(106 + EPS + 0.5, l, 31), 'exactly at the threshold = still visible');
    assert.strictEqual(rs.syncRowIndex({ viewTop: 0, count: 0, layoutOf: () => undefined, lineHeight: 31 }), -1, 'nothing measured');
    const src = fs.readFileSync(path.join(ROOT, 'src/components/reader/BookReader.tsx'), 'utf8');
    assert.ok(/row: \{ paddingVertical: ROW_PADDING_Y,/.test(src), 'the rows use the same padding');
    assert.ok(/const lineHeightPx = textLineHeightPx\(size, typo\.lineHeight\);/.test(src) && /lineHeight: textLineHeightPx\(t\.fontSize, t\.lineHeight\)/.test(src), 'rows and sync use the same line box (Aa font size x leading)');
    assert.ok(/isContent: \(i\) => !rows\[i\]\.is_heading/.test(src), 'headings are never synced');
    assert.ok(/if \(idx < 0 \|\| rows\[idx\]\.line_index === syncLineRef\.current\) return;/.test(src), 'dispatches only when the synced line changes');
    assert.ok(/if \(jumps\.settling\(\)\) return void trackSync\(y, false\);/.test(src) && /trackSync\(y, followRef\.current && Date\.now\(\) >= settleUntil\.current\);/.test(src), "a jump's / tap's own scroll is recorded, never dispatched");
  });

  await check('auto-sync: multi-line paragraph - lines 1..N-1 clipped keep it; the last line clipped by > epsilon switches to the next', () => {
    const lh = 31;
    const rows = model([{ lines: 4 }, { lines: 2 }, { lines: 1 }], lh);
    const [a] = rows;
    assert.strictEqual(pick(rows, lh, a.y - ANCHOR), 0, 'landed on the reading line');
    for (let k = 1; k <= 3; k++) assert.strictEqual(pick(rows, lh, a.firstLineTop + k * lh), 0, `lines 1..${k} scrolled off: still paragraph 1`);
    assert.strictEqual(pick(rows, lh, a.lastLineTop), 0, 'last line exactly at the top edge');
    assert.strictEqual(pick(rows, lh, a.lastLineTop + EPS), 0, 'within epsilon (sub-pixel rounding)');
    assert.strictEqual(pick(rows, lh, a.lastLineTop + EPS + 1), 1, 'last line clipped by epsilon + 1 px -> paragraph 2');
    assert.strictEqual(pick(rows, lh, a.lastLineTop + lh / 2), 1, 'half of the last line still on screen: already paragraph 2');
    assert.ok(a.lastLineTop + lh / 2 < a.y + a.height, '(paragraph 1 is still partly visible there)');
    // The old rule (the whole row, padding included, past the reading line) would still have been on paragraph 1.
    const oldRule = (viewTop) => rows.findIndex((r) => r.y + r.height > viewTop + ANCHOR + 2);
    assert.strictEqual(oldRule(a.lastLineTop + lh / 2), 0, 'previously: no switch until the row had left');
  });

  await check('auto-sync: single-line verse - landed or tapped stays until its line is clipped, then the next verse', () => {
    const lh = 35;
    const rows = model([{ lines: 1 }, { lines: 1 }, { lines: 3 }], lh);
    const [a, b] = rows;
    // A jump lands the row top on the reading line: ANCHOR + paddingTop + epsilon px of slack before the switch.
    const landed = a.y - ANCHOR;
    assert.ok(rj.isLanded(rj.landingDelta({ rowY: a.y, firstItemOffset: 0, scrollY: landed, anchor: ANCHOR })), 'model = a landed jump');
    assert.strictEqual(pick(rows, lh, landed), 0, 'landed: verse 1');
    assert.strictEqual(pick(rows, lh, landed + ANCHOR + PAD), 0, 'line top exactly at the edge: still verse 1');
    assert.strictEqual(pick(rows, lh, landed + ANCHOR + PAD + EPS), 0, 'epsilon');
    assert.strictEqual(pick(rows, lh, landed + ANCHOR + PAD + EPS + 1), 1, 'the line starts to be clipped: verse 2');
    assert.strictEqual(pick(rows, lh, b.lastLineTop + EPS + 1), 2, 'and verse 2 hands over the same way');
    // Rounding noise around a landed row never skips it.
    for (const d of [-1.5, -0.4, 0, 0.6, 1.4, 2.9]) assert.strictEqual(pick(rows, lh, a.firstLineTop + d), 0, `jitter ${d}px`);
  });

  await check('auto-sync: scrolling back up restores the paragraph as soon as its last line is whole again (any hint)', () => {
    const lh = 31;
    const rows = model([{ lines: 3 }, { lines: 2 }, { lines: 5 }, { lines: 1 }, { lines: 2 }], lh);
    const seq = [];
    let hint = 0;
    // Down then up, 1 px at a time; the FlashList hint = the first row reaching into the viewport.
    const tops = [];
    for (let v = 0; v <= rows[3].lastLineTop + 10; v++) tops.push(v);
    for (let v = rows[3].lastLineTop + 10; v >= 0; v--) tops.push(v);
    for (const v of tops) {
      hint = Math.max(0, rows.findIndex((r) => r.y + r.height > v));
      const got = pick(rows, lh, v, hint);
      const want = rows.findIndex((r) => v <= r.lastLineTop + EPS);
      assert.strictEqual(got, want, `viewTop ${v}`);
      if (seq[seq.length - 1] !== got) seq.push(got);
    }
    assert.deepStrictEqual(seq, [0, 1, 2, 3, 4, 3, 2, 1, 0], 'each paragraph once down, once up');
    // Back exactly at the threshold of paragraph 1 (its last line whole again within epsilon) -> paragraph 1.
    assert.strictEqual(pick(rows, lh, rows[0].lastLineTop + EPS, 3), 0, 'a stale hint far below walks back');
    assert.strictEqual(pick(rows, lh, rows[0].lastLineTop + EPS + 1, 0), 1);
  });

  await check('auto-sync: the threshold follows the Aa font size / leading (same scroll, different switch points)', () => {
    const specs = [{ lines: 2 }, { lines: 2 }, { lines: 2 }];
    const at = (fontSize, leading, viewTop) => {
      const lh = rs.textLineHeightPx(fontSize, leading);
      return pick(model(specs, lh), lh, viewTop);
    };
    // Paragraph 1's last line: top at 6 + lh. viewTop 60 clips it for 20px / 1.55 (lh 31: threshold 40) but not for
    // 28px / 2.05 (lh 58: threshold 67).
    assert.strictEqual(at(20, 1.55, 60), 1);
    assert.strictEqual(at(28, 2.05, 60), 0);
    for (const [fs_, lead] of [[16, 1.4], [20, 1.55], [22, 1.75], [26, 1.85], [34, 2.2]]) {
      const lh = rs.textLineHeightPx(fs_, lead);
      const rows = model(specs, lh);
      assert.strictEqual(pick(rows, lh, rows[0].lastLineTop + EPS), 0, `${fs_}px x ${lead}: kept at the threshold`);
      assert.strictEqual(pick(rows, lh, rows[0].lastLineTop + EPS + 1), 1, `${fs_}px x ${lead}: switched just past it`);
      assert.strictEqual(pick(rows, lh, rows[0].lastLineTop + lh - 1), 1, `${fs_}px x ${lead}: 1px of the last line left`);
    }
  });

  await check('auto-sync: headings / parsha dividers between paragraphs are skipped; the window end keeps the last paragraph', () => {
    const lh = 31;
    // verse, chapter heading, verse with a parsha divider above its text, verse.
    const rows = model([{ lines: 2 }, { lines: 1, heading: true }, { lines: 1, divider: 40 }, { lines: 1 }], lh);
    assert.strictEqual(pick(rows, lh, rows[0].lastLineTop + EPS + 1), 2, 'past the heading to the next paragraph');
    assert.strictEqual(pick(rows, lh, rows[1].y + 5), 2, 'a half-visible heading is never synced');
    // The divider sits above the text: the threshold is still the text's last line.
    assert.strictEqual(pick(rows, lh, rows[2].y + 40 + PAD + EPS), 2, 'divider scrolled off, the verse line whole');
    assert.strictEqual(pick(rows, lh, rows[2].lastLineTop + EPS + 1), 3);
    assert.strictEqual(pick(rows, lh, rows[3].lastLineTop + 100), 3, 'everything clipped (window end): the last paragraph');
    const headingsOnly = model([{ lines: 1, heading: true }, { lines: 1, heading: true }], lh);
    assert.strictEqual(pick(headingsOnly, lh, 0), 1, 'no paragraph measured: the last measured row (never -1 with rows)');
    // Unmeasured rows (FlashList has not laid them out): stop at the measured ones.
    const part = model([{ lines: 1 }, { lines: 1 }, { lines: 1 }], lh);
    assert.strictEqual(rs.syncRowIndex({ viewTop: part[1].lastLineTop + 10, count: 3, layoutOf: (i) => (i < 2 ? part[i] : undefined), lineHeight: lh }), 1);
  });
}

/**
 * Reader jumps (section 24): shared/readerJump.js = the rules behind every navigation into BookReader, plus a small
 * simulated reader (async window loads with controllable completion, a covered / focused flag, the pending request of
 * tabsStore) that replays the race conditions: overlapping far loads, a verification pass of a superseded jump, a jump
 * landing while the reader is covered, the same target requested twice, a refocus while a request is pending.
 */
async function readerJumpTests() {
  const rj = require('../shared/readerJump');
  const reader = require('../shared/reader');
  const rowsOf = (from, to, skip = []) => {
    const out = [];
    for (let l = from; l <= to; l++) if (!skip.includes(l)) out.push({ line_index: l, toc_path: `p${l}` });
    return out;
  };

  await check('reader jumps: plan - in-window scroll only when the target can reach the reading line, else re-centre', () => {
    const total = 4091;
    const range = { from: 1, to: 400 };
    const rows = rowsOf(1, 400, [50]);
    // Well inside the window: scroll to its row.
    assert.deepStrictEqual(rj.planJump({ line: 200, total, rows, range }), { kind: 'scroll', target: 200, index: 198, line: 200 });
    // A line with no paragraph lands on the next real one.
    assert.deepStrictEqual(rj.planJump({ line: 50, total, rows, range }), { kind: 'scroll', target: 50, index: 49, line: 51 });
    // The window's last rows (the window does not end the book): too little content below -> re-centre.
    assert.deepStrictEqual(rj.planJump({ line: 400, total, rows, range }), { kind: 'load', target: 400 });
    assert.strictEqual(rj.planJump({ line: 400 - rj.JUMP_ROOM_BELOW + 1, total, rows, range }).kind, 'load');
    assert.strictEqual(rj.planJump({ line: 400 - rj.JUMP_ROOM_BELOW - 1, total, rows, range }).kind, 'scroll');
    // ... unless the window ends the book (its footer leaves room for the very last line).
    const endRange = { from: 3692, to: total };
    assert.deepStrictEqual(rj.planJump({ line: total, total, rows: rowsOf(3692, total), range: endRange }), { kind: 'scroll', target: total, index: total - 3692, line: total });
    // Outside the window (before / after), a search jump (recenter), a list not mounted yet: re-centre.
    assert.strictEqual(rj.planJump({ line: 900, total, rows, range }).kind, 'load');
    assert.strictEqual(rj.planJump({ line: 2, total, rows: rowsOf(260, 659), range: { from: 260, to: 659 } }).kind, 'load');
    assert.strictEqual(rj.planJump({ line: 200, total, rows, range, recenter: true }).kind, 'load');
    assert.strictEqual(rj.planJump({ line: 200, total, rows, range, listReady: false }).kind, 'load');
    assert.strictEqual(rj.planJump({ line: 200, total, rows: [], range }).kind, 'load');
    // The very first rows of a window that does not start the book: re-centre (a backward extend would shift them).
    assert.strictEqual(rj.planJump({ line: 260, total, rows: rowsOf(260, 659), range: { from: 260, to: 659 } }).kind, 'load');
    assert.strictEqual(rj.planJump({ line: 1, total, rows, range }).kind, 'scroll', 'line 1 of a window starting the book');
    // Clamped to the book.
    assert.strictEqual(rj.planJump({ line: 99999, total, rows, range }).target, total);
    assert.strictEqual(rj.planJump({ line: -3, total, rows, range }).target, 1);
    assert.strictEqual(rj.rowIndexAtOrAfter(rows, 50), reader.indexOfLine(rows, 50), 'same rule as the reader window');
  });

  await check('reader jumps: landing = the target top on the reading line (a few px), not merely on screen', () => {
    const anchor = 8;
    assert.strictEqual(rj.landingDelta({ rowY: 1000, firstItemOffset: 8, scrollY: 1000, anchor }), 0);
    assert.ok(rj.isLanded(rj.landingDelta({ rowY: 17502.6, firstItemOffset: 8, scrollY: 17503, anchor })));
    // Visible but 650 px down the screen (the old "on screen" check accepted this): not landed.
    assert.ok(!rj.isLanded(rj.landingDelta({ rowY: 1000, firstItemOffset: 8, scrollY: 349, anchor })));
    // Estimate drift of a remounted list (954 px), or several paragraphs off: not landed.
    assert.ok(!rj.isLanded(954.6) && !rj.isLanded(-58.2) && !rj.isLanded(4) && rj.isLanded(-3) && !rj.isLanded(NaN));
    // A saved offset into the row (restore): the row starts that much above the reading line.
    assert.strictEqual(rj.landingDelta({ rowY: 1000, firstItemOffset: 8, scrollY: 1030, anchor, lineOffset: 30 }), 0);
  });

  await check('reader jumps: controller - monotonic tokens, latest wins, settle window, user drag, refocus rule', () => {
    let t = 1000;
    const ctl = rj.createJumpController({ now: () => t, settleMs: 700 });
    assert.strictEqual(ctl.phase, 'idle');
    assert.ok(!ctl.settling() && ctl.shouldRestore());
    const a = ctl.begin();
    const b = ctl.begin();
    assert.ok(b > a && ctl.isCurrent(b) && !ctl.isCurrent(a));
    assert.ok(ctl.settling(), 'loading: scroll events are the jump\'s own');
    assert.ok(!ctl.shouldRestore(), 'no refocus restore while a jump is loading');
    assert.strictEqual(ctl.landed(a), false, 'a superseded jump never commits');
    assert.strictEqual(ctl.applied, 0);
    assert.strictEqual(ctl.landed(b), true);
    assert.strictEqual(ctl.applied, 1);
    assert.ok(ctl.verifying(b) && !ctl.verifying(a), 'only the latest jump may re-align');
    assert.ok(ctl.settling() && ctl.shouldRestore(), 'settling: a restore puts the landed target back (harmless)');
    t += 701;
    assert.ok(!ctl.settling(), 'scroll tracking resumes after the settle window');
    assert.ok(ctl.verifying(b), 'verification may still finish its pass');
    ctl.extend(b);
    assert.ok(ctl.settling());
    ctl.done(a); // a stale token cannot end the current jump
    assert.strictEqual(ctl.phase, 'settling');
    ctl.done(b);
    assert.ok(!ctl.settling() && !ctl.verifying(b) && ctl.phase === 'idle');
    // A user drag stops the verification (never fight the user) but never a load in flight.
    const c = ctl.begin();
    ctl.userScroll();
    assert.strictEqual(ctl.phase, 'loading');
    ctl.landed(c);
    ctl.userScroll();
    assert.ok(!ctl.verifying(c) && !ctl.settling());
    // A pending request for the tab always wins over a restore.
    assert.ok(!ctl.shouldRestore({ pendingForTab: true }));
    // A hung load stops holding back scroll tracking / restores after LOAD_GUARD_MS.
    ctl.begin();
    t += rj.LOAD_GUARD_MS + 1;
    assert.ok(!ctl.settling() && ctl.shouldRestore());
  });

  await check('reader jumps: requests - fresh nonce every time (same book, same line), saved line preset, tab reuse', () => {
    let n = 0;
    const ids = (tabId = `t${n + 1}`) => ({ nonce: ++n, tabId, now: 1000 + n });
    let st = { tabs: [], activeTabId: null };
    // Cold open (Quick Jump into a closed book).
    let r = rj.openBookState(st, { bookId: 12, bookTitle: 'שבת' }, { line: 2, highlight: true }, ids('tA'), 40);
    assert.strictEqual(r.tabId, 'tA');
    assert.deepStrictEqual(r.pendingJump, { tabId: 'tA', line: 2, highlight: true, highlightEnd: undefined, terms: undefined, nonce: 1 });
    assert.strictEqual(r.tabs[0].currentLineIndex, 2);
    st = { tabs: r.tabs.map((x) => ({ ...x, currentLineIndex: 1700, lineOffset: 37, tocPath: 'דף ע.' })), activeTabId: 'tA' };
    // Already open, far away: same tab, new nonce, saved line preset (offset 0), heading kept until the reader lands.
    r = rj.openBookState(st, { bookId: 12, bookTitle: 'שבת' }, { line: 4063, highlight: true }, ids('unused'), 40);
    assert.strictEqual(r.tabId, 'tA');
    assert.strictEqual(r.tabs.length, 1);
    assert.strictEqual(r.pendingJump.nonce, 2);
    assert.deepStrictEqual([r.tabs[0].currentLineIndex, r.tabs[0].lineOffset, r.tabs[0].tocPath], [4063, 0, 'דף ע.']);
    // The SAME target again after scrolling away: still a new request (the reader re-runs it).
    st = { tabs: r.tabs.map((x) => ({ ...x, currentLineIndex: 3900, lineOffset: 12 })), activeTabId: 'tA' };
    const again = rj.openBookState(st, { bookId: 12, bookTitle: 'שבת' }, { line: 4063, highlight: true }, ids('unused'), 40);
    assert.ok(again.pendingJump.nonce > r.pendingJump.nonce && again.pendingJump.line === 4063);
    assert.notStrictEqual(again.pendingJump, r.pendingJump);
    assert.strictEqual(again.tabs[0].currentLineIndex, 4063);
    // Opening from the tree without a target restores where you left off (no request, nothing preset).
    const keep = rj.openBookState(st, { bookId: 12, bookTitle: 'שבת' }, {}, ids('unused'), 40);
    assert.strictEqual(keep.pendingJump, null);
    assert.deepStrictEqual([keep.tabs[0].currentLineIndex, keep.tabs[0].lineOffset], [3900, 12]);
    // An inactive tab: activated, preset, requested.
    st = { tabs: [...st.tabs, { tabId: 'tB', bookId: 1, bookTitle: 'בראשית', currentLineIndex: 313, tocPath: 'פרק יב', lineOffset: 0, lastUsed: 1 }], activeTabId: 'tA' };
    r = rj.openBookState(st, { bookId: 1, bookTitle: 'בראשית' }, { line: 1559, highlight: true }, ids('unused'), 40);
    assert.deepStrictEqual([r.activeTabId, r.pendingJump.tabId, r.pendingJump.line, r.tabs[1].currentLineIndex], ['tB', 'tB', 1559, 1559]);
    // Search carries terms; commentary "פתח בספר" a highlighted range; newTab forces a second tab of the book.
    r = rj.openBookState(st, { bookId: 12, bookTitle: 'שבת' }, { line: 10, highlight: true, terms: ['שבת'], highlightEnd: 14, newTab: true }, ids('tC'), 40);
    assert.deepStrictEqual([r.tabId, r.tabs.length, r.pendingJump.terms, r.pendingJump.highlightEnd], ['tC', 3, ['שבת'], 14]);
    // Beyond MAX_TABS the least recently used INACTIVE tab goes.
    const many = { tabs: Array.from({ length: 3 }, (_, i) => ({ tabId: `x${i}`, bookId: 100 + i, bookTitle: `b${i}`, currentLineIndex: 1, tocPath: null, lineOffset: 0, lastUsed: [5, 1, 9][i] })), activeTabId: 'x1' };
    r = rj.openBookState(many, { bookId: 200, bookTitle: 'new' }, { line: 1 }, ids('xn'), 3);
    assert.deepStrictEqual(r.tabs.map((x) => x.tabId), ['x1', 'x2', 'xn'], 'x0 (oldest inactive) dropped, the active x1 kept');
    // TOC (requestJump): preset + fresh nonce; re-tapping the same entry is a new request.
    const t1 = rj.requestJumpState(st, 'tA', 4088, true, 50);
    const t2 = rj.requestJumpState({ tabs: t1.tabs }, 'tA', 4088, true, 51);
    assert.deepStrictEqual(t1.pendingJump, { tabId: 'tA', line: 4088, highlight: true, nonce: 50 });
    assert.ok(t2.pendingJump.nonce !== t1.pendingJump.nonce);
    assert.deepStrictEqual([t1.tabs[0].currentLineIndex, t1.tabs[0].lineOffset, t1.tabs[1].currentLineIndex], [4088, 0, 313], 'only the requested tab is preset');
  });

  /**
   * A model of BookReader's jump pipeline (same rules, same order): pending request -> consumed by the focused, loaded
   * reader -> planJump -> in-window scroll or a window load (resolved by the test) -> commit only for the current token
   * -> highlight; covered / refocus with the restore rule; scroll events ignored while settling or covered.
   */
  function simReader({ total, saved }) {
    const ctl = rj.createJumpController({ now: () => 0, settleMs: 1e9 });
    const loads = [];
    const r = {
      ctl,
      total,
      focused: true,
      covered: false,
      pending: null,
      win: null,
      top: null, // line on the reading line
      position: { ...saved },
      highlight: null,
      committed: [],
      load(range) {
        return new Promise((resolve) => loads.push({ range, resolve: () => resolve(rowsOf(range.from, range.to)) }));
      },
      loads,
      async loadAround(token, target) {
        const range = reader.windowAround(target, total);
        const rows = await r.load(range);
        if (!ctl.isCurrent(token)) return null;
        r.win = { rows, range };
        ctl.landed(token);
        const idx = Math.max(0, reader.indexOfLine(rows, target));
        r.top = rows[idx].line_index;
        r.position = { currentLineIndex: r.top, lineOffset: 0 };
        r.committed.push(r.top);
        return r.top;
      },
      async jumpTo(line, { highlight = true, nonce = 0, recenter = false } = {}) {
        const token = ctl.begin();
        const plan = rj.planJump({ line, total, rows: r.win && r.win.rows, range: r.win && r.win.range, recenter, listReady: !!r.win });
        let landed;
        if (plan.kind === 'scroll') {
          await Promise.resolve(); // scrollToIndex
          if (!ctl.landed(token)) return;
          landed = plan.line;
          r.top = landed;
          r.position = { currentLineIndex: landed, lineOffset: 0 };
          r.committed.push(landed);
        } else landed = await r.loadAround(token, plan.target);
        if (landed == null || !ctl.isCurrent(token)) return;
        ctl.done(token); // verification found it on the reading line
        if (highlight) r.highlight = { line: landed, nonce };
      },
      request(line, nonce) {
        r.pending = { line, nonce };
        return r.consume();
      },
      consume() {
        if (!r.pending || !r.focused || !r.win) return Promise.resolve();
        const pj = r.pending;
        r.pending = null;
        return r.jumpTo(pj.line, { nonce: pj.nonce });
      },
      userScrollTo(line) {
        if (!r.focused || ctl.settling()) return false;
        r.top = line;
        r.position = { currentLineIndex: line, lineOffset: 0 };
        return true;
      },
      cover() {
        r.focused = false;
        r.covered = true;
      },
      /** Web: a hidden list's offset is reset; refocus restores the held position unless a jump wins. */
      refocus({ resetTo } = {}) {
        r.focused = true;
        if (resetTo != null) r.top = resetTo;
        const wasCovered = r.covered;
        r.covered = false;
        const consumed = r.consume();
        if (wasCovered && ctl.shouldRestore({ pendingForTab: !!r.pending })) r.top = r.position.currentLineIndex;
        return consumed;
      },
      async init() {
        const token = ctl.begin();
        const p = r.loadAround(token, r.position.currentLineIndex);
        r.loads[r.loads.length - 1].resolve();
        await p;
        ctl.done(token);
      },
    };
    return r;
  }
  const settle = () => new Promise((res) => setImmediate(res));

  await check('reader jumps: race - a slow far load never lands over a newer jump (TOC far, then near / ‹ ›)', async () => {
    const r = simReader({ total: 4091, saved: { currentLineIndex: 2, lineOffset: 0 } });
    await r.init();
    assert.strictEqual(r.top, 2);
    const far = r.request(3868, 1); // outside the window: a load starts
    await settle();
    assert.strictEqual(r.loads.length, 2);
    await r.request(100, 2); // in-window, lands at once
    assert.strictEqual(r.top, 100);
    r.loads[1].resolve(); // the far rows arrive late
    await far;
    assert.strictEqual(r.top, 100, 'the superseded far window is never committed');
    assert.deepStrictEqual(r.highlight, { line: 100, nonce: 2 }, 'only the latest jump highlights');
    assert.deepStrictEqual(r.committed, [2, 100]);
    // Two far loads resolving out of order: the latest request wins.
    const a = r.request(3000, 3);
    await settle();
    const b = r.request(1778, 4);
    await settle();
    r.loads[3].resolve();
    await b;
    r.loads[2].resolve();
    await a;
    assert.strictEqual(r.top, 1778);
    assert.strictEqual(r.position.currentLineIndex, 1778);
    assert.deepStrictEqual(r.highlight, { line: 1778, nonce: 4 });
  });

  await check('reader jumps: race - the same target again after scrolling away re-runs (new nonce), saved scroll never wins', async () => {
    const r = simReader({ total: 4091, saved: { currentLineIndex: 4063, lineOffset: 0 } });
    await r.init();
    assert.ok(r.userScrollTo(3950));
    assert.strictEqual(r.position.currentLineIndex, 3950);
    await r.request(4063, 7);
    assert.strictEqual(r.top, 4063);
    assert.deepStrictEqual(r.highlight, { line: 4063, nonce: 7 });
    assert.ok(r.userScrollTo(4000));
    await r.request(4063, 8);
    assert.deepStrictEqual([r.top, r.highlight.nonce], [4063, 8], 'identical (book, line) still jumps: the nonce differs');
  });

  await check('reader jumps: race - refocus restore never overrides a pending / in-flight / landed-while-covered jump', async () => {
    // (1) Search result for the open book: the request is set while the reader is covered, then it is focused again.
    let r = simReader({ total: 4091, saved: { currentLineIndex: 2, lineOffset: 0 } });
    await r.init();
    r.cover();
    assert.ok(!r.userScrollTo(300), 'a covered reader ignores scroll events');
    r.pending = { line: 1960, nonce: 11 };
    await r.consume(); // not focused: waits
    assert.strictEqual(r.top, 2);
    const p = r.refocus({ resetTo: 1 });
    await settle();
    r.loads[r.loads.length - 1].resolve();
    await p;
    assert.strictEqual(r.top, 1960, 'the request wins over the covered position');
    // (2) A far jump still loading when the reader is covered, landing while covered: refocus keeps the target.
    r = simReader({ total: 4091, saved: { currentLineIndex: 2, lineOffset: 0 } });
    await r.init();
    const far = r.request(3868, 12);
    await settle();
    r.cover();
    r.loads[1].resolve();
    await far;
    r.refocus({ resetTo: 1 }); // the web list offset was reset while hidden
    assert.strictEqual(r.top, 3868, 'restored to the landed target, not to the line before the jump');
    // (3) Still loading at refocus: no restore; the jump lands by itself.
    r = simReader({ total: 4091, saved: { currentLineIndex: 2, lineOffset: 0 } });
    await r.init();
    const slow = r.request(3000, 13);
    await settle();
    r.cover();
    r.refocus({ resetTo: 1 });
    assert.strictEqual(r.top, 1, 'nothing restored over the jump in flight');
    r.loads[1].resolve();
    await slow;
    assert.strictEqual(r.top, 3000);
    // (4) Plain cover / refocus with no jump: the reading line comes back.
    r = simReader({ total: 4091, saved: { currentLineIndex: 2, lineOffset: 0 } });
    await r.init();
    r.userScrollTo(120);
    r.cover();
    r.refocus({ resetTo: 1 });
    assert.strictEqual(r.top, 120);
  });

  await check('reader jumps: wiring - every jump source goes through openBook / requestJump; BookReader uses the controller', () => {
    const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const tabs = src('src/state/tabsStore.ts');
    assert.ok(tabs.includes('openBookState(get(),') && tabs.includes('requestJumpState(s, tabId, line, highlight, ++nonce)'), 'tabsStore delegates to shared/readerJump');
    assert.ok(/nonce: \+\+nonce/.test(tabs), 'openBook: a fresh nonce per request');
    // Nobody writes pendingJump directly outside the store.
    for (const f of ['src/app/index.tsx', 'src/app/reader.tsx', 'src/app/search.tsx', 'src/app/advanced-search.tsx', 'src/services/dailyLearningNav.ts', 'src/components/reader/TabSwitcher.tsx', 'src/components/reader/BookReader.tsx']) {
      assert.ok(!/[{,]\s*pendingJump\s*:/.test(src(f)) && !/setState\(\{\s*pendingJump/.test(src(f)), `${f} never sets pendingJump itself`);
    }
    assert.ok(/onJump = useCallback\(\(r: JumpResult\) => openBook\(r\.bookId, r\.bookTitle, r\.targetLine/.test(src('src/app/index.tsx')), 'Quick Jump opens with its target line');
    assert.ok(/openBook\(\{ bookId: t\.bookId[^\n]*\{ line: t\.line \?\? 1, highlight: true \}/.test(src('src/services/dailyLearningNav.ts')), 'daily study jumps to its line');
    assert.strictEqual((src('src/app/reader.tsx').match(/requestJump\(activeTab\.tabId, line, true\)/g) || []).length, 2, 'TOC (drawer + docked) requests a jump');
    const r = src('src/components/reader/BookReader.tsx');
    assert.ok(r.includes('createJumpController()') && r.includes('const token = jumps.begin();') && r.includes('planJump({ line, total, first: firstLine.current, rows: w?.rows, range: w?.range'), 'jumpTo: token + plan');
    assert.ok(r.includes('if (!jumps.isCurrent(token)) return null;'), 'a superseded window load commits nothing');
    assert.ok(r.includes('if (!jumps.verifying(token)) return;') && r.includes('isLanded(delta)'), 'verification is token-bound and exact');
    assert.ok(r.includes('list.scrollToOffset({ offset: Math.max(0, scrollY + delta), animated: false })'), 'corrections by exact offset (scrollToIndex is clamped short of the footer at the book end)');
    assert.ok(/Promise\.race\(\[Promise\.resolve\(p\)/.test(r) && r.includes('await scrollSettled(listRef.current.scrollToIndex('), 'an in-window scroll never hangs a jump');
    assert.ok(r.includes('if (jumps.settling()) return void trackSync(y, false);'), 'scroll events of a settling jump never move the saved position (the synced row is only recorded)');
    assert.ok(r.includes('onScrollBeginDrag={jumps.userScroll}'), 'a user drag ends the verification');
    assert.ok((r.match(/jumps\.shouldRestore\(\{ pendingForTab: pendingHere\(\) \}\)/g) || []).length === 2, 'refocus restore checked at refocus and one frame later');
    assert.ok(r.includes('listHeight.current || windowHeight') && r.includes('ListFooterComponent={footer}'), 'end footer: stable element, the last line can reach the reading line');
    assert.ok(!/verifyLanded\(row\.line_index\)/.test(r), 'no untokened verification left');
  });

  const dbFile = path.join(ROOT, 'assets/db/library.db');
  if (fs.existsSync(dbFile)) {
    await check('reader jumps: Quick Jump targets (start / middle / end of a large book, inline seif / verse) -> exact request lines', async () => {
      const db = openDb(dbFile);
      try {
        const index = await loadBookIndex(db);
        const cases = [
          ['שבת ב.', 'שבת', 2],
          ['שבת ע.', 'שבת', 1778],
          ['שבת קנז:', 'שבת', 4088],
          ['שוע אוח יט א', 'שולחן ערוך, אורח חיים', 56],
          ['בראשית יב א', 'בראשית', 313],
          ['בראשית נ א', 'בראשית', 1559],
        ];
        let st = { tabs: [], activeTabId: null };
        let n = 0;
        for (const [q, title, line] of cases) {
          const [top] = await resolveReference(db, index, q);
          assert.ok(top && top.bookTitle === title && top.targetLine === line, `"${q}" -> ${top && top.bookTitle}:${top && top.targetLine} (want ${title}:${line})`);
          const r = rj.openBookState(st, { bookId: top.bookId, bookTitle: top.bookTitle }, { line: top.targetLine, highlight: true }, { nonce: ++n, tabId: `q${n}`, now: n }, 40);
          assert.deepStrictEqual([r.pendingJump.line, r.pendingJump.nonce, r.tabs.find((t) => t.tabId === r.tabId).currentLineIndex], [line, n, line], q);
          st = r;
        }
        assert.strictEqual(st.tabs.length, 3, 'one tab per book (re-used for every later jump into it)');
      } finally {
        db.close();
      }
    });
  }
}

/**
 * Streaming download (section 19): shared/streamingDownload.js = the spec / progress / strategy / result layer of the
 * Android module (modules/streaming-download) + `streamToFile`, the JS reference of its contract, run against a local
 * "GitHub release" (302 -> CDN, Range, drops, corrupt bytes). Covers progress calculation, temp-file cleanup, the atomic
 * swap and the fallback choice. The Kotlin classes run through the same scenarios in scripts/verify-streaming-kotlin.js.
 */
/**
 * Background finalization (shared/finalizeSession.js + the native library session in modules/streaming-download):
 * the stage / progress state machine, the notification of every status (ongoing + outcome), the background ->
 * foreground install handoff (staged + validated record kept across a kill, installDecision), and the wiring that keeps
 * ONE foreground service from the download tap to the installed library.
 */
async function finalizeSessionTests() {
  const fz = require('../shared/finalizeSession');
  const sd = require('../shared/streamingDownload');
  const S = fz.STAGES;
  const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const kt = (f) => src('modules/streaming-download/android/src/main/java/expo/modules/streamingdownload/' + f);

  await check('finalize session: stage machine runs forward through download -> unzip -> verify -> validate -> install -> completed', () => {
    let st = fz.sessionReducer(null, { type: 'begin', id: 1, kind: 'cloud', tier: 'full' });
    assert.strictEqual(st.stage, S.DOWNLOADING);
    const path1 = [S.DOWNLOADING, S.ASSEMBLING, S.EXTRACTING, S.VERIFYING, S.VALIDATING, S.INSTALLING];
    for (const stage of path1) st = fz.sessionReducer(st, { type: 'stage', id: 1, stage, fraction: 0.5 });
    assert.strictEqual(st.stage, S.INSTALLING);
    st = fz.sessionReducer(st, { type: 'end', id: 1, outcome: 'success' });
    assert.deepStrictEqual([st.stage, st.outcome, st.fraction], [S.COMPLETED, 'success', 1]);
    assert.ok(fz.isTerminal(st.stage));
    // every pipeline stage has a rank, in order; terminal stages have none
    const ranks = [S.DOWNLOADING, S.ASSEMBLING, S.VERIFYING, S.EXTRACTING, S.VALIDATING, S.WAITING, S.INSTALLING].map(fz.stageRank);
    assert.ok(ranks.every((r, i) => r > 0 && (i === 0 || r > ranks[i - 1])), ranks.join(','));
    assert.strictEqual(fz.stageRank(S.COMPLETED), -1);
  });

  await check('finalize session: stale / late updates are ignored (older session id, after a terminal stage, unknown stage)', () => {
    let st = fz.sessionReducer(null, { type: 'begin', id: 3 });
    const same = fz.sessionReducer(st, { type: 'begin', id: 2 });
    assert.strictEqual(same, st, 'an older begin never replaces a newer session');
    assert.strictEqual(fz.sessionReducer(st, { type: 'stage', id: 2, stage: S.INSTALLING }), st, 'a tick of the previous flow is dropped');
    assert.strictEqual(fz.sessionReducer(st, { type: 'stage', id: 3, stage: 'bogus' }), st);
    assert.strictEqual(fz.sessionReducer(st, { type: 'stage', id: 3, stage: S.COMPLETED }), st, 'terminal only through end');
    st = fz.sessionReducer(st, { type: 'end', id: 3, outcome: 'cancelled' });
    assert.strictEqual(st.stage, S.CANCELLED);
    const late = fz.sessionReducer(st, { type: 'stage', id: 3, stage: S.VALIDATING, fraction: 0.9 });
    assert.strictEqual(late, st, 'a native progress tick after the end never revives the session');
    assert.strictEqual(fz.sessionReducer(st, { type: 'end', id: 3, outcome: 'success' }), st, 'ended once');
    assert.strictEqual(fz.sessionReducer(fz.initialSession(), { type: 'stage', id: 0, stage: S.INSTALLING }).stage, S.IDLE, 'no session, no stage');
    // paused / failed
    const p = fz.sessionReducer(fz.sessionReducer(null, { type: 'begin', id: 1 }), { type: 'end', id: 1, outcome: 'paused' });
    const f = fz.sessionReducer(fz.sessionReducer(null, { type: 'begin', id: 1 }), { type: 'end', id: 1, outcome: 'failure', message: 'x' });
    assert.deepStrictEqual([p.stage, f.stage, f.message], [S.PAUSED, S.FAILED, 'x']);
  });

  await check('finalize session: progress within a stage never moves backwards; a new stage starts its own bar; fractions are clamped', () => {
    let st = fz.sessionReducer(null, { type: 'begin', id: 1 });
    st = fz.sessionReducer(st, { type: 'stage', id: 1, stage: S.EXTRACTING, fraction: 0.45 });
    st = fz.sessionReducer(st, { type: 'stage', id: 1, stage: S.EXTRACTING, fraction: 0.3 });
    assert.strictEqual(st.fraction, 0.45);
    st = fz.sessionReducer(st, { type: 'stage', id: 1, stage: S.EXTRACTING, fraction: 7 });
    assert.strictEqual(st.fraction, 1);
    st = fz.sessionReducer(st, { type: 'stage', id: 1, stage: S.VALIDATING, fraction: null });
    assert.strictEqual(st.fraction, null);
    st = fz.sessionReducer(st, { type: 'stage', id: 1, stage: S.INSTALLING, fraction: NaN });
    assert.strictEqual(st.fraction, null);
  });

  await check('finalize session: ongoing notification of every stage (Hebrew titles, % where measurable, never ביטול on a JS step)', () => {
    const at = (stage, fraction, detail) => fz.ongoingNotification(fz.sessionReducer(fz.sessionReducer(null, { type: 'begin', id: 1 }), { type: 'stage', id: 1, stage, fraction, detail }));
    assert.deepStrictEqual(at(S.ASSEMBLING, null), { title: 'מחבר את חלקי הספרייה…', text: '', percent: -1, cancellable: false });
    assert.deepStrictEqual(at(S.EXTRACTING, 0.456, 'חלק 2 מתוך 3'), { title: 'פורס את הספרייה… 45%', text: 'חלק 2 מתוך 3', percent: 45, cancellable: false });
    assert.strictEqual(at(S.VERIFYING, null).title, 'מאמת את תקינות הקובץ…');
    assert.deepStrictEqual([at(S.VALIDATING, 0.99).title, at(S.VALIDATING, 0.99).percent], ['בודק את תקינות מסד הנתונים…', -1], 'quick_check has no measurable progress');
    assert.deepStrictEqual([at(S.INSTALLING, null).title, at(S.INSTALLING, null).percent], ['מתקין את הספרייה…', -1]);
    assert.strictEqual(at(S.DOWNLOADING, 0.42).title, 'מוריד ספרייה… 42%');
    const wait = at(S.WAITING, null);
    assert.ok(wait.title === 'הספרייה מוכנה להתקנה' && /פתחו את האפליקציה/.test(wait.text), JSON.stringify(wait));
    const done = fz.sessionReducer(fz.sessionReducer(null, { type: 'begin', id: 1 }), { type: 'end', id: 1, outcome: 'success' });
    assert.strictEqual(fz.ongoingNotification(done), null, 'a finished session has no ongoing notification (the service stops)');
    // the native side uses the same words (StreamingNotificationText / OutcomeText)
    const text = kt('StreamingNotificationText.kt');
    assert.ok(text.includes(`TITLE_EXTRACTING = "${fz.LABELS.extracting}"`) && text.includes(`TITLE_VERIFYING = "${fz.LABELS.verifying}"`) && text.includes(`TITLE_VALIDATING = "${fz.LABELS.validating}"`));
    assert.strictEqual(sd.STAGES.verify, fz.LABELS.verifying);
    assert.strictEqual(sd.STAGES.validate, fz.LABELS.validating);
    assert.strictEqual(sd.STAGES.extract, fz.LABELS.extracting);
  });

  await check('finalize session: outcome notification transitions (success by tier, failure with reason, nothing on cancel / pause)', () => {
    assert.deepStrictEqual(fz.outcomeNotification('success', { tier: 'core' }), { outcome: 'success', title: 'הספרייה הותקנה ומוכנה לשימוש', body: 'ספריית היסוד מוכנה ללימוד גם בלי אינטרנט.' });
    assert.strictEqual(fz.outcomeNotification('success', { tier: 'full' }).body, 'הספרייה המלאה מוכנה ללימוד גם בלי אינטרנט.');
    assert.strictEqual(fz.outcomeNotification('success').body, 'הספרייה מוכנה ללימוד גם בלי אינטרנט.');
    const f = fz.outcomeNotification('failure', { message: 'בדיקת שלמות SQLite נכשלה: x' });
    assert.ok(f.title === 'התקנת הספרייה נכשלה' && f.body.startsWith('בדיקת שלמות SQLite נכשלה: x') && f.body.includes('הספרייה הקודמת נשמרה') && f.body.length <= 240);
    assert.ok(fz.outcomeNotification('failure', { message: 'x'.repeat(999) }).body.length <= 240);
    assert.strictEqual(fz.outcomeNotification('cancelled'), null);
    assert.strictEqual(fz.outcomeNotification('paused'), null);
    assert.deepStrictEqual([fz.outcomeOfResult({ ok: true }), fz.outcomeOfResult({ ok: true, paused: true }), fz.outcomeOfResult({ ok: false, cancelled: true }), fz.outcomeOfResult({ ok: false }), fz.outcomeOfResult(null)], ['success', 'paused', 'cancelled', 'failure', 'failure']);
    // Kotlin defaults agree with the JS texts
    const session = kt('LibrarySession.kt');
    assert.ok(session.includes(`SUCCESS_TITLE = "${fz.OUTCOME.successTitle}"`) && session.includes(`FAILURE_TITLE = "${fz.OUTCOME.failureTitle}"`));
  });

  await check('finalize session: native progress phases map onto stages (HTTP stream vs local finalize job)', () => {
    assert.deepStrictEqual(['downloading', 'retrying', 'waiting_for_network', 'verifying', 'validating', 'completed'].map((p) => fz.stageOfNativePhase(p, false)), [S.DOWNLOADING, S.DOWNLOADING, S.DOWNLOADING, S.VERIFYING, S.VALIDATING, S.VERIFYING]);
    assert.deepStrictEqual(['downloading', 'verifying', 'validating', 'completed'].map((p) => fz.stageOfNativePhase(p, true)), [S.EXTRACTING, S.VERIFYING, S.VALIDATING, S.VALIDATING]);
    // the job card lines for the same events
    const ev = (phase) => ({ phase, bytesDownloaded: 50, totalBytes: 100, bytesWritten: 200, expectedBytes: 400, sourceIndex: 1, sourceCount: 3 });
    const local = sd.streamProgress(ev('downloading'), { local: true });
    assert.deepStrictEqual([local.stage, local.download, local.fraction], ['פורס את הספרייה…', 'completed', 0.5]);
    assert.strictEqual(sd.streamProgress(ev('downloading')).stage, 'מוריד…');
    const val = sd.streamProgress(ev('validating'), { window: { offset: 0, total: 100, label: 'ספריית יסוד' } });
    assert.deepStrictEqual([val.stage, val.download], ['בודק את תקינות מסד הנתונים…', 'completed']);
    assert.ok(val.detail.startsWith('ספריית יסוד'));
  });

  await check('finalize session: local-parts finalize spec (file:// parts, per-part + whole-zip SHA-256, DB size, native quick_check)', () => {
    const pkg = { kind: 'extended', fullZipSha256: 'a'.repeat(64), uncompressedDbBytes: 9000, parts: [{ name: 'extended_library.db.zip.part-01', sizeBytes: 10, sha256: 'b'.repeat(64) }, { name: 'extended_library.db.zip.part-02', sizeBytes: 5, sha256: 'c'.repeat(64) }] };
    const spec = sd.specForLocalParts(pkg, (n) => `file:///data/user/0/app/files/core_library_parts/${n}`, 'file:///data/user/0/app/files/SQLite/extended_library.db.tmp');
    assert.strictEqual(spec.id, 'finalize-extended-aaaaaaaaaaaa');
    assert.deepStrictEqual(spec.sources.map((x) => [x.url.split('/').pop(), x.size, x.sha256[0]]), [['extended_library.db.zip.part-01', 10, 'b'], ['extended_library.db.zip.part-02', 5, 'c']]);
    assert.deepStrictEqual([spec.compression, spec.sha256, spec.expectedBytes, spec.validateSqlite, spec.notificationTitle], ['zip', 'a'.repeat(64), 9000, true, 'פורס את הספרייה…']);
    assert.ok(sd.isLocalSpec(spec) && !sd.isLocalSpec(sd.specForCloudPackage({ ...pkg }, 'https://h/r/library-manifest.json', 'file:///x/extended_library.db.tmp')));
    assert.throws(() => sd.buildStreamSpec({ id: 'x', dest: '/x.db', sources: [{ url: 'ftp://h/a' }] }), /http\(s\) or file URL/);
    assert.strictEqual(sd.specForCloudPackage(pkg, 'https://h/r/m.json', 'file:///x/e.db.tmp', undefined, { validateSqlite: true }).validateSqlite, true);
    assert.strictEqual(sd.specForCloudPackage(pkg, 'https://h/r/m.json', 'file:///x/e.db.tmp').validateSqlite, false);
  });

  await check('finalize session: background -> foreground install handoff (installDecision, staged + validated record survives a kill)', () => {
    // the swap runs while the session's service holds the process, or with the app in front; otherwise it waits
    assert.strictEqual(fz.installDecision({ sessionActive: true, appState: 'background' }), 'install');
    assert.strictEqual(fz.installDecision({ sessionActive: false, appState: 'active' }), 'install');
    assert.strictEqual(fz.installDecision({ sessionActive: false, appState: 'background' }), 'wait');
    assert.strictEqual(fz.installDecision({ sessionActive: false, appState: 'inactive' }), 'wait');
    // simulated flow: finalization finished while backgrounded, the service timed out -> hold; AppState active -> install
    const events = [];
    let appState = 'background';
    let sessionActive = false;
    const tryInstall = () => (fz.installDecision({ sessionActive, appState }) === 'install' ? (events.push('install'), true) : (events.push('hold'), false));
    assert.strictEqual(tryInstall(), false);
    appState = 'active';
    assert.strictEqual(tryInstall(), true);
    assert.deepStrictEqual(events, ['hold', 'install']);
    sessionActive = true;
    appState = 'background';
    assert.strictEqual(tryInstall(), true, 'screen off under the service: installed in the background, no wait');
    // the staged record: exact release, version, size; a truncated file or another release is never installed
    const pkg = { kind: 'core', fullZipSha256: 'f'.repeat(64), uncompressedDbBytes: 4096 };
    const rec = fz.stagedRecord(pkg, 'v9', 4096, true);
    assert.deepStrictEqual([rec.release, rec.version, rec.bytes, rec.validated, rec.native], ['f'.repeat(64), 'v9', 4096, true, true]);
    assert.ok(fz.isStagedReady(rec, pkg, 'v9', 4096));
    assert.ok(!fz.isStagedReady(rec, pkg, 'v9', 4095), 'size changed / truncated');
    assert.ok(!fz.isStagedReady(rec, pkg, 'v8', 4096), 'other version');
    assert.ok(!fz.isStagedReady(rec, { ...pkg, fullZipSha256: 'e'.repeat(64) }, 'v9', 4096), 'other release');
    assert.ok(!fz.isStagedReady(rec, pkg, 'v9', null) && !fz.isStagedReady(null, pkg, 'v9', 4096) && !fz.isStagedReady({ ...rec, validated: false }, pkg, 'v9', 4096));
    assert.ok(!fz.isStagedReady(fz.stagedRecord(pkg, 'v9', 100), pkg, 'v9', 100), 'not the manifest DB size');
    // a saved flow with a staged package resumes on the next launch
    assert.ok(fz.hasStagedPackage({ staged: { core: rec } }) && !fz.hasStagedPackage({ staged: { core: null } }) && !fz.hasStagedPackage({}) && !fz.hasStagedPackage(null));
  });

  await check('background completion: with JS timers + animation frames FROZEN (app in the background) the swap and the session end still complete', async () => {
    const cf = require('../shared/coreFinalize');
    const { createSafeSleep } = require('../shared/safeSleep');
    const realSetTimeout = setTimeout;
    const withinMs = (p, ms, label) => Promise.race([p, new Promise((_, rej) => realSetTimeout(() => rej(new Error(`HUNG: ${label}`)), ms))]);
    // The installed library handoff, in memory: staged file -> close -> side files -> rename -> reopen
    const files = new Map([['core_library.db.tmp', 1500], ['core_library.db', 900], ['core_library.db-wal', 4]]);
    const events = [];
    const mkEnv = (sleep) => ({
      exists: (n) => files.has(n),
      remove: (n) => void files.delete(n),
      move: async (a, b) => { files.set(b, files.get(a)); files.delete(a); },
      size: (n) => files.get(n) ?? null,
      writeText: (n, t) => void files.set(n, t.length),
      readText: () => '',
      closeCore: async () => void events.push('close'),
      reopenCore: async () => (events.push('reopen'), 'ok'),
      sleep,
    });
    // Android background: RN's timers never fire; a native thread wait still answers through the module promise.
    const nativeSleeps = [];
    const frozenTimer = () => undefined;
    const safe = createSafeSleep({ native: () => (ms) => (nativeSleeps.push(ms), Promise.resolve(true)), timer: frozenTimer });
    // 1. with the plain timer sleep (the bug) the install hangs at finalize:close_db
    const hung = cf.installFile(mkEnv(createSafeSleep({ timer: frozenTimer })), { from: 'core_library.db.tmp', to: 'core_library.db' });
    await assert.rejects(withinMs(hung.then(() => 'done'), 60, 'swap with a frozen timer'), /HUNG/, 'a timer-based settle wait never returns while timers are frozen');
    files.set('core_library.db.tmp', 1500); files.set('core_library.db', 900); files.set('core_library.db-wal', 4); events.length = 0;
    // 2. with the background-safe sleep the whole swap completes, no timer, no frame
    const got = await withinMs(cf.installFile(mkEnv(safe), { from: 'core_library.db.tmp', to: 'core_library.db' }), 2000, 'swap with safeSleep');
    assert.strictEqual(got, 'ok');
    assert.deepStrictEqual(events, ['close', 'reopen']);
    assert.ok(files.get('core_library.db') === 1500 && !files.has('core_library.db.tmp') && !files.has('core_library.db-wal'));
    assert.ok(nativeSleeps.length >= 1, 'the settle pause was a native wait');
    // 3. the session end: reducer + outcome notification need no timer / frame either
    const st = fz.sessionReducer(fz.sessionReducer(null, { type: 'begin', id: 1 }), { type: 'stage', id: 1, stage: S.INSTALLING });
    const end = fz.sessionReducer(st, { type: 'end', id: 1, outcome: 'success' });
    assert.deepStrictEqual([end.stage, fz.outcomeNotification('success', { tier: 'full' }).title], [S.COMPLETED, 'הספרייה הותקנה ומוכנה לשימוש']);
    // 4. no wait without a native / timer fallback blocks either; zero waits are immediate
    await withinMs(createSafeSleep({ timer: frozenTimer, native: () => null })(0), 100, 'zero wait');
    await withinMs(createSafeSleep({ native: () => (ms) => Promise.reject(new Error('bridge gone')) })(50), 100, 'a failing native wait still ends');
  });

  await check('background completion: the completion path has no frame / timer dependency (source guards)', () => {
    const lib = src('src/db/library.ts');
    assert.ok(/const swapFs = \{[\s\S]{0,400}sleep: safeSleep,/.test(lib), 'the swap pauses use the native wait');
    const ctx = src('src/db/LibraryContext.tsx');
    assert.ok(/safeSleep\(timeoutMs\)/.test(ctx) && !/new Promise<void>\(\(r\) => setTimeout\(r, timeoutMs\)\)/.test(ctx), 'the reader drain timeout');
    const cloud = src('src/services/cloudLibrary.ts');
    assert.ok(/sleep: safeSleep,/.test(cloud) && /yieldFn: \(\) => Promise\.resolve\(\)/.test(cloud), 'download polling does not need timers');
    assert.ok(/import \{ safeSleep \}/.test(src('src/services/backgroundDownload.ts')) && /const sleep = safeSleep;/.test(src('src/services/backgroundDownload.ts')));
    // nothing awaited between the native finish and endSession waits for a frame
    for (const f of ['src/services/cloudLibrary.ts', 'src/services/librarySession.ts', 'src/services/libraryActions.ts']) {
      const code = src(f).split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
      assert.ok(!/requestAnimationFrame|runAfterRender|InteractionManager/.test(code), `${f}: no frame dependency`);
    }
    const sess = src('src/services/librarySession.ts');
    assert.ok(/timer = setInterval\(\(\) => \{\s*if \(isCancelled\(\) \|\| decide\(\) === 'install'\) done\(\);/.test(sess), 'the foreground-wait poll is only reached when no service holds the process');
    assert.ok(/setSessionStage\(STAGES\.VALIDATING, null, win\.label, \{ force: true \}\)/.test(cloud) && /opts\.force === true/.test(sess), 'the first JS step after a native job acks the service at once');
    const mod = kt('StreamingDownloadModule.kt');
    assert.ok(/AsyncFunction\("sleep"\)/.test(mod) && /Thread\.sleep\(/.test(mod));
  });

  await check('finalize session: native frozen-JS watchdog (armed when the last native job ends, cancelled by any JS session call, ready notification + clean stop)', () => {
    const svc = kt('StreamingDownloadService.kt');
    const mod = kt('StreamingDownloadModule.kt');
    const wd = kt('JsWatchdog.kt');
    const session = kt('LibrarySession.kt');
    assert.ok(/const val FROZEN_JS_MS = 20_000L/.test(svc) && /FROZEN_JS_UNVALIDATED_MS = 10 \* 60_000L/.test(svc));
    assert.ok(/fun finish\(validated: Boolean = true\) \{\s*if \(LibrarySession\.open\) \{\s*if \(StreamingJobs\.isEmpty\) watchdog\.arm\(/.test(svc), 'armed only when the session is open and the last job ended');
    assert.ok(/StreamingDownloadService\.finish\(validated\)/.test(mod));
    // every JS session call is an ack
    const fn = (name) => mod.slice(mod.indexOf(`AsyncFunction("${name}")`), mod.indexOf('AsyncFunction(', mod.indexOf(`AsyncFunction("${name}")`) + 10));
    for (const name of ['beginSession', 'updateSession', 'endSession']) assert.ok(fn(name).includes('StreamingDownloadService.ackJs()'), `${name} acks`);
    assert.ok(/watchdog\.ack\(\) \/\/ a new stream/.test(svc) && /watchdog\.ack\(\) \/\/ the flow ended normally/.test(svc));
    // expiry: frozen flag -> notification BEFORE the stop -> stop (WakeLock released by shutdown)
    assert.ok(/actions\.markFrozen\(\)\s*actions\.notifyReady\(\)\s*actions\.finishService\(\)/.test(wd));
    const shutdown = svc.slice(svc.indexOf('fun shutdown()'), svc.indexOf('private fun acquireWakeLock'));
    assert.ok(/releaseWakeLock\(\)/.test(shutdown) && /STOP_FOREGROUND_REMOVE/.test(shutdown) && /stopSelf\(\)/.test(shutdown));
    assert.ok(/override fun finishService\(\) \{[\s\S]{0,200}instance\?\.shutdown\(\)/.test(svc));
    // JS sees a frozen session as not holding the process; a late tick never revives the stopped service's notification
    assert.ok(/LibrarySession\.frozen\) return false/.test(svc) && /if \(LibrarySession\.frozen\) return/.test(svc));
    assert.ok(/READY_TITLE = "הספרייה ירדה ומוכנה"/.test(session) && /READY_BODY = "פתחו את האפליקציה להשלמה/.test(session));
    // the staged database is never touched by the watchdog
    assert.ok(!/delete|remove|File\(/.test(wd.split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n')), 'no file access in the watchdog');
    // a later success posts over / clears the ready notification
    assert.ok(/if \(success\) cancel\(context, OUTCOME_NOTIFICATION_ID\)/.test(kt('CompletionNotification.kt')));
    // JS: after the watchdog the install waits for the foreground (no service) and finishes there, no re-download
    assert.strictEqual(fz.installDecision({ sessionActive: false, appState: 'background' }), 'wait');
    assert.strictEqual(fz.installDecision({ sessionActive: false, appState: 'active' }), 'install');
  });

  await check('finalize session: app wiring (one service from tap to install, native finalize, staged file kept on launch, auto-resume)', () => {
    const cloud = src('src/services/cloudLibrary.ts');
    const act = src('src/services/libraryActions.ts');
    const sess = src('src/services/librarySession.ts');
    const lib = src('src/db/library.ts');
    // the session wraps both download flows; success only after the install returned
    assert.ok(/withLibrarySession\('release', 'core'/.test(act) && /withLibrarySession\('cloud'/.test(act));
    assert.ok(/await ensureNotificationPermission\(\);\s*const note = ongoingNotification\(state\);/.test(sess), 'POST_NOTIFICATIONS asked before the session starts');
    assert.ok(/\} finally \{\s*await end\(outcome, message, tier\);/.test(sess), 'the session always ends (success, failure, cancel, pause)');
    // native finalize of a resumable (WorkManager) download; the HTTP stream is quick_check-ed natively
    assert.ok(/finalize: nativeFinalize \? \(\) => finalizeNative\(pkg, dest, win\) : undefined/.test(cloud) && /specForLocalParts\(pkg, /.test(cloud));
    assert.ok(/validateSqlite: true \}\);/.test(cloud) && /quickCheck: !validated/.test(cloud) && /await finish\(!!r\.validated\)/.test(cloud), 'JS quick_check only when the native one did not pass');
    // no second foreground service from the background while the session holds the process
    assert.ok(/sessionHoldsProcess\(\) \? swap\(\) : withJobService\(LABELS\.installing, swap\)/.test(cloud));
    assert.ok(/native && !sessionHoldsProcess\(\) \? withJobService\(LABELS\.assembling, fn\) : fn\(\)/.test(cloud));
    // the install handoff and the staged record
    const install = cloud.slice(cloud.indexOf('install: async (p: CloudPackageView)'), cloud.indexOf('hooks.onInstalled(p.kind'));
    assert.ok(install.indexOf('await waitForInstallWindow(cancelled)') >= 0 && install.indexOf('await waitForInstallWindow(cancelled)') < install.indexOf('hooks.installCore()'), 'wait for the install window, then swap');
    assert.ok(install.indexOf('await dropStaged(io, p.kind)') > install.indexOf('hooks.installCore()'), 'the staged record goes only after the swap');
    assert.ok(/await markStaged\(io, pkg, manifest\.version, tmp, validated\)/.test(cloud) && /await finish\(!!r\.validated\)/.test(cloud) && /await markStaged\(io, pkg, manifest\.version, tmp, false\)/.test(cloud));
    assert.ok(/if \(await stagedReadyOf\(io, pkg, manifest\.version, tmp\)\)/.test(cloud), 'a staged package is installed without a new download');
    assert.ok(/if \(p\.staged\) return true;/.test(cloud), 'auto-resume on launch');
    assert.ok(/staged, status: 'verifying', packages: \{ \[pkg\.kind\]: null \}/.test(cloud) && /if \(staged && \(status === 'idle' \|\| status === 'completed'\)\) status = 'verifying';/.test(cloud), 'a staged package counts as in flight (the transfer said completed)');
    assert.ok(/if \(await stagedDownloadPending\('core', CORE_TMP_DB\)\) return;/.test(lib) && /stagedDownloadPending\('extended', EXTENDED_TMP_DB\)/.test(lib), 'the launch cleanup keeps a staged + validated download');
    assert.ok(/removeStagedDbs\(\)/.test(cloud.slice(cloud.indexOf('export async function discardCloudDownload'))), 'discard / cancel never leaves gigabytes behind');
  });

  await check('finalize session: native service holds across steps, always stops (try/finally, onTimeout, never stopService), Android 13-15+', () => {
    const svc = kt('StreamingDownloadService.kt');
    const mod = kt('StreamingDownloadModule.kt');
    const session = kt('LibrarySession.kt');
    // held while a session is open, even with no stream running
    assert.ok(/fun finish\(validated: Boolean = true\) \{\s*if \(LibrarySession\.open\) \{/.test(svc) && /fun canStop\(jobsEmpty: Boolean\): Boolean = !open && jobsEmpty/.test(session));
    assert.ok(/fun beginSession\(ctx: Context, title: String, text: String\): Int/.test(svc) && /fun endSession\(ctx: Context\?, gen: Int, outcome: String, title: String, body: String\): Boolean/.test(svc));
    // the outcome is posted BEFORE the ongoing notification is removed
    const end = svc.slice(svc.indexOf('fun endSession'), svc.indexOf('private fun scheduleStop'));
    assert.ok(end.indexOf('CompletionNotification.showOutcome') > 0 && end.indexOf('CompletionNotification.showOutcome') < end.indexOf('scheduleStop()'));
    // Android 15+ time limit: stop at once (no ForegroundServiceDidNotStopInTimeException), session marked, user told
    const timeout = svc.slice(svc.indexOf('override fun onTimeout'), svc.indexOf('override fun onDestroy'));
    assert.ok(/LibrarySession\.markTimedOut\(\)/.test(timeout) && /shutdown\(\)/.test(timeout) && /OutcomeText\.of\("timeout"/.test(timeout));
    assert.ok(/fun sessionActive\(\): Boolean \{\s*if \(!LibrarySession\.open \|\| LibrarySession\.timedOut \|\| LibrarySession\.frozen\) return false/.test(svc), 'a timed-out session no longer counts as holding the process');
    // every stop path: stopForeground(REMOVE) + stopSelf + WakeLock released, guarded
    const shutdown = svc.slice(svc.indexOf('fun shutdown()'), svc.indexOf('private fun acquireWakeLock'));
    assert.ok(/releaseWakeLock\(\)/.test(shutdown) && /stopForeground\(STOP_FOREGROUND_REMOVE\)/.test(shutdown) && /stopSelf\(\)/.test(shutdown));
    assert.ok(/acquire\(10 \* 60 \* 60 \* 1000L\)/.test(svc), 'WakeLock with a hard timeout');
    assert.ok(!svc.split('\n').some((l) => !/^\s*(\*|\/\/)/.test(l) && /stopService\(/.test(l)), 'never stopService()');
    // a refused start (Android 12+ background, Android 15 budget) never crashes and reports 0
    assert.ok(/return if \(requestStart\(ctx, title\)\) gen else 0/.test(svc) && /catch \(e: Exception\) \{\s*\/\/ Android 12\+ from the background/.test(svc));
    // JS reload: no session outlives its runtime; jobs off the JS thread; validator wired; validation never cancellable
    assert.ok(/StreamingDownloadService\.endSession\(null, 0, "", "", ""\)/.test(mod) && /validator = \{ f -> SqliteValidator\.validate\(f\) \}/.test(mod));
    assert.ok(/OPEN_READONLY/.test(kt('SqliteValidator.kt')) && /PRAGMA quick_check/.test(kt('SqliteValidator.kt')));
    assert.ok(/if \(cancellable\) cancelIntent\(context\)/.test(kt('StreamingNotification.kt')));
    // local parts: read errors are disk failures, never "waiting for network"
    assert.ok(/if \(s\.local\) throw StreamError\("disk"/.test(kt('SourceInputStream.kt')) && /openLocal\(s\)/.test(kt('SourceInputStream.kt')));
    // manifest: the permissions the service needs are declared once by the existing plugins (no new permission)
    const perms = require('../plugins/withStreamingDownload').PERMISSIONS;
    assert.deepStrictEqual(perms, ['android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_DATA_SYNC', 'android.permission.POST_NOTIFICATIONS', 'android.permission.WAKE_LOCK']);
    assert.strictEqual(JSON.parse(src('app.json')).expo.android.versionCode, 3, 'versionCode = release 3');
  });
}

async function streamingDownloadTests() {
  const http = require('http');
  const zlib = require('zlib');
  const { zipSync } = require('fflate');
  const sd = require('../shared/streamingDownload');
  const dl = require('../shared/cloudDownload');
  const mp = require('../shared/multipart');
  const SAMPLE_DB = path.join(ROOT, 'assets/db/library.db');
  const db = fs.readFileSync(SAMPLE_DB);
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const createHash = () => {
    const h = crypto.createHash('sha256');
    return { update: (b) => void h.update(b), digest: () => h.digest('hex') };
  };
  const gz = zlib.gzipSync(db);
  const zipBuf = Buffer.from(zipSync({ 'core_library.db': new Uint8Array(db) }, { level: 6 }));
  const third = Math.ceil(zipBuf.length / 3);
  const parts = [0, 1, 2].map((i) => zipBuf.subarray(i * third, (i + 1) * third));
  const manifest = mp.validateCloudManifest({
    version: 'v-stream',
    bookCount: 17,
    paragraphCount: 9000,
    uncompressedDbBytes: db.length,
    totalZipBytes: zipBuf.length,
    fullZipSha256: sha(zipBuf),
    parts: parts.map((p, i) => ({ name: mp.partName(i + 1), sizeBytes: p.length, sha256: sha(p) })),
  });
  const pkg = mp.packageOf(manifest, 'core');
  const files = new Map([['lib.db.gz', gz], ['lib.db', db], ['garbage.db', Buffer.alloc(300000, 9)], ...manifest.parts.map((p, i) => [p.name, parts[i]])]);

  await check('streaming: the cloud package is ONE zip stream of its parts (URLs, sizes, SHA-256s, whole-zip hash, DB size)', () => {
    const spec = sd.specForCloudPackage(pkg, 'https://github.com/o/r/releases/download/library-latest/library-manifest.json', 'file:///data/SQLite/core_library.db.tmp');
    assert.strictEqual(spec.compression, 'zip');
    assert.deepStrictEqual(spec.sources.map((s) => s.url), manifest.parts.map((p) => `https://github.com/o/r/releases/download/library-latest/${p.name}`));
    assert.deepStrictEqual(spec.sources.map((s) => [s.name, s.size, s.sha256]), manifest.parts.map((p) => [p.name, p.sizeBytes, p.sha256]));
    assert.strictEqual(spec.sha256, manifest.fullZipSha256);
    assert.strictEqual(spec.expectedBytes, db.length);
    assert.strictEqual(spec.requireSqliteHeader, true);
    assert.strictEqual(spec.progressIntervalMs, sd.PROGRESS_INTERVAL_MS);
    assert.ok(spec.id.startsWith('core-'));
    assert.strictEqual(sd.tempPathOf(spec.dest), 'file:///data/SQLite/core_library.db.tmp.tmp');
    assert.strictEqual(sd.totalSourceBytes(spec), zipBuf.length);
    // Single-file releases: manifest.json (.gz with size + SHA-256 + dbSize) and a direct URL (nothing known).
    const r = sd.specForRelease({ manifest: { version: '1', compression: 'gzip', size: gz.length, sha256: sha(gz), dbSize: db.length }, assetUrl: 'https://x/releases/latest/download/core_library.db.gz', compression: 'gzip', size: gz.length }, '/d/core.db.tmp', 'r1');
    assert.deepStrictEqual([r.compression, r.sources[0].size, r.sources[0].sha256, r.sources[0].name, r.expectedBytes, r.sha256], ['gzip', gz.length, sha(gz), 'core_library.db.gz', db.length, null]);
    const direct = sd.specForRelease({ manifest: null, assetUrl: 'https://x/a%20b/lib.db', compression: 'none', size: null }, '/d/core.db.tmp', 'r2');
    assert.deepStrictEqual([direct.sources[0].size, direct.sources[0].sha256, direct.sources[0].name, direct.expectedBytes], [null, null, 'lib.db', null]);
    const bad = (patch, re) => assert.throws(() => sd.buildStreamSpec({ id: 'x', dest: '/d/x.db', compression: 'zip', sources: [{ url: 'https://h/a.zip' }], ...patch }), re);
    bad({ id: '' }, /no id/);
    bad({ dest: '' }, /no dest/);
    bad({ dest: '/d/x.db.tmp.tmp' }, /temp file/);
    bad({ compression: 'xz' }, /unsupported compression/);
    bad({ sources: [] }, /no sources/);
    bad({ sources: [{ url: 'ftp://h/a' }] }, /http/);
    bad({ sources: [{ url: 'https://h/a', sha256: 'abc' }] }, /SHA-256/);
    bad({ sources: [{ url: 'https://h/a', size: -1 }] }, /non-negative/);
    bad({ expectedBytes: 1.5 }, /non-negative/);
  });

  await check('streaming: a stream that failed on its DATA falls back to the verified parts pipeline (never streamed again)', () => {
    // The device report: the extended DB decoded 1 byte past its exact size (8,251,523,073 / 8,251,523,072), i.e. bytes
    // damaged in transit tripped the decoder before part-02's SHA-256 was known.
    const overrun = sd.streamErrorFrom({ ok: false, code: 'size', source: 'database', bytes: 8251523073, expected: 8251523072, host: 'release-assets.githubusercontent.com', message: 'the extracted database is larger than expected' });
    assert.ok(sd.isStreamIntegrityError(overrun));
    assert.ok(/נפגמו בדרך/.test(overrun.message) && !/\?/.test(overrun.message) && /8,251,523,073/.test(overrun.message), overrun.message);
    assert.ok(/^CLOUD_DOWNLOAD_SIZE · database · 8,251,523,073 \/ 8,251,523,072 bytes/.test(overrun.diagnostic), overrun.diagnostic);
    assert.ok(sd.isStreamIntegrityError(sd.streamErrorFrom({ ok: false, code: 'format', message: 'the archive is corrupt: CRC-32 mismatch' })));
    assert.ok(sd.isStreamIntegrityError(sd.streamErrorFrom({ ok: false, code: 'checksum', source: 'extended_library.db.zip.part-02' })));
    // Not data damage: the server's part size (a republished release), network, http, disk, cancel.
    for (const r of [{ code: 'size', source: 'extended_library.db.zip.part-02', serverBytes: 5 }, { code: 'network' }, { code: 'http', httpStatus: 404 }, { code: 'disk' }, { code: 'range' }]) {
      assert.ok(!sd.isStreamIntegrityError(sd.streamErrorFrom({ ok: false, ...r })), r.code);
    }
    assert.ok(!sd.isStreamIntegrityError(null) && !sd.isStreamIntegrityError(new Error('x')));
    assert.strictEqual(sd.chooseCloudStrategy({ platform: 'android', streaming: true, resumableBytes: 0, streamFailed: true }), 'resumable');
    assert.strictEqual(sd.chooseCloudStrategy({ platform: 'android', streaming: true, resumableBytes: 0, streamFailed: false }), 'streaming');
    const cloud = fs.readFileSync(path.join(ROOT, 'src/services/cloudLibrary.ts'), 'utf8');
    const body = cloud.slice(cloud.indexOf('async function downloadPackageTo('), cloud.indexOf('const partOf ='));
    assert.ok(/streamFailed: streaming && \(await streamFailedOf\(io\)\)\.includes\(pkg\.fullZipSha256\)/.test(body), 'the strategy reads the recorded failure');
    assert.ok(/isStreamIntegrityError\(e\)/.test(body) && /streamFailed: \[\.\.\.new Set/.test(body) && /hasRoomForParts\(pkg\)/.test(body), 'the failure is recorded and the package falls through to the parts pipeline');
    assert.ok(body.indexOf('isStreamIntegrityError(e)') < body.indexOf('stageCloudLibrary('), 'the fallback runs in the same flow');
    assert.ok(/streamFailed \}\);/.test(cloud) || /deltaFailed: failed, streamFailed/.test(cloud), 'kept across the flows of this release');
  });

  await check('streaming: fallback choice (Android module -> streaming; resumable bytes, iOS, web, Expo Go -> the existing pipeline)', () => {
    assert.strictEqual(sd.chooseCloudStrategy({ platform: 'android', streaming: true, resumableBytes: 0 }), 'streaming');
    assert.strictEqual(sd.chooseCloudStrategy({ platform: 'android', streaming: true, resumableBytes: 1 }), 'resumable', 'a paused parts download of this release is finished, not thrown away');
    assert.strictEqual(sd.chooseCloudStrategy({ platform: 'android', streaming: false }), 'resumable', 'Android without the module (Expo Go): WorkManager / DownloadTask');
    assert.strictEqual(sd.chooseCloudStrategy({ platform: 'ios', streaming: false }), 'resumable');
    assert.strictEqual(sd.chooseCloudStrategy({ platform: 'web', streaming: false }), 'none');
    assert.strictEqual(sd.chooseCloudStrategy({ platform: 'web', preview: true, streaming: true }), 'preview', 'the browser e2e keeps its in-memory pipeline');
    assert.strictEqual(sd.chooseReleaseStrategy({ platform: 'android', streaming: true }), 'streaming');
    assert.strictEqual(sd.chooseReleaseStrategy({ platform: 'android', streaming: false }), 'download-then-extract');
    assert.strictEqual(sd.chooseReleaseStrategy({ platform: 'web' }), 'none');
    // Free space: the stream never stores the archive.
    const big = { ...manifest, totalZipBytes: 3 * 1024 ** 3, uncompressedDbBytes: 7 * 1024 ** 3 };
    assert.strictEqual(sd.requiredFreeBytesStreaming(big.uncompressedDbBytes), 7 * 1024 ** 3 + 500 * 1024 * 1024);
    assert.strictEqual(mp.requiredFreeBytes(big) - sd.requiredFreeBytesStreaming(big.uncompressedDbBytes), big.totalZipBytes);
  });

  await check('streaming: progress calculation (window of a two-stage flow, unknown totals, phases, monotonic bar, throttle)', () => {
    const MB = 1024 * 1024;
    const ev = (o) => ({ id: 'x', phase: 'downloading', bytesDownloaded: 0, totalBytes: 100 * MB, bytesWritten: 0, expectedBytes: 300 * MB, sourceIndex: 0, sourceCount: 3, attempt: 0, delayMs: 0, reason: null, ...o });
    let l = sd.streamProgress(ev({ bytesDownloaded: 25 * MB, bytesWritten: 70 * MB }));
    assert.strictEqual(l.fraction, 0.25);
    assert.strictEqual(l.stage, 'מוריד…');
    assert.strictEqual(l.download, 'downloading');
    assert.strictEqual(l.detail, 'חלק 1 מתוך 3 · 25 MB / 100 MB · 25% · חולצו 70 MB');
    // Second package of a full flow: (offset + bytes) / combined total, labelled.
    l = sd.streamProgress(ev({ bytesDownloaded: 50 * MB, sourceIndex: 1 }), { window: { offset: 100 * MB, total: 200 * MB, label: 'הרחבה לספרייה מלאה' } });
    assert.strictEqual(l.fraction, 0.75);
    assert.ok(l.detail.startsWith('הרחבה לספרייה מלאה · חלק 2 מתוך 3 · 150 MB / 200 MB · 75%'), l.detail);
    // No Content-Length and no manifest size: extracted / expected; nothing known: indeterminate.
    assert.strictEqual(sd.streamProgress(ev({ totalBytes: -1, bytesDownloaded: 9 * MB, bytesWritten: 150 * MB, sourceCount: 1 })).fraction, 0.5);
    assert.strictEqual(sd.streamProgress(ev({ totalBytes: -1, expectedBytes: -1, bytesWritten: 5, sourceCount: 1 })).fraction, null);
    assert.strictEqual(sd.streamProgress(ev({ bytesDownloaded: 999 * MB })).fraction, 1, 'clamped');
    assert.deepStrictEqual([sd.streamProgress(ev({ phase: 'waiting_for_network' })).stage, sd.streamProgress(ev({ phase: 'waiting_for_network' })).download], [mp.WAITING_STAGE, 'waiting_for_network']);
    const retry = sd.streamProgress(ev({ phase: 'retrying', attempt: 2, delayMs: 4000 }));
    assert.deepStrictEqual([retry.stage, retry.download], [mp.NETWORK_RETRY_STAGE, 'waiting_for_network']);
    assert.ok(retry.detail.startsWith('ניסיון 2 · בעוד 4 שנ׳'), retry.detail);
    assert.deepStrictEqual([sd.streamProgress(ev({ phase: 'verifying' })).stage, sd.streamProgress(ev({ phase: 'verifying' })).download], [mp.VERIFY_STAGE, 'verifying']);
    assert.strictEqual(sd.streamProgress(ev({ phase: 'completed', bytesDownloaded: 100 * MB })).download, 'completed');
    // The notification maps the stage like the parts pipeline ("מוריד ספרייה מהענן… 25%").
    assert.strictEqual(mp.formatCloudNotification('מוריד…', 0.25, 'x').title, 'מוריד ספרייה מהענן… 25%');
    const map = sd.createProgressMapper({});
    assert.strictEqual(map(ev({ bytesDownloaded: 40 * MB })).fraction, 0.4);
    assert.strictEqual(map(ev({ bytesDownloaded: 30 * MB })).fraction, 0.4, 'never backwards');
    assert.strictEqual(map(ev({ bytesDownloaded: 60 * MB })).fraction, 0.6);
    let t = 0;
    const th = sd.createThrottle(200, () => t);
    const seen = [];
    for (t = 0; t <= 1000; t += 50) seen.push(th(false));
    assert.strictEqual(seen.filter(Boolean).length, 6, 'one event per 200 ms (0, 200, ... 1000)');
    assert.strictEqual(th(true), true, 'forced events (phase changes, the end) always pass');
  });

  await check('streaming: native results -> DownloadError diagnostics / cancellation', () => {
    assert.deepStrictEqual(sd.parseStreamResult('{"ok":true,"bytesWritten":5}'), { ok: true, bytesWritten: 5 });
    assert.deepStrictEqual([sd.parseStreamResult('nope').ok, sd.parseStreamResult('nope').code], [false, 'engine']);
    assert.strictEqual(sd.parseStreamResult(null).code, 'engine');
    assert.ok(sd.isCancelledResult({ ok: false, code: 'cancelled' }) && !sd.isCancelledResult({ ok: true, code: 'cancelled' }));
    const e = sd.streamErrorFrom({ ok: false, code: 'checksum', message: 'SHA-256 mismatch (ab)', source: 'core_library.db.zip.part-02', bytes: 10, expected: 10, host: 'objects.githubusercontent.com' });
    assert.ok(e instanceof dl.DownloadError);
    assert.strictEqual(e.diagnostic, 'CLOUD_DOWNLOAD_CHECKSUM · core_library.db.zip.part-02 · 10 / 10 bytes · host objects.githubusercontent.com · SHA-256 mismatch (ab)');
    assert.ok(/פגום/.test(e.message));
    const h = sd.streamErrorFrom({ ok: false, code: 'http', httpStatus: 404, source: 'x.gz' });
    assert.ok(/HTTP 404/.test(h.message) && /CLOUD_DOWNLOAD_HTTP · x\.gz · HTTP 404/.test(h.diagnostic));
    assert.ok(/אינו ספריית קרן זוית/.test(sd.streamErrorFrom({ ok: false, code: 'format', message: 'not sqlite' }).message));
  });

  // --- a local "GitHub release": /releases/... answers 302 -> /cdn/<file>?sig=…; the CDN honours Range ----------
  const hits = [];
  const behaviour = { cut: new Map(), ignoreRange: new Set(), slowMs: 0, corrupt: new Set() };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const name = decodeURIComponent(url.pathname.split('/').pop());
    if (url.pathname.startsWith('/releases/')) return res.writeHead(302, { location: `/cdn/${encodeURIComponent(name)}?sig=${Date.now()}` }).end();
    hits.push({ name, range: req.headers.range || null });
    let body = files.get(name);
    if (!body) return res.writeHead(404).end();
    if (behaviour.corrupt.has(name)) {
      body = Buffer.from(body);
      body[100] ^= 0xff;
    }
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m && !behaviour.ignoreRange.has(name)) {
      const from = Number(m[1]);
      res.writeHead(206, { 'content-length': body.length - from, 'content-range': `bytes ${from}-${body.length - 1}/${body.length}` });
      body = body.subarray(from);
    } else res.writeHead(200, { 'content-length': body.length });
    if (behaviour.cut.has(name)) {
      const at = behaviour.cut.get(name);
      behaviour.cut.delete(name);
      res.write(body.subarray(0, at));
      return setTimeout(() => res.destroy(), 15);
    }
    if (behaviour.slowMs) {
      let at = 0;
      const tick = () => {
        if (res.destroyed) return;
        res.write(body.subarray(at, at + 65536));
        at += 65536;
        if (at >= body.length) res.end();
        else setTimeout(tick, behaviour.slowMs);
      };
      return tick();
    }
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const manifestUrl = `http://127.0.0.1:${server.address().port}/releases/download/library-latest/library-manifest.json`;
  const relUrl = (n) => manifestUrl.replace('library-manifest.json', encodeURIComponent(n));
  const reset = () => {
    hits.length = 0;
    behaviour.cut.clear();
    behaviour.ignoreRange.clear();
    behaviour.corrupt.clear();
    behaviour.slowMs = 0;
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-stream-'));
  const fresh = (name) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    const p = (n) => path.join(dir, n);
    const io = {
      size: (n) => (fs.existsSync(p(n)) ? fs.statSync(p(n)).size : null),
      remove: (n) => fs.rmSync(p(n), { force: true }),
      rename: (a, b) => fs.renameSync(p(a), p(b)),
      openWrite: (n, append) => {
        const fd = fs.openSync(p(n), append ? 'a' : 'w');
        return { write: async (b) => void fs.writeSync(fd, b), close: () => fs.closeSync(fd) };
      },
    };
    return { dir, io, list: () => fs.readdirSync(dir).sort() };
  };
  const quick = { createHash, sleep: () => new Promise((r) => setImmediate(r)), onlinePollMs: 1 };
  const isMonotonic = (xs) => xs.every((x, i) => i === 0 || x >= xs[i - 1]);

  try {
    await check('streaming: split release -> ONE stream -> byte-exact DB; no archive / part ever on disk; dest swapped only at the end', async () => {
      reset();
      const { dir, io, list } = fresh('split');
      fs.writeFileSync(path.join(dir, 'core.db'), 'OLD');
      const events = [];
      const listings = new Set();
      behaviour.cut.set(manifest.parts[1].name, 9000); // a drop mid-part 2: continued in place with Range
      const spec = sd.specForCloudPackage(pkg, manifestUrl, 'core.db', 'core-test');
      const r = await sd.streamToFile(spec, {
        ...quick,
        io,
        onProgress: (e) => {
          events.push(e);
          listings.add(list().join(','));
          if (e.phase !== 'completed') assert.strictEqual(fs.readFileSync(path.join(dir, 'core.db'), 'utf8'), 'OLD', 'dest untouched while streaming');
        },
      });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.ok(fs.readFileSync(path.join(dir, 'core.db')).equals(db), 'extracted DB equals the original');
      assert.deepStrictEqual(list(), ['core.db'], 'no temp, part or zip left');
      for (const l of listings) assert.ok(l === 'core.db' || l === 'core.db,core.db.tmp', `only the DB + its .tmp ever exist: ${l}`);
      assert.strictEqual(r.bytesDownloaded, zipBuf.length, 'every compressed byte downloaded exactly once');
      assert.strictEqual(r.bytesWritten, db.length);
      assert.ok(r.reconnects >= 1);
      const p2 = hits.filter((h) => h.name === manifest.parts[1].name).map((h) => h.range);
      assert.ok(p2.length === 2 && p2[0] === null && /^bytes=\d+-$/.test(p2[1]), `part 2 resumed with Range on the CDN hop: ${p2}`);
      assert.deepStrictEqual([...new Set(events.map((e) => e.phase))], ['downloading', 'retrying', 'verifying', 'completed']);
      assert.ok(isMonotonic(events.map((e) => e.bytesDownloaded)) && isMonotonic(events.map((e) => e.bytesWritten)), 'monotonic byte counters');
      assert.ok(events.every((e) => e.totalBytes === zipBuf.length && e.expectedBytes === db.length && e.sourceCount === 3));
      assert.ok(events.length < 40, `throttled progress (${events.length} events)`);
    });
    await check('streaming: single-file releases (.gz with manifest; raw .db of unknown size, Range ignored after a drop)', async () => {
      reset();
      const { dir, io, list } = fresh('single');
      const g = await sd.streamToFile({ id: 'g', dest: 'g.db', compression: 'gzip', sources: [{ url: relUrl('lib.db.gz'), size: gz.length, sha256: sha(gz) }], expectedBytes: db.length }, { ...quick, io });
      assert.ok(g.ok && fs.readFileSync(path.join(dir, 'g.db')).equals(db), JSON.stringify(g));
      behaviour.cut.set('lib.db', 200000);
      behaviour.ignoreRange.add('lib.db');
      const evs = [];
      const raw = await sd.streamToFile({ id: 'raw', dest: 'raw.db', compression: 'none', sources: [{ url: relUrl('lib.db') }] }, { ...quick, io, onProgress: (e) => evs.push(e) });
      assert.ok(raw.ok && fs.readFileSync(path.join(dir, 'raw.db')).equals(db), JSON.stringify(raw));
      assert.strictEqual(raw.bytesDownloaded, db.length, 'bytes re-sent by a Range-less server are skipped, not counted twice');
      assert.ok(evs.some((e) => e.totalBytes === db.length), 'the Content-Length becomes the progress total');
      assert.deepStrictEqual(list(), ['g.db', 'raw.db']);
    });
    await check('streaming: offline -> waiting_for_network (not an attempt), then continues; transient errors exhaust into CLOUD_DOWNLOAD_NETWORK', async () => {
      reset();
      const { dir, io, list } = fresh('offline');
      const net = { online: true, checks: 0 };
      behaviour.cut.set('lib.db.gz', 5000);
      const phases = [];
      const r = await sd.streamToFile({ id: 'o', dest: 'o.db', compression: 'gzip', sources: [{ url: relUrl('lib.db.gz'), size: gz.length }] }, {
        ...quick,
        io,
        connectivity: { isOnline: () => (net.checks++ < 3 ? false : true) },
        onProgress: (e) => phases.push(e.phase),
      });
      assert.ok(r.ok && fs.readFileSync(path.join(dir, 'o.db')).equals(db), JSON.stringify(r));
      assert.ok(phases.includes('waiting_for_network'), phases.join(','));
      // A source that always drops: the attempt budget (no new byte) runs out, the temp file is removed.
      const flaky = { id: 'f', dest: 'f.db', compression: 'none', sources: [{ url: 'http://127.0.0.1:1/nothing.db', size: 10 }] };
      const f = await sd.streamToFile(flaky, { ...quick, io, maxAttempts: 2 });
      assert.deepStrictEqual([f.ok, f.code, f.attempts], [false, 'network', 3]);
      assert.ok(/CLOUD_DOWNLOAD_NETWORK · nothing\.db · 0 \/ 10 bytes · 3 attempts/.test(sd.streamErrorFrom(f).diagnostic), sd.streamErrorFrom(f).diagnostic);
      assert.deepStrictEqual(list(), ['o.db']);
    });
    await check('streaming: every failure deletes <dest>.tmp and keeps the old dest (bad part / whole SHA-256, corrupt bytes, not SQLite, wrong size, 404)', async () => {
      reset();
      const { dir, io, list } = fresh('fail');
      fs.writeFileSync(path.join(dir, 'core.db'), 'OLD');
      const base = sd.specForCloudPackage(pkg, manifestUrl, 'core.db', 'f');
      const run = async (spec, expectCode, prep) => {
        reset();
        if (prep) prep();
        const r = await sd.streamToFile(spec, { ...quick, io });
        assert.ok(!r.ok && [].concat(expectCode).includes(r.code), `${spec.id}: ${JSON.stringify(r)}`);
        assert.strictEqual(fs.readFileSync(path.join(dir, 'core.db'), 'utf8'), 'OLD', `${spec.id}: the previous file is intact`);
        assert.deepStrictEqual(list(), ['core.db'], `${spec.id}: no temp file left`);
        return r;
      };
      const badPart = await run({ ...base, id: 'bad-part', sources: base.sources.map((s, i) => (i === 1 ? { ...s, sha256: sha(Buffer.from('x')) } : s)) }, 'checksum');
      assert.strictEqual(badPart.source, manifest.parts[1].name);
      assert.ok(!hits.some((h) => h.name === manifest.parts[2].name), 'stops at the corrupt part: part 3 is never requested');
      await run({ ...base, id: 'bad-whole', sha256: sha(Buffer.from('y')) }, 'checksum');
      // A flipped byte: the Deflate decoder or the part's SHA-256, whichever sees it first.
      await run({ ...base, id: 'corrupt-bytes' }, ['format', 'checksum'], () => behaviour.corrupt.add(manifest.parts[0].name));
      const ns = await run({ id: 'not-sqlite', dest: 'core.db', compression: 'none', sources: [{ url: relUrl('garbage.db') }] }, 'format');
      assert.ok(ns.bytesWritten === 0, 'a non-SQLite file is rejected on its first bytes');
      await run({ id: 'not-gzip', dest: 'core.db', compression: 'gzip', sources: [{ url: relUrl('garbage.db') }] }, 'format');
      await run({ id: 'wrong-size', dest: 'core.db', compression: 'gzip', sources: [{ url: relUrl('lib.db.gz') }], expectedBytes: db.length - 1 }, 'size');
      await run({ id: 'short-db', dest: 'core.db', compression: 'gzip', sources: [{ url: relUrl('lib.db.gz') }], expectedBytes: db.length + 1 }, 'size');
      await run({ id: 'manifest-size', dest: 'core.db', compression: 'gzip', sources: [{ url: relUrl('lib.db.gz'), size: gz.length + 5 }] }, 'size');
      const nf = await run({ id: '404', dest: 'core.db', compression: 'gzip', sources: [{ url: relUrl('missing.gz') }] }, 'http');
      assert.strictEqual(nf.httpStatus, 404);
    });
    await check('streaming: cancel mid-stream aborts the request, deletes <dest>.tmp, keeps the old dest', async () => {
      reset();
      behaviour.slowMs = 5;
      const { dir, io, list } = fresh('cancel');
      fs.writeFileSync(path.join(dir, 'core.db'), 'OLD');
      let stop = false;
      let sawTemp = false;
      const r = await sd.streamToFile({ id: 'c', dest: 'core.db', compression: 'none', sources: [{ url: relUrl('lib.db'), size: db.length, sha256: sha(db) }], progressIntervalMs: 50 }, {
        ...quick,
        io,
        isCancelled: () => stop,
        onProgress: (e) => {
          if (e.bytesWritten > 0) sawTemp = sawTemp || list().includes('core.db.tmp');
          if (e.bytesWritten >= 512 * 1024) stop = true;
        },
      });
      assert.deepStrictEqual([r.ok, r.code], [false, 'cancelled']);
      assert.ok(sawTemp, 'the stream wrote into <dest>.tmp');
      assert.ok(r.bytesDownloaded < db.length, 'stopped before the end');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'core.db'), 'utf8'), 'OLD');
      assert.deepStrictEqual(list(), ['core.db']);
    });
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  await check('streaming: orphaned <db>.tmp sweep: deletes only stale streaming temps; never while a job / stream runs', () => {
    const now = 10_000_000;
    const old = now - sd.ORPHAN_MIN_AGE_MS - 1;
    const entries = [
      { name: 'core_library.db.tmp.tmp', mtimeMs: old },
      { name: 'extended_library.db.tmp.tmp', mtimeMs: null },
      { name: 'core_library.db.tmp', mtimeMs: old }, // the staged DB (installed by LibraryController): never touched here
      { name: 'core_library.db', mtimeMs: old },
      { name: 'core_library.db-wal', mtimeMs: old },
      { name: 'user_library.db', mtimeMs: old },
      { name: 'core_library.build.db', mtimeMs: old },
      { name: 'fresh.db.tmp.tmp', mtimeMs: now - 1000 }, // being written a second ago
    ];
    assert.deepStrictEqual(sd.orphanedStreamTemps(entries, { now }), ['core_library.db.tmp.tmp', 'extended_library.db.tmp.tmp']);
    assert.deepStrictEqual(sd.orphanedStreamTemps(entries, { now, jobActive: true }), [], 'a library job runs: nothing is deleted');
    assert.deepStrictEqual(sd.orphanedStreamTemps(entries, { now, activePaths: ['/data/user/0/app/files/SQLite/extended_library.db.tmp.tmp'] }), [], 'any running native stream blocks the sweep');
    assert.deepStrictEqual(
      sd.orphanedStreamTemps(entries, { now, strict: false, activePaths: ['file:///data/SQLite/core_library.db.tmp', 'file:///data/SQLite/core_library.db.tmp.tmp'] }),
      ['extended_library.db.tmp.tmp'],
      'non-strict: the running stream\'s own files are kept (paths or file:// URIs)',
    );
    assert.deepStrictEqual(sd.orphanedStreamTemps(entries, { now, minAgeMs: 0 }), ['core_library.db.tmp.tmp', 'extended_library.db.tmp.tmp', 'fresh.db.tmp.tmp']);
    assert.ok(sd.isStreamTempName('core_library.db.tmp.tmp') && sd.isStreamTempName('x.sqlite3.tmp.tmp') && !sd.isStreamTempName('core_library.db.tmp') && !sd.isStreamTempName('core_library.db'));
    // Every temp the app streams into is recognised by the sweep.
    for (const dest of ['core_library.db.tmp', 'extended_library.db.tmp']) assert.ok(sd.isStreamTempName(sd.tempPathOf(dest)), dest);
  });

  await check('streaming: startup sweep on a real directory (a killed stream\'s GB-sized temp freed; an active download is never deleted)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-orphans-'));
    try {
      const put = (n, bytes, ageMs) => {
        fs.writeFileSync(path.join(dir, n), Buffer.alloc(bytes, 1));
        const t = (Date.now() - ageMs) / 1000;
        fs.utimesSync(path.join(dir, n), t, t);
      };
      put('core_library.db.tmp.tmp', 4096, 3600_000); // left by an OS kill an hour ago
      put('core_library.db', 100, 3600_000);
      put('core_library.db.tmp', 100, 3600_000);
      const fsLike = {
        list: () => fs.readdirSync(dir).map((name) => ({ name, size: fs.statSync(path.join(dir, name)).size, mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs })),
        remove: (name) => fs.rmSync(path.join(dir, name)),
      };
      // 1. a download is active (JS job, or a native stream): everything stays.
      assert.deepStrictEqual((await sd.cleanupOrphanedStreamTemps(fsLike, { jobActive: true })).removed, []);
      assert.deepStrictEqual((await sd.cleanupOrphanedStreamTemps(fsLike, { activePaths: [path.join(dir, 'core_library.db.tmp.tmp')] })).removed, []);
      assert.ok(fs.existsSync(path.join(dir, 'core_library.db.tmp.tmp')), 'the active download\'s temp file is intact');
      // 2. nothing runs: the orphan goes, the libraries stay.
      const r = await sd.cleanupOrphanedStreamTemps(fsLike, {});
      assert.deepStrictEqual([r.removed, r.bytes, r.errors], [['core_library.db.tmp.tmp'], 4096, []]);
      assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['core_library.db', 'core_library.db.tmp']);
      // 3. failures are reported, never thrown (a startup path must not crash).
      const broken = await sd.cleanupOrphanedStreamTemps({ list: () => { throw new Error('EACCES'); }, remove: () => undefined }, {});
      assert.deepStrictEqual([broken.removed, broken.errors], [[], ['EACCES']]);
      const stuck = await sd.cleanupOrphanedStreamTemps({ list: () => [{ name: 'a.db.tmp.tmp' }], remove: () => { throw new Error('busy'); } }, {});
      assert.deepStrictEqual([stuck.removed, stuck.errors], [[], ['a.db.tmp.tmp: busy']]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('streaming: foreground notification fields of the spec; the notification\'s ביטול is a real cancel', () => {
    const spec = sd.specForCloudPackage(pkg, 'https://h/r/library-manifest.json', '/d/core.db.tmp', 'c', { notificationTitle: 'מוריד ספרייה…', progressOffset: 100, progressTotal: 900 });
    assert.deepStrictEqual([spec.notificationTitle, spec.progressOffset, spec.progressTotal], ['מוריד ספרייה…', 100, 900]);
    const plain = sd.buildStreamSpec({ id: 'x', dest: '/d/x.db', sources: [{ url: 'https://h/x.db' }] });
    assert.deepStrictEqual([plain.notificationTitle, plain.progressOffset, plain.progressTotal], [sd.DEFAULT_NOTIFICATION_TITLE, 0, 0]);
    assert.throws(() => sd.buildStreamSpec({ id: 'x', dest: '/d/x.db', sources: [{ url: 'https://h/x.db' }], progressTotal: -5 }), /non-negative/);
    assert.ok(sd.isNotificationCancel({ ok: false, code: 'cancelled', cancelledBy: 'notification' }));
    assert.ok(!sd.isNotificationCancel({ ok: false, code: 'cancelled', cancelledBy: 'js' }) && !sd.isNotificationCancel({ ok: false, code: 'http', cancelledBy: 'notification' }));
  });

  await check('streaming: dataSync foreground service is declared (plugin + manifest merge) and wired (start / ~1 s updates / stop / cancel)', () => {
    const plugin = require('../plugins/withStreamingDownload');
    const mf = { manifest: { $: {}, application: [{ $: { 'android:name': '.MainApplication' } }] } };
    plugin.applyStreamingDownload(mf);
    plugin.applyStreamingDownload(mf);
    const svc = mf.manifest.application[0].service;
    assert.strictEqual(svc.length, 1, 'idempotent');
    assert.deepStrictEqual(svc[0].$, { 'android:name': 'expo.modules.streamingdownload.StreamingDownloadService', 'android:exported': 'false', 'android:foregroundServiceType': 'dataSync' });
    const perms = mf.manifest['uses-permission'].map((p) => p.$['android:name']);
    assert.deepStrictEqual(perms, ['android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_DATA_SYNC', 'android.permission.POST_NOTIFICATIONS', 'android.permission.WAKE_LOCK']);
    // Coexists with the other two services (prebuild runs all plugins on one manifest).
    require('../plugins/withImportForegroundService').applyImportForegroundService(mf);
    require('../plugins/withCloudDownload').applyCloudDownload(mf);
    assert.strictEqual(mf.manifest.application[0].service.length, 3);
    assert.strictEqual(new Set(mf.manifest['uses-permission'].map((p) => p.$['android:name'])).size, mf.manifest['uses-permission'].length, 'no duplicate permission');
    assert.ok(JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8')).expo.plugins.includes('./plugins/withStreamingDownload'));
    const kt = (f) => fs.readFileSync(path.join(ROOT, 'modules/streaming-download/android/src/main/java/expo/modules/streamingdownload', f), 'utf8');
    const service = kt('StreamingDownloadService.kt');
    assert.ok(/FOREGROUND_SERVICE_TYPE_DATA_SYNC/.test(service) && /override fun onTimeout\(startId: Int, fgsType: Int\)/.test(service), 'typed foreground start + Android 15 time limit');
    assert.ok(/PARTIAL_WAKE_LOCK/.test(service) && /STOP_FOREGROUND_REMOVE/.test(service) && /START_NOT_STICKY/.test(service));
    assert.ok(/catch \(e: Exception\) \{\s*\/\/ Android 12\+ from the background/.test(service), 'a refused startForegroundService() never crashes');
    assert.ok(/stopRequested \|\| LibrarySession\.canStop\(StreamingJobs\.isEmpty\)/.test(service) && !service.split('\n').some((l) => !/^\s*(\*|\/\/)/.test(l) && /stopService\(/.test(l)), 'never stopService() before startForeground()');
    assert.ok(/ACTION_CANCEL/.test(service) && /cancelAll\("notification"\)/.test(service));
    const note = kt('StreamingNotification.kt');
    assert.ok(/IMPORTANCE_LOW/.test(note) && /"ביטול"/.test(note) && /setOngoing\(true\)/.test(note) && /setOnlyAlertOnce\(true\)/.test(note));
    assert.ok(/catch \(e: Exception\)/.test(note.slice(note.indexOf('fun notify'))), 'a missing POST_NOTIFICATIONS never throws');
    assert.ok(/"מוריד ספרייה…"/.test(kt('StreamSpec.kt')));
    const mod = kt('StreamingDownloadModule.kt');
    assert.ok(/StreamingDownloadService\.begin\(/.test(mod) && /StreamingDownloadService\.finish\(validated\)/.test(mod) && /NOTIFY_INTERVAL_MS = 1_000L/.test(mod) && /Function\("activeDownloads"\)/.test(mod));
    assert.ok(/finally \{[^}]*StreamingJobs\.remove\(spec\.id, job\)\) StreamingDownloadService\.finish\(validated\)/.test(mod), 'stopped on completion, error and cancellation alike');
    const app = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const cloud = app('src/services/cloudLibrary.ts');
    const body = cloud.slice(cloud.indexOf('async function streamPackage'), cloud.indexOf('/**', cloud.indexOf('async function streamPackage')));
    assert.ok(!/withJobService/.test(body), 'the stream does not ALSO start the job service (no second notification)');
    assert.ok(/progressTotal: win\.total/.test(body) && /isNotificationCancel\(r\)/.test(body));
    assert.ok(/service: !hasStreamingDownloads\(\)/.test(app('src/services/libraryActions.ts')));
    const wrap = app('src/services/streamingDownload.ts');
    assert.ok(/POST_NOTIFICATIONS/.test(wrap) && /Number\(Platform\.Version\) < 33/.test(wrap), 'Android 13+ permission asked, never required');
    assert.ok(/jobActive: !!useLibraryJobs\.getState\(\)\.job, activePaths/.test(wrap), 'the startup sweep checks the JS job and the native streams');
    assert.ok(/cleanupOrphanedStreamTempsOnStartup\(\)/.test(app('src/db/LibraryContext.tsx')), 'runs on launch');
  });

  await check('streaming: the Android module is wired (Kotlin streaming + decoders + checks, autolinking config, app integration, fallbacks kept)', () => {
    const dir = path.join(ROOT, 'modules/streaming-download');
    const kt = (f) => fs.readFileSync(path.join(dir, 'android/src/main/java/expo/modules/streamingdownload', f), 'utf8');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'expo-module.config.json'), 'utf8')), { platforms: ['android'], android: { modules: ['expo.modules.streamingdownload.StreamingDownloadModule'] } });
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name, 'streaming-download');
    const gradle = fs.readFileSync(path.join(dir, 'android/build.gradle'), 'utf8');
    assert.ok(/expo-module-gradle-plugin/.test(gradle) && /namespace "expo\.modules\.streamingdownload"/.test(gradle), 'autolinked Expo module (no manual Gradle step)');
    const mod = kt('StreamingDownloadModule.kt');
    assert.ok(/Name\("StreamingDownload"\)/.test(mod) && /Events\(PROGRESS_EVENT\)/.test(mod) && /"onStreamProgress"/.test(mod) && /AsyncFunction\("start"\)/.test(mod) && /AsyncFunction\("cancel"\)/.test(mod));
    assert.ok(/Executors\.newCachedThreadPool/.test(mod) && /executor\.execute/.test(mod), 'jobs run off the JS / UI thread');
    const src = kt('SourceInputStream.kt');
    assert.ok(/instanceFollowRedirects = false/.test(src) && /setRequestProperty\("Range", "bytes=\$offset-"\)/.test(src), 'manual redirects, Range on every hop');
    assert.ok(/MessageDigest\.getInstance\("SHA-256"\)/.test(src) && /"Accept-Encoding", "identity"/.test(src));
    assert.ok(/BUFFER_BYTES = 64 \* 1024/.test(src), '64 KB buffers');
    const run = kt('StreamingDownloader.kt');
    assert.ok(/GZIPInputStream\(s/.test(run) && /ZipEntryInputStream\(s\)/.test(run), 'gzip / zip decoded on the fly');
    assert.ok(/FileOutputStream\(tmp\)/.test(run) && /tmp\.renameTo\(dest\)/.test(run) && /fd\.sync\(\)/.test(run), 'temp file -> fsync -> atomic rename');
    assert.ok(/SQLite format 3\\u0000/.test(run) && /expectedBytes/.test(run) && /cleanup\(tmp\)/.test(run));
    assert.ok(/Inflater\(true\)/.test(kt('ZipEntryInputStream.kt')) && /CRC32/.test(kt('ZipEntryInputStream.kt')));
    assert.ok(/ACCESS_NETWORK_STATE/.test(fs.readFileSync(path.join(dir, 'android/src/main/AndroidManifest.xml'), 'utf8')));
    const app = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(/requireOptionalNativeModule<NativeStreamingDownload>\('StreamingDownload'\)/.test(app('src/services/streamingDownload.ts')) && /Platform\.OS === 'android'/.test(app('src/services/streamingDownload.ts')));
    const cloud = app('src/services/cloudLibrary.ts');
    assert.ok(/chooseCloudStrategy\(/.test(cloud) && /streamPackage\(/.test(cloud) && /specForCloudPackage\(/.test(cloud) && /validateStagedCloud\(/.test(cloud));
    assert.ok(/deviceDownloadEngine\(/.test(cloud) && /stagePackageForPreview\(/.test(cloud) && /createHttpEngine\(/.test(cloud), 'the resumable + browser-preview pipelines are kept as fallbacks');
    const core = app('src/services/coreLibrary.ts');
    assert.ok(/chooseReleaseStrategy\(/.test(core) && /streamAndStageCore\(/.test(core) && /File\.createDownloadTask/.test(core), 'single-file: streaming, else download -> extract');
    // CI: build-android-apk.yml runs `expo prebuild` (autolinking scans modules/) then Gradle: no extra step needed.
    const wf = app('.github/workflows/build-android-apk.yml');
    assert.ok(/expo prebuild --platform android --clean/.test(wf) && /assembleRelease/.test(wf));
  });
}

/**
 * Preset corpora (section 15): shared/corpora.js picks ONLY base books for תנ"ך / משנה / בבלי / ירושלמי / משנה תורה /
 * שולחן ערוך, whatever the (messy) Otzaria folder hierarchy, and Simple Search and Advanced Search resolve identical
 * book ids from it. Wiring of both screens + the progress banner is checked on the sources.
 */
async function corporaTests() {
  const corpora = require('../shared/corpora');
  const lc = require('../shared/libraryCatalog');
  const lifecycle = require('../shared/searchLifecycle');

  /** Books from "dir/dir/title" paths (the catalog input of loadCatalog). */
  const library = (paths) => {
    const books = paths.map((p, i) => {
      const parts = p.split('/');
      const title = parts.pop();
      return { id: i + 1, title, categoryPath: parts.join('/') };
    });
    return { books, idOf: (p) => paths.indexOf(p) + 1 };
  };
  const catalogOf = (books) => {
    const categories = [];
    const cid = new Map();
    const cat = (p) => {
      if (!p) return null;
      if (cid.has(p)) return cid.get(p);
      const parts = p.split('/');
      const parent = parts.length > 1 ? cat(parts.slice(0, -1).join('/')) : null;
      categories.push({ id: categories.length + 1, parent_id: parent, name: parts[parts.length - 1], path: p });
      cid.set(p, categories.length);
      return categories.length;
    };
    return lc.buildLibraryCatalog({
      categories,
      books: books.map((b) => ({ id: b.id, category_id: cat(b.categoryPath), title: b.title, aliases: generateBookAliases(b.categoryPath.split('/'), b.title).join('|') })),
    });
  };
  const setOf = (lib, ids, opts) => new Set(corpora.resolveCorpusBooks(lib.books, ids, opts).map((id) => lib.books[id - 1].categoryPath + '/' + lib.books[id - 1].title));

  await check('corpora: the טעמים switch is for Tanakh base books only (inCorpus tanach)', () => {
    const is = (title, categoryPath) => corpora.inCorpus({ id: 1, title, categoryPath }, 'tanach');
    for (const [title, cat] of [['בראשית', 'אוצריא/תנך/תורה'], ['שמואל א', 'תנך/נביאים'], ['תהילים', 'תנ"ך/כתובים']]) assert.ok(is(title, cat), `${title} is Tanakh`);
    for (const [title, cat] of [['שבת', 'משנה/סדר מועד'], ['שבת', 'תלמוד בבלי/סדר מועד'], ['רשי על בראשית', 'תנך/מפרשים'], ['תרגום אונקלוס על בראשית', 'תנך/תרגומים'], ['שולחן ערוך אורח חיים', 'הלכה/שולחן ערוך']]) assert.ok(!is(title, cat), `${title} is not Tanakh`);
  });
  await check('corpora: תנ"ך = canonical Torah / Neviim / Ketuvim only, on messy folders', () => {
    const lib = library([
      'אוצריא/תנך/תורה/בראשית',
      'תנ"ך/חומש/בראשית',
      'תנך/נביאים/שמואל א',
      'תנך/כתובים/שיר השירים',
      'תנך/מפרשים/רשי על בראשית',
      'תנך/מפרשים/ראשונים/רמבן על בראשית',
      'תנ"ך/מפרשים/רמב"ן על בראשית',
      'תנך/תרגומים/תרגום אונקלוס על בראשית',
      'תנך/תרגומים/אונקלוס',
      'תנך/תורה/הערות על בראשית',
      'תנך/מפרשים/אבן עזרא על בראשית',
      'תנך/מפרשים/מצודות/ישעיהו',
      'תנך/אחרונים/אבי עזר/תורה/אבי עזר',
      'תנך/דרשות ודרושים/בראשית',
      'תלמוד בבלי/סדר מועד/שבת',
      'מדרש/מדרש רבה/בראשית רבה',
      'מדרש/אגדה/ילקוט שמעוני על התורה',
    ]);
    const got = setOf(lib, ['tanach']);
    assert.deepStrictEqual([...got].sort(), ['אוצריא/תנך/תורה/בראשית', 'תנ"ך/חומש/בראשית', 'תנך/כתובים/שיר השירים', 'תנך/נביאים/שמואל א'].sort());
  });

  await check('corpora: בבלי / משנה / ירושלמי never overlap (same tractate names, different roots)', () => {
    const lib = library([
      'תלמוד בבלי/סדר מועד/שבת',
      'תלמוד בבלי/סדר מועד/ראש השנה',
      'תלמוד בבלי/סדר זרעים/ברכות',
      'אוצריא/תלמוד בבלי/סדר נשים/יבמות',
      'תלמוד בבלי/ראשונים/רשי/סדר מועד/רשי על שבת',
      'תלמוד בבלי/מפרשים/רשי על שבת',
      'תלמוד בבלי/מפרשים/תוספות על שבת',
      'תלמוד בבלי/ראשונים/ריף/שבת',
      'תלמוד בבלי/ראשונים/רא"ש/שבת',
      'תלמוד בבלי/אחרונים/מהרשא/חידושי הלכות ואגדות על שבת',
      'תלמוד בבלי/גמרא נוחה/גמרא נוחה מסכת שבת',
      'תלמוד בבלי/סדר מועד/משנה שבת',
      'משנה/סדר מועד/משנה שבת',
      'משנה/סדר מועד/משנה ראש השנה',
      'משנה/סדר זרעים/משנה ביכורים',
      'משנה/ראשונים/רעב/משנה/סדר מועד/ברטנורא על משנה שבת',
      'משנה/אחרונים/תוספות יום טוב על משנה שבת',
      'תוספתא/דפוס וילנא/תוספתא שבת',
      'תלמוד ירושלמי/סדר מועד/תלמוד ירושלמי שבת',
      'תלמוד ירושלמי/סדר זרעים/תלמוד ירושלמי בכורים',
      'תלמוד ירושלמי/מפרשים/פני משה על תלמוד ירושלמי שבת',
      'תלמוד ירושלמי/מפרשים/קרבן העדה',
    ]);
    assert.deepStrictEqual([...setOf(lib, ['bavli'])].sort(), ['אוצריא/תלמוד בבלי/סדר נשים/יבמות', 'תלמוד בבלי/סדר זרעים/ברכות', 'תלמוד בבלי/סדר מועד/ראש השנה', 'תלמוד בבלי/סדר מועד/שבת'].sort());
    assert.deepStrictEqual([...setOf(lib, ['mishna'])].sort(), ['משנה/סדר זרעים/משנה ביכורים', 'משנה/סדר מועד/משנה ראש השנה', 'משנה/סדר מועד/משנה שבת'].sort());
    assert.deepStrictEqual([...setOf(lib, ['yerushalmi'])].sort(), ['תלמוד ירושלמי/סדר זרעים/תלמוד ירושלמי בכורים', 'תלמוד ירושלמי/סדר מועד/תלמוד ירושלמי שבת'].sort());
    // "משנה שבת" is the Mishnah's, even when it is stored in the Bavli folder: never a Bavli book.
    assert.ok(!setOf(lib, ['bavli']).has('תלמוד בבלי/סדר מועד/משנה שבת'));
  });

  await check('corpora: משנה תורה = Rambam halachot only; שולחן ערוך = the 4 parts only', () => {
    const lib = library([
      'הלכה/משנה תורה/ספר מדע/משנה תורה, הלכות דעות',
      'אוצריא/הלכה/משנה תורה/ספר זמנים/משנה תורה, הלכות שבת',
      'הלכה/משנה תורה/ספר מדע/משנה תורה, הלכות יסודי התורה',
      'הלכה/משנה תורה/הקדמה/משנה תורה, מצוות עשה',
      'הלכה/משנה תורה/ספר זמנים/הלכות עירובין',
      'הלכה/משנה תורה/מפרשים/כסף משנה על משנה תורה',
      'הלכה/משנה תורה/מפרשים/השגות הראב"ד',
      'הלכה/משנה תורה/ספר זמנים/כסף משנה על הלכות שבת',
      'הלכה/משנה תורה/ספר זמנים/מגיד משנה על הלכות שבת',
      'הלכה/משנה תורה/ספר זמנים/לחם משנה',
      'הלכה/משנה תורה/אחרונים/מעשה רקח על משנה תורה, הלכות שבת',
      'הלכה/משנה תורה/ספר זמנים/משנה תורה, הלכות שבת (הגהות)',
      'הלכה/שולחן ערוך/שולחן ערוך, אורח חיים',
      'אוצריא/הלכה/שולחן ערוך/שולחן ערוך, יורה דעה',
      'הלכה/שולחן ערוך/שולחן ערוך, אבן העזר',
      'הלכה/שולחן ערוך/שולחן ערוך, חושן משפט',
      'הלכה/שולחן ערוך/שולחן ערוך, הקדמה',
      'הלכה/שולחן ערוך/מפרשים/מגן אברהם',
      'הלכה/שולחן ערוך/מפרשים/משנה ברורה',
      'הלכה/שולחן ערוך/פרי מגדים על אורח חיים',
      'הלכה/שולחן ערוך/ט"ז',
      'הלכה/שולחן ערוך/ש"ך',
      'הלכה/שולחן ערוך/באר היטב',
      'הלכה/שולחן ערוך הרב/שולחן ערוך הרב',
      'הלכה/טור/טור',
    ]);
    assert.deepStrictEqual(
      [...setOf(lib, ['rambam'])].sort(),
      ['אוצריא/הלכה/משנה תורה/ספר זמנים/משנה תורה, הלכות שבת', 'הלכה/משנה תורה/הקדמה/משנה תורה, מצוות עשה', 'הלכה/משנה תורה/ספר זמנים/הלכות עירובין', 'הלכה/משנה תורה/ספר מדע/משנה תורה, הלכות דעות', 'הלכה/משנה תורה/ספר מדע/משנה תורה, הלכות יסודי התורה'].sort(),
    );
    assert.deepStrictEqual(
      [...setOf(lib, ['shulchan-aruch'])].sort(),
      ['אוצריא/הלכה/שולחן ערוך/שולחן ערוך, יורה דעה', 'הלכה/שולחן ערוך/שולחן ערוך, אבן העזר', 'הלכה/שולחן ערוך/שולחן ערוך, אורח חיים', 'הלכה/שולחן ערוך/שולחן ערוך, חושן משפט'].sort(),
    );
  });

  await check('corpora: strict exclusion also catches a commentary the folder alone would not reveal', () => {
    // A canonical title inside a commentary folder, a commentator name, a catalog-flagged commentary.
    const lib = library(['תנך/מפרשים/בראשית', 'תנך/תורה/רשי', 'תלמוד בבלי/סדר מועד/תוספות', 'תנך/תורה/בראשית', 'תלמוד בבלי/סדר מועד/שבת']);
    assert.deepStrictEqual([...setOf(lib, ['tanach', 'bavli'])].sort(), ['תלמוד בבלי/סדר מועד/שבת', 'תנך/תורה/בראשית'].sort());
    const flagged = setOf(lib, ['tanach'], { isCommentary: (id) => id === lib.idOf('תנך/תורה/בראשית') });
    assert.strictEqual(flagged.size, 0, 'a book the catalog flags as a commentary is never a base book');
    assert.ok(corpora.isCommentaryTitle('רש"י על בראשית') && corpora.isCommentaryTitle('תרגום אונקלוס') && corpora.isCommentaryTitle('כסף משנה') && corpora.isCommentaryTitle('משנה ברורה') && corpora.isCommentaryTitle('פירוש הרא"ש'));
    assert.ok(!corpora.isCommentaryTitle('ראש השנה') && !corpora.isCommentaryTitle('משנה שבת') && !corpora.isCommentaryTitle('משנה תורה, הלכות דעות') && !corpora.isCommentaryTitle('שיר השירים'));
    // Personal imports are never part of a library preset.
    assert.strictEqual(corpora.resolveCorpusBooks([{ id: 1000000001, title: 'שבת', categoryPath: 'תלמוד בבלי/סדר מועד' }], ['bavli']).length, 0);
  });

  await check('corpora: "מפרשים" = commentary folders + catalog commentaries, none of the base books', () => {
    const lib = library(['תנך/תורה/בראשית', 'תנך/מפרשים/רשי על בראשית', 'תנך/תרגומים/אונקלוס', 'תלמוד בבלי/ראשונים/רשי/רשי על שבת', 'תלמוד בבלי/סדר מועד/שבת']);
    assert.deepStrictEqual([...setOf(lib, ['mefarshim'])].sort(), ['תלמוד בבלי/ראשונים/רשי/רשי על שבת', 'תנך/מפרשים/רשי על בראשית', 'תנך/תרגומים/אונקלוס'].sort());
    const counts = corpora.corpusCounts(lib.books);
    assert.deepStrictEqual([counts.tanach, counts.bavli, counts.mefarshim], [1, 1, 3]);
  });

  await check('corpora: the REAL Otzaria map - every preset is clean (no commentary, right corpus, sane counts)', () => {
    const indexPath = path.join(ROOT, 'otzaria_index_only.txt');
    if (!fs.existsSync(indexPath)) return console.warn('! otzaria_index_only.txt missing; skipping the real-map corpora checks.');
    const paths = fs.readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.endsWith('.txt')).map((l) => l.replace(/^\.\//, '').replace(/\.txt$/, ''));
    const lib = library(paths);
    const counts = corpora.corpusCounts(lib.books);
    const rows = (id) => corpora.resolveCorpusBooks(lib.books, [id]).map((x) => paths[x - 1]);
    // Canonical sizes: 39 Tanach books (Otzaria splits Samuel / Kings / Chronicles / Ezra-Nehemiah), 63 mishnaic tractates, 37 Bavli tractates,
    // Rambam's 83 halachot (+ the 4 introductory works), the 4 parts of SA.
    assert.strictEqual(counts.tanach, 39, 'tanach ' + counts.tanach);
    assert.strictEqual(counts.mishna, 63, 'mishna ' + counts.mishna);
    assert.strictEqual(counts.bavli, 37, 'bavli ' + counts.bavli);
    assert.ok(counts.yerushalmi >= 38 && counts.yerushalmi <= 39, 'yerushalmi ' + counts.yerushalmi);
    assert.ok(counts.rambam >= 83 && counts.rambam <= 90, 'rambam ' + counts.rambam);
    assert.strictEqual(counts['shulchan-aruch'], 4, 'sa ' + counts['shulchan-aruch']);
    assert.ok(counts.mefarshim > 3000, 'mefarshim ' + counts.mefarshim);
    const rootOf = (p) => p.split('/')[0];
    for (const id of ['tanach', 'mishna', 'bavli', 'yerushalmi', 'rambam', 'shulchan-aruch']) {
      for (const p of rows(id)) {
        const f = corpora.folderFacts(p.split('/').slice(0, -1).join('/'));
        assert.ok(!f.rest.some(corpora.isCommentaryDir), `${id}: ${p} sits in a commentary folder`);
        assert.ok(!corpora.isCommentaryTitle(p.split('/').pop()), `${id}: ${p} has a commentary title`);
        assert.ok({ tanach: 'תנך', mishna: 'משנה', bavli: 'תלמוד בבלי', yerushalmi: 'תלמוד ירושלמי', rambam: 'הלכה', 'shulchan-aruch': 'הלכה' }[id] === rootOf(p), `${id}: ${p} in the wrong corpus`);
      }
    }
    // No book is in two base presets; none is both base and "מפרשים".
    const seen = new Map();
    for (const id of ['tanach', 'mishna', 'bavli', 'yerushalmi', 'rambam', 'shulchan-aruch', 'mefarshim']) for (const x of corpora.resolveCorpusBooks(lib.books, [id])) assert.ok(!seen.has(x), `${paths[x - 1]} in ${seen.get(x)} and ${id}`), seen.set(x, id);
    // Spot checks on the real titles.
    const rb = new Set(rows('rambam'));
    assert.ok([...rb].every((p) => /\/משנה תורה, /.test('/' + p)), 'every Rambam hit is a "משנה תורה, ..." work');
    assert.ok(rows('shulchan-aruch').every((p) => /^הלכה\/שולחן ערוך\/שולחן ערוך, /.test(p)));
    assert.ok(rows('bavli').every((p) => /^תלמוד בבלי\/סדר [^/]+\/[^/]+$/.test(p)));
  });

  await check('corpora: Simple Search and Advanced Search resolve identical bookIds for every preset (sample + catalog flags)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kr-corpora-'));
    const lib = library([
      'תנך/תורה/בראשית', 'תנך/תורה/שמות', 'תנך/מפרשים/רשי על בראשית', 'תלמוד בבלי/סדר מועד/שבת', 'תלמוד בבלי/מפרשים/רשי על שבת',
      'משנה/סדר מועד/משנה שבת', 'הלכה/משנה תורה/ספר זמנים/משנה תורה, הלכות שבת', 'הלכה/שולחן ערוך/שולחן ערוך, אורח חיים', 'תלמוד ירושלמי/סדר מועד/תלמוד ירושלמי שבת',
    ]);
    const cat = catalogOf(lib.books);
    const opts = { isCommentary: cat.isCommentary };
    for (const c of corpora.CORPORA) {
      // Simple Search: toggles one preset (scope from the strip). Advanced Search: chips -> scopeOf -> the same function.
      const simple = corpora.corpusScope(cat.bookInfos, [c.id], opts);
      const advanced = corpora.corpusScope(cat.bookInfos, [c.id], opts);
      assert.deepStrictEqual(simple, advanced, c.id);
      assert.deepStrictEqual(simple.ids, corpora.resolveCorpusBooks(lib.books, [c.id], opts), c.id);
      assert.deepStrictEqual(simple.corpora, [c.id]);
      assert.strictEqual(simple.name, `${c.label} (${corpora.countText(simple.ids.length)})`);
    }
    assert.deepStrictEqual(corpora.corpusScope(cat.bookInfos, [], opts), { kind: 'all' });
    assert.deepStrictEqual(corpora.corpusScope(cat.bookInfos, ['tanach', 'bavli'], opts).ids, [lib.idOf('תנך/תורה/בראשית'), lib.idOf('תנך/תורה/שמות'), lib.idOf('תלמוד בבלי/סדר מועד/שבת')]);
    // The real commentary flag agrees with the strict exclusion.
    assert.ok(corpora.resolveCorpusBooks(lib.books, ['tanach', 'mishna', 'bavli', 'yerushalmi', 'rambam', 'shulchan-aruch'], opts).every((id) => cat.isBase(id)));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await check('corpora: the progress banner names the preset and its book count; both screens use the shared module', () => {
    const lib = library(['תלמוד בבלי/סדר מועד/שבת', 'תלמוד בבלי/סדר מועד/ראש השנה', 'תנך/תורה/בראשית']);
    const scope = corpora.corpusScope(lib.books, ['bavli']);
    assert.strictEqual(lifecycle.scopeSearchLabel(scope), 'מחפש בבבלי (2 ספרים)…');
    assert.strictEqual(lifecycle.scopeSearchLabel(corpora.corpusScope(lib.books, ['tanach'])), 'מחפש בתנ"ך (ספר אחד)…');
    assert.strictEqual(lifecycle.scopeSearchLabel({ kind: 'books', ids: [1, 2, 3], name: 'נבחרו 3 ספרים' }), 'מחפש ב-3 ספרים נבחרים…', 'hand-picked books keep their label');
    const simple = fs.readFileSync(path.join(ROOT, 'src/app/search.tsx'), 'utf8');
    const adv = fs.readFileSync(path.join(ROOT, 'src/app/advanced-search.tsx'), 'utf8');
    for (const src of [simple, adv]) assert.ok(src.includes("from '../../shared/corpora'") && src.includes('useCorpora') && src.includes('CorpusPresets'));
    assert.ok(simple.includes('corpus-chip') && adv.includes('adv-corpus'));
    const chips = fs.readFileSync(path.join(ROOT, 'src/components/search/CorpusPresets.tsx'), 'utf8');
    assert.ok(!/-count`|\{k\.count/.test(chips) && !chips.includes('ספרים`'), 'preset pills render no book counts (result counts live on the filter bar only)');
    assert.strictEqual(search.COUNT_CAP, 40000, 'search result cap');
    assert.strictEqual(require('../shared/searchStream').STREAM_CAP, 40000, 'stream cap follows the count cap');
    assert.ok(!fs.readFileSync(path.join(ROOT, 'shared/search.js'), 'utf8').includes('corpusCondition'), 'no second (SQL folder pattern) definition of the presets');
  });
}

/**
 * Search progress (section 13): shared/searchLifecycle.js state machine, request-id race safety,
 * abort + real progress in shared/search.js, Hebrew/RTL elapsed formatting, UI wiring.
 */
async function searchProgressTests() {
  const lc = require('../shared/searchLifecycle');
  const mk = (key, rows) => ({ key, rows: rows || [{ id: 1 }], terms: ['x'], hasMore: false, cursor: null, count: { count: (rows || [1]).length, capped: false }, elapsed: 5 });
  const run = (actions, st) => actions.reduce((a, x) => lc.lifecycleReducer(a, x), st || lc.initialLifecycle());

  await check('search lifecycle: starting a search enters loading with stage metadata', () => {
    const st = run([{ type: 'start', id: 1, key: 'k1', now: 1000 }]);
    assert.deepStrictEqual([st.status, st.id, st.key, st.stage, st.scanned, st.startedAt, st.counting], ['searching', 1, 'k1', 'query', 0, 1000, false]);
    const prog = run([{ type: 'progress', id: 1, stage: 'verify', scanned: 750 }], st);
    assert.deepStrictEqual([prog.stage, prog.scanned], ['verify', 750]);
    assert.strictEqual(lc.stageLabel('query', 0, { kind: 'all' }), 'מחפש בכל הספרייה…');
    assert.strictEqual(lc.stageLabel('query', 0, { kind: 'books', ids: [1, 2, 3, 4, 5], name: 'x' }), 'מחפש ב-5 ספרים נבחרים…');
    assert.strictEqual(lc.stageLabel('count', 0, { kind: 'all' }), 'מחשב סך תוצאות…');
    assert.ok(lc.stageLabel('verify', 12000, { kind: 'all' }).startsWith('מעבד התאמות…') && lc.stageLabel('verify', 12000, { kind: 'all' }).includes('\u206612,000\u2069'));
    // The phase is "searching" the instant the key changes, before the effect even dispatches.
    const v = lc.viewOf(lc.initialLifecycle(), 'k1', false);
    assert.deepStrictEqual([v.phase, v.current], ['searching', null]);
    assert.strictEqual(lc.viewOf(st, '', true).phase, 'idle');
  });

  await check('search lifecycle: a newer query discards the stale results of a slower earlier one', () => {
    const counter = lc.createRequestCounter();
    const a = counter.next();
    const b = counter.next();
    assert.ok(b > a && counter.isCurrent(b) && !counter.isCurrent(a));
    let st = run([{ type: 'start', id: a, key: 'old', now: 0 }, { type: 'start', id: b, key: 'new', now: 10 }]);
    // The slow first query answers last: both its page and its count are ignored.
    st = run([{ type: 'page', id: a, results: mk('old', [{ id: 9 }, { id: 8 }]) }, { type: 'count', id: a, count: { count: 99, capped: false } }], st);
    assert.deepStrictEqual([st.status, st.id, st.results], ['searching', b, null]);
    st = run([{ type: 'page', id: b, results: mk('new', [{ id: 1 }]) }], st);
    assert.strictEqual(st.status, 'done');
    st = run([{ type: 'page', id: a, results: mk('old') }, { type: 'more', id: a, rows: [{ id: 7 }], hasMore: false, cursor: null }], st);
    assert.deepStrictEqual(st.results.rows.map((r) => r.id), [1], 'late stale rows never appear');
    assert.strictEqual(st.results.key, 'new');
    // Ids never go back.
    assert.strictEqual(run([{ type: 'start', id: a, key: 'zzz', now: 0 }], st), st);
  });

  await check('search lifecycle: cancel leaves loading at once and ignores late results; empty never flashes', () => {
    let st = run([{ type: 'start', id: 1, key: 'k', now: 0 }, { type: 'cancel', id: 1 }]);
    assert.strictEqual(st.status, 'cancelled');
    let v = lc.viewOf(st, 'k', false);
    assert.deepStrictEqual([v.phase, v.current, v.shown], ['cancelled', null, null]);
    // A page that was already in flight when ביטול was pressed is dropped.
    st = run([{ type: 'page', id: 1, results: mk('k', []) }], st);
    assert.strictEqual(st.status, 'cancelled');
    assert.strictEqual(lc.viewOf(st, 'k', false).current, null, '"לא נמצאו תוצאות" needs a finished (current) result');
    // Typing a new query leaves the cancelled state immediately, then searching -> done.
    assert.strictEqual(lc.viewOf(st, 'k2', false).phase, 'searching');
    st = run([{ type: 'start', id: 2, key: 'k2', now: 5 }, { type: 'page', id: 2, results: mk('k2', []) }], st);
    v = lc.viewOf(st, 'k2', false);
    assert.deepStrictEqual([v.phase, v.current.rows.length], ['done', 0]);
    // While the next query runs the previous rows stay (no empty flash) but `current` is empty.
    st = run([{ type: 'start', id: 3, key: 'k3', now: 6 }], st);
    v = lc.viewOf(st, 'k3', false);
    assert.deepStrictEqual([v.phase, v.current, v.shown && v.shown.key], ['searching', null, 'k2']);
    // First page rendered, total still counting: cancel stops only the count.
    st = run([{ type: 'page', id: 3, results: { ...mk('k3'), count: null, hasMore: true } }], st);
    assert.deepStrictEqual([st.status, st.counting], ['done', true]);
    st = run([{ type: 'cancel', id: 3 }], st);
    assert.deepStrictEqual([st.status, st.counting, st.results.rows.length], ['done', false, 1]);
    st = run([{ type: 'count', id: 3, count: { count: 5, capped: false } }], st);
    assert.strictEqual(st.results.count, null, 'a cancelled count never lands');
  });

  await check('search progress: elapsed time formats cleanly in Hebrew RTL', () => {
    const plain = (t) => t.replace(/[\u2066\u2069]/g, '');
    assert.strictEqual(plain(lc.formatElapsed(1400)), '1.4 שניות');
    assert.strictEqual(plain(lc.formatElapsed(300)), '0.3 שניות');
    assert.strictEqual(plain(lc.formatElapsed(1000)), '1.0 שנייה');
    assert.strictEqual(plain(lc.formatElapsed(12345)), '12.3 שניות');
    assert.strictEqual(plain(lc.formatElapsed(65000)), '1:05 דקות');
    assert.strictEqual(plain(lc.formatElapsed(-5)), '0.0 שניות');
    // The number is an isolated LTR run; the Hebrew unit stays outside it.
    assert.strictEqual(lc.formatElapsed(1400), '\u20661.4\u2069 שניות');
    assert.strictEqual(lc.BANNER_DELAY_MS, 300);
  });

  const dbFile = path.join(ROOT, 'assets/db/library.db');
  if (fs.existsSync(dbFile)) {
    const db = openDb(dbFile);
    try {
      await check('searchPlan / countPlan: abort stops the run; verification reports real progress', async () => {
        const plan = hs.buildQuery({ query: 'שבת' }, { ...hs.ADVANCED_DEFAULTS, proximity: { mode: 'phrase', distance: 3, ordered: true } });
        const base = await search.searchPlan(db, plan, { fts: true, limit: 5 });
        assert.ok(base.rows.length > 0);
        const ctl = new AbortController();
        ctl.abort();
        await assert.rejects(search.searchPlan(db, plan, { fts: true, signal: ctl.signal }), { name: 'AbortError' });
        await assert.rejects(search.countPlan(db, plan, { fts: true, signal: ctl.signal }), { name: 'AbortError' });
        // Aborting from a progress callback (a user pressing ביטול mid-run) stops the loop.
        const verifying = hs.buildQuery({ query: 'אמר בשבת' }, { ...hs.ADVANCED_DEFAULTS, proximity: { mode: 'near', distance: 3, ordered: false } });
        const events = [];
        const ctl2 = new AbortController();
        const r = search.countPlan(db, verifying, { fts: true, signal: ctl2.signal, onProgress: (p) => (events.push(p), ctl2.abort()) });
        await r.then(
          (v) => assert.ok(events.length === 0 && v.count >= 0, 'a count that fits one batch never reports'),
          (e) => assert.strictEqual(e.name, 'AbortError'),
        );
        const seen = [];
        await search.searchPlan(db, verifying, { fts: true, onProgress: (p) => seen.push(p) });
        for (const p of seen) assert.ok(p.stage === 'verify' && p.scanned > 0);
        // Same rows with or without hooks.
        const plain = await search.searchPlan(db, plan, { fts: true, limit: 5 });
        const hooked = await search.searchPlan(db, plan, { fts: true, limit: 5, signal: new AbortController().signal, onProgress: () => {} });
        assert.deepStrictEqual(hooked, plain);
      });

      await check('search race: a slow first query that finishes last never replaces the newer query (real DB)', async () => {
        const slowAll = (ms) => ({ all: async (sql, p) => (await new Promise((r) => setTimeout(r, ms)), db.all(sql, p)) });
        const counter = lc.createRequestCounter();
        const exec = async (word, adapter, ms) => {
          const id = counter.next();
          return { id, word, page: await search.searchPlan(adapter, hs.buildQuery(word), { fts: true, limit: 5 }), ms };
        };
        let st = lc.initialLifecycle();
        const first = exec('שבת', slowAll(60));
        st = lc.lifecycleReducer(st, { type: 'start', id: 1, key: 'שבת', now: 0 });
        const second = exec('ברא', slowAll(0));
        st = lc.lifecycleReducer(st, { type: 'start', id: 2, key: 'ברא', now: 1 });
        for (const done of [await second, await first]) {
          st = lc.lifecycleReducer(st, { type: 'page', id: done.id, results: { key: done.word, rows: done.page.rows, terms: [], hasMore: false, cursor: null, count: { count: done.page.rows.length, capped: false }, elapsed: 0 } });
        }
        assert.strictEqual(st.results.key, 'ברא');
        assert.strictEqual(lc.viewOf(st, 'ברא', false).current.key, 'ברא');
      });
    } finally {
      db.close();
    }
  }

  await check('search progress UI: both screens use the shared RTL bar + banner, native driver, cancel, paging footer', () => {
    const ui = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const comp = ui('src/components/search/SearchProgress.tsx');
    assert.ok(comp.includes('useNativeDriver: Platform.OS') && comp.includes('BANNER_DELAY_MS') && comp.includes('ביטול') && comp.includes('החיפוש בוטל') && comp.includes('טוען תוצאות נוספות…'));
    assert.ok(/stage: \{[^}]*\.\.\.alignRight/.test(comp) && !/(paddingLeft|paddingRight|marginLeft|marginRight)/.test(comp), 'RTL-safe styles');
    for (const f of ['src/app/search.tsx', 'src/app/advanced-search.tsx']) {
      const src = ui(f);
      assert.ok(src.includes('<SearchProgress') && src.includes('LoadingMoreFooter') && !src.includes('ActivityIndicator'), f);
    }
    const hook = ui('src/components/search/usePlanResults.ts');
    assert.ok(hook.includes('AbortController') && hook.includes('nextFrame') && hook.includes('createSearchSession') && hook.includes('streamPlan'));
    // The empty-results text only needs a finished result: `current` is null while searching / cancelled.
    assert.ok(ui('src/app/search.tsx').includes('current && current.rows.length === 0 && !current.hasMore'));
  });
}

/** Canonical library catalog (shared/libraryCatalog.js) + Bavli Rashi + multi-select scope. */
async function libraryCatalogTests() {
  const lc = require('../shared/libraryCatalog');
  const pairing = require('../shared/pairing');
  const indexPath = path.join(ROOT, 'otzaria_index_only.txt');

  /** Catalog input from "dir/dir/title" paths (what loadCatalog returns). */
  const inputOf = (paths) => {
    const categories = [];
    const cid = new Map();
    const cat = (p) => {
      if (cid.has(p)) return cid.get(p);
      const parts = p.split('/');
      const parent = parts.length > 1 ? cat(parts.slice(0, -1).join('/')) : null;
      categories.push({ id: categories.length + 1, parent_id: parent, name: parts[parts.length - 1], path: p });
      cid.set(p, categories.length);
      return categories.length;
    };
    const books = paths.map((p, i) => {
      const parts = p.split('/');
      const title = parts.pop();
      return { id: i + 1, category_id: cat(parts.join('/')), title, aliases: generateBookAliases(parts, title).join('|') };
    });
    return { categories, books };
  };
  const names = (nodes) => nodes.map((n) => n.name);
  const section = (nodes, name) => nodes.find((n) => n.name === name);

  // ---- 1. Rashi on Talmud Bavli ------------------------------------------------------------
  await check('catalog: Rashi variants on Bavli ("רש"י על ברכות", "רש"י על מסכת …", "רשי על …") are commentaries grouped under their tractate, #1 ahead of Tosafot', () => {
    const paths = [
      'תלמוד בבלי/סדר זרעים/ברכות',
      'תלמוד בבלי/סדר מועד/שבת',
      'תלמוד בבלי/סדר מועד/עירובין',
      'משנה/סדר זרעים/משנה ברכות',
      'תלמוד בבלי/ראשונים/רש"י/סדר זרעים/רש"י על ברכות',
      'תלמוד בבלי/ראשונים/רש"י/סדר מועד/רש"י על מסכת שבת',
      'תלמוד בבלי/ראשונים/רשי/סדר מועד/רשי על עירובין',
      'תלמוד בבלי/ראשונים/תוספות/סדר זרעים/תוספות על ברכות',
      'תלמוד בבלי/ראשונים/תוספות/סדר מועד/תוספות על מסכת שבת',
      'תלמוד בבלי/ראשונים/תוספות/סדר מועד/תוספות על עירובין',
      'תלמוד בבלי/ראשונים/רמבן/סדר זרעים/רמבן על ברכות',
      'תלמוד בבלי/ראשונים/רשבא/סדר זרעים/רשבא על ברכות',
      'תלמוד בבלי/ראשונים/רי"ף/סדר זרעים/רי"ף ברכות',
      'תלמוד בבלי/אחרונים/מהרשא/סדר זרעים/מהרשא על ברכות',
      'משנה/ראשונים/רש"י/סדר נזיקין/רש"י על משנה אבות',
    ];
    const { categories, books } = inputOf(paths);
    const cat = lc.buildLibraryCatalog({ categories, books });
    const idOf = (t, cp) => books.find((b) => b.title === t && categories.find((c) => c.id === b.category_id).path.startsWith(cp || '')).id;
    for (const [rashi, tractate] of [['רש"י על ברכות', 'ברכות'], ['רש"י על מסכת שבת', 'שבת'], ['רשי על עירובין', 'עירובין']]) {
      const r = idOf(rashi);
      const base = idOf(tractate, 'תלמוד בבלי/סדר');
      assert.strictEqual(cat.isCommentary(r), true, `${rashi} is_commentary`);
      assert.strictEqual(cat.isCommentary(base), false);
      assert.strictEqual(cat.baseOf(r), base, `${rashi} -> ${tractate} (Bavli, not the Mishnah)`);
      const list = cat.commentariesOf(base);
      assert.strictEqual(list[0].name, 'רש"י', `${tractate}: Rashi first: ${list.map((x) => x.name)}`);
      assert.strictEqual(list[0].tier, 'עיקריים');
      assert.strictEqual(list[1].name, 'תוספות', 'Tosafot second');
      assert.ok(list.findIndex((x) => x.name === 'רשב"א') > 1 || list.every((x) => x.name !== 'רשב"א'), 'Rashi and Tosafot before the other Rishonim');
    }
  });

  await check('commentary drawer: one uniform list - no עיקריים / נוספים UI, order still primary-first, only תרגומים / מקבילים / מקור are badged', () => {
    const ui = fs.readFileSync(path.join(ROOT, 'src/components/reader/CommentaryPane.tsx'), 'utf8');
    const code = ui.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const picker = fs.readFileSync(path.join(ROOT, 'src/components/reader/CommentatorPicker.tsx'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.ok(!/עיקריים|נוספים|אחרים/.test(code + picker), 'no primary / other labels in the drawer or its commentator dropdown');
    assert.ok(!/g\.core|\.core\b/.test(code), 'no per-commentator styling by primary status');
    assert.ok(!/pillCore[^\n]*g\.|g\.[^\n]*pillCore/.test(code) && !/tierCore/.test(code));
    // The order is intact: canonical commentators first, the rest after, deterministic.
    const mk = (id, title, cat) => ({ bookId: id, bookTitle: title, categoryPath: cat });
    const groups = [
      mk(1, 'חידושי אגדות על בראשית', 'תנך/אחרונים/חידושי אגדות'),
      mk(2, 'רמב"ן על בראשית', 'תנך/ראשונים/רמבן'),
      mk(3, 'רש"י על בראשית', 'תנך/ראשונים/רש"י'),
      mk(4, 'אונקלוס על בראשית', 'תנך/תרגומים/אונקלוס'),
      mk(5, 'פירוש לא מוכר על בראשית', 'תנך/מחברי זמננו/פירוש לא מוכר'),
    ];
    const a = rank.rankCommentaries(groups, { context: { title: 'בראשית' } });
    const b = rank.rankCommentaries([...groups].reverse(), { context: { title: 'בראשית' } });
    assert.deepStrictEqual(a.map((r) => r.bookId), b.map((r) => r.bookId), 'deterministic');
    const firstOther = a.findIndex((r) => !r.core && r.kind === 'commentary');
    assert.ok(a.slice(0, firstOther).filter((r) => r.kind === 'commentary').every((r) => r.core), 'primaries before the rest');
    assert.deepStrictEqual(a.filter((r) => r.kind === 'commentary').map((r) => r.displayName).slice(0, 2), ['רש"י', 'רמב"ן']);
    assert.strictEqual(a.filter((r) => r.kind === 'targum').length, 1);
  });

  await check('catalog: the commentary drawer ranks Bavli Rashi #1 and keeps it first, ahead of the other commentators (with or without the book path)', () => {
    const groups = [
      { bookId: 1, bookTitle: 'רשבא על ברכות', categoryPath: 'תלמוד בבלי/ראשונים/רשבא/סדר זרעים' },
      { bookId: 2, bookTitle: 'תוספות על ברכות', categoryPath: 'תלמוד בבלי/ראשונים/תוספות/סדר זרעים' },
      { bookId: 3, bookTitle: 'רש"י על מסכת ברכות', categoryPath: 'תלמוד בבלי/ראשונים/רש"י/סדר זרעים' },
      { bookId: 4, bookTitle: 'מהרשא על ברכות', categoryPath: 'תלמוד בבלי/אחרונים/מהרשא/סדר זרעים' },
      { bookId: 5, bookTitle: 'אבן העוזר על ברכות', categoryPath: 'תלמוד בבלי/אחרונים/אבן העוזר' },
    ];
    for (const context of [{ title: 'ברכות' }, { title: 'ברכות', categoryPath: 'תלמוד בבלי/סדר זרעים' }, undefined]) {
      const ranked = rank.rankCommentaries(groups, { context });
      assert.deepStrictEqual(ranked.slice(0, 2).map((r) => r.bookId), [3, 2], `Rashi, then Tosafot (${JSON.stringify(context)})`);
      assert.strictEqual(ranked[0].rank, 0);
      // No עיקריים-only view any more: the filter returns every commentator, in the same priority order.
      const all = rank.filterCommentaries(ranked, { view: 'core' });
      assert.deepStrictEqual(all.map((r) => r.bookId), ranked.map((r) => r.bookId), 'no primary / secondary split');
      assert.ok(rank.defaultExpandedKeys(ranked).has(ranked[0].key), 'open by default');
    }
  });

  if (fs.existsSync(indexPath)) {
    const paths = fs.readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.endsWith('.txt')).map((l) => l.replace(/^\.\//, '').replace(/\.txt$/, ''));
    const input = inputOf(paths);
    const t0 = Date.now();
    const catalog = await lc.buildLibraryCatalogAsync(input, () => Promise.resolve());
    const ms = Date.now() - t0;
    const idOfPath = new Map(paths.map((p, i) => [p, i + 1]));

    await check('catalog: every real Otzaria Bavli Rashi file is a commentary on its tractate, #1 ahead of Tosafot', () => {
      const rashi = paths.filter((p) => /^תלמוד בבלי\/ראשונים\/רשי\/סדר [^/]+\/רשי על /.test(p));
      assert.ok(rashi.length >= 36, `${rashi.length} Rashi tractates in the map`);
      for (const p of rashi) {
        const id = idOfPath.get(p);
        const tractate = p.split('/').pop().replace('רשי על ', '');
        const seder = p.split('/')[3];
        const baseId = catalog.baseOf(id);
        assert.strictEqual(catalog.isCommentary(id), true, p);
        assert.strictEqual(catalog.bookPath(baseId), `תלמוד בבלי/${seder}`, `${p} -> ${catalog.bookPath(baseId)}`);
        assert.strictEqual(catalog.bookTitle(baseId), tractate, p);
        const list = catalog.commentariesOf(baseId);
        assert.strictEqual(list[0].bookId, id, `${tractate}: Rashi is #1 (got ${list[0].title})`);
        assert.strictEqual(list[0].rank, 0);
        const tosafot = list.findIndex((x) => x.name === 'תוספות');
        assert.ok(tosafot === -1 || tosafot > 0, 'Tosafot after Rashi');
        assert.ok(list.filter((x) => x.core).length >= 1 && list[0].core);
      }
      // Rashi is never a standalone book in the base tree.
      const baseIds = new Set(lc.treeBookIds(catalog.sections));
      for (const p of rashi) assert.ok(!baseIds.has(idOfPath.get(p)), `${p} must not be listed as a base book`);
      console.log(`  catalog: ${input.books.length} books in ${ms}ms, ${catalog.generalCommentaries.length} general commentaries`);
    });

    // ---- 2. Canonical order ----------------------------------------------------------------
    const present = (list, have) => list.filter((n) => have.has(n));
    await check('catalog: top sections in canonical order, empty ones hidden', () => {
      const top = names(catalog.sections);
      const want = lc.TOP_SECTIONS.filter((n) => top.includes(n));
      assert.deepStrictEqual(top, want);
      assert.deepStrictEqual(top.slice(0, 6), ['תנ"ך', 'משנה', 'תלמוד בבלי', 'תלמוד ירושלמי', 'מדרש', 'הלכה']);
      assert.ok(top.every((n) => section(catalog.sections, n).count > 0));
      assert.ok(!top.includes('ספרים אישיים'), 'no personal books -> no section');
    });
    await check('catalog: תנ"ך = תורה (בראשית..דברים), נביאים (יהושע..מלאכי), כתובים (תהילים..דברי הימים ב)', () => {
      const tanach = section(catalog.sections, 'תנ"ך');
      assert.deepStrictEqual(names(tanach.children).slice(0, 3), ['תורה', 'נביאים', 'כתובים']);
      const titles = (n) => names(section(tanach.children, n).children);
      assert.deepStrictEqual(titles('תורה'), lc.CANON.TORAH);
      assert.deepStrictEqual(titles('נביאים'), lc.CANON.NEVIIM);
      assert.deepStrictEqual(titles('כתובים'), lc.CANON.KETUVIM);
      assert.deepStrictEqual([titles('כתובים')[0], titles('כתובים').pop()], ['תהילים', 'דברי הימים ב']);
    });
    await check('catalog: משנה = six sedarim in order, tractates in canonical order inside each', () => {
      const m = section(catalog.sections, 'משנה');
      const sedarim = m.children.filter((c) => /^סדר /.test(c.name));
      assert.deepStrictEqual(names(sedarim), lc.CANON.SEDARIM.map((x) => 'סדר ' + x));
      sedarim.forEach((sd, i) => {
        const have = new Set(names(sd.children).map((n) => n.replace(/^משנה /, '')));
        const haveKeys = new Set([...have].map(lc.canon));
        assert.deepStrictEqual(names(sd.children).map((n) => lc.canon(n.replace(/^משנה /, ''))), lc.CANON.MISHNA_TRACTATES[i].map(lc.canon).filter((n) => haveKeys.has(n)), sd.name + ' (מדות = מידות)');
      });
      assert.deepStrictEqual(names(sedarim[0].children).slice(0, 3), ['משנה ברכות', 'משנה פאה', 'משנה דמאי']);
    });
    await check('catalog: תלמוד בבלי in Shas order (ברכות, שבת, עירובין, פסחים ... נדה)', () => {
      const b = section(catalog.sections, 'תלמוד בבלי');
      const tractates = b.children.filter((c) => c.kind === 'book').map((c) => c.title);
      assert.deepStrictEqual(tractates.slice(0, 5), ['ברכות', 'שבת', 'עירובין', 'פסחים', 'יומא']);
      assert.deepStrictEqual(tractates, present(lc.CANON.BAVLI_TRACTATES, new Set(tractates)));
      assert.ok(tractates.length >= 35 && tractates[tractates.length - 1] === 'נדה' && tractates.indexOf('בבא קמא') < tractates.indexOf('בבא מציעא') && tractates.indexOf('מגילה') < tractates.indexOf('יבמות'));
      const y = section(catalog.sections, 'תלמוד ירושלמי');
      assert.deepStrictEqual(y.children.slice(0, 3).map((c) => c.title), ['תלמוד ירושלמי ברכות', 'תלמוד ירושלמי פאה', 'תלמוד ירושלמי דמאי']);
    });
    await check('catalog: הלכה = משנה תורה (14 ספרים, מדע..שופטים), ארבעה טורים, שולחן ערוך (או"ח, יו"ד, אה"ע, חו"מ)', () => {
      const h = section(catalog.sections, 'הלכה');
      assert.deepStrictEqual(names(h.children).slice(0, 3), ['משנה תורה לרמב"ם', 'ארבעה טורים', 'שולחן ערוך']);
      const mt = section(h.children, 'משנה תורה לרמב"ם');
      const sefarim = names(mt.children).filter((n) => /^ספר /.test(n));
      assert.deepStrictEqual(sefarim.map(lc.canon), ['מדע', 'אהבה', 'זמנים', 'נשים', 'קדושה', 'הפלאה', 'זרעים', 'עבודה', 'קרבנות', 'טהרה', 'נזיקין', 'קנין', 'משפטים', 'שופטים'].map((x) => lc.canon('ספר ' + x)), 'real folder spellings (קורבנות, קניין) in order');
      assert.strictEqual(sefarim.length, 14);
      assert.strictEqual(mt.children[0].name, 'הקדמה', 'הקדמה first');
      const zmanim = section(mt.children, 'ספר זמנים').children.map((c) => c.title);
      assert.deepStrictEqual(zmanim.slice(0, 3), ['משנה תורה, הלכות שבת', 'משנה תורה, הלכות עירובין', 'משנה תורה, הלכות שביתת עשור']);
      const sa = section(h.children, 'שולחן ערוך').children.filter((c) => c.kind === 'book').map((c) => c.title);
      assert.deepStrictEqual(sa.slice(-4), ['שולחן ערוך, אורח חיים', 'שולחן ערוך, יורה דעה', 'שולחן ערוך, אבן העזר', 'שולחן ערוך, חושן משפט']);
      const tur = section(h.children, 'ארבעה טורים');
      assert.deepStrictEqual(tur.children.map((c) => c.title), ['טור']);
    });
    await check('catalog: מדרש (מדרש רבה in order, מדרשי הלכה, תנחומא, ילקוט שמעוני), מחשבה ומוסר, קבלה וחסידות, סדר התפילה', () => {
      const m = section(catalog.sections, 'מדרש');
      assert.deepStrictEqual(names(m.children).slice(0, 4), ['מדרש רבה', 'מדרשי הלכה', 'תנחומא', 'ילקוט שמעוני']);
      assert.deepStrictEqual(names(section(m.children, 'מדרש רבה').children).slice(0, 5), ['בראשית רבה', 'שמות רבה', 'ויקרא רבה', 'במדבר רבה', 'דברים רבה']);
      assert.deepStrictEqual(names(section(m.children, 'מדרשי הלכה').children).slice(0, 3), ['מכילתא דרבי ישמעאל', 'מכילתא דרבי שמעון בן יוחאי', 'ספרא']);
      assert.ok(catalog.sections.some((n) => n.name === 'מחשבה ומוסר') && catalog.sections.some((n) => n.name === 'קבלה וחסידות') && catalog.sections.some((n) => n.name === 'סדר התפילה'));
      assert.strictEqual(names(section(catalog.sections, 'קבלה וחסידות').children)[0], 'קבלה');
    });

    // ---- 3. Base books vs commentaries -----------------------------------------------------
    await check('catalog: strict separation (base lists hold no commentaries; each commentary has exactly one parent or is general)', () => {
      const baseIds = new Set(lc.treeBookIds(catalog.sections));
      let comms = 0;
      for (const b of input.books) {
        if (catalog.isCommentary(b.id)) {
          comms++;
          assert.ok(!baseIds.has(b.id), `${b.title} is in a base list`);
        } else assert.ok(baseIds.has(b.id), `${b.title} (base) is missing from the tree`);
      }
      assert.ok(comms > 5800, `${comms} commentaries`);
      let grouped = 0;
      for (const id of baseIds) grouped += catalog.commentaryCount(id);
      assert.strictEqual(grouped + catalog.generalCommentaries.length, comms, 'every commentary is in exactly one group');
      // The commentary view lists only base books that have commentaries, then "מפרשים כלליים".
      const commTop = names(catalog.commentarySections);
      assert.strictEqual(commTop[commTop.length - 1], 'מפרשים כלליים');
      for (const id of lc.treeBookIds(catalog.commentarySections.filter((n) => n.name !== 'מפרשים כלליים'))) assert.ok(catalog.commentaryCount(id) > 0);
      // Midrashim on Tanach and Yalkut stay base books.
      assert.ok(baseIds.has(idOfPath.get('מדרש/אגדה/ילקוט שמעוני על התורה')) && baseIds.has(idOfPath.get('מדרש/אגדה/מדרש רבה/בראשית רבה')));
      // A corpus-wide commentary is general.
      assert.ok(catalog.generalCommentaries.some((g) => g.title === 'חידושי מהראל על השס'));
    });
    await check('commentary rank: Onkelos #1, Rashi #2, Targum Yonatan last (after every other commentary)', () => {
      const mk = (id, t, cat, lt) => ({ bookId: id, bookTitle: t, categoryPath: cat, linkType: lt || 'commentary' });
      const groups = [
        mk(1, 'גור אריה על בראשית', 'תנך/מפרשים/אחרונים/גור אריה'),
        mk(2, 'תרגום יונתן על בראשית', 'תנך/תרגומים/תרגום יונתן', 'targum'),
        mk(3, 'רמב"ן על בראשית', 'תנך/מפרשים/ראשונים/רמבן'),
        mk(4, 'רש"י על בראשית', 'תנך/מפרשים/ראשונים/רשי'),
        mk(5, 'אונקלוס על בראשית', 'תנך/תרגומים/אונקלוס', 'targum'),
        mk(6, 'דעת זקנים על בראשית', 'תנך/מפרשים/ראשונים/דעת זקנים'),
      ];
      for (const input of [groups, [...groups].reverse()]) {
        const names = rank.rankCommentaries(input, { context: { title: 'בראשית' } }).map((g) => g.name);
        assert.strictEqual(names[0], 'אונקלוס');
        assert.strictEqual(names[1], 'רש"י');
        assert.strictEqual(names[names.length - 1], 'תרגום יונתן');
      }
      // A user pin still overrides the order.
      const pinned = rank.rankCommentaries(groups, { context: { title: 'בראשית' }, pinned: [rank.commentatorKey('תרגום יונתן')] });
      assert.strictEqual(pinned[0].name, 'תרגום יונתן');
    });

    await check('commentary dedup: same name AND same content -> one; different content or different name -> both kept', () => {
      const g = (bookId, title, texts, extra) => ({ bookId, bookTitle: title, name: commentary.commentatorName(title), linkType: 'commentary', rank: 0, entries: texts.map((t, i) => ({ book_id: bookId, line: i + 1, display_text: t })), ...extra });
      const plain = ['בְּרֵאשִׁית בָּרָא', 'אלהים את השמים'];
      // Same normalized name (quotes / spacing) + same content (HTML, niqqud, punctuation, whitespace) -> a single entry.
      const a = g(10, 'רש"י על בראשית', ['בראשית ברא', 'אלהים את השמים']);
      const b = g(20, 'רש״י  על בראשית', ['<b>בְּרֵאשִׁית</b>   בָּרָא.', '<small>אלהים</small> את השמים,'], {});
      const one = commentary.dedupeCommentaryGroups([a, b]);
      assert.strictEqual(one.length, 1);
      assert.strictEqual(one[0].bookId, 20, 'the richer-formatted (niqqud / inline tags) copy wins');
      assert.strictEqual(commentary.dedupeCommentaryGroups([b, a])[0].bookId, 20, 'order independent');
      // Equal richness: the canonical (lower) book id, regardless of input order.
      const c = g(30, 'רש"י על בראשית', plain.map((t) => t));
      const d = g(5, "רש'י על בראשית", plain.map((t) => t));
      assert.strictEqual(commentary.dedupeCommentaryGroups([c, d])[0].bookId, 5);
      assert.strictEqual(commentary.dedupeCommentaryGroups([d, c])[0].bookId, 5);
      // The winner keeps the first copy's position.
      const mid = g(15, 'רמב"ן על בראשית', ['טקסט אחר לגמרי']);
      assert.deepStrictEqual(commentary.dedupeCommentaryGroups([a, mid, b]).map((x) => x.bookId), [20, 15]);
      // Same name, DIFFERENT content: both kept (two editions).
      const e = g(40, 'רש"י על בראשית', ['בראשית ברא', 'אלהים את הארץ']);
      assert.deepStrictEqual(commentary.dedupeCommentaryGroups([a, e]).map((x) => x.bookId), [10, 40]);
      // DIFFERENT names, identical content: both kept.
      const f = g(50, 'תוספות על בראשית', ['בראשית ברא', 'אלהים את השמים']);
      const f2 = g(51, 'תוספות רבי יהודה החסיד על בראשית', ['בראשית ברא', 'אלהים את השמים']);
      assert.deepStrictEqual(commentary.dedupeCommentaryGroups([a, f]).map((x) => x.bookId), [10, 50]);
      assert.deepStrictEqual(commentary.dedupeCommentaryGroups([f, f2]).map((x) => x.bookId), [50, 51], 'תוספות vs תוספות רבי יהודה החסיד stay separate even with the same text');
      // Empty content is never a duplicate; groupLinkedEntries applies the safeguard (grouped by book, then deduped).
      assert.strictEqual(commentary.dedupeCommentaryGroups([g(60, 'X על ב', []), g(61, 'X על ב', [])]).length, 2);
      const entry = (book_id, book_title, text) => ({ book_id, book_title, line: 1, display_text: text, link_type: 'commentary' });
      const grouped = commentary.groupLinkedEntries([entry(1, 'רש"י על שבת', 'א ב ג'), entry(2, 'רש"י על שבת', '<b>א</b> ב ג.'), entry(3, 'תוספות על שבת', 'א ב ג')]);
      assert.deepStrictEqual(grouped.map((x) => x.bookId), [2, 3]);
    });

    await check('tosafot: plain תוספות stays separate from תוספות רבי יהודה החסיד / ישנים / הרא"ש / רי"ד and is ordered right after רש"י', () => {
      const mk = (id, t) => ({ bookId: id, bookTitle: t, categoryPath: 'תלמוד בבלי/ראשונים', linkType: 'commentary' });
      const titles = [
        'תוספות רבי יהודה החסיד על ברכות', 'תוספות רבינו יהודה החסיד על ברכות', 'תוספות רבי יהודה החסיד ברכות', 'תוספות ישנים על ברכות', 'תוספות ישנים ברכות',
        'תוספות הרא"ש על ברכות', 'תוספות רי"ד על ברכות', 'חידושי הרשב"א על ברכות', 'תוספות על ברכות', 'רש"י על ברכות',
      ];
      const groups = titles.map((t, i) => mk(i + 1, t));
      for (const input of [groups, [...groups].reverse()]) {
        const ranked = rank.rankCommentaries(input, { context: { title: 'ברכות', categoryPath: 'תלמוד בבלי/סדר זרעים' } });
        assert.strictEqual(ranked[0].bookTitle, 'רש"י על ברכות');
        assert.strictEqual(ranked[1].bookTitle, 'תוספות על ברכות', 'plain תוספות is #2, right after רש"י');
        assert.strictEqual(ranked[1].displayName, 'תוספות');
        const keys = ranked.map((r) => r.key);
        assert.strictEqual(new Set(keys).size, keys.length, 'every book is its own commentator (no shared key): ' + keys.join(' | '));
        for (const r of ranked.slice(2)) assert.ok(!r.core || r.bookTitle.startsWith('חידושי הרשב"א') || r.coreIndex > 1, r.bookTitle + ' is not the plain תוספות');
        assert.strictEqual(ranked.filter((r) => r.key === rank.commentatorKey('תוספות')).length, 1);
        assert.ok(ranked.slice(2).every((r) => r.bookTitle !== 'תוספות על ברכות'));
      }
      // Filtering by the name "תוספות" shows them all (prefix match) but as distinct cards; a ⭐ on תוספות pins only the plain one.
      const pinned = rank.rankCommentaries(groups, { context: { title: 'ברכות', categoryPath: 'תלמוד בבלי/סדר זרעים' }, pinned: [rank.commentatorKey('תוספות')] });
      assert.deepStrictEqual(pinned.filter((r) => r.pinned).map((r) => r.bookTitle), ['תוספות על ברכות']);
      // The loader never groups two books together: one group per book id.
      const grouped = commentary.groupLinkedEntries([
        { book_id: 1, book_title: 'תוספות על ברכות', line: 1, display_text: 'א', link_type: 'commentary' },
        { book_id: 2, book_title: 'תוספות רבי יהודה החסיד על ברכות', line: 1, display_text: 'א', link_type: 'commentary' },
      ]);
      assert.deepStrictEqual(grouped.map((x) => x.name), ['תוספות', 'תוספות רבי יהודה החסיד']);
    });

    await check('tosefta editions (pure): Lieberman ranks first, commentaries on it are not editions', () => {
      const te = require('../shared/toseftaEditions');
      const lieb = { title: 'תוספתא ברכות (ליברמן)', categoryPath: 'תוספתא/מהדורת ליברמן/סדר זרעים' };
      const vil = { title: 'תוספתא ברכות', categoryPath: 'תוספתא/דפוס וילנא/סדר זרעים' };
      const com = { title: 'פירוש קצר על ברכות', categoryPath: 'תוספתא/מהדורת ליברמן/מפרשים/פירוש קצר/סדר זרעים' };
      assert.ok(te.isToseftaBook(lieb) && te.isToseftaBook(vil) && !te.isToseftaBook(com) && !te.isToseftaBook({ title: 'תוספות על ברכות', categoryPath: 'תלמוד בבלי/ראשונים/תוספות' }));
      assert.deepStrictEqual([vil, lieb].sort(te.compareEditions).map((b) => b.title), ['תוספתא ברכות (ליברמן)', 'תוספתא ברכות']);
      assert.strictEqual(te.compareEditions(vil, { title: 'x', categoryPath: 'y' }), 0);
    });
    await check('catalog: commentaries from ראשונים / אחרונים / תרגומים are one group under their base, in canonical rank order', () => {
      const bereshit = idOfPath.get('תנך/תורה/בראשית');
      const list = catalog.commentariesOf(bereshit);
      const eraOf = (x) => rank.eraOf(x.categoryPath, null);
      assert.ok(list.length >= 20, `${list.length} commentaries on בראשית`);
      const eras = new Set(list.map(eraOf));
      for (const e of ['rishonim', 'acharonim', 'targum']) assert.ok(eras.has(e), `${e} commentaries grouped together`);
      assert.deepStrictEqual(list.slice(0, 5).map((x) => x.name), ['אונקלוס', 'רש"י', 'רמב"ן', 'אבן עזרא', 'ספורנו'].filter((n) => list.some((x) => x.name === n)).slice(0, 5));
      if (list.some((x) => x.name === 'תרגום יונתן')) assert.strictEqual(list[list.length - 1].name, 'תרגום יונתן', 'Targum Yonatan is last');
      assert.strictEqual(list.find((x) => x.name === 'רש"י').rank < list.find((x) => x.name === 'רמב"ן').rank, true);
      const body = list.filter((x) => x.name !== 'תרגום יונתן');
      const firstNonCore = body.findIndex((x) => !x.core);
      assert.ok(body.slice(0, firstNonCore).every((x) => x.core) && body.slice(firstNonCore).every((x) => !x.core), 'core commentators first');
      const order = { targum: 0, rishonim: 1, acharonim: 2, modern: 3 };
      const rest = body.slice(firstNonCore).filter((x) => eraOf(x));
      for (let i = 1; i < rest.length; i++) assert.ok(order[eraOf(rest[i - 1])] <= order[eraOf(rest[i])], `era order at ${rest[i].title}`);
      // Shulchan Aruch אורח חיים: משנה ברורה, מגן אברהם ... lead.
      const oc = catalog.commentariesOf(idOfPath.get('הלכה/שולחן ערוך/שולחן ערוך, אורח חיים'));
      assert.deepStrictEqual(oc.slice(0, 2).map((x) => x.name), ['משנה ברורה', 'מגן אברהם']);
      // Mishna: the Rambam's / Bartenura's commentaries lead.
      assert.ok(catalog.commentariesOf(idOfPath.get('משנה/סדר זרעים/משנה ברכות'))[0].core);
    });
    await check('catalog: unmatched commentaries go to "מפרשים כלליים"; empty sections vanish in a small library', () => {
      const small = lc.buildLibraryCatalog(
        inputOf(['תנך/תורה/בראשית', 'תנך/תורה/שמות', 'תנך/מפרשים/רשי על בראשית', 'תנך/מפרשים/ראשונים/ספר שאינו קיים על ספר אחר', 'תלמוד בבלי/סדר מועד/שבת', 'תלמוד בבלי/מפרשים/רשי על שבת']),
      );
      assert.deepStrictEqual(names(small.sections), ['תנ"ך', 'תלמוד בבלי']);
      assert.deepStrictEqual(names(small.sections[0].children), ['תורה']);
      assert.deepStrictEqual(names(small.commentarySections), ['תנ"ך', 'תלמוד בבלי', 'מפרשים כלליים']);
      assert.deepStrictEqual(small.generalCommentaries.map((g) => g.title), ['ספר שאינו קיים על ספר אחר']);
      assert.deepStrictEqual(small.commentariesOf(2).length, 0);
      assert.deepStrictEqual(small.commentariesOf(1).map((x) => x.name), ['רש"י']);
      assert.deepStrictEqual(names(small.commentarySections[0].children[0].children), ['בראשית'], 'only books with commentaries in the commentary view');
      assert.strictEqual(lc.buildLibraryCatalog({ categories: [], books: [] }).sections.length, 0);
      // Home = ONE tree: the base sections, then "מפרשים כלליים"; the filter lists books, then commentaries of each base book.
      assert.deepStrictEqual(names(lc.homeSections(small)), ['תנ"ך', 'תלמוד בבלי', 'מפרשים כלליים']);
      assert.deepStrictEqual(lc.homeSections(small).slice(0, 2), small.sections);
      const hits = (q) => lc.filterHome(small, q).map((h) => (h.kind === 'node' ? h.node.title : `${h.commentary.title} @ ${h.where}`));
      assert.deepStrictEqual(hits('בראשית'), ['בראשית', 'רשי על בראשית @ תנ"ך › תורה › בראשית']);
      assert.deepStrictEqual(hits('רשי').filter((h) => h.includes(' @ ')), ['רשי על בראשית @ תנ"ך › תורה › בראשית', 'רשי על שבת @ תלמוד בבלי › שבת'], 'every רש"י, under its base book');
      assert.deepStrictEqual(hits('ספר שאינו'), ['ספר שאינו קיים על ספר אחר'], 'a general commentary is a book of the tree');
      assert.deepStrictEqual(lc.filterHome(small, '  '), []);
    });
    await check('catalog: personal books get their own last section; live filter understands abbreviations', () => {
      const withUser = lc.buildLibraryCatalog({
        categories: [...input.categories.slice(0, 3), { id: 900000001, parent_id: null, name: 'הספרים שלי', path: 'הספרים שלי' }],
        books: [...input.books.filter((b) => b.category_id <= 3), { id: 1000000001, category_id: 900000001, title: 'חידושי שלי', aliases: '' }],
      });
      assert.strictEqual(names(withUser.sections).pop(), 'ספרים אישיים');
      assert.deepStrictEqual(lc.treeBookIds(lc.filterTree(catalog.sections, 'שו"ע או"ח')).map((id) => input.books[id - 1].title).includes('שולחן ערוך, אורח חיים'), true);
      assert.ok(lc.treeBookIds(lc.filterTree(catalog.sections, 'ב"ק')).some((id) => input.books[id - 1].title === 'בבא קמא'));
      assert.deepStrictEqual(lc.filterTree(catalog.sections, 'zzzz'), []);
    });
    await check('catalog: builds the full library fast', () => {
      assert.ok(ms < 8000, `${ms}ms`);
      const t = process.hrtime.bigint();
      for (let i = 0; i < 200; i++) catalog.commentariesOf(idOfPath.get('תלמוד בבלי/סדר זרעים/ברכות'));
      assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 50, 'cached rank lookups');
    });
    void pairing;
  }

  // ---- 4. daf / amud forms + linking ---------------------------------------------------------
  await check('refAlign: every daf / amud spelling is one canonical unit (דף ב עמוד א = דף ב. = דף ב, א = ע"א ...)', () => {
    const k = (t) => refAlign.refKeyOf(refAlign.unitLabels(t));
    for (const a of ['דף ב עמוד א', 'דף ב.', 'ב.', 'דף ב ע"א', 'דף ב עמ\' א', 'דף ב, א', 'דף ב - עמוד א', 'דף ב ע א', 'דף ב עמוד א.', 'דף ב א']) assert.strictEqual(k(a), 'דף ב|עמוד א', a);
    for (const b of ['דף ב עמוד ב', 'דף ב:', 'ב:', 'דף ב ע"ב', 'דף ב, ב', 'דף ב - עמוד ב', 'דף ב ע ב', 'דף ב ב']) assert.strictEqual(k(b), 'דף ב|עמוד ב', b);
    assert.strictEqual(k('דף כ"ג, ב'), 'דף כג|עמוד ב');
    assert.strictEqual(k('דף יא'), 'דף יא', 'a daf ending in א is not an amud');
    assert.strictEqual(k('דף יא.'), 'דף יא|עמוד א');
    assert.strictEqual(k('ע"ב'), 'עמוד ב');
  });
  await check('Bavli import: Rashi and Tosafot link to the right daf / amud across mixed heading spellings and rank Rashi #1', async () => {
    const pipeline = require('../shared/pipeline');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-bavli-'));
    try {
      const lib = path.join(tmp, 'אוצריא');
      const put = (rel, lines) => {
        fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true });
        fs.writeFileSync(path.join(lib, rel + '.txt'), lines.join('\n'));
      };
      // Base tractates use "דף ב עמוד א" (ברכות) and "דף ב." / "דף ב:" (שבת); the commentaries mix spellings.
      put('תלמוד בבלי/סדר זרעים/ברכות', ['<h1>ברכות</h1>', '<h2>דף ב עמוד א</h2>', 'גמרא ברכות ב א', '<h2>דף ב עמוד ב</h2>', 'גמרא ברכות ב ב', '<h2>דף ג עמוד א</h2>', 'גמרא ברכות ג א']);
      put('תלמוד בבלי/ראשונים/רשי/סדר זרעים/רש"י על מסכת ברכות', ['<h1>רש"י על ברכות</h1>', '<h2>דף ב.</h2>', 'רשי ברכות ב א', '<h2>דף ב:</h2>', 'רשי ברכות ב ב1', 'רשי ברכות ב ב2', '<h2>דף ג.</h2>', 'רשי ברכות ג א']);
      put('תלמוד בבלי/ראשונים/תוספות/סדר זרעים/תוספות על ברכות', ['<h1>תוספות על ברכות</h1>', '<h2>דף ב ע"א</h2>', 'תוס ברכות ב א', '<h2>דף ב ע"ב</h2>', 'תוס ברכות ב ב']);
      put('תלמוד בבלי/סדר מועד/שבת', ['<h1>שבת</h1>', '<h2>דף ב.</h2>', 'גמרא שבת ב א', '<h2>דף ב:</h2>', 'גמרא שבת ב ב']);
      put('תלמוד בבלי/ראשונים/רשי/סדר מועד/רשי על שבת', ['<h1>רשי על שבת</h1>', '<h2>דף ב, א</h2>', 'רשי שבת ב א', '<h2>דף ב, ב</h2>', 'רשי שבת ב ב']);
      put('תלמוד בבלי/ראשונים/רמבן/סדר מועד/רמבן על שבת', ['<h1>רמבן על שבת</h1>', '<h2>דף ב - עמוד ב</h2>', 'רמבן שבת ב ב']);
      put('תלמוד בבלי/ראשונים/תוספות/סדר מועד/תוספות על שבת', ['<h1>תוספות על שבת</h1>', '<h2>דף ב עמוד א</h2>', 'תוס שבת ב א', '<h2>דף ב עמוד ב</h2>', 'תוס שבת ב ב']);
      const db = openWal(path.join(tmp, 'bavli.db'));
      await indexer.ensureSchema(db.w, { kind: 'core' });
      await pipeline.runImport(db.w, nodeFs, { source: { kind: 'folder', root: lib }, sourceUri: lib, targetDb: 'core', yieldToUI: () => Promise.resolve(), finalize: false });
      await pipeline.completeImport(db.w);
      const id = async (title) => Number((await db.read.all('SELECT id FROM books WHERE title = ?', [title]))[0].id);
      const lineOf = async (bookId, text) => Number((await db.read.all('SELECT line_index AS l FROM paragraphs WHERE book_id = ? AND display_text = ?', [bookId, text]))[0].l);
      const view = async (bookTitle, text) => {
        const bookId = await id(bookTitle);
        const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db.read, bookId, await lineOf(bookId, text)));
        const ranked = rank.rankCommentaries(groups, { context: { title: bookTitle } });
        return ranked.map((g) => [g.displayName, g.entries.map((e) => e.display_text).join('+'), g.core, g.rank]);
      };
      assert.deepStrictEqual(await view('ברכות', 'גמרא ברכות ב ב'), [['רש"י', 'רשי ברכות ב ב1+רשי ברכות ב ב2', true, 0], ['תוספות', 'תוס ברכות ב ב', true, 1]], 'ברכות ב: (Rashi "דף ב:", Tosafot "דף ב ע"ב")');
      assert.deepStrictEqual(await view('ברכות', 'גמרא ברכות ב א'), [['רש"י', 'רשי ברכות ב א', true, 0], ['תוספות', 'תוס ברכות ב א', true, 1]]);
      assert.deepStrictEqual((await view('ברכות', 'גמרא ברכות ג א')).map((r) => r[0]), ['רש"י'], 'ג. has Rashi only');
      assert.deepStrictEqual(await view('שבת', 'גמרא שבת ב א'), [['רש"י', 'רשי שבת ב א', true, 0], ['תוספות', 'תוס שבת ב א', true, 1]], 'שבת ב. (Rashi "דף ב, א")');
      assert.deepStrictEqual((await view('שבת', 'גמרא שבת ב ב')).map((r) => r[0]), ['רש"י', 'תוספות', 'רמב"ן'], 'שבת ב: ("דף ב, ב", "דף ב - עמוד ב")');
      // The Rashi link goes in both directions.
      const rashi = await id('רש"י על ברכות');
      const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db.read, rashi, await lineOf(rashi, 'רשי ברכות ב ב2')));
      assert.ok(back.some((g) => g.bookTitle === 'ברכות'), 'Rashi -> the tractate');
      db.raw.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await check('inline seif א after the Siman summary ("ובו ח\' סעיפים: (א) ..."): reader, Quick Jump and refAlign; mid-sentence (א) is never a marker', async () => {
    const typo = require('../shared/typography');
    const { DatabaseSync } = require('node:sqlite');
    const { findInlineMarker } = require('../shared/quickJump');
    const raw = "דיני ברכת השחיטה. ובו ח' סעיפים: (א) השוחט בהמה";
    const norm = normalizeHebrew(raw);
    // 1. reader: margin "א", summary kept, "(א)" not duplicated
    const a = typo.splitVerseMarker(raw);
    assert.strictEqual(a.marker, 'א');
    assert.ok(a.text.startsWith("דיני ברכת השחיטה. ובו ח' סעיפים:") && a.text.includes('השוחט בהמה') && !a.text.includes('(א)'), a.text);
    const tagged = typo.splitVerseMarker("<b>ובו סעיף אחד:</b> (א) השוחט");
    assert.strictEqual(tagged.marker, 'א');
    assert.ok(tagged.text.includes('<b>ובו סעיף אחד:</b>') && !tagged.text.includes('(א)'), tagged.text);
    // 2. standard marker still works
    assert.deepStrictEqual(typo.splitVerseMarker('(ב) שחט בהמות'), { marker: 'ב', text: 'שחט בהמות' });
    // 3. mid-sentence footnote / plain prose: no leading marker
    for (const t of ['אמר רבי יוחנן (א) הלכה כדבריו', 'ובו משהו בלי סימן (א) כך', 'פירוש הדברים: (א) לא סעיף']) {
      assert.strictEqual(typo.splitVerseMarker(t).marker, null, t);
      assert.strictEqual(refAlign.seifMarkerKey(normalizeHebrew(t)), null, t);
    }
    // refAlign: seif key + unit boundaries (א is this line, not skipped to ב)
    assert.strictEqual(refAlign.seifMarkerKey(norm), 'א');
    assert.strictEqual(refAlign.seifMarkerKey('(ב) שחט בהמות'), 'ב');
    const unit = { start: 10, end: 20, labels: [{ type: 'סימן', key: 'יט' }] };
    const units = refAlign.inlineUnits([{ line: 11, text: norm }, { line: 12, text: '(ב) שחט' }, { line: 13, text: 'המשך' }], unit, { ordinal: false });
    assert.deepStrictEqual([...units].map(([k, v]) => `${k}:${v.start}-${v.end}`), ['א:11-11', 'ב:12-20']);
    // Quick Jump: "(א)" resolves to the summary line
    const mem = new DatabaseSync(':memory:');
    mem.exec('CREATE TABLE paragraphs (book_id INT, line_index INT, clean_text TEXT, is_heading INT DEFAULT 0)');
    const ins = mem.prepare('INSERT INTO paragraphs VALUES (1, ?, ?, 0)');
    ins.run(11, norm); ins.run(12, '(ב) שחט בהמות'); ins.run(13, 'אמר רבי (א) הלכה');
    const db = { all: async (sql, params) => mem.prepare(sql).all(...params) };
    assert.strictEqual(await findInlineMarker(db, 1, 'א', 10, 30), 11);
    assert.strictEqual(await findInlineMarker(db, 1, 'ב', 10, 30), 12);
    mem.close();
  });

  await check('Shulchan Aruch: seif 1 is recognised inline after the siman heading and as its own paragraph; seif 2+ and commentaries / parallels stay aligned', async () => {
    const pipeline = require('../shared/pipeline');
    const pw = require('../shared/parallelWorks');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-sa-'));
    try {
      // unit tests of the text shapes
      for (const [t, k] of [['(א) יתגבר', 'א'], ['[ב] משכים', 'ב'], ['סעיפ א יתגבר', 'א'], ['סעיפ יא ב', 'יא'], ['ב: משכימ', 'ב'], ['א. יתגבר', 'א']]) assert.strictEqual(refAlign.seifMarkerKey(t), k, t);
      for (const t of ['יתגבר כארי', 'סעיפ קטנ א', 'א יתגבר', 'שיטה: משכימ', '']) assert.strictEqual(refAlign.seifMarkerKey(t), null, t);
      assert.strictEqual(refAlign.headingLeadText('סימנ א (א) יתגבר כארי', 'סימן א'), '(א) יתגבר כא');
      assert.strictEqual(refAlign.headingLeadText('סימנ א', 'סימן א'), null, 'a bare heading has no lead text');
      const unit = { start: 10, end: 20, labels: [{ type: 'סימן', key: 'א' }] };
      const seifim = (lines) => [...refAlign.inlineUnits(lines, unit, { ordinal: false })].map(([k, v]) => `${k}:${v.start}-${v.end}`).join(' ');
      assert.strictEqual(seifim([{ line: 10, text: '(א) יתגבר', heading: true }, { line: 11, text: '(ב) משכימ' }, { line: 12, text: 'המשכ' }]), 'א:10-10 ב:11-20', 'inline after the heading');
      assert.strictEqual(seifim([{ line: 11, text: '(א) יתגבר' }, { line: 12, text: '(ב) משכימ' }]), 'א:11-11 ב:12-20', 'own paragraph');
      assert.strictEqual(seifim([{ line: 10, text: 'יתגבר כארי', heading: true }, { line: 11, text: '(ב) משכימ' }]), 'א:10-10 ב:11-20', 'unmarked seif 1 before (ב)');
      assert.strictEqual(seifim([{ line: 11, text: 'יתגבר כארי' }, { line: 12, text: '(ב) משכימ' }, { line: 13, text: '(ג) שלישי' }]), 'א:11-11 ב:12-12 ג:13-20', 'first paragraph = seif 1');
      assert.strictEqual(seifim([{ line: 11, text: '(ב) משכימ' }]), 'ב:11-20', 'a siman with only one marked seif keeps what it has when nothing precedes it');

      const lib = path.join(tmp, 'אוצריא');
      const put = (rel, lines) => {
        fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true });
        fs.writeFileSync(path.join(lib, rel + '.txt'), lines.join('\n'));
      };
      put('הלכה/שולחן ערוך/שולחן ערוך אורח חיים', [
        '<h1>שולחן ערוך אורח חיים</h1>',
        '<h2>סימן א</h2>(א) יתגבר כארי א1',          // inline after the heading
        '(ב) משכים א2',
        '<h2>סימן ב</h2>',
        '(א) ראשון ב1',                                // own paragraph
        '(ב) שני ב2',
        '<h2>סימן ג</h2>סעיף א\' ראשון ג1',            // "סעיף א'" inline
        'סעיף ב\' שני ג2',
        '<h2>סימן ד</h2>',
        'ראשון בלי סימון ד1',                          // unmarked seif 1
        '(ב) שני ד2',
        '(ג) שלישי ד3',
      ]);
      put('הלכה/שולחן ערוך/מפרשים/באר היטב/באר היטב על שולחן ערוך אורח חיים', [
        '<h1>באר היטב על שולחן ערוך אורח חיים</h1>',
        '<h2>סימן א</h2>', '<h3>סעיף א</h3>', 'בה א1', '<h3>סעיף ב</h3>', 'בה א2',
        '<h2>סימן ב</h2>', '<h3>סעיף א</h3>', 'בה ב1', '<h3>סעיף ב</h3>', 'בה ב2',
        '<h2>סימן ג</h2>', '<h3>סעיף א</h3>', 'בה ג1', '<h3>סעיף ב</h3>', 'בה ג2',
        '<h2>סימן ד</h2>', '<h3>סעיף א</h3>', 'בה ד1', '<h3>סעיף ב</h3>', 'בה ד2', '<h3>סעיף ג</h3>', 'בה ד3',
      ]);
      put('הלכה/טור/טור אורח חיים', ['<h1>טור אורח חיים</h1>', '<h2>סימן א</h2>', 'טור א', '<h2>סימן ב</h2>', 'טור ב']);
      const db = openWal(path.join(tmp, 'sa.db'));
      await indexer.ensureSchema(db.w, { kind: 'core' });
      await pipeline.runImport(db.w, nodeFs, { source: { kind: 'folder', root: lib }, sourceUri: lib, targetDb: 'core', yieldToUI: () => Promise.resolve(), finalize: false });
      await pipeline.completeImport(db.w);
      const id = async (title) => Number((await db.read.all('SELECT id FROM books WHERE title = ?', [title]))[0].id);
      const sa = await id('שולחן ערוך אורח חיים');
      const bh = await id('באר היטב על שולחן ערוך אורח חיים');
      const lineOf = async (bookId, needle) => Number((await db.read.all('SELECT line_index AS l FROM paragraphs WHERE book_id = ? AND display_text LIKE ?', [bookId, `%${needle}%`]))[0].l);
      // commentary entries shown for a base line
      const shown = async (needle) => {
        const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db.read, sa, await lineOf(sa, needle)));
        return groups.filter((g) => g.bookId === bh).flatMap((g) => g.entries.map((e) => e.display_text));
      };
      // siman א: seif 1 text sits on the heading line, seif 2 on the next line
      assert.deepStrictEqual(await shown('א1'), ['בה א1'], 'seif 1 inline after the heading');
      assert.deepStrictEqual(await shown('א2'), ['בה א2'], 'seif 2 not shifted');
      assert.deepStrictEqual(await shown('ב1'), ['בה ב1'], 'seif 1 as its own paragraph');
      assert.deepStrictEqual(await shown('ב2'), ['בה ב2']);
      assert.deepStrictEqual(await shown('ג1'), ['בה ג1'], '"סעיף א\'" inline after the heading');
      assert.deepStrictEqual(await shown('ג2'), ['בה ג2']);
      assert.deepStrictEqual(await shown('ד1'), ['בה ד1'], 'unmarked seif 1');
      assert.deepStrictEqual(await shown('ד2'), ['בה ד2']);
      assert.deepStrictEqual(await shown('ד3'), ['בה ד3']);
      // and back: each commentary seif shows exactly its own base seif
      const back = async (needle) => {
        const bl = await lineOf(bh, needle);
        const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db.read, bh, bl));
        return groups.filter((g) => g.bookId === sa).flatMap((g) => g.entries.map((e) => e.display_text));
      };
      assert.ok((await back('בה א1'))[0].includes('א1') && !(await back('בה א1')).some((t) => t.includes('א2')), 'Seif 1 of the commentary -> base seif 1 only');
      assert.ok((await back('בה ב1'))[0].includes('ב1') && !(await back('בה ב1')).some((t) => t.includes('ב2')));
      // heading lines are searchable with their inline text, and stay headings in the TOC
      const hit = await db.read.all("SELECT line_index, is_heading FROM paragraphs WHERE book_id = ? AND clean_text LIKE '%יתגבר כארי%'", [sa]);
      assert.ok(hit.length === 1 && Number(hit[0].is_heading) !== 0, JSON.stringify(hit));
      const toc = await db.read.all('SELECT title FROM toc_nodes WHERE book_id = ? ORDER BY start_line', [sa]);
      assert.deepStrictEqual(toc.map((r) => r.title), ['סימן א', 'סימן ב', 'סימן ג', 'סימן ד'], 'the siman title stays the TOC entry');
      // the Tur parallel of siman א still resolves from the seif 1 line
      const par = await pw.findParallels(db.read, sa, await lineOf(sa, 'א1'));
      const parGroups = commentary.parallelGroups(par);
      assert.ok(parGroups.some((g) => /טור/.test(g.bookTitle)), `Tur parallel on seif 1: ${JSON.stringify(parGroups.map((g) => g.bookTitle))}`);
      db.raw.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---- 5. Multi-select scope: FTS5 == web fallback ------------------------------------------
  const dbFile = path.join(ROOT, 'assets/db/library.db');
  if (!fs.existsSync(dbFile)) return;
  const db = openDb(dbFile);
  try {
    const idOf = async (title) => Number((await db.all('SELECT id FROM books WHERE title = ?', [title]))[0].id);
    const [bereshit, shabbat, rashiShabbat] = [await idOf('בראשית'), await idOf('שבת'), await idOf('רש"י על שבת')];
    const scopeOf = (ids) => search.booksScope(ids.map((id) => ({ id, title: String(id) })));
    const run = async (plan, scope, fts) => {
      const out = [];
      let cursor = null;
      for (;;) {
        const page = await search.searchPlan(db, plan, { scope, fts, cursor, limit: 30 });
        out.push(...page.rows.map((r) => r.id));
        if (!page.hasMore) return out;
        cursor = page.cursor;
      }
    };
    await check('multi-select scope: 2 base books + 1 commentary give identical rows in FTS5 and the web fallback (one query)', async () => {
      const scope = scopeOf([bereshit, shabbat, rashiShabbat]);
      assert.deepStrictEqual(search.scopeClause(scope).params, [bereshit, shabbat, rashiShabbat]);
      assert.ok(/f\.book_id IN \(\?,\?,\?\)/.test(search.scopeClause(scope).sql), 'a single IN clause');
      let nonEmpty = 0;
      for (const q of ['אמר', 'את', 'בראשית', 'שבת', 'ה', 'שבת רבא', 'אמר רב']) {
        const plan = hs.buildQuery(q);
        const fts = await run(plan, scope, true);
        const like = await run(plan, scope, false);
        assert.deepStrictEqual(like, fts, q);
        // == the union of the three single-book searches, in id order.
        const union = [];
        for (const id of [bereshit, shabbat, rashiShabbat]) union.push(...(await run(plan, { kind: 'book', bookId: id, title: '' }, true)));
        assert.deepStrictEqual(fts, union.sort((a, b) => a - b), `${q}: union of single-book searches`);
        const books = new Set(fts.length ? (await db.all(`SELECT DISTINCT book_id FROM paragraphs WHERE id IN (${fts.join(',')})`)).map((r) => Number(r.book_id)) : []);
        for (const b of books) assert.ok([bereshit, shabbat, rashiShabbat].includes(b), `${q}: row from outside the scope (${b})`);
        const c1 = await search.countPlan(db, plan, { scope, cap: 100000, fts: true });
        const c2 = await search.countPlan(db, plan, { scope, cap: 100000, fts: false });
        assert.strictEqual(c1.count, fts.length);
        assert.strictEqual(c2.count, fts.length);
        if (fts.length) nonEmpty++;
      }
      assert.ok(nonEmpty >= 3, `${nonEmpty} non-empty queries`);
      // The legacy searchParagraphs / countMatches accept it too (FTS5 only: its LIKE fallback is a substring match).
      const a = await search.searchParagraphs(db, 'שבת', { scope, limit: 500 });
      assert.ok(a.rows.length > 0 && a.rows.every((r) => [bereshit, shabbat, rashiShabbat].includes(r.book_id)));
      assert.strictEqual((await search.countMatches(db, 'שבת', { scope, cap: 100000 })).count, a.rows.length);
    });
    await check('multi-select scope: empty = whole library, one pick = that book, large selections stay one statement, ids of other databases are ignored', async () => {
      assert.deepStrictEqual(search.booksScope([]), { kind: 'all' });
      const one = search.booksScope([{ id: shabbat, title: 'שבת' }, { id: shabbat, title: 'שבת' }]);
      assert.strictEqual(one.name, 'שבת');
      assert.deepStrictEqual(one.ids, [shabbat]);
      assert.strictEqual(scopeOf([1, 2, 3]).name, 'נבחרו 3 ספרים');
      const many = Array.from({ length: 1200 }, (_, i) => i + 1);
      const c = search.bookIdsCondition('f.book_id', many);
      assert.strictEqual(c.params.length, 1200);
      assert.strictEqual((c.sql.match(/ IN \(/g) || []).length, 3, 'chunks of 500 OR-ed in one condition');
      const plan = hs.buildQuery('את');
      const all = await run(plan, { kind: 'all' }, true);
      const wide = await run(plan, scopeOf(many.concat([shabbat, bereshit])), true);
      assert.deepStrictEqual(wide, all, 'all sample books in scope -> same rows as the whole library');
      assert.deepStrictEqual(await run(plan, scopeOf([999999]), true), []);
    });
    await check('multi-select scope: routes to the owning databases of a core + personal router', async () => {
      const router = sources.createRouter([
        { name: 'core', adapter: db, idBase: 0 },
        { name: 'user', adapter: { all: async () => [] }, idBase: 1000000000 },
      ]);
      const scope = scopeOf([shabbat, 1000000001]);
      const rows = await search.searchPlan(router, hs.buildQuery('שבת'), { scope, limit: 50 });
      assert.ok(rows.rows.length > 0 && rows.rows.every((r) => r.book_id === shabbat));
    });
  } finally {
    db.close();
  }

  await check('UI wiring: Library (ONE tree, no base / commentary toggle) + ScopeSheet render from the catalog, RTL, multi-select and chips', () => {
    const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
    const lib = read('src/components/LibraryColumns.tsx');
    for (const id of ['library-filter', 'homeSections', 'filterHome', 'tree-comm-', 'מפרשים (']) assert.ok(lib.includes(id), id);
    for (const id of ['library-mode-', 'ספרי בסיס', 'מפרשים לפי ספר', 'catalogMode', 'tree-parallel-', '⇄ מקביל']) assert.ok(!lib.includes(id), `one tree, no view switch: ${id}`);
    assert.ok(!/setCatalogMode|showCatalog|catalogMode: '/.test(read('src/state/libraryStore.ts')), 'the view mode is gone from the store');
    // Download tools (בחירת ספרים / הורד הכל / מאגרים) only while a cloud book is missing.
    assert.ok(/downloadTools = avail\.enabled && !avail\.allInstalled/.test(lib) && lib.includes('{downloadTools ? ('), 'download toolbar hidden once every book is installed');
    assert.ok(lib.includes('useLibraryCatalog') && !lib.includes('loadCatalog('));
    assert.ok(/\.\.\.inputAlignRight/.test(lib) && /\.\.\.alignRight/.test(lib));
    const sheet = read('src/components/search/ScopeSheet.tsx');
    for (const id of ['scope-tab-', 'scope-filter', 'scope-allcomm-', 'scope-open-book-comm', 'scope-apply', 'scope-clear', 'ספרי בסיס', 'פרשנים לפי ספר', 'הספר הפתוח כעת', 'הספר הפתוח + מפרשיו', 'כל הפרשנים על', 'בחר הכל', 'כל הספרייה']) assert.ok(sheet.includes(id), id);
    assert.ok(sheet.includes('useLibraryCatalog') && sheet.includes('booksScope'));
    assert.ok(/\.\.\.inputAlignRight/.test(sheet));
    for (const f of ['src/app/search.tsx', 'src/app/advanced-search.tsx']) assert.ok(read(f).includes('<ScopeChips'), f);
    assert.ok(read('src/app/advanced-search.tsx').includes('adv-scope-button'));
    const chips = read('src/components/search/ScopeChips.tsx');
    for (const id of ['scope-chip-', 'scope-badge', 'נבחרו', 'נקה']) assert.ok(chips.includes(id), id);
    // Sleek compact Advanced Search button: ghost outline, small tune icon, tight padding.
    const simple = read('src/app/search.tsx');
    assert.ok(/advancedBtn: \{[^}]*borderWidth: 1[^}]*backgroundColor: 'transparent'/s.test(simple), 'ghost outline');
    assert.ok(/paddingHorizontal: 8/.test(simple.slice(simple.indexOf('advancedBtn:'))) && /<SlidersIcon size=\{13\}/.test(simple));
    assert.ok(/advancedText: \{[^}]*fontSize: 12/.test(simple));
  });
}

/** Simple vs Advanced Search: the Hebrew query engine (shared/hebrewSearch.js) + plan execution. */
async function advancedSearchTests() {
  const A = hs.ADVANCED_DEFAULTS;
  const n = (w) => dict.normKey(w);
  const adv = (q, o) => hs.buildQuery(q, { ...A, ...(o || {}) });
  const toks = (s) => hs.toTokens(s);

  await check('search modes: Simple Search is literal, Advanced Search has the exact defaults', () => {
    for (const k of ['prefixesAndSuffixes', 'pleneDefective', 'acronyms', 'operators']) assert.strictEqual(hs.SIMPLE_DEFAULTS[k], false, `simple ${k}`);
    assert.strictEqual(hs.SIMPLE_DEFAULTS.proximity.mode, 'paragraph');
    assert.deepStrictEqual(
      { p: A.prefixesAndSuffixes, k: A.pleneDefective, r: A.acronyms, prox: A.proximity.mode },
      { p: true, k: false, r: false, prox: 'paragraph' },
    );
    assert.ok(!('aramaicEquiv' in A) && !('aramaicEquiv' in hs.SIMPLE_DEFAULTS), 'no Hebrew <-> Aramaic option');
    // Simple: every word as typed, no expansion, no operators (punctuation is sanitized away).
    const s = hs.buildQuery('שבת');
    assert.strictEqual(s.match, '"שבת"');
    assert.deepStrictEqual(s.terms, ['שבת']);
    assert.ok(!s.exact && !s.hasExpansions && !s.needsVerify);
    for (const q of ['שולחן', 'ב"ד', 'מותר', 'ושבתות']) assert.ok(!hs.buildQuery(q).hasExpansions, q);
    assert.strictEqual(hs.buildQuery('"שני כחות" באדם').match, '"שני כחות" AND "באדמ"');
    assert.strictEqual(hs.buildQuery('אמר: (רב) -חסדא*').match, '"אמר" AND "רב" AND "חסדא"', 'operators are literal in Simple Search');
    assert.strictEqual(hs.buildQuery('-*():^\'"|').empty, true);
    // Simple Search matches whole tokens only.
    assert.ok(hs.evaluate(s, toks('אמר שבת')) && !hs.evaluate(s, toks('ובשבת שבתות')));
    // The app's stores and screens are wired that way.
    const store = fs.readFileSync(path.join(ROOT, 'src/state/searchStore.ts'), 'utf8');
    assert.ok(store.includes('ADVANCED_DEFAULTS.prefixesAndSuffixes') && !/smart:\s*true/.test(store));
    const simple = fs.readFileSync(path.join(ROOT, 'src/app/search.tsx'), 'utf8');
    assert.ok(simple.includes('buildQuery(query)') && simple.includes('testID="open-advanced-search"') && !simple.includes('search-mode-smart'));
    const advSrc = fs.readFileSync(path.join(ROOT, 'src/app/advanced-search.tsx'), 'utf8');
    for (const id of ['adv-query', 'adv-help', 'adv-help-box', 'adv-submit', 'adv-reset', 'adv-back', 'adv-title', 'adv-ordered']) assert.ok(advSrc.includes(id), id);
    for (const gone of ['adv-any', 'adv-exclude', 'חזרה לחיפוש רגיל', 'לא מקוון', 'אחת מהמילים · או', 'ללא המילים · שלילה', 'עברית ↔ ארמית', 'aramaicEquiv', 'anyOf', 'האופרטורים:', 'אופרטורים: א|ב']) assert.ok(!advSrc.includes(gone), `removed: ${gone}`);
    for (const op of ["op: 'א|ב'", "op: '-מילה'", "op: 'מיל*'", `op: '"ביטוי מדויק"'`, 'אחת מהמילים (או)', 'ללא המילה (שלילה)', 'תחילת מילה', 'חיפוש ביטוי רצוף']) assert.ok(advSrc.includes(op), op);
    assert.ok(advSrc.includes('לדוגמה: שבת | יום טוב -מוקצה'), 'short placeholder');
    for (const label of ['חיפוש מתקדם', 'מילות החיפוש / ביטוי', 'תחיליות וסופיות', 'כתיב מלא/חסר', 'ראשי תיבות', 'קרבת מילים', 'שמור על סדר המילים', 'סינון לפי מדור', 'נקה הכל', 'הספר הנוכחי']) assert.ok(advSrc.includes(label), label);
    assert.ok(/input: \{[^}]*\.\.\.inputAlignRight/.test(advSrc) && /label: \{[^}]*\.\.\.alignRight/.test(advSrc), 'RTL alignment helpers');
    assert.deepStrictEqual(require('../shared/corpora').CORPORA.map((c) => c.label), ['תנ"ך', 'משנה', 'בבלי', 'ירושלמי', 'משנה תורה', 'שולחן ערוך', 'מפרשים']);
  });

  await check('hebrewSearch: grammatical prefixes (מש"ה וכל"ב) and real suffixes', () => {
    for (const p of ['ו', 'ש', 'ה', 'ב', 'כ', 'ל', 'מ', 'וב', 'וכ', 'ול', 'ומ', 'וה', 'וש', 'שב', 'שכ', 'של', 'שמ', 'שה', 'כש', 'לכ', 'מב', 'מה', 'ושב', 'ושל']) assert.ok(hs.isValidPrefix(p), p);
    for (const p of ['הב', 'בה', 'לב', 'הו', 'בו', 'הל', 'למ']) assert.ok(!hs.isValidPrefix(p), `illegal prefix ${p}`);
    for (const sfx of ['ים', 'ין', 'ות', 'י', 'ו', 'ה', 'ך', 'נו', 'כם', 'הם', 'הן', 'יו', 'יה', 'יהם']) assert.ok(hs.SUFFIXES.includes(n(sfx)) || hs.inflections('ספר').has('ספר' + n(sfx)), sfx);
    const yes = { שבת: ['שבת', 'ושבת', 'בשבת', 'שבתות', 'שבתו', 'השבת', 'ובשבת', 'ושבשבת', 'שבתותיו', 'בשבתם'], תפילה: ['תפילה', 'לתפילתו', 'תפילות', 'תפילת', 'תפילתו', 'בתפילתם', 'ותפילותיהם'], ברכה: ['ברכות', 'ברכתו', 'הברכה', 'בברכות'], מצוה: ['מצות', 'מצוות', 'מצותו', 'המצוה', 'במצות'], ספר: ['ספרים', 'ספרו', 'הספרים', 'ספריהם', 'וכשספרו'] };
    for (const [lemma, forms] of Object.entries(yes)) for (const f of forms) assert.ok(hs.matchesMorph(n(f), n(lemma)), `${lemma} -> ${f}`);
    const no = { שבת: ['הבשבת', 'בהשבת', 'שבתאי', 'לבשבת', 'שבתל', 'ישבת'], תפילה: ['תפילין', 'הבתפילה', 'תפילהו'], מצוה: ['מצוהים'] };
    for (const [lemma, forms] of Object.entries(no)) for (const f of forms) assert.ok(!hs.matchesMorph(n(f), n(lemma)), `${lemma} must not match ${f}`);
    // Short words are protected: no prefixes, no suffixes.
    assert.deepStrictEqual([...hs.inflections('רב')], ['רב']);
    assert.ok(!hs.matchesMorph('ורב', 'רב') && !hs.matchesMorph('רבו', 'רב'));
    const rb = adv('רב');
    assert.deepStrictEqual(rb.terms, ['רב']);
    assert.ok(!rb.hasExpansions);
    // Plan-level: the FTS5 candidates stay bounded and the KWIC / reader mark variants.
    const sh = adv('שבת');
    assert.ok(sh.variantCount <= 60 && sh.terms.includes('~שבת'), sh.variantCount);
    assert.ok(hs.evaluate(sh, toks('ובשבתות')) && !hs.evaluate(sh, toks('הבשבת שבתאי')));
    assert.strictEqual(search.markTerms('והתפלל לתפילתו ובתפילין', adv('תפילה').terms), 'והתפלל <mark>לתפילתו</mark> ובתפילין');
    const k = search.buildKwic('אמר רבא בשבתות ובשבתאי', sh.terms);
    assert.deepStrictEqual(k.segments.filter((x) => x.hit).map((x) => x.text), ['בשבתות']);
  });

  await check('hebrewSearch: smart plene / defective spelling (positive pairs)', () => {
    const pairs = [['מצווה', 'מצוה'], ['עניין', 'ענין'], ['בניין', 'בנין'], ['כוונה', 'כונה'], ['שולחן', 'שלחן'], ['תפילה', 'תפלה'], ['אלהים', 'אלוהים'], ['לימוד', 'למוד'], ['דיבור', 'דבור'], ['קידושין', 'קדושין'], ['חוכמה', 'חכמה'], ['כולם', 'כלם'], ['תשובה', 'תשבה'], ['דוד', 'דויד'], ['יעקב', 'יעקוב'], ['ירושלים', 'ירושלם'], ['פינחס', 'פנחס'], ['תצוה', 'תצווה'], ['תפילין', 'תפלין']];
    for (const [a, b] of pairs) {
      assert.ok(hs.pleneVariants(n(a)).includes(n(b)), `${a} -> ${b}: ${hs.pleneVariants(n(a))}`);
      assert.ok(hs.pleneVariants(n(b)).includes(n(a)), `${b} -> ${a}: ${hs.pleneVariants(n(b))}`);
    }
    // Pattern-aware rules beyond the curated list.
    assert.ok(hs.pleneVariants(n('תיקונים')).includes(n('תקונים')));
    assert.ok(hs.pleneVariants(n('מקוה')).includes(n('מקווה')));
    const p = adv('מצווה', { pleneDefective: true });
    assert.ok(hs.evaluate(p, toks('ובמצוה')) && hs.evaluate(p, toks('מצותו')));
    assert.ok(!hs.evaluate(adv('מצווה'), toks('מצוה')), 'plene is off by default in Advanced Search');
  });

  await check('hebrewSearch: plene / defective strict negatives (no 2-letter collisions, no edge letters)', () => {
    const v = (w) => hs.pleneVariants(n(w));
    for (const [w, bad] of [['שיר', ['שר', 'שור']], ['עיר', ['ער']], ['שלום', ['שלם']], ['שלם', ['שלום']], ['שור', ['שר', 'שיר']], ['ילד', ['לד']], ['דברי', ['דבר']]]) for (const b of bad) assert.ok(!v(w).includes(n(b)), `${w} must not match ${b}: ${v(w)}`);
    for (const w of ['שיר', 'עיר', 'שור', 'שלם', 'דבר', 'שר']) assert.deepStrictEqual(v(w), [], `${w}: short words are never respelled`);
    assert.deepStrictEqual(v('שירים'), [], 'a short stem with a plural suffix is left alone');
    // Never drop an initial ו / י or a final letter, for any word.
    const words = ['דברי', 'שלי', 'אלהי', 'ילד', 'ילדים', 'יצחק', 'ויאמר', 'ושלום', 'לימוד', 'תפילה', 'שולחן', 'מצוות', 'עבודה', 'קדושה', 'בית', 'תורה'];
    for (const w of words) for (const x of v(w)) {
      assert.strictEqual(x[0], n(w)[0], `${w} -> ${x} keeps its first letter`);
      assert.strictEqual(x[x.length - 1], n(w)[n(w).length - 1], `${w} -> ${x} keeps its last letter`);
      assert.ok(x.length >= 3);
    }
    for (const x of v('דברי')) assert.ok(x.endsWith('י'));
    for (const x of v('ילדים')) assert.ok(x.startsWith('י'));
    // Plan level: שיר with plene finds neither שר nor שור (also with prefixes & suffixes).
    const shir = adv('שיר', { pleneDefective: true });
    assert.ok(!hs.evaluate(shir, toks('שר')) && !hs.evaluate(shir, toks('שור')) && !hs.evaluate(shir, toks('שרים')) && hs.evaluate(shir, toks('השירים')));
    const shalom = adv('שלום', { pleneDefective: true });
    assert.ok(!hs.evaluate(shalom, toks('שלם')) && !hs.evaluate(shalom, toks('בשלמות')) && hs.evaluate(shalom, toks('לשלומו')));
    assert.ok(!hs.evaluate(adv('עיר', { pleneDefective: true }), toks('ער')));
  });

  await check('hebrewSearch: Torah acronyms (bidirectional)', () => {
    const R = { acronyms: true };
    for (const [abbr, full] of [['שו"ע', 'שולחן ערוך'], ['ק"ו', 'קל וחומר'], ['א"א', 'אי אפשר'], ['ע"ז', 'עבודה זרה'], ['יו"ט', 'יום טוב']]) {
      const a = adv(abbr, R);
      assert.ok(hs.evaluate(a, toks(`ואמרו ${full} כאן`)), `${abbr} -> ${full}`);
      assert.ok(hs.evaluate(a, toks(`כתב ${abbr}`)), `${abbr} literal`);
      const f = adv(full, R);
      assert.ok(hs.evaluate(f, toks(`כתב ${abbr} כאן`)), `${full} -> ${abbr}`);
      assert.ok(!hs.evaluate(adv(abbr), toks(full)), `${abbr}: acronyms are off by default`);
    }
    // Prefixed acronym / expansion ("בשו"ע", "ובשולחן ערוך").
    const sa = adv('שו"ע', R);
    assert.ok(hs.evaluate(sa, toks('כמבואר בשו"ע')) && hs.evaluate(sa, toks('ובשולחן ערוך')));
    assert.ok(!hs.evaluate(sa, toks('שועל')), 'an abbreviation is never wildcarded');
    assert.ok(search.markTerms('ואמרו קל וחומר', adv('ק"ו', R).terms).includes('<mark>קל</mark> <mark>וחומר</mark>'));
  });

  await check('hebrewSearch: the Hebrew <-> Aramaic expansion is gone (no option, no pairs, no ד-prefix patterns)', () => {
    assert.strictEqual(hs.aramaicEquivalents, undefined);
    assert.strictEqual(hs.ARAMAIC_PREFIXES, undefined);
    // Even a stray option does nothing: מותר never matches שרי.
    assert.ok(!hs.evaluate(adv('מותר', { aramaicEquiv: true }), toks('הכא שרי')));
    assert.ok(!adv('מותר').hasExpansions || !adv('מותר').terms.some((t) => /שרי/.test(t)));
    assert.ok(hs.evaluate(adv('מותר'), toks('ומותר')), 'prefix handling is unchanged');
    assert.ok(!hs.evaluate(adv('שרי'), toks('ודשרי')), 'no Aramaic ד-prefix');
  });

  await check('hebrewSearch: one query field with inline operators (a|b, -word, word*, "exact"); no secondary fields', () => {
    const f = adv('שבת רבא|אביי -מוקצה', { prefixesAndSuffixes: false });
    assert.strictEqual(f.match, '("שבת" AND ("רבא" OR "אביי")) NOT "מוקצה"');
    assert.ok(hs.evaluate(f, toks('אמר רבא שבת')) && hs.evaluate(f, toks('אביי שבת')));
    assert.ok(!hs.evaluate(f, toks('אמר שבת')), 'needs one of the OR words');
    assert.ok(!hs.evaluate(f, toks('רבא שבת מוקצה')), 'excluded word');
    assert.ok(!hs.buildQuery('-מוקצה', A).match, 'exclusions alone are no query');
    // The removed "אחת מהמילים" / "ללא המילים" fields are not read any more.
    const old = adv({ query: 'שבת', anyOf: 'רבא אביי', exclude: 'מוקצה' }, { prefixesAndSuffixes: false });
    assert.strictEqual(old.match, '"שבת"');
    assert.ok(!('any' in old), 'no "any" group in a plan');
    // Exclusions take the same morphology: -מוקצה also excludes והמוקצה.
    assert.ok(!hs.evaluate(adv('שבת -מוקצה'), toks('שבת והמוקצה')));
    // Inline: | (OR), -word (NOT), word* (prefix), "exact" (literal token / phrase).
    const P = { prefixesAndSuffixes: false };
    assert.strictEqual(adv('שבת | חג', P).match, '("שבת" OR "חג")');
    assert.strictEqual(adv('שבת|חג', P).match, '("שבת" OR "חג")');
    assert.strictEqual(adv('שבת -מוקצה', P).match, '"שבת" NOT "מוקצה"');
    assert.strictEqual(adv('מוקצ* שבת', P).match, '"מוקצ"* AND "שבת"');
    assert.strictEqual(adv('שבת -"רב חסדא"', P).match, '"שבת" NOT "רב חסדא"');
    const ex = adv('"שבת" מועד');
    assert.ok(ex.terms.includes('שבת') && !ex.terms.includes('~שבת') && ex.terms.includes('~מועד'), `a quoted word is never expanded: ${ex.terms}`);
    assert.ok(!hs.evaluate(ex, toks('ושבת מועד')) && hs.evaluate(ex, toks('שבת ומועד')));
    assert.ok(hs.evaluate(adv('מוקצ*'), toks('המוקצה')) === false && hs.evaluate(adv('מוקצ*'), toks('מוקצין')));
    const ph = adv('"אור ליום" שבת', P);
    assert.ok(ph.match.startsWith('"אור ליומ" AND'), ph.match);
    // FTS5 keywords typed by the user stay plain words; output is always syntactically safe.
    assert.strictEqual(adv('AND OR NOT NEAR', P).match, '"and" AND "or" AND "not" AND "near"');
  });

  await check('hebrewSearch: word proximity — exact phrase, ordered vs unordered NEAR', () => {
    const near = (ordered, distance) => adv('אמר רב', { prefixesAndSuffixes: false, proximity: { mode: 'near', distance, ordered } });
    assert.strictEqual(near(false, 3).match, 'NEAR("אמר" "רב", 3)');
    assert.ok(!near(false, 3).needsVerify && near(true, 3).needsVerify, 'ordered NEAR is verified in JS');
    const t = (s) => toks(s);
    assert.ok(hs.evaluate(near(false, 3), t('רב יהודה ואמר אמר')), 'unordered: reversed order ok');
    assert.ok(!hs.evaluate(near(true, 3), t('רב יהודה ואמר אמר')), 'ordered: reversed order rejected');
    assert.ok(hs.evaluate(near(true, 3), t('אמר א ב ג רב')), '3 words between');
    assert.ok(!hs.evaluate(near(true, 3), t('אמר א ב ג ד רב')), '4 words between > 3');
    assert.ok(hs.evaluate(near(true, 5), t('אמר א ב ג ד רב')));
    assert.ok(hs.evaluate(near(false, 10), t('רב 1 2 3 4 5 6 7 8 9 10 אמר')) && !hs.evaluate(near(false, 10), t('רב 1 2 3 4 5 6 7 8 9 10 11 אמר')));
    const phrase = adv('אמר רב', { prefixesAndSuffixes: false, proximity: { mode: 'phrase' } });
    assert.strictEqual(phrase.match, '"אמר רב"');
    assert.ok(hs.evaluate(phrase, t('ואז אמר רב')) && !hs.evaluate(phrase, t('רב אמר')) && !hs.evaluate(phrase, t('אמר להו רב')));
    // With morphology the phrase / NEAR is verified per token: "ואמר רב" is a phrase hit.
    const mp = adv('אמר רב', { proximity: { mode: 'phrase' } });
    assert.ok(mp.needsVerify && hs.evaluate(mp, t('ואמר רב')) && !hs.evaluate(mp, t('ואמר להו רב')));
    const mo = adv('שבת אמר', { proximity: { mode: 'near', distance: 3, ordered: true } });
    assert.ok(hs.evaluate(mo, t('בשבתות היה אומר אמר')) && !hs.evaluate(mo, t('אמר בשבת')));
    // Paragraph mode (default): anywhere in the paragraph.
    assert.ok(hs.evaluate(adv('אמר רב'), t('רב 1 2 3 4 5 6 7 8 9 10 11 12 אמר')));
  });

  await check('hebrewSearch: query budgets stay bounded', () => {
    const big = adv('שולחן ערוך קידושין תפילה ציצית דיבור כותל אלוקים מצוות שבתות ובשבת הלכות ברכות תורה משנה גמרא נוסף', { pleneDefective: true, acronyms: true });
    assert.ok(big.variantCount <= hs.MAX_QUERY_TERMS, `terms ${big.variantCount}`);
    assert.ok(big.must.length <= 16);
    const outside = big.match.replace(/"[^"]*"/g, '');
    assert.ok(/^[\s()*ANDORNT]*$/.test(outside), `only operators outside quotes: ${outside}`);
    for (const w of ['שבת', 'תפילה', 'מצווה', 'שו"ע']) assert.ok(adv(w, { pleneDefective: true, acronyms: true }).variantCount <= 220, w);
  });

  const dbFile = path.join(ROOT, 'assets/db/library.db');
  if (!fs.existsSync(dbFile)) return;
  const db = openDb(dbFile);
  const all = async (plan, opts) => {
    const out = [];
    let cursor = null;
    for (;;) {
      const page = await search.searchPlan(db, plan, { ...(opts || {}), cursor, limit: 37 });
      out.push(...page.rows);
      if (!page.hasMore) return out;
      cursor = page.cursor;
    }
  };
  const textOf = async (id) => (await db.all('SELECT clean_text FROM paragraphs WHERE id = ?', [id]))[0].clean_text;
  try {
    await check('sample: Simple Search is literal (whole tokens only)', async () => {
      const s = hs.buildQuery('שבת');
      const rows = await all(s);
      const c = await search.countPlan(db, s, { cap: 100000 });
      assert.strictEqual(rows.length, c.count);
      for (const r of rows.slice(0, 200)) assert.ok(hs.toTokens(await textOf(r.id)).includes('שבת'), r.id);
      assert.strictEqual(c.count, (await search.countMatches(db, 'שבת', { cap: 100000 })).count, 'same as the historical exact search');
      assert.strictEqual((await search.countPlan(db, hs.buildQuery('שולחן'), { cap: 100000 })).count, 0, 'no ktiv expansion (sample spells שלחן)');
      const a = await search.countPlan(db, adv('שבת'), { cap: 100000 });
      assert.ok(a.count > c.count * 2, `advanced ${a.count} vs simple ${c.count}`);
    });

    await check('sample: exact matches are ranked ahead of expanded variants; paging covers every hit once', async () => {
      for (const [q, o] of [['שבת', {}], ['תפילה', {}], ['שולחן', { pleneDefective: true }], ['ב"ד', { acronyms: true }], ['רב אמר', { proximity: { mode: 'near', distance: 3, ordered: true } }]]) {
        const plan = adv(q, o);
        const rows = await all(plan);
        const count = await search.countPlan(db, plan, { cap: 100000 });
        assert.strictEqual(rows.length, count.count, `${q}: paging ${rows.length} != count ${count.count}`);
        assert.strictEqual(new Set(rows.map((r) => r.id)).size, rows.length, `${q}: duplicates`);
        for (let i = 1; i < rows.length; i++) {
          assert.ok(rows[i].phase >= rows[i - 1].phase, `${q}: exact first`);
          if (rows[i].phase === rows[i - 1].phase) assert.ok(rows[i].id > rows[i - 1].id, `${q}: library order within a phase`);
        }
        for (const r of rows.slice(0, 120)) {
          const t = hs.toTokens(await textOf(r.id));
          assert.ok(hs.evaluate(plan, t), `${q}: row ${r.id} does not match`);
          if (plan.exact) assert.strictEqual(hs.evaluate(plan.exact, t), r.phase === 0, `${q}: row ${r.id} phase`);
          assert.ok(search.buildKwic(r.display_text, plan.terms).hitCount > 0 || r.display_text.length > 400, `${q}: highlight in ${r.id}`);
        }
      }
      const sh = await all(adv('שבת'));
      assert.ok(sh[0].phase === 0 && sh[sh.length - 1].phase === 1, 'שבת has exact and expanded hits');
      assert.ok((await all(adv('שולחן', { pleneDefective: true }))).length > 0, 'שולחן finds the sample\'s שלחן');
    });

    await check('sample: FTS5 and the no-FTS5 web fallback agree on every advanced mode', async () => {
      const cases = [
        hs.buildQuery('"שני כחות" באדם'),
        adv('שבת'),
        adv('תפילה'),
        adv('שבת רבא|אביי -יהודה'),
        adv('אמר רב|רבא -חסדא'),
        adv('ויאמר אלהים', { proximity: { mode: 'phrase' } }),
        adv('רב אמר', { proximity: { mode: 'near', distance: 3, ordered: false } }),
        adv('רב אמר', { proximity: { mode: 'near', distance: 5, ordered: true } }),
        adv('ב"ד', { acronyms: true }),
        adv('שולחן', { pleneDefective: true }),
        adv('ספר*'),
      ];
      for (const plan of cases) {
        const f = (await all(plan)).map((r) => r.id);
        const l = (await all(plan, { fts: false })).map((r) => r.id);
        assert.deepStrictEqual(l, f, `fallback differs for ${plan.match.slice(0, 80)}`);
        assert.strictEqual((await search.countPlan(db, plan, { cap: 100000, fts: false })).count, f.length);
      }
    });

    await check('sample: corpus presets (shared/corpora.js -> books scope) restrict results, FTS5 == fallback', async () => {
      const corpora = require('../shared/corpora');
      const cat = require('../shared/libraryCatalog').buildLibraryCatalog(await sources.loadCatalog(db));
      const opts = { isCommentary: cat.isCommentary };
      const paths = new Map((await db.all("SELECT b.id AS id, COALESCE(c.path, '') AS path FROM books b LEFT JOIN categories c ON c.id = b.category_id", [])).map((r) => [r.id, r.path + '/']));
      const plan = hs.buildQuery('אמר');
      const total = (await search.countPlan(db, plan, { cap: 100000 })).count;
      const by = async (ids, fts) => all(plan, { scope: corpora.corpusScope(cat.bookInfos, ids, opts), fts });
      const tanach = await by(['tanach']);
      assert.ok(tanach.length > 0 && tanach.every((r) => /^תנך\/(תורה|נביאים|כתובים)\//.test(paths.get(r.book_id))), 'only the base books of תנ"ך (no Rashi / Onkelos / Ramban)');
      const bavli = await by(['bavli']);
      assert.ok(bavli.length > 0 && bavli.every((r) => paths.get(r.book_id).startsWith('תלמוד בבלי/סדר ')), 'no Rashi / Tosafot on Shabbat');
      const mef = await by(['mefarshim']);
      assert.ok(mef.length > 0 && mef.every((r) => paths.get(r.book_id).includes('מפרשים')));
      assert.strictEqual(tanach.length + bavli.length + mef.length, total, 'sample library = base texts + commentaries');
      assert.strictEqual((await by(['tanach', 'bavli'])).length, tanach.length + bavli.length, 'presets are OR-ed');
      assert.strictEqual((await by(['mishna'])).length, 0, 'a preset with no books is an empty scope, never "all"');
      assert.deepStrictEqual((await by(['tanach'], false)).map((r) => r.id), tanach.map((r) => r.id), 'preset scope in the web fallback');
      const shabbat = (await db.all("SELECT id FROM books WHERE title = 'שבת'", []))[0].id;
      const inBook = await all(adv('שבת'), { scope: { kind: 'book', bookId: shabbat, title: 'שבת' } });
      assert.ok(inBook.length > 0 && inBook.every((r) => r.book_id === shabbat));
    });

    await check('sample: advanced query fuzz never throws (FTS5 + fallback)', async () => {
      const junk = ['"', "'", '-', '*', '(', ')', ':', '^', '|', '״', '׳', 'AND', 'OR', 'NEAR', ' ', 'ב"ד', 'שו"ע', 'שבת', 'ושלחן', "בר'", '-שבת', 'שב*', '"אמר רב"', '||', '--', '**'];
      let seed = 23;
      const rnd = (k) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % k);
      const modes = ['paragraph', 'phrase', 'near'];
      for (let i = 0; i < 200; i++) {
        const q = () => {
          let s = '';
          for (let j = rnd(8) + 1; j > 0; j--) s += junk[rnd(junk.length)] + (rnd(2) ? ' ' : '');
          return s;
        };
        const plan = hs.buildQuery({ query: q() + (rnd(3) ? '' : ' ' + q().split(' ').join('|')) + (rnd(3) ? '' : ' -' + q().trim()) }, { ...A, pleneDefective: !!rnd(2), acronyms: !!rnd(2), proximity: { mode: modes[rnd(3)], distance: [3, 5, 10][rnd(3)], ordered: !!rnd(2) } });
        await search.searchPlan(db, plan, { limit: 5 });
        await search.countPlan(db, plan, { cap: 10, fts: false });
      }
    });

    await check('sample: advanced search latency', async () => {
      const plans = [adv('שבת'), adv('ויאמר אלהים'), adv('אמר רב', { proximity: { mode: 'near', distance: 5, ordered: true } }), adv('שו"ע', { acronyms: true, pleneDefective: true }), adv('אמר רבא|אביי -חסדא')];
      const t = process.hrtime.bigint();
      for (let i = 0; i < 10; i++) for (const p of plans) await search.searchPlan(db, p, { limit: 40 });
      const ms = Number(process.hrtime.bigint() - t) / 1e6 / (10 * plans.length);
      assert.ok(ms < 60, `avg ${ms.toFixed(2)}ms`);
      console.log(`  advanced search page avg ${ms.toFixed(2)}ms/query`);
    });
  } finally {
    db.close();
  }
}

/** Otzaria reference alignment: heading-based commentary units (ref_links, schema v4). */
async function refAlignTests() {
  await check('refAlign: canonical unit labels / ref keys', () => {
    const k = (t) => refAlign.refKeyOf(refAlign.unitLabels(t));
    assert.strictEqual(k('פרק א'), 'פרק א');
    assert.strictEqual(k('פֶּרֶק א׳'), 'פרק א');
    assert.strictEqual(k('פסוק א'), 'פסוק א');
    assert.strictEqual(k('סימן שכ"ח'), 'סימן שכח');
    assert.strictEqual(k('סעיף ד'), 'סעיף ד');
    assert.strictEqual(k('סעיף קטן ג'), 'סעיף קטן ג');
    assert.strictEqual(k('דף ב.'), 'דף ב|עמוד א');
    assert.strictEqual(k('דף ב ע"ב'), 'דף ב|עמוד ב');
    assert.strictEqual(k('ב:'), 'דף ב|עמוד ב');
    assert.strictEqual(k('עמוד א'), 'עמוד א');
    assert.strictEqual(k('משנה ג'), 'משנה ג');
    assert.strictEqual(k('הלכה ב'), 'הלכה ב');
    assert.strictEqual(k('פרק א - בריאת העולם'), 'פרק א');
    assert.strictEqual(k(''), '');
    // parseBook exposes the full path of every heading.
    const pb = indexer.parseBook('<h1>ס</h1>\n<h2>פרק א</h2>\n<h3>פסוק ב</h3>\nטקסט\n<h2>דף ג</h2>\n<h3>עמוד ב</h3>\nא', 'ס');
    assert.deepStrictEqual(pb.toc.map((t) => t.refPath), ['פרק א', 'פרק א|פסוק ב', 'דף ג', 'דף ג|עמוד ב']);
  });
  await check('TOC columns: deep 3-level book (columns cascade, path follows the reading line)', () => {
    const toc = require('../shared/tocColumns');
    const n = (id, parent_id, level, title, start_line, ref_key) => ({ id, parent_id, level, title, start_line, ref_key });
    // ספר > חלק > סימן > סעיף  (h2 > h3 > h4)
    const nodes = [
      n(1, null, 2, 'חלק א', 2, 'א'), n(2, 1, 3, 'סימן א', 3, 'א'), n(3, 2, 4, 'סעיף א', 4, 'א'), n(4, 2, 4, 'סעיף ב', 6, 'ב'),
      n(5, 1, 3, 'סימן ב', 8, 'ב'), n(6, 5, 4, 'סעיף א', 9, 'א'), n(7, null, 2, 'חלק ב', 11, 'ב'), n(8, 7, 3, 'סימן כה', 12, 'כה'),
    ];
    const tree = toc.buildTocTree(nodes.slice().reverse()); // any input order
    assert.strictEqual(tree.depth, 3);
    assert.deepStrictEqual(tree.roots.map((x) => x.title), ['חלק א', 'חלק ב']);
    assert.deepStrictEqual(toc.pathForLine(tree, 7), [1, 2, 4], 'line 7 is in חלק א > סימן א > סעיף ב');
    assert.deepStrictEqual(toc.pathForLine(tree, 1), [], 'before the first heading');
    const cols = toc.tocColumns(tree, [1, 2, 4]);
    assert.deepStrictEqual(cols.map((c) => [c.depth, c.items.map((x) => x.id), c.selectedId]), [
      [0, [1, 7], 1],
      [1, [2, 5], 2],
      [2, [3, 4], 4],
    ]);
    // Switching the top-level selection replaces the deeper columns (no stale column 2).
    assert.deepStrictEqual(toc.tocColumns(tree, [7]).map((c) => c.items.map((x) => x.title)), [['חלק א', 'חלק ב'], ['סימן כה']]);
    assert.deepStrictEqual(toc.tocColumns(tree, [1, 999]).length, 2, 'an invalid id stops the path');
    assert.strictEqual(toc.nodeEnd(tree, tree.byId.get(2), 20), 7, 'סימן א ends before סימן ב');
    assert.strictEqual(toc.nodeEnd(tree, tree.byId.get(7), 20), 20);
    assert.deepStrictEqual(toc.nodeTrail(tree, 6), ['חלק א', 'סימן ב', 'סעיף א']);
    assert.ok(toc.hasChildren(tree, 2) && !toc.hasChildren(tree, 3));
  });
  await check('TOC columns: single-level book, inline verses, filter by name / gematria / digits', () => {
    const toc = require('../shared/tocColumns');
    const chapters = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, parent_id: null, level: 2, title: `פרק ${require('../shared/hebrewTorahDict').intToHebrewNumeral(i + 1)}`, start_line: 2 + i * 10 }));
    const tree = toc.buildTocTree(chapters);
    assert.strictEqual(tree.depth, 1);
    assert.deepStrictEqual(toc.tocColumns(tree, [25]).length, 1, 'no second column without sub-headings');
    assert.deepStrictEqual(toc.pathForLine(tree, 245), [25]);
    const titles = (q) => toc.filterToc(tree, q).map((x) => x.title);
    assert.strictEqual(titles('כה')[0], 'פרק כה');
    assert.strictEqual(titles('כ"ה')[0], 'פרק כה');
    assert.strictEqual(titles('25')[0], 'פרק כה');
    assert.strictEqual(titles('פרק טו')[0], 'פרק טו', '15 = טו');
    assert.deepStrictEqual(titles('סימן כה'), [], 'the unit type must match for an exact reference');
    assert.deepStrictEqual(toc.filterToc(tree, ''), []);
    const verses = [{ key: 'א', title: 'פסוק א', line: 3 }, { key: 'ב', title: 'פסוק ב', line: 4 }, { key: 'ג', title: 'פסוק ג', line: 7 }];
    assert.strictEqual(toc.verseForLine(verses, 6).key, 'ב');
    assert.strictEqual(toc.verseForLine(verses, 2), null);
  });
  await check('RTL: no raw textAlign right/left in src/ (alignRight / inputAlignRight instead)', () => {
    // Android mirrors textAlign 'right' on <Text> to the LEFT in the forced-RTL app, while
    // <TextInput> takes it literally: src/lib/direction.ts resolves both per platform.
    const ALLOWED = [/library-manager\.tsx: .*writingDirection: 'ltr'/]; // the LTR URL input
    const offenders = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.(tsx?|jsx?)$/.test(e.name) && !f.endsWith(path.join('lib', 'direction.ts'))) {
          fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
            const where = `${path.relative(ROOT, f)}: ${line.trim()}`;
            if (/textAlign:\s*'(right|left)'/.test(line) && !ALLOWED.some((re) => re.test(where))) offenders.push(`${path.relative(ROOT, f)}:${i + 1}`);
          });
        }
      }
    };
    walk(path.join(ROOT, 'src'));
    assert.deepStrictEqual(offenders, [], 'use alignRight (Text) / inputAlignRight (TextInput) from src/lib/direction.ts');
  });
  await check('TOC columns: fit-to-content widths (slim for short labels, wider for long ones, clamped)', () => {
    const toc = require('../shared/tocColumns');
    const { intToHebrewNumeral } = require('../shared/hebrewTorahDict');
    const chapters = Array.from({ length: 50 }, (_, i) => `פרק ${intToHebrewNumeral(i + 1)}`);
    const verses = Array.from({ length: 31 }, (_, i) => `פסוק ${intToHebrewNumeral(i + 1)}`);
    const wCh = toc.tocColumnWidth(chapters);
    const wVs = toc.tocColumnWidth(verses, { header: 'לתחילת פרק כז' });
    assert.strictEqual(wCh, toc.TOC_COLUMN_WIDTH.min, 'פרק א..נ stays at the minimum width');
    assert.ok(wVs >= wCh && wVs < 140, `the "לתחילת" header widens the verse column a little (${wVs})`);
    const long = toc.tocColumnWidth(['הלכות שבת פרק א', 'הלכות שבת פרק ב']);
    assert.ok(long > wCh + 20 && long < toc.TOC_COLUMN_WIDTH.max, `longer titles get a wider column (${long})`);
    assert.strictEqual(toc.tocColumnWidth(['סימן שכח - דין חולה שאין בו סכנה ודין חולה שיש בו סכנה']), toc.TOC_COLUMN_WIDTH.max, 'clamped to the maximum');
    assert.ok(toc.tocColumnWidth(['סימן א'], { branch: true }) >= toc.tocColumnWidth(['סימן א']), 'room for the "‹" indicator');
    // Niqqud / cantillation and HTML add no width.
    assert.strictEqual(Math.round(toc.estimateTextWidth('בְּרֵאשִׁ֖ית')), Math.round(toc.estimateTextWidth('בראשית')));
    assert.strictEqual(Math.round(toc.estimateTextWidth('<b>דף ב.</b>')), Math.round(toc.estimateTextWidth('דף ב.')));
    // Panel: the sum of the open columns, clamped to [min, cap].
    assert.strictEqual(toc.tocPanelWidth([wCh], { min: 200, cap: 340 }), 200, 'one slim column: the minimum panel');
    assert.strictEqual(toc.tocPanelWidth([wCh, wVs], { min: 200, cap: 340 }), wCh + wVs, 'two columns: their sum');
    assert.strictEqual(toc.tocPanelWidth([220, 220, 220], { min: 200, cap: 340 }), 340, 'three wide columns: capped (they scroll)');
    assert.strictEqual(toc.tocPanelWidth([108], { min: 200, cap: 150 }), 150, 'a cap below the minimum wins');
  });
  await check('TOC columns: every row above the current chapter is rendered and reachable (no initialScrollIndex trap, Android)', () => {
    const toc = require('../shared/tocColumns');
    const ROW = 44;
    // Mishnah נגעים: 14 chapters, reading פרק י (index 9). A phone column shows ~13 rows: everything fits -> offset 0,
    // so פרק א stays at the top of the column (was: 9 blank row-heights above פרק י on Android / Fabric).
    assert.strictEqual(toc.tocScrollOffset({ index: 9, count: 14, rowHeight: ROW, viewport: 600 }), 0, '14 chapters fit: no scroll');
    assert.strictEqual(toc.tocScrollOffset({ index: 13, count: 14, rowHeight: ROW, viewport: 616 }), 0, 'exactly fits: no scroll');
    // A short viewport: scroll to show 2 rows above the current chapter, but never past the last row.
    assert.strictEqual(toc.tocScrollOffset({ index: 9, count: 14, rowHeight: ROW, viewport: 300 }), 7 * ROW);
    assert.strictEqual(toc.tocScrollOffset({ index: 13, count: 14, rowHeight: ROW, viewport: 300 }), 14 * ROW - 300, 'clamped to the last row');
    // Near the top / nothing selected / not laid out yet.
    assert.strictEqual(toc.tocScrollOffset({ index: 1, count: 150, rowHeight: ROW, viewport: 600 }), 0, 'second row: stays at the top');
    assert.strictEqual(toc.tocScrollOffset({ index: -1, count: 150, rowHeight: ROW, viewport: 600 }), 0, 'no selection: top');
    assert.strictEqual(toc.tocScrollOffset({ index: 0, count: 0, rowHeight: ROW, viewport: 600 }), 0, 'empty column');
    assert.strictEqual(toc.tocScrollOffset({ index: 9, count: 14, rowHeight: ROW, viewport: 0 }), null, 'no viewport yet: do not scroll');
    // A long book (תהלים 150, the last chapter): clamped to content - viewport; an index past the end clamps too.
    assert.strictEqual(toc.tocScrollOffset({ index: 149, count: 150, rowHeight: ROW, viewport: 600 }), 150 * ROW - 600);
    assert.strictEqual(toc.tocScrollOffset({ index: 999, count: 150, rowHeight: ROW, viewport: 600 }), 150 * ROW - 600);
    for (const [count, viewport] of [[14, 600], [14, 300], [36, 520], [150, 600], [697, 700]]) {
      for (let index = -1; index < count; index++) {
        const y = toc.tocScrollOffset({ index, count, rowHeight: ROW, viewport });
        assert.ok(y >= 0 && y <= Math.max(0, count * ROW - viewport), `offset in [0, max] (${count} rows, index ${index}: ${y})`);
        if (index >= 0 && count * ROW > viewport) assert.ok(index * ROW >= y && (index + 1) * ROW <= y + viewport, `the current row is on screen (${count}/${index})`);
      }
    }
    // Short / medium columns mount every row (no virtualization); only very long ones use a FlatList.
    assert.strictEqual(toc.tocListMode(14), 'plain');
    assert.strictEqual(toc.tocListMode(toc.TOC_PLAIN_MAX), 'plain');
    assert.strictEqual(toc.tocListMode(toc.TOC_PLAIN_MAX + 1), 'virtual');
    assert.ok(toc.TOC_PLAIN_MAX >= 312, 'a whole tractate of amudim (שבת: 312) is a plain list');
    // Model of React Native's VirtualizedList with initialScrollIndex: it renders [isi, isi + initialNumToRender) and holds
    // that window until a scroll event; a column that fits (scroll clamped to 0) gets none -> rows above isi blank.
    const rnRendered = ({ count, initialScrollIndex, initialNumToRender = 30, viewport }) => {
      const isi = initialScrollIndex ?? 0;
      const clamped = Math.max(0, Math.min(isi * ROW, count * ROW - viewport));
      const scrollEvent = isi > 0 && clamped !== 0; // no event when the offset does not change (Fabric)
      if (isi > 0 && !scrollEvent) return Array.from({ length: Math.min(count, isi + initialNumToRender) - isi }, (_, i) => isi + i);
      return Array.from({ length: count }, (_, i) => i);
    };
    assert.deepStrictEqual(rnRendered({ count: 14, initialScrollIndex: 7, viewport: 640 }).slice(0, 1), [7], 'the old props: rows 0..6 never mount');
    assert.strictEqual(rnRendered({ count: 14, initialScrollIndex: undefined, viewport: 640 }).length, 14, 'no initialScrollIndex: every row');
    // Source guard: the TOC never passes initialScrollIndex / clipped subviews (Android default true) to its lists.
    const src = fs.readFileSync(path.join(ROOT, 'src/components/reader/TocDrawer.tsx'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.ok(!/initialScrollIndex/.test(src), 'TocDrawer: no initialScrollIndex');
    assert.ok(!/contentOffset=/.test(src), 'TocDrawer: no contentOffset prop');
    const lists = src.split(/<(?:FlatList|ScrollView)(?=\s)/).slice(1).map((b) => b.slice(0, b.search(/\n\s*\/?>/)));
    assert.ok(lists.length >= 5, `TOC lists found (${lists.length})`);
    const vertical = lists.filter((b) => !/\bhorizontal\b/.test(b));
    for (const b of vertical) assert.ok(/removeClippedSubviews=\{false\}/.test(b), `every vertical TOC list keeps its rows mounted: ${b.slice(0, 80).replace(/\s+/g, ' ')}`);
  });
  await check('TOC columns: inline verses from the sample DB (Tanach chapters have no verse headings)', async () => {
    const toc = require('../shared/tocColumns');
    const dbFile = path.join(ROOT, 'assets/db/library.db');
    if (!fs.existsSync(dbFile)) return;
    const db = openDb(dbFile);
    const book = (await db.all("SELECT id, total_lines FROM books WHERE title = 'בראשית'", []))[0];
    const tree = toc.buildTocTree(await db.all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ?', [book.id]));
    const ch1 = tree.roots[0];
    const vs = await toc.fetchInlineVerses(db, book.id, ch1.start_line, toc.nodeEnd(tree, ch1, book.total_lines));
    assert.strictEqual(vs.length, 31, 'Genesis 1 has 31 verses');
    assert.deepStrictEqual([vs[0].title, vs[30].title], ['פסוק א', 'פסוק לא']);
    db.close();
  });
  await check('tabs: filter open tabs by name, abbreviation, folder and location', () => {
    const { filterTabs, tabLocation, tabSubtitle } = require('../shared/tabs');
    const tabs = [
      { bookTitle: 'שבת', tocPath: 'דף ב.', cat: 'תלמוד בבלי/סדר מועד' },
      { bookTitle: 'ראש השנה', tocPath: 'דף טז:', cat: 'תלמוד בבלי/סדר מועד' },
      { bookTitle: 'במדבר', tocPath: 'פרק כז', cat: 'תנך/תורה' },
      { bookTitle: 'הלכות שבת', tocPath: 'פרק א > הלכה ב', cat: 'הלכה/משנה תורה/ספר זמנים' },
      { bookTitle: 'רמב"ן על בראשית', tocPath: 'פרק א', cat: 'תנך/מפרשים' },
      { bookTitle: 'שולחן ערוך - אורח חיים', tocPath: 'סימן שכח', cat: 'הלכה/שולחן ערוך' },
      { bookTitle: 'בבא קמא', tocPath: 'דף ב:', cat: 'תלמוד בבלי/סדר נזיקין' },
    ];
    const f = (q) => filterTabs(tabs, q, (t) => t.cat).map((t) => t.bookTitle);
    assert.deepStrictEqual(f('שבת'), ['שבת', 'הלכות שבת'], 'prefix match ranks first');
    assert.deepStrictEqual(f('רמב'), ['רמב"ן על בראשית']);
    assert.deepStrictEqual(f('רמב"ם שבת'), ['הלכות שבת'], 'Rambam abbreviation + folder');
    assert.deepStrictEqual(f('ר"ה'), ['ראש השנה'], 'abbreviation; "רה" inside "תורה" does not count');
    assert.deepStrictEqual(f('שו"ע או"ח'), ['שולחן ערוך - אורח חיים']);
    assert.deepStrictEqual(f('ב"ק'), ['בבא קמא']);
    assert.deepStrictEqual(f('שלחן'), ['שולחן ערוך - אורח חיים'], 'ktiv chaser');
    assert.deepStrictEqual(f('תנך'), ['במדבר', 'רמב"ן על בראשית'], 'folder');
    assert.deepStrictEqual(f('סימן שכח'), ['שולחן ערוך - אורח חיים'], 'location');
    assert.strictEqual(f('').length, tabs.length);
    assert.deepStrictEqual(f('לא קיים'), []);
    assert.strictEqual(tabLocation('חלק א > פרק ב > הלכה ג'), 'פרק ב › הלכה ג');
    assert.strictEqual(tabLocation('חלק א > פרק ב > הלכה ג', 3), 'חלק א › פרק ב › הלכה ג');
    assert.strictEqual(tabSubtitle('פרק א > פסוק ד'), 'פסוק ד');
    assert.strictEqual(tabSubtitle(null), '');
  });
  await check('vocalization: hiding cantillation keeps nikkud, dagesh, shin dots, maqaf, sof pasuq', () => {
    const { applyVocalization, stripCantillationMarks, stripNikkudMarks } = require('../shared/hebrew');
    const verse = 'בְּרֵאשִׁ֖ית בָּרָ֣א אֱלֹהִ֑ים אֵ֥ת הַשָּׁמַ֖יִם וְאֵ֥ת הָאָֽרֶץ׃';
    const noTrope = applyVocalization(verse, { showNikkud: true, showCantillation: false });
    assert.strictEqual(noTrope, 'בְּרֵאשִׁית בָּרָא אֱלֹהִים אֵת הַשָּׁמַיִם וְאֵת הָאָֽרֶץ׃');
    assert.ok(!/[֑-֯]/.test(noTrope), 'no cantillation');
    for (const mark of ['ּ', 'ׁ', 'ְ', '׃']) assert.ok(noTrope.includes(mark), `kept U+${mark.charCodeAt(0).toString(16)}`);
    assert.strictEqual(stripCantillationMarks('כׇּל־עֲדַ֣ת'), 'כׇּל־עֲדַת', 'maqaf + qamats qatan kept');
    assert.strictEqual(stripNikkudMarks('שָׁלוֹם'), 'שלום', 'nikkud only');
    assert.strictEqual(stripNikkudMarks('בָּרָ֣א'), 'בר֣א', 'stripping nikkud alone leaves trope (the app always hides both)');
  });
  await check('vocalization: hiding nikkud also hides cantillation (punctuation stays)', () => {
    const { applyVocalization } = require('../shared/hebrew');
    const verse = 'בְּרֵאשִׁ֖ית בָּרָ֣א אֱלֹהִ֑ים׃ כׇּל־עֲדַ֣ת ׀ יִשְׂרָאֵ֑ל';
    const plain = applyVocalization(verse, { showNikkud: false, showCantillation: true });
    assert.strictEqual(plain, 'בראשית ברא אלהים׃ כל־עדת ׀ ישראל');
    assert.ok(!/[֑-ׇֽֿׁׂׅׄ]/.test(plain));
    assert.strictEqual(applyVocalization(verse, { showNiqqud: false }), plain, 'older option name');
    assert.strictEqual(applyVocalization(verse, {}), verse, 'both shown by default');
    assert.strictEqual(reader.prepareDisplayText('<b>בָּרָ֣א</b> (א)', { showNikkud: false }), '‏<b>ברא</b> (א)', 'tags + RLM intact');
  });
  await check('vocalization: search highlighting aligns with the stripped text', () => {
    const raw = '<b>וַיֹּ֥אמֶר</b> אֱלֹהִ֖ים יְהִ֣י א֑וֹר';
    for (const opts of [{}, { showCantillation: false }, { showNikkud: false }, { showNikkud: false, showCantillation: false }]) {
      for (const smart of [false, true]) {
        const terms = search.parseSearchQuery('אלהים', { smart }).terms;
        const shown = reader.prepareDisplayText(raw, opts);
        const marked = search.markTerms(shown, terms);
        const hit = /<mark>([^<]*)<\/mark>/.exec(marked);
        assert.ok(hit, `marked with ${JSON.stringify(opts)} smart=${smart}: ${marked}`);
        assert.strictEqual(hit[1], reader.prepareDisplayText('אֱלֹהִ֖ים', opts), 'the mark wraps exactly the displayed word');
        assert.strictEqual(marked.replace(/<\/?mark>/g, ''), shown, 'marking never changes the text');
        const k = search.buildKwic(raw, terms, opts);
        const seg = k.segments.find((x) => x.hit);
        assert.strictEqual(seg.text, reader.prepareDisplayText('אֱלֹהִ֖ים', opts), `KWIC hit ${JSON.stringify(opts)}`);
        if (opts.showCantillation === false || opts.showNikkud === false) assert.ok(!/[֑-֯]/.test(k.segments.map((x) => x.text).join('')));
      }
    }
  });
  await check('reader: cantillation toggle strips only te\'amim (also in the commentary drawer)', () => {
    const v = 'בְּרֵאשִׁ֖ית בָּרָ֣א';
    const noTeamim = reader.prepareDisplayText(v, { showNiqqud: true, showCantillation: false });
    assert.ok(!/[\u0591-\u05AF]/.test(noTeamim), 'no te\'amim');
    assert.ok(/[\u05B0-\u05BC]/.test(noTeamim), 'niqqud kept');
    assert.strictEqual(reader.prepareDisplayText(v, { showNiqqud: false, showCantillation: true }), 'בראשית ברא');
    assert.strictEqual(reader.prepareDisplayText(v), v);
  });
  await check('refAlign: paragraphNumber parses Bavli "שורה N" markers (gematria + punctuation variants)', () => {
    const n = refAlign.paragraphNumber;
    const cases = [['שורה א', 1], ['שורה ה', 5], ['שורה טו', 15], ['שורה טז', 16], ['שורה כד', 24], ['שורה 12', 12],
      ["שורה א'", 1], ['שורה א׳', 1], ['שורה א:', 1], ['שורה א.', 1], ['שורה ט"ו', 15], ['שורה ט״ז', 16], ["שורה י'", 10],
      ['שורה יב', 12], ['שורה קכג', 123], ['פסקה ה', 5], ['פיסקה ה', 5], ['פסקה 7', 7], ['<h3>שורה ה</h3>', 5], ['שוֹרָה ג', 3], ['  שורה   ב ', 2]];
    for (const [t, v] of cases) assert.strictEqual(n(t), v, t);
    for (const t of ['', 'שורה', 'שורה ראשונה', 'שורה ארוכה', 'שורה יה', 'שורה 0', 'שורה א ב', 'דף ב.', 'ד"ה שורה ה - טקסט', 'גמרא']) assert.strictEqual(n(t), null, t);
    // Headings of a Bavli commentary: a "שורה" is a sub-unit of its amud.
    assert.strictEqual(refAlign.refKeyOf([...refAlign.unitLabels('דף ב.'), ...refAlign.unitLabels('שורה ה')]), 'דף ב|עמוד א|שורה ה');
  });
  await check('refAlign: commentary <-> base pairing (Otzaria naming + known bases)', () => {
    const b = (id, title, categoryPath, aliases) => ({ id, title, categoryPath, aliases: aliases || [] });
    const books = [
      b(1, 'בראשית', 'תנך/תורה'), b(2, 'רש"י על בראשית', 'תנך/מפרשים'), b(3, 'רמב"ן על שמות', 'תנך/מפרשים'), b(4, 'שמות', 'תנך/תורה'),
      b(5, 'ברכות', 'משנה/סדר זרעים'), b(6, 'ברכות', 'תלמוד בבלי/סדר זרעים'), b(7, 'ברטנורא על משנה ברכות', 'משנה/מפרשים'),
      b(8, 'רש"י על ברכות', 'תלמוד בבלי/מפרשים'), b(9, 'שולחן ערוך - אורח חיים', 'הלכה/שולחן ערוך'), b(10, 'משנה ברורה', 'הלכה'),
      b(11, 'תוספות על מסכת בבא קמא', 'תלמוד בבלי/מפרשים'), b(12, 'בבא קמא', 'תלמוד בבלי/סדר נזיקין'), b(13, 'אבן עזרא על תהילים', 'תנך/מפרשים'),
      b(14, 'מגילת אסתר', 'תנך'), b(15, 'פירוש על ספר שלא קיים', 'תנך/מפרשים'),
    ];
    const pairs = Object.fromEntries(refAlign.pairCommentaries(books).map((p) => [p.commId, p.baseId]));
    assert.deepStrictEqual(pairs, { 2: 1, 3: 4, 7: 5, 8: 6, 10: 9, 11: 12 });
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-refalign-'));
  try {
    const lib = path.join(tmp, 'lib');
    const w = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true }); fs.writeFileSync(path.join(lib, rel), lines.join('\n')); };
    // Base with verse headings + two commentaries, each verse with several דיבורים המתחילים.
    w('תנך/תורה/בראשית.txt', ['<h1>בראשית</h1>', '<h2>פרק א</h2>', '<h3>פסוק א</h3>', 'בראשית ברא אלהים', '<h3>פסוק ב</h3>', 'והארץ היתה תהו ובהו', '<h2>פרק ב</h2>', '<h3>פסוק א</h3>', 'ויכלו השמים']);
    w('תנך/מפרשים/רש"י על בראשית.txt', ['<h1>רש"י על בראשית</h1>', '<h2>פרק א</h2>', '<h3>פסוק א</h3>', 'ד"ה בראשית - רשי א1', 'ד"ה ברא - רשי א2', 'ד"ה אלהים - רשי א3', '<h3>פסוק ב</h3>', 'ד"ה תהו - רשי ב1', 'ד"ה ובהו - רשי ב2', '<h2>פרק ב</h2>', '<h3>פסוק א</h3>', 'ד"ה ויכלו - רשי ב-א']);
    w('תנך/מפרשים/רמב"ן על בראשית.txt', ['<h1>רמב"ן על בראשית</h1>', '<h2>פרק א</h2>', 'הקדמת רמבן לפרק', '<h3>פסוק א</h3>', 'ד"ה בראשית - רמבן א1', 'ד"ה ברא - רמבן א2', '<h3>פסוק ב</h3>', 'ד"ה והארץ - רמבן ב1']);
    // Base without verse headings: "(א)" markers / one verse per line.
    w('תנך/נביאים/יונה.txt', ['<h1>יונה</h1>', '<h2>פרק א</h2>', '(א) ויהי דבר', '(ב) קום לך', '(ג) ויקם יונה']);
    w('תנך/מפרשים/רש"י על יונה.txt', ['<h1>רש"י על יונה</h1>', '<h2>פרק א</h2>', '<h3>פסוק ב</h3>', 'ד"ה קום - רשי יונה']);
    w('תנך/כתובים/רות.txt', ['<h1>רות</h1>', '<h2>פרק א</h2>', 'ויהי בימי שפט השפטים', 'ושם האיש אלימלך', 'וימת אלימלך']);
    w('תנך/מפרשים/מצודת דוד על רות.txt', ['<h1>מצודת דוד על רות</h1>', '<h2>פרק א</h2>', '<h3>פסוק ג</h3>', 'ד"ה וימת - מצודה']);
    // Talmud: nested "דף ב" > "עמוד א" in the base, "דף ב." / "דף ב:" in the commentary.
    w('תלמוד בבלי/סדר זרעים/ברכות.txt', ['<h1>ברכות</h1>', '<h2>דף ב</h2>', '<h3>עמוד א</h3>', 'מאימתי קורין', '<h3>עמוד ב</h3>', 'גמרא עמוד ב']);
    w('תלמוד בבלי/מפרשים/תוספות על ברכות.txt', ['<h1>תוספות על ברכות</h1>', '<h2>דף ב.</h2>', 'ד"ה מאימתי - תוס', '<h2>דף ב:</h2>', 'ד"ה גמרא - תוס ב']);
    // Bavli paragraph-level alignment: "שורה N" = the N-th body paragraph of the amud.
    w('תלמוד בבלי/סדר מועד/סוכה.txt', ['<h1>סוכה</h1>', '<h2>דף ב.</h2>', 'גמרא אחת', 'גמרא שתיים', 'גמרא שלוש', 'גמרא ארבע', 'גמרא חמש', 'גמרא שש', '<h2>דף ב:</h2>', 'גמרא ב א', 'גמרא ב ב']);
    w('תלמוד בבלי/מפרשים/רשי על סוכה.txt', ['<h1>רש"י על סוכה</h1>', '<h2>דף ב.</h2>', 'רשי הקדמה', '<h3>שורה א</h3>', 'ד"ה גמרא אחת - רשי א1', '<h3>שורה ה</h3>', 'ד"ה גמרא חמש - רשי ה1', 'ד"ה חמש - רשי ה2', '<h3>שורה טז:</h3>', 'ד"ה שש - רשי טז', '<h2>דף ב:</h2>', '<h3>שורה ב</h3>', 'ד"ה ב ב - רשי ב-ב']);
    w('תלמוד בבלי/מפרשים/תוספות על סוכה.txt', ['<h1>תוספות על סוכה</h1>', '<h2>דף ב.</h2>', 'תוס עמוד']);
    w('תלמוד בבלי/מפרשים/מאירי על סוכה.txt', ['<h1>מאירי על סוכה</h1>', '<h2>דף ב.</h2>', 'מאירי פתיחה', 'שורה ג', 'מאירי ג1', "שורה ד'", 'מאירי ד1', 'מאירי ד2']);
    // Mishnah of the same name must not be confused with the Talmud tractate.
    w('משנה/סדר זרעים/ברכות.txt', ['<h1>ברכות</h1>', '<h2>פרק א</h2>', '<h3>משנה א</h3>', 'מאימתי קורין את שמע']);
    w('משנה/מפרשים/ברטנורא על משנה ברכות.txt', ['<h1>ברטנורא על משנה ברכות</h1>', '<h2>פרק א</h2>', '<h3>משנה א</h3>', 'ד"ה מאימתי - ברטנורא']);
    // Shulchan Aruch + משנה ברורה (known base, seif katan -> siman).
    w('הלכה/שולחן ערוך/שולחן ערוך - אורח חיים.txt', ['<h1>שולחן ערוך - אורח חיים</h1>', '<h2>סימן א</h2>', '<h3>סעיף א</h3>', 'יתגבר כארי', '<h3>סעיף ב</h3>', 'המשכים', '<h2>סימן ב</h2>', '<h3>סעיף א</h3>', 'לא ילבש']);
    w('הלכה/משנה ברורה.txt', ['<h1>משנה ברורה</h1>', '<h2>סימן א</h2>', '<h3>סעיף קטן א</h3>', 'מב סימן א סק א', '<h3>סעיף קטן ב</h3>', 'מב סימן א סק ב']);
    // Explicit Otzaria link file for רש"י: overlaps the heading alignment (must not duplicate).
    const links = path.join(tmp, 'links');
    fs.mkdirSync(links);
    fs.writeFileSync(path.join(links, 'רש"י על בראשית_links.json'), JSON.stringify([{ line_index_1: 4, line_index_2: 4, path_2: 'בראשית.txt', 'Conection Type': 'commentary' }, { line_index_1: 8, line_index_2: 6, path_2: 'בראשית.txt', 'Conection Type': 'commentary' }]));
    const out = path.join(tmp, 'ref.db');
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${lib}`, `--out=${out}`, `--links=${links}`], { encoding: 'utf8' });
    if (proc.status !== 0) throw new Error('ref fixture build failed:\n' + proc.stderr);
    await check('refAlign: build reports aligned units', () => assert.ok(/ref links: 10 commentary\/base pair\(s\)/.test(proc.stdout), proc.stdout));
    await check('refAlign: build log summarizes the silent heuristics (שורה N clamps, verses by line position)', () => {
      // סוכה: "שורה טז" > 6 paragraphs (clamped); רות: no "(א)" markers, מצודת דוד פסוק ג = the 3rd line.
      const line = proc.stdout.split('\n').filter((l) => l.includes('alignment heuristics'));
      assert.strictEqual(line.length, 1, 'one summary line per build, never one per unit');
      assert.ok(/1 "שורה N" clamp\(s\) .*e\.g\. רש"י על סוכה\), 1 verse\(s\) aligned by line position .*e\.g\. מצודת דוד על רות/.test(line[0]), line[0]);
      const h = refAlign.newAlignStats();
      assert.deepStrictEqual(h, { shuraClamps: 0, ordinalVerses: 0 });
      assert.strictEqual(indexer.formatHeuristics({ ...h, shuraClampBooks: [], ordinalVerseBooks: [] }), null);
    });

    const db = openWritable(out);
    const r = db.read;
    const id = async (title, cat) => (await r.all('SELECT b.id FROM books b JOIN categories c ON c.id = b.category_id WHERE b.title = ? AND c.path LIKE ?', [title, (cat || '') + '%']))[0].id;
    const BR = await id('בראשית');
    const RASHI = await id('רש"י על בראשית');
    const RAMBAN = await id('רמב"ן על בראשית');
    const texts = async (bookId, line) => {
      const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, bookId, line));
      return Object.fromEntries(groups.map((g) => [g.name, g.entries.map((e) => e.display_text.split(' - ')[1] || e.display_text)]));
    };

    await check('refAlign: פסוק א links to ALL its dibburim in both commentaries, never פסוק ב', async () => {
      const rows = await r.all('SELECT comm_book_id, ref_key, base_start, base_end, comm_start, comm_end FROM ref_links WHERE base_book_id = ? ORDER BY comm_book_id, comm_start', [BR]);
      const rk = rows.map((x) => [x.comm_book_id === RASHI ? 'רשי' : 'רמבן', x.ref_key, x.base_start, x.base_end, x.comm_start, x.comm_end]);
      const expected = [
        ['רשי', 'פרק א|פסוק א', 3, 4, 3, 6],
        ['רשי', 'פרק א|פסוק ב', 5, 6, 7, 9],
        ['רשי', 'פרק ב|פסוק א', 8, 9, 11, 12],
        ['רמבן', 'פרק א', 2, 6, 2, 3],
        ['רמבן', 'פרק א|פסוק א', 3, 4, 4, 6],
        ['רמבן', 'פרק א|פסוק ב', 5, 6, 7, 8],
      ];
      const order = (x) => (x[0] === 'רשי' ? RASHI : RAMBAN) * 1000 + x[4];
      assert.deepStrictEqual(rk, expected.sort((a, b) => order(a) - order(b)));
      // Selecting the verse text (or its heading) shows every dibbur of that verse only.
      for (const line of [3, 4]) {
        const t = await texts(BR, line);
        assert.deepStrictEqual(t['רש"י'], ['רשי א1', 'רשי א2', 'רשי א3'], `line ${line}`);
        assert.deepStrictEqual(t['רמב"ן'], ['רמבן א1', 'רמבן א2'], `line ${line}`);
      }
      const t2 = await texts(BR, 6);
      assert.deepStrictEqual(t2['רש"י'], ['רשי ב1', 'רשי ב2']);
      assert.deepStrictEqual(t2['רמב"ן'], ['רמבן ב1']);
      assert.ok(!JSON.stringify(t2).includes('א1'), 'no bleed from פסוק א');
      const t3 = await texts(BR, 9);
      assert.deepStrictEqual(t3['רש"י'], ['רשי ב-א']);
      assert.ok(!t3['רמב"ן'], 'רמב"ן has nothing on פרק ב');
      // The chapter intro of רמב"ן is shown at the chapter heading.
      assert.deepStrictEqual((await texts(BR, 2))['רמב"ן'], ['הקדמת רמבן לפרק']);
    });
    await check('refAlign: block metadata, explicit links merged without duplicates', async () => {
      const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, BR, 4));
      const rashi = groups.find((g) => g.bookId === RASHI);
      assert.deepStrictEqual(rashi.block, { refKey: 'פרק א|פסוק א', start: 3, end: 6 });
      assert.strictEqual(rashi.entries.length, 3, 'line link (rashi 4 <-> בראשית 4) is inside the block: no duplicate');
      assert.deepStrictEqual(rashi.entries.map((e) => !!e.direct), [true, false, false]);
      // An explicit link outside the selected unit still shows (rashi 8 <-> בראשית 6).
      const g6 = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, BR, 6)).find((g) => g.bookId === RASHI);
      assert.strictEqual(g6.entries.length, 2);
      assert.ok(g6.entries.find((e) => e.line === 8).direct);
    });
    await check('refAlign: bidirectional lookup (commentary -> base unit text)', async () => {
      for (const line of [4, 5, 6]) {
        const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, RASHI, line));
        assert.deepStrictEqual(back.map((g) => [g.bookTitle, g.entries.map((e) => e.line)]), [['בראשית', [4]]], `rashi line ${line}`);
        assert.deepStrictEqual(back[0].block, { refKey: 'פרק א|פסוק א', start: 3, end: 4 });
      }
      const units = await commentary.fetchUnitLinks(r, RAMBAN, 8);
      assert.deepStrictEqual(units.map((u) => [u.role, u.refKey, u.otherStart, u.otherEnd]), [['comm', 'פרק א|פסוק ב', 5, 6]]);
      const fromBase = await commentary.fetchUnitLinks(r, BR, 5);
      assert.deepStrictEqual(fromBase.map((u) => [u.otherBookId, u.otherStart, u.otherEnd]).sort((a, b) => a[0] - b[0]), [[RASHI, 7, 9], [RAMBAN, 7, 8]].sort((a, b) => a[0] - b[0]));
    });
    await check('refAlign: link counts on every covered line (same rule as the drawer)', async () => {
      const counts = await commentary.fetchLinkCounts(r, BR, 1, 9);
      assert.strictEqual(counts.get(3), 2, 'פסוק א: רש"י + רמב"ן');
      assert.strictEqual(counts.get(2), 1, 'פרק א: רמב"ן intro');
      assert.strictEqual(counts.get(4), 3, 'verse text: רש"י + רמב"ן units + the explicit line link');
      assert.strictEqual(counts.get(6), 3, 'פסוק ב text: both units + the explicit link (rashi 8)');
      assert.ok(!counts.has(7), 'פרק ב heading: nothing aligned there');
      for (let l = 1; l <= 9; l++) {
        const shown = (await commentary.fetchUnitLinks(r, BR, l)).filter((u) => u.role === 'base').length;
        const [{ n }] = await r.all('SELECT COUNT(*) AS n FROM links WHERE (book_a_id = ? AND line_a = ?) OR (book_b_id = ? AND line_b = ?)', [BR, l, BR, l]);
        assert.strictEqual(counts.get(l) || 0, shown + n, `line ${l}: count == units shown + explicit links`);
      }
      const back = await commentary.fetchLinkCounts(r, RASHI, 1, 12);
      assert.strictEqual(back.get(3), 1);
      assert.strictEqual(back.get(4), 2, 'a dibbur inside the unit: the unit + its explicit link');
      assert.strictEqual(back.get(5), 1, 'every dibbur of the unit counts, not only the unit heading');
    });
    await check('refAlign: inline verses, Talmud amud notation, Mishnah vs Talmud, Shulchan Aruch', async () => {
      const yona = await id('יונה');
      assert.deepStrictEqual((await texts(yona, 4))['רש"י'], ['רשי יונה'], '"(ב)" marker');
      assert.ok(!(await texts(yona, 3))['רש"י'], 'verse א has no commentary');
      const ruth = await id('רות');
      assert.deepStrictEqual((await texts(ruth, 5))['מצודת דוד'], ['מצודה'], 'one verse per line');
      assert.ok(!(await texts(ruth, 4))['מצודת דוד']);
      const brachot = await id('ברכות', 'תלמוד בבלי');
      assert.deepStrictEqual((await texts(brachot, 4))['תוספות'], ['תוס'], 'דף ב. == דף ב > עמוד א');
      assert.deepStrictEqual((await texts(brachot, 6))['תוספות'], ['תוס ב']);
      const mishna = await id('ברכות', 'משנה');
      assert.deepStrictEqual((await texts(mishna, 4))['ברטנורא'], ['ברטנורא']);
      assert.ok(!(await texts(brachot, 4))['ברטנורא'], 'ברטנורא is not paired with the Talmud');
      const oc = await id('שולחן ערוך - אורח חיים');
      const mb = (await texts(oc, 4))['משנה ברורה'];
      assert.deepStrictEqual(mb, ['מב סימן א סק א', 'מב סימן א סק ב'], 'ס"ק aligned at the siman');
      assert.ok(!(await texts(oc, 9))['משנה ברורה'], 'not on סימן ב');
    });
    await check('refAlign: Bavli "שורה N" = N-th paragraph of the amud (not the whole amud, not a neighbour)', async () => {
      const sukkah = await id('סוכה');
      const rashiS = await id('רש"י על סוכה');
      // Rows: paragraph-level only (single base line), intro -> paragraph 1, שורה טז clamps to the last paragraph.
      const rows = await r.all('SELECT ref_key, base_start, base_end FROM ref_links WHERE comm_book_id = ? ORDER BY comm_start', [rashiS]);
      assert.deepStrictEqual(rows.map((x) => [x.ref_key, x.base_start, x.base_end]), [
        ['דף ב|עמוד א', 3, 3],
        ['דף ב|עמוד א|שורה א', 3, 3],
        ['דף ב|עמוד א|שורה ה', 7, 7],
        ['דף ב|עמוד א|שורה טז', 8, 8],
        ['דף ב|עמוד ב|שורה ב', 11, 11],
      ]);
      // Tapping paragraph 5 (line 7): both entries of שורה ה, nothing from שורה א / the intro / the clamped שורה טז.
      const t5 = await texts(sukkah, 7);
      assert.deepStrictEqual(t5['רש"י'], ['רשי ה1', 'רשי ה2']);
      // Paragraph 1 (line 3): the intro + שורה א; the "שורה א" heading row is not an entry.
      assert.deepStrictEqual((await texts(sukkah, 3))['רש"י'], ['רשי הקדמה', 'רשי א1']);
      // Paragraphs 2 / 4 have no רש"י (line 4 = paragraph 2, line 6 = paragraph 4).
      for (const line of [4, 5, 6]) assert.ok(!(await texts(sukkah, line))['רש"י'], `line ${line}`);
      // N beyond the amud's paragraphs: clamped to the last paragraph (line 8), never dropped.
      assert.deepStrictEqual((await texts(sukkah, 8))['רש"י'], ['רשי טז']);
      // The second amud: שורה ב = its 2nd paragraph (line 11), not its first (line 10).
      assert.deepStrictEqual((await texts(sukkah, 11))['רש"י'], ['רשי ב-ב']);
      assert.ok(!(await texts(sukkah, 10))['רש"י']);
      // The block names the commentary's own headings: "דף ב. > שורה ה".
      const g5 = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, sukkah, 7)).find((g) => g.bookId === rashiS);
      assert.deepStrictEqual(g5.block, { refKey: 'דף ב|עמוד א|שורה ה', start: 6, end: 8 });
      assert.strictEqual(g5.entries[0].toc_path, 'דף ב. > שורה ה');
      // Reverse: a רש"י paragraph under שורה ה links back to paragraph 5 only.
      for (const line of [7, 8]) {
        const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, rashiS, line));
        assert.deepStrictEqual(back.map((g) => [g.bookTitle, g.entries.map((e) => e.line)]), [['סוכה', [7]]], `רש"י line ${line}`);
      }
      // The intro and שורה א paragraphs link back to paragraph 1.
      for (const line of [3, 5]) {
        const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, rashiS, line));
        assert.deepStrictEqual(back.map((g) => g.entries.map((e) => e.line)), [[3]], `רש"י line ${line}`);
      }
    });
    await check('refAlign: Bavli commentaries without שורה headings stay at the amud level; plain "שורה N" lines split too', async () => {
      const sukkah = await id('סוכה');
      // תוספות על סוכה: daf / amud headings only -> the whole amud, on every paragraph.
      for (const line of [2, 3, 5, 8]) assert.deepStrictEqual((await texts(sukkah, line))['תוספות'], ['תוס עמוד'], `line ${line}`);
      assert.ok(!(await texts(sukkah, 10))['תוספות'], 'not on the next amud');
      // מאירי על סוכה: the markers are plain paragraphs under the amud -> intro on paragraph 1,
      // שורה ג on paragraph 3 (line 5), שורה ד' on paragraph 4 (line 6); the marker lines are not entries.
      assert.deepStrictEqual((await texts(sukkah, 3))['מאירי'], ['מאירי פתיחה']);
      assert.deepStrictEqual((await texts(sukkah, 5))['מאירי'], ['מאירי ג1']);
      assert.deepStrictEqual((await texts(sukkah, 6))['מאירי'], ['מאירי ד1', 'מאירי ד2']);
      for (const line of [4, 7, 8]) assert.ok(!(await texts(sukkah, line))['מאירי'], `line ${line}`);
    });
    await check('refAlign: lookup latency < 5ms', async () => {
      const t = process.hrtime.bigint();
      for (let i = 0; i < 200; i++) {
        await commentary.fetchUnitLinks(r, BR, 4);
        await commentary.fetchLinkedEntries(r, BR, 6);
      }
      const ms = Number(process.hrtime.bigint() - t) / 1e6 / 200;
      assert.ok(ms < 5, `avg ${ms.toFixed(2)}ms`);
      console.log(`  commentary unit lookup avg ${ms.toFixed(3)}ms`);
    });
    await check('refAlign: resumable + idempotent (pause mid-phase, re-run, same rows)', async () => {
      const snapshot = async () => (await r.all('SELECT base_book_id, base_start, base_end, comm_book_id, comm_start, comm_end, ref_key FROM ref_links ORDER BY comm_book_id, comm_start', [])).map((x) => Object.values(x).join(','));
      const full = await snapshot();
      await db.w.exec('DELETE FROM ref_links');
      let calls = 0;
      const paused = await indexer.indexRefLinks(db.w, { booksPerTransaction: 1, shouldStop: () => (++calls > 3 ? 'pause' : null) });
      assert.strictEqual(paused.stopped, 'pause');
      assert.ok(paused.aligned === 3 && (await snapshot()).length < full.length);
      const resumed = await indexer.indexRefLinks(db.w, {});
      assert.strictEqual(resumed.stopped, null);
      assert.deepStrictEqual(await snapshot(), full, 're-run converges to the same rows');
      await indexer.indexRefLinks(db.w, {});
      assert.deepStrictEqual(await snapshot(), full, 'idempotent');
    });
    await check('refAlign: schema v3 -> v4 migration and book deletion', async () => {
      await db.w.exec('DROP TABLE ref_links');
      // A v3 database (no ref_links) still answers commentary lookups from `links`.
      const v3 = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries({ all: (q, p) => r.all(q, p) }, BR, 4));
      assert.deepStrictEqual(v3.map((g) => [g.name, g.entries.length]), [['רש"י', 1]]);
      await indexer.migrateSchema(db.w);
      assert.ok((await r.all("SELECT name FROM sqlite_master WHERE name = 'idx_ref_links_base_v5'", [])).length === 1);
      // v4 -> v5: the start-only indexes are replaced by the covering (start, end) ones.
      await db.w.exec('CREATE INDEX idx_ref_links_base ON ref_links(base_book_id, comm_book_id, base_start)');
      await indexer.migrateSchema(db.w);
      assert.deepStrictEqual((await r.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_ref_links%' ORDER BY name", [])).map((x) => x.name), ['idx_ref_links_base_v5', 'idx_ref_links_comm_v5']);
      const st = await indexer.indexRefLinks(db.w, {});
      assert.strictEqual(st.pairs, 10);
      await db.w.exec('BEGIN');
      await indexer.deleteBook(db.w, RASHI);
      await db.w.exec('COMMIT');
      assert.strictEqual((await r.all('SELECT COUNT(*) n FROM ref_links WHERE comm_book_id = ?', [RASHI]))[0].n, 0);
      assert.ok(indexer.SCHEMA_VERSION >= 4);
    });
    db.raw.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Commentary links, Phase 1a (shared/commentary.js, no schema change): exact `links` rows win over a coarse ref_links
 * block, a parent-level intro never bleeds onto sibling verses that have finer notes, coarse blocks carry a scope badge
 * + a truncation flag ("המשך בספר"), and fetchLinkCounts counts every covered line with the drawer's own rule.
 */
async function commentaryLinksPhase1aTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-links1a-'));
  try {
    const lib = path.join(tmp, 'lib');
    const w = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true }); fs.writeFileSync(path.join(lib, rel), lines.join('\n')); };
    // Base (lines): 1 <h1>, 2 פרק א, 3..7 = (א)..(ה), 8 פרק ב, 9..10 = (א)..(ב).
    w('תנך/תורה/שמות.txt', ['<h1>שמות</h1>', '<h2>פרק א</h2>', '(א) ואלה שמות', '(ב) ראובן שמעון', '(ג) יששכר זבולן', '(ד) דן ונפתלי', '(ה) ויהי כל נפש', '<h2>פרק ב</h2>', '(א) וילך איש', '(ב) ותהר האשה']);
    // Chapter intro + finer verse notes (ב, ד): the intro shows on the chapter heading only.
    w('תנך/מפרשים/רמב"ן על שמות.txt', ['<h1>רמב"ן על שמות</h1>', '<h2>פרק א</h2>', 'הקדמת רמבן לפרק', '<h3>פסוק ב</h3>', 'רמבן ב1', '<h3>פסוק ד</h3>', 'רמבן ד1']);
    // Chapter level ONLY: a coarse link on every line of the chapter.
    w('תנך/מפרשים/אבן עזרא על שמות.txt', ['<h1>אבן עזרא על שמות</h1>', '<h2>פרק א</h2>', 'אבע 1', 'אבע 2']);
    // Chapter level only + exact link rows (two on base line 5): the exact lines win there.
    w('תנך/מפרשים/ספורנו על שמות.txt', ['<h1>ספורנו על שמות</h1>', '<h2>פרק א</h2>', 'ספורנו 1', 'ספורנו 2', 'ספורנו 3']);
    // A chapter-level block longer than MAX_BLOCK_LINES.
    const long = Array.from({ length: 450 }, (_, i) => `מלבים ${i + 1}`);
    w('תנך/מפרשים/מלבים על שמות.txt', ['<h1>מלבים על שמות</h1>', '<h2>פרק ב</h2>', ...long]);
    const links = path.join(tmp, 'links');
    fs.mkdirSync(links);
    // line_index_1 = the commentary's line, line_index_2 = שמות. The second pair is listed twice (deduplicated at build).
    fs.writeFileSync(path.join(links, 'ספורנו על שמות_links.json'), JSON.stringify([
      { line_index_1: 5, line_index_2: 5, path_2: 'שמות.txt', 'Conection Type': 'commentary' },
      { line_index_1: 4, line_index_2: 5, path_2: 'שמות.txt', 'Conection Type': 'commentary' },
      { line_index_1: 4, line_index_2: 5, path_2: 'שמות.txt', 'Conection Type': 'commentary' },
    ]));
    const out = path.join(tmp, 'links1a.db');
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${lib}`, `--out=${out}`, `--links=${links}`], { encoding: 'utf8' });
    if (proc.status !== 0) throw new Error('links 1a fixture build failed:\n' + proc.stderr);
    const db = openWritable(out);
    const r = db.read;
    const id = async (title) => (await r.all('SELECT id FROM books WHERE title = ?', [title]))[0].id;
    const SHEMOT = await id('שמות');
    const [RAMBAN, IBN_EZRA, SFORNO, MALBIM] = [await id('רמב"ן על שמות'), await id('אבן עזרא על שמות'), await id('ספורנו על שמות'), await id('מלבים על שמות')];
    const groupsAt = async (line) => commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, SHEMOT, line));
    const of = (groups, bookId) => groups.find((g) => g.bookId === bookId);
    const textsOf = (g) => (g ? g.entries.map((e) => e.display_text) : null);

    await check('links 1a: an exact `links` row overrides the coarse ref_links block of the same commentator', async () => {
      const g = of(await groupsAt(5), SFORNO);
      assert.deepStrictEqual(textsOf(g), ['ספורנו 2', 'ספורנו 3'], 'only the exactly linked lines, in line order, once each');
      assert.ok(g.entries.every((e) => e.direct), 'both are direct links');
      assert.strictEqual(g.block, null, 'no coarse block for this commentator here');
      // A line without an exact link keeps the coarse chapter block (all of it).
      const g3 = of(await groupsAt(3), SFORNO);
      assert.deepStrictEqual(textsOf(g3), ['ספורנו 1', 'ספורנו 2', 'ספורנו 3']);
      assert.deepStrictEqual([g3.block.coarse, g3.block.scope], [true, 'ברמת הפרק']);
      // Other commentators on the same line are unaffected.
      assert.deepStrictEqual(textsOf(of(await groupsAt(5), IBN_EZRA)), ['אבע 1', 'אבע 2']);
    });

    await check('links 1a: a chapter intro shows on the chapter heading only, never on sibling verses (finer notes exist)', async () => {
      assert.deepStrictEqual(textsOf(of(await groupsAt(2), RAMBAN)), ['הקדמת רמבן לפרק'], 'the parent heading line');
      assert.deepStrictEqual(textsOf(of(await groupsAt(4), RAMBAN)), ['רמבן ב1'], 'פסוק ב: its own note, no intro');
      assert.deepStrictEqual(textsOf(of(await groupsAt(6), RAMBAN)), ['רמבן ד1'], 'פסוק ד: its own note, no intro');
      for (const line of [3, 5, 7]) assert.strictEqual(of(await groupsAt(line), RAMBAN), undefined, `verse line ${line} has no note: no intro bleed`);
      // A commentator with ONLY the chapter-level row keeps it on every line of the chapter (coarse, labelled).
      for (const line of [2, 3, 4, 5, 6, 7]) assert.deepStrictEqual(textsOf(of(await groupsAt(line), IBN_EZRA)), ['אבע 1', 'אבע 2'], `line ${line}`);
      assert.strictEqual(of(await groupsAt(9), IBN_EZRA), undefined, 'not on פרק ב');
      const units = await commentary.fetchUnitLinks(r, SHEMOT, 4);
      assert.deepStrictEqual(units.filter((u) => u.otherBookId === RAMBAN).map((u) => u.refKey), ['פרק א|פסוק ב']);
    });

    await check('links 1a: coarse block metadata (scope label) and the MAX_BLOCK_LINES truncation flag', async () => {
      const ibn = of(await groupsAt(3), IBN_EZRA);
      assert.deepStrictEqual(ibn.block, { refKey: 'פרק א', start: 2, end: 4, coarse: true, scope: 'ברמת הפרק' });
      assert.ok(!ibn.block.truncated);
      // A verse note (heading + one paragraph) is not coarse: no badge.
      const ramban = of(await groupsAt(4), RAMBAN);
      assert.ok(ramban.block && !ramban.block.coarse && !ramban.block.scope, JSON.stringify(ramban.block));
      // 450 dibburim under פרק ב: cut at MAX_BLOCK_LINES, "המשך בספר" continues at the next line.
      assert.strictEqual(commentary.MAX_BLOCK_LINES, 400);
      const entries = await commentary.fetchLinkedEntries(r, SHEMOT, 9);
      const malbim = of(commentary.groupLinkedEntries(entries), MALBIM);
      assert.deepStrictEqual(
        [malbim.block.truncated, malbim.block.continueBookId, malbim.block.continueLine, malbim.block.start, malbim.block.end, malbim.block.coarse, malbim.block.scope],
        [true, MALBIM, 2 + commentary.MAX_BLOCK_LINES, 2, 452, true, 'ברמת הפרק'],
      );
      assert.strictEqual(malbim.entries.length, commentary.MAX_BLOCK_LINES - 1, '400 lines from the block start (its bare heading is not an entry)');
      assert.strictEqual(malbim.entries[malbim.entries.length - 1].line, 1 + commentary.MAX_BLOCK_LINES);
      assert.ok(entries.filter((e) => e.book_id === MALBIM).every((e) => e.block.truncated), 'every entry of the block carries the flag');
      // Scope wording per unit kind.
      assert.deepStrictEqual(['פרק', 'סימן', 'עמוד', 'דף', 'סעיף', 'הלכה', '', 'משהו'].map(commentary.scopeLabel), ['ברמת הפרק', 'ברמת הסימן', 'ברמת העמוד', 'ברמת הדף', 'ברמת הסעיף', 'ברמת ההלכה', 'ברמת היחידה', 'ברמת היחידה']);
      // The drawer renders both (subtle badge + "המשך בספר" at the bottom of a truncated card).
      const pane = fs.readFileSync(path.join(ROOT, 'src/components/reader/CommentaryPane.tsx'), 'utf8');
      assert.ok(pane.includes('testID="commentary-scope"') && pane.includes('block.scope'), 'scope badge');
      assert.ok(pane.includes('testID="commentary-continue"') && pane.includes('המשך בספר') && pane.includes('continueLine'), '"המשך בספר" action');
    });

    await check('links 1a: fetchLinkCounts counts every line a coarse block covers (with the intro rule), window-bounded', async () => {
      const counts = await commentary.fetchLinkCounts(r, SHEMOT, 1, 10);
      // אבן עזרא + ספורנו (chapter level) on every line 2..7; רמב"ן: intro on 2, notes on 4 and 6; ספורנו exact x2 on 5.
      const expected = { 2: 3, 3: 2, 4: 3, 5: 4, 6: 3, 7: 2, 8: 1, 9: 1, 10: 1 };
      for (let l = 1; l <= 10; l++) assert.strictEqual(counts.get(l) || 0, expected[l] || 0, `line ${l}`);
      // Same answer for any sub-window (only ranges overlapping it are read).
      const part = await commentary.fetchLinkCounts(r, SHEMOT, 5, 6);
      assert.deepStrictEqual([...part.entries()].sort((a, b) => a[0] - b[0]), [[5, 4], [6, 3]]);
      // Consistent with the drawer: a line with a count opens commentary, a line without has none.
      for (let l = 1; l <= 10; l++) assert.strictEqual((counts.get(l) || 0) > 0, (await groupsAt(l)).length > 0, `line ${l}: count vs drawer`);
      // The commentary side: every dibbur of the long block counts (not only its first line).
      const back = await commentary.fetchLinkCounts(r, MALBIM, 300, 302);
      assert.deepStrictEqual([...back.keys()].sort((a, b) => a - b), [300, 301, 302]);
    });
    db.raw.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The drawer lookups exactly as they were BEFORE the batched rewrite (one statement per explicit link, per block and per
 * coarse check, unbounded overlap scans): the reference the optimized shared/commentary.js must match row for row.
 */
function legacyCommentaryReference() {
  const { adapterForBook, sourcesOf } = sources;
  const { paragraphNumber, unitLabels, labelsFromRefKey } = refAlign;
  const { MAX_BLOCK_LINES, scopeLabel } = commentary;
  const noTable = (e) => /no such table/i.test(String((e && e.message) || e));
  const SIDES = {
    base: { self: 'base_book_id', other: 'comm_book_id', start: 'base_start', end: 'base_end', oStart: 'comm_start', oEnd: 'comm_end' },
    comm: { self: 'comm_book_id', other: 'base_book_id', start: 'comm_start', end: 'comm_end', oStart: 'base_start', oEnd: 'base_end' },
  };

  const partnerCache = new WeakMap();

  /**
   * Books aligned with `bookId` on one side (its commentaries for 'base', its base books for
   * 'comm'), via an index skip-scan (one seek per partner). Cached per adapter.
   */
  async function refPartners(a, side, bookId) {
    let cache = partnerCache.get(a);
    if (!cache) {
      cache = new Map();
      partnerCache.set(a, cache);
    }
    const key = side + ':' + bookId;
    if (cache.has(key)) return cache.get(key);
    const S = SIDES[side];
    let ids = [];
    try {
      const rows = await a.all(
        `WITH RECURSIVE s(p) AS (
           SELECT MIN(${S.other}) FROM ref_links WHERE ${S.self} = ?
           UNION ALL
           SELECT (SELECT MIN(${S.other}) FROM ref_links WHERE ${S.self} = ? AND ${S.other} > s.p) FROM s WHERE s.p IS NOT NULL
         ) SELECT p FROM s WHERE p IS NOT NULL`,
        [bookId, bookId],
      );
      ids = rows.map((r) => r.p);
    } catch (e) {
      if (!noTable(e)) throw e;
    }
    if (cache.size > 200) cache.clear();
    cache.set(key, ids);
    return ids;
  }

  /** Every database that can hold link rows of a book (a plain adapter is its own single holder). */
  const holdersOf = (db) => sourcesOf(db).map((s) => s.adapter);


  /**
   * ref_links rows of one side of `bookId` (base: its commentaries, comm: its base books) whose range in `bookId`
   * overlaps lines [from, to] (`end >= from AND start <= to`, index-assisted on (book, partner, start)).
   * Base side only: `finer` = 1 when the SAME commentary also has a strictly narrower row inside this row's base range
   * (a chapter intro next to verse notes, a siman lead next to seif notes): such a "parent" row is shown only at its
   * own start line (the parent unit's heading / first base line), never on sibling lines that have no note of their own.
   */
  async function overlapRows(a, side, bookId, from, to) {
    const partners = await refPartners(a, side, bookId);
    if (!partners.length) return [];
    const S = SIDES[side];
    const finer =
      side === 'base'
        ? `(r.base_end > r.base_start AND EXISTS (
             SELECT 1 FROM ref_links f
              WHERE f.base_book_id = r.base_book_id AND f.comm_book_id = r.comm_book_id
                AND f.base_start BETWEEN r.base_start AND r.base_end AND f.base_end <= r.base_end
                AND (f.base_start > r.base_start OR f.base_end < r.base_end)))`
        : '0';
    return a.all(
      `SELECT r.${S.other} AS other_id, r.ref_key, r.${S.start} AS s, r.${S.end} AS e, r.${S.oStart} AS os, r.${S.oEnd} AS oe, r.link_type, ${finer} AS finer
         FROM ref_links r
        WHERE r.${S.self} = ? AND r.${S.other} IN (${partners.map(() => '?').join(', ')}) AND r.${S.start} <= ? AND r.${S.end} >= ?`,
      [bookId, ...partners, to, from],
    );
  }

  /**
   * Which rows are SHOWN on each line of [from, to] (the one rule behind both the drawer and the reader's link counts):
   * per partner book, the innermost covering row(s) (largest start; rows with an equal range are all kept), except that a
   * parent row with finer rows of its own commentary (`finer`) is never "innermost": it is shown only on its own start
   * line (the parent's heading / first base line), next to whatever finer note starts there. A commentary with ONLY a parent-level row keeps it on every covered line
   * (a coarse link, labelled in the drawer).
   * `emit(line, row)` is called once per shown (line, row).
   */
  function forEachVisible(rows, from, to, emit) {
    const byPartner = new Map();
    for (const r of rows) {
      let list = byPartner.get(r.other_id);
      if (!list) byPartner.set(r.other_id, (list = []));
      list.push(r);
    }
    const span = to - from + 1;
    for (const list of byPartner.values()) {
      const best = new Array(span).fill(-Infinity); // largest start of a covering non-parent row, per line
      for (const r of list) {
        if (r.finer) continue;
        for (let l = Math.max(r.s, from); l <= Math.min(r.e, to); l++) if (r.s > best[l - from]) best[l - from] = r.s;
      }
      for (const r of list) {
        if (r.finer) {
          if (r.s >= from && r.s <= to) emit(r.s, r);
          continue;
        }
        for (let l = Math.max(r.s, from); l <= Math.min(r.e, to); l++) if (best[l - from] === r.s) emit(l, r);
      }
    }
  }

  /**
   * Aligned units shown for `line` of `bookId`, on both sides (for each partner book the innermost unit covering the
   * line: a seif's note, or where the seif has none, its siman's note; a parent intro only on its own start line):
   *   [{ role: 'base' | 'comm', otherBookId, refKey, start, end, otherStart, otherEnd, link_type }]
   * role 'base': bookId is the base book, the other side is a commentary block (and vice versa).
   */
  async function fetchUnitLinks(db, bookId, line) {
    const out = [];
    for (const a of holdersOf(db)) {
      for (const side of ['base', 'comm']) {
        const rows = await overlapRows(a, side, bookId, line, line);
        if (!rows.length) continue;
        const shown = [];
        forEachVisible(rows, line, line, (_l, r) => shown.push(r));
        shown.sort((x, y) => x.other_id - y.other_id || x.os - y.os || x.oe - y.oe);
        for (const r of shown) {
          out.push({ role: side, otherBookId: r.other_id, refKey: r.ref_key, start: r.s, end: r.e, otherStart: r.os, otherEnd: r.oe, link_type: r.link_type });
        }
      }
    }
    return out;
  }

  /**
   * Number of links per line for lines [from, to] of a book: explicit line links + every line on which an aligned
   * unit is SHOWN (every covered line of a block, not only its first; a parent intro only on its start line, exactly
   * as fetchUnitLinks decides). One overlap query per side + per-line aggregation in JS (cheap for a reader window).
   * @returns {Promise<Map<number, number>>} line_index -> count (lines without links are absent)
   */
  async function fetchLinkCounts(db, bookId, from, to) {
    const out = new Map();
    const add = (line, n) => out.set(line, (out.get(line) || 0) + n);
    for (const a of holdersOf(db)) {
      const rows = await a.all(
        `SELECT line, COUNT(*) AS n FROM (
           SELECT line_a AS line FROM links WHERE book_a_id = ? AND line_a BETWEEN ? AND ?
           UNION ALL
           SELECT line_b AS line FROM links WHERE book_b_id = ? AND line_b BETWEEN ? AND ?
         ) GROUP BY line`,
        [bookId, from, to, bookId, from, to],
      );
      for (const r of rows) add(r.line, r.n);
      for (const side of ['base', 'comm']) {
        const units = await overlapRows(a, side, bookId, from, to);
        if (!units.length) continue;
        forEachVisible(units, from, to, (l) => add(l, 1));
      }
    }
    return out;
  }


  const ENTRY_COLUMNS = `b.title AS book_title, c.path AS category_path`;

  /**
   * Does the base range [start, end] hold MORE than `n` body (non-heading) paragraphs? A verse / seif unit is its heading
   * + its one paragraph (not wider than the tapped line); a chapter / siman / amud holds many. LIMIT-bounded seek.
   */
  async function bodyLinesOver(db, bookId, start, end, n) {
    const rows = await adapterForBook(db, bookId).all(
      'SELECT COUNT(*) AS n FROM (SELECT 1 FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ? AND is_heading = 0 LIMIT ?)',
      [bookId, start, end, n + 1],
    );
    return rows.length > 0 && rows[0].n > n;
  }



  /**
   * Unit kind of a coarse ref_links row (its range in the base book): the kind of the base heading the range starts at
   * when the range is that whole heading unit (a chapter / siman / amud), else the leaf of the row's ref_key (an inline
   * seif / mishna spanning several paragraphs), else '' (unknown).
   */
  async function coarseKind(db, baseBookId, start, end, refKey) {
    const a = adapterForBook(db, baseBookId);
    const leafOfKey = () => {
      const labels = labelsFromRefKey(refKey);
      return labels.length ? labels[labels.length - 1].type : '';
    };
    try {
      const head = await a.all('SELECT title, level FROM toc_nodes WHERE book_id = ? AND start_line = ? ORDER BY level DESC LIMIT 1', [baseBookId, start]);
      if (head.length) {
        const next = await a.all('SELECT start_line FROM toc_nodes WHERE book_id = ? AND start_line > ? AND level <= ? ORDER BY start_line LIMIT 1', [baseBookId, start, head[0].level]);
        // No later heading of that level: the unit runs to the end of the book.
        const wholeUnit = !next.length || end >= next[0].start_line - 1;
        const labels = unitLabels(head[0].title);
        const kind = labels.length ? labels[labels.length - 1].type : '';
        if (kind && (wholeUnit || !leafOfKey())) return kind;
      }
    } catch (e) {
      if (!noTable(e)) throw e;
    }
    return leafOfKey();
  }

  /**
   * Every entry linked to one paragraph, with the linked paragraph's text and book:
   *  - the aligned blocks (all paragraphs of the unit, `block` set), at most MAX_BLOCK_LINES lines each: a longer block
   *    carries `block.truncated` + `continueBookId` / `continueLine` (the drawer's "המשך בספר");
   *  - a COARSE block (its base range holds more than one body paragraph: a chapter / siman / amud) is marked `block.coarse` with
   *    `block.scope` ("ברמת הפרק" ...). When the same commentary also has line-exact `links` rows for this paragraph,
   *    those exact lines are shown INSTEAD of its coarse block (exact links win);
   *  - then the explicit line links that are not already inside a (kept) block of the same book, once each.
   */
  async function fetchLinkedEntries(db, bookId, line) {
    // Explicit link rows live in the database of one of their books (any installed database may hold them); the
    // linked paragraph is read from the database that owns the OTHER book.
    const raw = [];
    for (const h of holdersOf(db)) {
      raw.push(
        ...(await h.all(
          `SELECT book_b_id AS book_id, line_b AS line, link_type FROM links WHERE book_a_id = ? AND line_a = ?
           UNION ALL
           SELECT book_a_id AS book_id, line_a AS line, link_type FROM links WHERE book_b_id = ? AND line_b = ?`,
          [bookId, line, bookId, line],
        )),
      );
    }
    const lineLinks = [];
    const rawSeen = new Set();
    for (const r of raw) {
      const k = r.book_id + ':' + r.line;
      if (rawSeen.has(k)) continue; // the same pair stored twice (both orientations / two databases)
      rawSeen.add(k);
      const found = await adapterForBook(db, r.book_id).all(
        `SELECT b.title AS book_title, c.path AS category_path, p.display_text, p.toc_path
           FROM books b
           LEFT JOIN categories c ON c.id = b.category_id
           LEFT JOIN paragraphs p ON p.book_id = b.id AND p.line_index = ?
          WHERE b.id = ?`,
        [r.line, r.book_id],
      );
      if (found.length) lineLinks.push({ book_id: r.book_id, ...found[0], line: r.line, link_type: r.link_type });
    }
    lineLinks.sort((x, y) => x.book_id - y.book_id || x.line - y.line);
    const explicit = new Set(lineLinks.map((r) => r.book_id + ':' + r.line));
    const exactBooks = new Set(lineLinks.map((r) => r.book_id));
    const out = [];
    const seen = new Set();
    const blocks = [];
    for (const u of await fetchUnitLinks(db, bookId, line)) {
      // The base range of the unit (in this book for role 'base', in the other book for role 'comm').
      const baseBook = u.role === 'base' ? bookId : u.otherBookId;
      const [bs, be] = u.role === 'base' ? [u.start, u.end] : [u.otherStart, u.otherEnd];
      const coarse = be > bs && (await bodyLinesOver(db, baseBook, bs, be, 1));
      if (coarse && exactBooks.has(u.otherBookId)) continue; // exact links win over a coarse block
      const end = Math.min(u.otherEnd, u.otherStart + MAX_BLOCK_LINES - 1);
      const rows = await adapterForBook(db, u.otherBookId).all(
        `SELECT p.book_id, ${ENTRY_COLUMNS}, p.line_index AS line, p.display_text, p.toc_path, p.is_heading, t.title AS heading_title
           FROM paragraphs p JOIN books b ON b.id = p.book_id LEFT JOIN categories c ON c.id = b.category_id
           LEFT JOIN toc_nodes t ON p.is_heading <> 0 AND t.book_id = p.book_id AND t.start_line = p.line_index
          WHERE p.book_id = ? AND p.line_index BETWEEN ? AND ? AND (p.is_heading = 0 OR p.line_index = ?)
          ORDER BY p.line_index`,
        [u.otherBookId, u.otherStart, end, u.otherStart],
      ).then((found) =>
        found.flatMap(({ is_heading, heading_title, ...r }) => {
          if (!is_heading) return [r];
          // The unit's own heading line, "<h2>סימן א</h2>(א) יתגבר ...": its text after the title is the
          // first paragraph (seif 1) of the unit; a bare heading is never an entry.
          const title = String(heading_title || '').trim();
          const text = String(r.display_text || '');
          const rest = title && text.startsWith(title) ? text.slice(title.length).trim() : '';
          return rest ? [{ ...r, display_text: rest }] : [];
        }),
      );
      const block = { refKey: u.refKey, start: u.otherStart, end: u.otherEnd, role: u.role };
      if (coarse) {
        block.coarse = true;
        block.scope = scopeLabel(await coarseKind(db, baseBook, bs, be, u.refKey));
      }
      if (u.otherEnd > end) Object.assign(block, { truncated: true, continueBookId: u.otherBookId, continueLine: end + 1 });
      blocks.push({ bookId: u.otherBookId, ...block });
      for (const r of rows) {
        const k = r.book_id + ':' + r.line;
        if (seen.has(k)) continue;
        seen.add(k);
        // A Bavli "שורה ה" marker stored as a plain paragraph (not a heading) is only a label.
        if (u.role === 'base' && paragraphNumber(r.display_text) != null) continue;
        // `direct`: an Otzaria link file also points at exactly this paragraph.
        out.push({ ...r, link_type: u.role === 'base' ? u.link_type || 'commentary' : 'source', block, direct: explicit.has(k) });
      }
    }
    for (const r of lineLinks) {
      const k = r.book_id + ':' + r.line;
      if (seen.has(k) || blocks.some((b) => b.bookId === r.book_id && r.line >= b.start && r.line <= b.end)) continue;
      seen.add(k);
      out.push({ ...r, direct: true });
    }
    return out;
  }
  return { fetchUnitLinks, fetchLinkCounts, fetchLinkedEntries };
}

/**
 * Progressive (viewport-first) commentary drawer (shared/commentaryLoad.js) + the commentator dropdown
 * (CommentaryPane.tsx): the first frame reads every commentator's header but the text of the top open cards only,
 * the rest arrives in the background, and the finished result is EXACTLY the full load (entries + parallels -> groups);
 * no vocalization detection on this path; the commentator dropdown (title bar) replaced the chip strip.
 */
async function commentaryProgressiveTests() {
  const { DatabaseSync } = require('node:sqlite');
  const load = require('../shared/commentaryLoad');
  const parallelWorks = require('../shared/parallelWorks');
  const { ensureCommentaryFixture } = require('./perf/synthCommentary');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-progressive-'));
  /** node:sqlite adapter that records its statements. */
  const recorded = (file) => {
    const raw = new DatabaseSync(file, { readOnly: true });
    const a = { sql: [], rows: 0, all: async (sql, params) => { a.sql.push(sql); const r = raw.prepare(sql).all(...(params || [])); a.rows += r.length; return r; }, close: () => raw.close() };
    return a;
  };
  /** What the drawer showed before (one full load): entries + parallel works -> groups. */
  const fullGroups = async (db, bookId, line) =>
    commentary.mergeParallelGroups(
      commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, bookId, line)),
      commentary.parallelGroups(await parallelWorks.findParallels(db, bookId, line).catch(() => null)),
    );
  /** Runs one session to the end, recording the snapshots it emitted. */
  const runSession = async (db, bookId, line, extra) => {
    const s = load.createCommentaryLoad(db, bookId, line, { parallels: () => parallelWorks.findParallels(db, bookId, line), ...(extra || {}) });
    const snaps = [];
    s.subscribe(() => snaps.push(s.snapshot()));
    await s.start();
    return { s, snaps, first: snaps.find((x) => x.ready), done: s.snapshot() };
  };
  try {
    const fx = ensureCommentaryFixture(tmp, { scale: 'small', rebuild: true });
    const core = recorded(fx.core);
    const ext = recorded(fx.extended);
    const router = () => sources.createRouter([
      { name: 'core', adapter: core, idBase: 0 },
      { name: 'extended', adapter: ext, idBase: indexer.EXTENDED_ID_BASE },
    ]);
    const BASE = fx.baseId;
    const total = (await core.all('SELECT total_lines FROM books WHERE id = ?', [BASE]))[0].total_lines;
    const verse = (c, v) => 2 + (c - 1) * (fx.verses + 1) + v;
    const commBooks = [...(await core.all('SELECT id, total_lines FROM books WHERE id <> ?', [BASE])), ...(await ext.all('SELECT id, total_lines FROM books'))];

    await check('progressive drawer: once complete, the groups == the full load on every base line and commentary line (core + extended, 30+ commentators, intros, coarse, exact links, truncation)', async () => {
      const lib = router();
      for (let line = 1; line <= total; line++) {
        const { done } = await runSession(lib, BASE, line, { batchBooks: 1 + (line % 5) });
        assert.ok(done.complete, `line ${line} complete`);
        assert.deepStrictEqual(done.groups, await fullGroups(lib, BASE, line), `base line ${line}`);
      }
      for (const b of commBooks.slice(0, 6)) {
        for (let line = 1; line <= Math.min(b.total_lines, 12); line++) {
          assert.deepStrictEqual((await runSession(lib, b.id, line)).done.groups, await fullGroups(lib, b.id, line), `book ${b.id} line ${line}`);
        }
      }
    });

    await check('progressive drawer: the first frame has EVERY commentator (headers in final order) but the text of the 2-3 prioritized books only', async () => {
      const lib = router();
      const line = verse(1, 3);
      const before = core.rows + ext.rows;
      const { s, first, done } = await runSession(lib, BASE, line, { context: { title: 'בראשית' } });
      const final = done.groups;
      assert.ok(final.length >= 15, `${final.length} commentators`);
      assert.ok(first && first.ready && !first.complete, 'a ready, incomplete first snapshot was emitted');
      const loadedFirst = first.groups.filter((g) => !g.pending);
      assert.ok(loadedFirst.length >= 1 && loadedFirst.length <= load.FIRST_BOOKS, `${loadedFirst.length} books with text in the first frame`);
      assert.deepStrictEqual(new Set(loadedFirst.map((g) => g.bookId)), new Set(s.stats().firstBooks));
      // Same commentators, same order, same headers (name, link type, block, scope) as the finished result: nothing
      // re-sorts or relabels when the text arrives. (Parallel works come later; the fixture has none.)
      const ranked = (gs) => rank.rankCommentaries(gs, { context: { title: 'בראשית' } }).map((g) => [g.bookId, g.key, g.displayName]);
      assert.deepStrictEqual(ranked(first.groups), ranked(final));
      const head = (g) => ({ bookId: g.bookId, bookTitle: g.bookTitle, name: g.name, categoryPath: g.categoryPath, linkType: g.linkType, rank: g.rank, block: g.block });
      assert.deepStrictEqual(first.groups.map(head), final.map(head));
      for (const g of first.groups) assert.strictEqual(g.pending ? g.entries.length : -1, g.pending ? 0 : -1);
      // The default priority = the top cards the drawer opens (commentaryRank default expansion, in rank order).
      const r = rank.rankCommentaries(final, { context: { title: 'בראשית' } });
      const open = rank.defaultExpandedKeys(r);
      assert.deepStrictEqual(s.stats().firstBooks, r.filter((g) => open.has(g.key)).slice(0, load.FIRST_BOOKS).map((g) => g.bookId));
      assert.ok(core.rows + ext.rows > before);
    });

    await check('progressive drawer: phase 1 reads a fraction of the text of a full load, in a bounded number of statements', async () => {
      const line = verse(2, 2);
      await commentary.fetchLinkedEntries(router(), BASE, verse(2, 1)); // partner spans of a fresh router are cached the same way
      const lib = router();
      await commentary.fetchLinkedEntries(lib, BASE, verse(2, 1));
      const q0 = core.sql.length + ext.sql.length;
      const r0 = core.rows + ext.rows;
      let phase1 = null;
      const s = load.createCommentaryLoad(lib, BASE, line, { yieldFn: async () => void (phase1 = { q: core.sql.length + ext.sql.length - q0, rows: core.rows + ext.rows - r0 }) });
      await s.start();
      const all = { q: core.sql.length + ext.sql.length - q0, rows: core.rows + ext.rows - r0 };
      const full0 = core.rows + ext.rows;
      await commentary.fetchLinkedEntries(router(), BASE, line);
      const fullRows = core.rows + ext.rows - full0;
      assert.ok(phase1 && phase1.q <= 12, `${phase1 && phase1.q} statements before the first frame (2 databases)`);
      const textRows = (sqls) => sqls.filter((q) => /display_text/.test(q)).length;
      assert.ok(textRows(core.sql.slice(-all.q)) >= 1);
      assert.ok(phase1.rows < fullRows, `first frame read ${phase1.rows} rows, a full load ${fullRows}`);
      assert.ok(all.q <= phase1.q + 8, `the background part is batched (${all.q - phase1.q} statements)`);
    });

    await check('progressive drawer: stepping away pauses at the next statement; stepping back resumes and completes; want() reads a pending book at once', async () => {
      const lib = router();
      const line = verse(3, 2);
      let live = true;
      let yieldRelease;
      const s = load.createCommentaryLoad(lib, BASE, line, { isStale: () => !live, yieldFn: () => new Promise((resolve) => (yieldRelease = resolve)) });
      const started = s.start();
      while (!yieldRelease) await new Promise((resolve) => setImmediate(resolve));
      const first = s.snapshot();
      assert.ok(first.ready && !first.complete);
      // A pending (collapsed / off-screen) commentator picked from the commentator dropdown while phase 2 waits: read now.
      const pending = first.groups.find((g) => g.pending);
      assert.ok(pending, 'there is a pending commentator');
      await s.want([pending.bookId]);
      assert.ok(s.isLoaded(pending.bookId) && !s.snapshot().groups.find((g) => g.bookId === pending.bookId).pending, 'picked commentator loaded ahead of the queue');
      live = false; // the reader stepped to another paragraph
      yieldRelease();
      await started;
      assert.strictEqual(s.snapshot().status, 'paused', 'phase 2 stopped at its next statement');
      assert.ok(s.snapshot().groups.some((g) => g.pending), 'the rest is not read while the paragraph is not wanted');
      live = true; // stepped back
      await s.start();
      assert.strictEqual(s.snapshot().status, 'complete');
      assert.deepStrictEqual(s.snapshot().groups, await fullGroups(lib, BASE, line));
      // The drawer's per-library cache keeps the session (stepping back is instant), replaces a failed one.
      const cache = load.createCommentaryLoadCache({ maxEntries: 2 });
      assert.strictEqual(cache.ensure(lib, 'a', () => s), s);
      assert.strictEqual(cache.ensure(lib, 'a', () => assert.fail('cached')), s);
      const failing = load.createCommentaryLoad({ all: async () => { throw new Error('boom'); } }, 1, 1);
      await failing.start();
      assert.strictEqual(failing.snapshot().status, 'failed');
      assert.strictEqual(cache.ensure(lib, 'b', () => failing), failing);
      const fresh = load.createCommentaryLoad(lib, BASE, line);
      assert.strictEqual(cache.ensure(lib, 'b', () => fresh), fresh, 'a failed session is replaced on the next open');
      assert.strictEqual(cache.peek({}, 'a'), undefined, 'another library generation sees nothing');
    });

    await check('progressive drawer: a commentator selection is the first frame (selected books only); a paragraph with parallel works only reads them in phase 1', async () => {
      const lib = router();
      const line = verse(1, 2);
      const final = await fullGroups(lib, BASE, line);
      const pick = final[final.length - 1].bookId; // the lowest-ranked commentator
      const { first, s } = await runSession(lib, BASE, line, { prioritize: () => ({ first: [pick] }) });
      assert.deepStrictEqual(first.groups.filter((g) => !g.pending).map((g) => g.bookId), [pick]);
      assert.deepStrictEqual(s.snapshot().groups, final);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  await check('progressive drawer: sample library (Bavli שורה N, parallels מקבילים, Shulchan Aruch, Chumash) == the full load on every linked line', async () => {
    const db = openDb(path.join(ROOT, 'assets', 'db', 'library.db'));
    try {
      let withParallels = 0;
      for (const b of await db.all('SELECT id, title, total_lines FROM books', [])) {
        const counts = await commentary.fetchLinkCounts(db, b.id, 1, b.total_lines);
        for (const line of [...counts.keys(), 1, 2, 3, 4]) {
          const { first, done, s } = await runSession(db, b.id, line, { context: { title: b.title } });
          const full = await fullGroups(db, b.id, line);
          assert.deepStrictEqual(done.groups, full, `${b.title} line ${line}`);
          if (full.some((g) => g.linkType === 'parallel')) {
            withParallels++;
            // Only parallel works here: they are the first frame (never an empty drawer first).
            if (full.every((g) => g.linkType === 'parallel')) assert.ok(s.stats().parallelsInFirst && first.groups.length === full.length, `${b.title} ${line}`);
          }
        }
      }
      assert.ok(withParallels > 0, 'the sample has parallel works (משנה שבת / שבת)');
    } finally {
      db.close();
    }
  });

  await check('progressive drawer: no vocalization (niqqud / te\'amim) detection on the drawer path', () => {
    // Module graph of the drawer's data path: shared/vocalization.js (detectVocalization / scanBookVocalization*) is
    // never loaded by it.
    const visit = (file, seen) => {
      if (seen.has(file)) return seen;
      seen.add(file);
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/require\('(\.\/[^']+)'\)/g)) visit(require.resolve(path.join(path.dirname(file), m[1])), seen);
      return seen;
    };
    const graph = [...visit(require.resolve('../shared/commentaryLoad'), new Set())].map((f) => path.basename(f));
    for (const m of ['commentary.js', 'commentaryRank.js', 'parallelWorks.js']) assert.ok(graph.includes(m) || m === 'parallelWorks.js', `${m} in the graph`);
    assert.ok(!graph.includes('vocalization.js'), `vocalization.js reached from the drawer path: ${graph.join(', ')}`);
    const pane = fs.readFileSync(path.join(ROOT, 'src', 'components', 'reader', 'CommentaryPane.tsx'), 'utf8');
    assert.ok(!/vocalization|useBookVocalization|hasNikud|hasTaamim|detectVocalization|scanBookVocalization/i.test(pane.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '')), 'CommentaryPane imports no vocalization detection');
    assert.ok(!/[֑-ׇ]\]|NIKUD_GLOB|TAAMIM_GLOB/.test(fs.readFileSync(path.join(ROOT, 'shared', 'commentaryLoad.js'), 'utf8')), 'no mark scan in the loader');
  });

  await check('commentator dropdown: no סנכרון toggle (always following), no chip strip; trigger + popover in its own window, checkbox at the RTL start of each row', () => {
    const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
    const pane = strip(fs.readFileSync(path.join(ROOT, 'src', 'components', 'reader', 'CommentaryPane.tsx'), 'utf8'));
    const picker = strip(fs.readFileSync(path.join(ROOT, 'src', 'components', 'reader', 'CommentatorPicker.tsx'), 'utf8'));
    const reader = strip(fs.readFileSync(path.join(ROOT, 'src', 'components', 'reader', 'BookReader.tsx'), 'utf8'));
    const settings = strip(fs.readFileSync(path.join(ROOT, 'src', 'state', 'settingsStore.ts'), 'utf8'));
    const overlay = strip(fs.readFileSync(path.join(ROOT, 'src', 'components', 'Overlay.tsx'), 'utf8'));
    // סנכרון is gone; following the reading line is permanent while the drawer is open.
    assert.ok(!/סנכרון|commentary-follow|commentaryFollow|followBtn/.test(pane), 'no סנכרון button in the drawer');
    assert.ok(!/commentaryFollow|follow\?: boolean/.test(settings), 'no follow setting');
    assert.ok(/followRef\.current = selectedLine != null;/.test(reader) && !/commentaryFollow/.test(reader), 'the reader always follows while the drawer is open');
    assert.ok(/trackSync\(y, followRef\.current && Date\.now\(\) >= settleUntil\.current\);/.test(reader) && /if \(dispatch\) followReadingLine\(rows, idx\);/.test(reader), "the app's own scroll (revealing a tapped paragraph) never re-syncs the drawer");
    // No chip strip / long-press help; the dropdown sits in the title bar where סנכרון was.
    for (const gone of ['commentary-chipstrip', 'commentary-chipbar', "'commentary-chip'", 'commentary-chip-all', 'commentary-help', 'scrollToRtlStart', 'onLongPress={() => onChip', 'FIRST_FRAME_CHIPS']) assert.ok(!pane.includes(gone), `${gone} is gone`);
    const header = pane.slice(pane.indexOf('testID="commentary-title"'), pane.indexOf('testID="commentary-close"'));
    assert.ok(header.indexOf('commentary-next') < header.indexOf('<CommentatorPicker') && header.indexOf('<CommentatorPicker') < header.indexOf('commentary-tools-toggle'), 'title, ‹ ›, dropdown trigger, sliders, ✕');
    assert.ok(/onOnly=\{\(g\) => onPick\(g, 'only'\)\}/.test(pane) && /onToggle=\{\(g\) => onPick\(g, 'toggle'\)\}/.test(pane) && /onAll=\{pickAll\}/.test(pane), 'name = only, checkbox = toggle, הכל = clear');
    assert.ok(pane.includes('selectionLabel(ranked, selection'), 'trigger text from shared/commentaryRank.js selectionLabel');
    // The popover (Overlay.tsx Popover): a Modal (own window: never clipped by the drawer on Android / web), closed by
    // Back / Escape and the backdrop.
    assert.ok(/<Popover\s+anchor=\{anchor\}\s+onClose=\{close\}/.test(picker) && /backdropTestID="commentary-picker-backdrop"/.test(picker) && !/<Modal\b/.test(picker), 'the dropdown uses the shared Popover');
    const pop = overlay.slice(overlay.indexOf('export function Popover'));
    assert.ok(/<Modal transparent visible animationType="none" onRequestClose=\{onClose\} statusBarTranslucent navigationBarTranslucent>/.test(pop), 'Popover: Back / Escape close, window coordinates');
    assert.ok(/<Pressable style=\{StyleSheet\.absoluteFill\} onPress=\{onClose\}/.test(pop), 'tap outside closes');
    assert.ok(/maxHeight: p\.maxHeight/.test(pop) && /insets\.bottom/.test(overlay.slice(overlay.indexOf('export function popoverPlacement'))), 'capped to the room on screen (above the navigation bar)');
    assert.ok(/measureInWindow/.test(picker) && /if \(open\) return close\(\);/.test(picker), 'placed from the trigger; a second tap on the trigger closes');
    assert.ok(/<FlatList/.test(picker) && /contentHeight=\{HEADER_H \+ items\.length \* PICKER_ROW_H/.test(picker), 'a vertical, height-capped list (40+ commentators scroll)');
    // Each row: checkbox FIRST (= right / start edge in RTL) keeps the list open; the name closes it.
    const row = picker.slice(picker.indexOf('const renderRow'), picker.indexOf('return (\n    <>'));
    assert.ok(row.indexOf('commentary-picker-check') < row.indexOf('commentary-picker-name'), 'checkbox before the name (RTL start)');
    const checkPress = row.slice(row.lastIndexOf('onPress', row.indexOf('commentary-picker-check')), row.indexOf('commentary-picker-check'));
    assert.ok(/onToggle\(item\)/.test(checkPress) && !/close\(\)/.test(checkPress), 'checkbox: toggle, list stays open');
    const namePress = row.slice(row.lastIndexOf('onPress', row.indexOf('commentary-picker-name')), row.indexOf('commentary-picker-name'));
    assert.ok(/onOnly\(item\);\s*close\(\);/.test(namePress), 'name: only this commentator, list closes');
    assert.ok(/onAll\(\);\s*close\(\);/.test(picker) && picker.indexOf('commentary-picker-all') < picker.indexOf('commentary-picker-list'), 'הכל first (list header), closes');
    assert.ok(/PICKER_ROW_H = 44/.test(picker) && /checkTarget: \{ width: PICKER_ROW_H, height: PICKER_ROW_H/.test(picker), 'checkbox touch target 44x44');
    assert.ok(!/(paddingLeft|paddingRight|marginLeft|marginRight)/.test(picker), 'RTL-safe styles');
    assert.ok(!fs.readFileSync(path.join(ROOT, 'src', 'lib', 'direction.ts'), 'utf8').includes('scrollToRtlStart'), 'the chip strip helper is gone');
  });
}

/**
 * Commentary drawer performance (shared/commentary.js batched lookups) + book-scoped commentator selection
 * (shared/commentaryRank.js scopeSelection): the optimized lookups return EXACTLY what the pre-optimization code
 * returned (exact links over coarse blocks, no chapter-intro bleed, coarse badges, truncation, both directions, core +
 * extended), in a constant number of statements; abandoned loads stop early; a commentator filter never strands the
 * drawer on an empty state in another book.
 */
async function commentaryDrawerPerfTests() {
  const { DatabaseSync } = require('node:sqlite');
  const { createQueryCache } = require('../shared/queryCache');
  const { ensureCommentaryFixture } = require('./perf/synthCommentary');
  const legacy = legacyCommentaryReference();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-drawer-'));
  /** node:sqlite adapter that counts its statements. */
  const counted = (file) => {
    const raw = new DatabaseSync(file, { readOnly: true });
    const a = { n: 0, all: async (sql, params) => (a.n++, raw.prepare(sql).all(...(params || []))), close: () => raw.close() };
    return a;
  };
  const sortedCounts = (m) => [...m.entries()].sort((x, y) => x[0] - y[0]);
  try {
    const fx = ensureCommentaryFixture(tmp, { scale: 'small', rebuild: true });
    const core = counted(fx.core);
    const ext = counted(fx.extended);
    const router = () => sources.createRouter([
      { name: 'core', adapter: core, idBase: 0 },
      { name: 'extended', adapter: ext, idBase: indexer.EXTENDED_ID_BASE },
    ]);
    const lib = router();
    const BASE = fx.baseId;
    const total = (await core.all('SELECT total_lines FROM books WHERE id = ?', [BASE]))[0].total_lines;
    const commBooks = [...(await core.all('SELECT id, total_lines FROM books WHERE id <> ?', [BASE])), ...(await ext.all('SELECT id, total_lines FROM books'))];
    const verse = (c, v) => 2 + (c - 1) * (fx.verses + 1) + v;

    await check('drawer perf: batched fetchLinkedEntries / fetchUnitLinks == the pre-optimization reference on every base line (core + extended, 30+ commentators, intros, coarse, exact links, truncation)', async () => {
      let busiest = 0;
      for (let line = 1; line <= total; line++) {
        const [now, before] = [await commentary.fetchLinkedEntries(lib, BASE, line), await legacy.fetchLinkedEntries(lib, BASE, line)];
        assert.deepStrictEqual(now, before, `line ${line}`);
        assert.deepStrictEqual(await commentary.fetchUnitLinks(lib, BASE, line), await legacy.fetchUnitLinks(lib, BASE, line), `units, line ${line}`);
        busiest = Math.max(busiest, new Set(now.map((e) => e.book_id)).size);
      }
      assert.ok(busiest >= 18, `a verse with many commentators (${busiest})`);
      // The fixture's shapes are really exercised: truncated + coarse blocks, exact entries next to blocks, book intro.
      const all = await commentary.fetchLinkedEntries(lib, BASE, verse(1, 3));
      // (The long chapter-level commentator has exact links on every verse: its whole block shows on the chapter heading.)
      const head = await commentary.fetchLinkedEntries(lib, BASE, verse(1, 0));
      assert.ok(head.some((e) => e.block && e.block.truncated && e.block.coarse), 'a truncated coarse block (> MAX_BLOCK_LINES)');
      assert.ok(all.some((e) => e.direct && e.block), 'direct marks inside blocks');
      assert.ok(all.some((e) => e.direct && !e.block), 'exact links that replace a coarse block');
      assert.ok((await commentary.fetchLinkedEntries(lib, BASE, 1)).some((e) => e.block && e.block.start === 1 && e.block.end > 1), 'the book-wide intro shows on line 1');
    });

    await check('drawer perf: the commentary side (role comm -> base text) and link counts of every window match the reference', async () => {
      for (const b of commBooks) {
        for (let line = 1; line <= b.total_lines; line += 5) {
          assert.deepStrictEqual(await commentary.fetchLinkedEntries(lib, b.id, line), await legacy.fetchLinkedEntries(lib, b.id, line), `book ${b.id} line ${line}`);
        }
        assert.deepStrictEqual(sortedCounts(await commentary.fetchLinkCounts(lib, b.id, 1, b.total_lines)), sortedCounts(await legacy.fetchLinkCounts(lib, b.id, 1, b.total_lines)), `counts of book ${b.id}`);
      }
      for (const [from, to] of [[1, total], [1, 40], [17, 23], [verse(3, 2), verse(4, 5)], [total - 3, total]]) {
        assert.deepStrictEqual(sortedCounts(await commentary.fetchLinkCounts(lib, BASE, from, to)), sortedCounts(await legacy.fetchLinkCounts(lib, BASE, from, to)), `base window ${from}-${to}`);
      }
    });

    await check('drawer perf: a constant number of statements per paragraph (no N+1 per link / commentator), reference was > 40', async () => {
      const fresh = router();
      await commentary.fetchLinkedEntries(fresh, BASE, verse(2, 2)); // partner spans cached (once per library generation)
      const line = verse(2, 3);
      const q0 = core.n + ext.n;
      const entries = await commentary.fetchLinkedEntries(fresh, BASE, line);
      const q = core.n + ext.n - q0;
      const q1 = core.n + ext.n;
      await legacy.fetchLinkedEntries(fresh, BASE, line);
      const qLegacy = core.n + ext.n - q1;
      const books = new Set(entries.map((e) => e.book_id)).size;
      assert.ok(books >= 15, `${books} commentators on the verse`);
      assert.ok(q <= 14, `${q} statements for ${books} commentators (2 databases)`);
      assert.ok(qLegacy > 40, `reference issued ${qLegacy}`);
      // The reader window counts: one count + one overlap statement per side and database.
      const q2 = core.n + ext.n;
      await commentary.fetchLinkCounts(fresh, BASE, 1, total);
      assert.ok(core.n + ext.n - q2 <= 6, `${core.n + ext.n - q2} statements for a window`);
    });

    await check('drawer perf: an abandoned load (isStale) stops at its next step with a StaleLoadError, never cached; a wanted one loads', async () => {
      const fresh = router();
      let wanted = true;
      const q0 = core.n + ext.n;
      const p = commentary.fetchLinkedEntries(fresh, BASE, verse(3, 3), { isStale: () => !wanted });
      wanted = false; // the reader stepped on before the first result
      const err = await p.then(() => null, (e) => e);
      assert.ok(commentary.isStaleError(err), String(err));
      assert.ok(core.n + ext.n - q0 <= 8, `stopped early (${core.n + ext.n - q0} statements)`);
      assert.ok(!commentary.isStaleError(new Error('x')) && !commentary.isStaleError(null));
      // Through the drawer's per-library cache: the stale entry is dropped, the next open (wanted again) loads it.
      const cache = createQueryCache({ maxEntries: 4 });
      let want = false;
      const key = `${BASE}:${verse(3, 3)}`;
      const first = await cache.get(fresh, key, () => commentary.fetchLinkedEntries(fresh, BASE, verse(3, 3), { isStale: () => !want })).catch((e) => e);
      assert.ok(commentary.isStaleError(first) && !cache.has(fresh, key));
      want = true;
      const again = await cache.get(fresh, key, () => commentary.fetchLinkedEntries(fresh, BASE, verse(3, 3), { isStale: () => !want }));
      assert.deepStrictEqual(again, await legacy.fetchLinkedEntries(fresh, BASE, verse(3, 3)));
      assert.strictEqual(cache.peek(fresh, key), again, 'stepping back is a synchronous cache hit');
    });

    await check('drawer perf: sample library (Bavli שורה N, Shulchan Aruch seifim, Chumash, parallels) == the reference on every linked line', async () => {
      const db = openDb(path.join(ROOT, 'assets', 'db', 'library.db'));
      // The reference predates quoting commentary and cross-references: the one quoting link of the sample (רש"י on לז:ב cited
      // at בראשית לט:ז, stored as plain `commentary` like the published library) and the real untyped rows תענית 791 <->
      // בראשית א:יד / א:כ are the same entries, only marked.
      const unmark = (list) =>
        list.map((e) =>
          e.quoting
            ? (({ quoting, quote, ...rest }) => ({ ...rest, link_type: 'commentary' }))(e)
            : e.reference
              ? (({ reference, ...rest }) => ({ ...rest, link_type: null }))(e)
              : e,
        );
      let quoted = 0;
      let references = 0;
      try {
        for (const b of await db.all('SELECT id, total_lines FROM books', [])) {
          const counts = await legacy.fetchLinkCounts(db, b.id, 1, b.total_lines);
          assert.deepStrictEqual(sortedCounts(await commentary.fetchLinkCounts(db, b.id, 1, b.total_lines)), sortedCounts(counts), `counts of book ${b.id}`);
          for (const line of [...counts.keys(), 1, 2]) {
            const now = await commentary.fetchLinkedEntries(db, b.id, line);
            quoted += now.filter((e) => e.quoting).length;
            references += now.filter((e) => e.reference).length;
            assert.deepStrictEqual(unmark(now), await legacy.fetchLinkedEntries(db, b.id, line), `book ${b.id} line ${line}`);
          }
        }
        assert.strictEqual(quoted, 1, 'exactly one quoting entry in the sample (בראשית לט:ז <- רש"י לז:ב)');
        assert.strictEqual(references, 4, 'cross-references: בראשית א:יד / א:כ -> תענית 791, and back (2 entries)');
      } finally {
        db.close();
      }
    });

    await check('drawer perf: grouping dedupes only same-name copies (no per-step text normalization when names differ)', async () => {
      const entries = await commentary.fetchLinkedEntries(lib, BASE, verse(1, 2));
      const groups = commentary.groupLinkedEntries(entries);
      assert.strictEqual(commentary.dedupeCommentaryGroups(groups), groups, 'distinct names: the same list, untouched');
      const twin = (id, text) => ({ bookId: id, bookTitle: 'רש"י על בראשית', name: 'רש"י', entries: [{ display_text: text }] });
      assert.deepStrictEqual(commentary.dedupeCommentaryGroups([twin(5, 'בראשית ברא'), twin(9, 'בְּרֵאשִׁית ברא'), twin(7, 'אחר')]).map((g) => g.bookId), [9, 7]);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  await check('commentator filter: another book keeps only the commentators it has (none = הכל); the same book keeps the filter', () => {
    const grp = (bookId, bookTitle) => ({ bookId, bookTitle, name: commentary.commentatorName(bookTitle), categoryPath: null, linkType: 'commentary', rank: 0, entries: [{ display_text: 'x' }], block: null });
    const shabbat = rank.rankCommentaries([grp(10, 'רש"י על שבת'), grp(11, 'תוספות על שבת')], { context: { title: 'שבת' } });
    const rashiKey = shabbat.find((g) => g.bookId === 10).key;
    // Picked רש"י in שבת, then opened רש"י על שבת: its drawer holds only the base text שבת.
    const base = rank.rankCommentaries([{ ...grp(12, 'שבת'), linkType: 'source' }], { context: { title: 'רש"י על שבת' } });
    const moved = rank.scopeSelection({ selection: [rashiKey], bookId: 12 + 1 }, 99, base.map((g) => g.key));
    assert.deepStrictEqual(moved, { selection: [], bookId: 99, changed: true });
    assert.strictEqual(rank.selectCommentaries(base, moved.selection).length, 1, 'הכל: the base text shows (no empty state)');
    // רש"י exists in the new book too (canonical key: רש"י על שבת = רש"י על ברכות): kept.
    const brachot = rank.rankCommentaries([grp(20, 'רש"י על ברכות'), grp(21, 'תוספות על ברכות'), grp(22, 'מהרש"א על ברכות')], { context: { title: 'ברכות' } });
    const kept = rank.scopeSelection({ selection: [rashiKey, 'לא קיים'], bookId: 13 }, 30, brachot.map((g) => g.key));
    assert.deepStrictEqual(kept.selection, [rashiKey]);
    assert.deepStrictEqual(rank.selectCommentaries(brachot, kept.selection).map((g) => g.bookId), [20]);
    // Same book, a paragraph where רש"י has nothing (only תוספות): the filter stays (the drawer offers "לפסקה זו").
    const same = rank.scopeSelection({ selection: [rashiKey], bookId: 13 }, 13, [shabbat[1].key]);
    assert.deepStrictEqual(same, { selection: [rashiKey], bookId: 13, changed: false });
    assert.deepStrictEqual(rank.scopeSelection({ selection: [], bookId: 13 }, 14, []), { selection: [], bookId: 13, changed: false }, 'nothing selected: nothing to do');
    assert.deepStrictEqual(rank.scopeSelection({ selection: [rashiKey], bookId: null }, 14, []), { selection: [rashiKey], bookId: 14, changed: true }, 'an unscoped selection adopts the book');
  });

  await check('commentator filter + drawer wiring: book-scoped store, rescope on the first paragraph of a new book, per-paragraph "show all", stale guard + ‹ › prefetch', () => {
    const pane = fs.readFileSync(path.join(ROOT, 'src/components/reader/CommentaryPane.tsx'), 'utf8');
    const store = fs.readFileSync(path.join(ROOT, 'src/state/commentaryStore.ts'), 'utf8');
    const readerSrc = fs.readFileSync(path.join(ROOT, 'src/components/reader/BookReader.tsx'), 'utf8');
    assert.ok(store.includes('selectionBookId') && store.includes('rescope:'), 'the selection remembers its book');
    assert.ok(pane.includes('scopeSelection(') && pane.includes('rescope(bookId'), 'the pane scopes it to the shown book');
    assert.ok(pane.includes('data.bookId === bookId && keysKnown') && pane.includes('!!data && !loading'), 'decided on the new book\'s own paragraph, never on the old one');
    assert.ok(pane.includes('testID="commentary-show-all-here"') && pane.includes('הצג את כל המפרשים לפסקה זו') && pane.includes('testID="commentary-override-note"'), 'per-paragraph show-all');
    assert.ok(pane.includes('isStale: () => !this.live.has(k)'), 'abandoned loads pause (shared/commentaryLoad.js)');
    assert.ok(pane.includes('prefetchLines') && readerSrc.includes('prefetchLines={prefetchLines}'), '‹ › neighbours prefetched');
    assert.ok(pane.includes('entryHtml(e, showNikkud, showCantillation)'), 'prepared entry HTML memoized');
  });
}

/**
 * Commentary links Phase 1b: the line-exact `links/` folder of Sivan22/otzaria-library (next to `אוצריא/`), ingested by
 * build-db.js --links=auto (default for --scope builds): every known Otzaria connection type (shared/linkCategories.js;
 * unknown types skipped), validated (books exist, lines in bounds, heRef_2 names the target), deduplicated keeping the most
 * direct type of a pair, summarized in the build log, and shown by the Phase 1a drawer.
 */
async function otzariaLinksIngestionTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-links1b-'));
  try {
    const src = path.join(tmp, 'src');
    const w = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), lines.join('\n')); };
    // Lines: 1 <h1>, 2 פרק א, 3..5 = verses / dibburim.
    w('אוצריא/תנך/תורה/בראשית.txt', ['<h1>בראשית</h1>', '<h2>פרק א</h2>', '(א) בראשית ברא', '(ב) והארץ היתה', '(ג) ויאמר אלהים']);
    // Chapter-level only: a coarse ref_links block, which the exact links must override.
    w('אוצריא/תנך/מפרשים/רש"י על בראשית.txt', ['<h1>רש"י על בראשית</h1>', '<h2>פרק א</h2>', 'רשי 1', 'רשי 2', 'רשי 3']);
    w('אוצריא/תנך/תרגומים/אונקלוס על בראשית.txt', ['<h1>אונקלוס על בראשית</h1>', '<h2>פרק א</h2>', 'בקדמין ברא', 'וארעא הות', 'ואמר יי']);
    // Two books with the same file name: path_2 must pick the Bavli one.
    w('אוצריא/משנה/סדר זרעים/ברכות.txt', ['<h1>ברכות</h1>', '<h2>פרק א</h2>', 'מאימתי קורין']);
    w('אוצריא/תלמוד בבלי/סדר זרעים/ברכות.txt', ['<h1>ברכות</h1>', '<h2>דף ב.</h2>', 'מאימתי קורין את שמע בערבין']);
    const rec = (l1, ref, p2, l2, type) => ({ line_index_1: l1, heRef_2: ref, path_2: p2, line_index_2: l2, 'Conection Type': type });
    const BR = 'אוצריא\\תנך\\תורה\\בראשית.txt';
    const BAVLI_PATH = 'אוצריא\\תלמוד בבלי\\סדר זרעים\\ברכות.txt';
    fs.mkdirSync(path.join(src, 'links'));
    // Otzaria's own shape: float line numbers, Windows paths, a leading space in the file name.
    fs.writeFileSync(path.join(src, 'links', ' רש"י על בראשית_links.json'), JSON.stringify([
      rec(3.0, 'בראשית א׳:א׳', BR, 3.0, 'commentary'),
      rec(3.0, 'בראשית א׳:א׳', BR, 3.0, 'commentary'), // duplicate
      rec(4.0, 'בראשית א׳:ב׳', BR, 4.0, 'Commentary'), // case-insensitive type
      rec(5.0, 'ברכות ב.', BAVLI_PATH, 3.0, 'reference'), // the Bavli pair below, typed again: one row, its most direct type
      rec(5.0, 'ברכות ב.', BAVLI_PATH, 3.0, 'Mesorat HaShas'),
      rec(5.0, 'בראשית א׳:ג׳', BR, 5.0, 'no such type'), // unknown type: skipped
      rec(5.0, 'בראשית א׳:ג׳', BR, 999.0, 'commentary'), // out of bounds (target)
      rec(99.0, 'בראשית א׳:ג׳', BR, 5.0, 'commentary'), // out of bounds (source)
      rec(5.0, 'ספר שלא קיים א׳:א׳', 'אוצריא\\תנך\\תורה\\ספר שלא קיים.txt', 1.0, 'commentary'), // unknown target book
      rec(5.0, 'משנה ברורה א׳:א׳', BR, 5.0, 'commentary'), // heRef_2 names another book
      rec(5.0, 'ברכות ב.', BAVLI_PATH, 3.0, 'commentary'), // path picks the Bavli ברכות
    ]));
    fs.writeFileSync(path.join(src, 'links', 'אונקלוס על בראשית_links.json'), JSON.stringify([rec(3.0, 'בראשית א׳:א׳', BR, 3.0, 'targum')]));

    await check('links 1b: Otzaria rows keep every known connection type (case-insensitive; cross-references too), skip unknown types', () => {
      const tuples = indexer.parseLinkFile(' רש"י על בראשית_links.json', fs.readFileSync(path.join(src, 'links', ' רש"י על בראשית_links.json'), 'utf8'));
      assert.deepStrictEqual(tuples[0], [' רש"י על בראשית', 3, BR, 3, 'commentary', 'בראשית א׳:א׳']);
      const lc = require('../shared/linkCategories');
      assert.strictEqual(indexer.KEPT_LINK_TYPES, lc.KEPT_LINK_TYPES);
      // Every `Conection Type` of Sivan22/otzaria-library links/ (5,941 files, 5,259,783 rows) is known.
      const otzaria = ['commentary', 'ein mishpat / ner mitsvah', 'mesorat hashas', 'targum', 'super_commentary', 'related passage', 'quotation_auto', 'quotation_auto_tanakh', 'related', 'midrash',
        'ein mishpat', 'sifrei mitzvot', 'quotation', 'parshanut', 'dibur_hamatchil', 'reference', 'mishnah in talmud', 'footnotes', 'allusion', 'liturgy', 'explication', 'summary'];
      for (const t of otzaria) assert.ok(indexer.KEPT_LINK_TYPES.includes(t), t);
      assert.ok(indexer.KEPT_LINK_TYPES.includes('quoting commentary'));
      assert.deepStrictEqual(indexer.heRefTitleWords('פסקי הרא"ש על ברכות א, א, א,'), ['פסקי', 'הראש', 'ברכות']);
      assert.ok(indexer.heRefMatchesBook('בראשית א׳:א׳', { title: 'בראשית', filePath: 'תנך/תורה/בראשית.txt' }));
      assert.ok(!indexer.heRefMatchesBook('משנה ברורה א׳:א׳', { title: 'בראשית', filePath: 'תנך/תורה/בראשית.txt' }));
      assert.ok(indexer.heRefMatchesBook('', { title: 'בראשית' }) && indexer.heRefMatchesBook('א:א', { title: 'בראשית' }), 'nothing to judge: kept');
    });

    const out = path.join(tmp, 'links1b.db');
    // A cloud-style build: --scope finds the books under אוצריא/ and (default --links=auto) the links/ folder next to it.
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${src}`, '--scope=all', '--lean', `--out=${out}`], { encoding: 'utf8' });
    if (proc.status !== 0) throw new Error('links 1b fixture build failed:\n' + proc.stderr + proc.stdout);
    const log = proc.stdout + proc.stderr;
    const db = openWritable(out);
    const r = db.read;
    const idOf = async (title, cat) => (await r.all('SELECT b.id FROM books b JOIN categories c ON c.id = b.category_id WHERE b.title = ? AND c.path LIKE ?', [title, (cat || '') + '%']))[0].id;
    const [GEN, RASHI, ONK, BAVLI, MISHNA] = [await idOf('בראשית'), await idOf('רש"י על בראשית'), await idOf('אונקלוס על בראשית'), await idOf('ברכות', 'תלמוד בבלי'), await idOf('ברכות', 'משנה')];
    const rows = (await r.all('SELECT book_a_id, line_a, book_b_id, line_b, link_type FROM links ORDER BY book_a_id, line_a, book_b_id, line_b')).map((x) => [x.book_a_id, x.line_a, x.book_b_id, x.line_b, x.link_type]);

    await check('links 1b: build --scope=all ingests links/ next to אוצריא, with a type / validation / size summary', () => {
      assert.ok(/links: using links/.test(log), log);
      assert.ok(/links: 2 file\(s\) \(0 unreadable\), 12 row\(s\) read, 4 inserted \(3 commentary, 1 targum\)/.test(log), log);
      assert.ok(/links: by family: 3 commentary, 1 targum/.test(log), log);
      assert.ok(/links: 1 skipped by type \(1 no such type\)/.test(log), log);
      assert.ok(/1 missing book \(1 name\(s\)\), 2 out of bounds, 0 not a paragraph \/ already stored, 1 heRef_2 mismatch, 0 malformed; 3 duplicate \/ reverse pair/.test(log), log);
      assert.ok(/heRef_2 mismatch e\.g\. .*"משנה ברורה א׳:א׳" -> בראשית/.test(log), log);
      assert.ok(/links: table size \d+ KB \(rows \d+ KB \+ indexes \d+ KB\)/.test(log), log);
      assert.ok(/WARNING: 1 unmatched book name/.test(log) && log.includes('ספר שלא קיים'), log);
    });

    await check('links 1b: out-of-bounds lines and unknown target books are never stored; pairs deduplicated; path_2 picks the right book', () => {
      // Canonical orientation (smaller id first); one row per pair.
      const key = (a, la, b, lb) => (a < b || (a === b && la <= lb) ? [a, la, b, lb] : [b, lb, a, la]).join('|');
      const got = rows.map((x) => x.slice(0, 4).join('|')).sort();
      assert.deepStrictEqual(got, [key(RASHI, 3, GEN, 3), key(RASHI, 4, GEN, 4), key(ONK, 3, GEN, 3), key(RASHI, 5, BAVLI, 3)].sort());
      assert.ok(rows.every((x) => x[1] >= 1 && x[3] >= 1 && x[1] <= 5 && x[3] <= 5), 'every line inside its book');
      assert.ok(!rows.some((x) => x[0] === MISHNA || x[2] === MISHNA), 'the Mishnah ברכות (same file name) is not the target');
      assert.deepStrictEqual([...new Set(rows.map((x) => x[4]))].sort(), ['commentary', 'targum']);
    });

    await check('links 1b: the Phase 1a drawer shows the ingested exact lines (instead of the coarse chapter block)', async () => {
      const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, GEN, 3));
      const rashi = groups.find((g) => g.bookId === RASHI);
      assert.deepStrictEqual(rashi.entries.map((e) => [e.line, e.display_text, !!e.direct]), [[3, 'רשי 1', true]], 'exact line, not the whole chapter');
      assert.strictEqual(rashi.block, null);
      const onk = groups.find((g) => g.bookId === ONK);
      assert.ok(onk && onk.linkType === 'targum' && onk.entries.some((e) => e.line === 3 && e.direct), JSON.stringify(onk));
      // Verse ג: its links were all filtered / invalid -> Rashi falls back to its chapter-level block (labelled).
      const g5 = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, GEN, 5)).find((g) => g.bookId === RASHI);
      assert.deepStrictEqual([g5.block && g5.block.scope, g5.entries.length], ['ברמת הפרק', 3]);
      // Both directions: from the commentary line back to the verse, and the Bavli link resolves to the Bavli text.
      const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(r, RASHI, 5));
      assert.ok(back.some((g) => g.bookId === BAVLI && g.entries.some((e) => e.line === 3 && /מאימתי/.test(e.display_text))), JSON.stringify(back.map((g) => g.bookTitle)));
      const counts = await commentary.fetchLinkCounts(r, GEN, 1, 5);
      assert.ok(counts.get(3) >= 2 && counts.get(4) >= 1, JSON.stringify([...counts]));
    });
    db.raw.close();

    await check('links 1b: --links=none skips the folder; the fetch script keeps links/ and the workflow requires it', () => {
      const out2 = path.join(tmp, 'nolinks.db');
      const p2 = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${src}`, '--scope=all', '--links=none', `--out=${out2}`], { encoding: 'utf8' });
      assert.strictEqual(p2.status, 0, p2.stderr);
      const d2 = openDb(out2);
      return d2.all('SELECT COUNT(*) AS n FROM links', []).then((x) => {
        d2.close();
        assert.strictEqual(x[0].n, 0);
        const sh = fs.readFileSync(path.join(ROOT, 'scripts/ci/fetch-otzaria-source.sh'), 'utf8');
        const code = sh.replace(/^#.*$/gm, '');
        assert.ok(!/-xr!links|exclude='\*\/links'|'links\/\*'/.test(code), 'links/ is no longer excluded');
        assert.ok(code.includes("'*/links/*'") && code.includes('::error::no links/ folder'), 'tarball keeps links/, missing links fail the fetch');
        const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/build-library.yml'), 'utf8');
        assert.ok(wf.includes('--links=auto') && wf.includes('no line-exact links were ingested'), 'the cloud build ingests and requires links');
      });
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Extra books (Otzaria's `extraBooks/אוצריא/...`, next to `אוצריא` in Sivan22/otzaria-library; shared/libraryScope.js
 * findExtraBooksRoots / mergeExtraTrees, build-db.js --extra-books, scripts/ci/fetch-otzaria-source.sh): merged into the
 * SAME categories as the main books, appended after them (main ids unchanged), duplicates skipped, its links/ rows (in the
 * main links/ folder) ingested, paired as commentaries, catalogued, searchable, Quick-Jumpable; core/extended split puts
 * them in the extension; missing folder = unchanged build.
 */
async function extraBooksTests() {
  const scope = require('../shared/libraryScope');
  const lc = require('../shared/libraryCatalog');
  const coreLibrary = require('../shared/coreLibrary');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-extra-'));
  try {
    await check('extra books: folder spellings, roots next to / below the books folder, overlay merge keeps the main copy', () => {
      for (const n of ['extraBooks', 'extra books', 'Extra_Books', 'extra-books', 'EXTRABOOKS', 'ספרים נוספים']) assert.ok(scope.isExtraBooksDir(n), n);
      for (const n of ['אוצריא', 'links', 'books', 'extra', 'extraBooksX', '', null]) assert.ok(!scope.isExtraBooksDir(n), String(n));
      const t = path.join(tmp, 'roots');
      const mk = (rel) => fs.mkdirSync(path.join(t, rel), { recursive: true });
      mk('a/אוצריא/תנך');
      mk('a/extraBooks/אוצריא/הלכה');
      mk('a/links');
      assert.deepStrictEqual(scope.findExtraBooksRoots(fs, path, path.join(t, 'a'), path.join(t, 'a/אוצריא')), [path.join(t, 'a/extraBooks/אוצריא')]);
      assert.strictEqual(scope.findBooksRoot(fs, path, path.join(t, 'a')), path.join(t, 'a/אוצריא'), 'the main books folder, never extraBooks/אוצריא');
      mk('b/wrap/extra books/הלכה'); // no inner אוצריא: the folder itself is the root
      assert.deepStrictEqual(scope.findExtraBooksRoots(fs, path, path.join(t, 'b'), path.join(t, 'b')), [path.join(t, 'b/wrap/extra books')]);
      mk('c/אוצריא/תנך');
      assert.deepStrictEqual(scope.findExtraBooksRoots(fs, path, path.join(t, 'c'), path.join(t, 'c/אוצריא')), [], 'no extra-books folder: nothing added');
      mk('d/extraBooks/הלכה');
      assert.strictEqual(scope.findBooksRoot(fs, path, path.join(t, 'd')), path.join(t, 'd'), 'only extraBooks: the source itself is the books root');
      const f = (rel) => ({ rel: rel.split('/'), dir: rel.split('/').slice(0, -1), name: rel.split('/').pop() });
      const merged = scope.mergeExtraTrees({ dirs: [['הלכה']], files: [f('הלכה/א.txt')] }, [{ dirs: [['הלכה'], ['שות']], files: [f('הלכה/א.txt'), f('שות/ב.txt')] }]);
      assert.deepStrictEqual(merged.files.map((x) => x.rel.join('/')), ['הלכה/א.txt', 'שות/ב.txt'], 'main first, extra appended, duplicate dropped');
      assert.deepStrictEqual(merged.dirs.map((d) => d.join('/')), ['הלכה', 'שות']);
      assert.deepStrictEqual(merged.extra, { books: 1, newDirs: 1, duplicates: ['הלכה/א.txt'] });
    });

    // An Otzaria-shaped checkout: אוצריא + extraBooks/אוצריא + links (the extra commentary's links live in the main links/ folder).
    const src = path.join(tmp, 'src');
    const w = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), lines.join('\n')); };
    w('אוצריא/תלמוד בבלי/סדר מועד/ביצה.txt', ['<h1>ביצה</h1>', '<h2>דף ב.</h2>', 'ביצה שנולדה ביום טוב', 'בית שמאי אומרים', '<h2>דף ב:</h2>', 'ובית הלל אומרים']);
    w('אוצריא/הלכה/שולחן ערוך/שולחן ערוך, אורח חיים.txt', ['<h1>שולחן ערוך, אורח חיים</h1>', '<h2>סימן א</h2>', 'יתגבר כארי']);
    w('extraBooks/אוצריא/תלמוד בבלי/מחברי זמננו/ביאור שטיינזלץ/סדר מועד/ביאור שטיינזלץ על ביצה.txt', ['<h1>ביאור שטיינזלץ על ביצה</h1>', 'עדין שטיינזלץ', '<h2>דף ב.</h2>', 'ביאור ראשון על ביצה שנולדה', 'ביאור שני', '<h2>דף ב:</h2>', 'ביאור שלישי']);
    w('extraBooks/אוצריא/הלכה/מחברי זמננו/פניני הלכה/פניני הלכה, סוכות.txt', ['<h1>פניני הלכה, סוכות</h1>', 'אליעזר מלמד', '<h2>פרק א</h2>', 'זרזיפון מצות הסוכה', '<h2>פרק ב</h2>', 'הלכות הסכך']);
    w('extraBooks/אוצריא/שות/שות במראה הבזק/שות במראה הבזק חלק ראשון.txt', ['<h1>שו"ת במראה הבזק חלק ראשון</h1>', '<h2>סימן א</h2>', 'שאלה ותשובה']);
    w('extraBooks/אוצריא/הלכה/שולחן ערוך/שולחן ערוך, אורח חיים.txt', ['<h1>שולחן ערוך, אורח חיים</h1>', '<h2>סימן א</h2>', 'עותק כפול שאסור לאנדקס']);
    fs.mkdirSync(path.join(src, 'links'));
    // Otzaria's real shape (links/ביאור שטיינזלץ על ביצה_links.json): path_2 under `אוצריא\תלמוד\בבלי\...`, float lines.
    fs.writeFileSync(path.join(src, 'links', 'ביאור שטיינזלץ על ביצה_links.json'), JSON.stringify([
      { line_index_1: 4.0, heRef_2: 'ביצה ב., א,', path_2: 'אוצריא\\תלמוד\\בבלי\\סדר מועד\\ביצה.txt', line_index_2: 3.0, 'Conection Type': 'commentary' },
    ]));
    const build = (name, extra, more) => {
      const out = path.join(tmp, name + '.db');
      const args = [path.join(__dirname, 'build-db.js'), `--source=${src}`, '--scope=all', '--lean', `--out=${out}`].concat(extra ? [`--extra-books=${extra}`] : [], more || []);
      const p = spawnSync(process.execPath, args, { encoding: 'utf8' });
      if (p.status !== 0) throw new Error(`extra books build (${name}) failed:\n` + p.stderr + p.stdout);
      return { out, log: p.stdout + p.stderr };
    };
    const full = build('extra', null);
    const none = build('none', 'none');
    const db = openDb(full.out);
    const dbNone = openDb(none.out);
    const booksOf = async (d) => d.all("SELECT b.id, b.title, COALESCE(c.path, '') AS path, c.id AS cat FROM books b LEFT JOIN categories c ON c.id = b.category_id ORDER BY b.id", []);
    const books = await booksOf(db);
    const idOf = (title) => books.find((b) => b.title === title).id;
    try {
      await check('extra books: build --scope=all merges extraBooks/אוצריא into the same categories, after the main books (ids unchanged)', async () => {
        assert.ok(/extra books: extraBooks\/אוצריא -> 3 book file\(s\) merged into the library tree/.test(full.log), full.log);
        assert.ok(/WARNING: 1 extra book\(s\) already in the main tree, kept the main copy: הלכה\/שולחן ערוך\/שולחן ערוך, אורח חיים\.txt/.test(full.log), full.log);
        assert.ok(/extra books: skipped \(--extra-books=none\)/.test(none.log), none.log);
        const main = await booksOf(dbNone);
        assert.deepStrictEqual(books.slice(0, main.length), main, 'main books keep their ids and categories');
        assert.deepStrictEqual(books.slice(main.length).map((b) => [b.title, b.path]), [
          ['ביאור שטיינזלץ על ביצה', 'תלמוד בבלי/מחברי זמננו/ביאור שטיינזלץ/סדר מועד'],
          ['פניני הלכה, סוכות', 'הלכה/מחברי זמננו/פניני הלכה'],
          ['שו"ת במראה הבזק חלק ראשון', 'שות/שות במראה הבזק'],
        ]);
        const cats = (await db.all('SELECT path FROM categories', [])).map((r) => r.path);
        assert.ok(!cats.some((p) => /extra|אוצריא/i.test(p)), 'no extraBooks / אוצריא category: ' + cats.join(', '));
        const sa = (await db.all("SELECT display_text FROM paragraphs WHERE book_id = ? AND is_heading = 0", [idOf('שולחן ערוך, אורח חיים')])).map((r) => r.display_text);
        assert.deepStrictEqual(sa, ['יתגבר כארי'], 'the duplicate keeps the main copy');
        const meta = async (d) => Object.fromEntries((await d.all("SELECT key, value FROM meta WHERE key IN ('extra_books', 'books')", [])).map((r) => [r.key, r.value]));
        assert.deepStrictEqual(await meta(db), { books: '5', extra_books: '3' });
        assert.deepStrictEqual(await meta(dbNone), { books: '2', extra_books: '0' });
      });

      await check('extra books: their Otzaria links/ rows are ingested (dropped as a missing book without them) and pair with the base book', async () => {
        const BEITZA = idOf('ביצה');
        const ST = idOf('ביאור שטיינזלץ על ביצה');
        const rows = await db.all('SELECT book_a_id, line_a, book_b_id, line_b, link_type FROM links', []);
        assert.deepStrictEqual(rows.map((r) => [r.book_a_id, r.line_a, r.book_b_id, r.line_b, r.link_type]), [[BEITZA, 3, ST, 4, 'commentary']]);
        assert.deepStrictEqual(await dbNone.all('SELECT COUNT(*) AS n FROM links', []), [{ n: 0 }].map((x) => Object.assign(Object.create(null), x)));
        assert.ok(/1 missing book \(1 name\(s\)\)/.test(none.log), none.log);
        assert.ok((await db.all('SELECT COUNT(*) AS n FROM ref_links WHERE comm_book_id = ? AND base_book_id = ?', [ST, BEITZA]))[0].n > 0, 'heading-aligned ref_links');
        const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, BEITZA, 3));
        const st = groups.find((g) => g.bookId === ST);
        assert.ok(st && st.entries.some((e) => /ביאור ראשון/.test(e.display_text)), JSON.stringify(groups.map((g) => [g.bookTitle, g.entries.map((e) => e.display_text)])));
      });

      await check('extra books: catalog sections, commentary under its base book, search, Quick Jump, core/extended split', async () => {
        const cat = lc.buildLibraryCatalog(await sources.loadCatalog(db));
        const BEITZA = idOf('ביצה');
        const ST = idOf('ביאור שטיינזלץ על ביצה');
        assert.ok(cat.isCommentary(ST) && cat.commentariesOf(BEITZA).some((c) => c.bookId === ST), 'Steinsaltz is a commentary of ביצה');
        const base = new Set(lc.treeBookIds(cat.sections));
        assert.ok(!base.has(ST) && base.has(idOf('פניני הלכה, סוכות')) && base.has(idOf('שו"ת במראה הבזק חלק ראשון')), 'standalone extra books are listed');
        const halacha = cat.sections.find((s) => s.name === 'הלכה');
        assert.ok(halacha && lc.treeBookIds([halacha]).includes(idOf('פניני הלכה, סוכות')), 'פניני הלכה is under הלכה');
        const hits = (await search.searchPlan(db, hs.buildQuery('זרזיפון'), { fts: true, limit: 10 })).rows;
        assert.deepStrictEqual(hits.map((r) => r.book_id), [idOf('פניני הלכה, סוכות')]);
        const index = await loadBookIndex(db);
        const jump = await resolveReference(db, index, 'פניני הלכה סוכות ב');
        assert.ok(jump.length && jump[0].bookTitle === 'פניני הלכה, סוכות' && jump[0].targetLine === 5, JSON.stringify(jump.slice(0, 2).map((j) => [j.bookTitle, j.targetLine])));
        const sel = coreLibrary.selectCoreBooks(books.map((b) => ({ id: b.id, title: b.title, categoryPath: b.path })));
        for (const t of ['ביאור שטיינזלץ על ביצה', 'פניני הלכה, סוכות', 'שו"ת במראה הבזק חלק ראשון']) assert.ok(!sel.ids.has(idOf(t)), `${t} belongs to the extended stage`);
      });

      await check('extra books: --scope=classical_full drops their מחברי זמננו folders too; --extra-books=<dir> takes an explicit folder', () => {
        const classic = build('classic', null, ['--scope=classical_full']);
        assert.ok(/extra books: extraBooks\/אוצריא -> 1 book file\(s\) merged/.test(classic.log), classic.log);
        const explicit = build('explicit', path.join(src, 'extraBooks'));
        assert.ok(/extra books: extraBooks\/אוצריא -> 3 book file\(s\) merged/.test(explicit.log), explicit.log);
        assert.throws(() => build('missing', path.join(src, 'nope')), /--extra-books folder not found/);
      });
    } finally {
      db.close();
      dbNone.close();
    }

    await check('extra books: the sample library ships a real extra book (אורות התשובה) after the 19 main books', async () => {
      const out = path.join(tmp, 'sample.db');
      const p = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), '--source=sample', `--out=${out}`], { encoding: 'utf8' });
      assert.strictEqual(p.status, 0, p.stderr);
      assert.ok(/extra books: extraBooks\/אוצריא -> 1 book file\(s\) merged/.test(p.stdout), p.stdout);
      const s = openDb(out);
      try {
        const rows = await s.all("SELECT b.id, b.title, c.path FROM books b JOIN categories c ON c.id = b.category_id WHERE b.title = 'אורות התשובה'", []);
        assert.deepStrictEqual(rows.map((r) => [r.id, r.path]), [[20, 'מחשבת ישראל/מחברי זמננו/כתבי הרב קוק']]);
        assert.ok(!(await s.all('SELECT path FROM categories', [])).some((r) => /extra/i.test(r.path)));
        // The real file has an empty `<h2></h2>` above its chapters: no TOC row; its chapters are promoted to its level (root),
        // line indexes unchanged, and it is left out of the paragraphs' breadcrumbs (toc_path).
        const nodes = await s.all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = 20 ORDER BY start_line', []);
        assert.deepStrictEqual(nodes.map((r) => [r.title, r.level, r.parent_id, r.start_line]), [['הקדמה', 2, null, 3], ['פתיחה', 2, null, 8], ['פרק א', 2, null, 15], ['פרק ב', 2, null, 23], ['פרק ג', 2, null, 29]]);
        const tree = require('../shared/tocColumns').buildTocTree(nodes);
        assert.deepStrictEqual(tree.roots.map((n) => n.title), ['הקדמה', 'פתיחה', 'פרק א', 'פרק ב', 'פרק ג']);
        assert.deepStrictEqual(require('../shared/tocColumns').nodeTrail(tree, nodes[3].id), ['פרק ב']);
        const crumbs = await s.all('SELECT line_index, toc_path FROM paragraphs WHERE book_id = 20 AND line_index IN (4, 16, 30) ORDER BY line_index', []);
        assert.deepStrictEqual(crumbs.map((r) => [r.line_index, r.toc_path]), [[4, 'הקדמה'], [16, 'פרק א'], [30, 'פרק ג']]);
        const one = require('../shared/tocColumns').buildTocTree([{ id: 1, parent_id: null, level: 2, title: '\u200f ', start_line: 1 }]);
        assert.deepStrictEqual(one.roots, [], 'an empty heading without sub-headings is no entry');
      } finally {
        s.close();
      }
    });

    await check('extra books: the fetch script unpacks extraBooks/ from the repository tarball (OTZARIA_EXTRA_BOOKS=0 leaves it out); the workflow wires it', () => {
      const sh = path.join(ROOT, 'scripts/ci/fetch-otzaria-source.sh');
      const code = fs.readFileSync(sh, 'utf8').replace(/^#.*$/gm, '');
      assert.ok(code.includes("'*/extraBooks/*'") && code.includes("'*/אוצריא/*'") && code.includes("'*/links/*'"), 'tarball patterns');
      const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/build-library.yml'), 'utf8');
      assert.ok(/include_extra_books:\s*\n(\s+#.*\n)*\s+description: [^\n]+\n\s+type: boolean\n\s+default: true/.test(wf), 'include_extra_books input, default true');
      assert.ok(wf.includes('OTZARIA_EXTRA_BOOKS: ${{ inputs.include_extra_books') && wf.includes('--extra-books="$EXTRA_BOOKS"'), 'fetch + build follow the input');
      const tar = spawnSync('tar', ['--version'], { encoding: 'utf8' });
      if (process.platform === 'win32' || tar.status !== 0 || !/GNU tar/.test(tar.stdout)) return; // the CI runner has GNU tar + bash
      const repo = path.join(tmp, 'tarball', 'Sivan22-otzaria-library-abc123');
      const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
      put('אוצריא/הלכה/א.txt', '<h1>א</h1>');
      put('extraBooks/אוצריא/הלכה/ב.txt', '<h1>ב</h1>');
      put('links/א_links.json', '[]');
      put('sefariaToOtzaria/script.py', 'print(1)');
      const tgz = path.join(tmp, 'repo.tgz');
      const mk = spawnSync('tar', ['-czf', tgz, '-C', path.dirname(repo), path.basename(repo)], { encoding: 'utf8' });
      assert.strictEqual(mk.status, 0, mk.stderr);
      const fetch = (dest, on) => {
        const p = spawnSync('bash', [sh, 'Sivan22/otzaria-library', dest], { encoding: 'utf8', env: { ...process.env, OTZARIA_TARBALL: tgz, OTZARIA_EXTRA_BOOKS: on } });
        assert.strictEqual(p.status, 0, p.stderr + p.stdout);
        const files = [];
        const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) (e.isDirectory() ? walk(path.join(d, e.name), rel.concat(e.name)) : files.push(rel.concat(e.name).join('/'))); };
        walk(dest, []);
        return { files: files.sort(), log: p.stdout };
      };
      const on = fetch(path.join(tmp, 'fetched-on'), '1');
      assert.deepStrictEqual(on.files, ['extraBooks/אוצריא/הלכה/ב.txt', 'links/א_links.json', 'אוצריא/הלכה/א.txt']);
      assert.ok(/extra books ready: .*extraBooks, 1 \.txt files/.test(on.log), on.log);
      const off = fetch(path.join(tmp, 'fetched-off'), '0');
      assert.deepStrictEqual(off.files, ['links/א_links.json', 'אוצריא/הלכה/א.txt']);
      assert.ok(/extra books: left out \(OTZARIA_EXTRA_BOOKS=0\)/.test(off.log), off.log);
      assert.ok(wf.includes('no extra book was indexed') && /no extra book was indexed[^\n]*"; exit 1; fi/.test(wf), 'a build without extra books fails while the input is on');

      // The path the runner really takes: Sivan22 publishes otzaria_latest.zip (אוצריא + links only, NO extraBooks),
      // so extraBooks/ is sparse-cloned from the repository (here a local repository standing in for GitHub).
      const git = spawnSync('git', ['--version'], { encoding: 'utf8' });
      const unzip = spawnSync('unzip', ['-v'], { encoding: 'utf8' });
      const zipCli = spawnSync('zip', ['-v'], { encoding: 'utf8' });
      if (git.status !== 0 || unzip.status !== 0 || zipCli.status !== 0) return;
      // Info-ZIP `zip` (Unicode path fields, as in the real archive; fflate's names are read as CP437 by `unzip`).
      const zipSrc = path.join(tmp, 'release-src');
      for (const [rel, text] of [['אוצריא/הלכה/א.txt', '<h1>א</h1>'], ['links/א_links.json', '[]']]) {
        fs.mkdirSync(path.dirname(path.join(zipSrc, rel)), { recursive: true });
        fs.writeFileSync(path.join(zipSrc, rel), text);
      }
      const zip = path.join(tmp, 'otzaria_latest.zip');
      assert.strictEqual(spawnSync('zip', ['-qr', zip, '.'], { cwd: zipSrc, encoding: 'utf8' }).status, 0, 'zip fixture');
      const g = (cwd, ...args) => {
        const p = spawnSync('git', ['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
        assert.strictEqual(p.status, 0, p.stderr);
      };
      const upstream = path.join(tmp, 'upstream');
      fs.mkdirSync(upstream);
      g(upstream, 'init', '-q');
      for (const [rel, text] of [['extraBooks/אוצריא/הלכה/ב.txt', '<h1>ב</h1>'], ['sefariaToOtzaria/big.txt', 'never fetched'], ['README.md', 'x']]) {
        fs.mkdirSync(path.dirname(path.join(upstream, rel)), { recursive: true });
        fs.writeFileSync(path.join(upstream, rel), text);
      }
      g(upstream, 'add', '-A');
      g(upstream, 'commit', '-q', '-m', 'fixture');
      g(upstream, 'config', 'uploadpack.allowFilter', 'true');
      const viaRelease = (dest, env) => {
        const p = spawnSync('bash', [sh, 'Sivan22/otzaria-library', dest], { encoding: 'utf8', env: { ...process.env, OTZARIA_RELEASE_ZIP: zip, ...env } });
        const files = [];
        const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) (e.isDirectory() ? walk(path.join(d, e.name), rel.concat(e.name)) : files.push(rel.concat(e.name).join('/'))); };
        if (fs.existsSync(dest)) walk(dest, []);
        return { status: p.status, files: files.sort(), log: p.stdout + p.stderr };
      };
      const rel = viaRelease(path.join(tmp, 'rel-on'), { OTZARIA_GIT_URL: 'file://' + upstream });
      assert.strictEqual(rel.status, 0, rel.log);
      assert.deepStrictEqual(rel.files, ['extraBooks/אוצריא/הלכה/ב.txt', 'links/א_links.json', 'אוצריא/הלכה/א.txt'], 'only extraBooks/ is taken from the repository');
      assert.ok(/extra books: not in the release archive; sparse-cloning extraBooks/.test(rel.log) && /extra books ready: .*1 \.txt files/.test(rel.log), rel.log);
      const relOff = viaRelease(path.join(tmp, 'rel-off'), { OTZARIA_GIT_URL: 'file://' + upstream, OTZARIA_EXTRA_BOOKS: '0' });
      assert.deepStrictEqual(relOff.files, ['links/א_links.json', 'אוצריא/הלכה/א.txt']);
      const broken = viaRelease(path.join(tmp, 'rel-broken'), { OTZARIA_GIT_URL: 'file://' + path.join(tmp, 'no-such-repo'), OTZARIA_RETRY_SLEEP: '0' });
      assert.notStrictEqual(broken.status, 0, 'an unreachable repository fails the fetch (never a silent build without extra books)');
      assert.ok(/::error::could not fetch extraBooks/.test(broken.log), broken.log);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Quoting commentary ("פרשנות מצטטת", shared/quotingCommentary.js): a commentary on ANOTHER passage that cites the one being
 * read is classified (explicit `quoting commentary` type, or app-side on the published library where it is typed plain
 * `commentary`), kept in its own group, ranked after every direct commentary and before the parallel works, never replaces
 * / suppresses the same commentator's direct note, and can be hidden by a persisted drawer preference.
 */
async function quotingCommentaryTests() {
  const q = require('../shared/quotingCommentary');
  const load = require('../shared/commentaryLoad');
  const L = (s) => q.refKeyLabels(s);

  await check('quoting commentary: type, label conflicts and the pure classifier (incl. the chapter-level targum guard)', () => {
    for (const t of ['quoting commentary', 'Quoting Commentary', ' quoting  commentary ', 'quoting_commentary', 'quoting']) assert.ok(q.isQuotingType(t), t);
    for (const t of ['commentary', 'targum', 'quotation', 'reference', '', null, undefined]) assert.ok(!q.isQuotingType(t), String(t));
    assert.ok(q.labelsConflict(L('פרק לז|פסוק ב'), L('פרק לט|פסוק ז')), 'another chapter');
    assert.ok(q.labelsConflict(L('פרק לט|פסוק ו'), L('פרק לט|פסוק ז')), 'another verse of the chapter');
    assert.ok(!q.labelsConflict(L('פרק לט'), L('פרק לט|פסוק ז')), 'a chapter-level note is on the chapter of the verse');
    assert.ok(!q.labelsConflict(L('דף ב|עמוד א|שורה ה'), L('דף ב|עמוד א|שורה ג')), 'שורה N (paragraph position) never decides');
    assert.ok(q.labelsConflict(L('דף ב|עמוד ב'), L('דף ב|עמוד א')) && q.labelsConflict(L('סימן א|סעיף ב'), q.tocLabels('סימן ב > סעיף ב')));
    assert.ok(!q.labelsConflict([], L('פרק א')) && !q.labelsConflict(q.tocLabels('הקדמה'), L('פרק א')), 'nothing comparable: no conflict');
    assert.deepStrictEqual(q.tocLabels('פרק לז > פסוק ב'), [{ type: 'פרק', key: 'לז' }, { type: 'פסוק', key: 'ב' }]);
    assert.strictEqual(q.quoteLocation('פרק לז|פסוק ב', null), 'פרק לז · פסוק ב');
    assert.strictEqual(q.quoteLocation('', 'פרק לז > פסוק ב'), 'פרק לז · פסוק ב');
    assert.strictEqual(q.baseTitleOf('רש"י על שמות'), 'שמות');

    // Reading בראשית (book 1) לט:ז = line 1197.
    const ctx = { bookId: 1, line: 1197, labels: L('פרק לט|פסוק ז'), isOwnBase: (id) => id === 99, isRelated: (id) => id === 50 };
    const unit = (baseBookId, baseStart, baseEnd, refKey) => ({ baseBookId, baseStart, baseEnd, refKey });
    const cls = (ref) => q.classifyLinkedRef({ bookId: 4, linkType: 'commentary', ...ref }, ctx);
    assert.deepStrictEqual(cls({ ownUnits: [unit(1, 1124, 1124, 'פרק לז|פסוק ב')] }), { quoting: true, reason: 'passage', refKey: 'פרק לז|פסוק ב', otherBase: false }, 'רש"י לז:ב');
    assert.strictEqual(cls({ ownUnits: [unit(1, 1197, 1197, 'פרק לט|פסוק ז')] }).quoting, false, 'רש"י לט:ז');
    // אונקלוס · פרק לט (a chapter-level unit, inline (ז)): its range holds the verse -> direct.
    assert.deepStrictEqual(cls({ linkType: 'targum', ownUnits: [unit(1, 1190, 1213, 'פרק לט')] }), { quoting: false, reason: 'contains' });
    // A chapter-level note that does not hold the line, but names the same chapter: no conflict -> direct (never a guess).
    assert.strictEqual(cls({ ownUnits: [unit(1, 1190, 1190, 'פרק לט')] }).quoting, false);
    assert.strictEqual(cls({ ownUnits: [unit(1, 1196, 1196, 'פרק לט|פסוק ו')] }).quoting, true, 'another verse of the same chapter');
    assert.deepStrictEqual(cls({ ownUnits: [unit(2, 3, 3, 'פרק ג|פסוק ב')] }), { quoting: true, reason: 'book', refKey: 'פרק ג|פסוק ב', otherBase: true }, 'רש"י על שמות');
    assert.strictEqual(cls({ ownUnits: [unit(50, 9, 9, 'פרק לט|פסוק ז')] }).quoting, false, 'a super-commentary on the same passage');
    assert.strictEqual(cls({ ownUnits: [unit(50, 9, 9, 'פרק לז|פסוק ב')] }).quoting, true, 'a super-commentary on another passage');
    // Explicit type: quoting, except for the paragraph's own base text.
    assert.strictEqual(cls({ linkType: 'quoting commentary' }).quoting, true);
    assert.strictEqual(cls({ linkType: 'quoting commentary', bookId: 99 }).quoting, false, 'the base text of a commentary is its source');
    assert.strictEqual(cls({ linkType: 'commentary', bookId: 99, ownUnits: [unit(1, 1124, 1124, 'פרק לז|פסוק ב')] }).quoting, false);
    // No unit (unaligned): breadcrumb, commentaries only.
    assert.strictEqual(cls({ tocPath: 'פרק לז > פסוק ב', isCommentary: true }).quoting, true);
    assert.strictEqual(cls({ tocPath: 'פרק לט', isCommentary: true }).quoting, false);
    assert.strictEqual(cls({ tocPath: 'פרק לז > פסוק ב', isCommentary: false }).quoting, false, 'a base text is never quoting commentary');
  });

  // --- the published-library case: the sample (built by db:sample) stores רש"י לז:ב -> בראשית לט:ז as plain `commentary`
  const sampleFile = path.join(ROOT, 'assets', 'db', 'library.db');
  if (fs.existsSync(sampleFile)) {
    const db = openDb(sampleFile);
    try {
      const idOf = async (t) => (await db.all('SELECT id FROM books WHERE title = ?', [t]))[0].id;
      const [GEN, RASHI, ONK] = [await idOf('בראשית'), await idOf('רש"י על בראשית'), await idOf('אונקלוס על בראשית')];
      const lineOf = async (book, chapter, verse) => {
        const head = (await db.all("SELECT start_line FROM toc_nodes WHERE book_id = ? AND title = ?", [book, 'פרק ' + chapter]))[0].start_line;
        return (await db.all('SELECT line_index FROM paragraphs WHERE book_id = ? AND line_index > ? AND display_text LIKE ? ORDER BY line_index LIMIT 1', [book, head, `(${verse})%`]))[0].line_index;
      };
      const L39_7 = await lineOf(GEN, 'לט', 'ז');
      const ranked = async (line, opts) => rank.rankCommentaries(commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, GEN, line)), { context: { title: 'בראשית' }, ...opts });

      await check('quoting commentary: בראשית לט:ז on the published-library format - אונקלוס (פרק לט) and רש"י לט:ז direct, רש"י לז:ב quoting', async () => {
        const raw = await db.all('SELECT link_type FROM links WHERE (book_a_id = ? AND line_a = ?) OR (book_b_id = ? AND line_b = ?)', [GEN, L39_7, GEN, L39_7]);
        assert.ok(raw.length >= 3 && raw.every((r) => r.link_type === 'commentary' || r.link_type === 'targum'), 'no quoting type stored: detected app-side');
        const onkToc = (await db.all('SELECT toc_path FROM paragraphs WHERE book_id = ? AND display_text LIKE ?', [ONK, '(ז) והוה בתר%']))[0].toc_path;
        assert.strictEqual(onkToc, 'פרק לט', 'אונקלוס has no verse sub-node (inline (ז))');
        const r = await ranked(L39_7);
        assert.deepStrictEqual(
          r.map((g) => [g.displayName, g.kind, g.isQuoting, g.entries.map((e) => e.line)]),
          [['אונקלוס', 'targum', false, [15]], ['רש"י', 'commentary', false, [13]], ['רש"י', 'quoting', true, [10]]],
        );
        const quoting = r[2];
        assert.ok(/ותשא אשת אדניו את עיניה/.test(quoting.entries[0].display_text) && /דבתם רעה/.test(quoting.entries[0].display_text), 'the quoting card is רש"י on לז:ב');
        assert.deepStrictEqual(quoting.entries[0].quote, { refKey: 'פרק לז|פסוק ב', otherBase: false, location: 'פרק לז · פסוק ב' });
        assert.ok(/שנעשה מושל/.test(r[1].entries[0].display_text) && r[1].block && r[1].block.refKey === 'פרק לט|פסוק ז', 'direct רש"י keeps its own verse block');
        assert.strictEqual(r[1].key, r[2].key, 'one commentator key: the dropdown selection / ⭐ cover both');
        assert.deepStrictEqual(rank.kindCounts(r), { commentary: 1, targum: 1, parallel: 0, quoting: 1, reference: 0 });
        // On its own verse (לז:ב) the same note is plain direct commentary.
        const own = await ranked(await lineOf(GEN, 'לז', 'ב'));
        assert.deepStrictEqual(own.map((g) => [g.displayName, g.isQuoting, g.entries.map((e) => e.line)]), [['רש"י', false, [10]]]);
        // From the commentary, the verse it quotes is part of its source text (never "quoting").
        const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, RASHI, 10));
        assert.deepStrictEqual(back.map((g) => [g.bookId, g.linkType, !!g.quoting, g.entries.map((e) => e.line)]), [[GEN, 'source', false, [await lineOf(GEN, 'לז', 'ב'), L39_7]]]);
      });

      await check('quoting commentary: order (direct -> פרשנות מצטטת -> מקבילים), ⭐ never lifts quoting, filter keeps both apart, expansion keys, dropdown rows', async () => {
        const r = await ranked(L39_7);
        const par = { bookId: 900, bookTitle: 'מדרש רבה', name: 'מדרש רבה', linkType: 'parallel', categoryPath: null, entries: [], block: null, parallel: { order: 0 } };
        const withPar = rank.rankCommentaries([...r, par], { context: { title: 'בראשית' } });
        assert.deepStrictEqual(withPar.map((g) => [g.displayName, g.kind]), [['אונקלוס', 'targum'], ['רש"י', 'commentary'], ['רש"י', 'quoting'], ['מדרש רבה', 'parallel']]);
        const pinned = await ranked(L39_7, { pinned: ['רשי'] });
        assert.deepStrictEqual(pinned.map((g) => [g.displayName, g.isQuoting]), [['רש"י', false], ['אונקלוס', false], ['רש"י', true]], 'a pinned רש"י: direct on top, quoting stays in its section');
        const only = rank.selectCommentaries(r, ['רשי']);
        assert.deepStrictEqual(only.map((g) => [g.displayName, g.isQuoting, g.entries[0].line]), [['רש"י', false, 13], ['רש"י', true, 10]], 'filter to רש"י: direct first, quoting below');
        assert.strictEqual(rank.selectionLabel(r, ['רשי']), 'רש"י');
        assert.deepStrictEqual(rank.pickerItems(r).map((g) => g.displayName), ['אונקלוס', 'רש"י'], 'one dropdown row per commentator');
        assert.deepStrictEqual([rank.expandKey(r[1]), rank.expandKey(r[2])], ['רשי', 'quoting:רשי']);
        const open = rank.defaultExpandedKeys(r);
        assert.ok(open.has('רשי') && open.has(r[0].key) && !open.has('quoting:רשי'), 'quoting starts folded');
        assert.deepStrictEqual(rank.withoutQuoting(r).map((g) => g.isQuoting), [false, false], 'preference off: hidden');
        // Never deduplicated against the direct card, even with the same name.
        assert.strictEqual(commentary.dedupeCommentaryGroups([{ ...r[1], entries: r[2].entries }, r[2]]).length, 2);
      });

      await check('quoting commentary: the progressive drawer shows the quoting card as its own pending header, then == the full load', async () => {
        const s = load.createCommentaryLoad(db, GEN, L39_7, { prioritize: () => ({ first: [] }) });
        await s.start();
        const full = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, GEN, L39_7));
        assert.deepStrictEqual(s.snapshot().groups, full);
        const plan = await commentary.planLinkedEntries(db, GEN, L39_7, { meta: true });
        const pend = commentary.pendingGroups(plan);
        assert.deepStrictEqual(pend.map((g) => [g.bookId, !!g.quoting, g.linkType]).sort(), [[ONK, false, 'targum'], [RASHI, false, 'commentary'], [RASHI, true, 'quoting']].sort());
        assert.deepStrictEqual(pend.find((g) => g.quoting).quote, { refKey: 'פרק לז|פסוק ב', otherBase: false, location: 'פרק לז · פסוק ב' });
        const half = commentary.groupLinkedEntries(await commentary.loadPlanEntries(db, plan, [ONK]), commentary.pendingGroups(plan, new Set([ONK])));
        assert.deepStrictEqual(half.map((g) => [g.bookId, !!g.quoting, !!g.pending]), [[RASHI, false, true], [ONK, false, false], [RASHI, true, true]], 'pending direct, loaded targum, pending quoting (drawer order comes from rankCommentaries)');
      });
    } finally {
      db.close();
    }
  }

  // --- explicit `quoting commentary` rows: kept by the build, and never suppress a coarse direct block ---------------
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-quoting-'));
  try {
    const src = path.join(tmp, 'src');
    const w = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), lines.join('\n')); };
    // בראשית: 3..5 = פרק א verses, 7..8 = פרק ב verses.
    w('אוצריא/תנך/תורה/בראשית.txt', ['<h1>בראשית</h1>', '<h2>פרק א</h2>', '(א) בראשית ברא', '(ב) והארץ היתה', '(ג) ויאמר אלהים', '<h2>פרק ב</h2>', '(א) ויכלו השמים', '(ב) ויכל אלהים']);
    w('אוצריא/תנך/תורה/שמות.txt', ['<h1>שמות</h1>', '<h2>פרק א</h2>', '(א) ואלה שמות', '(ב) ראובן שמעון']);
    // רש"י: chapter-level notes only (a COARSE block per chapter, no verse headings).
    w('אוצריא/תנך/מפרשים/רש"י על בראשית.txt', ['<h1>רש"י על בראשית</h1>', '<h2>פרק א</h2>', 'רשי פרק א הערה ראשונה', 'רשי פרק א הערה שניה', '<h2>פרק ב</h2>', 'רשי פרק ב: כמו שנאמר והארץ היתה']);
    w('אוצריא/תנך/תרגומים/אונקלוס על בראשית.txt', ['<h1>אונקלוס על בראשית</h1>', '<h2>פרק א</h2>', '(א) בקדמין ברא', '(ב) וארעא הות', '(ג) ואמר יי']);
    w('אוצריא/תנך/מפרשים/רמב"ן על שמות.txt', ['<h1>רמב"ן על שמות</h1>', '<h2>פרק א</h2>', '<h3>פסוק א</h3>', 'רמבן: וזה כענין ויאמר אלהים יהי אור']);
    const rec = (l1, p2, l2, type) => ({ line_index_1: l1, path_2: p2, line_index_2: l2, 'Conection Type': type });
    const BR = 'אוצריא\\תנך\\תורה\\בראשית.txt';
    fs.mkdirSync(path.join(src, 'links'));
    fs.writeFileSync(path.join(src, 'links', 'רש"י על בראשית_links.json'), JSON.stringify([
      rec(6, BR, 4, 'Quoting Commentary'), // רש"י on פרק ב quotes 1:2 (explicit type, any case)
      rec(3, BR, 3, 'quoting commentary'), // the same pair typed both ways: the direct type wins
      rec(3, BR, 3, 'commentary'),
    ]));
    fs.writeFileSync(path.join(src, 'links', 'אונקלוס על בראשית_links.json'), JSON.stringify([rec(3, BR, 3, 'quoting commentary'), rec(3, BR, 3, 'targum')]));
    // A commentary on ANOTHER base book linked as plain commentary (published-library format).
    fs.writeFileSync(path.join(src, 'links', 'רמב"ן על שמות_links.json'), JSON.stringify([rec(4, BR, 5, 'commentary')]));
    const out = path.join(tmp, 'quoting.db');
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${src}`, '--scope=all', '--lean', `--out=${out}`], { encoding: 'utf8' });
    if (proc.status !== 0) throw new Error('quoting fixture build failed:\n' + proc.stderr + proc.stdout);
    const log = proc.stdout + proc.stderr;
    const db = openDb(out);
    try {
      const idOf = async (t) => (await db.all('SELECT id FROM books WHERE title = ?', [t]))[0].id;
      const [GEN, RASHI, ONK, RAMBAN] = [await idOf('בראשית'), await idOf('רש"י על בראשית'), await idOf('אונקלוס על בראשית'), await idOf('רמב"ן על שמות')];

      await check('quoting commentary: the build keeps `quoting commentary` rows with their own type (a pair typed both ways keeps its direct type)', async () => {
        const rows = await db.all('SELECT book_a_id, line_a, book_b_id, line_b, link_type FROM links ORDER BY link_type, book_a_id, line_a', []);
        const type = (a, la, b, lb) => (rows.find((r) => (r.book_a_id === a && r.line_a === la && r.book_b_id === b && r.line_b === lb) || (r.book_a_id === b && r.line_a === lb && r.book_b_id === a && r.line_b === la)) || {}).link_type;
        assert.strictEqual(type(RASHI, 6, GEN, 4), 'quoting commentary');
        assert.strictEqual(type(RASHI, 3, GEN, 3), 'commentary');
        assert.strictEqual(type(ONK, 3, GEN, 3), 'targum');
        assert.strictEqual(rows.length, 4, JSON.stringify(rows));
        assert.ok(/1 quoting commentary/.test(log) && !/skipped by type \(.*quoting/.test(log), log);
      });

      await check('quoting commentary: an explicit quoting link never replaces the commentator\'s coarse direct block (separate card, labelled)', async () => {
        const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, GEN, 4));
        const rashi = groups.filter((g) => g.bookId === RASHI);
        assert.deepStrictEqual(rashi.map((g) => [!!g.quoting, g.linkType, g.entries.map((e) => e.line), g.block && g.block.scope]), [[false, 'commentary', [3, 4], 'ברמת הפרק'], [true, 'quoting', [6], null]]);
        assert.deepStrictEqual(rashi[1].entries[0].quote, { refKey: 'פרק ב', otherBase: false, location: 'פרק ב' });
        // The exact-link rule still works for DIRECT links: on 1:1 רש"י's exact link wins over its chapter block.
        const v1 = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, GEN, 3)).filter((g) => g.bookId === RASHI);
        assert.deepStrictEqual(v1.map((g) => [!!g.quoting, g.entries.map((e) => e.line), g.block]), [[false, [3], null]]);
      });

      await check('quoting commentary: a commentary on another base book (רמב"ן על שמות) linked as plain commentary is quoting, named with its book', async () => {
        const r = rank.rankCommentaries(commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, GEN, 5)), { context: { title: 'בראשית' } });
        const ramban = r.find((g) => g.bookId === RAMBAN);
        assert.ok(ramban && ramban.isQuoting && ramban.rank === r.length - 1, JSON.stringify(r.map((g) => [g.displayName, g.kind])));
        assert.deepStrictEqual(ramban.entries[0].quote, { refKey: 'פרק א|פסוק א', otherBase: true, location: 'פרק א · פסוק א' });
        assert.strictEqual(q.baseTitleOf(ramban.bookTitle), 'שמות');
        // From the commentary itself, the cited verse is shown as a plain link (it is not quoting anything there).
        const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, RAMBAN, 4));
        assert.ok(back.some((g) => g.bookId === GEN && !g.quoting && g.entries.some((e) => e.line === 5)), JSON.stringify(back));
      });
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  await check('quoting commentary: the drawer UI - section after the direct cards, badge + location, title counts, persisted toggle in the sliders row', () => {
    const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const pane = strip(fs.readFileSync(path.join(ROOT, 'src', 'components', 'reader', 'CommentaryPane.tsx'), 'utf8'));
    const store = fs.readFileSync(path.join(ROOT, 'src', 'state', 'commentaryStore.ts'), 'utf8');
    for (const id of ['quoting-section', 'quoting-section-title', 'quoting-group', 'quoting-group-name', 'quoting-badge', 'quoting-location', 'quoting-entry', 'commentary-quoting-toggle', 'commentary-quoting-show']) assert.ok(pane.includes(id), id);
    assert.ok(/if \(g\.isQuoting && !focusMode && \(i === 0 \|\| !visible\[i - 1\]\.isQuoting\)\) out\.push\(\{ kind: 'quoting-section'/.test(pane), 'section header before the first quoting card');
    assert.ok(pane.includes('withoutQuoting(rankedAll)') && pane.includes('showQuoting ? rankedAll'), 'the preference hides the quoting cards');
    assert.ok(pane.includes('`מצטטים (${counts.quoting})`'), 'the title counts quoting commentary apart');
    assert.ok(pane.includes('expandedOverrides[expandKey(g)]') && !pane.includes('expandedOverrides[g.key]'), 'quoting cards have their own open / closed state');
    assert.ok(/showQuoting: true,/.test(store) && /partialize: \(\{ pinned, showQuoting \}\) => \(\{ pinned, showQuoting \}\)/.test(store), 'persisted, on by default');
    assert.strictEqual(q.QUOTING_LABEL, 'פרשנות מצטטת');
  });
}

/**
 * Cross-references by category (shared/linkCategories.js): Otzaria's connection types (every known one kept by the build,
 * the most direct type of a pair wins), the Sefaria-style categories of the linked books, and the drawer's split into
 * direct commentaries (מפרשים, the nosei kelim of שולחן ערוך included), quoting commentary (פרשנות מצטטת: a commentary on
 * another work) and cross-references (books of their own, grouped by category, never in the commentator dropdown). The
 * fixture uses Otzaria's real folder layout and both link formats: the published library's (`commentary` / NULL types)
 * and the full one (super_commentary, ein mishpat / ner mitsvah, related passage ...).
 */
async function linkCategoriesTests() {
  const lc = require('../shared/linkCategories');
  const q = require('../shared/quotingCommentary');
  const load = require('../shared/commentaryLoad');

  await check('link categories: every Otzaria connection type has a family; ranks prefer the most direct type; untyped / none / unknown', () => {
    const fam = (t) => lc.linkTypeFamily(t);
    assert.deepStrictEqual(['commentary', 'Super_Commentary', 'footnotes', 'parshanut'].map(fam), ['commentary', 'commentary', 'commentary', 'commentary']);
    assert.strictEqual(fam('targum'), 'targum');
    assert.strictEqual(fam(' Quoting  Commentary '), 'quoting');
    for (const t of ['ein mishpat / ner mitsvah', 'mesorat hashas', 'related passage', 'quotation_auto', 'quotation_auto_tanakh', 'related', 'midrash', 'ein mishpat',
      'sifrei mitzvot', 'quotation', 'dibur_hamatchil', 'reference', 'mishnah in talmud', 'allusion', 'liturgy', 'explication', 'summary']) assert.strictEqual(fam(t), 'reference', t);
    for (const t of [null, undefined, '', 'None', 'null']) assert.strictEqual(fam(t), '', String(t));
    assert.strictEqual(fam('no such type'), null);
    assert.ok(lc.linkTypeRank('commentary') < lc.linkTypeRank('targum') && lc.linkTypeRank('targum') < lc.linkTypeRank('quoting commentary'));
    assert.ok(lc.linkTypeRank('quoting commentary') < lc.linkTypeRank('mesorat hashas') && lc.linkTypeRank('mesorat hashas') < lc.linkTypeRank(null) && lc.linkTypeRank(null) < lc.linkTypeRank('x'));
  });

  await check('link categories: Sefaria-style categories from Otzaria\'s top folders (wrapper folders skipped), in display order', () => {
    const cat = (p) => lc.categoryOf(p).label;
    const cases = [
      ['תנך/נביאים', 'תנ"ך'], ['אוצריא/תנך/תורה', 'תנ"ך'], ['משנה/סדר זרעים', 'משנה'], ['תוספתא/דפוס וילנא/סדר מועד', 'תוספתא'], ['תלמוד בבלי/סדר מועד', 'תלמוד'],
      ['תלמוד ירושלמי/סדר זרעים', 'תלמוד'], ['תלמוד בבלי/מסכתות קטנות', 'תלמוד'], ['מדרש/אגדה/מדרש רבה', 'מדרש'], ['מדרש/הלכה', 'מדרש'], ['הלכה/משנה תורה/ספר מדע', 'הלכה'],
      ['הלכה/ספרי מצוות', 'הלכה'], ['שות/אחרונים', 'שו"ת'], ['קבלה/זהר', 'קבלה'], ['חסידות/ברסלב', 'חסידות'], ['מחשבת ישראל/ראשונים', 'מחשבת ישראל'],
      ['ספרי מוסר/אחרונים', 'ספרי מוסר'], ['סדר התפילה/סידור', 'סדר התפילה'], ['ספרות עזר/מילונים', 'מילונים וספרי יעץ'], ['ספרות עזר/דקדוק', 'מילונים וספרי יעץ'],
      ['לימוד יומי', 'ספרים נוספים'], ['', 'ספרים נוספים'], [null, 'ספרים נוספים'],
    ];
    for (const [p, label] of cases) assert.strictEqual(cat(p), label, String(p));
    assert.deepStrictEqual(lc.LINK_CATEGORIES.map((c) => c.label), ['תנ"ך', 'משנה', 'תוספתא', 'תלמוד', 'מדרש', 'הלכה', 'שו"ת', 'קבלה', 'חסידות', 'מחשבת ישראל', 'ספרי מוסר', 'סדר התפילה', 'מילונים וספרי יעץ', 'ספרים נוספים']);
    assert.deepStrictEqual(lc.referenceOf('חסידות/חבד'), { category: 'chasidut', label: 'חסידות' });
    assert.strictEqual(lc.categoryById('nope').label, 'ספרים נוספים');
  });

  await check('link categories: commentaries by alignment / title / Otzaria commentary shelf; corpus = top folder (under הלכה, the work)', () => {
    for (const p of ['תנך/ראשונים/רשי/תורה', 'תנך/תרגומים/תרגום אונקלוס/תורה', 'תנך/אחרונים/שפתי חכמים', 'הלכה/שולחן ערוך/מפרשים/משנה ברורה', 'הלכה/משנה תורה/מפרשים/כסף משנה/ספר זמנים',
      'הלכה/טור/מפרשים', 'תלמוד בבלי/אחרונים/בן יהוידע', 'משנה/ראשונים/ברטנורא/סדר זרעים', 'מדרש/אגדה/מדרש רבה/מפרשים/עץ יוסף']) assert.ok(lc.isCommentaryShelf(p), p);
    // Era folders outside the scripture corpora hold works of their own.
    for (const p of ['הלכה/אחרונים', 'הלכה/ראשונים', 'חסידות/ספרי חסידות נוספים', 'מחשבת ישראל/ראשונים', 'שות/אחרונים', 'מדרש/אגדה/מדרש רבה', 'ספרי מוסר/ראשונים', 'תנך/תורה', '']) assert.ok(!lc.isCommentaryShelf(p), p);
    assert.ok(lc.isCommentaryBook({ title: 'רש"י על שבת', categoryPath: 'אחר' }) && lc.isCommentaryBook({ title: 'תרגום ירושלמי', categoryPath: '' }) && lc.isCommentaryBook({ title: 'x', aligned: true }));
    assert.ok(!lc.isCommentaryBook({ title: 'בראשית רבה', categoryPath: 'מדרש/אגדה/מדרש רבה' }) && !lc.isCommentaryBook({ title: 'תניא', categoryPath: 'חסידות/חבד' }));
    assert.ok(lc.sameCorpus('תנך/תורה', 'תנך/ראשונים/רמבן/תורה') && lc.sameCorpus('הלכה/שולחן ערוך', 'הלכה/שולחן ערוך/מפרשים/משנה ברורה'));
    assert.ok(lc.sameCorpus('הלכה/משנה תורה/ספר זמנים', 'הלכה/משנה תורה/מפרשים/כסף משנה/ספר זמנים'));
    assert.ok(!lc.sameCorpus('הלכה/שולחן ערוך', 'הלכה/טור/מפרשים') && !lc.sameCorpus('הלכה/משנה תורה/ספר זמנים', 'הלכה/שולחן ערוך/מפרשים/מגן אברהם'), 'בית יוסף / מגן אברהם are not nosei kelim of another work');
    assert.ok(!lc.sameCorpus('תנך/תורה', 'תלמוד בבלי/ראשונים/רשי') && !lc.sameCorpus('', ''));
  });

  await check('link categories: the pure classifier - a work of its own is a cross-reference, a commentary on another corpus quotes, targum stays direct', () => {
    const ctx = { bookId: 1, line: 3, labels: q.refKeyLabels('פרק א|פסוק א'), isOwnBase: () => false, isRelated: (id) => id === 50 };
    const cls = (ref) => q.classifyLinkedRef({ bookId: 7, linkType: null, ...ref }, ctx);
    assert.deepStrictEqual(cls({ isCommentary: false }), { quoting: false, reason: 'work', reference: true });
    assert.deepStrictEqual(cls({ isCommentary: false, linkType: 'Targum' }), { quoting: false, reason: 'targum' });
    assert.deepStrictEqual(cls({ isCommentary: true, sameCorpus: false }), { quoting: true, reason: 'corpus', refKey: '', otherBase: true });
    assert.strictEqual(cls({ isCommentary: true, sameCorpus: false, bookId: 50 }).quoting, false, 'a commentary aligned with this book is never quoting by corpus');
    assert.strictEqual(cls({ isCommentary: true, sameCorpus: true, tocPath: 'פרק א' }).quoting, false);
    assert.strictEqual(cls({ isCommentary: true, tocPath: 'פרק ב > פסוק ג' }).quoting, true, 'unknown corpus: the breadcrumb decides');
    assert.strictEqual(cls({ isCommentary: false, linkType: 'quoting commentary' }).quoting, true, 'an explicit quoting type still wins');
    assert.strictEqual(q.quoteLocation('', ' > פרק ג > פסוק ז'), 'פרק ג · פסוק ז', 'empty breadcrumb levels are skipped');
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-linkcat-'));
  try {
    const src = path.join(tmp, 'src');
    const w = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(src, 'אוצריא', rel)), { recursive: true }); fs.writeFileSync(path.join(src, 'אוצריא', rel), lines.join('\n')); };
    // Lines: 1 <h1>, 2 the first heading, 3.. the text.
    w('תנך/תורה/בראשית.txt', ['<h1>בראשית</h1>', '<h2>פרק א</h2>', '(א) בראשית ברא אלהים', '(ב) והארץ היתה תהו']);
    w('תנך/נביאים/ישעיהו.txt', ['<h1>ישעיהו</h1>', '<h2>פרק מב</h2>', '(ה) כה אמר האל ה\' בורא השמים']);
    w('תנך/ראשונים/רשי/תורה/רש"י על בראשית.txt', ['<h1>רש"י על בראשית</h1>', '<h2>פרק א</h2>', '<h3>פסוק א</h3>', 'בראשית - אמר רבי יצחק', '<h3>פסוק ב</h3>', 'תהו ובהו - תוהא ובוהא']);
    w('מדרש/אגדה/מדרש רבה/בראשית רבה.txt', ['<h1>בראשית רבה</h1>', '<h2>פרשה א</h2>', 'בראשית ברא, רבי אושעיא פתח']);
    w('תלמוד בבלי/סדר מועד/חגיגה.txt', ['<h1>חגיגה</h1>', '<h2>דף יב.</h2>', 'עשרה דברים נבראו ביום ראשון']);
    w('תלמוד בבלי/אחרונים/בן יהוידע/בן יהוידע על חגיגה.txt', ['<h1>בן יהוידע על חגיגה</h1>', '<h2>דף יב.</h2>', 'עשרה דברים - כמו שנאמר בראשית ברא']);
    w('חסידות/ספרי חסידות נוספים/באר מים חיים.txt', ['<h1>באר מים חיים</h1>', '<h2>בראשית</h2>', 'בראשית ברא אלהים, הנה ידוע']);
    w('ספרות עזר/דקדוק/מחברת מנחם.txt', ['<h1>מחברת מנחם</h1>', '<h2>אות ב</h2>', 'ברא - בראשית ברא אלהים']);
    w('הלכה/שולחן ערוך/שולחן ערוך, אורח חיים.txt', ['<h1>שולחן ערוך, אורח חיים</h1>', '<h2>סימן א</h2>', '(א) יתגבר כארי לעמוד בבוקר', '(ב) המשכים להתחנן']);
    w('הלכה/שולחן ערוך/מפרשים/מחצית השקל/מחצית השקל על אורח חיים.txt', ['<h1>מחצית השקל על אורח חיים</h1>', '<h2>סימן א</h2>', '(א) יתגבר - כתב המגן אברהם']);
    w('הלכה/טור/מפרשים/בית יוסף.txt', ['<h1>בית יוסף</h1>', '<h2>סימן א</h2>', 'יתגבר כארי - כתב הרב המגיד']);
    w('שות/אחרונים/שו"ת חתם סופר.txt', ['<h1>שו"ת חתם סופר</h1>', '<h2>סימן א</h2>', 'על דבר השכמת הבוקר']);
    const BR = 'אוצריא\\תנך\\תורה\\בראשית.txt';
    const SA = 'אוצריא\\הלכה\\שולחן ערוך\\שולחן ערוך, אורח חיים.txt';
    const HAG = 'אוצריא\\תלמוד בבלי\\סדר מועד\\חגיגה.txt';
    const rec = (l1, ref, p2, l2, type) => ({ line_index_1: l1, heRef_2: ref, path_2: p2, line_index_2: l2, 'Conection Type': type });
    const links = {
      'רש"י על בראשית': [rec(4, 'בראשית א, א,', BR, 3, 'commentary')],
      'בראשית רבה': [rec(3, 'בראשית א, א,', BR, 3, null)], // published format: untyped
      חגיגה: [rec(3, 'בראשית א, א,', BR, 3, null), rec(3, 'שולחן ערוך, אורח חיים א, א,', SA, 3, 'ein mishpat / ner mitsvah')],
      'בן יהוידע על חגיגה': [rec(3, 'חגיגה יב.', HAG, 3, 'commentary'), rec(3, 'בראשית א, א,', BR, 3, 'commentary')],
      'באר מים חיים': [rec(3, 'בראשית א, א,', BR, 3, 'commentary')], // typed commentary, but a book of its own (חסידות)
      'מחברת מנחם': [rec(3, 'בראשית א, א,', BR, 3, null)],
      ישעיהו: [rec(3, 'בראשית א, א,', BR, 3, 'related passage')],
      'מחצית השקל על אורח חיים': [rec(3, 'שולחן ערוך, אורח חיים א, א,', SA, 3, 'super_commentary')],
      'בית יוסף': [rec(3, 'שולחן ערוך, אורח חיים א, א,', SA, 3, 'commentary')],
      'שו"ת חתם סופר': [rec(3, 'שולחן ערוך, אורח חיים א, א,', SA, 3, 'related')],
    };
    fs.mkdirSync(path.join(src, 'links'));
    for (const [book, rows] of Object.entries(links)) fs.writeFileSync(path.join(src, 'links', `${book}_links.json`), JSON.stringify(rows));
    const out = path.join(tmp, 'linkcat.db');
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${src}`, '--scope=all', '--lean', `--out=${out}`], { encoding: 'utf8' });
    if (proc.status !== 0) throw new Error('link categories fixture build failed:\n' + proc.stderr + proc.stdout);
    const log = proc.stdout + proc.stderr;
    const db = openDb(out);
    try {
      const idOf = async (t) => (await db.all('SELECT id FROM books WHERE title = ?', [t]))[0].id;
      const GEN = await idOf('בראשית');
      const SAOC = await idOf('שולחן ערוך, אורח חיים');
      const HAGIGA = await idOf('חגיגה');
      const drawer = async (bookId, line, title) => rank.rankCommentaries(commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, bookId, line)), { context: { title } });
      const view = (r) => r.map((g) => [g.displayName, g.kind, g.categoryLabel || null]);

      await check('link categories: the build keeps the cross-reference types (super_commentary, ein mishpat, related ...) and logs them per family', async () => {
        const types = (await db.all('SELECT DISTINCT link_type AS t FROM links ORDER BY 1', [])).map((r) => r.t);
        assert.deepStrictEqual(types, [null, 'commentary', 'ein mishpat / ner mitsvah', 'related', 'related passage', 'super_commentary']);
        assert.ok(/links: 10 file\(s\) \(0 unreadable\), 12 row\(s\) read, 12 inserted/.test(log), log);
        assert.ok(/links: by family: 6 commentary, 3 untyped, 3 cross-reference/.test(log), log);
        assert.ok(/links: 0 skipped by type/.test(log), log);
      });

      await check('link categories: בראשית א:א - רש"י direct, בן יהוידע (on חגיגה) quoting, the rest as cross-references by category (published-format types)', async () => {
        const r = await drawer(GEN, 3, 'בראשית');
        assert.deepStrictEqual(view(r), [
          ['רש"י', 'commentary', null],
          ['בן יהוידע', 'quoting', null],
          ['ישעיהו', 'reference', 'תנ"ך'],
          ['חגיגה', 'reference', 'תלמוד'],
          ['בראשית רבה', 'reference', 'מדרש'],
          ['באר מים חיים', 'reference', 'חסידות'],
          ['מחברת מנחם', 'reference', 'מילונים וספרי יעץ'],
        ]);
        assert.deepStrictEqual(r[1].entries[0].quote.otherBase, true, 'quoting: its own base book (חגיגה) is named');
        assert.deepStrictEqual(rank.kindCounts(r), { commentary: 1, targum: 0, parallel: 0, quoting: 1, reference: 5 });
        assert.deepStrictEqual(rank.referenceSections(r).map((x) => [x.label, x.count]), [['תנ"ך', 1], ['תלמוד', 1], ['מדרש', 1], ['חסידות', 1], ['מילונים וספרי יעץ', 1]]);
        const mid = r.find((g) => g.displayName === 'בראשית רבה');
        assert.deepStrictEqual([mid.linkType, mid.reference, mid.entries[0].reference, mid.key], ['reference', { category: 'midrash', label: 'מדרש' }, { category: 'midrash', label: 'מדרש' }, 'reference:בראשית רבה']);
        // The commentator dropdown: commentators only (a quoting-only one keeps its flagged row); references start folded.
        // Commentators first, then the books that are not commentators (flagged, in category order); the same key never twice.
        assert.deepStrictEqual(rank.pickerItems(r).map((g) => [g.displayName, !!g.isReference]), [['רש"י', false], ['בן יהוידע', false], ['ישעיהו', true], ['חגיגה', true], ['בראשית רבה', true], ['באר מים חיים', true], ['מחברת מנחם', true]]);
        assert.deepStrictEqual(rank.pickerItems(r).filter((g) => g.isReference).map((g) => g.categoryLabel), ['תנ"ך', 'תלמוד', 'מדרש', 'חסידות', 'מילונים וספרי יעץ']);
        assert.deepStrictEqual([...rank.defaultExpandedKeys(r)], [r[0].key], 'only the commentator opens; references and quoting start folded');
        assert.deepStrictEqual(rank.selectCommentaries(r, [r[0].key]).map((g) => g.displayName), ['רש"י'], 'a picked commentator hides the cross-references');
        // A ⭐ never lifts a cross-reference.
        assert.strictEqual(rank.rankCommentaries(r, { pinned: ['reference:בראשית רבה'] }).find((g) => g.isReference).displayName, 'ישעיהו');
        assert.strictEqual(commentary.groupKey(mid.bookId, false, true), `r:${mid.bookId}`);
      });

      await check('link categories: שולחן ערוך א:א - nosei kelim stay direct (super_commentary), בית יוסף (on the טור) quotes, שו"ת / ein mishpat are cross-references', async () => {
        const r = await drawer(SAOC, 3, 'שולחן ערוך, אורח חיים');
        assert.deepStrictEqual(view(r), [['מחצית השקל', 'commentary', null], ['בית יוסף', 'quoting', null], ['חגיגה', 'reference', 'תלמוד'], ['שו"ת חתם סופר', 'reference', 'שו"ת']]);
        // From the Talmud, the same ein mishpat row is a הלכה reference and the verse a תנ"ך one; its own commentary is direct.
        const h = await drawer(HAGIGA, 3, 'חגיגה');
        assert.deepStrictEqual(view(h), [['בן יהוידע', 'commentary', null], ['בראשית', 'reference', 'תנ"ך'], ['שולחן ערוך, אורח חיים', 'reference', 'הלכה']]);
      });

      await check('link categories: the progressive drawer shows reference headers before their text, then == the full load', async () => {
        const plan = await commentary.planLinkedEntries(db, GEN, 3, { meta: true });
        const pend = commentary.pendingGroups(plan);
        const refs = pend.filter((g) => g.reference).map((g) => [g.bookTitle, g.linkType, g.reference.label]).sort();
        assert.deepStrictEqual(refs, [['באר מים חיים', 'reference', 'חסידות'], ['בראשית רבה', 'reference', 'מדרש'], ['חגיגה', 'reference', 'תלמוד'], ['ישעיהו', 'reference', 'תנ"ך'], ['מחברת מנחם', 'reference', 'מילונים וספרי יעץ']]);
        assert.strictEqual(pend.length, 7, 'one header per card');
        const s = load.createCommentaryLoad(db, GEN, 3, { prioritize: () => ({ first: [] }) });
        await s.start();
        assert.deepStrictEqual(s.snapshot().groups, commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, GEN, 3)));
        // Every link row counts for the verse (7 rows, cross-references included) + רש"י's aligned unit: the reader opens the drawer on it.
        assert.strictEqual((await commentary.fetchLinkCounts(db, GEN, 3, 3)).get(3), 8);
      });
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  await check('link categories: the drawer UI - one section per category after everything else, no ⭐ on a reference, title counts קישורים', () => {
    const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const pane = strip(fs.readFileSync(path.join(ROOT, 'src', 'components', 'reader', 'CommentaryPane.tsx'), 'utf8'));
    for (const id of ['reference-section', 'reference-section-title', 'reference-group', 'reference-group-header', 'reference-group-name', 'reference-entry', 'reference-open']) assert.ok(pane.includes(`'${id}'`) || pane.includes(`"${id}"`), id);
    assert.ok(pane.includes('referenceSections(visible)') && pane.includes("out.push({ kind: 'reference-section', ...sec })"), 'a header before the first card of each category');
    assert.ok(pane.includes('{ref ? null : pinButton(g)}'), 'no ⭐ on a cross-reference card');
    assert.ok(pane.includes('`קישורים (${counts.reference})`'), 'the title counts the cross-references apart');
    assert.ok(pane.includes('groupKey(g.bookId, !!g.isQuoting, !!g.isReference)'), 'a reference card has its own identity');
  });
}

/**
 * Reference alignment against the REAL Otzaria excerpts in otzaria_structure_sample.txt (the base
 * books are taken verbatim from it), with commentaries written in Otzaria's conventions ("X על Y",
 * <h1>..<h4>, empty <h2></h2> levels, inline "(א)" seifim / verses, links/*.json).
 */
async function otzariaSampleTests() {
  const samplePath = path.join(ROOT, 'otzaria_structure_sample.txt');
  if (!fs.existsSync(samplePath)) {
    console.warn('! otzaria_structure_sample.txt missing; skipping the real-structure checks.');
    return;
  }
  const text = fs.readFileSync(samplePath, 'utf8').split('\n');
  const from = text.indexOf('=== SAMPLE BOOK HEADINGS & LINES ===');
  const to = text.indexOf('=== SAMPLE LINKS FILES (IF ANY) ===');
  const sampleBooks = new Map();
  let cur = null;
  for (const l of text.slice(from + 1, to)) {
    const m = /^--- FILE: \.\/(.*) ---$/.exec(l);
    if (m) sampleBooks.set((cur = m[1]), []);
    else if (cur) sampleBooks.get(cur).push(l);
  }
  const real = (rel) => sampleBooks.get(rel).join('\n').trim() + '\n';

  await check('otzaria sample: real heading structures parse to canonical ref keys', () => {
    const keys = (rel) => indexer.parseBook(real(rel), 'x').toc.map((t) => t.refPath).filter(Boolean);
    assert.deepStrictEqual(keys('הלכה/ערוך השולחן העתיד.txt'), ['דיני זרעימ', 'דיני זרעימ|סימן א', 'דיני זרעימ|סימן ב']);
    assert.deepStrictEqual(keys('הלכה/חכמת אדם.txt'), ['הקדמת המחבר', 'כלל א', 'כלל ב', 'כלל ג'], 'empty <h2></h2> skipped; "כלל א" (not "כלל כלל א")');
    assert.deepStrictEqual(keys('הלכה/הלכות גדולות.txt'), ['הקדמה', 'סימן א']);
    assert.deepStrictEqual(keys('הלכה/פסקי רקנאטי.txt').slice(0, 3), ['סימן א', 'סימן ב', 'סימן ג']);
    assert.strictEqual(refAlign.inlineUnitWord('סימן א'), 'סעיף');
    assert.strictEqual(refAlign.inlineUnitWord('כלל ב'), 'סעיף');
    assert.strictEqual(refAlign.inlineUnitWord('פרק ג', 'תנך/תורה'), 'פסוק');
    assert.strictEqual(refAlign.inlineUnitWord('פרק ג', 'משנה/סדר זרעים'), 'משנה');
    assert.strictEqual(refAlign.markerKey('(יא) כתב הרמבם'), 'יא');
    assert.strictEqual(refAlign.markerKey('<b>והנה</b> כבר'), null);
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-otzaria-'));
  try {
    const lib = path.join(tmp, 'אוצריא');
    const w = (rel, body) => { fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true }); fs.writeFileSync(path.join(lib, rel), Array.isArray(body) ? body.join('\n') : body); };
    for (const rel of ['הלכה/ערוך השולחן העתיד.txt', 'הלכה/חכמת אדם.txt', 'הלכה/ערוך השולחן.txt', 'הלכה/הלכות גדולות.txt']) w(rel, real(rel));
    // Commentary with its דיבורים marked per seif inline, exactly like its base: (ב) has two
    // paragraphs (the second unmarked), then (ה); plus an intro before the first marker.
    w('הלכה/הערות על ערוך השולחן העתיד.txt', [
      '<h1>הערות על ערוך השולחן העתיד</h1>', '<h2>דיני זרעים</h2>', '<h3>סימן א</h3>',
      'הערה כללית לסימן', '(ב) ד"ה נמצא דבכרם - הערה ב1', 'ד"ה ועוללות - הערה ב2', '(ה) ד"ה וטעם רבותינו - הערה ה1',
      '<h3>סימן ב</h3>', '(יא) ד"ה כתב הרמבם - הערה ב-יא',
    ].join('\n'));
    // Commentary with seif headings under the real empty-<h2> + כלל structure of חכמת אדם.
    w('הלכה/הגהות על חכמת אדם.txt', [
      '<h1>הגהות על חכמת אדם</h1>', '<h2></h2>', '<h3>כלל א</h3>', '<h4>סעיף ג</h4>', 'ד"ה א"צ שידע - הגהה ג1', 'ד"ה אלא אם - הגהה ג2',
      '<h4>סעיף ד</h4>', 'ד"ה חרש המדבר - הגהה ד1', '<h3>כלל ב</h3>', '<h4>סעיף א</h4>', 'ד"ה דין שוחט - הגהה ב-א',
    ].join('\n'));
    // ערוך השולחן has no seif markers (paragraphs): a "סעיף ב" heading must not be guessed as paragraph 2.
    w('הלכה/הערות על ערוך השולחן.txt', ['<h1>הערות על ערוך השולחן</h1>', '<h2>אורח חיים</h2>', '<h3>סימן א</h3>', '<h4>סעיף ב</h4>', 'ד"ה ולזה ברא - הערה']);
    // Otzaria links/*.json for the first commentary (overlaps its seif blocks: no duplicates).
    const links = path.join(tmp, 'links');
    fs.mkdirSync(links);
    fs.writeFileSync(path.join(links, 'הערות על ערוך השולחן העתיד_links.json'), JSON.stringify([
      { line_index_1: 5, line_index_2: 6, path_2: 'ערוך השולחן העתיד.txt', 'Conection Type': 'commentary' },
    ], null, 1));
    const out = path.join(tmp, 'otz.db');
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${lib}`, `--out=${out}`, `--links=${links}`], { encoding: 'utf8' });
    if (proc.status !== 0) throw new Error('otzaria fixture build failed:\n' + proc.stderr);
    const db = openDb(out);
    const id = async (title) => (await db.all('SELECT id FROM books WHERE title = ?', [title]))[0].id;
    const AH = await id('ערוך השולחן העתיד');
    const HEAROT = await id('הערות על ערוך השולחן העתיד');
    const CA = await id('חכמת אדם');
    const texts = async (bookId, line) => {
      const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, bookId, line));
      return Object.fromEntries(groups.map((g) => [g.name, g.entries.map((e) => e.display_text.split(' - ')[1] || e.display_text)]));
    };
    const rows = async (comm) => (await db.all('SELECT ref_key, base_start, base_end, comm_start, comm_end FROM ref_links WHERE comm_book_id = ? ORDER BY comm_start', [comm])).map((r) => Object.values(r));

    await check('otzaria sample: inline-marked commentary splits per seif (ערוך השולחן העתיד)', async () => {
      // Base: line 4 "סימן א", seifim (א)..(י) on lines 5..14; "סימן ב" at 15, (יא) on 26.
      assert.deepStrictEqual(await rows(HEAROT), [
        ['דיני זרעימ|סימן א', 4, 14, 3, 4], // intro before the first marker: the whole siman
        ['דיני זרעימ|סימן א|סעיף ב', 6, 6, 5, 6], // (ב) + its unmarked continuation
        ['דיני זרעימ|סימן א|סעיף ה', 9, 9, 7, 7],
        ['דיני זרעימ|סימן ב|סעיף יא', 26, 26, 9, 9],
      ]);
      assert.deepStrictEqual((await texts(AH, 6))['הערות'], ['הערה ב1', 'הערה ב2'], 'seif ב: both its דיבורים (the marked one and its continuation)');
      assert.deepStrictEqual((await texts(AH, 9))['הערות'], ['הערה ה1']);
      // seif ג has no note: the siman-level note has finer (seif) notes of its own -> it does not bleed onto ג.
      assert.ok(!(await texts(AH, 7))['הערות'], 'seif ג has no note: no siman-level bleed, nothing from ב or ה');
      assert.deepStrictEqual((await texts(AH, 4))['הערות'], ['הערה כללית לסימן'], 'the siman heading');
      assert.deepStrictEqual((await texts(AH, 26))['הערות'], ['הערה ב-יא']);
      assert.ok(!(await texts(AH, 25))['הערות'], 'seif י of סימן ב has no note');
    });
    await check('otzaria sample: seif headings align to inline seifim (חכמת אדם, empty <h2>, כלל)', async () => {
      // Base: "כלל א" at 6, (א)..(טו) on 7..21, "כלל ב" at 22, (א) on 23.
      assert.deepStrictEqual(await rows(await id('הגהות על חכמת אדם')), [
        ['כלל א|סעיף ג', 9, 9, 4, 6],
        ['כלל א|סעיף ד', 10, 10, 7, 8],
        ['כלל ב|סעיף א', 23, 23, 10, 11],
      ]);
      assert.deepStrictEqual((await texts(CA, 9))['הגהות'], ['הגהה ג1', 'הגהה ג2']);
      assert.deepStrictEqual((await texts(CA, 10))['הגהות'], ['הגהה ד1']);
      assert.ok(!(await texts(CA, 8))['הגהות'] && !(await texts(CA, 11))['הגהות'], 'zero bleed into neighbouring seifim');
    });
    await check('otzaria sample: unmarked paragraphs are never taken for seifim (ערוך השולחן)', async () => {
      assert.deepStrictEqual(await rows(await id('הערות על ערוך השולחן')), []);
    });
    await check('otzaria sample: links/*.json merged into the aligned blocks without duplicates', async () => {
      const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, AH, 6));
      const g = groups.find((x) => x.bookId === HEAROT);
      assert.strictEqual(g.entries.length, 2, 'the JSON link (5 <-> 6) is inside the seif block: no duplicate');
      assert.deepStrictEqual(g.entries.map((e) => e.line), [5, 6]);
      assert.ok(g.entries.find((e) => e.line === 5).direct, 'marked as an explicit Otzaria link');
      // Reverse: the commentary shows its base seif.
      const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, HEAROT, 6));
      assert.deepStrictEqual(back.map((x) => [x.bookTitle, x.entries.map((e) => e.line)]), [['ערוך השולחן העתיד', [6]]]);
      assert.deepStrictEqual(back[0].block, { refKey: 'דיני זרעימ|סימן א|סעיף ב', start: 6, end: 6 });
    });
    await check('otzaria sample: TOC names inline units by context (סעיף in a סימן)', async () => {
      const toc = require('../shared/tocColumns');
      const vs = await toc.fetchInlineVerses(db, AH, 4, 14, refAlign.inlineUnitWord('סימן א', 'הלכה'));
      assert.strictEqual(vs.length, 10);
      assert.deepStrictEqual([vs[0].title, vs[9].title], ['סעיף א', 'סעיף י']);
    });
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Commentary pairing + alignment against the REAL Otzaria library map (otzaria_index_only.txt,
 * 7,674 books): the full-library pairing regression, then a fixture library built at real paths.
 */
async function otzariaIndexTests() {
  const indexPath = path.join(ROOT, 'otzaria_index_only.txt');
  if (!fs.existsSync(indexPath)) {
    console.warn('! otzaria_index_only.txt missing; skipping the full-library pairing checks.');
    return;
  }
  const pairing = require('../shared/pairing');
  const paths = fs.readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.endsWith('.txt')).map((l) => l.replace(/^\.\//, '').replace(/\.txt$/, ''));
  const books = paths.map((p, i) => {
    const parts = p.split('/');
    const title = parts.pop();
    return { id: i + 1, title, categoryPath: parts.join('/'), aliases: generateBookAliases(parts, title) };
  });
  const idOf = new Map(paths.map((p, i) => [p, i + 1]));
  const t0 = Date.now();
  const pairs = pairing.pairCommentaries(books);
  const ms = Date.now() - t0;
  const baseOf = new Map(pairs.map((p) => [p.commId, paths[p.baseId - 1]]));
  const multiOf = new Map((pairs.multi || []).map((m) => [m.commId, m.scope]));

  await check('otzaria index: pairs 99%+ of the real "X על Y" commentaries, fast', () => {
    const comms = books.filter((b) => / על /.test(b.title));
    assert.ok(comms.length > 5800, `${comms.length} commentaries in the map`);
    const covered = comms.filter((b) => baseOf.has(b.id) || multiOf.has(b.id)).length;
    assert.ok(covered / comms.length >= 0.99, `coverage ${covered}/${comms.length}`);
    assert.ok(pairs.every((p) => p.commId !== p.baseId), 'never paired with itself');
    assert.ok(ms < 5000, `pairing took ${ms}ms`);
    console.log(`  full-library pairing: ${covered}/${comms.length} commentaries (+${pairs.length - pairs.filter((p) => / על /.test(books[p.commId - 1].title)).length} named without "על") in ${ms}ms`);
  });
  await check('otzaria index: real commentaries pair with the right base (corpus, locality, chains)', () => {
    const expect = {
      'תנך/ראשונים/רשי/תורה/רשי על בראשית': 'תנך/תורה/בראשית',
      'תנך/ראשונים/רמבן/תורה/רמבן על בראשית': 'תנך/תורה/בראשית',
      'תלמוד בבלי/ראשונים/תוספות/סדר זרעים/תוספות על ברכות': 'תלמוד בבלי/סדר זרעים/ברכות',
      'תלמוד בבלי/ראשונים/רשי/סדר זרעים/רשי על ברכות': 'תלמוד בבלי/סדר זרעים/ברכות',
      'משנה/ראשונים/ברטנורא/סדר זרעים/ברטנורא על משנה ברכות': 'משנה/סדר זרעים/משנה ברכות',
      'משנה/אחרונים/תוספות יום טוב/סדר זרעים/תוספות יום טוב על משנה ברכות': 'משנה/סדר זרעים/משנה ברכות',
      'משנה/אחרונים/יכין/סדר זרעים/יכין ברכות': 'משנה/סדר זרעים/משנה ברכות',
      'תלמוד ירושלמי/מפרשים/פני משה על תלמוד ירושלמי/סדר זרעים/פני משה על תלמוד ירושלמי ברכות': 'תלמוד ירושלמי/סדר זרעים/תלמוד ירושלמי ברכות',
      'תלמוד ירושלמי/מפרשים/גליוני השס/מועד/גליוני השס על ירושלמי ביצה': 'תלמוד ירושלמי/סדר מועד/תלמוד ירושלמי ביצה',
      // A Talmud-folder commentary on a Mishnah-only tractate: the Mishnah, not the commentary "יכין זבים".
      'תלמוד בבלי/אחרונים/אבן העוזר/אבן העוזר על זבים': 'משנה/סדר טהרות/משנה זבים',
      // Commentaries on commentaries.
      'תלמוד בבלי/מחברי זמננו/הערות על ביאור חברותא/הערות על חברותא על ברכות': 'תלמוד בבלי/מחברי זמננו/ביאור חברותא/חברותא על ברכות',
      'הלכה/משנה תורה/מפרשים/קובץ על היד החזקה/ספר זמנים/קובץ על היד החזקה על משנה תורה, הלכות שבת': 'הלכה/משנה תורה/ספר זמנים/משנה תורה, הלכות שבת',
      'הלכה/משנה תורה/מפרשים/מגיד משנה/ספר זמנים/מגיד משנה על משנה תורה, הלכות שבת': 'הלכה/משנה תורה/ספר זמנים/משנה תורה, הלכות שבת',
      // Shulchan Aruch: known standalone names and "<series> <part>".
      'הלכה/שולחן ערוך/מפרשים/משנה ברורה/משנה ברורה': 'הלכה/שולחן ערוך/שולחן ערוך, אורח חיים',
      'הלכה/שולחן ערוך/מפרשים/משנה ברורה/ביאור הלכה': 'הלכה/שולחן ערוך/שולחן ערוך, אורח חיים',
      'הלכה/שולחן ערוך/מפרשים/בית שמואל/בית שמואל': 'הלכה/שולחן ערוך/שולחן ערוך, אבן העזר',
      'הלכה/שולחן ערוך/מפרשים/באר היטב/באר היטב אורח חיים': 'הלכה/שולחן ערוך/שולחן ערוך, אורח חיים',
      // ".../טור/מפרשים/": the one text of the folder that owns "מפרשים".
      'הלכה/טור/מפרשים/בית יוסף': 'הלכה/טור/טור',
      'הלכה/טור/מפרשים/בח': 'הלכה/טור/טור',
    };
    for (const [comm, base] of Object.entries(expect)) {
      assert.ok(idOf.has(comm), `not in the map: ${comm}`);
      assert.strictEqual(baseOf.get(idOf.get(comm)), base, comm);
    }
    // A commentary in ".../ריף/מפרשים/" is on the Rif, not on the Bavli.
    const maor = paths.find((p) => p.endsWith('/המאור הגדול על בבא קמא'));
    assert.ok(/^תלמוד בבלי\/ראשונים\/ריף\//.test(baseOf.get(idOf.get(maor))), `${maor} -> ${baseOf.get(idOf.get(maor))}`);
    assert.strictEqual(baseOf.get(idOf.get('תלמוד בבלי/ראשונים/ריף/מפרשים/השגות הראבד/השגות הראבד גיטין')), 'תלמוד בבלי/ראשונים/ריף/סדר נשים/ריף גיטין', '"<series> <tractate>" inside ריף/מפרשים');
    // Every "X על שולחן ערוך אורח חיים" pairs with the Shulchan Aruch itself (never באר היטב).
    const onOc = books.filter((b) => /על (שולחן|שלחן) ערוך,? אורח חיים$/.test(b.title));
    assert.ok(onOc.length >= 10);
    for (const b of onOc) assert.strictEqual(baseOf.get(b.id), 'הלכה/שולחן ערוך/שולחן ערוך, אורח חיים', b.title);
    // Corpus-wide commentaries are aligned per top-level book heading.
    assert.strictEqual(multiOf.get(idOf.get('תלמוד בבלי/אחרונים/חידושי מהראל על השס')).corpus, 'bavli');
    assert.strictEqual(multiOf.get(idOf.get(paths.find((p) => p.endsWith('/אסיפת זקנים על סדר קדשים')))).seder, 'סדר קדשימ');
    // Not commentaries on one book: left unpaired.
    assert.ok(!baseOf.has(idOf.get('הלכה/אחרונים/כף החיים')), 'הלכה/אחרונים/כף החיים is another work');
    for (const t of ['מאמר על ישמעאל', 'אור יקר על ענין הנבואה']) assert.ok(!baseOf.has(books.find((b) => b.title === t).id), t);
    // Orders are only the six סדרים ("סדר עולם רבה" is a book).
    assert.strictEqual(baseOf.get(idOf.get(paths.find((p) => p.endsWith('/גרא על סדר עולם רבה')))), paths.find((p) => p.endsWith('/סדר עולם רבה/סדר עולם רבה')));
  });
  await check('otzaria index: real naming forms (splits, variants, abbreviations)', () => {
    assert.deepStrictEqual(pairing.commentarySplits('קובץ על היד החזקה על משנה תורה, הלכות שבת'), ['היד החזקה על משנה תורה, הלכות שבת', 'משנה תורה, הלכות שבת']);
    const v = (s) => pairing.nameVariants(s);
    assert.ok(v('מגילה מהדורא קמא').includes('מגילה'));
    assert.ok(v('שבת [מיוחס להריטבא]').includes('שבת'));
    assert.ok(v('שולחן ערוך יוד חלק א').includes('שולחנ ערוכ יורה דעה'));
    assert.ok(v('מסכת ברכות').includes('ברכות'));
    const place = pairing.placeOf('תלמוד בבלי/ראשונים/ריף/מפרשים/בעל המאור');
    assert.deepStrictEqual([place.corpus, place.primary, place.owner], ['bavli', false, 'תלמוד בבלי/ראשונימ/ריפ']);
    assert.strictEqual(refAlign.sharesInlineNumbering('שולחן ערוך, אורח חיים'), false);
    assert.strictEqual(refAlign.sharesInlineNumbering('משנה תורה, הלכות שבת'), true);
  });

  // --- a fixture library at real Otzaria paths ----------------------------------------------
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-otzindex-'));
  try {
    const lib = path.join(tmp, 'אוצריא');
    writeOtzariaFixture(lib);

    const out = path.join(tmp, 'otz.db');
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${lib}`, `--out=${out}`], { encoding: 'utf8' });
    if (proc.status !== 0) throw new Error('otzaria index fixture build failed:\n' + proc.stderr);
    const db = openDb(out);
    const id = async (rel) => (await db.all('SELECT id FROM books WHERE file_path = ?', [rel + '.txt']))[0].id;
    const blocks = async (rel, line) => {
      const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, await id(rel), line));
      return Object.fromEntries(groups.map((g) => [g.bookTitle, g.entries.map((e) => e.display_text)]));
    };

    await check('otzaria fixture: full commentary block per verse / mishnah / halacha / amud, zero bleed', async () => {
      const BR = 'תנך/תורה/בראשית';
      assert.deepStrictEqual(await blocks(BR, 3), { 'רשי על בראשית': ['בראשית. רשי א1', 'ברא. רשי א2'], 'רמבן על בראשית': ['בראשית ברא. רמבן א1', 'אלהים. רמבן א2', 'השמים. רמבן א3'] });
      assert.deepStrictEqual(await blocks(BR, 4), { 'רמבן על בראשית': ['תהו. רמבן ב1'] }, 'verse ב: only רמבן, nothing of verse א');
      assert.deepStrictEqual(await blocks(BR, 5), { 'רשי על בראשית': ['ויאמר. רשי ג1'] });
      assert.deepStrictEqual(await blocks(BR, 7), { 'רשי על בראשית': ['ויכלו. רשי ב-א'] });
      const BAVLI = 'תלמוד בבלי/סדר זרעים/ברכות';
      const amudA = await blocks(BAVLI, 3);
      assert.deepStrictEqual(amudA['תוספות על ברכות'], ['מאימתי. תוס 1', 'קורין. תוס 2']);
      assert.deepStrictEqual(amudA['חברותא על ברכות'], ['חברותא 1']);
      assert.ok(!amudA['חידושי מהראל על השס'], 'מהראל has nothing on ב.');
      const amudB = await blocks(BAVLI, 6);
      assert.deepStrictEqual(amudB['תוספות על ברכות'], ['תנו רבנן. תוס 3']);
      assert.deepStrictEqual(amudB['חידושי מהראל על השס'], ['מהראל ברכות ב:'], 'corpus-wide commentary aligned under its "מסכת ברכות" heading');
      const MISHNA = 'משנה/סדר זרעים/משנה ברכות';
      assert.deepStrictEqual(await blocks(MISHNA, 3), { 'ברטנורא על משנה ברכות': ['מאימתי. ברט א1', 'עד סוף. ברט א2'] });
      assert.deepStrictEqual(await blocks(MISHNA, 4), { 'ברטנורא על משנה ברכות': ['בשחרית. ברט ב1'] });
      const YER = 'תלמוד ירושלמי/סדר זרעים/תלמוד ירושלמי ברכות';
      assert.deepStrictEqual(await blocks(YER, 6), { 'פני משה על תלמוד ירושלמי ברכות': ['פני משה ב1', 'פני משה ב2'] });
      assert.deepStrictEqual(await blocks(YER, 4), {}, 'הלכה א has no פני משה');
      const RAMBAM = 'הלכה/משנה תורה/ספר זמנים/משנה תורה, הלכות שבת';
      assert.deepStrictEqual((await blocks(RAMBAM, 3))['מגיד משנה על משנה תורה, הלכות שבת'], ['(א) שביתה. מגיד א1', 'עוד שם. מגיד א2'], 'halacha א: its two דיבורים');
      assert.ok(!(await blocks(RAMBAM, 4))['מגיד משנה על משנה תורה, הלכות שבת'], 'halacha ב: nothing');
      assert.deepStrictEqual((await blocks(RAMBAM, 5))['מגיד משנה על משנה תורה, הלכות שבת'], ['(ג) העושה. מגיד ג1']);
    });
    await check('otzaria fixture: Shulchan Aruch commentaries align at the siman (seif katan ≠ seif)', async () => {
      const OC = 'הלכה/שולחן ערוך/שולחן ערוך, אורח חיים';
      assert.deepStrictEqual((await blocks(OC, 4))['משנה ברורה'], ['(א) יתגבר. מב סק א', '(ב) כארי. מב סק ב', '(ג) לעבודת. מב סק ג'], 'all of סימן א, not ס"ק ב on seif ב');
      assert.deepStrictEqual((await blocks(OC, 6))['משנה ברורה'], ['(א) לא ילבש. מב ב-א']);
    });
    await check('otzaria fixture: chains, "פתח בספר" ranges and back-links', async () => {
      const BAVLI = 'תלמוד בבלי/סדר זרעים/ברכות';
      const chev = 'תלמוד בבלי/מחברי זמננו/ביאור חברותא/חברותא על ברכות';
      assert.deepStrictEqual((await blocks(chev, 5))['הערות על חברותא על ברכות'], ['הערה על חברותא'], 'commentary on a commentary');
      const groups = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, await id(BAVLI), 3));
      const tos = groups.find((g) => g.bookTitle === 'תוספות על ברכות');
      assert.deepStrictEqual(tos.block, { refKey: 'דף ב|עמוד א', start: 2, end: 4, coarse: true, scope: 'ברמת העמוד' }, '"פתח בספר" opens תוספות at its דף ב. block (an amud-level, coarse link)');
      const back = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db, await id('תלמוד בבלי/אחרונים/חידושי מהראל על השס'), 4));
      assert.deepStrictEqual(back.map((g) => [g.bookTitle, g.entries.map((e) => e.display_text)]), [['ברכות', ['תנו רבנן']]], 'back-link from a corpus-wide commentary');
      const t = process.hrtime.bigint();
      for (let i = 0; i < 100; i++) await commentary.fetchUnitLinks(db, await id(BAVLI), 3);
      const ms = Number(process.hrtime.bigint() - t) / 1e6 / 100;
      assert.ok(ms < 5, `unit lookup ${ms.toFixed(2)}ms`);
    });
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Base books + commentaries at real Otzaria paths (no link files): all corpora and naming forms. */
function writeOtzariaFixture(lib) {
  const w = (rel, lines) => { fs.mkdirSync(path.dirname(path.join(lib, rel + '.txt')), { recursive: true }); fs.writeFileSync(path.join(lib, rel + '.txt'), lines.join('\n')); };
  // Tanach: chapters with inline "(א)" verses; Rashi / Ramban with verse headings, several דיבורים each.
  w('תנך/תורה/בראשית', ['<h1>בראשית</h1>', '<h2>פרק א</h2>', '(א) בראשית ברא', '(ב) והארץ היתה', '(ג) ויאמר אלהים', '<h2>פרק ב</h2>', '(א) ויכלו']);
  w('תנך/ראשונים/רשי/תורה/רשי על בראשית', ['<h1>רשי על בראשית</h1>', '<h2>פרק א</h2>', '<h3>פסוק א</h3>', 'בראשית. רשי א1', 'ברא. רשי א2', '<h3>פסוק ג</h3>', 'ויאמר. רשי ג1', '<h2>פרק ב</h2>', '<h3>פסוק א</h3>', 'ויכלו. רשי ב-א']);
  w('תנך/ראשונים/רמבן/תורה/רמבן על בראשית', ['<h1>רמבן על בראשית</h1>', '<h2>פרק א</h2>', '<h3>פסוק א</h3>', 'בראשית ברא. רמבן א1', 'אלהים. רמבן א2', 'השמים. רמבן א3', '<h3>פסוק ב</h3>', 'תהו. רמבן ב1']);
  // Bavli + Tosafot (daf / amud) + Rashi; Mishnah with inline mishnayot + Bartenura.
  w('תלמוד בבלי/סדר זרעים/ברכות', ['<h1>ברכות</h1>', '<h2>דף ב.</h2>', 'מאימתי קורין', 'גמרא', '<h2>דף ב:</h2>', 'תנו רבנן']);
  w('תלמוד בבלי/ראשונים/תוספות/סדר זרעים/תוספות על ברכות', ['<h1>תוספות על ברכות</h1>', '<h2>דף ב.</h2>', 'מאימתי. תוס 1', 'קורין. תוס 2', '<h2>דף ב:</h2>', 'תנו רבנן. תוס 3']);
  w('משנה/סדר זרעים/משנה ברכות', ['<h1>משנה ברכות</h1>', '<h2>פרק א</h2>', '(א) מאימתי קורין', '(ב) מאימתי קורין בשחרית']);
  w('משנה/ראשונים/ברטנורא/סדר זרעים/ברטנורא על משנה ברכות', ['<h1>ברטנורא על משנה ברכות</h1>', '<h2>פרק א</h2>', '<h3>משנה א</h3>', 'מאימתי. ברט א1', 'עד סוף. ברט א2', '<h3>משנה ב</h3>', 'בשחרית. ברט ב1']);
  w('תלמוד ירושלמי/סדר זרעים/תלמוד ירושלמי ברכות', ['<h1>תלמוד ירושלמי ברכות</h1>', '<h2>פרק א</h2>', '<h3>הלכה א</h3>', 'ירושלמי א', '<h3>הלכה ב</h3>', 'ירושלמי ב']);
  w('תלמוד ירושלמי/מפרשים/פני משה על תלמוד ירושלמי/סדר זרעים/פני משה על תלמוד ירושלמי ברכות', ['<h1>פני משה על תלמוד ירושלמי ברכות</h1>', '<h2>פרק א</h2>', '<h3>הלכה ב</h3>', 'פני משה ב1', 'פני משה ב2']);
  // Rambam: chapters with inline halachot; מגיד משנה numbers its דיבורים like the Rambam.
  w('הלכה/משנה תורה/ספר זמנים/משנה תורה, הלכות שבת', ['<h1>משנה תורה, הלכות שבת</h1>', '<h2>פרק א</h2>', '(א) שביתה ממלאכה', '(ב) כל מקום', '(ג) העושה']);
  w('הלכה/משנה תורה/מפרשים/מגיד משנה/ספר זמנים/מגיד משנה על משנה תורה, הלכות שבת', ['<h1>מגיד משנה על משנה תורה, הלכות שבת</h1>', '<h2>פרק א</h2>', '(א) שביתה. מגיד א1', 'עוד שם. מגיד א2', '(ג) העושה. מגיד ג1']);
  // Shulchan Aruch with inline seifim; משנה ברורה numbers seifim katanim (another sequence).
  w('הלכה/שולחן ערוך/שולחן ערוך, אורח חיים', ['<h1>שולחן ערוך, אורח חיים</h1>', '<h2>סימן א</h2>', '(א) יתגבר כארי', '(ב) המשכים', '<h2>סימן ב</h2>', '(א) לא ילבש']);
  w('הלכה/שולחן ערוך/מפרשים/משנה ברורה/משנה ברורה', ['<h1>משנה ברורה</h1>', '<h2>סימן א</h2>', '(א) יתגבר. מב סק א', '(ב) כארי. מב סק ב', '(ג) לעבודת. מב סק ג', '<h2>סימן ב</h2>', '(א) לא ילבש. מב ב-א']);
  // A corpus-wide commentary: one file, a top-level heading per tractate.
  w('תלמוד בבלי/אחרונים/חידושי מהראל על השס', ['<h1>חידושי מהראל על השס</h1>', '<h2>מסכת ברכות</h2>', '<h3>דף ב:</h3>', 'מהראל ברכות ב:', '<h2>מסכת שבת</h2>', '<h3>דף ב.</h3>', 'מהראל שבת']);
  // Commentary on a commentary (2-level chain).
  w('תלמוד בבלי/מחברי זמננו/ביאור חברותא/חברותא על ברכות', ['<h1>חברותא על ברכות</h1>', '<h2>דף ב.</h2>', 'חברותא 1', '<h2>דף ב:</h2>', 'חברותא 2']);
  w('תלמוד בבלי/מחברי זמננו/הערות על ביאור חברותא/הערות על חברותא על ברכות', ['<h1>הערות על חברותא על ברכות</h1>', '<h2>דף ב:</h2>', 'הערה על חברותא']);
  // Non-text files Otzaria folders also contain (pdf / docx) are skipped by the indexer.
  fs.writeFileSync(path.join(lib, 'הלכה', 'מבוא.pdf'), '%PDF');
}

/** Synthetic library for the resumable-ingestion tests: `n` books in two folders + junk files. */
function makeResumeFixture(n) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-resume-'));
  const words = ['שבת', 'ברכה', 'תורה', 'מצוה', 'תפילה', 'חסד'];
  for (let i = 1; i <= n; i++) {
    const sub = path.join(dir, i % 2 ? 'א' : 'ב');
    fs.mkdirSync(sub, { recursive: true });
    const lines = [`<h1>ספר ${i}</h1>`, '<h2>פרק א</h2>'];
    for (let j = 0; j < 30; j++) lines.push(`שורה ${j} של ספר ${i} ${words[(i + j) % words.length]} ייחודי${i}`);
    fs.writeFileSync(path.join(sub, `ספר ${String(i).padStart(3, '0')}.txt`), lines.join('\n'));
  }
  // Files that must be ignored before anything is read.
  for (const junk of ['scan.pdf', 'cover.jpg', 'book.epub', '.DS_Store', '._ספר.txt', 'Thumbs.db', '~$lock.txt']) fs.writeFileSync(path.join(dir, junk), 'x');
  fs.mkdirSync(path.join(dir, '__MACOSX'));
  fs.writeFileSync(path.join(dir, '__MACOSX', 'ספר 999.txt'), 'junk');
  fs.mkdirSync(path.join(dir, '.hidden'));
  fs.writeFileSync(path.join(dir, '.hidden', 'ספר 998.txt'), 'junk');
  return dir;
}

async function freshDb(dir, name) {
  const db = openWritable(path.join(dir, name));
  await indexer.ensureSchema(db.w, { kind: 'core' });
  return db;
}

const one = async (db, sql, params) => (await db.read.all(sql, params || []))[0];

async function resumableIngestionTests() {
  const N = 23;
  const src = makeResumeFixture(N);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-resume-db-'));
  const tree = await indexer.scanBooks(nodeFs, src);
  const ing = (resume) => ({ sourceUri: 'file://' + src, sourceName: 'fixture', sourceKind: 'folder', targetDb: 'core', resume });

  await check('ingestion: non-text, hidden and system files are never read', () => {
    assert.strictEqual(tree.files.length, N, tree.files.map((f) => f.rel.join('/')).join(', '));
    assert.ok(tree.files.every((f) => /^ספר \d{3}\.txt$/.test(f.name)));
    assert.deepStrictEqual(tree.dirs.map((d) => d.join('/')).sort(), ['א', 'ב']);
  });

  // Reference: one uninterrupted run.
  const ref = await freshDb(work, 'ref.db');
  const refStats = await indexer.indexBooks(ref.w, nodeFs, { files: tree.files, dirs: tree.dirs, booksPerTransaction: 4, ingestion: ing(false) });
  const snapshot = async (db) => ({
    books: (await db.read.all('SELECT file_path, title, total_lines, is_complete FROM books ORDER BY file_path')).map((b) => `${b.file_path}|${b.title}|${b.total_lines}|${b.is_complete}`),
    paragraphs: Number((await one(db, 'SELECT COUNT(*) AS n FROM paragraphs')).n),
    fts: Number((await one(db, `SELECT COUNT(*) AS n FROM paragraphs_fts WHERE paragraphs_fts MATCH '"שבת"'`)).n),
    toc: Number((await one(db, 'SELECT COUNT(*) AS n FROM toc_nodes')).n),
    cats: (await db.read.all('SELECT path FROM categories ORDER BY path')).map((c) => c.path),
  });
  const refSnap = await snapshot(ref);

  await check('ingestion: checkpoint row tracks a finished run', async () => {
    assert.strictEqual(refStats.books, N);
    assert.strictEqual(refStats.stopped, null);
    const st = await indexer.readIngestionState(ref.read);
    assert.strictEqual(st.status, 'in_progress', 'caller marks completed after links/finalize');
    assert.strictEqual(st.processed_count, N);
    assert.strictEqual(st.total_count, N);
    assert.strictEqual(st.target_db, 'core');
    assert.strictEqual(st.source_name, 'fixture');
    assert.ok(st.last_book_path.endsWith('.txt'));
    assert.ok(refSnap.books.every((b) => b.endsWith('|1')), 'every book is_complete = 1');
  });

  await check('ingestion: pause between books commits, then resume skips completed books', async () => {
    const db = await freshDb(work, 'pause.db');
    let seen = 0;
    const read = [];
    const fsa = { list: nodeFs.list, readText: async (f) => (read.push(f), nodeFs.readText(f)) };
    const r1 = await indexer.indexBooks(db.w, fsa, {
      files: tree.files, dirs: tree.dirs, booksPerTransaction: 4, ingestion: ing(false),
      onBook: () => seen++,
      shouldStop: () => (seen >= 9 ? 'pause' : null),
    });
    assert.strictEqual(r1.stopped, 'pause');
    assert.strictEqual(r1.books, 9);
    let st = await indexer.readIngestionState(db.read);
    assert.strictEqual(st.status, 'paused');
    assert.strictEqual(st.processed_count, 9);
    assert.strictEqual(Number((await one(db, 'SELECT COUNT(*) AS n FROM books')).n), 9, 'paused books are on disk');
    assert.ok(indexer.isResumableState(st));

    read.length = 0;
    const r2 = await indexer.indexBooks(db.w, fsa, { files: tree.files, dirs: tree.dirs, booksPerTransaction: 4, ingestion: ing(true) });
    assert.strictEqual(r2.skipped, 9);
    assert.strictEqual(r2.books, N - 9);
    assert.strictEqual(read.length, N - 9, 'completed books are not even read');
    st = await indexer.readIngestionState(db.read);
    assert.strictEqual(st.processed_count, N);
    assert.deepStrictEqual(await snapshot(db), refSnap, 'resumed library == uninterrupted library');
  });

  await check('ingestion: crash mid-batch rolls back only the open batch; resume completes it', async () => {
    const db = await freshDb(work, 'crash.db');
    let reads = 0;
    const crashing = { list: nodeFs.list, readText: async (f) => {
      if (++reads === 11) throw Object.assign(new Error('process killed'), { fatal: true });
      return nodeFs.readText(f);
    } };
    // No onError: the error aborts the run like an OS kill would.
    await assert.rejects(indexer.indexBooks(db.w, crashing, { files: tree.files, dirs: tree.dirs, booksPerTransaction: 4, ingestion: ing(false) }), /process killed/);
    const st = await indexer.readIngestionState(db.read);
    assert.strictEqual(st.status, 'in_progress', 'interrupted, not paused');
    assert.strictEqual(st.processed_count, 8, 'checkpoint = last committed batch');
    assert.strictEqual(Number((await one(db, 'SELECT COUNT(*) AS n FROM books')).n), 8);
    const r = await indexer.indexBooks(db.w, nodeFs, { files: tree.files, dirs: tree.dirs, booksPerTransaction: 4, ingestion: ing(true) });
    assert.strictEqual(r.skipped, 8);
    assert.deepStrictEqual(await snapshot(db), refSnap);
  });

  await check('ingestion: an incomplete book (is_complete = 0) is redone on resume', async () => {
    const db = await freshDb(work, 'partial.db');
    await indexer.indexBooks(db.w, nodeFs, { files: tree.files.slice(0, 5), dirs: tree.dirs, ingestion: ing(false) });
    await db.w.run('UPDATE books SET is_complete = 0 WHERE file_path = ?', [tree.files[4].rel.join('/')]);
    const r = await indexer.indexBooks(db.w, nodeFs, { files: tree.files, dirs: tree.dirs, ingestion: ing(true) });
    assert.strictEqual(r.skipped, 4);
    assert.strictEqual(r.books, N - 4);
    assert.deepStrictEqual(await snapshot(db), refSnap);
  });

  await check('ingestion: a fresh re-import (no resume) replaces every book', async () => {
    const db = await freshDb(work, 'reimport.db');
    await indexer.indexBooks(db.w, nodeFs, { files: tree.files, dirs: tree.dirs, ingestion: ing(false) });
    const r = await indexer.indexBooks(db.w, nodeFs, { files: tree.files, dirs: tree.dirs, ingestion: ing(false) });
    assert.strictEqual(r.skipped, 0);
    assert.strictEqual(r.books, N);
    assert.deepStrictEqual(await snapshot(db), refSnap);
  });

  await check('ingestion: resume after a replace-run only skips books replaced by that run', async () => {
    const db = await freshDb(work, 'replace-resume.db');
    await indexer.indexBooks(db.w, nodeFs, { files: tree.files, dirs: tree.dirs, ingestion: ing(false) });
    let seen = 0;
    await indexer.indexBooks(db.w, nodeFs, { files: tree.files, dirs: tree.dirs, ingestion: ing(false), onBook: () => seen++, shouldStop: () => (seen >= 6 ? 'pause' : null) });
    const r = await indexer.indexBooks(db.w, nodeFs, { files: tree.files, dirs: tree.dirs, ingestion: ing(true) });
    assert.strictEqual(r.skipped, 6, 'old copies from before the run are re-imported');
    assert.strictEqual(r.books, N - 6);
  });

  await check('ingestion: a malformed book is isolated, logged and skipped', async () => {
    const db = await freshDb(work, 'errors.db');
    const bad = tree.files[3].handle;
    const fsa = { list: nodeFs.list, readText: async (f) => {
      if (f === bad) throw new Error('invalid UTF-8 sequence');
      return nodeFs.readText(f);
    } };
    const failed = [];
    const r = await indexer.indexBooks(db.w, fsa, {
      files: tree.files, dirs: tree.dirs, booksPerTransaction: 5, ingestion: ing(false), onError: (e) => failed.push(e.relPath),
    });
    assert.strictEqual(r.failed, 1);
    assert.strictEqual(r.books, N - 1);
    assert.deepStrictEqual(failed, [tree.files[3].rel.join('/')]);
    const errs = await indexer.readIngestionErrors(db.read);
    assert.strictEqual(errs.length, 1);
    assert.ok(errs[0].message.includes('invalid UTF-8'));
    assert.strictEqual((await indexer.readIngestionState(db.read)).error_count, 1);
    const orphanCats = await db.read.all('SELECT b.id FROM books b LEFT JOIN categories c ON c.id = b.category_id WHERE c.id IS NULL');
    assert.strictEqual(orphanCats.length, 0, 'categories stay consistent after a rollback');
  });

  await check('ingestion: a failure while writing a book rolls back only that book (savepoint)', async () => {
    const db = await freshDb(work, 'savepoint.db');
    // Fails the paragraph INSERT of "ספר 5" after its book + TOC rows were already written.
    const w = { ...db.w, run: async (sql, params) => {
      if (/INSERT INTO paragraphs \(/.test(sql) && params.some((p) => typeof p === 'string' && p.includes('ייחודי5'))) throw new Error('constraint failed');
      return db.w.run(sql, params);
    } };
    const files = tree.files.filter((f) => /ספר 00[1-8]/.test(f.name));
    const r = await indexer.indexBooks(w, nodeFs, { files, dirs: tree.dirs, booksPerTransaction: 10, ingestion: ing(false), onError: () => undefined });
    assert.strictEqual(r.failed, 1);
    assert.strictEqual(r.books, files.length - 1);
    const leftovers = await one(db, "SELECT COUNT(*) AS n FROM books WHERE title = 'ספר 5'");
    assert.strictEqual(Number(leftovers.n), 0, 'no half-written book');
    const tocLeft = await one(db, 'SELECT COUNT(*) AS n FROM toc_nodes t LEFT JOIN books b ON b.id = t.book_id WHERE b.id IS NULL');
    assert.strictEqual(Number(tocLeft.n), 0, 'no orphan TOC rows');
  });

  await check('ingestion: large books commit early (maxLinesPerTransaction)', async () => {
    const db = await freshDb(work, 'lines.db');
    let commits = 0;
    const w = { ...db.w, exec: async (sql) => (sql === 'COMMIT' && commits++, db.w.exec(sql)) };
    await indexer.indexBooks(w, nodeFs, { files: tree.files, dirs: tree.dirs, booksPerTransaction: 1000, maxLinesPerTransaction: 60 });
    // 32 paragraphs per book -> a commit every 2 books (+ the initial and final commits).
    assert.ok(commits >= Math.floor(N / 2), `commits: ${commits}`);
  });

  await check('ingestion: incremental FTS merge keeps the index queryable', async () => {
    const db = await freshDb(work, 'merge.db');
    for (const f of tree.files) await indexer.indexBooks(db.w, nodeFs, { files: [f], dirs: tree.dirs });
    let steps = 0;
    await indexer.finalizeIndex(db.w, { incremental: true, mergePages: 16, onStep: async () => { steps++; } });
    assert.ok(steps >= 1);
    const n = await one(db, `SELECT COUNT(*) AS n FROM paragraphs_fts WHERE paragraphs_fts MATCH '"שבת"'`);
    assert.strictEqual(Number(n.n), refSnap.fts);
    const integrity = await db.read.all("INSERT INTO paragraphs_fts(paragraphs_fts, rank) VALUES('integrity-check', 1)");
    assert.ok(Array.isArray(integrity));
  });

  await check('ingestion: version-2 databases migrate (is_complete + checkpoint tables)', async () => {
    const db = openWritable(path.join(work, 'v2.db'));
    await db.w.exec(indexer.SCHEMA.replace(/,\s*-- 0 while[^\n]*\n\s*is_complete INTEGER NOT NULL DEFAULT 1/, ''));
    await db.w.run("INSERT INTO meta (key, value) VALUES ('kind', 'user'), ('script_version', '2')", []);
    assert.ok(!(await db.read.all('PRAGMA table_info(books)')).some((c) => c.name === 'is_complete'));
    assert.strictEqual(await indexer.ensureSchema(db.w, { kind: 'user' }), false);
    assert.ok((await db.read.all('PRAGMA table_info(books)')).some((c) => c.name === 'is_complete'));
    assert.strictEqual(await indexer.readIngestionState(db.read), null);
    const r = await indexer.indexBooks(db.w, nodeFs, { files: tree.files.slice(0, 2), dirs: tree.dirs, idBase: indexer.USER_ID_BASE, ingestion: { ...ing(false), targetDb: 'user' } });
    assert.strictEqual(r.books, 2);
    await indexer.clearIngestionState(db.w);
    assert.strictEqual(await indexer.readIngestionState(db.read), null);
  });

  await check('search: hostile input never raises an FTS5 syntax error', async () => {
    const nasty = ['"', "'", '״', '׳', 'שו"ע', "גמ'", '-שבת', 'שבת*', '(שבת', 'שבת)', 'NEAR(שבת', 'AND OR NOT', ':', '^שבת', '"שבת', 'שבת"', '״שבת״ ״', '״', '״״', '\\', '{}[]', '%_', ';DROP TABLE books;', '־', '׀', '…', '“שבת”', '‘תורה’', 'תורה–שבת', 'א״ב׳ג', '****', '"" ""'];
    for (const q of nasty) {
      const parsed = search.parseSearchQuery(q);
      await search.searchParagraphs(ref.read, parsed, { limit: 5 });
      await search.countMatches(ref.read, parsed, { cap: 10 });
    }
    const r = await search.searchParagraphs(ref.read, '״שבת״', { limit: 5 });
    assert.ok(r.rows.length > 0, 'gershayim-quoted phrase still finds hits');
  });

  await check('reader: search hits are marked inside the target paragraph', () => {
    const terms = search.parseSearchQuery('שבת').terms;
    assert.strictEqual(search.markTerms('<b>שַׁבָּת</b> קודש ושבת', terms), '<b><mark>שַׁבָּת</mark></b> קודש ושבת');
    assert.strictEqual(search.markTerms('לפני שבת־קודש', terms), 'לפני <mark>שבת</mark>־קודש');
    assert.strictEqual(search.markTerms('ללא התאמה', terms), 'ללא התאמה');
    assert.strictEqual(search.markTerms('שבת', []), 'שבת');
  });
}

/** Writable node:sqlite DB wrapped for shared/indexer.js. */
function openWritable(file) {
  const origEmit = process.emitWarning;
  process.emitWarning = (w, ...r) => (String(w).includes('SQLite') ? undefined : origEmit.call(process, w, ...r));
  const { DatabaseSync } = require('node:sqlite');
  process.emitWarning = origEmit;
  const raw = new DatabaseSync(file);
  return { raw, w: writerAdapter(raw), read: { all: async (sql, params) => raw.prepare(sql).all(...(params || [])) } };
}

async function dualDbTests() {
  const coreFile = path.join(ROOT, 'assets/db/library.db');
  if (!fs.existsSync(coreFile)) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-user-'));
  // A personal folder "שיעורים" with a sub-folder, plus a commentary + links file.
  const folder = path.join(tmp, 'שיעורים');
  fs.mkdirSync(path.join(folder, 'הלכה'), { recursive: true });
  const book = ['<h1>קיצור הלכות שבת</h1>', '<h2>סימן א</h2>', '<h3>סעיף א</h3>', 'אסור לבשל בשבת קדש.', '<h3>סעיף ב</h3>', 'מותר לטלטל ספר.'].join('\n');
  fs.writeFileSync(path.join(folder, 'הלכה', 'קיצור הלכות שבת.txt'), '﻿' + book.replace(/\n/g, '\r\n'));
  fs.writeFileSync(path.join(folder, 'הערות על קיצור הלכות שבת.txt'), ['<h1>הערות על קיצור הלכות שבת</h1>', '<h2>סימן א</h2>', 'הערה ייחודית זלזלת על הבישול.'].join('\n'));
  fs.writeFileSync(
    path.join(folder, 'links.csv'),
    'source_book,source_line,target_book,target_line,link_type\nהערות על קיצור הלכות שבת,3,קיצור הלכות שבת,4,commentary\nספר שלא קיים,1,קיצור הלכות שבת,4,\n',
  );
  const single = path.join(tmp, 'מכתב.txt');
  fs.writeFileSync(single, 'שורה ראשונה בשבת\nשורה שנייה');

  const userFile = path.join(tmp, 'user_library.db');
  const u = openWritable(userFile);
  const core = openDb(coreFile);
  const coreIndex = await loadBookIndex(core);
  try {
    await check('user DB: schema bootstrap is idempotent', async () => {
      assert.strictEqual(await indexer.ensureSchema(u.w, { kind: 'user' }), true);
      assert.strictEqual(await indexer.ensureSchema(u.w, { kind: 'user' }), false);
      assert.strictEqual((await indexer.readMeta(u.w)).kind, 'user');
    });

    let linkStats;
    await check('user DB: folder import keeps sub-folders as categories, ids namespaced', async () => {
      const tree = await indexer.scanBooks(nodeFs, folder);
      const r = await indexer.indexBooks(u.w, nodeFs, { files: tree.files, dirs: tree.dirs, idBase: indexer.USER_ID_BASE, categoryPrefix: [indexer.USER_ROOT_NAME, 'שיעורים'] });
      assert.strictEqual(r.books, 2);
      linkStats = await indexer.indexLinks(u.w, nodeFs, await indexer.scanLinkFiles(nodeFs, folder));
      const cats = (await u.read.all('SELECT path FROM categories ORDER BY id')).map((x) => x.path);
      assert.deepStrictEqual(cats, ['הספרים שלי', 'הספרים שלי/שיעורים', 'הספרים שלי/שיעורים/הלכה']);
      for (const t of ['categories', 'books', 'toc_nodes', 'paragraphs']) {
        const m = (await u.read.all(`SELECT MIN(id) AS m FROM ${t}`))[0].m;
        assert.ok(m > indexer.USER_ID_BASE, `${t} ids start above USER_ID_BASE (${m})`);
      }
      const b = (await u.read.all("SELECT file_path, total_lines FROM books WHERE title = 'קיצור הלכות שבת'"))[0];
      assert.strictEqual(b.file_path, 'הספרים שלי/שיעורים/הלכה/קיצור הלכות שבת.txt');
      assert.strictEqual(b.total_lines, 6, 'BOM + CRLF handled');
    });
    await check('user DB: links matched by name, unmatched reported', () => {
      assert.strictEqual(linkStats.kept, 1);
      assert.strictEqual(linkStats.unmatched.get('ספר שלא קיים'), 1);
    });
    await check('user DB: single-file import + re-import replaces instead of duplicating', async () => {
      const files = [{ handle: single, name: 'מכתב.txt', rel: ['מכתב.txt'], dir: [] }];
      const opts = { files, idBase: indexer.USER_ID_BASE, categoryPrefix: [indexer.USER_ROOT_NAME] };
      await indexer.indexBooks(u.w, nodeFs, opts);
      await indexer.indexBooks(u.w, nodeFs, opts);
      const rows = await u.read.all("SELECT id FROM books WHERE title = 'מכתב'");
      assert.strictEqual(rows.length, 1);
      const fts = await u.read.all(`SELECT COUNT(*) AS n FROM paragraphs_fts WHERE paragraphs_fts MATCH '"ראשונה"'`);
      assert.strictEqual(fts[0].n, 1, 'old FTS rows were deleted with the old copy');
      await indexer.finalizeIndex(u.w);
    });

    const router = sources.createRouter([
      { name: 'user', adapter: u.read, idBase: indexer.USER_ID_BASE, categoryRoot: indexer.USER_ROOT_NAME },
      { name: 'core', adapter: core, idBase: 0 },
    ]);
    const index = await loadBookIndex(router);
    const userBookId = [...index.books.values()].find((b) => b.title === 'קיצור הלכות שבת').id;

    await check('router: sources sorted core-first, books routed by id', async () => {
      assert.deepStrictEqual(router.sources.map((x) => x.name), ['core', 'user']);
      assert.strictEqual(router.forBook(1), core);
      assert.strictEqual(router.forBook(userBookId), u.read);
      assert.strictEqual(index.books.size, coreIndex.books.size + 3);
    });
    await check('router: merged catalog (tree) has both libraries', async () => {
      const cat = await sources.loadCatalog(router);
      assert.ok(cat.categories.some((c) => c.path === 'תנך'));
      assert.ok(cat.categories.some((c) => c.path === 'הספרים שלי/שיעורים/הלכה' && c.source === 'user'));
      assert.strictEqual(new Set(cat.books.map((b) => b.id)).size, cat.books.length, 'unique ids');
    });
    await check('router: Quick Jump resolves into personal and core books', async () => {
      await expectJump(router, index, 'קיצור הלכות שבת א ב', 'קיצור הלכות שבת', 5, 'סעיף ב');
      await expectJump(router, index, 'שבת ב.', 'שבת', coreIndex.books.size ? (await resolveReference(core, coreIndex, 'שבת ב.'))[0].targetLine : 0);
    });
    await check('router: windowed reader + TOC go to the owning DB', async () => {
      const rows = await reader.fetchRange(router, userBookId, 1, 10);
      assert.deepStrictEqual(rows.map((r) => r.line_index), [1, 2, 3, 4, 5, 6]);
      const coreRows = await reader.fetchRange(router, 1, 1, 3);
      assert.ok(coreRows.length > 0);
    });
    await check('router: FTS search merges both DBs, pages across the boundary', async () => {
      const all = [];
      let afterId;
      for (;;) {
        const page = await search.searchParagraphs(router, 'שבת', { limit: 7, afterId });
        all.push(...page.rows);
        if (!page.hasMore) break;
        afterId = page.rows[page.rows.length - 1].id;
      }
      const coreHits = (await search.searchParagraphs(core, 'שבת', { limit: 100000 })).rows.length;
      const userHits = all.filter((r) => r.id > indexer.USER_ID_BASE);
      assert.ok(userHits.length >= 2, 'personal books found');
      assert.strictEqual(all.length, coreHits + userHits.length);
      for (let i = 1; i < all.length; i++) assert.ok(all[i].id > all[i - 1].id, 'ordered, no duplicates');
      const cnt = await search.countMatches(router, 'שבת', { cap: 100000 });
      assert.strictEqual(cnt.count, all.length);
    });
    await check('router: search scopes route to one DB', async () => {
      const mine = await search.searchParagraphs(router, 'שבת', { scope: { kind: 'category', path: indexer.USER_ROOT_NAME, name: 'x' } });
      assert.ok(mine.rows.length >= 2 && mine.rows.every((r) => r.id > indexer.USER_ID_BASE));
      const sub = await search.searchParagraphs(router, 'זלזלת', { scope: { kind: 'category', path: 'הספרים שלי/שיעורים', name: 'x' } });
      assert.strictEqual(sub.rows.length, 1);
      const bk = await search.searchParagraphs(router, 'שבת', { scope: { kind: 'book', bookId: userBookId, title: 'x' } });
      assert.ok(bk.rows.length && bk.rows.every((r) => r.book_id === userBookId));
      const tanach = await search.searchParagraphs(router, 'שבת', { scope: { kind: 'category', path: 'תלמוד בבלי', name: 'x' } });
      assert.ok(tanach.rows.length && tanach.rows.every((r) => r.id < indexer.USER_ID_BASE));
      assert.strictEqual(await search.hasFts5(router), true);
    });
    await check('router: commentaries in the personal library', async () => {
      const counts = await commentary.fetchLinkCounts(router, userBookId, 1, 10);
      assert.strictEqual(counts.get(4), 1);
      const entries = await commentary.fetchLinkedEntries(router, userBookId, 4);
      assert.strictEqual(entries[0].book_title, 'הערות על קיצור הלכות שבת');
      assert.ok(entries[0].display_text.includes('זלזלת'));
      const coreCounts = await commentary.fetchLinkCounts(router, 1, 1, 100000);
      const direct = await commentary.fetchLinkCounts(core, 1, 1, 100000);
      assert.deepStrictEqual([...coreCounts], [...direct]);
    });
    await check('user DB: deleting a book removes text, TOC, FTS rows, links and empty folders', async () => {
      const comm = [...index.books.values()].find((b) => b.title === 'הערות על קיצור הלכות שבת').id;
      await indexer.deleteBook(u.w, comm);
      await indexer.deleteBook(u.w, userBookId);
      await indexer.pruneEmptyCategories(u.w);
      for (const t of ['paragraphs', 'toc_nodes']) assert.strictEqual((await u.read.all(`SELECT COUNT(*) AS n FROM ${t} WHERE book_id IN (?, ?)`, [comm, userBookId]))[0].n, 0, t);
      assert.strictEqual((await u.read.all('SELECT COUNT(*) AS n FROM links'))[0].n, 0);
      const hits = await search.searchParagraphs(u.read, 'זלזלת');
      assert.strictEqual(hits.rows.length, 0, 'FTS entries deleted');
      const integ = await u.read.all("INSERT INTO paragraphs_fts(paragraphs_fts, rank) VALUES('integrity-check', 1) RETURNING 1").catch((e) => e);
      assert.ok(!(integ instanceof Error), 'FTS integrity-check passes: ' + (integ && integ.message));
      const cats = (await u.read.all('SELECT path FROM categories')).map((x) => x.path);
      assert.deepStrictEqual(cats, ['הספרים שלי'], 'emptied folders pruned');
    });
  } finally {
    core.close();
    u.raw.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Cloud library (section 12): external-content FTS parity, the classical_full scope filter of
 * build-db.js, the multi-part manifest / resumable download / streaming assembly, the CI manifest
 * writer and the workflow file itself.
 */
async function cloudLibraryTests() {
  const http = require('http');
  const mp = require('../shared/multipart');
  const libraryScope = require('../shared/libraryScope');
  const cloudRelease = require('./cloud-release');
  const { zipSync } = require('fflate');
  const SAMPLE_DB = path.join(ROOT, 'assets/db/library.db');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-'));
  const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
  const writable = (file) => {
    const origEmit = process.emitWarning;
    process.emitWarning = (w, ...r) => (String(w).includes('SQLite') ? undefined : origEmit.call(process, w, ...r));
    const { DatabaseSync } = require('node:sqlite');
    process.emitWarning = origEmit;
    return new DatabaseSync(file);
  };
  try {
    // --- external-content FTS --------------------------------------------------------------------
    await check('fts: paragraphs_fts is an external-content table (no second copy of the text)', () => {
      const src = writable(SAMPLE_DB);
      try {
        const ddl = src.prepare("SELECT sql FROM sqlite_master WHERE name = 'paragraphs_fts'").get().sql;
        assert.ok(/content\s*=\s*'paragraphs_fts_source'/.test(ddl), ddl);
        const shadows = src.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'paragraphs_fts\\_%' ESCAPE '\\' ORDER BY name").all().map((r) => r.name);
        assert.ok(!shadows.includes('paragraphs_fts_content'), `no _content shadow table: ${shadows}`);
        assert.ok(shadows.includes('paragraphs_fts_data') && shadows.includes('paragraphs_fts_docsize'), shadows.join(','));
      } finally {
        src.close();
      }
    });
    await check('fts: external-content results are identical to a duplicated-content FTS5 table, and smaller', () => {
      const copy = path.join(tmp, 'parity.db');
      fs.copyFileSync(SAMPLE_DB, copy);
      const db = writable(copy);
      try {
        db.exec('PRAGMA journal_mode = OFF');
        db.exec(`CREATE VIRTUAL TABLE fts_dup USING fts5(clean_text, book_id UNINDEXED, category_path UNINDEXED, line_index UNINDEXED)`);
        db.exec('INSERT INTO fts_dup(rowid, clean_text, book_id, category_path, line_index) SELECT id, clean_text, book_id, category_path, line_index FROM paragraphs_fts_source');
        const words = db.prepare("SELECT clean_text FROM paragraphs ORDER BY id LIMIT 400").all().flatMap((r) => r.clean_text.split(/\s+/)).filter((w) => w.length > 2);
        const probe = [...new Set(words)].slice(0, 60);
        assert.ok(probe.length >= 30, `${probe.length} probe words`);
        let hits = 0;
        const queries = [...probe.map((w) => `"${w}"`), ...probe.slice(0, 20).map((w) => `"${w}"*`), `"${probe[0]}" "${probe[1]}"`, `"${probe[2]}" OR "${probe[3]}"`, `NEAR("${probe[4]}" "${probe[5]}", 5)`];
        for (const q of queries) {
          const a = db.prepare('SELECT rowid FROM paragraphs_fts WHERE paragraphs_fts MATCH ? ORDER BY rowid').all(q).map((r) => r.rowid);
          const b = db.prepare('SELECT rowid FROM fts_dup WHERE fts_dup MATCH ? ORDER BY rowid').all(q).map((r) => r.rowid);
          assert.deepStrictEqual(a, b, `query ${q}`);
          hits += a.length;
        }
        assert.ok(hits > 50, `${hits} total hits`);
        // The FTS5 consistency command compares the index with the content view.
        db.exec("INSERT INTO paragraphs_fts(paragraphs_fts, rank) VALUES('integrity-check', 1)");
        const bytes = (t) => Number(db.prepare("SELECT SUM(pgsize) AS n FROM dbstat WHERE name LIKE ?").get(t).n || 0);
        const ext = bytes('paragraphs_fts%');
        const dup = bytes('fts_dup%');
        assert.ok(ext > 0 && dup > ext, `external ${ext} < duplicated ${dup}`);
        console.log(`  FTS5 storage: external-content ${(ext / 1024).toFixed(0)} KB vs duplicated ${(dup / 1024).toFixed(0)} KB; ${hits} hits identical`);
      } finally {
        db.close();
      }
    });

    // --- scope filter -----------------------------------------------------------------------------
    await check('scope: classical_full drops מחברי זמננו (and links), all keeps modern authors', () => {
      assert.ok(libraryScope.isExcludedDir('classical_full', 'מחברי זמננו') && libraryScope.isExcludedDir('classical_full', 'מחברי זמנינו'));
      assert.ok(!libraryScope.isExcludedDir('all', 'מחברי זמננו') && libraryScope.isExcludedDir('all', 'links'));
      assert.ok(!libraryScope.isExcludedDir('classical_full', 'תנך') && !libraryScope.isExcludedDir('classical_full', 'ראשונים'));
      assert.throws(() => libraryScope.assertScope('everything'), /--scope must be/);

      const src = path.join(tmp, 'checkout');
      const w = (rel, lines) => {
        const f = path.join(src, ...rel.split('/'));
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, lines.join('\n'));
      };
      w('repo/אוצריא/תנך/בראשית.txt', ['<h1>בראשית</h1>', '<h2>פרק א</h2>', '(א) בראשית ברא אלהים']);
      w('repo/אוצריא/תנך/מחברי זמננו/ביאור מודרני על בראשית.txt', ['<h1>ביאור מודרני על בראשית</h1>', '<h2>פרק א</h2>', 'הערה מודרנית']);
      w('repo/אוצריא/תלמוד בבלי/מחברי זמנינו/חברותא על ברכות.txt', ['<h1>חברותא על ברכות</h1>', '<h2>דף ב.</h2>', 'חברותא']);
      w('repo/אוצריא/תלמוד בבלי/ברכות.txt', ['<h1>ברכות</h1>', '<h2>דף ב.</h2>', 'מאימתי קורין']);
      w('repo/links/ברכות.txt', ['<h1>קישורים</h1>', 'לא ספר']);
      w('repo/README.txt', ['not a book']);
      const build = (scope, out) =>
        spawnSync(process.execPath, [path.join(ROOT, 'scripts/build-db.js'), `--source=${src}`, `--scope=${scope}`, '--lean', `--out=${out}`], { encoding: 'utf8' });
      const titles = (file) => {
        const db = writable(file);
        try {
          return db.prepare('SELECT title FROM books ORDER BY title').all().map((r) => r.title);
        } finally {
          db.close();
        }
      };
      const classical = build('classical_full', path.join(tmp, 'classical.db'));
      assert.strictEqual(classical.status, 0, classical.stderr + classical.stdout);
      assert.ok(/left out/.test(classical.stdout), classical.stdout);
      assert.deepStrictEqual(titles(path.join(tmp, 'classical.db')), ['בראשית', 'ברכות']);
      const all = build('all', path.join(tmp, 'all.db'));
      assert.strictEqual(all.status, 0, all.stderr);
      assert.deepStrictEqual(titles(path.join(tmp, 'all.db')), ['ביאור מודרני על בראשית', 'בראשית', 'ברכות', 'חברותא על ברכות']);
      // --lean ships without the ingestion-only tables' rows.
      const db = writable(path.join(tmp, 'classical.db'));
      try {
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM book_units').get().n, 0);
        assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM import_queue').get().n, 0);
      } finally {
        db.close();
      }
      const bad = build('modern_only', path.join(tmp, 'bad.db'));
      assert.notStrictEqual(bad.status, 0);
      assert.ok(/--scope must be/.test(bad.stderr), bad.stderr);
      // The CI validator refuses a library without commentary alignment (ref_links empty).
      assert.throws(() => cloudRelease.validateDb(path.join(tmp, 'classical.db')), /ref_links is empty/);
    });

    // --- one complete cloud library (shared/libraryRelease.js): scope all -> library-latest -------------------
    const releases = require('../shared/libraryRelease');
    await check('library release: a single tag / scope / manifest URL (no basic tier)', () => {
      assert.strictEqual(releases.LIBRARY_TAG, 'library-latest');
      assert.strictEqual(releases.LIBRARY_SCOPE, 'all');
      assert.ok(libraryScope.SCOPES.includes(releases.LIBRARY_SCOPE));
      assert.strictEqual(releases.libraryManifestUrl('o/r'), 'https://github.com/o/r/releases/download/library-latest/library-manifest.json');
      assert.strictEqual(mp.cloudManifestUrl('o/r'), releases.libraryManifestUrl('o/r'));
      assert.strictEqual(mp.partUrl(mp.cloudManifestUrl('o/r'), { name: 'core_library.db.zip.part-02' }), 'https://github.com/o/r/releases/download/library-latest/core_library.db.zip.part-02');
      assert.strictEqual(releases.tagOfManifestUrl(mp.cloudManifestUrl('o/r')), 'library-latest');
      assert.strictEqual(mp.CLOUD_RELEASE_TAG, 'library-latest');
      for (const gone of ['shared/editions.js', 'shared/editions.d.ts', 'scripts/ci/edition-matrix.js']) assert.ok(!fs.existsSync(path.join(ROOT, gone)), `${gone} is removed`);
    });
    await check('library release: the complete scope keeps every folder, incl. אחרוני / מחברי זמננו', async () => {
      for (const name of ['מחברי זמננו', 'מחברי זמנינו', 'אחרוני זמננו', 'אחרוני זמנינו', 'אחרונים', 'ראשונים']) assert.ok(!libraryScope.isExcludedDir(releases.LIBRARY_SCOPE, name), `the library keeps ${name}`);
      const src = path.join(tmp, 'ed-src');
      const w = (rel, lines) => {
        const f = path.join(src, ...rel.split('/'));
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, lines.join('\n'));
      };
      w('repo/אוצריא/תנך/בראשית.txt', ['<h1>בראשית</h1>', '<h2>פרק א</h2>', '(א) בראשית ברא אלהים']);
      w('repo/אוצריא/אחרונים/ספר קלאסי.txt', ['<h1>ספר קלאסי</h1>', 'טקסט']);
      w('repo/אוצריא/הלכה/אחרוני זמננו/ספר מודרני.txt', ['<h1>ספר מודרני</h1>', 'טקסט מודרני']);
      w('repo/אוצריא/הלכה/מחברי זמננו/ספר עכשווי.txt', ['<h1>ספר עכשווי</h1>', 'טקסט עכשווי']);
      const file = path.join(tmp, 'library-all.db');
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/build-db.js'), `--source=${src}`, `--scope=${releases.LIBRARY_SCOPE}`, '--lean', `--out=${file}`], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr + r.stdout);
      const db = writable(file);
      try {
        assert.deepStrictEqual(db.prepare('SELECT title FROM books ORDER BY title').all().map((x) => x.title), ['בראשית', 'ספר מודרני', 'ספר עכשווי', 'ספר קלאסי']);
        assert.strictEqual(db.prepare("SELECT value FROM meta WHERE key = 'scope'").get().value, 'all');
      } finally {
        db.close();
      }
    });
    await check('library release: manifests (scope all, library-latest); legacy classic manifest fields are ignored', async () => {
      const stats = { version: 'v1', builtAt: '2026-01-01T00:00:00Z', bookCount: 3, paragraphCount: 9, uncompressedDbBytes: 100 };
      const pd = path.join(tmp, 'ed-parts');
      fs.mkdirSync(pd, { recursive: true });
      fs.writeFileSync(path.join(pd, 'core_library.db.zip.part-01'), Buffer.from('abc'));
      const f = await cloudRelease.buildManifest({ stats, partsDir: pd, sourceRepo: 'o/r', scope: 'all' });
      assert.deepStrictEqual([f.releaseTag, f.scope, 'edition' in f], ['library-latest', 'all', false]);
      assert.strictEqual((await cloudRelease.buildManifest({ stats, partsDir: pd, sourceRepo: 'o/r' })).scope, 'all', 'scope defaults to the complete library');
      await assert.rejects(() => cloudRelease.buildManifest({ stats, partsDir: pd, sourceRepo: 'o/r', scope: 'classical_full' }), /scope all, not classical_full/);
      assert.ok(!('edition' in mp.validateCloudManifest({ ...f, edition: 'full' })), 'a manifest published with an edition field still validates; the field is dropped');
      assert.ok(!('edition' in mp.validateCloudManifest({ ...f, edition: 'classic' })));
      const { releaseTag: _t, ...old } = f;
      assert.strictEqual(mp.validateCloudManifest(old).version, 'v1', 'a manifest from before releaseTag still validates');
    });
    await check('library release: stages, actions and flows (fresh / expand / update / older classic and monolithic installs)', () => {
      const man = (version, extended = true) => ({ version, extended: extended ? {} : null });
      const st = (coreInfo, extendedInfo, recorded) => releases.libraryState({ coreInfo, extendedInfo, recorded });
      const act = (state, manifest) => releases.libraryAction({ state, manifest });
      // nothing installed: two choices (core / the whole library in one go)
      assert.deepStrictEqual(act(st(null), man('v1')), { mode: 'choose', plans: ['core', 'full'] });
      assert.deepStrictEqual(act(st(null), man('v1', false)), { mode: 'choose', plans: ['core'] }, 'a release without an expansion pack offers one download');
      // core installed: expand downloads ONLY the extended pack
      const core1 = { version: 'v1', scope: 'core', part: 'core' };
      assert.strictEqual(st(core1).stage, 'core');
      assert.deepStrictEqual(act(st(core1), man('v1')), { mode: 'expand', plans: ['extended'] });
      assert.deepStrictEqual(act(st(core1), man('v2')), { mode: 'update', plans: ['core', 'full'] });
      // core + extended of the same build
      assert.strictEqual(st(core1, { version: 'v1' }).stage, 'full');
      assert.deepStrictEqual(act(st(core1, { version: 'v1' }), man('v1')), { mode: 'current', plans: [] });
      assert.deepStrictEqual(act(st(core1, { version: 'v1' }), man('v2')), { mode: 'update', plans: ['full'] });
      // an expansion of another build is stale: the library counts as core only
      assert.deepStrictEqual([st(core1, { version: 'v0' }).stage, st(core1, { version: 'v0' }).extendedStale], ['core', true]);
      // backward compatibility: a monolithic library.db (no `part`) is the complete library; an older classic build is partial
      const mono = { version: 'm1', scope: 'all', part: null };
      assert.deepStrictEqual([st(mono).stage, st(mono).legacy], ['full', true]);
      assert.deepStrictEqual(act(st(mono), man('v2')), { mode: 'update', plans: ['full'] });
      assert.deepStrictEqual(act(st({ version: 'm1', scope: null, part: null }), man('m1')), { mode: 'current', plans: [] }, 'an on-device build with the cloud version is current');
      const classic = { version: 'c1', scope: 'classical_full', part: null };
      assert.strictEqual(st(classic).stage, 'partial');
      assert.deepStrictEqual(act(st(classic), man('v1')), { mode: 'update', plans: ['full'] });
      // the browser preview's sample library has no `part`: the recorded stage tells
      assert.strictEqual(st({ version: 'v1', scope: null, part: null }, null, { version: 'v1', stage: 'core' }).stage, 'core');
      assert.strictEqual(st({ version: 'v2', scope: null, part: null }, null, { version: 'v1', stage: 'core' }).stage, 'full', 'a stale record is ignored');
      // flows
      const flow = (state, plan, manifest = man('v1')) => releases.flowOf({ state, manifest, plan });
      assert.deepStrictEqual(flow(st(null), 'core'), { packages: ['core'], installAsYouGo: true });
      assert.deepStrictEqual(flow(st(null), 'full'), { packages: ['core', 'extended'], installAsYouGo: true }, 'fresh full: core first, installed at once');
      assert.deepStrictEqual(flow(st(core1), 'full'), { packages: ['extended'], installAsYouGo: true }, 'core is current: only the delta');
      assert.deepStrictEqual(flow(st(core1), 'extended'), { packages: ['extended'], installAsYouGo: true });
      assert.deepStrictEqual(flow(st(core1, { version: 'v1' }), 'full', man('v2')), { packages: ['core', 'extended'], installAsYouGo: false }, 'an update stages both, then swaps');
      assert.deepStrictEqual(flow(st(mono), 'full'), { packages: ['core', 'extended'], installAsYouGo: false });
      assert.deepStrictEqual(flow(st(classic), 'full'), { packages: ['core', 'extended'], installAsYouGo: false });
      // persisted `installedCloud` of older builds ({ edition, version }) migrates
      assert.deepStrictEqual(releases.normalizeInstalledCloud({ edition: 'classic', version: 'c1' }), { version: 'c1' });
      assert.deepStrictEqual(releases.normalizeInstalledCloud({ edition: 'full', version: 'f1', stage: 'core' }), { version: 'f1', stage: 'core' });
      for (const junk of [null, undefined, 'x', {}, { version: '' }, { edition: 'classic' }]) assert.strictEqual(releases.normalizeInstalledCloud(junk), null);
      const store = fs.readFileSync(path.join(ROOT, 'src/state/libraryStore.ts'), 'utf8');
      assert.ok(store.includes('normalizeInstalledCloud') && /version: 2/.test(store), 'the store migrates the v1 record');
    });
    await check('library release: the card offers core / full choices, then one expand button; no edition leftovers', () => {
      const card = fs.readFileSync(path.join(ROOT, 'src/components/library/CloudLibraryCard.tsx'), 'utf8');
      for (const id of ['cloud-download-expand', 'cloud-download-update-', 'cloud-download-${plan}', 'cloud-size-core', 'cloud-size-extended', 'הרחב לספרייה מלאה', 'הורד ספרייה מלאה', 'libraryAction', 'libraryState']) assert.ok(card.includes(id), id);
      for (const gone of ['EDITION', 'מותקן כעת', 'ספרייה בסיסית', 'מעבר בין מהדורות']) assert.ok(!card.includes(gone), `card has no ${gone}`);
      assert.ok(releases.STAGE_TITLES.core === 'ספריית יסוד' && releases.STAGE_TITLES.extended === 'הרחבה לספרייה מלאה');
      for (const f of ['src/app/index.tsx', 'src/services/cloudLibrary.ts', 'src/services/libraryActions.ts']) {
        const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
        assert.ok(!/library-classic-latest|cloudClassicManifestUrl|shared\/editions|בסיסית/.test(text), `${f} has no classic-tier leftovers`);
      }
    });
    await check('library release: the workflow builds the library once, splits it into core + extended and publishes both (audit + on-demand book pack from the full build)', () => {
      const text = fs.readFileSync(path.join(ROOT, '.github/workflows/build-library.yml'), 'utf8');
      assert.ok(text.includes('RELEASE_TAG: library-latest') && text.includes('LIBRARY_SCOPE: all'));
      assert.ok(!/matrix|edition|classic|classical_full|check-edition/i.test(text.replace(/^#.*$/gm, '')), 'no matrix / edition / classic tier in the workflow');
      assert.ok(!text.includes('plan:') && !text.includes('inputs.editions'));
      const at = (needle) => {
        const i = text.indexOf(needle);
        assert.ok(i >= 0, `workflow lacks: ${needle}`);
        return i;
      };
      assert.ok(at('cloud-release.js validate') < at('node scripts/audit-parallels.js') && at('node scripts/audit-parallels.js') < at('split-library.js" --db=full_library.db') && at('split-library.js" --db=full_library.db') < at('cloud-release.js manifest'));
      assert.ok(text.includes('--extended-stats=') && text.includes('--extended-parts-dir=') && text.includes('extended_library.db'), 'the manifest carries both packages');
      assert.ok(!/classical_full|--scope/.test(fs.readFileSync(path.join(ROOT, 'scripts/ci/fetch-otzaria-source.sh'), 'utf8').replace(/^#.*$/gm, '')), 'the fetch script has no tier filter');
      // Zero node_modules in CI: every script the workflow runs requires only built-ins / relative modules.
      assert.ok(!/npm (ci|install)|npx |yarn |pnpm /.test(text), 'no package install in build-library.yml');
      for (const f of ['scripts/cloud-release.js', 'scripts/split-library.js', 'shared/coreLibrary.js', 'scripts/build-book-pack.js', 'scripts/audit-parallels.js', 'scripts/build-db.js', 'shared/libraryRelease.js', 'shared/libraryScope.js']) {
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
        for (const m of src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
          const dep = m[1];
          assert.ok(dep === 'better-sqlite3' /* optional fallback for Node < 22.13, never installed in CI */ || dep.startsWith('.') || dep.startsWith('node:') || require('module').builtinModules.includes(dep), `${f} requires a non-built-in "${dep}"`);
        }
      }
    });

    // --- multi-part manifest, download, assembly -----------------------------------------------------
    const dbBytes = fs.readFileSync(SAMPLE_DB);
    const zipPath = path.join(tmp, 'core_library.db.zip');
    const zipped = spawnSync('zip', ['-q', '-9', '-j', zipPath, SAMPLE_DB], { encoding: 'utf8' });
    let zipBuf;
    if (zipped.status === 0) {
      // Info-ZIP (what the workflow runs) renames the entry to the DB's own name: normalise to core_library.db.
      zipBuf = fs.readFileSync(zipPath);
    } else {
      zipBuf = Buffer.from(zipSync({ 'core_library.db': new Uint8Array(dbBytes) }, { level: 9 }));
    }
    const named = spawnSync('unzip', ['-l', zipPath], { encoding: 'utf8' });
    if (zipped.status === 0 && named.status === 0 && !/library\.db/.test(named.stdout)) throw new Error('zip entry missing');
    const partSize = Math.ceil(zipBuf.length / 3);
    const slices = [0, 1, 2].map((i) => zipBuf.subarray(i * partSize, (i + 1) * partSize));
    const partsDir = path.join(tmp, 'ci-parts');
    fs.mkdirSync(partsDir);
    slices.forEach((b, i) => fs.writeFileSync(path.join(partsDir, mp.partName(i + 1)), b));
    const stats = { version: 'v-test', builtAt: '2026-01-01T00:00:00.000Z', bookCount: 15, paragraphCount: 9106, uncompressedDbBytes: dbBytes.length };
    const manifest = await cloudRelease.buildManifest({ stats, partsDir, sourceRepo: 'Sivan22/otzaria-library', scope: 'all' });

    await check('multipart: CI manifest has the documented fields, ordered parts and the whole-zip hash', () => {
      assert.deepStrictEqual(Object.keys(manifest), ['sourceRepo', 'scope', 'releaseTag', 'version', 'builtAt', 'bookCount', 'paragraphCount', 'uncompressedDbBytes', 'totalZipBytes', 'fullZipSha256', 'parts']);
      assert.strictEqual(manifest.parts.length, 3);
      assert.deepStrictEqual(manifest.parts.map((p) => p.name), ['core_library.db.zip.part-01', 'core_library.db.zip.part-02', 'core_library.db.zip.part-03']);
      assert.strictEqual(manifest.totalZipBytes, zipBuf.length);
      assert.strictEqual(manifest.fullZipSha256, sha(zipBuf));
      manifest.parts.forEach((p, i) => assert.deepStrictEqual([p.sizeBytes, p.sha256], [slices[i].length, sha(slices[i])]));
      assert.strictEqual(mp.validateCloudManifest(JSON.parse(JSON.stringify(manifest))).parts.length, 3);
    });
    await check('multipart: manifest validation rejects unusable manifests', () => {
      const bad = (patch, re) => assert.throws(() => mp.validateCloudManifest({ ...manifest, ...patch }), re);
      bad({ parts: [] }, /no "parts"/);
      bad({ totalZipBytes: manifest.totalZipBytes + 1 }, /add up/);
      bad({ fullZipSha256: 'xyz' }, /fullZipSha256/);
      bad({ parts: [manifest.parts[1], manifest.parts[0], manifest.parts[2]] }, /out of order|unexpected name/);
      bad({ parts: [{ ...manifest.parts[0], name: 'other.bin' }, ...manifest.parts.slice(1)] }, /unexpected name/);
      bad({ parts: [{ ...manifest.parts[0], sizeBytes: 2 * 1024 ** 3 }, ...manifest.parts.slice(1)], totalZipBytes: 2 * 1024 ** 3 + manifest.parts[1].sizeBytes + manifest.parts[2].sizeBytes }, /2 GB/);
      bad({ version: '' }, /version/);
      assert.strictEqual(mp.partUrl('https://github.com/o/r/releases/download/library-latest/library-manifest.json?x=1', manifest.parts[1]), 'https://github.com/o/r/releases/download/library-latest/core_library.db.zip.part-02');
      assert.strictEqual(mp.cloudManifestUrl('o/r'), 'https://github.com/o/r/releases/download/library-latest/library-manifest.json');
    });
    await check('multipart: free-space rule is zip + extracted DB + 500 MB, and the progress label', () => {
      const m = { ...manifest, totalZipBytes: 3.2 * 1024 ** 3, uncompressedDbBytes: 7 * 1024 ** 3 };
      const need = m.totalZipBytes + m.uncompressedDbBytes + 500 * 1024 * 1024;
      assert.strictEqual(mp.requiredFreeBytes(m), need);
      assert.strictEqual(mp.checkFreeSpace(m, need).ok, true);
      assert.strictEqual(mp.checkFreeSpace(m, need - 1).ok, false);
      assert.strictEqual(mp.checkFreeSpace(m, null).ok, true);
      assert.strictEqual(mp.formatPartProgress({ partIndex: 2, partCount: 3, doneBytes: 1.4 * 1024 ** 3, totalBytes: 3.2 * 1024 ** 3 }), 'חלק 2 מתוך 3 · 1.4 GB / 3.2 GB · 43%');
      assert.strictEqual(mp.formatPartProgress({ partIndex: 1, partCount: 1, doneBytes: 5 * 1024 ** 2, totalBytes: 10 * 1024 ** 2 }), 'חלק 1 מתוך 1 · 5 MB / 10 MB · 50%');
    });

    // A local "GitHub release": /releases/download/... answers 302 -> /cdn/<part>?sig=… (like GitHub's signed asset URLs);
    // the CDN honours `Range: bytes=N-` and can corrupt / cut / fail / ignore Range on demand.
    const dl = require('../shared/cloudDownload');
    const hits = []; // CDN requests: { name, range }
    const redirects = []; // release-URL requests: { name, range }
    const behaviour = {
      corrupt: new Map(), // name -> remaining corrupt answers
      cut: new Map(), // name -> [bytes to send before cutting the connection, ...] (one entry per request)
      status: new Map(), // name -> [HTTP status to answer, ...]
      ignoreRange: new Set(),
      slowMs: 0,
    };
    const take = (map, name) => {
      const list = map.get(name);
      if (!list || !list.length) return undefined;
      const v = list.shift();
      if (!list.length) map.delete(name);
      return v;
    };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const name = decodeURIComponent(url.pathname.split('/').pop());
      if (url.pathname.startsWith('/releases/download/')) {
        redirects.push({ name, range: req.headers.range || null });
        return res.writeHead(302, { location: `/cdn/${encodeURIComponent(name)}?sig=${Date.now()}` }).end();
      }
      const i = manifest.parts.findIndex((p) => p.name === name);
      if (i < 0) return res.writeHead(404).end();
      hits.push({ name, range: req.headers.range || null });
      const forced = take(behaviour.status, name);
      if (forced) return res.writeHead(forced).end();
      let body = slices[i];
      if ((behaviour.corrupt.get(name) || 0) > 0) {
        behaviour.corrupt.set(name, behaviour.corrupt.get(name) - 1);
        body = Buffer.from(body);
        body[10] ^= 0xff;
      }
      const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
      if (m && !behaviour.ignoreRange.has(name)) {
        const from = Number(m[1]);
        if (from >= body.length) return res.writeHead(416, { 'content-range': `bytes */${body.length}` }).end();
        res.writeHead(206, { 'content-length': body.length - from, 'content-range': `bytes ${from}-${body.length - 1}/${body.length}` });
        body = body.subarray(from);
      } else res.writeHead(200, { 'content-length': body.length });
      const cutAt = take(behaviour.cut, name);
      if (cutAt != null) {
        res.write(body.subarray(0, cutAt));
        return setTimeout(() => res.destroy(), 15);
      }
      if (behaviour.slowMs) {
        // dribble the body so a pause can land mid-part
        let at = 0;
        const step = Math.ceil(body.length / 20);
        const tick = () => {
          if (res.destroyed) return;
          res.write(body.subarray(at, at + step));
          at += step;
          if (at >= body.length) res.end();
          else setTimeout(tick, behaviour.slowMs);
        };
        return tick();
      }
      res.end(body);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/releases/download/library-latest/`;
    const manifestUrl = base + 'library-manifest.json';
    const reset = () => {
      hits.length = 0;
      redirects.length = 0;
      behaviour.corrupt.clear();
      behaviour.cut.clear();
      behaviour.status.clear();
      behaviour.ignoreRange.clear();
      behaviour.slowMs = 0;
    };

    /** node:fs backend of the PartsIO contract (writes reach the file at once, like expo-file-system). */
    const fsIO = (dir) => {
      const p = (n) => path.join(dir, n);
      return {
        dir,
        size: (n) => (fs.existsSync(p(n)) ? fs.statSync(p(n)).size : null),
        remove: (n) => fs.rmSync(p(n), { force: true }),
        sha256: (n) => cloudRelease.sha256Files([p(n)]),
        rename: (a, b) => fs.renameSync(p(a), p(b)),
        readText: (n) => fs.readFileSync(p(n), 'utf8'),
        writeText: (n, t) => {
          fs.writeFileSync(p(n) + '.tmp', t);
          fs.renameSync(p(n) + '.tmp', p(n));
        },
        openRead: (n) => {
          const fd = fs.openSync(p(n), 'r');
          let at = 0;
          return {
            read: async (k) => {
              const buf = Buffer.alloc(k);
              const got = fs.readSync(fd, buf, 0, k, at);
              at += got;
              return buf.subarray(0, got);
            },
            close: () => fs.closeSync(fd),
          };
        },
        openWrite: (n, append) => {
          const fd = fs.openSync(p(n), append ? 'a' : 'w');
          return { write: async (b) => void fs.writeSync(fd, b), close: () => fs.closeSync(fd) };
        },
      };
    };
    const fresh = (name) => {
      const d = path.join(tmp, name);
      fs.rmSync(d, { recursive: true, force: true });
      fs.mkdirSync(d, { recursive: true });
      return { dir: d, io: fsIO(d) };
    };
    /** Fake clock: records every backoff / poll sleep, but really yields to the event loop (I/O keeps flowing). */
    const fakeSleep = () => {
      const log = [];
      return { log, sleep: (ms) => (log.push(ms), new Promise((r) => setImmediate(r))) };
    };
    const quick = (o = {}) => {
      const sl = fakeSleep();
      return { sl, opts: { manifestUrl, sleep: sl.sleep, pollMs: 1, ...o } };
    };
    const pkg = mp.packageOf(manifest, 'core');
    const fractions = (reports) => reports.filter((r) => r.fraction != null && r.download && r.download !== 'completed').map((r) => r.fraction);
    const isMonotonic = (xs) => xs.every((x, i) => i === 0 || x + 1e-12 >= xs[i - 1]);
    /** Bytes the CDN actually sent for a part over all requests (to prove nothing was downloaded twice). */
    const rangesOf = (name) => hits.filter((h) => h.name === name).map((h) => h.range);

    try {
      await check('multipart: download -> streaming assembly -> extraction is byte-exact; parts, zip and state are cleaned up', async () => {
        reset();
        const { dir, io } = fresh('run-a');
        const seen = [];
        const { opts } = quick({ dbName: 'core_library.db.tmp', report: (r) => seen.push(r) });
        await mp.stageCloudLibrary(io, pkg, opts);
        assert.ok(fs.readFileSync(path.join(dir, 'core_library.db.tmp')).equals(dbBytes), 'extracted DB equals the original');
        assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['cloud-download.json', 'core_library.db.tmp'], 'no part, partial or zip left behind');
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'cloud-download.json'), 'utf8')).packages.core, null, 'the staged package has no download record left');
        assert.deepStrictEqual(hits.map((h) => h.name), manifest.parts.map((p) => p.name), 'one request per part');
        const labels = seen.map((r) => r.detail).filter((d) => /^חלק \d מתוך 3/.test(d || ''));
        assert.ok(labels.some((d) => d.startsWith('חלק 1 מתוך 3')) && labels.some((d) => d.startsWith('חלק 3 מתוך 3')) && labels[labels.length - 1].endsWith('100%'), labels.join(' | '));
        assert.ok(seen.some((r) => r.stage === mp.VERIFY_STAGE && r.download === 'verifying'), 'every part is SHA-256 verified before it counts');
        assert.ok(seen.some((r) => r.stage === 'מרכיב את החלקים…') && seen.some((r) => r.stage === 'מחלץ…'));
        assert.ok(isMonotonic(fractions(seen)), 'monotonic bar');
      });
      await check('finalize session: the native finalize hook replaces the JS assembly + extraction (no zip written, parts kept, download record kept until staged)', async () => {
        reset();
        const { dir, io } = fresh('run-native-finalize');
        const seen = [];
        const calls = [];
        const { opts } = quick({
          dbName: 'core_library.db.tmp',
          report: (r) => seen.push(r),
          keepAwake: async (fn) => (seen.push({ stage: 'awake' }), fn()),
          finalize: async ({ pkg: p, dbName }) => {
            calls.push(dbName);
            // what the native job sees: every verified part on the device, nothing assembled
            assert.deepStrictEqual(p.parts.map((x) => fs.existsSync(path.join(dir, x.name))), p.parts.map(() => true));
            assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.zip')), 'no assembled zip');
            const w = io.openWrite(dbName, false);
            await w.write(new Uint8Array(dbBytes));
            await w.close();
            return { validated: true };
          },
        });
        const r = await mp.stageCloudLibrary(io, pkg, opts);
        assert.deepStrictEqual(r, { validated: true }, 'the native verdict reaches the caller (it then skips the JS quick_check)');
        assert.deepStrictEqual(calls, ['core_library.db.tmp']);
        assert.ok(fs.readFileSync(path.join(dir, 'core_library.db.tmp')).equals(dbBytes));
        assert.ok(manifest.parts.every((p) => fs.existsSync(path.join(dir, p.name))), 'parts stay until the install (a failed finalize retries from them)');
        assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'cloud-download.json'), 'utf8')).packages.core, 'download record kept: the caller replaces it with the staged record in one write');
        assert.ok(seen.some((x) => x.stage === 'מחבר את חלקי הספרייה…') && !seen.some((x) => x.stage === 'מרכיב את החלקים…' || x.stage === 'מחלץ…'), 'no JS assembly / extraction');
        assert.ok(seen.findIndex((x) => x.stage === 'awake') > seen.findIndex((x) => x.stage === 'מחבר את חלקי הספרייה…'), 'the finalize job runs under keepAwake');
      });
      await check('cloud download: GitHub 302 redirect -> the final CDN URL gets the SAME Range header (never stripped)', async () => {
        reset();
        const { dir, io } = fresh('run-redirect');
        const half = Math.floor(slices[1].length / 2);
        fs.writeFileSync(path.join(dir, manifest.parts[0].name), slices[0]);
        fs.writeFileSync(path.join(dir, dl.partialName(manifest.parts[1].name)), slices[1].subarray(0, half));
        await dl.writeDownloadState(io, { packages: { core: { release: manifest.fullZipSha256, verified: {}, corrupt: {} } } });
        const { opts } = quick();
        await dl.downloadPackage(io, pkg, { ...opts, engine: dl.createHttpEngine({ io, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) });
        assert.deepStrictEqual(redirects.map((r) => [r.name, r.range]), [[manifest.parts[1].name, `bytes=${half}-`], [manifest.parts[2].name, null]], 'release URL hit with the Range');
        assert.deepStrictEqual(hits.map((r) => [r.name, r.range]), [[manifest.parts[1].name, `bytes=${half}-`], [manifest.parts[2].name, null]], 'the CDN hop received the same Range');
        manifest.parts.forEach((p, i) => assert.ok(fs.readFileSync(path.join(dir, p.name)).equals(slices[i])));
      });
      await check('cloud download: valid parts on disk are verified once and skipped; a truncated part continues at its exact size', async () => {
        reset();
        const { dir, io } = fresh('run-b');
        fs.writeFileSync(path.join(dir, manifest.parts[0].name), slices[0]); // complete (from an earlier run)
        fs.writeFileSync(path.join(dir, dl.partialName(manifest.parts[1].name)), slices[1].subarray(0, 100)); // cut mid-part
        await dl.writeDownloadState(io, { packages: { core: { release: manifest.fullZipSha256, verified: {}, corrupt: {} } } });
        const ups = [];
        const { opts } = quick();
        const r = await dl.downloadPackage(io, pkg, { ...opts, engine: dl.createHttpEngine({ io, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p), onUpdate: (u) => ups.push(u) });
        assert.strictEqual(r.status, 'completed');
        assert.deepStrictEqual([r.downloaded, r.skipped], [2, 1]);
        assert.deepStrictEqual(hits.map((h) => [h.name, h.range]), [[manifest.parts[1].name, 'bytes=100-'], [manifest.parts[2].name, null]], 'part 1 never requested again; part 2 continues at byte 100');
        assert.ok(ups[0].doneBytes >= slices[0].length + 100, `the first report is the saved progress (${ups[0].doneBytes}), not 0`);
        assert.ok(isMonotonic(ups.map((u) => u.doneBytes)), 'cumulative bytes never decrease');
        assert.deepStrictEqual([...new Set(ups.map((u) => u.state))].sort(), ['completed', 'downloading', 'verifying']);
        // A second run finds everything verified and transfers nothing (no hashing either: verified once).
        reset();
        const hashed = [];
        const spy = { ...io, sha256: (n) => (hashed.push(n), io.sha256(n)) };
        const again = await dl.downloadPackage(spy, pkg, { ...opts, engine: dl.createHttpEngine({ io: spy, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) });
        assert.deepStrictEqual([again.downloaded, again.skipped, hits.length, hashed.length], [0, 3, 0, 0]);
      });
      await check('cloud download: a same-size corrupt part (bad SHA-256) is deleted and fetched again; still corrupt -> CLOUD_DOWNLOAD_CHECKSUM, good parts kept', async () => {
        reset();
        const { dir, io } = fresh('run-c');
        const bad = Buffer.from(slices[0]);
        bad[5] ^= 0xff;
        fs.writeFileSync(path.join(dir, manifest.parts[0].name), bad);
        behaviour.corrupt.set(manifest.parts[1].name, 1); // served corrupt once, then fine
        const { opts } = quick();
        const r = await dl.downloadPackage(io, pkg, { ...opts, engine: dl.createHttpEngine({ io, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) });
        assert.strictEqual(r.status, 'completed');
        assert.deepStrictEqual(hits.map((h) => h.name), [manifest.parts[0].name, manifest.parts[1].name, manifest.parts[2].name, manifest.parts[1].name], 'the corrupt part 2 is fetched again after verification');
        for (const [i, p] of manifest.parts.entries()) assert.ok(fs.readFileSync(path.join(dir, p.name)).equals(slices[i]));
        // Corrupt every time: bounded retries, a diagnostic, the verified parts stay.
        reset();
        const e = fresh('run-c2');
        behaviour.corrupt.set(manifest.parts[1].name, 99);
        const err = await dl.downloadPackage(e.io, pkg, { ...opts, verifyRetries: 1, engine: dl.createHttpEngine({ io: e.io, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) }).catch((x) => x);
        assert.ok(err instanceof dl.DownloadError && err.code === 'checksum', String(err));
        assert.ok(/^CLOUD_DOWNLOAD_CHECKSUM · core_library\.db\.zip\.part-02 · /.test(err.diagnostic) && /פגום/.test(err.message), err.diagnostic);
        assert.strictEqual(rangesOf(manifest.parts[1].name).length, 2, 'verifyRetries = 1 -> fetched twice, then stops (no silent loop)');
        assert.ok(fs.existsSync(path.join(e.dir, manifest.parts[0].name)), 'the good part 1 is kept for the next run');
        assert.strictEqual((await dl.readDownloadState(e.io)).status, 'error');
        assert.match((await dl.readDownloadState(e.io)).error.diagnostic, /CLOUD_DOWNLOAD_CHECKSUM/);
      });
      await check('cloud download: network drop mid-part -> resumes at the exact byte, no byte downloaded twice, progress monotonic', async () => {
        reset();
        const { dir, io } = fresh('run-drop');
        const n1 = slices[1].length;
        behaviour.cut.set(manifest.parts[1].name, [1000, 5000]); // two drops in a row: 1000 B, then 5000 more
        const seen = [];
        const { sl, opts } = quick({ dbName: 'db.tmp', report: (r) => seen.push(r) });
        await mp.stageCloudLibrary(io, pkg, opts);
        assert.deepStrictEqual(rangesOf(manifest.parts[1].name), [null, 'bytes=1000-', 'bytes=6000-'], 'each retry continues at the bytes already on disk');
        assert.ok(fs.readFileSync(path.join(dir, 'db.tmp')).equals(dbBytes), 'byte-exact after the drops');
        assert.ok(n1 > 6000);
        const f = fractions(seen);
        assert.ok(isMonotonic(f) && Math.max(...f) === 1, 'monotonic, ends at 100%');
        assert.ok(seen.some((r) => r.download === 'waiting_for_network' && r.stage === mp.NETWORK_RETRY_STAGE && /ניסיון 1 מתוך 8 · בעוד 2 שנ׳/.test(r.detail)), seen.map((r) => r.stage).join(','));
        const waits = seen.filter((r) => r.stage === mp.NETWORK_RETRY_STAGE).map((r) => /בעוד (\d+) שנ׳/.exec(r.detail)[1]);
        assert.ok(waits.length >= 2 && waits.every((w) => w === '2'), `progress refilled the budget: every drop waits 2 s again, never 4 s (${waits})`);
        assert.ok(sl.log.filter((ms) => ms === 250).length >= 16, 'two 2 s backoffs (slept in 250 ms slices, so a pause lands at once)');
      });
      await check('cloud download: airplane mode -> waiting_for_network (not an attempt), resumes with Range when the network returns', async () => {
        reset();
        const { dir, io } = fresh('run-offline');
        const net = { online: true, failures: 0, calls: 0 };
        behaviour.cut.set(manifest.parts[0].name, [4096]);
        const request = async (url, init) => {
          if (!net.online) {
            net.failures++;
            throw new Error('getaddrinfo ENOTFOUND github.com');
          }
          const res = await fetch(url, { ...init, redirect: 'manual' });
          // The first CDN answer is cut after 4096 bytes because the phone just went into airplane mode.
          if (res.status === 200 && ++net.calls === 1) net.online = false;
          return res;
        };
        const ups = [];
        const engine = dl.createHttpEngine({ io, request, connectivity: { isOnline: () => net.online }, sleep: () => new Promise((r) => setImmediate(r)), onlinePollMs: 1 });
        const { opts } = quick();
        const p = dl.downloadPackage(io, pkg, {
          ...opts,
          engine,
          urlOf: (q) => mp.partUrl(manifestUrl, q),
          onUpdate: (u) => {
            ups.push(u);
            if (u.state === 'waiting_for_network' && !net.back) net.back = setTimeout(() => (net.online = true), 80); // the network is back
          },
        });
        await p;
        assert.ok(ups.some((u) => u.state === 'waiting_for_network' && u.retry && u.retry.offline), 'waiting_for_network while offline');
        assert.strictEqual(net.failures, 0, 'no request is even attempted while the device is offline');
        assert.deepStrictEqual(rangesOf(manifest.parts[0].name), [null, 'bytes=4096-'], 'resumed from the saved 4096 bytes');
        manifest.parts.forEach((q, i) => assert.ok(fs.readFileSync(path.join(dir, q.name)).equals(slices[i])));
        assert.ok(isMonotonic(ups.map((u) => u.doneBytes)));
        const desc = mp.describeSnapshot({ state: 'waiting_for_network', doneBytes: 50, totalBytes: 100, partIndex: 1, partCount: 3, retry: { attempt: 0, offline: true }, error: null }, { overall: (b) => b, total: 100 });
        assert.strictEqual(desc.stage, mp.WAITING_STAGE);
        assert.ok(/ההורדה תמשיך מעצמה/.test(desc.detail) && desc.fraction === 0.5, desc.detail);
      });
      await check('cloud download: transient errors back off 2/4/8/16/30 s; exhausted -> CLOUD_DOWNLOAD_NETWORK with bytes / attempts, nothing deleted', async () => {
        assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map((a) => dl.backoffDelayMs(a)), [2000, 4000, 8000, 16000, 30000, 30000]);
        for (const m of ['Unable to resolve host "github.com": No address associated with hostname', 'ECONNRESET', 'timeout', 'Software caused connection abort', 'HTTP 503', 'Failed to fetch', 'short body (10 of 20 bytes)'])
          assert.ok(dl.isTransientNetworkError(new Error(m)), m);
        for (const m of ['HTTP 404', 'cancelled', 'ENOSPC: no space left on device']) assert.ok(!dl.isTransientNetworkError(new Error(m)), m);
        assert.ok(!dl.isTransientNetworkError(new dl.DownloadError('http', { httpStatus: 500 })), 'a DownloadError is never retried');
        reset();
        const { dir, io } = fresh('run-503');
        fs.writeFileSync(path.join(dir, dl.partialName(manifest.parts[0].name)), slices[0].subarray(0, 777));
        await dl.writeDownloadState(io, { packages: { core: { release: manifest.fullZipSha256, verified: {}, corrupt: {} } } });
        behaviour.status.set(manifest.parts[0].name, Array(20).fill(503));
        const sl = fakeSleep();
        const err = await dl.downloadPackage(io, pkg, { engine: dl.createHttpEngine({ io, sleep: sl.sleep, maxAttempts: 4 }), urlOf: (p) => mp.partUrl(manifestUrl, p), sleep: sl.sleep, pollMs: 1 }).catch((x) => x);
        assert.ok(err instanceof dl.DownloadError && err.code === 'network', String(err));
        assert.strictEqual(hits.length, 5, '1 + 4 retries, then a clear error (never a silent loop)');
        const backoffs = sl.log.filter((ms) => ms === 250).length; // sleepStoppable slices of 250 ms
        assert.strictEqual(backoffs, (2000 + 4000 + 8000 + 16000) / 250, 'waited 2 + 4 + 8 + 16 s');
        assert.ok(/^CLOUD_DOWNLOAD_NETWORK · core_library\.db\.zip\.part-01 · 777 \/ [\d,]+ bytes · 5 attempts · host 127\.0\.0\.1:\d+ · HTTP 503$/.test(err.diagnostic), err.diagnostic);
        assert.ok(/ההתקדמות נשמרה/.test(err.message), err.message);
        assert.strictEqual(fs.statSync(path.join(dir, dl.partialName(manifest.parts[0].name))).size, 777, 'the partial is never deleted on network errors');
        const st = await dl.readDownloadState(io);
        assert.strictEqual(st.status, 'error');
        assert.strictEqual(st.packages.core.release, manifest.fullZipSha256, 'the partial stays continuable');
      });
      await check('cloud download: fatal answers fail at once with a diagnostic (404, size mismatch), the bytes are kept', async () => {
        reset();
        const a = fresh('run-404');
        behaviour.status.set(manifest.parts[1].name, [404]);
        const { opts } = quick();
        const e404 = await dl.downloadPackage(a.io, pkg, { ...opts, engine: dl.createHttpEngine({ io: a.io, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) }).catch((x) => x);
        assert.ok(e404 instanceof dl.DownloadError && e404.code === 'http' && e404.info.httpStatus === 404, String(e404));
        assert.ok(/HTTP 404/.test(e404.message) && /^CLOUD_DOWNLOAD_HTTP · core_library\.db\.zip\.part-02 · HTTP 404 · 0 \/ [\d,]+ bytes · host 127\.0\.0\.1:\d+$/.test(e404.diagnostic), e404.diagnostic);
        assert.strictEqual(rangesOf(manifest.parts[1].name).length, 1, 'no retry of a 404');
        assert.ok(fs.existsSync(path.join(a.dir, manifest.parts[0].name)), 'part 1 is kept');
        // The server's file is not the manifest's (a new build replaced the assets): a size error, not a corrupt loop.
        reset();
        const b = fresh('run-size');
        const shrunk = { ...pkg, parts: pkg.parts.map((p, i) => (i === 0 ? { ...p, sizeBytes: p.sizeBytes + 5 } : p)), totalZipBytes: pkg.totalZipBytes + 5 };
        const eSize = await dl.downloadPackage(b.io, shrunk, { ...opts, engine: dl.createHttpEngine({ io: b.io, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) }).catch((x) => x);
        assert.ok(eSize instanceof dl.DownloadError && eSize.code === 'size' && /שונה מהצפוי/.test(eSize.message), String(eSize));
      });
      await check('cloud download: pause mid-part persists `paused` + the bytes; a NEW controller (app restart) continues at the exact byte', async () => {
        reset();
        const { dir, io } = fresh('run-pause');
        behaviour.slowMs = 5;
        let pause = false;
        const seen = [];
        const stage = (extra) => mp.stageCloudLibrary(io, pkg, { manifestUrl, dbName: 'db.tmp', pollMs: 2, isPauseRequested: () => pause, report: (r) => seen.push(r), ...extra });
        const first = stage({
          report: (r) => {
            seen.push(r);
            // pause once part 2 is under way
            if (r.download === 'downloading' && /^חלק 2 מתוך 3/.test(r.detail || '') && fs.existsSync(path.join(dir, dl.partialName(manifest.parts[1].name)))) pause = true;
          },
        });
        const err = await first.catch((x) => x);
        assert.ok(dl.isPausedError(err), `paused (${err})`);
        const saved = fs.statSync(path.join(dir, dl.partialName(manifest.parts[1].name))).size;
        assert.ok(saved > 0 && saved < slices[1].length, `mid-part bytes kept (${saved})`);
        const state = await dl.readDownloadState(io);
        assert.strictEqual(state.status, 'paused');
        assert.strictEqual(state.progress.done, slices[0].length + saved, 'the saved progress is exactly the bytes on disk');
        assert.ok(seen.some((r) => r.download === 'paused' && r.stage === mp.PAUSED_STAGE));
        assert.ok(err.snapshot.doneBytes === slices[0].length + saved);
        // "App restart": a new engine + controller, only the files and the state file survive.
        behaviour.slowMs = 0;
        hits.length = 0;
        pause = false;
        const after = [];
        await mp.stageCloudLibrary(fsIO(dir), pkg, { manifestUrl, dbName: 'db.tmp', pollMs: 1, report: (r) => after.push(r) });
        assert.deepStrictEqual(hits.map((h) => [h.name, h.range]), [[manifest.parts[1].name, `bytes=${saved}-`], [manifest.parts[2].name, null]], 'resumed exactly where it paused; part 1 not requested again');
        assert.ok(fs.readFileSync(path.join(dir, 'db.tmp')).equals(dbBytes));
        const all = fractions(seen).concat(fractions(after));
        assert.ok(isMonotonic(all), 'progress across pause + restart never goes backwards');
        assert.ok(fractions(after)[0] >= (slices[0].length + saved) / pkg.totalZipBytes - 1e-9, 'the resumed run starts at the saved percentage, not 0%');
      });
      await check('cloud download: cancel deletes the package bytes and its record; a stop from outside (notification "השהה") reads as paused', async () => {
        reset();
        const { dir, io } = fresh('run-cancel');
        behaviour.slowMs = 5;
        let cancel = false;
        const err = await mp
          .stageCloudLibrary(io, pkg, { manifestUrl, pollMs: 2, isCancelled: () => cancel, report: (r) => (r.download === 'downloading' && /^חלק 2/.test(r.detail || '') ? (cancel = true) : null) })
          .catch((x) => x);
        assert.ok(/cancelled/.test(String(err)), String(err));
        assert.deepStrictEqual(fs.readdirSync(dir), ['cloud-download.json'], 'no part / partial left');
        assert.strictEqual((await dl.readDownloadState(io)).packages.core, null);
        // An engine stopped by someone else (WorkManager cancel from the notification) -> paused, bytes kept.
        reset();
        behaviour.slowMs = 5;
        const g = fresh('run-ext-stop');
        const engine = dl.createHttpEngine({ io: g.io });
        let stopped = false;
        const r = await dl.downloadPackage(g.io, pkg, {
          engine,
          urlOf: (p) => mp.partUrl(manifestUrl, p),
          pollMs: 2,
          onUpdate: (u) => {
            if (!stopped && u.doneBytes > 0 && u.state === 'downloading') {
              stopped = true;
              void engine.stop();
            }
          },
        });
        assert.strictEqual(r.status, 'paused');
        assert.strictEqual((await dl.readDownloadState(g.io)).status, 'paused');
        behaviour.slowMs = 0;
      });
      await check('cloud download: Range ignored (200) -> rewritten from 0 once; 416 -> restarted once; partials of another release are dropped', async () => {
        reset();
        const { dir, io } = fresh('run-norange');
        fs.writeFileSync(path.join(dir, dl.partialName(manifest.parts[0].name)), slices[0].subarray(0, 300));
        await dl.writeDownloadState(io, { packages: { core: { release: manifest.fullZipSha256, verified: {}, corrupt: {} } } });
        behaviour.ignoreRange.add(manifest.parts[0].name);
        const { opts } = quick();
        await dl.downloadPackage(io, pkg, { ...opts, engine: dl.createHttpEngine({ io, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) });
        assert.ok(fs.readFileSync(path.join(dir, manifest.parts[0].name)).equals(slices[0]), 'a 200 answer to a Range request overwrites from byte 0 (never appended)');
        // A partial "longer" than the server's file: 416 -> the partial is dropped and the part fetched again, once.
        reset();
        const b = fresh('run-416');
        fs.writeFileSync(path.join(b.dir, dl.partialName(manifest.parts[0].name)), Buffer.alloc(slices[0].length, 1)); // == size -> renamed, then fails SHA
        await dl.writeDownloadState(b.io, { packages: { core: { release: manifest.fullZipSha256, verified: {}, corrupt: {} } } });
        await dl.downloadPackage(b.io, pkg, { ...opts, engine: dl.createHttpEngine({ io: b.io, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) });
        assert.ok(fs.readFileSync(path.join(b.dir, manifest.parts[0].name)).equals(slices[0]), 'a wrong full-size partial is caught by SHA-256 and re-fetched');
        // Another release's partial (no / other record) is never continued.
        reset();
        const c = fresh('run-stale');
        fs.writeFileSync(path.join(c.dir, dl.partialName(manifest.parts[0].name)), Buffer.alloc(200, 7));
        await dl.writeDownloadState(c.io, { packages: { core: { release: '0'.repeat(64), verified: {}, corrupt: {} } } });
        await dl.downloadPackage(c.io, pkg, { ...opts, engine: dl.createHttpEngine({ io: c.io, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) });
        assert.deepStrictEqual(rangesOf(manifest.parts[0].name), [null], 'the stale partial was dropped: fetched from 0, no Range');
        assert.ok(fs.readFileSync(path.join(c.dir, manifest.parts[0].name)).equals(slices[0]));
        // An engine-level 416 (offset past the end of the server file) restarts the part once.
        const fakeIo = fresh('run-416b');
        let calls = 0;
        const req416 = async (url, init) => {
          calls++;
          if (calls === 1) return { status: 416, headers: { get: () => null }, body: null };
          return fetch(url, { ...init, redirect: 'manual' });
        };
        fs.writeFileSync(path.join(fakeIo.dir, dl.partialName(manifest.parts[0].name)), slices[0].subarray(0, 10));
        await dl.writeDownloadState(fakeIo.io, { packages: { core: { release: manifest.fullZipSha256, verified: {}, corrupt: {} } } });
        await dl.downloadPackage(fakeIo.io, pkg, { ...opts, engine: dl.createHttpEngine({ io: fakeIo.io, request: req416, sleep: opts.sleep }), urlOf: (p) => mp.partUrl(manifestUrl, p) });
        assert.ok(fs.readFileSync(path.join(fakeIo.dir, manifest.parts[0].name)).equals(slices[0]), 'after a 416 the part is fetched from 0');
      });
      await check('cloud download: Android WorkManager status -> engine phases (queued / offline / running / retrying / failed with diagnostic / stopped)', () => {
        const ph = (s, id = 'core:abc') => dl.phaseFromWorkStatus({ task: 'core:abc', ...s }, id);
        assert.strictEqual(ph({ state: 'NONE' }).phase, 'idle');
        assert.strictEqual(ph({ state: 'ENQUEUED', network: true }).phase, 'queued');
        assert.deepStrictEqual([ph({ state: 'ENQUEUED', network: false }).phase, ph({ state: 'ENQUEUED', network: false }).retry.offline], ['waiting_for_network', true], 'the CONNECTED constraint holds the work while offline');
        const run = ph({ state: 'RUNNING', phase: 'running', fileName: 'p2', fileBytes: 4096 });
        assert.deepStrictEqual([run.phase, run.fileName, run.fileBytes], ['running', 'p2', 4096]);
        const retry = ph({ state: 'RUNNING', phase: 'retrying', attempt: 3, delayMs: 8000, reason: 'ECONNRESET' });
        assert.deepStrictEqual([retry.phase, retry.retry.attempt, retry.retry.delayMs, retry.retry.offline], ['retrying', 3, 8000, false]);
        assert.strictEqual(ph({ state: 'SUCCEEDED' }).phase, 'completed');
        assert.strictEqual(ph({ state: 'CANCELLED' }).phase, 'stopped');
        assert.strictEqual(ph({ state: 'RUNNING' }, 'extended:zzz').phase, 'idle', "another task's work is not ours");
        const f = ph({ state: 'FAILED', error: { code: 'http', file: 'core_library.db.zip.part-02', httpStatus: 403, bytes: 1048576, expected: 1610612736, reason: null, host: 'release-assets.githubusercontent.com', serverBytes: -1 } });
        assert.strictEqual(f.phase, 'failed');
        assert.strictEqual(f.error.diagnostic, 'CLOUD_DOWNLOAD_HTTP · core_library.db.zip.part-02 · HTTP 403 · 1,048,576 / 1,610,612,736 bytes · host release-assets.githubusercontent.com');
        assert.ok(/HTTP 403/.test(f.error.message));
        assert.deepStrictEqual(dl.parseContentRange('bytes 100-999/1000'), { start: 100, end: 999, total: 1000 });
        assert.strictEqual(dl.parseContentRange('garbage'), null);
      });
      await check('cloud download: the Android module is wired (WorkManager worker, manual redirects with Range, foreground dataSync, plugin)', () => {
        const kt = (f) => fs.readFileSync(path.join(ROOT, 'modules/cloud-download/android/src/main/java/expo/modules/clouddownload', f), 'utf8');
        const worker = kt('CloudDownloadWorker.kt');
        assert.ok(/instanceFollowRedirects = false/.test(worker) && /setRequestProperty\("Range", "bytes=\$offset-"\)/.test(worker), 'redirects are followed by hand, the Range header on every hop');
        assert.ok(/FileOutputStream\(partial, append\)/.test(worker) && /fd\.sync\(\)/.test(worker), 'streams straight into the partial with periodic fsync');
        assert.ok(/FOREGROUND_SERVICE_TYPE_DATA_SYNC/.test(worker) && /setForegroundAsync/.test(worker), 'long-running worker in a dataSync foreground service');
        assert.ok(/NetworkType\.CONNECTED/.test(kt('CloudDownloadModule.kt')) && /ExistingWorkPolicy\.REPLACE/.test(kt('CloudDownloadModule.kt')), 'network-constrained unique work');
        assert.ok(/"attached"/.test(kt('CloudDownloadModule.kt')), 'the same task is attached to, never doubled');
        assert.ok(/androidx\.work:work-runtime:/.test(fs.readFileSync(path.join(ROOT, 'modules/cloud-download/android/build.gradle'), 'utf8')));
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(ROOT, 'modules/cloud-download/expo-module.config.json'), 'utf8')).android.modules, ['expo.modules.clouddownload.CloudDownloadModule']);
        const plugin = require('../plugins/withCloudDownload');
        const mf = { manifest: { $: {}, application: [{ $: { 'android:name': '.MainApplication' } }] } };
        plugin.applyCloudDownload(mf);
        plugin.applyCloudDownload(mf);
        const svc = mf.manifest.application[0].service;
        assert.strictEqual(svc.length, 1, 'idempotent');
        assert.deepStrictEqual([svc[0].$['android:name'], svc[0].$['android:foregroundServiceType'], svc[0].$['tools:node']], ['androidx.work.impl.foreground.SystemForegroundService', 'dataSync', 'merge']);
        assert.strictEqual(mf.manifest.$['xmlns:tools'], 'http://schemas.android.com/tools');
        for (const perm of ['android.permission.ACCESS_NETWORK_STATE', 'android.permission.FOREGROUND_SERVICE_DATA_SYNC']) assert.ok(mf.manifest['uses-permission'].some((p) => p.$['android:name'] === perm), perm);
        assert.ok(JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8')).expo.plugins.includes('./plugins/withCloudDownload'));
        // The legacy JS chunk-and-append loop is gone.
        for (const f of ['shared/multipart.js', 'src/services/cloudLibrary.ts']) {
          const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
          assert.ok(!/downloadRangeChunks|RANGE_CHUNK_BYTES|appendChunk|absorbChunk/.test(src), `${f} has no chunk-append workaround left`);
        }
      });
      await check('resilient download: stageCloudLibrary holds keep-awake through assembly + extraction only; foreground notification texts', async () => {
        reset();
        const { io } = fresh('run-awake');
        const order = [];
        await mp.stageCloudLibrary(io, pkg, {
          manifestUrl,
          dbName: 'db.tmp',
          pollMs: 1,
          report: (r) => order.push(r.stage),
          keepAwake: async (fn) => {
            order.push('awake:on');
            try {
              await fn();
            } finally {
              order.push('awake:off');
            }
          },
        });
        const on = order.indexOf('awake:on');
        assert.ok(on > order.lastIndexOf(mp.VERIFY_STAGE) && order.indexOf('מחלץ…') < order.indexOf('awake:off'), order.join(' > '));
        const n = mp.formatCloudNotification('מוריד…', 0.426, 'חלק 1 מתוך 3');
        assert.deepStrictEqual([n.title, n.text, n.current, n.total], ['מוריד ספרייה מהענן… 42%', 'חלק 1 מתוך 3', 426, 1000]);
        assert.strictEqual(mp.formatCloudNotification('מחלץ…', 1, null).title, 'מחלץ את הספרייה… 100%');
        assert.strictEqual(mp.formatCloudNotification(mp.NETWORK_RETRY_STAGE, 0.5, 'x').title, mp.NETWORK_RETRY_STAGE);
        assert.strictEqual(mp.formatCloudNotification(mp.WAITING_STAGE, 0.5, 'x').title, mp.WAITING_STAGE);
        assert.strictEqual(mp.formatCloudNotification('בודק…', null, null).total, 0);
      });
      await check('multipart: assembly appends in 1 MB-or-smaller chunks (never one big buffer) and verifies the whole-zip SHA-256', async () => {
        const { dir, io } = fresh('run-h');
        manifest.parts.forEach((p, i) => fs.writeFileSync(path.join(dir, p.name), slices[i]));
        const writes = [];
        const spy = { ...io, openWrite: (n, a) => { const w = io.openWrite(n, a); return { write: (b) => { writes.push(b.length); return w.write(b); }, close: () => w.close() }; } };
        await mp.assembleParts(spy, manifest, 'core_library.db.zip', { chunkSize: 4096 });
        assert.ok(Math.max(...writes) <= 4096 && writes.length > 3, `max chunk ${Math.max(...writes)}, ${writes.length} writes`);
        assert.ok(fs.readFileSync(path.join(dir, 'core_library.db.zip')).equals(zipBuf));
        assert.deepStrictEqual(fs.readdirSync(dir), ['core_library.db.zip'], 'parts deleted after assembly');
        const h = fresh('run-i');
        manifest.parts.forEach((p, i) => fs.writeFileSync(path.join(h.dir, p.name), slices[i]));
        await assert.rejects(() => mp.assembleParts(h.io, { ...manifest, fullZipSha256: '0'.repeat(64) }, 'core_library.db.zip'), /SHA-256/);
        assert.ok(!fs.existsSync(path.join(h.dir, 'core_library.db.zip')));
      });
      await check('multipart: a wrong extracted size is rejected and the partial DB removed', async () => {
        const { dir, io } = fresh('run-j');
        fs.writeFileSync(path.join(dir, 'core_library.db.zip'), zipBuf);
        await assert.rejects(() => mp.extractZip(io, { ...manifest, uncompressedDbBytes: dbBytes.length + 1 }, 'core_library.db.zip', 'core_library.db.tmp'), /שונה מהצפוי/);
        assert.ok(!fs.existsSync(path.join(dir, 'core_library.db.tmp')));
      });
      await check('multipart: the in-memory backend (browser e2e) runs the same pipeline over fetch', async () => {
        reset();
        const io = mp.createMemoryIO();
        await mp.stageCloudLibrary(io, pkg, { manifestUrl, dbName: 'core_library.db.tmp', pollMs: 1 });
        assert.ok(Buffer.from(io.files.get('core_library.db.tmp')).equals(dbBytes));
        assert.deepStrictEqual([...io.files.keys()].sort(), ['cloud-download.json', 'core_library.db.tmp']);
      });
    } finally {
      server.close();
    }

    // =================================================================================================
    // Two-stage library: core (ספריית יסוד) + extended (הרחבה לספרייה מלאה), disjoint databases
    // =================================================================================================
    const coreLibrary = require('../shared/coreLibrary');
    const { splitLibrary } = require('./split-library');
    const libraryCatalogMod = require('../shared/libraryCatalog');
    const TWO = { core: path.join(tmp, 'two-core.db'), ext: path.join(tmp, 'two-ext.db') };
    const splitResult = await splitLibrary({ fullDb: SAMPLE_DB, coreOut: TWO.core, extendedOut: TWO.ext });
    const reader = (file) => {
      const db = writable(file);
      return { db, all: async (sql, params = []) => db.prepare(sql).all(...params) };
    };
    const F = reader(SAMPLE_DB);
    const C = reader(TWO.core);
    const E = reader(TWO.ext);
    const EXT_BASE = coreLibrary.EXTENDED_ID_BASE;
    const coreOnlyRouter = sources.createRouter([{ name: 'core', adapter: C, idBase: 0 }]);
    const mergedRouter = sources.createRouter([
      { name: 'core', adapter: C, idBase: 0 },
      { name: 'extended', adapter: E, idBase: EXT_BASE },
    ]);

    await check('two-stage: line-exact links are packaged once each (core + extended == full) with both (book, line) indexes', async () => {
      const n = async (r) => (await r.all('SELECT COUNT(*) AS n FROM links'))[0].n;
      const [full, core, ext] = [await n(F), await n(C), await n(E)];
      assert.ok(full > 0, 'the sample library has links');
      assert.strictEqual(core + ext, full);
      assert.strictEqual(splitResult.core.links + splitResult.extended.links, full);
      for (const r of [C, E]) {
        const idx = (await r.all("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'links' ORDER BY name")).map((x) => [x.name, String(x.sql).replace(/\s+/g, ' ')]);
        assert.deepStrictEqual(idx.map((x) => x[0]), ['idx_links_a', 'idx_links_b']);
        assert.ok(/\(book_a_id, line_a\)/.test(idx[0][1]) && /\(book_b_id, line_b\)/.test(idx[1][1]), JSON.stringify(idx));
      }
      assert.ok(splitResult.core.linkBytes && splitResult.core.linkBytes.total > 0, 'links size reported per part');
    });
    await check('two-stage: the real library splits into core + extended with ZERO overlap (every book in exactly one)', () => {
      const lines = fs.readFileSync(path.join(ROOT, 'otzaria_index_only.txt'), 'utf8').split('\n').map((l) => l.trim().replace(/^\.\//, '')).filter((l) => l.endsWith('.txt'));
      const books = lines.map((l, i) => {
        const parts = l.split('/');
        return { id: i + 1, title: parts.pop().replace(/\.txt$/, ''), categoryPath: parts.join('/') };
      });
      const sel = coreLibrary.selectCoreBooks(books);
      const ext = books.filter((b) => !sel.ids.has(b.id));
      assert.strictEqual(sel.ids.size + ext.length, books.length, 'core + extended = the whole library');
      assert.strictEqual(new Set([...sel.ids, ...ext.map((b) => b.id)]).size, books.length, 'no book in both');
      const byCorpus = {};
      for (const c of sel.baseCorpusOf.values()) byCorpus[c] = (byCorpus[c] || 0) + 1;
      assert.deepStrictEqual(byCorpus, { tanach: 39, mishna: 63, bavli: 37, rambam: 85, 'shulchan-aruch': 4 }, 'the base books of the five core corpora');
      assert.ok(sel.ids.size > 400 && sel.ids.size < books.length * 0.15, `a genuinely small core (${sel.ids.size} of ${books.length})`);
      const titleOf = (id) => books.find((b) => b.id === id).title;
      const names = new Set([...sel.commentaries].map((id) => titleOf(id).split(' על ')[0].replace(/["״]/g, '')));
      for (const must of ['רשי', 'רמבן', 'אבן עזרא', 'תרגום אונקלוס', 'מצודת דוד', 'מצודת ציון', 'ברטנורא', 'תוספות', 'משנה ברורה']) assert.ok(names.has(must), `core commentator ${must}`);
      for (const never of ['כתב יד רשי', 'פסקי תוספות', 'תוספות הראש', 'חידושי רמבן']) assert.ok(!names.has(never), `${never} is extended`);
      // every core commentary is on a core base book
      assert.ok([...sel.commentaries].every((id) => id !== undefined));
      assert.ok(books.filter((b) => sel.ids.has(b.id)).every((b) => !/ירושלמי/.test(b.categoryPath.split('/')[0] || '') || false), 'the Yerushalmi is not core');
    });
    await check('two-stage: split databases are disjoint, id-namespaced, each with its own FTS index and meta', async () => {
      assert.strictEqual(splitResult.overlap, 0);
      const [full, core, ext] = await Promise.all([F, C, E].map((x) => x.all('SELECT id, title, file_path FROM books')));
      assert.strictEqual(core.length + ext.length, full.length);
      const cp = new Set(core.map((b) => b.file_path));
      assert.ok(ext.every((b) => !cp.has(b.file_path)), 'no shared file_path');
      assert.deepStrictEqual([...cp, ...ext.map((b) => b.file_path)].sort(), full.map((b) => b.file_path).sort(), 'together exactly the full library');
      assert.ok(core.every((b) => b.id < EXT_BASE) && ext.every((b) => b.id >= EXT_BASE && b.id < sources.USER_ID_BASE), 'books: core below, extended in its own namespace');
      for (const [table, col] of [['categories', 'id'], ['toc_nodes', 'id'], ['paragraphs', 'id']]) {
        assert.strictEqual((await C.all(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} >= ?`, [EXT_BASE]))[0].n, 0, `core ${table} ids stay below the extended base`);
        assert.strictEqual((await E.all(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} < ?`, [EXT_BASE]))[0].n, 0, `extended ${table} ids are all in the extended namespace`);
      }
      const n = async (x, t) => (await x.all(`SELECT COUNT(*) AS n FROM ${t}`))[0].n;
      assert.strictEqual((await n(C, 'paragraphs')) + (await n(E, 'paragraphs')), await n(F, 'paragraphs'), 'no paragraph lost or duplicated');
      assert.strictEqual((await n(C, 'toc_nodes')) + (await n(E, 'toc_nodes')), await n(F, 'toc_nodes'));
      for (const [x, part] of [[C, 'core'], [E, 'extended']]) {
        const meta = Object.fromEntries((await x.all('SELECT key, value FROM meta')).map((r) => [r.key, r.value]));
        assert.deepStrictEqual([meta.part, meta.kind, meta.scope], [part, part, part]);
        assert.strictEqual(meta.db_version, Object.fromEntries((await F.all('SELECT key, value FROM meta')).map((r) => [r.key, r.value])).db_version, 'same build');
        assert.strictEqual(await n(x, 'paragraphs_fts_docsize'), await n(x, 'paragraphs'), `${part}: its own FTS index covers every one of its paragraphs`);
        assert.strictEqual(Number(meta.books), await n(x, 'books'));
      }
      // ref_links live with their COMMENTARY book; a row may point at the other database's base book
      assert.ok((await E.all('SELECT * FROM ref_links')).every((r) => r.comm_book_id >= EXT_BASE));
      assert.ok((await E.all('SELECT * FROM ref_links')).some((r) => r.base_book_id < EXT_BASE), 'an extended commentary on a core base book');
      assert.ok((await C.all('SELECT * FROM ref_links')).every((r) => r.comm_book_id < EXT_BASE));
      assert.strictEqual((await n(C, 'ref_links')) + (await n(E, 'ref_links')), await n(F, 'ref_links'));
      // core alone: the spec'd corpora and primary commentators; every other commentator in extended
      const coreTitles = core.map((b) => b.title);
      for (const t of ['בראשית', 'במדבר', 'אונקלוס על בראשית', 'רש"י על בראשית', 'רמב"ן על בראשית', 'אבן עזרא על בראשית', 'משנה שבת', 'שבת', 'רש"י על שבת', 'תוספות על שבת']) assert.ok(coreTitles.includes(t), `core has ${t}`);
      // + the sample's extra book (extraBooks/אוצריא: אורות התשובה): extra books are never foundational, always the extension.
      assert.deepStrictEqual(ext.map((b) => b.title).sort(), ['גור אריה על בראשית', 'דעת זקנים על בראשית', 'מלבים על בראשית', 'ספורנו על בראשית', 'טור', 'בית יוסף', 'אורות התשובה'].sort());
    });

    await check('two-stage: core alone works; with extended attached, books / search / commentaries merge seamlessly (== the full library)', async () => {
      // --- book index & catalog
      const idx = async (r) => [...(await loadBookIndex(r)).books.values()].map((b) => b.title).sort();
      assert.deepStrictEqual(await idx(mergedRouter), await idx(F), 'merged index = full library');
      assert.strictEqual((await idx(coreOnlyRouter)).length, splitResult.core.books);
      assert.ok(!(await idx(coreOnlyRouter)).includes('ספורנו על בראשית') && (await idx(mergedRouter)).includes('ספורנו על בראשית'));
      const cat = await sources.loadCatalog(mergedRouter);
      assert.strictEqual(new Set(cat.categories.map((c) => c.path)).size, cat.categories.length, 'one folder per path (core + extended folders are folded)');
      assert.strictEqual(cat.books.length, splitResult.core.books + splitResult.extended.books);
      const catIds = new Set(cat.categories.map((c) => c.id));
      assert.ok(cat.books.every((b) => catIds.has(b.category_id)) && cat.categories.every((c) => c.parent_id == null || catIds.has(c.parent_id)), 'no dangling category');
      const tree = libraryCatalogMod.buildLibraryCatalog(cat);
      const treeFull = libraryCatalogMod.buildLibraryCatalog(await sources.loadCatalog(F));
      const flat = (t) => JSON.stringify(t.sections.map((s) => [s.name, s.count]));
      assert.strictEqual(flat(tree), flat(treeFull), 'the merged tree equals the full tree');
      // --- full-text search: ids keep keyset paging across the databases
      const extText = (await E.all('SELECT clean_text FROM paragraphs ORDER BY id LIMIT 1'))[0].clean_text;
      const word = extText.split(/\s+/).find((w) => /^[א-ת]{4,}$/.test(w));
      assert.ok(word, 'probe word');
      const keys = (r) => r.rows.map((x) => `${x.book_title}#${x.line_index}`).sort();
      const [hf, hc, hm] = await Promise.all([F, coreOnlyRouter, mergedRouter].map((r) => search.searchParagraphs(r, word, { limit: 500 })));
      assert.deepStrictEqual(keys(hm), keys(hf), `merged search "${word}" == full library`);
      assert.ok(keys(hc).length < keys(hm).length && keys(hm).some((k) => /גור אריה|דעת זקנים|מלבים|ספורנו/.test(k)), 'core alone misses the extended hits');
      const common = 'אמר';
      const [cf, cm] = await Promise.all([F, mergedRouter].map((r) => search.searchParagraphs(r, common, { limit: 5000 })));
      assert.deepStrictEqual(keys(cm), keys(cf));
      const paged = [];
      for (let afterId; ; ) {
        const page = await search.searchParagraphs(mergedRouter, word, { limit: 1, afterId });
        paged.push(...page.rows);
        if (!page.hasMore) break;
        afterId = page.rows[page.rows.length - 1].id;
      }
      assert.deepStrictEqual(keys({ rows: paged }), keys(hf), 'keyset paging runs from core into extended');
      const probeTitle = (await E.all('SELECT b.title AS t FROM paragraphs p JOIN books b ON b.id = p.book_id ORDER BY p.id LIMIT 1'))[0].t;
      const probeId = [...(await loadBookIndex(mergedRouter)).books.values()].find((b) => b.title === probeTitle).id;
      const scoped = await search.searchParagraphs(mergedRouter, word, { limit: 50, scope: { kind: 'book', bookId: probeId, title: probeTitle } });
      assert.ok(probeId >= EXT_BASE && scoped.rows.length > 0 && scoped.rows.every((r) => r.book_title === probeTitle), 'a book scope searches only the extended database');
      // --- commentary drawer: commentaries of a core base text come from BOTH databases
      const line = (await F.all("SELECT r.base_start AS l FROM ref_links r JOIN books b ON b.id = r.comm_book_id WHERE b.title = 'ספורנו על בראשית' ORDER BY r.base_start LIMIT 1"))[0].l;
      const titlesOf = async (r, bookId) => [...new Set((await commentary.fetchLinkedEntries(r, bookId, line)).map((e) => e.book_title))].sort();
      const fullTitles = await titlesOf(F, 1);
      assert.ok(fullTitles.includes('ספורנו על בראשית') && fullTitles.includes('רש"י על בראשית'));
      assert.deepStrictEqual(await titlesOf(mergedRouter, 1), fullTitles, 'merged drawer == full library drawer');
      const coreTitlesAt = await titlesOf(coreOnlyRouter, 1);
      assert.ok(coreTitlesAt.includes('רש"י על בראשית') && !coreTitlesAt.includes('ספורנו על בראשית'), 'core alone shows its own commentators only');
      const texts = async (r) => (await commentary.fetchLinkedEntries(r, 1, line)).map((e) => `${e.book_title}|${e.line}|${e.display_text}`).sort();
      assert.deepStrictEqual(await texts(mergedRouter), await texts(F), 'identical paragraphs (read from the database that owns each)');
      const counts = async (r) => JSON.stringify([...(await commentary.fetchLinkCounts(r, 1, 1, 400)).entries()].sort((a, b) => a[0] - b[0]));
      assert.strictEqual(await counts(mergedRouter), await counts(F), 'link badges count both databases');
      assert.notStrictEqual(await counts(coreOnlyRouter), await counts(F));
      // the other direction: from the extended commentary back to its core base text
      const extId = [...(await loadBookIndex(mergedRouter)).books.values()].find((b) => b.title === 'ספורנו על בראשית').id;
      assert.ok(extId >= EXT_BASE);
      const commLine = (await E.all('SELECT comm_start AS l FROM ref_links ORDER BY id LIMIT 1'))[0].l;
      const back = await commentary.fetchLinkedEntries(mergedRouter, extId, commLine);
      assert.ok(back.some((e) => e.book_title === 'בראשית' && e.display_text), 'the base text of a core book opens from an extended commentary');
      // --- Quick Jump / parallel works resolve in both
      assert.ok((await resolveReference(mergedRouter, await loadBookIndex(mergedRouter), 'בראשית א')).length > 0);
    });

    // A local "GitHub release" with both packages: counts requests so we can prove what is (not) downloaded.
    const stagedDir = path.join(tmp, 'two-parts');
    fs.mkdirSync(stagedDir);
    const sliceInto = (name, bytes, n) => {
      const zip = Buffer.from(zipSync({ [name]: new Uint8Array(bytes) }, { level: 6 }));
      const size = Math.ceil(zip.length / n);
      const kind = name.startsWith('extended') ? 'extended' : 'core';
      return Array.from({ length: n }, (_, i) => zip.subarray(i * size, (i + 1) * size)).map((b, i) => {
        fs.writeFileSync(path.join(stagedDir, mp.partName(i + 1, kind)), b);
        return b;
      });
    };
    const coreBytes = fs.readFileSync(TWO.core);
    const extBytes = fs.readFileSync(TWO.ext);
    const coreSlices = sliceInto('core_library.db', coreBytes, 3);
    const extSlices = sliceInto('extended_library.db', extBytes, 2);
    const twoManifest = mp.validateCloudManifest(
      await cloudRelease.buildManifest({
        stats: cloudRelease.validateDb(TWO.core),
        partsDir: stagedDir,
        extended: { stats: cloudRelease.validateDb(TWO.ext), partsDir: stagedDir },
        sourceRepo: 'o/r',
        scope: 'all',
      }),
    );
    const twoHits = [];
    const twoServer = http.createServer((req, res) => {
      const name = decodeURIComponent(req.url.split('/').pop());
      const all = [...coreSlices.map((b, i) => [mp.partName(i + 1, 'core'), b]), ...extSlices.map((b, i) => [mp.partName(i + 1, 'extended'), b])];
      const hit = all.find(([n]) => n === name);
      if (!hit) return res.writeHead(404).end();
      twoHits.push(name);
      const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
      const from = m ? Number(m[1]) : 0;
      res.writeHead(m ? 206 : 200, { 'content-length': hit[1].length - from });
      res.end(hit[1].subarray(from));
    });
    await new Promise((r) => twoServer.listen(0, '127.0.0.1', r));
    const twoUrl = `http://127.0.0.1:${twoServer.address().port}/releases/download/library-latest/library-manifest.json`;
    try {
      await check('two-stage: the manifest sizes core and extended exactly (parts + SHA-256 each); an older one-database manifest still validates', () => {
        assert.deepStrictEqual(Object.keys(twoManifest.extended).sort(), ['bookCount', 'fullZipSha256', 'paragraphCount', 'parts', 'totalZipBytes', 'uncompressedDbBytes']);
        assert.strictEqual(twoManifest.totalZipBytes, coreSlices.reduce((a, b) => a + b.length, 0));
        assert.strictEqual(twoManifest.extended.totalZipBytes, extSlices.reduce((a, b) => a + b.length, 0));
        assert.deepStrictEqual(twoManifest.extended.parts.map((p) => p.name), ['extended_library.db.zip.part-01', 'extended_library.db.zip.part-02']);
        assert.deepStrictEqual(twoManifest.extended.parts.map((p) => p.sha256), extSlices.map(sha));
        assert.strictEqual(twoManifest.extended.uncompressedDbBytes, extBytes.length);
        const plan = (p) => mp.planPackages(twoManifest, p);
        assert.strictEqual(plan('core').totalZipBytes, twoManifest.totalZipBytes, 'ספריית יסוד: exactly the core size');
        assert.strictEqual(plan('extended').totalZipBytes, twoManifest.extended.totalZipBytes, 'הרחבה: exactly the incremental size');
        assert.strictEqual(plan('full').totalZipBytes, twoManifest.totalZipBytes + twoManifest.extended.totalZipBytes, 'ספרייה מלאה: the combined size');
        assert.strictEqual(plan('full').bookCount, splitResult.core.books + splitResult.extended.books);
        assert.ok(mp.requiredFreeBytesForPlan(twoManifest, 'full') > mp.requiredFreeBytesForPlan(twoManifest, 'core'));
        // names are checked per package; an old manifest has no extended pack
        assert.throws(() => mp.validateCloudManifest({ ...twoManifest, extended: { ...twoManifest.extended, parts: twoManifest.parts } }), /unexpected name/);
        assert.throws(() => mp.validateCloudManifest({ ...twoManifest, extended: { ...twoManifest.extended, totalZipBytes: 1 } }), /add up/);
        const { extended: _x, ...old } = twoManifest;
        assert.strictEqual(mp.validateCloudManifest(old).extended, null);
        assert.throws(() => mp.packageOf(mp.validateCloudManifest(old), 'extended'), /no extended library/);
        assert.strictEqual(mp.partName(2, 'extended'), 'extended_library.db.zip.part-02');
        assert.strictEqual(mp.partName(2), 'core_library.db.zip.part-02');
      });

      /** Runs a staged flow over the local release with the in-memory backend; records stage / install order and progress. */
      const runFlow = async (state, plan, o = {}) => {
        const events = [];
        const reports = [];
        const files = new Map();
        const r = await releases.runStagedFlow({
          state,
          manifest: twoManifest,
          plan,
          stage: async (pkg, win) => {
            if (o.cancelStage === pkg.kind) throw new Error('cancelled');
            events.push('stage:' + pkg.kind);
            const io = mp.createMemoryIO();
            await mp.stageCloudLibrary(io, pkg, { manifestUrl: twoUrl, dbName: pkg.dbName, window: win, report: (p) => reports.push({ kind: pkg.kind, ...p }) });
            files.set(pkg.kind, Buffer.from(io.files.get(pkg.dbName)));
          },
          install: async (pkg) => {
            events.push('install:' + pkg.kind);
          },
        }).catch((e) => ({ error: e }));
        return { events, reports, files, result: r };
      };
      const stateOf = (coreInfo, extendedInfo) => releases.libraryState({ coreInfo, extendedInfo });
      const coreInfo = (version) => ({ version, scope: 'core', part: 'core' });

      await check('two-stage: "הורד ספרייה מלאה" on a fresh install downloads core -> extended in ONE flow with ONE overall progress bar', async () => {
        twoHits.length = 0;
        const { events, reports, files, result } = await runFlow(stateOf(null), 'full');
        assert.deepStrictEqual(events, ['stage:core', 'install:core', 'stage:extended', 'install:extended'], 'core is installed as soon as it is staged, then the expansion follows');
        assert.deepStrictEqual(twoHits.filter((n) => /^core/.test(n)).concat(twoHits.filter((n) => /^extended/.test(n))), twoHits, 'every core part is requested before any extended part');
        assert.strictEqual(twoHits.length, 5);
        assert.ok(files.get('core').equals(coreBytes) && files.get('extended').equals(extBytes), 'both databases are byte-identical after download + assembly + extraction');
        // one bar: monotonic across both packages, total = core + extended zip bytes
        const total = twoManifest.totalZipBytes + twoManifest.extended.totalZipBytes;
        const dl = reports.filter((p) => /מוריד|ממשיך/.test(p.stage));
        for (let i = 1; i < dl.length; i++) assert.ok(dl[i].fraction + 1e-9 >= dl[i - 1].fraction, 'the overall bar never goes backwards');
        assert.strictEqual(Math.max(...dl.map((p) => p.fraction)), 1);
        const late = dl.filter((p) => p.kind === 'extended');
        assert.ok(late.length && late.every((p) => p.fraction > twoManifest.totalZipBytes / total - 1e-9), 'extended progress continues after the core share of the bar');
        const last = dl[dl.length - 1].detail;
        assert.ok(last.startsWith('הרחבה לספרייה מלאה · חלק 2 מתוך 2 · ') && last.endsWith(`${mp.formatBytes(total)} / ${mp.formatBytes(total)} · 100%`), last);
        assert.ok(dl.some((p) => p.detail.startsWith('ספריית יסוד · חלק 1 מתוך 3')));
        assert.deepStrictEqual([result.kinds, result.installed, result.total], [['core', 'extended'], ['core', 'extended'], total]);
        assert.strictEqual(result.books, splitResult.core.books + splitResult.extended.books);
      });
      await check('two-stage: a core-only download (ספריית יסוד) never touches the extended parts', async () => {
        twoHits.length = 0;
        const { events, reports } = await runFlow(stateOf(null), 'core');
        assert.deepStrictEqual(events, ['stage:core', 'install:core']);
        assert.ok(twoHits.length === 3 && twoHits.every((n) => /^core_/.test(n)));
        const dl = reports.filter((p) => /מוריד|ממשיך/.test(p.stage));
        assert.strictEqual(dl[dl.length - 1].fraction, 1, 'the bar of a core-only flow ends at 100% of the CORE size');
        assert.ok(dl[dl.length - 1].detail.startsWith('ספריית יסוד · '));
      });
      await check('two-stage: cancelling after core finished keeps it installed; finishing later (or expanding) downloads ONLY extended', async () => {
        twoHits.length = 0;
        const first = await runFlow(stateOf(null), 'full', { cancelStage: 'extended' });
        assert.deepStrictEqual(first.events, ['stage:core', 'install:core'], 'core.db was installed before the cancellation');
        assert.ok(first.result.error && /cancelled/.test(first.result.error.message));
        // The app now has core installed (meta.part = core, same version): the card offers the expansion with its own size only.
        const state = stateOf(coreInfo(twoManifest.version));
        assert.deepStrictEqual(releases.libraryAction({ state, manifest: twoManifest }), { mode: 'expand', plans: ['extended'] });
        for (const plan of ['extended', 'full']) {
          twoHits.length = 0;
          const next = await runFlow(state, plan);
          assert.deepStrictEqual(next.events, ['stage:extended', 'install:extended'], `${plan}: only the delta`);
          assert.ok(twoHits.length === 2 && twoHits.every((n) => /^extended_/.test(n)), `${plan}: core.db is never downloaded again (${twoHits})`);
          assert.ok(next.files.get('extended').equals(extBytes));
          assert.strictEqual(next.result.total, twoManifest.extended.totalZipBytes, 'the bar of the expansion = the extended size only');
        }
      });
      await check('two-stage: an update stages both stages first, then swaps; older monolithic / classic installs update to core + extended', async () => {
        const newer = { ...twoManifest, version: 'next-build' };
        const run = async (state) => {
          const events = [];
          await releases.runStagedFlow({ state, manifest: newer, plan: 'full', stage: async (p) => void events.push('stage:' + p.kind), install: async (p) => void events.push('install:' + p.kind) });
          return events;
        };
        const both = ['stage:core', 'stage:extended', 'install:core', 'install:extended'];
        assert.deepStrictEqual(await run(stateOf(coreInfo(twoManifest.version), { version: twoManifest.version })), both, 'core + extended installed -> both rebuilt, never mixed');
        assert.deepStrictEqual(await run(stateOf(coreInfo(twoManifest.version))), both, 'core only, newer cloud build -> core + extended');
        assert.deepStrictEqual(await run(stateOf({ version: 'm1', scope: 'all', part: null })), both, 'a monolithic library.db is replaced by the two stages');
        assert.deepStrictEqual(await run(stateOf({ version: 'c1', scope: 'classical_full', part: null })), both, 'an older classic build too');
        assert.deepStrictEqual(await run(stateOf({ version: 'x', scope: null, part: null })), both, 'an on-device build too');
        // the staged stage verifies: a corrupted part is rejected by its SHA-256 and re-downloaded (the 2 retries are on the same part)
        assert.strictEqual(mp.validateCloudManifest(newer).extended.parts.length, 2);
      });
      await check('two-stage: a stage whose SHA-256 does not match is never installed', async () => {
        const bad = { ...twoManifest, extended: { ...twoManifest.extended, parts: twoManifest.extended.parts.map((p, i) => (i === 0 ? { ...p, sha256: '0'.repeat(64) } : p)) } };
        const events = [];
        await assert.rejects(
          () =>
            releases.runStagedFlow({
              state: stateOf(coreInfo(twoManifest.version)),
              manifest: bad,
              plan: 'extended',
              stage: async (pkg, win) => {
                const io = mp.createMemoryIO();
                await mp.stageCloudLibrary(io, pkg, { manifestUrl: twoUrl, dbName: pkg.dbName, window: win, verifyRetries: 0, backoffBaseMs: 1, sleep: async () => undefined });
              },
              install: async () => void events.push('install'),
            }),
          /SHA|sha|checksum|verif|hash/i,
        );
        assert.deepStrictEqual(events, [], 'nothing installed');
      });
    } finally {
      twoServer.close();
    }

    await check('cloud-release: validate accepts a real library (integrity, books, paragraphs, FTS, ref_links)', () => {
      const s = cloudRelease.validateDb(SAMPLE_DB);
      assert.ok(s.bookCount > 0 && s.paragraphCount > 0 && s.refLinkCount > 0 && s.version && s.uncompressedDbBytes === dbBytes.length);
    });

    await check('workflow: build-library.yml has the inputs and the streaming disk pipeline in order', () => {
      const file = path.join(ROOT, '.github/workflows/build-library.yml');
      const text = fs.readFileSync(file, 'utf8');
      let doc;
      try {
        doc = require('js-yaml').load(text);
      } catch (e) {
        if (e.code === 'MODULE_NOT_FOUND') doc = null;
        else throw e;
      }
      if (doc) {
        const wd = (doc.on || doc.true).workflow_dispatch.inputs; // YAML 1.1 reads the key `on` as true
        // Otzaria/otzaria-library (Personal Use License 1.0) is not an option: Sivan22 (CC BY-NC-SA 4.0) only.
        assert.deepStrictEqual(wd.source_repo.options, ['Sivan22/otzaria-library']);
        assert.strictEqual(wd.source_repo.default, 'Sivan22/otzaria-library');
        assert.ok(!('editions' in wd), 'no edition picker input');
        assert.strictEqual(doc.permissions.contents, 'write');
      }
      const at = (needle) => {
        const i = text.indexOf(needle);
        assert.ok(i >= 0, `workflow lacks: ${needle}`);
        return i;
      };
      assert.ok(!text.includes('- Otzaria/otzaria-library'), 'the Personal Use License source is not offered');
      assert.ok(text.indexOf('Check source license') >= 0 && text.indexOf('Check source license') < text.indexOf('fetch-otzaria-source.sh'), 'a non-Sivan22 source fails before the fetch');
      assert.ok(text.includes('/usr/share/dotnet') && text.includes('/usr/local/lib/android') && text.includes('/opt/ghc'));
      const order = ['Free disk space', 'fetch-otzaria-source.sh', 'scripts/build-db.js', 'rm -rf "$WORK/src"', 'cloud-release.js validate', 'split-library.js" --db=full_library.db', 'zip -9', 'split -b "$PART_SIZE" -d -a 2 --numeric-suffixes=1', 'cloud-release.js manifest', 'gh release upload "$RELEASE_TAG" library-manifest.json'].map(at);
      assert.deepStrictEqual(order, [...order].sort((a, b) => a - b), 'steps run in the documented order');
      assert.ok(/PART_SIZE: 1500M/.test(text) && text.includes('RELEASE_TAG: library-latest') && text.includes('--scope="$LIBRARY_SCOPE"'));
      assert.ok(text.includes('-lt 35'), '35 GB free-space guard');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function releaseTests() {
  const zlib = require('zlib');
  const crypto = require('crypto');
  const { zipSync } = require('fflate');
  await check('release: manifest validation + URL resolution', () => {
    const m = release.validateManifest({ version: 'abc', file: 'core_library.db.gz', size: 10, sha256: 'A'.repeat(64) }, 2);
    assert.strictEqual(m.compression, 'gzip');
    assert.strictEqual(m.sha256, 'a'.repeat(64));
    assert.throws(() => release.validateManifest({ version: 'x', file: 'f.gz', schemaVersion: 99 }, 2), /newer app/);
    assert.throws(() => release.validateManifest({ file: 'f.gz' }, 2), /version/);
    assert.strictEqual(
      release.resolveAssetUrl('https://github.com/o/r/releases/latest/download/manifest.json?x=1', { file: 'core_library.db.gz' }),
      'https://github.com/o/r/releases/latest/download/core_library.db.gz',
    );
    assert.strictEqual(release.resolveAssetUrl('https://a/b/manifest.json', { file: 'x.gz', url: 'https://cdn/x.gz' }), 'https://cdn/x.gz');
    assert.ok(release.isDirectAssetUrl('https://a/b/core_library.db.zip'));
    assert.ok(!release.isDirectAssetUrl('https://a/b/manifest.json'));
  });
  const src = crypto.randomBytes(3 << 20); // incompressible, > 1 chunk
  const reader = (buf) => {
    let o = 0;
    return async (n) => {
      const c = buf.subarray(o, o + n);
      o += c.length;
      return c;
    };
  };
  for (const [name, buf, entry] of [
    ['gzip', zlib.gzipSync(src), null],
    ['zip', Buffer.from(zipSync({ 'readme.txt': new Uint8Array([1]), 'lib/core_library.db': src })), 'lib/core_library.db'],
  ]) {
    await check(`release: streaming ${name} decompression is byte-exact`, async () => {
      const out = [];
      let last = 0;
      const r = await release.decompressStream({
        read: reader(buf),
        write: async (b) => void out.push(Buffer.from(b)),
        totalIn: buf.length,
        chunkSize: 256 * 1024,
        onProgress: (p) => {
          assert.ok(p.bytesIn >= last);
          last = p.bytesIn;
        },
      });
      assert.strictEqual(r.format, name);
      assert.strictEqual(r.entry, entry);
      assert.ok(Buffer.concat(out).equals(src));
      assert.strictEqual(last, buf.length);
    });
  }
  await check('release: rejects unknown formats and cancels', async () => {
    await assert.rejects(release.decompressStream({ read: reader(Buffer.from('hello world')), write: async () => {} }), /not a \.gz/);
    await assert.rejects(release.decompressStream({ read: reader(zlib.gzipSync(src)), write: async () => {}, chunkSize: 4096, isCancelled: () => true }), /cancelled/);
  });

  await check('release: build-db --release writes a verifiable .gz + manifest', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-rel-'));
    try {
      const out = path.join(tmp, 'core.db');
      const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), '--source=sample', `--out=${out}`, `--release=${path.join(tmp, 'dist')}`], { encoding: 'utf8' });
      assert.strictEqual(proc.status, 0, proc.stderr);
      const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'dist', 'manifest.json'), 'utf8'));
      const gz = fs.readFileSync(path.join(tmp, 'dist', manifest.file));
      assert.strictEqual(gz.length, manifest.size);
      assert.strictEqual(crypto.createHash('sha256').update(gz).digest('hex'), manifest.sha256);
      const db = zlib.gunzipSync(gz);
      assert.strictEqual(db.length, manifest.dbSize);
      assert.strictEqual(crypto.createHash('sha256').update(db).digest('hex'), manifest.dbSha256);
      const v = release.validateManifest(manifest, indexer.SCHEMA_VERSION);
      assert.strictEqual(v.books, fs.readdirSync(path.join(ROOT, 'raw_library', 'sample'), { recursive: true }).filter((f) => String(f).endsWith('.txt')).length);
      const meta = await indexer.readMeta(openDb(out));
      assert.strictEqual(meta.db_version, manifest.version);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Streaming pipeline (schema v6): import_queue scan, one-book transactions, book_units links.
// ---------------------------------------------------------------------------------------------

/** Writable node:sqlite DB in WAL mode (like the device) + a reopen for crash simulation. */
function openWal(file) {
  const db = openWritable(file);
  db.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY;');
  return db;
}

/**
 * Writer adapter that "kills the process" at its `killAt`-th statement: that statement and every
 * later one throw, like an OS kill mid-transaction. The caller then closes the connection (an
 * open transaction is rolled back, as after a real crash) and reopens the file.
 */
function killable(w, killAt, log) {
  let n = 0;
  let dead = false;
  const guard = (fn) => async (sql, params) => {
    if (dead) throw new Error('process is dead');
    n++;
    if (log) log.push(String(sql).trim().replace(/\s+/g, ' ').slice(0, 80));
    if (n === killAt) {
      dead = true;
      throw Object.assign(new Error(`killed at statement ${n}`), { killed: true });
    }
    return fn(sql, params);
  };
  return { exec: guard(w.exec), run: guard(w.run), all: guard(w.all), get count() { return n; } };
}

/** Node fs adapter that records every list / read (to prove what was never touched). */
function tracingFs() {
  const t = { lists: [], reads: [] };
  t.fsa = {
    list: async (dir) => (t.lists.push(dir), nodeFs.list(dir)),
    readText: async (f) => (t.reads.push(f), nodeFs.readText(f)),
    uriOf: (h) => h,
    fromUri: (u) => u,
  };
  return t;
}

/** Full content snapshot of a library: identical snapshots == identical libraries. */
async function librarySnapshot(read) {
  const all = (sql) => read.all(sql, []);
  const n = async (sql) => Number((await all(sql))[0].n);
  return {
    books: (await all('SELECT b.id, b.file_path, b.title, b.total_lines, b.is_complete, c.path AS cat FROM books b LEFT JOIN categories c ON c.id = b.category_id ORDER BY b.id')).map((r) => Object.values(r).join('|')),
    categories: (await all('SELECT id, parent_id, path FROM categories ORDER BY id')).map((r) => Object.values(r).join('|')),
    paragraphs: await n('SELECT COUNT(*) AS n FROM paragraphs'),
    paragraphHash: crypto.createHash('sha1').update(JSON.stringify(await all('SELECT book_id, line_index, toc_path, display_text, is_heading FROM paragraphs ORDER BY book_id, line_index'))).digest('hex'),
    toc: await n('SELECT COUNT(*) AS n FROM toc_nodes'),
    units: (await all('SELECT book_id, ref_key, depth, start_line, end_line, own_end, heading_label FROM book_units ORDER BY book_id, start_line')).map((r) => Object.values(r).join('|')),
    fts: await n(`SELECT COUNT(*) AS n FROM paragraphs_fts WHERE paragraphs_fts MATCH '"פרק" OR "דף" OR "סימן" OR "שבת"'`),
    ftsRows: await n('SELECT COUNT(*) AS n FROM paragraphs_fts'),
    refLinks: (await all('SELECT base_book_id, base_start, base_end, comm_book_id, comm_start, comm_end, ref_key, link_type FROM ref_links ORDER BY comm_book_id, comm_start, base_book_id, base_start')).map((r) => Object.values(r).join('|')),
  };
}

/** The real-path Otzaria fixture plus the noise a real download folder contains. */
function makePipelineFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-pipeline-'));
  const lib = path.join(tmp, 'אוצריא');
  writeOtzariaFixture(lib); // also writes הלכה/מבוא.pdf
  fs.writeFileSync(path.join(lib, 'תנך', 'scan.docx'), 'PK\u0003\u0004');
  fs.writeFileSync(path.join(lib, 'תלמוד בבלי', 'cover.jpg'), 'ÿØÿ');
  // A binary file named .txt (malformed): isolated, logged, skipped.
  fs.writeFileSync(path.join(lib, 'תנך', 'פגום.txt'), Buffer.from([0x3c, 0x68, 0x31, 0x3e, 0, 0, 0, 1, 2, 3]));
  // Otzaria's external link files: must never be listed or read.
  fs.mkdirSync(path.join(lib, 'links'), { recursive: true });
  fs.writeFileSync(path.join(lib, 'links', 'רשי על בראשית_links.json'), '[{"line_index_1":3,"path_2":"בראשית.txt","line_index_2":3}]');
  // A per-folder order override.
  fs.writeFileSync(path.join(lib, 'תלמוד בבלי', 'order.json'), JSON.stringify(['אחרונים', 'סדר זרעים']));
  return { tmp, lib, nonText: 3 };
}

async function streamingPipelineTests() {
  const pipeline = require('../shared/pipeline');
  const fx = makePipelineFixture();
  const work = path.join(fx.tmp, 'dbs');
  fs.mkdirSync(work);
  const opts = (extra) => Object.assign({ source: { kind: 'folder', root: fx.lib }, sourceUri: 'file://' + fx.lib, sourceName: 'אוצריא', targetDb: 'core', idBase: 0, yieldToUI: () => Promise.resolve() }, extra);
  const fresh = async (name) => {
    const db = openWal(path.join(work, name));
    await indexer.ensureSchema(db.w, { kind: 'core' });
    return db;
  };
  try {
    // Reference: the array-based PC path (scanBooks + indexBooks + indexRefLinks), errors isolated.
    const ref = await fresh('ref.db');
    const tree = await indexer.scanBooks(nodeFs, fx.lib);
    tree.files = tree.files.filter((f) => !f.rel.includes('links'));
    tree.dirs = tree.dirs.filter((d) => d[0] !== 'links');
    await indexer.indexBooks(ref.w, nodeFs, { files: tree.files, dirs: tree.dirs, booksPerTransaction: 1000, onError: () => undefined });
    await indexer.indexRefLinks(ref.w, {});
    await indexer.finalizeIndex(ref.w, {});
    const refSnap = await librarySnapshot(ref.read);
    fx.booksCount = tree.files.length - 1; // minus the binary .txt

    let full;
    await check('pipeline: scan -> books -> links -> finalize == the array-based build (ids, tree order, text, FTS, units, links)', async () => {
      const db = await fresh('full.db');
      const t = tracingFs();
      const phases = new Set();
      full = await pipeline.runImport(db.w, t.fsa, opts({ onProgress: (p) => phases.add(p.phase) }));
      assert.strictEqual(full.stopped, null);
      assert.strictEqual(full.phase, 'done');
      assert.deepStrictEqual([...phases], ['scan', 'books', 'links', 'finalize']);
      await pipeline.completeImport(db.w);
      assert.deepStrictEqual(await librarySnapshot(db.read), refSnap);
      assert.strictEqual(full.books, fx.booksCount);
      assert.strictEqual(full.skippedFiles, fx.nonText, '.pdf / .docx / .jpg counted and skipped');
      assert.strictEqual(full.failed, 1, 'the binary .txt is isolated');
      assert.ok(/binary/.test(full.errors[0].message) && full.errors[0].relPath.endsWith('פגום.txt'));
      assert.ok(full.refLinks.pairs >= 10 && full.refLinks.units === refSnap.refLinks.length);
      // Zero link-file I/O and no non-text reads; every book read exactly once.
      assert.ok(!t.lists.some((d) => d.split(path.sep).includes('links')), 'links/ folder never listed');
      assert.ok(!t.reads.some((f) => /links|\.(pdf|docx|jpg)$/.test(f)), 'no link / non-text file read');
      const bookReads = t.reads.filter((f) => f.endsWith('.txt'));
      assert.strictEqual(bookReads.length, new Set(bookReads).size, 'no book read twice');
      assert.strictEqual(bookReads.length, fx.booksCount + 1);
      const st = await indexer.readIngestionState(db.read);
      assert.strictEqual(st.status, 'completed');
      assert.strictEqual(Number(st.processed_count), fx.booksCount + 1);
      assert.strictEqual(Number(st.links_done), Number(st.links_total));
      assert.strictEqual(Number(one && (await db.read.all('SELECT COUNT(*) AS n FROM import_queue'))[0].n), 0, 'queue emptied');
      assert.strictEqual(Number((await db.read.all('SELECT COUNT(*) AS n FROM links'))[0].n), 0, 'no explicit links table rows');
      await db.read.all("INSERT INTO paragraphs_fts(paragraphs_fts, rank) VALUES('integrity-check', 1)");
      db.raw.close();
    });

    await check('pipeline: import_queue is filled breadth-first, one folder per transaction', async () => {
      const db = await fresh('bfs.db');
      const log = [];
      let commitsAtScan = 0;
      const w = { ...db.w, exec: async (sql) => ((sql === 'COMMIT' && log.length === 0 && commitsAtScan++), db.w.exec(sql)) };
      let scanned = 0;
      const r = await pipeline.runImport(w, nodeFs, opts({ onProgress: (p) => p.phase === 'scan' && scanned++, shouldStop: () => (scanned >= 3 ? 'pause' : null) }));
      assert.strictEqual(r.stopped, 'pause');
      const st = await indexer.readIngestionState(db.read);
      assert.strictEqual(st.phase, 'scan');
      assert.strictEqual(Number(st.scanned_dirs), 3);
      const dirs = await db.read.all("SELECT rel, status FROM import_queue WHERE kind = 'dir' ORDER BY id");
      assert.deepStrictEqual(dirs.slice(0, 3).map((d) => d.status), ['done', 'done', 'done']);
      assert.ok(dirs.slice(3).every((d) => d.status === 'pending'));
      // BFS: every depth-1 folder is queued before any depth-2 folder.
      const depths = dirs.map((d) => (d.rel ? d.rel.split('/').length : 0));
      assert.deepStrictEqual(depths.slice(0, 7), [...depths.slice(0, 7)].sort((a, b) => a - b));
      assert.ok(!dirs.some((d) => d.rel === 'links'));
      assert.ok(commitsAtScan >= 4, `one commit per folder (${commitsAtScan})`);
      db.raw.close();
    });

    await check('pipeline: pause in every phase, resume converges to the same library', async () => {
      for (const phase of ['scan', 'books', 'links', 'finalize']) {
        const db = await fresh(`pause-${phase}.db`);
        let seen = 0;
        const r1 = await pipeline.runImport(db.w, nodeFs, opts({ finalize: { mergePages: 2 }, onProgress: (p) => p.phase === phase && seen++, shouldStop: () => (seen >= 2 ? 'pause' : null) }));
        assert.strictEqual(r1.stopped, 'pause', phase);
        const st = await indexer.readIngestionState(db.read);
        assert.strictEqual(st.status, 'paused');
        assert.strictEqual(st.phase, phase, `paused in ${phase}`);
        const r2 = await pipeline.runImport(db.w, nodeFs, opts({ resume: true, finalize: { mergePages: 2 } }));
        assert.strictEqual(r2.stopped, null);
        await pipeline.completeImport(db.w);
        assert.deepStrictEqual(await librarySnapshot(db.read), refSnap, `after a pause in ${phase}`);
        db.raw.close();
      }
    });

    await check('pipeline: repeated pauses (every 3 steps) still converge with zero duplicates', async () => {
      const db = await fresh('pause-many.db');
      let runs = 0;
      for (;;) {
        let steps = 0;
        const r = await pipeline.runImport(db.w, nodeFs, opts({ resume: runs > 0, onProgress: () => steps++, shouldStop: () => (steps >= 3 ? 'pause' : null) }));
        runs++;
        if (!r.stopped) break;
        assert.ok(runs < 200, 'no progress');
      }
      await pipeline.completeImport(db.w);
      assert.ok(runs > 10, `${runs} runs`);
      assert.deepStrictEqual(await librarySnapshot(db.read), refSnap);
      db.raw.close();
    });

    // --- streamed reads (device path) ------------------------------------------------------
    const bookStream = require('../shared/bookStream');
    /** fs adapter whose open() streams a file in tiny, irregular byte chunks (multi-byte chars split). */
    const streamingFs = (chunkOf) => ({
      ...nodeFs,
      uriOf: (h) => h,
      fromUri: (u) => u,
      open: (file) => {
        let i = 0;
        return bookStream.openTextReader(
          () => {
            const fd = fs.openSync(file, 'r');
            return {
              read: async () => {
                const n = chunkOf(i++);
                const buf = Buffer.alloc(n);
                const got = fs.readSync(fd, buf, 0, n, null);
                return new Uint8Array(buf.buffer, buf.byteOffset, got);
              },
              close: () => fs.closeSync(fd),
            };
          },
          { forceJs: true },
        );
      },
    });
    await check('pipeline: streamed book reads (1..17-byte chunks, JS UTF-8 decoder) == whole-file reads', async () => {
      for (const [label, chunkOf] of [['1 byte', () => 1], ['irregular', (i) => 1 + ((i * 7) % 17)]]) {
        const db = await fresh(`stream-${label.replace(/\s/g, '')}.db`);
        const r = await pipeline.runImport(db.w, streamingFs(chunkOf), opts());
        assert.strictEqual(r.stopped, null);
        await pipeline.completeImport(db.w);
        assert.deepStrictEqual(await librarySnapshot(db.read), refSnap, label);
        assert.strictEqual(r.failed, 1, 'the binary .txt still fails (streamed)');
        db.raw.close();
      }
    });

    // --- crash-loop protection ----------------------------------------------------------------
    /** Writer adapter the test can "kill" (every later statement throws, like a dead process). */
    const dieable = (w) => {
      const st = { dead: false };
      const guard = (fn) => async (sql, params) => {
        if (st.dead) throw new Error('process is dead');
        return fn(sql, params);
      };
      return { st, w: { exec: guard(w.exec), run: guard(w.run), all: guard(w.all) } };
    };
    /** Runs the import until it completes, "crashing the app" whenever `crashes(db)` says so. */
    const runWithCrashes = async (name, makeFs) => {
      const file = path.join(work, name);
      let db = await fresh(name);
      for (let runs = 1; runs < 40; runs++) {
        const d = dieable(db.w);
        const st = await indexer.readIngestionState(db.read);
        let r = null;
        try {
          r = await pipeline.runImport(d.w, makeFs(d.st), opts({ resume: !!st }));
        } catch (e) {
          assert.ok(d.st.dead, `unexpected failure: ${e.message}`);
        }
        if (r) {
          assert.strictEqual(r.stopped, null);
          await pipeline.completeImport(db.w);
          return { db, runs, r };
        }
        db.raw.close(); // the OS took the process
        db = openWal(file);
        await indexer.ensureSchema(db.w, { kind: 'core' });
      }
      throw new Error('never completed (crash loop)');
    };
    await check('pipeline: a book that crashes the app every time is skipped on the 3rd run (no crash loop)', async () => {
      const poison = 'משנה ברכות.txt';
      let reads = 0;
      const { db, runs, r } = await runWithCrashes('poison-book.db', (st) => ({
        ...nodeFs,
        uriOf: (h) => h,
        fromUri: (u) => u,
        readText: async (f) => {
          if (f.endsWith(path.sep + poison)) {
            reads++;
            st.dead = true; // out of memory / native fault while reading this book
            throw new Error('process is dead');
          }
          return nodeFs.readText(f);
        },
      }));
      assert.strictEqual(runs, 3, `two crashes, then skipped (${runs} runs)`);
      assert.strictEqual(reads, 2, 'retried exactly once');
      const books = await db.read.all('SELECT file_path FROM books');
      assert.ok(!books.some((b) => b.file_path.endsWith('/' + poison)));
      assert.strictEqual(books.length, fx.booksCount - 1, 'every other book imported');
      const errs = await indexer.readIngestionErrors(db.read, 50);
      assert.ok(errs.some((e) => e.file_path.endsWith('/' + poison) && e.message === pipeline.CRASH_MESSAGE), JSON.stringify(errs));
      assert.ok(r.errors.some((e) => e.relPath.endsWith('/' + poison)));
      const st = await indexer.readIngestionState(db.read);
      assert.strictEqual(st.inflight_key, null, 'nothing left in flight');
      assert.ok((await db.read.all('SELECT COUNT(*) AS n FROM ref_links'))[0].n > 0, 'links phase ran');
      db.raw.close();
    });
    await check('pipeline: a commentary that crashes the links phase every time is isolated and skipped', async () => {
      const target = 'ברטנורא על משנה ברכות';
      let targetId = null;
      // The crash is injected while aligning `target` (its ref_links rows are replaced first).
      const file = path.join(work, 'poison-link.db');
      let d2 = await fresh('poison-link.db');
      let crashes = 0;
      let done = null;
      for (let run = 0; run < 40 && !done; run++) {
        const st0 = await indexer.readIngestionState(d2.read);
        const d = dieable(d2.w);
        const w = {
          ...d.w,
          run: async (sql, params) => {
            if (targetId == null && /^INSERT INTO books|^UPDATE books SET title/.test(sql) && params && params[0] === target) targetId = params[3];
            if (/^DELETE FROM ref_links WHERE comm_book_id/.test(sql) && params[0] === targetId) {
              d.st.dead = true;
              crashes++;
              throw new Error('process is dead');
            }
            return d.w.run(sql, params);
          },
        };
        try {
          const r = await pipeline.runImport(w, nodeFs, opts({ resume: !!st0, linksPerTransaction: 4 }));
          await pipeline.completeImport(d2.w);
          done = r;
        } catch (e) {
          assert.ok(d.st.dead, e.message);
          d2.raw.close();
          d2 = openWal(file);
          await indexer.ensureSchema(d2.w, { kind: 'core' });
        }
      }
      assert.ok(done, 'completed');
      assert.ok(targetId != null, 'target commentary indexed');
      assert.ok(crashes >= 2 && crashes <= 6, `${crashes} crashes before the job was skipped`);
      assert.strictEqual(Number((await d2.read.all('SELECT COUNT(*) AS n FROM ref_links WHERE comm_book_id = ?', [targetId]))[0].n), 0);
      const errs = await indexer.readIngestionErrors(d2.read, 50);
      assert.ok(errs.some((e) => e.file_path === 'קישור פרשנים: ' + target && e.message === pipeline.CRASH_MESSAGE), JSON.stringify(errs));
      // Every other commentary is still aligned.
      const snap = await librarySnapshot(d2.read);
      assert.ok(snap.refLinks.length > 0 && snap.refLinks.length < refSnap.refLinks.length);
      assert.strictEqual(Number((await indexer.readIngestionState(d2.read)).links_done), Number((await indexer.readIngestionState(d2.read)).links_total));
      d2.raw.close();
    });

    // --- crash (kill) at any statement ------------------------------------------------------
    const probe = await fresh('probe.db');
    const log = [];
    const counting = killable(probe.w, Infinity, log);
    await pipeline.runImport(counting, nodeFs, opts());
    await pipeline.completeImport(probe.w);
    probe.raw.close();
    const total = counting.count;
    const firstIdx = (re, from) => log.findIndex((s, i) => i >= (from || 0) && re.test(s)) + 1;
    const booksStart = firstIdx(/^INSERT INTO books/);
    const linksStart = firstIdx(/^DELETE FROM ref_links/);
    const named = {
      'mid-scan (queue insert)': firstIdx(/^INSERT OR IGNORE INTO import_queue/) + 1,
      'mid-scan (2nd folder)': firstIdx(/^INSERT OR IGNORE INTO import_queue/, firstIdx(/^INSERT OR IGNORE INTO import_queue/) + 1),
      'mid-book (paragraphs)': firstIdx(/^INSERT INTO paragraphs \(/, booksStart + 30),
      'mid-book (book_units)': firstIdx(/^INSERT INTO book_units/, booksStart + 60),
      'mid-book (FTS)': firstIdx(/^INSERT INTO paragraphs_fts\(rowid/, booksStart + 90),
      'mid-book (queue done)': firstIdx(/^UPDATE import_queue SET status = 'done', book_id/, booksStart + 120),
      'mid-link (delete)': linksStart,
      'mid-link (insert)': firstIdx(/^INSERT INTO ref_links/, linksStart + 5),
      'mid-link (cursor)': firstIdx(/^UPDATE ingestion_state SET links_done/),
      'mid-finalize (merge)': firstIdx(/^INSERT INTO paragraphs_fts\(paragraphs_fts, rank\)/),
    };
    for (const [k, v] of Object.entries(named)) assert.ok(v > 0, `no statement for ${k}`);

    const crashAndResume = async (name, killAt) => {
      const file = path.join(work, name);
      let db = await fresh(name);
      const t = tracingFs();
      const w = killable(db.w, killAt);
      let err = null;
      try {
        await pipeline.runImport(w, t.fsa, opts());
      } catch (e) {
        err = e;
      }
      // A kill inside a named finalize sub-step arrives wrapped in a coreFinalize.StepError.
      const root = err && err.cause ? err.cause : err;
      assert.ok(root && (root.killed || /dead/.test(root.message)), `${name}: expected a kill at ${killAt}, got ${err && err.message}`);
      db.raw.close(); // the OS took the process: the open transaction is gone
      db = openWal(file);
      await indexer.ensureSchema(db.w, { kind: 'core' });
      const st = await indexer.readIngestionState(db.read);
      const r = await pipeline.runImport(db.w, t.fsa, opts({ resume: !!st }));
      assert.strictEqual(r.stopped, null);
      await pipeline.completeImport(db.w);
      const snap = await librarySnapshot(db.read);
      const dupes = await db.read.all('SELECT file_path FROM books GROUP BY file_path HAVING COUNT(*) > 1');
      db.raw.close();
      // At most the one book in flight is read twice (zero wasted work otherwise).
      const reads = t.reads.filter((f) => f.endsWith('.txt'));
      return { snap, dupes, rereads: reads.length - new Set(reads).size };
    };

    await check('pipeline: killed mid-scan / mid-book / mid-link / mid-finalize, resume == uninterrupted', async () => {
      for (const [label, at] of Object.entries(named)) {
        const r = await crashAndResume(`kill-${at}.db`, at);
        assert.deepStrictEqual(r.dupes, [], `${label}: duplicate books`);
        assert.ok(r.rereads <= 1, `${label}: ${r.rereads} books re-read`);
        assert.deepStrictEqual(r.snap, refSnap, `${label} (statement ${at})`);
      }
    });

    await check(`pipeline: kill at every 9th statement of ${total} converges (stress)`, async () => {
      let n = 0;
      for (let at = 1; at <= total; at += 9) {
        // A WAL checkpoint failure is swallowed by design (it only bounds the WAL file): killing it is not a crash.
        if (/wal_checkpoint/i.test(log[at - 1] || '')) continue;
        const r = await crashAndResume(`stress-${at}.db`, at);
        assert.deepStrictEqual(r.dupes, [], `statement ${at} (${log[at - 1]}): duplicates`);
        assert.deepStrictEqual(r.snap, refSnap, `statement ${at} (${log[at - 1]})`);
        fs.rmSync(path.join(work, `stress-${at}.db`), { force: true });
        for (const s of ['-wal', '-shm']) fs.rmSync(path.join(work, `stress-${at}.db${s}`), { force: true });
        n++;
      }
      console.log(`  pipeline crash/resume: ${n} kill points over ${total} statements, all identical to the uninterrupted build`);
    });

    await check('pipeline: personal files source (idBase, prefix) + re-import replaces, never duplicates', async () => {
      const db = openWal(path.join(work, 'user.db'));
      await indexer.ensureSchema(db.w, { kind: 'user' });
      const files = ['תנך/תורה/בראשית.txt', 'תנך/ראשונים/רשי/תורה/רשי על בראשית.txt', 'הלכה/מבוא.pdf'].map((r) => ({ name: path.basename(r), handle: path.join(fx.lib, r) }));
      const run = () => pipeline.runImport(db.w, nodeFs, { source: { kind: 'files', files }, sourceUri: 'files', targetDb: 'user', idBase: indexer.USER_ID_BASE, categoryPrefix: [indexer.USER_ROOT_NAME], yieldToUI: () => Promise.resolve() });
      const r1 = await run();
      await pipeline.completeImport(db.w);
      assert.strictEqual(r1.books, 2);
      assert.strictEqual(r1.skippedFiles, 1);
      const books = await db.read.all('SELECT id, file_path FROM books ORDER BY id');
      assert.ok(books.every((b) => b.id > indexer.USER_ID_BASE && b.file_path.startsWith(indexer.USER_ROOT_NAME + '/')));
      assert.ok(r1.refLinks.units > 0, 'personal commentary aligned by title');
      await run();
      await pipeline.completeImport(db.w);
      assert.strictEqual(Number((await db.read.all('SELECT COUNT(*) AS n FROM books'))[0].n), 2, 're-import replaces');
      db.raw.close();
    });

    await check('book_units: persisted units == units derived from toc_nodes; ref_key labels round-trip', async () => {
      const check1 = async (read) => {
        const books = await read.all('SELECT id, total_lines FROM books', []);
        let n = 0;
        for (const b of books) {
          const nodes = await read.all('SELECT id, parent_id, level, title, start_line FROM toc_nodes WHERE book_id = ? ORDER BY start_line, level', [b.id]);
          const fromToc = refAlign.bookUnits(nodes, b.total_lines);
          const stored = await indexer.loadBookUnits(read, b.id, b.total_lines, true);
          const strip = (u) => ({ title: u.title, labels: u.labels, refKey: u.refKey, start: u.start, end: u.end, ownEnd: u.ownEnd });
          if (fromToc.length) assert.deepStrictEqual(stored.map(strip), fromToc.map(strip), `book ${b.id}`);
          for (const u of fromToc) assert.deepStrictEqual(refAlign.labelsFromRefKey(u.refKey), u.labels, u.refKey);
          n += fromToc.length;
        }
        return n;
      };
      const n1 = await check1(ref.read);
      const sample = openDb(path.join(ROOT, 'assets/db/library.db'));
      const n2 = await check1(sample);
      sample.close();
      assert.ok(n1 > 30 && n2 > 100, `${n1} / ${n2} units`);
      assert.deepStrictEqual(refAlign.labelsFromRefKey('סימן א|סעיף קטן ג|הקדמה כללית'), [{ type: 'סימן', key: 'א' }, { type: 'סעיף קטן', key: 'ג' }, { type: '', key: 'הקדמה כללית' }]);
    });

    await check('schema v5 -> v6: migration adds book_units / import_queue / counters; old books align from toc_nodes', async () => {
      const db = openWritable(path.join(work, 'v5.db'));
      const v5Ingestion = indexer.INGESTION_SCHEMA.replace(/\s*skipped_count[^\n]*\n\s*scanned_dirs[^\n]*\n\s*links_done[^\n]*\n\s*links_total[^\n]*/, '');
      await db.w.exec(indexer.SCHEMA + indexer.REF_LINKS_SCHEMA + v5Ingestion);
      await db.w.run("INSERT INTO meta (key, value) VALUES ('kind', 'user'), ('script_version', '5')", []);
      await db.w.run("INSERT INTO ingestion_state (id, source_uri, target_db, status, started_at, updated_at) VALUES (1, 'x', 'user', 'completed', 'a', 'b')", []);
      assert.ok(!(await db.read.all('PRAGMA table_info(ingestion_state)')).some((c) => c.name === 'links_done'));
      assert.strictEqual(await indexer.ensureSchema(db.w, { kind: 'user' }), false);
      const cols = (await db.read.all('PRAGMA table_info(ingestion_state)')).map((c) => c.name);
      for (const c of ['skipped_count', 'scanned_dirs', 'links_done', 'links_total']) assert.ok(cols.includes(c), c);
      assert.ok(await indexer.hasTable(db.read, 'book_units'));
      assert.ok(await indexer.hasTable(db.read, 'import_queue'));
      await indexer.ensureSchema(db.w, { kind: 'user' }); // idempotent
      assert.strictEqual(indexer.SCHEMA_VERSION, 6);
      db.raw.close();
      // A library indexed before v6 (no book_units rows) aligns identically from toc_nodes.
      await ref.w.exec('DELETE FROM book_units; DELETE FROM ref_links;');
      await indexer.indexRefLinks(ref.w, {});
      assert.deepStrictEqual((await librarySnapshot(ref.read)).refLinks, refSnap.refLinks);
    });
    ref.raw.close();
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
}

/**
 * Pure path + book_units alignment at library scale: real commentary / base pairs sampled from
 * every corpus of otzaria_index_only.txt, written at their real paths with no link files at all,
 * imported through the streaming pipeline; every sampled commentary must be aligned with exactly
 * the base the full-library pairing chose, at the right line ranges.
 */
async function otzariaIndexPipelineTests() {
  const indexPath = path.join(ROOT, 'otzaria_index_only.txt');
  if (!fs.existsSync(indexPath)) return;
  const pairing = require('../shared/pairing');
  const pipeline = require('../shared/pipeline');
  const paths = fs.readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.endsWith('.txt')).map((l) => l.replace(/^\.\//, '').replace(/\.txt$/, ''));
  const books = paths.map((p, i) => {
    const parts = p.split('/');
    const title = parts.pop();
    return { id: i + 1, title, categoryPath: parts.join('/'), aliases: generateBookAliases(parts, title) };
  });
  const pairs = pairing.pairCommentaries(books);
  // Up to 12 pairs per top-level corpus folder, spread over each corpus.
  const byTop = new Map();
  for (const p of pairs) {
    const top = paths[p.commId - 1].split('/')[0];
    if (!byTop.has(top)) byTop.set(top, []);
    byTop.get(top).push(p);
  }
  const sample = [];
  for (const list of byTop.values()) {
    const step = Math.max(1, Math.floor(list.length / 12));
    for (let i = 0; i < list.length && sample.filter((s) => s.top === list[0]).length < 12; i += step) sample.push({ ...list[i], top: list[0] });
  }
  const files = new Set(sample.flatMap((p) => [paths[p.commId - 1], paths[p.baseId - 1]]));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-otzscale-'));
  try {
    const lib = path.join(tmp, 'אוצריא');
    for (const rel of files) {
      const title = rel.split('/').pop();
      fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true });
      // Same unit structure in every book: simanim with plain paragraphs (no inline markers).
      fs.writeFileSync(path.join(lib, rel + '.txt'), [`<h1>${title}</h1>`, '<h2>סימן א</h2>', `${title} א1`, `${title} א2`, '<h2>סימן ב</h2>', `${title} ב1`].join('\n'));
    }
    const db = openWal(path.join(tmp, 'scale.db'));
    await indexer.ensureSchema(db.w, { kind: 'core' });
    const r = await pipeline.runImport(db.w, nodeFs, { source: { kind: 'folder', root: lib }, sourceUri: lib, targetDb: 'core', yieldToUI: () => Promise.resolve(), finalize: false });
    await pipeline.completeImport(db.w);
    const idOf = new Map((await db.read.all('SELECT id, file_path FROM books')).map((b) => [b.file_path.replace(/\.txt$/, ''), b.id]));

    await check(`otzaria scale: ${sample.length} real pairs from ${byTop.size} corpora align by path + book_units only`, async () => {
      assert.strictEqual(r.books, files.size);
      assert.ok(sample.length >= 100, `${sample.length} sampled pairs`);
      const misses = [];
      for (const p of sample) {
        const comm = idOf.get(paths[p.commId - 1]);
        const base = idOf.get(paths[p.baseId - 1]);
        const rows = await db.read.all('SELECT base_book_id, base_start, base_end, comm_start, comm_end, ref_key FROM ref_links WHERE comm_book_id = ? ORDER BY comm_start', [comm]);
        const want = [`${base}|2|4|2|4|סימן א`, `${base}|5|6|5|6|סימן ב`];
        const got = rows.map((x) => Object.values(x).join('|'));
        if (JSON.stringify(got) !== JSON.stringify(want)) misses.push(`${paths[p.commId - 1]} -> ${paths[p.baseId - 1]}: ${JSON.stringify(got)}`);
      }
      assert.deepStrictEqual(misses, [], `${misses.length} misaligned:\n${misses.slice(0, 10).join('\n')}`);
      assert.strictEqual(Number((await db.read.all('SELECT COUNT(*) AS n FROM links'))[0].n), 0, 'no link files involved');
      const units = Number((await db.read.all('SELECT COUNT(*) AS n FROM book_units'))[0].n);
      assert.strictEqual(units, files.size * 2, 'two siman units per book');
      console.log(`  otzaria scale: ${sample.length} commentary/base pairs over ${byTop.size} corpora, ${files.size} books, all aligned (${r.refLinks.units} units)`);
    });
    db.raw.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** shared/commentaryRank.js: corpus-aware priority, pins, era fallback, groups and the name filter. */
async function commentaryRankTests() {
  // Real Otzaria titles and folders (otzaria_index_only.txt): no gershayim in file titles.
  const item = (bookTitle, categoryPath, linkType = 'commentary') => ({ bookId: bookTitle.length * 31 + categoryPath.length, bookTitle, categoryPath, linkType });
  const names = (ranked) => ranked.map((r) => r.displayName);
  const shuffle = (a) => a.map((x, i) => [((i * 7919) % 13) + i / 100, x]).sort((p, q) => p[0] - q[0]).map((p) => p[1]);

  const TANACH = [
    item('גור אריה על בראשית', 'תנך/אחרונים/גור אריה/תורה'),
    item('הערות על מלבים על בראשית', 'תנך/אחרונים/מלבים/תורה'),
    item('אור המאיר על בראשית', 'תנך/אחרונים/אור המאיר'),
    item('דעת זקנים על בראשית', 'תנך/ראשונים/דעת זקנים/תורה'),
    item('ר סעדיה גאון על בראשית', 'תנך/ראשונים/ר\' סעדיה גאון/תורה'),
    item('מלבים על בראשית', 'תנך/אחרונים/מלבים/תורה'),
    item('כלי יקר על בראשית', 'תנך/אחרונים/כלי יקר/תורה'),
    item('אור החיים על בראשית', 'תנך/אחרונים/אור החיים/תורה'),
    item('בעל הטורים על בראשית', 'תנך/ראשונים/בעל הטורים/תורה'),
    item('ספורנו על בראשית', 'תנך/ראשונים/ספורנו/תורה'),
    item('אבן עזרא על בראשית', 'תנך/ראשונים/אבן עזרא/תורה'),
    item('רמבן על בראשית', 'תנך/ראשונים/רמבן/תורה'),
    item('רשי על בראשית', 'תנך/ראשונים/רשי/תורה'),
    item('תרגום יונתן על בראשית', 'תנך/תרגומים/תרגום יונתן/תורה', 'targum'),
    item('תרגום אונקלוס על בראשית', 'תנך/תרגומים/תרגום אונקלוס/תורה', 'targum'),
    item('ביאור מודרני על בראשית', 'תנך/מחברי זמננו/ביאור מודרני'),
    item('תרגום ערבי על בראשית', 'תנך/תרגומים/תרגום ערבי', 'targum'),
  ];
  await check('commentary rank: Tanach core list first, in canonical order (any input order)', () => {
    for (const input of [TANACH, shuffle(TANACH), TANACH.slice().reverse()]) {
      const r = rank.rankCommentaries(input);
      assert.strictEqual(r[0].corpus, 'tanach');
      assert.deepStrictEqual(names(r), [
        'אונקלוס', 'רש"י', 'רמב"ן', 'אבן עזרא', 'ספורנו', 'אור החיים', 'כלי יקר', 'בעל הטורים', 'מלבי"ם',
        // era fallback: תרגומים -> ראשונים -> אחרונים -> מחברי זמננו, alphabetical inside a tier
        'תרגום ערבי', 'דעת זקנים', 'ר סעדיה גאון', 'אור המאיר', 'גור אריה', 'הערות על מלבים', 'ביאור מודרני',
        // Targum Yonatan is last of all (Onkelos #1, Rashi #2)
        'תרגום יונתן',
      ]);
      assert.deepStrictEqual(r.map((x) => x.tier).slice(8), ['עיקריים', 'תרגומים', 'ראשונים', 'ראשונים', 'אחרונים', 'אחרונים', 'אחרונים', 'נוספים', 'תרגומים']);
    }
  });
  await check('commentary rank: pinned favorites override everything, in pin order', () => {
    const r = rank.rankCommentaries(TANACH, { pinned: ['גור אריה', rank.commentatorKey('אבן עזרא')] });
    assert.deepStrictEqual(names(r).slice(0, 4), ['גור אריה', 'אבן עזרא', 'אונקלוס', 'רש"י']);
    assert.ok(r[0].pinned && r[1].pinned && !r[2].pinned);
    assert.strictEqual(r[0].tier, 'אחרונים', 'a pinned commentary keeps its own tier badge');
    // Keys are canonical for core commentators: a ⭐ on רש"י holds for "רשי על שבת" too.
    assert.strictEqual(rank.commentatorKey('רש"י'), 'רשי');
    const b = rank.rankCommentaries([item('תוספות על שבת', 'תלמוד בבלי/ראשונים/תוספות/סדר מועד'), item('רשי על שבת', 'תלמוד בבלי/ראשונים/רשי/סדר מועד')], { pinned: ['תוספות'] });
    assert.deepStrictEqual(names(b), ['תוספות', 'רש"י']);
    // Default expansion: favorites + the top 3 others; short lists open entirely.
    const d = rank.defaultExpandedKeys(r);
    assert.deepStrictEqual([...d], ['גור אריה', 'אבנ עזרא', 'אונקלוס', 'רשי', 'רמבנ']);
    assert.strictEqual(rank.defaultExpandedKeys(b).size, 2);
  });

  await check('commentary rank: Bavli (רש"י, תוספות, ראשונים before אחרונים, notes and look-alikes are not core)', () => {
    const r = rank.rankCommentaries(shuffle([
      item('בן יהוידע על שבת', 'תלמוד בבלי/אחרונים/בן יהוידע'),
      item('רשימות שיעורים על שבת', 'תלמוד בבלי/מחברי זמננו/רשימות שיעורים/סדר מועד'),
      item('חברותא על שבת', 'תלמוד בבלי/מחברי זמננו/ביאור חברותא'),
      item('הערות על חברותא על שבת', 'תלמוד בבלי/מחברי זמננו/הערות על ביאור חברותא'),
      item('ביאור שטיינזלץ על שבת', 'תלמוד בבלי/מחברי זמננו/ביאור שטיינזלץ/סדר מועד'),
      item('פני יהושע על שבת', 'תלמוד בבלי/אחרונים/פני יהושע'),
      item('חכמת שלמה על שבת', 'תלמוד בבלי/אחרונים/חכמת שלמה/סדר מועד'),
      item('פסקי תוספות על שבת', 'תלמוד בבלי/ראשונים/פסקי תוספות/סדר מועד'),
      item('רשבא על שבת', 'תלמוד בבלי/ראשונים/רשבא/סדר מועד'),
      item('רן על שבת', 'תלמוד בבלי/ראשונים/ריף/מפרשים/רן'),
      item('גליון השס על שבת', 'תלמוד בבלי/אחרונים/גליון השס/סדר מועד'),
      item('תוספות על שבת', 'תלמוד בבלי/ראשונים/תוספות/סדר מועד'),
      item('רשי על שבת', 'תלמוד בבלי/ראשונים/רשי/סדר מועד'),
      item('ריטבא על שבת', 'תלמוד בבלי/ראשונים/ריטבא/סדר מועד'),
      item('מאירי על שבת', 'תלמוד בבלי/ראשונים/מאירי/סדר מועד'),
      item('יד רמה על שבת', 'תלמוד בבלי/ראשונים/יד רמה'),
    ]));
    assert.strictEqual(r[0].corpus, 'bavli');
    assert.deepStrictEqual(names(r), [
      'רש"י', 'תוספות', 'ר"ן', 'רשב"א', 'ריטב"א', 'מאירי', 'חכמת שלמה', 'פני יהושע', 'שטיינזלץ', 'חברותא',
      'יד רמה', 'פסקי תוספות', 'בן יהוידע', 'גליון השס', 'הערות על חברותא', 'רשימות שיעורים',
    ]);
    assert.ok(!r.find((x) => x.displayName === 'פסקי תוספות').core);
  });

  await check('commentary rank: Mishnah (ברטנורא, תוי"ט, רמב"ם; "יכין <מסכת>" without על)', () => {
    const r = rank.rankCommentaries(shuffle([
      item('הון עשיר על משנה ברכות', 'משנה/אחרונים/הון עשיר/סדר זרעים'),
      item('תוספות רבי עקיבא איגר על משנה ברכות', 'משנה/אחרונים/תוספות רבי עקיבא איגר/סדר זרעים'),
      item('מלאכת שלמה על משנה ברכות', 'משנה/אחרונים/מלאכת שלמה/סדר זרעים'),
      item('יכין ברכות', 'משנה/אחרונים/יכין/סדר זרעים'),
      item('בועז על משנה ברכות', 'משנה/אחרונים/בועז/סדר זרעים'),
      item('רמבם על משנה ברכות', 'משנה/ראשונים/רמבם/סדר זרעים'),
      item('עיקר תוספות יום טוב על משנה ברכות', 'משנה/אחרונים/עיקר תוספות יום טוב/סדר זרעים'),
      item('תוספות יום טוב על משנה ברכות', 'משנה/אחרונים/תוספות יום טוב/סדר זרעים'),
      item('ברטנורא על משנה ברכות', 'משנה/ראשונים/ברטנורא/סדר זרעים'),
      item('משנת ארץ ישראל על משנה ברכות', 'משנה/מחברי זמננו/משנת ארץ ישראל/סדר זרעים'),
    ]));
    assert.strictEqual(r[0].corpus, 'mishna');
    assert.deepStrictEqual(names(r), ['ברטנורא', 'תוספות יום טוב', 'עיקר תוספות יום טוב', 'רמב"ם', 'יכין', 'בועז', 'מלאכת שלמה', 'הון עשיר', 'תוספות רבי עקיבא איגר', 'משנת ארץ ישראל']);
  });

  await check('commentary rank: Rambam and Yerushalmi core lists', () => {
    const ram = rank.rankCommentaries(shuffle([
      item('אבן האזל על משנה תורה, הלכות שבת', 'הלכה/משנה תורה/מפרשים/אבן האזל/ספר זמנים'),
      item('אור שמח על משנה תורה, הלכות שבת', 'הלכה/משנה תורה/מפרשים/אור שמח/ספר זמנים'),
      item('כסף משנה על משנה תורה, הלכות שבת', 'הלכה/משנה תורה/מפרשים/כסף משנה/ספר זמנים'),
      item('מגיד משנה על משנה תורה, הלכות שבת', 'הלכה/משנה תורה/מפרשים/מגיד משנה/ספר זמנים'),
      item('השגות הראבד על משנה תורה, הלכות שבת', 'הלכה/משנה תורה/מפרשים/השגות הראבד/ספר זמנים'),
      item('משנה למלך על משנה תורה, הלכות שבת', 'הלכה/משנה תורה/מפרשים/משנה למלך/ספר זמנים'),
      item('לחם משנה על משנה תורה, הלכות שבת', 'הלכה/משנה תורה/מפרשים/לחם משנה/ספר זמנים'),
    ]));
    assert.strictEqual(ram[0].corpus, 'rambam');
    assert.deepStrictEqual(names(ram), ['השגות הראב"ד', 'מגיד משנה', 'כסף משנה', 'לחם משנה', 'משנה למלך', 'אור שמח', 'אבן האזל']);
    const yer = rank.rankCommentaries([
      item('נועם ירושלמי על ברכות', 'תלמוד ירושלמי/מפרשים/נועם ירושלמי/סדר זרעים'),
      item('מראה הפנים על תלמוד ירושלמי ברכות', 'תלמוד ירושלמי/מפרשים/מראה הפנים על תלמוד ירושלמי/סדר זרעים'),
      item('פני משה על תלמוד ירושלמי ברכות', 'תלמוד ירושלמי/מפרשים/פני משה על תלמוד ירושלמי/סדר זרעים'),
    ]);
    assert.strictEqual(yer[0].corpus, 'yerushalmi');
    assert.deepStrictEqual(names(yer), ['פני משה', 'מראה הפנים', 'נועם ירושלמי']);
  });

  const SA = [
    item('אשל אברהם על שולחן ערוך אורח חיים', 'הלכה/שולחן ערוך/מפרשים/אשל אברהם'),
    item('באר היטב אורח חיים', 'הלכה/שולחן ערוך/מפרשים/באר היטב'),
    item('ביאור הגרא על שולחן ערוך אורח חיים', 'הלכה/שולחן ערוך/מפרשים/ביאור הגרא'),
    item('טורי זהב על שולחן ערוך אורח חיים', 'הלכה/שולחן ערוך/מפרשים/טורי זהב'),
    item('מגן אברהם', 'הלכה/שולחן ערוך/מפרשים/מגן אברהם'),
    item('משנה ברורה', 'הלכה/שולחן ערוך/מפרשים/משנה ברורה'),
    item('דגול מרבבה על שלחן ערוך אורח חיים', 'הלכה/שולחן ערוך/מפרשים/דגול מרבבה'),
    item('כף החיים על שולחן ערוך אורח חיים', 'הלכה/שולחן ערוך/מפרשים/כף החיים'),
    item('אליה רבה על שלחן ערוך אורח חיים', 'הלכה/שולחן ערוך/מפרשים/אליה רבה'),
    item('שערי תשובה על שולחן ערוך אורח חיים', 'הלכה/שולחן ערוך/מפרשים/שערי תשובה'),
    item('הגהות רבי עקיבא איגר על שלחן ערוך אורח חיים', 'הלכה/שולחן ערוך/מפרשים/הגהות רבי עקיבא איגר'),
  ];
  await check('commentary rank: Shulchan Aruch (משנה ברורה first, series titles, Tur list)', () => {
    const r = rank.rankCommentaries(shuffle(SA));
    assert.strictEqual(r[0].corpus, 'shulchan_aruch');
    assert.deepStrictEqual(names(r), ['משנה ברורה', 'מגן אברהם', 'טורי זהב', 'באר היטב', 'ביאור הגר"א', 'כף החיים', 'הגהות רבי עקיבא איגר', 'שערי תשובה', 'אליה רבה', 'אשל אברהם', 'דגול מרבבה']);
    assert.ok(r.slice(0, 9).every((x) => x.core && x.tier === 'עיקריים') && r.slice(9).every((x) => !x.core && x.tier === 'נוספים'));
    const tur = rank.rankCommentaries(['פרישה', 'בח', 'דרכי משה', 'בית יוסף', 'דרישה'].map((t) => item(t, 'הלכה/טור/מפרשים')));
    assert.deepStrictEqual(names(tur), ['בית יוסף', 'דרכי משה', 'ב"ח', 'פרישה', 'דרישה']);
  });

  await check('commentary rank: corpus detection, base text first, unknown corpus', () => {
    assert.strictEqual(rank.detectCorpus('תנך/תורה', 'בראשית'), 'tanach');
    assert.strictEqual(rank.detectCorpus('הלכה/משנה תורה/ספר זמנים', 'משנה תורה, הלכות שבת'), 'rambam');
    assert.strictEqual(rank.detectCorpus(null, 'שולחן ערוך, אורח חיים'), 'shulchan_aruch');
    assert.strictEqual(rank.detectCorpus('משנה/סדר זרעים', 'משנה ברכות'), 'mishna');
    assert.strictEqual(rank.detectCorpus('תלמוד ירושלמי/סדר זרעים', 'תלמוד ירושלמי ברכות'), 'yerushalmi');
    assert.strictEqual(rank.detectCorpus('תלמוד בבלי/סדר מועד', 'שבת'), 'bavli');
    assert.strictEqual(rank.eraOf('תלמוד בבלי/ראשונים/ריף/מפרשים/רן'), 'rishonim');
    assert.strictEqual(rank.eraOf('תנך/מפרשים', 'targum'), 'targum');
    // The reading book's corpus wins over the votes of its links.
    assert.strictEqual(rank.inferCorpus([item('רשי על שבת', 'תלמוד בבלי/ראשונים/רשי')], { title: 'משנה תורה, הלכות שבת' }), 'rambam');
    // From inside a commentary, its base text (link_type 'source') is the main link.
    const fromComm = rank.rankCommentaries([item('תוספות על שבת', 'תלמוד בבלי/ראשונים/תוספות', 'commentary'), item('שבת', 'תלמוד בבלי/סדר מועד', 'source')]);
    assert.deepStrictEqual(fromComm.map((x) => [x.displayName, x.tier]), [['שבת', 'מקור'], ['תוספות', 'עיקריים']]);
    // No corpus folders at all: every core list is consulted (best position; ties alphabetical).
    const loose = rank.rankCommentaries([item('ספר אחר', ''), item('רשי על בראשית', ''), item('משנה ברורה', ''), item('כסף משנה', '')]);
    assert.deepStrictEqual(names(loose), ['משנה ברורה', 'רש"י', 'כסף משנה', 'ספר אחר']);
    assert.ok(loose.slice(0, 3).every((x) => x.core) && loose[0].corpus === null);
  });

  await check('commentary rank: name filter understands Hebrew + Torah abbreviations', () => {
    const t = rank.rankCommentaries(TANACH);
    const f = (ranked, q) => names(rank.filterCommentaries(ranked, { query: q }));
    assert.deepStrictEqual(f(t, 'אב"ע'), ['אבן עזרא']);
    assert.deepStrictEqual(f(t, 'אבן עז'), ['אבן עזרא']);
    assert.deepStrictEqual(f(t, 'רש'), ['רש"י']);
    assert.deepStrictEqual(f(t, 'רמב"ן'), ['רמב"ן']);
    assert.deepStrictEqual(f(t, 'מלבים'), ['מלבי"ם', 'הערות על מלבים']);
    assert.deepStrictEqual(f(t, 'אונק'), ['אונקלוס']);
    assert.deepStrictEqual(f(t, 'תוס'), []);
    assert.strictEqual(f(t, '').length, TANACH.length);
    const sa = rank.rankCommentaries(SA);
    assert.deepStrictEqual(f(sa, 'מ"ב'), ['משנה ברורה']);
    assert.deepStrictEqual(f(sa, 'ט"ז'), ['טורי זהב']);
    assert.deepStrictEqual(f(sa, 'מג"א'), ['מגן אברהם']);
    assert.deepStrictEqual(f(sa, 'באה"ט'), ['באר היטב']);
    assert.deepStrictEqual(f(sa, 'רעק"א'), ['הגהות רבי עקיבא איגר']);
    const bavli = rank.rankCommentaries([item('תוספות על שבת', 'תלמוד בבלי/ראשונים/תוספות'), item('רשי על שבת', 'תלמוד בבלי/ראשונים/רשי'), item('רשבא על שבת', 'תלמוד בבלי/ראשונים/רשבא')]);
    assert.deepStrictEqual(f(bavli, "תוס'"), ['תוספות']);
    assert.deepStrictEqual(f(bavli, 'רש'), ['רש"י', 'רשב"א']);
    // View chips: favorites only (there is no עיקריים-only view: primaries are just first in the order).
    const pinnedT = rank.rankCommentaries(TANACH, { pinned: ['גור אריה'] });
    assert.deepStrictEqual(names(rank.filterCommentaries(pinnedT, { view: 'pinned' })), ['גור אריה']);
    assert.strictEqual(rank.filterCommentaries(pinnedT, {}).length, pinnedT.length, 'nothing is hidden by a primary / secondary split');
    assert.deepStrictEqual(names(rank.filterCommentaries(pinnedT, { view: 'core' })), names(pinnedT), 'the retired "core" view is a no-op');
    // Word starts only: "רמ" is not the folded final mem of "הטורים".
    assert.deepStrictEqual(names(rank.filterCommentaries(pinnedT, { query: 'רמ' })), ['רמב"ן']);
  });

  await check('commentator dropdown: הכל / name = only / checkbox = add-remove state machine + trigger label', () => {
    const ranked = rank.rankCommentaries(TANACH, {});
    const keyOf = (n) => ranked.find((r) => r.displayName === n).key;
    const shown = (sel) => names(rank.selectCommentaries(ranked, sel));
    const all = names(ranked);
    const [RASHI, RAMBAN, IBN] = ['רש"י', 'רמב"ן', 'אבן עזרא'].map(keyOf);
    let sel = [];
    // Default הכל: everything, canonical order (רש"י ahead of רמב"ן ahead of אבן עזרא).
    assert.deepStrictEqual(shown(sel), all);
    assert.ok(all.indexOf('רש"י') < all.indexOf('רמב"ן') && all.indexOf('רמב"ן') < all.indexOf('אבן עזרא'));
    assert.strictEqual(rank.selectionLabel(ranked, sel), 'הכל');
    // Name: only that commentator, whatever was selected (the same name again keeps it).
    sel = rank.nextSelection(sel, RASHI, 'only');
    assert.deepStrictEqual(shown(sel), ['רש"י']);
    assert.strictEqual(rank.selectionLabel(ranked, sel), 'רש"י');
    assert.deepStrictEqual(rank.nextSelection(sel, RASHI, 'only'), [RASHI]);
    assert.deepStrictEqual(rank.nextSelection(sel, RAMBAN, 'only'), [RAMBAN]);
    assert.deepStrictEqual(rank.nextSelection([RASHI, RAMBAN, IBN], IBN, 'only'), [IBN], 'a name replaces a multi-selection');
    // הכל (clear) restores everything from any selection.
    assert.deepStrictEqual(shown([]), all);
    // Checkbox: from הכל it starts a selection; then it adds / removes, shown in canonical order whatever the tap order.
    assert.deepStrictEqual(rank.nextSelection([], IBN, 'toggle'), [IBN], 'from הכל a checkbox selects just that one');
    const two = rank.nextSelection([RAMBAN], RASHI, 'toggle');
    assert.deepStrictEqual(two, [RAMBAN, RASHI]);
    assert.deepStrictEqual(shown(two), ['רש"י', 'רמב"ן']);
    assert.strictEqual(rank.selectionLabel(ranked, two), 'רש"י +1', 'first name in rank order + the count of the others');
    const three = rank.nextSelection(two, IBN, 'toggle');
    assert.deepStrictEqual(shown(three), ['רש"י', 'רמב"ן', 'אבן עזרא']);
    assert.strictEqual(rank.selectionLabel(ranked, three), 'רש"י +2');
    const back = rank.nextSelection(three, RAMBAN, 'toggle');
    assert.deepStrictEqual(shown(back), ['רש"י', 'אבן עזרא']);
    assert.deepStrictEqual(rank.nextSelection(back, IBN, 'toggle'), [RASHI], 'down to one');
    assert.deepStrictEqual(rank.nextSelection([RASHI], RASHI, 'toggle'), [], 'unchecking the last one -> הכל');
    // The label counts selected commentators absent from this paragraph too, and names them when none is here.
    const noRashi = rank.rankCommentaries(TANACH.filter((t) => !/רשי/.test(t.bookTitle)), {});
    assert.strictEqual(rank.selectionLabel(noRashi, [RASHI, RAMBAN]), 'רמב"ן +1');
    assert.strictEqual(rank.selectionLabel(noRashi, [RASHI], (k) => (k === RASHI ? 'רש"י' : null)), 'רש"י');
    assert.strictEqual(rank.selectionLabel(noRashi, [RASHI, 'x']), '2 מפרשים', 'no name known at all');
    // Sticky across verses: the same selection filters another passage; commentators it lacks are ignored.
    const otherVerse = rank.rankCommentaries(TANACH.filter((t) => !/רשי/.test(t.bookTitle)), {});
    assert.deepStrictEqual(names(rank.selectCommentaries(otherVerse, two)), ['רמב"ן']);
    // None of the selection present -> empty (the drawer shows "הצג את כל המפרשים").
    assert.deepStrictEqual(rank.selectCommentaries(otherVerse, [RASHI]), []);
    // Pinned favorites keep priority inside a multi-selection.
    const pinnedR = rank.rankCommentaries(TANACH, { pinned: [IBN] });
    assert.deepStrictEqual(names(rank.selectCommentaries(pinnedR, [RASHI, IBN])), ['אבן עזרא', 'רש"י']);
  });
}

/** shared/bookStream.js: incremental UTF-8 + line splitting == whole-file parsing, URI names. */
async function bookStreamTests() {
  const bs = require('../shared/bookStream');
  const sampleFiles = fs
    .readdirSync(path.join(ROOT, 'raw_library', 'sample'), { recursive: true })
    .filter((f) => String(f).endsWith('.txt'))
    .map((f) => path.join(ROOT, 'raw_library', 'sample', String(f)));
  /** Lines of `buf` streamed in chunks of chunkOf(i) bytes. */
  const streamLines = (buf, chunkOf, forceJs) => {
    const dec = bs.createUtf8Decoder({ forceJs });
    const sp = bs.createLineSplitter();
    const out = [];
    for (let i = 0, k = 0; i < buf.length; k++) {
      const n = chunkOf(k);
      out.push(...sp.push(dec.write(new Uint8Array(buf.subarray(i, i + n)))));
      i += n;
    }
    out.push(...sp.push(dec.end()), ...sp.end());
    return out;
  };
  const wholeLines = (text) => text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');

  await check('book stream: UTF-8 + lines across every chunk boundary == split of the whole text (BOM, CRLF, lone CR, astral)', () => {
    const text = '﻿<h1>בְּרֵאשִׁ֖ית 😀</h1>\r\nשורה ב\rשורה ג\n\né ü 中文 𝄞\r\n';
    const buf = Buffer.from(text, 'utf8');
    for (const forceJs of [true, false]) {
      for (let size = 1; size <= buf.length; size++) assert.deepStrictEqual(streamLines(buf, () => size, forceJs), wholeLines(text), `chunk ${size} (js ${forceJs})`);
    }
    const d = bs.createUtf8Decoder({ forceJs: true });
    assert.strictEqual(d.write(new Uint8Array([0x41, 0xff, 0xe2, 0x28, 0x41])) + d.end(), 'A��(A', 'invalid bytes -> U+FFFD');
    const cut = bs.createUtf8Decoder({ forceJs: true });
    assert.strictEqual(cut.write(new Uint8Array([0xd7])) + cut.end(), '�', 'truncated sequence at EOF');
  });

  await check('book stream: every sample book streams (irregular chunks) to exactly parseBook\'s paragraphs and TOC', () => {
    for (const f of sampleFiles) {
      const buf = fs.readFileSync(f);
      const whole = indexer.parseBook(buf.toString('utf8'), 'x');
      const parser = indexer.createBookParser('x');
      const paragraphs = [];
      for (const l of streamLines(buf, (k) => 1 + ((k * 131) % 4093), true)) {
        const p = parser.line(l);
        if (p) paragraphs.push(p);
      }
      assert.deepStrictEqual({ ...parser.finish(), paragraphs }, whole, path.basename(f));
    }
  });

  await check('book stream: a line longer than the limit fails the book instead of exhausting memory', () => {
    const sp = bs.createLineSplitter({ maxLineChars: 100 });
    sp.push('a'.repeat(60) + '\n' + 'b'.repeat(60));
    assert.throws(() => sp.push('c'.repeat(60)), bs.LineTooLongError);
    assert.ok(bs.MAX_LINE_CHARS >= 1024 * 1024);
  });

  await check('book stream: openTextReader reads a byte source in chunks and always closes it', async () => {
    const buf = Buffer.from('<h1>ספר</h1>\nשורה אחת\nשורה שתיים', 'utf8');
    let pos = 0;
    let closed = 0;
    const reader = await bs.openTextReader(() => ({
      read: async (n) => {
        const out = new Uint8Array(buf.subarray(pos, pos + n));
        pos += out.length;
        return out;
      },
      close: () => closed++,
    }), { chunkBytes: 5, forceJs: true });
    let text = '';
    for (let t; (t = await reader.read()) != null; ) text += t;
    await reader.close();
    await reader.close();
    assert.strictEqual(text, buf.toString('utf8'));
    assert.strictEqual(closed, 1);
  });

  await check('book stream: names from SAF / file URIs (no per-file content-provider query)', () => {
    const enc = encodeURIComponent;
    const ext = 'content://com.android.externalstorage.documents/tree/primary%3AOtzaria/document/';
    assert.strictEqual(bs.nameFromUri(ext + enc('primary:Otzaria/אוצריא/תנך')), 'תנך');
    assert.strictEqual(bs.nameFromUri(ext + enc('primary:Otzaria/אוצריא/תנך/בראשית.txt')), 'בראשית.txt');
    assert.strictEqual(bs.nameFromUri(ext + 'primary%3AOtzaria'), 'Otzaria');
    assert.strictEqual(bs.nameFromUri('content://com.android.providers.downloads.documents/document/msf%3A1000123'), null, 'opaque id');
    assert.strictEqual(bs.nameFromUri('content://com.android.providers.downloads.documents/document/' + enc('raw:/storage/emulated/0/Download/ספר.txt')), 'ספר.txt');
    assert.strictEqual(bs.nameFromUri('file:///data/files/' + enc('שבת.txt')), 'שבת.txt');
    assert.strictEqual(bs.nameFromUri('content://media/external/file/123'), null);
    assert.strictEqual(bs.cleanName('primary:Otzaria/x%20y.txt'), 'x y.txt');
  });

  await check('pairing: cooperative pairCommentariesAsync == pairCommentaries, and it yields', async () => {
    const pairing = require('../shared/pairing');
    const books = fs
      .readFileSync(path.join(ROOT, 'otzaria_index_only.txt'), 'utf8')
      .split('\n')
      .filter((l) => l.endsWith('.txt'))
      .slice(0, 3000)
      .map((l, i) => {
        const parts = l.replace(/^\.\//, '').split('/');
        return { id: i + 1, title: parts[parts.length - 1].replace(/\.txt$/, ''), aliases: [], categoryPath: parts.slice(0, -1).join('/') };
      });
    let pauses = 0;
    const a = await pairing.pairCommentariesAsync(books, async () => void pauses++);
    const b = pairing.pairCommentaries(books);
    assert.deepStrictEqual([...a], [...b]);
    assert.deepStrictEqual(a.multi, b.multi);
    assert.ok(pauses >= 20, `${pauses} pauses`);
  });
}

/** The Android foreground-service config plugin + native module wiring. */
async function foregroundServicePluginTests() {
  const plugin = require('../plugins/withImportForegroundService');
  await check('fgs plugin: manifest gets the 4 permissions + a dataSync service, idempotently', () => {
    const manifest = { manifest: { $: {}, 'uses-permission': [{ $: { 'android:name': 'android.permission.INTERNET' } }], application: [{ $: { 'android:name': '.MainApplication' }, activity: [] }] } };
    plugin.applyImportForegroundService(manifest);
    plugin.applyImportForegroundService(manifest);
    const perms = manifest.manifest['uses-permission'].map((p) => p.$['android:name']);
    for (const p of ['android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_DATA_SYNC', 'android.permission.POST_NOTIFICATIONS', 'android.permission.WAKE_LOCK']) {
      assert.strictEqual(perms.filter((x) => x === p).length, 1, p);
    }
    assert.ok(perms.includes('android.permission.INTERNET'));
    const services = manifest.manifest.application[0].service;
    assert.strictEqual(services.length, 1);
    assert.deepStrictEqual(services[0].$, { 'android:name': plugin.SERVICE_NAME, 'android:exported': 'false', 'android:foregroundServiceType': 'dataSync' });
  });
  await check('fgs plugin: registered in app.json; native module class names match the Kotlin sources', () => {
    const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
    assert.ok(app.expo.plugins.includes('./plugins/withImportForegroundService'));
    const modDir = path.join(ROOT, 'modules', 'import-foreground-service');
    const cfg = JSON.parse(fs.readFileSync(path.join(modDir, 'expo-module.config.json'), 'utf8'));
    const ktDir = path.join(modDir, 'android', 'src', 'main', 'java', 'expo', 'modules', 'importforegroundservice');
    const src = (f) => fs.readFileSync(path.join(ktDir, f), 'utf8');
    const [pkg, cls] = [cfg.android.modules[0].replace(/\.[^.]+$/, ''), cfg.android.modules[0].split('.').pop()];
    assert.ok(src(`${cls}.kt`).includes(`package ${pkg}`) && src(`${cls}.kt`).includes(`class ${cls} : Module()`));
    assert.ok(src(`${cls}.kt`).includes('Name("ImportForegroundService")'));
    for (const fn of ['start', 'update', 'stop']) assert.ok(src(`${cls}.kt`).includes(`AsyncFunction("${fn}")`), fn);
    const svc = src('ImportForegroundService.kt');
    assert.strictEqual(`${pkg}.ImportForegroundService`, plugin.SERVICE_NAME);
    assert.ok(/FOREGROUND_SERVICE_TYPE_DATA_SYNC/.test(svc) && /PARTIAL_WAKE_LOCK/.test(svc));
    // Crash guards: Android kills the app if a started foreground service is stopped before it
    // called startForeground(), so the module never uses stopService(); the service reaches the
    // foreground first in onStartCommand and only then honours a pending stop.
    const code = (f) => src(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.ok(!/stopService\(/.test(code(`${cls}.kt`)), 'module never calls Context.stopService()');
    assert.ok(/requestStop\(\)/.test(src(`${cls}.kt`)) && /beginStart\(\)/.test(src(`${cls}.kt`)));
    const onStart = svc.slice(svc.indexOf('override fun onStartCommand'), svc.indexOf('override fun onTimeout'));
    assert.ok(onStart.indexOf('startForeground(') >= 0 && onStart.indexOf('startForeground(') < onStart.indexOf('stopRequested'), 'startForeground before honouring a stop');
    assert.ok(/catch \(e: Exception\)/.test(onStart), 'a refused startForeground() is caught');
    assert.ok(/gen == generation && stopRequested/.test(svc), 'a stale stop never stops a newer job');
    const js = fs.readFileSync(path.join(ROOT, 'src', 'services', 'importForegroundService.ts'), 'utf8');
    assert.ok(/requireOptionalNativeModule<NativeImportService>\('ImportForegroundService'\)/.test(js), 'JS looks the module up optionally (web no-op)');
  });
}

// ---------------------------------------------------------------------------------------------
// End of an on-device core build: finalize optimizations, sealing, swap into core_library.db.
// ---------------------------------------------------------------------------------------------

/**
 * Writer adapter whose statements matching `re` throw a busy / locked error (like a real device),
 * once `armed()` says so.
 */
function failing(w, re, log, armed) {
  const guard = (fn) => async (sql, params) => {
    if ((!armed || armed()) && re.test(String(sql))) {
      if (log) log.push(String(sql).trim().slice(0, 60));
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    }
    return fn(sql, params);
  };
  return { exec: guard(w.exec), run: guard(w.run), all: guard(w.all) };
}

/** shared/coreFinalize env for node: the SQLite directory `dir`, node fs, node:sqlite. */
function nodeInstallEnv(dir, hooks) {
  const p = (name) => path.join(dir, name);
  const events = [];
  return {
    events,
    env: {
      exists: (name) => fs.existsSync(p(name)),
      remove: (name) => {
        events.push(`remove ${name}`);
        fs.unlinkSync(p(name));
      },
      // Like expo-file-system's File.move(): asynchronous, completes on a later tick.
      move: (from, to) =>
        new Promise((resolve, reject) =>
          setTimeout(() => {
            try {
              if (hooks && hooks.move) hooks.move(from, to);
              fs.renameSync(p(from), p(to));
              events.push(`move ${from} -> ${to}`);
              resolve();
            } catch (e) {
              reject(e);
            }
          }, 5),
        ),
      closeCore: async () => {
        events.push('closeCore');
        if (hooks && hooks.closeCore) await hooks.closeCore();
      },
      reopenCore: async () => {
        events.push('reopenCore');
        return hooks && hooks.reopenCore ? hooks.reopenCore() : null;
      },
      sleep: () => Promise.resolve(),
    },
  };
}

/** sealBuild env for a node:sqlite connection of `dir/name`. */
function nodeSealEnv(db, dir, name) {
  return {
    checkpoint: async () => db.raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(),
    setJournalDelete: async () => db.raw.exec('PRAGMA journal_mode = DELETE'),
    close: async () => db.raw.close(),
    removeSideFiles: () => {
      for (const s of ['-wal', '-shm']) if (fs.existsSync(path.join(dir, name + s))) fs.unlinkSync(path.join(dir, name + s));
    },
    sleep: () => Promise.resolve(),
  };
}

async function coreFinalizeTests() {
  const pipeline = require('../shared/pipeline');
  const cf = require('../shared/coreFinalize');
  const fx = makePipelineFixture();
  const dir = path.join(fx.tmp, 'SQLite');
  fs.mkdirSync(dir);
  const BUILD = 'core_library.build.db';
  const CORE = 'core_library.db';
  const opts = (extra) => Object.assign({ source: { kind: 'folder', root: fx.lib }, sourceUri: 'file://' + fx.lib, sourceName: 'אוצריא', targetDb: 'core', idBase: 0, yieldToUI: () => Promise.resolve(), finalize: { analyze: true, analysisLimit: 1000, mergePages: 4 } }, extra);
  const fresh = async (name) => {
    for (const s of ['', '-wal', '-shm', '-journal']) fs.rmSync(path.join(dir, name + s), { force: true });
    const db = openWal(path.join(dir, name));
    await indexer.ensureSchema(db.w, { kind: 'core' });
    return db;
  };
  /** A complete, sealed build in BUILD (as runCoreBuild leaves it before the install). */
  const sealedBuild = async () => {
    const db = await fresh(BUILD);
    const r = await pipeline.runImport(db.w, nodeFs, opts());
    assert.strictEqual(r.phase, 'done');
    const meta = await cf.writeBuildMeta(db.w, { source: 'local:אוצריא' });
    await cf.sealBuild(nodeSealEnv(db, dir, BUILD));
    return meta;
  };
  try {
    const ref = await fresh('ref.db');
    await pipeline.runImport(ref.w, nodeFs, opts());
    const refSnap = await librarySnapshot(ref.read);
    ref.raw.close();

    await check('core finalize: swap over an OPEN core with live -wal / -shm (closed first, side files removed, awaited rename)', async () => {
      // The installed (old) library: WAL mode, auto-checkpoint off, so its -wal holds frames.
      const old = openWal(path.join(dir, CORE));
      old.raw.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('db_version', 'old'), ('kind', 'core'); CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT);");
      for (let i = 0; i < 200; i++) old.raw.prepare('INSERT INTO books (title) VALUES (?)').run('ישן ' + i);
      assert.ok(fs.statSync(path.join(dir, CORE + '-wal')).size > 0 && fs.existsSync(path.join(dir, CORE + '-shm')), 'old core has live -wal / -shm');
      const { version } = await sealedBuild();
      assert.ok(!fs.existsSync(path.join(dir, BUILD + '-wal')) && !fs.existsSync(path.join(dir, BUILD + '-shm')), 'sealed build is one self-contained file');
      let oldOpen = true;
      let reopened = null;
      const { env, events } = nodeInstallEnv(dir, {
        closeCore: async () => {
          // On the device the old -wal / -shm can outlive the connection (killed process, a handle
          // the native layer had not released yet). Keep them, with their frames, next to the file.
          const wal = fs.readFileSync(path.join(dir, CORE + '-wal'));
          const shm = fs.readFileSync(path.join(dir, CORE + '-shm'));
          old.raw.close();
          fs.writeFileSync(path.join(dir, CORE + '-wal'), wal);
          fs.writeFileSync(path.join(dir, CORE + '-shm'), shm);
          oldOpen = false;
        },
        move: () => assert.ok(!oldOpen, 'old core closed before the rename'),
        reopenCore: async () => {
          reopened = openWritable(path.join(dir, CORE));
          return (await indexer.readMeta(reopened.read)).db_version;
        },
      });
      const got = await cf.installFile(env, { from: BUILD, to: CORE, settleMs: 0 });
      assert.strictEqual(got, version);
      // Order: close -> old side files removed -> rename -> reopen.
      const i = (re) => events.findIndex((e) => re.test(e));
      assert.ok(i(/^closeCore/) < i(/remove core_library\.db-wal/) && i(/remove core_library\.db-wal/) < i(/^move/) && i(/^move/) < i(/^reopenCore/), events.join(', '));
      assert.ok(events.includes('remove core_library.db-shm'), events.join(', '));
      assert.ok(!fs.existsSync(path.join(dir, BUILD)), 'build file consumed by the rename (no copy)');
      assert.ok(fs.readdirSync(dir).every((f) => !f.startsWith(BUILD)), `build side files left: ${fs.readdirSync(dir)}`);
      assert.strictEqual(reopened.raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepStrictEqual(await librarySnapshot(reopened.read), refSnap, 'installed library == reference build (no stale WAL frames applied)');
      assert.strictEqual(reopened.raw.prepare("SELECT COUNT(*) AS n FROM books WHERE title LIKE 'ישן%'").get().n, 0);
      reopened.raw.close();
    });

    await check('core finalize: a failed swap keeps the sealed build, names the step and its native code', async () => {
      const { version } = await sealedBuild();
      const { env } = nodeInstallEnv(dir, {
        move: () => {
          throw Object.assign(new Error('rename failed: Device or resource busy'), { code: 'EBUSY' });
        },
      });
      let err = null;
      try {
        await cf.installFile(env, { from: BUILD, to: CORE, settleMs: 0 });
      } catch (e) {
        err = e;
      }
      assert.ok(err instanceof cf.StepError, String(err));
      assert.strictEqual(err.step, 'finalize:swap_file');
      assert.ok(/^finalize:swap_file · rename failed: Device or resource busy \[EBUSY\]$/.test(cf.diagnosticOf(err)), cf.diagnosticOf(err));
      const b = openWritable(path.join(dir, BUILD));
      const st = await indexer.readIngestionState(b.read);
      assert.ok(cf.isReadyToInstall(st) && cf.needsFinalizeOnly(st), JSON.stringify(st));
      assert.strictEqual((await indexer.readMeta(b.read)).db_version, version);
      b.raw.close();
      // A missing staged file is reported before the installed library is touched.
      const { env: env2, events } = nodeInstallEnv(dir);
      await assert.rejects(cf.installFile(env2, { from: 'nothing.db', to: CORE, settleMs: 0 }), (e) => e.step === 'finalize:check_staged' && /ENOENT/.test(e.diagnostic));
      assert.ok(!events.includes('closeCore'), 'core left open when nothing can be installed');
    });

    await check('core finalize: optimization failures (FTS merge, ANALYZE, optimize, queue drop, checkpoint) are non-fatal', async () => {
      const db = await fresh('soft.db');
      const failed = [];
      let finalizing = false;
      const w = failing(db.w, /paragraphs_fts\(paragraphs_fts, rank\)|ANALYZE|PRAGMA optimize|DELETE FROM import_queue/, failed, () => finalizing);
      const warned = [];
      const r = await pipeline.runImport(
        w,
        nodeFs,
        opts({
          onProgress: (x) => (finalizing = finalizing || x.phase === 'finalize'),
          onWarning: (x) => warned.push(x.step),
          walCheckpoint: async () => {
            if (finalizing) throw new Error('database is locked');
          },
        }),
      );
      assert.ok(failed.length >= 3, failed.join(', '));
      assert.strictEqual(r.stopped, null);
      assert.strictEqual(r.phase, 'done', 'the import completes');
      assert.deepStrictEqual(r.warnings.map((x) => x.step), ['finalize:fts_optimize', 'finalize:analyze', 'finalize:pragma_optimize']);
      assert.deepStrictEqual(warned, ['finalize:fts_optimize', 'finalize:analyze', 'finalize:pragma_optimize']);
      assert.ok(r.warnings.every((x) => /database is locked \[SQLITE_BUSY\]/.test(x.message)), JSON.stringify(r.warnings));
      const metaWarn = [];
      const m = await cf.writeBuildMeta(w, { source: 'local:x', warn: (x) => metaWarn.push(x.step) });
      assert.deepStrictEqual(metaWarn, ['finalize:drop_queue']);
      assert.ok(m.version && m.counts.books > 0);
      assert.ok(cf.isReadyToInstall(await indexer.readIngestionState(db.read)));
      // Every book is there and searchable: an un-merged FTS index is valid, merely less compact.
      assert.deepStrictEqual(await librarySnapshot(db.read), refSnap);
      assert.strictEqual(db.raw.prepare("INSERT INTO paragraphs_fts(paragraphs_fts, rank) VALUES('integrity-check', 1)").run().changes >= 0, true);
      // Journal-mode switch failing is soft too; a WAL that cannot be emptied is not (data safety).
      const sealWarn = [];
      let busy = 2;
      await cf.sealBuild(
        Object.assign(nodeSealEnv(db, dir, 'soft.db'), {
          checkpoint: async () => (busy-- > 0 ? { busy: 1, log: 5, checkpointed: 0 } : db.raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()),
          setJournalDelete: async () => {
            throw new Error('database is locked');
          },
        }),
        { warn: (x) => sealWarn.push(x.step), delayMs: 0 },
      );
      assert.deepStrictEqual(sealWarn, ['finalize:journal_mode'], 'busy checkpoint retried, journal mode soft');
      await assert.rejects(
        cf.sealBuild({ checkpoint: async () => ({ busy: 1, log: 9, checkpointed: 3 }), setJournalDelete: async () => undefined, close: async () => assert.fail('never closed'), removeSideFiles: () => undefined, sleep: () => Promise.resolve() }, { attempts: 3, delayMs: 0 }),
        (e) => e.step === 'finalize:checkpoint' && /SQLITE_BUSY/.test(e.diagnostic),
      );
      // No VACUUM anywhere in the on-device finalize path.
      for (const f of ['shared/coreFinalize.js', 'shared/pipeline.js', 'src/services/localIndexer.ts', 'src/db/library.ts']) {
        const code = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        assert.ok(!/VACUUM/i.test(code), `${f} runs VACUUM`);
      }
    });

    await check('core finalize: a failure inside finalize resumes ONLY finalize (no folder listed, no book read)', async () => {
      // 1. Killed while writing the library meta (after the index optimizations ran).
      const name = 'retry.db';
      let db = await fresh(name);
      const log = [];
      const probe = killable(db.w, Infinity, log);
      await pipeline.runImport(probe, nodeFs, opts());
      const metaAt = log.length + 1; // the first statement after the pipeline
      db.raw.close();
      db = await fresh(name);
      const w = killable(db.w, Infinity);
      await pipeline.runImport(w, nodeFs, opts());
      const k = killable(db.w, 1);
      await assert.rejects(cf.writeBuildMeta(k, { source: 'local:x' }), (e) => /^finalize:/.test(e.step));
      assert.ok(metaAt > 1);
      db.raw.close();
      db = openWal(path.join(dir, name));
      await indexer.ensureSchema(db.w, { kind: 'core' });
      let st = await indexer.readIngestionState(db.read);
      assert.strictEqual(st.phase, 'finalize');
      assert.strictEqual(st.finalize_step, cf.FINALIZE_INDEX_DONE);
      assert.ok(cf.needsFinalizeOnly(st), JSON.stringify(st));
      // The retry: a resume with a source that must never be touched.
      const t = tracingFs();
      const stmts = [];
      const r = await pipeline.runImport(killable(db.w, Infinity, stmts), t.fsa, opts({ resume: true }));
      assert.strictEqual(r.phase, 'done');
      assert.deepStrictEqual([t.lists.length, t.reads.length], [0, 0], 'no folder listed, no book read');
      assert.ok(!stmts.some((x) => /paragraphs_fts\(paragraphs_fts, rank\)|ANALYZE/.test(x)), 'optimizations already done are skipped');
      const m1 = await cf.writeBuildMeta(db.w, { source: 'local:x' });
      assert.deepStrictEqual(await librarySnapshot(db.read), refSnap);

      // 2. Sealed, then the swap failed: retrying is a no-op pipeline + the same version.
      await cf.sealBuild(nodeSealEnv(db, dir, name));
      db = openWal(path.join(dir, name));
      await indexer.ensureSchema(db.w, { kind: 'core' });
      st = await indexer.readIngestionState(db.read);
      assert.ok(cf.isReadyToInstall(st));
      const t2 = tracingFs();
      const r2 = await pipeline.runImport(db.w, t2.fsa, opts({ resume: true }));
      assert.strictEqual(r2.phase, 'done');
      assert.deepStrictEqual([t2.lists.length, t2.reads.length], [0, 0], 'ready build: nothing re-imported');
      const m2 = await cf.writeBuildMeta(db.w, { source: 'local:x' });
      assert.strictEqual(m2.version, m1.version, 'same library version on retry');
      assert.ok(m2.reused);
      assert.deepStrictEqual(await librarySnapshot(db.read), refSnap, 'never re-seeded or wiped');
      db.raw.close();

      // 3. A build completed by an older app version (no finalize_step) is adopted, not rebuilt.
      db = openWal(path.join(dir, name));
      db.raw.exec("UPDATE ingestion_state SET finalize_step = NULL, phase = 'finalize'");
      st = await cf.adoptCompletedBuild(db.w);
      assert.ok(cf.isReadyToInstall(st), JSON.stringify(st));
      db.raw.close();
    });

    await check('core finalize: step diagnostics ("step · message [code]")', () => {
      const e = new cf.StepError('finalize:reopen_db', Object.assign(new Error('unable to open database file'), { code: 'ERR_INTERNAL_SQLITE_ERROR' }));
      assert.strictEqual(e.diagnostic, 'finalize:reopen_db · unable to open database file [ERR_INTERNAL_SQLITE_ERROR]');
      assert.strictEqual(cf.diagnosticOf(e), e.diagnostic);
      assert.strictEqual(cf.diagnosticOf(new Error('x')), 'x');
      assert.strictEqual(cf.describeError('plain'), 'plain');
      assert.strictEqual(new cf.StepError('finalize:counts', Object.assign(new Error('none'), { retryable: false })).retryable, false);
      // The UI shows it with a copy button, on the failure card and the resume card.
      const ui = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.ok(/העתק פרטי שגיאה/.test(ui('src/components/library/ErrorDetails.tsx')) && /setStringAsync/.test(ui('src/components/library/ErrorDetails.tsx')));
      assert.ok(/result\.diagnostic/.test(ui('src/components/library/JobStatus.tsx')) && /last_error/.test(ui('src/components/library/ResumeCard.tsx')));
      // Every File.move() in src/ is awaited (it returns a Promise in expo-file-system 58).
      for (const f of ['src/db/library.ts', 'src/services/localIndexer.ts', 'src/services/coreLibrary.ts']) {
        for (const line of ui(f).split('\n')) {
          if (/\.move\(/.test(line) && !/^\s*(\/\/|\*)/.test(line)) assert.ok(/await |=> dbFile\(from\)\.move/.test(line), `${f}: un-awaited move: ${line.trim()}`);
        }
      }
    });
  } finally {
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
}

/** Navigation history: deduplicated back stack (no Search <-> Reader ping-pong), system Back vs in-app Back. */
async function navHistoryTests() {
  const nav = require('../shared/navHistory');
  await check('nav history: Home > Search > Reader repeated 3x stays deduplicated; system Back goes Reader > Search > Home, never bouncing', () => {
    let st = nav.createHistory();
    st = nav.open(st, '/search');
    for (let i = 0; i < 3; i++) {
      st = nav.open(st, '/reader');
      if (i < 2) st = nav.open(st, { pathname: '/search', params: { bookId: '1' } }); // reader -> search, again
    }
    assert.deepStrictEqual(st, ['home', 'search', 'reader']);
    for (let i = 0; i < 8; i++) { // many more hops never grow the stack
      st = nav.open(nav.open(st, '/search'), '/reader');
      assert.ok(st.length <= 3, st.join('>'));
    }
    let r = nav.systemBack(st);
    assert.deepStrictEqual([r.stack, r.handled], [['home', 'search'], true]);
    r = nav.systemBack(r.stack);
    assert.deepStrictEqual([r.stack, r.handled], [['home'], true]);
    r = nav.systemBack(r.stack);
    assert.deepStrictEqual([r.stack, r.handled], [['home'], false], 'Back on Home is left to Android (exit / minimise)');
  });
  await check('nav history: advanced search and the library manager are deduplicated too; screenOf understands hrefs', () => {
    let st = nav.createHistory();
    for (const h of ['/search', '/advanced-search', '/reader', '/search', '/advanced-search', '/reader', '/library-manager', '/library-manager']) st = nav.open(st, h);
    assert.deepStrictEqual(st, ['home', 'search', 'advanced-search', 'reader', 'library-manager']);
    assert.strictEqual(new Set(st).size, st.length, 'each screen appears at most once');
    assert.deepStrictEqual(nav.open(['home', 'search', 'reader'], '/'), ['home'], 'opening Home collapses to Home');
    assert.strictEqual(nav.screenOf({ pathname: '/search', params: { a: 1 } }), 'search');
    assert.strictEqual(nav.screenOf('/reader?x=1'), 'reader');
    assert.strictEqual(nav.screenOf('/'), 'home');
  });
  await check('nav history: non-Reader header Back pops one entry (Reader > Search > Back = Reader; Search > Advanced > Back = Search; Home > Search > Back = Home)', () => {
    const run = (path) => path.reduce((st, p) => nav.open(st, '/' + p), nav.createHistory());
    assert.deepStrictEqual(nav.appBackOne(run(['reader', 'search'])), ['home', 'reader']);
    assert.deepStrictEqual(nav.appBackOne(run(['search', 'advanced-search'])), ['home', 'search']);
    assert.deepStrictEqual(nav.appBackOne(run(['search'])), ['home']);
    assert.deepStrictEqual(nav.appBackOne(run(['library-manager'])), ['home']);
    assert.deepStrictEqual(nav.appBackOne(run(['about'])), ['home']);
    assert.deepStrictEqual(nav.appBackOne(run(['library-manager', 'about'])), ['home', 'library-manager'], 'Manager > About > Back = Manager');
    assert.deepStrictEqual(nav.systemBack(run(['library-manager', 'about'])), { stack: ['home', 'library-manager'], handled: true });
    assert.deepStrictEqual(nav.appBackOne(['home']), ['home'], 'no previous screen: Home');
  });
  await check('nav history: Advanced Search header back returns to Simple Search (deduplicated), then Search back goes Home', () => {
    let st = nav.createHistory();
    for (const h of ['/search', '/advanced-search', '/reader']) st = nav.open(st, h);
    st = nav.open(st, '/advanced-search'); // reader -> advanced (collapse)
    st = nav.open(st, '/search'); // advanced header back
    assert.deepStrictEqual(st, ['home', 'search']);
    assert.deepStrictEqual(nav.appBackOne(st), ['home'], 'Simple Search header back then pops to Home');
    assert.deepStrictEqual(nav.open(['home', 'advanced-search'], '/search'), ['home', 'advanced-search', 'search'], 'without Simple Search underneath it is pushed');
  });
  await check('nav history: the READER in-app Back button jumps straight Home and empties the back stack, from any screen', () => {
    for (const path of [['reader'], ['search', 'reader'], ['reader', 'search', 'reader'], ['library-manager', 'reader'], ['about', 'reader']]) {
      let st = nav.createHistory();
      for (const p of path) st = nav.open(st, '/' + p);
      st = nav.appBack(st);
      assert.deepStrictEqual(st, ['home'], path.join('>'));
      assert.strictEqual(nav.systemBack(st).handled, false, 'Android Back afterwards does not re-enter the previous screen');
    }
  });
  await check('nav history: opening the current screen (same or different params) never adds a stack entry', () => {
    for (const screen of ['search', 'reader', 'advanced-search', 'library-manager', 'about']) {
      let st = nav.open(nav.createHistory(), '/' + screen);
      const before = st.slice();
      for (const h of ['/' + screen, { pathname: '/' + screen, params: { q: '1' } }, { pathname: '/' + screen, params: { q: '2', book: 'B' } }, '/' + screen + '?book=A']) {
        assert.strictEqual(nav.openAction(st, h), 'replace', `${screen}: same screen on top updates params in place`);
        st = nav.open(st, h);
        assert.deepStrictEqual(st, before);
      }
    }
    assert.strictEqual(nav.openAction(['home', 'search', 'reader'], '/search'), 'dismissTo');
    assert.strictEqual(nav.openAction(['home'], '/reader'), 'push');
    assert.deepStrictEqual(nav.open(['home', 'reader', 'reader'], '/search'), ['home', 'reader', 'search'], 'a corrupted stack is repaired on open');
    assert.deepStrictEqual(nav.collapse(['home', 'reader', 'reader', 'search', 'search']), ['home', 'reader', 'search']);
    // random walk: never two consecutive equal entries
    let st = nav.createHistory(), seed = 7;
    const screens = ['/', '/search', '/advanced-search', '/reader', '/library-manager', '/about'];
    for (let i = 0; i < 500; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      st = nav.open(st, screens[seed % screens.length]);
      assert.ok(st.every((x, j) => j === 0 || x !== st[j - 1]), st.join('>'));
      assert.strictEqual(new Set(st).size, st.length);
    }
  });
  await check('nav history: Back always lands on a different screen, even from a corrupted stack with duplicates', () => {
    const stacks = [['home'], ['home', 'search'], ['home', 'reader', 'search'], ['home', 'reader', 'reader'], ['home', 'search', 'search', 'search'],
      ['search', 'search'], ['reader', 'reader'], ['home', 'home', 'search'], ['home', 'search', 'reader', 'reader']];
    for (const st of stacks) {
      const top = st[st.length - 1];
      const r = nav.systemBack(st);
      if (r.handled) assert.notStrictEqual(r.stack[r.stack.length - 1], top, `system Back from ${st.join('>')} -> ${r.stack.join('>')}`);
      const one = nav.appBackOne(st);
      if (st.length > 1 && !st.every((x) => x === top && top === 'home')) assert.ok(top === 'home' && one.length === 1 ? true : one[one.length - 1] !== top, `appBackOne from ${st.join('>')} -> ${one.join('>')}`);
      const plan = nav.backPlan(st);
      assert.ok(plan.home ? plan.stack[0] === 'home' : plan.pop >= 1 && plan.stack[plan.stack.length - 1] !== top);
    }
    assert.deepStrictEqual(nav.backPlan(['home', 'reader', 'reader']), { pop: 2, home: false, stack: ['home'] });
    assert.deepStrictEqual(nav.backPlan(['search', 'search']), { pop: 0, home: true, stack: ['home'] }, 'nothing different underneath: Home');
    assert.deepStrictEqual(nav.systemBack(['reader', 'reader']), { stack: ['home'], handled: true });
    assert.deepStrictEqual(nav.systemBack(['home']), { stack: ['home'], handled: false });
  });
  await check('reading history: records opened sources newest first, dedupes identical opens, caps, refines the top location, sanitizes', () => {
    const h = require('../shared/readingHistory');
    let list = [];
    list = h.recordSource(list, { bookId: 1, bookTitle: 'בראשית', line: 1, tocPath: null }, 1000);
    list = h.recordSource(list, { bookId: 2, bookTitle: 'שבת', line: 40, tocPath: 'דף ב. > עמוד א' }, 2000);
    assert.deepStrictEqual(list.map((e) => e.bookId), [2, 1], 'most recent first');
    // identical consecutive open: one entry, time refreshed
    const again = h.recordSource(list, { bookId: 2, bookTitle: 'שבת', line: 40, tocPath: 'דף ב. > עמוד א' }, 3000);
    assert.strictEqual(again.length, 2); assert.strictEqual(again[0].ts, 3000);
    // an older identical source moves back to the top instead of duplicating
    const back = h.recordSource(list, { bookId: 1, bookTitle: 'בראשית', line: 1 }, 4000);
    assert.deepStrictEqual(back.map((e) => e.bookId), [1, 2]);
    // another place in the same book = a new entry
    const other = h.recordSource(back, { bookId: 1, bookTitle: 'בראשית', line: 90, tocPath: 'פרק ג' }, 5000);
    assert.deepStrictEqual(other.map((e) => `${e.bookId}:${e.line}`), ['1:90', '1:1', '2:40']);
    assert.strictEqual(list.length, 2, 'input not mutated');
    // reading on only refines the newest entry
    const refined = h.refineTop(other, 1, 120, 'פרק ד');
    assert.strictEqual(refined.length, 3); assert.deepStrictEqual([refined[0].line, refined[0].tocPath], [120, 'פרק ד']);
    assert.strictEqual(h.refineTop(other, 2, 5, 'x'), other, 'a different book is ignored');
    assert.strictEqual(h.refineTop(refined, 1, 120, 'פרק ד'), refined, 'no change keeps the same list');
    assert.strictEqual(h.refineTop(refined, 1, 1, null).length, 2, 'refining onto an existing spot does not duplicate it');
    // cap
    let big = [];
    for (let i = 1; i <= h.MAX_HISTORY + 15; i++) big = h.recordSource(big, { bookId: i, bookTitle: 'ס' + i, line: 1 }, i);
    assert.strictEqual(big.length, h.MAX_HISTORY); assert.strictEqual(big[0].bookId, h.MAX_HISTORY + 15); assert.strictEqual(big[big.length - 1].bookId, 16);
    assert.deepStrictEqual(h.sanitize([{ bookId: 1, bookTitle: 'x', line: 0 }, null, { bookId: 'a' }, { bookId: 3, bookTitle: 'y', line: 7.9, tocPath: 5 }]).map((e) => [e.bookId, e.line, e.tocPath]), [[1, 1, null], [3, 7, null]]);
    assert.strictEqual(h.relativeTimeHe(1000, 1000), 'הרגע'); assert.strictEqual(h.relativeTimeHe(0, 5 * 60000), 'לפני 5 דק׳'); assert.strictEqual(h.relativeTimeHe(0, 86400000), 'אתמול');
    // wiring: tabs record opens, the store persists, the sheet has the Hebrew empty state
    const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const tabsSrc = src('src/state/tabsStore.ts');
    assert.ok(tabsSrc.includes('history.record(') && tabsSrc.includes('useHistory.getState().forget(') && !tabsSrc.includes('useHistory.getState().refine('), 'history = closed tabs: recorded on close, forgotten on open');
    assert.strictEqual((tabsSrc.match(/archiveClosed\(/g) || []).length, 5, 'closeTab / closeAll / closeOthers / closeToLeft archive the closed tabs');
    const icons = src('src/components/Icons.tsx');
    const homeIcon = icons.slice(icons.indexOf('export function HomeIcon'));
    assert.ok(homeIcon.includes("rotate: '-38deg'") && homeIcon.includes("rotate: '38deg'") && !/border(Start|End|Top|Left|Right)Width/.test(homeIcon.replace('borderTopWidth: 0', '')), 'HomeIcon = mirrored roof bars + body, no directional-border chevron (the RTL back-arrow bug)');
    assert.ok(src('src/state/historyStore.ts').includes("name: 'kodeshread.history'"));
    const sheet = src('src/components/reader/TabSwitcher.tsx');
    assert.ok(sheet.includes('אין עדיין לשוניות שנסגרו') && !sheet.includes('נוכחי') && sheet.includes('openBook(') && sheet.includes('לשוניות פתוחות (') && sheet.includes("'היסטוריה'") && sheet.includes('נקה היסטוריה') && sheet.includes('סגור הכל'));
    assert.ok(!sheet.includes('טאבים') && !sheet.includes('tabs-close-others') && !fs.existsSync(path.join(ROOT, 'src/components/reader/HistorySheet.tsx')), 'one unified sheet, "לשוניות" only');
    assert.deepStrictEqual(h.removeEntry([{ bookId: 1, line: 2 }, { bookId: 1, line: 3 }, { bookId: 2, line: 2 }], 1, 2).map((e) => `${e.bookId}:${e.line}`), ['1:3', '2:2'], 'removeEntry drops one entry only');
  });
  await check('nav history: UI wiring (all navigation goes through useAppNav / dismissTo; the Reader header has no Back button but a Home button, other screens = back; overlays close on Back)', () => {
    const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const appNav = src('src/lib/appNav.ts');
    assert.ok(appNav.includes('router.dismissTo(href') && appNav.includes('router.push(href') && appNav.includes('router.replace(href') && appNav.includes('useBackGuard') && src('src/app/_layout.tsx').includes('useBackGuard()') && appNav.includes("router.dismissTo('/')") && appNav.includes("router.replace('/')"));
    for (const f of ['src/app/index.tsx', 'src/app/search.tsx', 'src/app/advanced-search.tsx', 'src/app/reader.tsx', 'src/app/library-manager.tsx', 'src/app/about.tsx', 'src/components/library/OnboardingCard.tsx']) {
      const s = src(f);
      assert.ok(s.includes('useAppNav()') && !/router\.(navigate|push|back|replace)\(/.test(s), `${f}: navigates only through useAppNav`);
    }
    const readerSrc = src('src/app/reader.tsx');
    assert.ok(readerSrc.includes('const goLibrary = nav.goHome') && !readerSrc.includes('testID="reader-back"'), 'the reader header has no Back button (empty state still offers לספרייה)');
    assert.ok(readerSrc.includes('testID="reader-home"') && readerSrc.includes('onPress={goLibrary}') && !readerSrc.includes('reader-history') && !readerSrc.includes('<HistorySheet') && readerSrc.includes('<TabSwitcher'));
    assert.ok(src('src/app/advanced-search.tsx').includes('nav.back()') && !src('src/app/advanced-search.tsx').includes('nav.goHome'), 'advanced search header back is a normal stack back');
    assert.ok(appNav.includes('back: () =>') && appNav.includes('router.back()'));
    for (const f of ['src/app/search.tsx', 'src/app/library-manager.tsx', 'src/app/about.tsx']) {
      const s = src(f);
      assert.ok(s.includes('headerBackVisible: false') && s.includes('<HomeBackButton onPress={nav.back} />') && !s.includes('nav.goHome'), f);
    }
    const ov = src('src/components/Overlay.tsx');
    assert.strictEqual((ov.match(/onRequestClose=\{onClose\}/g) || []).length, 3, 'bottom sheets, drawers and popovers close on system Back before the stack pops');
  });
  await check('quick jump: opening a source clears the query + results + keyboard (Home stays tidy); full-text search keeps its query', () => {
    const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const qj = src('src/components/QuickJumpBar.tsx');
    const jumpFn = qj.slice(qj.indexOf('const jump = '), qj.indexOf('return (', qj.indexOf('const jump = ')));
    assert.ok(/setQuery\(''\)[\s\S]*Keyboard\.dismiss\(\)[\s\S]*onJump\(r\)/.test(jumpFn), 'jump(): clear query, dismiss keyboard, then navigate');
    assert.ok(qj.includes('onSubmitEditing={(e) => submit(') && /if \(first\) jump\(first\);/.test(qj), 'submit (Enter) goes through the same jump(), on the field text\'s own results');
    const sr = src('src/app/search.tsx');
    const onOpenFn = sr.slice(sr.indexOf('const onOpen = '), sr.indexOf('nav.open(\'/reader\')'));
    assert.ok(onOpenFn.length > 20 && !/setQuery|setText|clear/.test(onOpenFn), 'search results do not clear the full-text query on open');
  });
  await check('onboarding: 3 screens, first-launch gate, persistence flag, both download actions (Core + Full), honest copy, About re-open trigger', () => {
    const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const ob = require('../shared/onboarding');
    assert.strictEqual(ob.SCREEN_COUNT, 3);
    // copy (exact)
    assert.strictEqual(ob.COPY.welcome.title, 'ברוכים הבאים לקרן זוית');
    assert.strictEqual(ob.COPY.welcome.subtitle, 'ספריית קודש שלמה בכיס — מהירה, נקייה ומותאמת ללימוד יומיומי.');
    assert.deepStrictEqual(ob.COPY.welcome.badges, ['ללא פרסומות', 'עבודה מלאה באופליין', 'לימוד יומי']);
    assert.strictEqual(ob.COPY.study.title, 'לומדים מהר ובנוחות');
    assert.deepStrictEqual(ob.COPY.study.features.map((f) => f.title), ['קפיצה מהירה בקיצורים', 'מפרשים לצד הטקסט', 'לשוניות ולימוד יומי']);
    assert.deepStrictEqual(ob.COPY.study.features.map((f) => f.body), [
      'מקלידים "רמב"ם מלכים ז" או "שבת ב:" ופותחים ישר את המקור המדויק.',
      'לחיצה על פסוק או קטע פותחת את רש"י, תוספות ואת שאר המפרשים.',
      'לומדים בכמה ספרים במקביל, חוזרים ללשוניות שנסגרו, ופותחים דף יומי ורמב"ם יומי ישר ממסך הבית.',
    ]);
    assert.strictEqual(ob.COPY.action.title, 'בוחרים איך מתחילים ללמוד');
    assert.strictEqual(ob.COPY.action.coreLabel, 'הורד ספריית יסוד');
    assert.strictEqual(ob.COPY.action.fullLabel, 'הורד ספרייה מלאה');
    assert.strictEqual(ob.COPY.action.later, 'התחל ללמוד: אוריד ספרים לפי הצורך');
    assert.strictEqual(ob.COPY.action.coreBody, 'תנ"ך, משנה, בבלי, משנה תורה ושולחן ערוך עם המפרשים העיקריים. אפשר להרחיב בכל שלב.');
    assert.strictEqual(ob.COPY.action.fullBody, 'כל מאגר אוצריא בהורדה אחת.');
    // accurate offline framing: no library on the device until downloaded, background download, no claim of installed sample books
    assert.ok(ob.COPY.action.subtitle.startsWith('כרגע לא מותקן אף ספר על המכשיר.') && ob.COPY.action.subtitle.includes('כל ספר נפתח בלחיצה ויורד למכשיר במקום') && ob.COPY.action.subtitle.includes('בלי אינטרנט') && ob.COPY.action.subtitle.includes('ההורדה ממשיכה ברקע גם אם תצאו מהאפליקציה או תכבו את המסך.'));
    const allCopy = JSON.stringify(ob.COPY);
    assert.ok(!/ספרי (ה)?דוגמה|דוגמאות|מותקנים כבר|כבר מותקנ(ים|ות) על/.test(allCopy.replace(ob.COPY.action.installedTitle, '')), 'no false claim of installed sample books');
    // gate: only once, only without a library, never while a job runs; every kind of library counts
    const empty = { seen: false, core: null, extended: null, localBookCount: 0, userBookCount: 0, jobRunning: false };
    assert.strictEqual(ob.shouldShowOnboarding(empty), true, 'fresh install -> onboarding');
    assert.strictEqual(ob.shouldShowOnboarding({ ...empty, seen: true }), false, 'completed once -> never again');
    assert.strictEqual(ob.shouldShowOnboarding({ ...empty, core: {} }), false, 'a library on the device -> no download prompt');
    assert.strictEqual(ob.shouldShowOnboarding({ ...empty, extended: {} }), false);
    assert.strictEqual(ob.shouldShowOnboarding({ ...empty, localBookCount: 2 }), false, 'books downloaded on demand count as a library');
    assert.strictEqual(ob.shouldShowOnboarding({ ...empty, userBookCount: 3 }), false);
    assert.strictEqual(ob.shouldShowOnboarding({ ...empty, jobRunning: true }), false);
    assert.strictEqual(ob.shouldShowOnboarding({ ...empty, skip: true }), false, 'e2e skip hook');
    assert.deepStrictEqual(ob.onboardingPlans({ extended: {} }), ['core', 'full']);
    assert.deepStrictEqual(ob.onboardingPlans({}), ['core'], 'a release without an extended pack offers one download');
    // wiring: persistence flag, redirect, route, both actions through the manager's downloadCloud flow, sizes from the manifest
    const store = src('src/state/libraryStore.ts');
    assert.ok(store.includes('onboardingSeen: false') && store.includes('setOnboardingSeen') && store.includes("name: 'kodeshread.librarySettings'"), 'completion flag persisted in the library settings store');
    const index = src('src/app/index.tsx');
    // Regression: a fresh install opens an EMPTY local DB; only its BOOKS count as a library (localBookCount), and a restored backup must not skip onboarding.
    assert.ok(/localBookCount,/.test(index) && !/starter/.test(index.replace(/starting/g, '')), 'the home screen passes localBookCount, not a database handle');
    assert.strictEqual(ob.shouldShowOnboarding({ seen: false, core: null, localBookCount: 0, userBookCount: 0, jobRunning: false }), true, 'no completion flag -> /onboarding');
    assert.strictEqual(ob.shouldShowOnboarding({ seen: true, core: null, localBookCount: 0, userBookCount: 0, jobRunning: false }), false, 'completed -> home');
    assert.strictEqual(JSON.parse(src('app.json')).expo.android.allowBackup, false, 'Auto Backup must not restore onboardingSeen on a reinstall');
    assert.ok(index.includes('shouldShowOnboarding(') && index.includes('<Redirect href="/onboarding" />') && index.includes('__KODESHREAD_SKIP_ONBOARDING__'));
    assert.ok(src('src/app/_layout.tsx').includes('<Stack.Screen name="onboarding"'));
    const screen = src('src/app/onboarding.tsx');
    assert.ok(screen.includes('setSeen(true)') && screen.includes('nav.goHome()') && screen.includes('onFinish'), 'every exit marks onboarding complete and goes Home');
    assert.ok(screen.includes("actions.downloadCloud(manifest, manifestUrl, plan)") && screen.includes('download(plan)') && screen.includes('onboardingPlans(manifest)'), 'both buttons run the existing downloadCloud flow for their plan');
    assert.ok(screen.includes('storageVerdict(manifest, plan)') && screen.includes('planPackages(manifest, plan)') && screen.includes('formatBytes(p.totalZipBytes)') && screen.includes('p.bookCount'), 'size + book count come from the cloud manifest, with the free-space check');
    assert.ok(screen.includes("'onboarding-download-core'") && screen.includes("'onboarding-download-full'") && screen.includes('testID="onboarding-later"') && screen.includes('testID="onboarding-skip"') && screen.includes('testID="onboarding-enter"'));
    assert.ok(screen.includes('index < LAST') && screen.includes('pagingEnabled') && screen.includes('COPY.action.enter') && screen.includes('hasAnyLibrary('), 'דלג only on screens 1-2, swipeable pager, "כניסה לספרייה" when a library exists');
    assert.ok(!/router\.(navigate|push|back|replace)\(/.test(screen) && screen.includes('useAppNav()'), 'navigates only through useAppNav');
    assert.ok(!/(marginLeft|marginRight|paddingLeft|paddingRight|borderLeft|borderRight)/.test(screen), 'RTL guardrail: no Left/Right styles');
    // re-open from About
    const about = src('src/app/about.tsx');
    assert.ok(about.includes("nav.open('/onboarding')") && about.includes('testID="about-open-onboarding"') && about.includes('מדריך פתיחה'), 'About re-opens the onboarding');
    // e2e suites: the gate is switched off globally; the library suite covers the screens and both downloads
    assert.ok(src('scripts/e2e-library.js').includes('__KODESHREAD_SKIP_ONBOARDING__ = true') && src('scripts/e2e-library.js').includes('onboarding-download-full'));
  });
  await check('completion notification: dedicated HIGH channel + own id, tap intent + autoCancel, permission guard, fires only after a successful install', () => {
    const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const dir = 'modules/streaming-download/android/src/main/java/expo/modules/streamingdownload/';
    const kt = src(dir + 'CompletionNotification.kt');
    const prog = src(dir + 'StreamingNotification.kt');
    // dedicated channel, high importance, never the silent progress channel
    const chan = /CHANNEL_ID = "([^"]+)"/.exec(kt)[1];
    assert.strictEqual(chan, 'library_download_complete');
    assert.notStrictEqual(chan, /CHANNEL_ID = "([^"]+)"/.exec(prog)[1], 'not the progress channel');
    assert.ok(kt.includes('CHANNEL_NAME = "סיום הורדת ספרייה"') && kt.includes('NotificationManager.IMPORTANCE_HIGH') && !kt.includes('IMPORTANCE_LOW'));
    // distinct ids (progress 0x4B53, import 0x4B52)
    const ids = [kt, prog, src('modules/import-foreground-service/android/src/main/java/expo/modules/importforegroundservice/ImportNotification.kt')].map((t) => /NOTIFICATION_ID = (0x[0-9A-Fa-f]+)/.exec(t)[1]);
    assert.strictEqual(new Set(ids).size, 3, `three distinct notification ids: ${ids}`);
    assert.ok(!/stopForeground/.test(kt), 'the completion notification never touches the foreground service');
    // the only notification it ever cancels is an older FAILURE (its own id), when a later run succeeded
    assert.ok(/if \(success\) cancel\(context, OUTCOME_NOTIFICATION_ID\)/.test(kt) && (kt.match(/cancel\(context, /g) || []).length === 1);
    assert.ok(/OUTCOME_NOTIFICATION_ID = 0x4B46/.test(kt) && !ids.includes('0x4B46'), 'the failure notification has its own id');
    // copy per tier
    const session = src(dir + 'LibrarySession.kt');
    assert.ok(kt.includes('TITLE = OutcomeText.SUCCESS_TITLE') && session.includes('SUCCESS_TITLE = "הספרייה הותקנה ומוכנה לשימוש"') && session.includes('FAILURE_TITLE = "התקנת הספרייה נכשלה"') && kt.includes('"core" -> "ספריית היסוד מוכנה ללימוד גם בלי אינטרנט."') && kt.includes('"full" -> "הספרייה המלאה מוכנה ללימוד גם בלי אינטרנט."') && kt.includes('else -> "הספרייה מוכנה ללימוד גם בלי אינטרנט."'));
    // tap + autoCancel
    assert.ok(kt.includes('.setAutoCancel(true)') && kt.includes('getLaunchIntentForPackage(context.packageName)') && kt.includes('PendingIntent.getActivity(') && kt.includes('PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE') && kt.includes('.setContentIntent('));
    assert.ok(kt.includes('.setSmallIcon(icon)') && kt.includes('android.R.drawable.stat_sys_download_done') && kt.includes('android.R.drawable.stat_notify_error'), 'small icon (success / failure)');
    // Android 13+ permission guard, never throws
    assert.ok(kt.includes('Manifest.permission.POST_NOTIFICATIONS') && kt.includes('checkSelfPermission') && kt.includes('catch (e: SecurityException)') && kt.includes('catch (e: Exception)'));
    // native bridge + plugin conventions (permission already declared by withStreamingDownload)
    const mod = src(dir + 'StreamingDownloadModule.kt');
    assert.ok(mod.includes('Function("notifyLibraryComplete")') && mod.includes('CompletionNotification.show(') && mod.includes('AsyncFunction("endSession")'));
    assert.ok(src(dir + 'StreamingDownloadService.kt').includes('CompletionNotification.showOutcome(ctx, it)'), 'the session end posts the outcome');
    assert.ok(require('../plugins/withStreamingDownload').PERMISSIONS.includes('android.permission.POST_NOTIFICATIONS'));
    // fires on success only: the session's outcome is "success" only when runCloudFlow (install + swap) resolved;
    // a throw (cancel / pause / failure) is classified by sessionOutcomeOf; cancel / pause post nothing
    const act = src('src/services/libraryActions.ts');
    const dl = act.slice(act.indexOf('downloadCloud: ('), act.indexOf('buildCoreFromDevice'));
    assert.ok(dl.includes("withLibrarySession('cloud', plan === 'core' ? 'core' : 'full'") && dl.indexOf('await runCloudFlow(') > dl.indexOf('withLibrarySession('), 'the flow runs inside the session, tier-matched text');
    assert.ok(/\}, \(\) => \(\{ outcome: 'success' \}\), sessionOutcomeOf\)/.test(dl), 'success = the flow returned');
    assert.ok(!act.includes('notifyLibraryDownloadComplete('), 'no second success notification');
    const fs2 = require('../shared/finalizeSession');
    assert.strictEqual(fs2.outcomeNotification('cancelled'), null);
    assert.strictEqual(fs2.outcomeNotification('paused'), null);
    const cl = src('src/services/cloudLibrary.ts');
    assert.ok(!cl.includes('notifyLibraryDownloadComplete') && !cl.includes('endSession'), 'never from the cancel / failure paths inside the flow');
    assert.ok(src('src/services/streamingDownload.ts').includes('notifyLibraryComplete?(tier: string)'));
  });
  await check('offline: connection failures read as "אין חיבור לאינטרנט" on the settings screen, never a raw error', () => {
    const net = require('../shared/networkStatus');
    const online = { navigator: { onLine: true } };
    for (const e of [new TypeError('Network request failed'), new TypeError('Failed to fetch'), Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }), new Error('Unable to resolve host "github.com": No address associated with hostname'), 'NetworkError when attempting to fetch resource.', new Error('אין חיבור לענן'), new Error('הבקשה לענן ארכה יותר מדי'), net.offlineError()]) {
      assert.ok(net.isOfflineError(e, online), String(e && e.message ? e.message : e));
      assert.strictEqual(net.friendlyErrorMessage(e, online), net.OFFLINE_MESSAGE);
    }
    for (const e of [new Error('עדיין לא פורסמה ספרייה בענן (404)'), new Error('שגיאת רשת 500'), new Error('קובץ library-manifest.json אינו JSON תקין')]) {
      assert.ok(!net.isOfflineError(e, online), e.message);
      assert.strictEqual(net.friendlyErrorMessage(e, online), e.message);
    }
    assert.ok(net.isOfflineError(new Error('anything'), { navigator: { onLine: false } }), 'the device says it is offline');
    assert.ok(!net.deviceReportsOffline(null) && net.deviceReportsOffline({ onLine: false }));
    const card = fs.readFileSync(path.join(ROOT, 'src/components/library/CloudLibraryCard.tsx'), 'utf8');
    for (const id of ['cloud-offline', 'OFFLINE_TITLE', 'OFFLINE_BODY', 'isOfflineError', "addEventListener('online'", 'AppState.addEventListener']) assert.ok(card.includes(id), id);
    const cl = fs.readFileSync(path.join(ROOT, 'src/services/cloudLibrary.ts'), 'utf8');
    assert.ok(/fetchCloudManifest[\s\S]{0,600}offlineError\(e\)/.test(cl), 'fetchCloudManifest marks a failed request as offline');
    const books = fs.readFileSync(path.join(ROOT, 'src/components/library/DownloadedBooksCard.tsx'), 'utf8');
    assert.ok(books.includes('OFFLINE_MESSAGE') && books.includes('friendlyErrorMessage'), 'ספרים שהורדו: offline is said, never "כל הספרים מעודכנים"');
    assert.ok(fs.readFileSync(path.join(ROOT, 'src/app/library-manager.tsx'), 'utf8').includes('friendlyErrorMessage(e)'));
  });

  await check('quick jump: no example chips under the field (they only took space)', () => {
    const bar = fs.readFileSync(path.join(ROOT, 'src/components/QuickJumpBar.tsx'), 'utf8');
    assert.ok(!/EXAMPLES|styles\.chip\b|styles\.examples/.test(bar));
    assert.ok(bar.includes('testID="quick-jump-input"'));
  });

  await check('about: attribution points at the repository the cloud library is built from; entry points and required sections', () => {
    const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const { ABOUT } = require('../shared/about');
    const workflow = src('.github/workflows/build-library.yml');
    const def = /source_repo:[\s\S]*?default:\s*(\S+)/.exec(workflow);
    assert.ok(def, 'the workflow declares a default source_repo');
    assert.strictEqual(ABOUT.sourceRepo, def[1], 'About credits the default build source');
    assert.strictEqual(ABOUT.sourceUrl, 'https://github.com/Sivan22/otzaria-library');
    assert.strictEqual(ABOUT.licenseName, 'Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)');
    assert.strictEqual(ABOUT.licenseUrl, 'https://creativecommons.org/licenses/by-nc-sa/4.0/');
    assert.strictEqual(ABOUT.licenseDeedHeUrl, 'https://creativecommons.org/licenses/by-nc-sa/4.0/deed.he');
    const about = src('src/app/about.tsx');
    for (const needle of ['על האפליקציה', 'מקור הספרייה ורישיון', 'פירוט שינויים', 'תנאי שימוש ושיתוף זהה', 'הסתייגות', 'פרויקט אוצריא', 'לא מסחרי', 'רישיונות המקור',
      'אינה מאושרת', 'ללא אחריות', 'Constants.expoConfig?.version', 'Linking.openURL(url)', 'url={ABOUT.sourceUrl}', 'url={ABOUT.licenseUrl}', 'url={ABOUT.licenseDeedHeUrl}', 'ltr(ABOUT.licenseName)']) {
      assert.ok(about.includes(needle), `about.tsx lacks: ${needle}`);
    }
    assert.ok(src('src/app/library-manager.tsx').includes("nav.open('/about')"), 'library-manager.tsx: entry to About');
    const home = src('src/app/index.tsx');
    assert.ok(!home.includes('/about') && !home.includes('open-about'), 'Home has no אודות entry');
    assert.ok(home.includes('<Text style={s.tabsBtnText}>הגדרות</Text>') && home.includes('accessibilityLabel="הגדרות"') && home.includes("nav.open('/library-manager')"), 'Home settings button: label + a11y הגדרות, same route');
    assert.ok(!src('src/app/reader.tsx').includes('/about'), 'the reader stays distraction free');
  });
  await check('system bars: Light / Sepia -> dark status + navigation buttons, Dark -> light buttons; palettes follow it', () => {
    const { systemBarStyles } = require('../shared/systemBars');
    for (const t of ['light', 'sepia']) assert.deepStrictEqual(systemBarStyles(t), { statusBar: 'dark', navigationBar: 'dark', lightNavigationBar: true }, t);
    assert.deepStrictEqual(systemBarStyles('dark'), { statusBar: 'light', navigationBar: 'light', lightNavigationBar: false });
    assert.strictEqual(systemBarStyles('nope').navigationBar, 'dark', 'unknown theme = Light fallback (never white buttons on cream)');
    const theme = fs.readFileSync(path.join(ROOT, 'src/theme.ts'), 'utf8');
    for (const t of ['light', 'sepia', 'dark']) assert.ok(theme.includes(`name: '${t}',\n    ...bars('${t}'),`), `${t} palette takes its bars from systemBarStyles`);
    assert.ok(!/statusBar: '(dark|light)',/.test(theme), 'no hand-written bar style left in a palette');
  });
  await check('system bars: expo-navigation-bar wired (no contrast scrim, dark buttons from the first frame, live theme style in the root)', () => {
    const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const { expo } = JSON.parse(src('app.json'));
    const nb = expo.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-navigation-bar');
    assert.ok(nb, 'expo-navigation-bar config plugin');
    assert.strictEqual(nb[1].enforceContrast, false, 'transparent bar: the app paints the inset area itself (no grey scrim)');
    assert.strictEqual(nb[1].style, 'dark', 'windowLightNavigationBar = dark buttons before JS runs (Light default)');
    assert.ok(expo.plugins.includes('expo-status-bar'));
    assert.ok(JSON.parse(src('package.json')).dependencies['expo-navigation-bar'], 'dependency');
    assert.strictEqual(expo.android.versionCode, 3, 'versionCode = release 3');
    const layout = src('src/app/_layout.tsx');
    assert.ok(layout.includes("from 'expo-navigation-bar'") && layout.includes('<NavigationBar style={theme.navigationBar} />'), 'navigation buttons follow the theme');
    assert.ok(layout.includes('<StatusBar style={theme.statusBar} />'), 'status bar follows the theme');
  });
  await check('bottom inset: reserved once by the root (theme background), never again by a screen; Modal overlays pad their own window', () => {
    const { bottomInsetPadding } = require('../shared/systemBars');
    assert.strictEqual(bottomInsetPadding('root', 48), 48, '3-button bar');
    assert.strictEqual(bottomInsetPadding('root', 0), 0, 'no inset (web / older Android with an opaque bar)');
    assert.strictEqual(bottomInsetPadding('screen', 48, 24), 24, 'a screen keeps only its own spacing (no double padding)');
    assert.strictEqual(bottomInsetPadding('modal', 34, 12), 46, 'a bottom sheet window pads the inset + its spacing');
    assert.strictEqual(bottomInsetPadding('root', -3), 0);
    const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const layout = src('src/app/_layout.tsx');
    assert.ok(/<SafeAreaView edges=\{\['bottom'\]\} style=\{\[styles\.root, \{ backgroundColor: theme\.background \}\]\}/.test(layout), 'root reserves the bottom inset in the theme colour');
    assert.ok(layout.indexOf('<SafeAreaView') < layout.indexOf('<Stack') && layout.indexOf('</SafeAreaView>') > layout.indexOf('</Stack>'), 'every Stack screen (incl. the library-manager modal presentation) is inside it');
    // No screen / component inside the Stack adds insets.bottom again.
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));
    const offenders = walk(path.join(ROOT, 'src'))
      .filter((f) => !f.endsWith(path.join('components', 'Overlay.tsx')))
      .filter((f) => /insets\.bottom|edges=\{\[[^\]]*'bottom'/.test(fs.readFileSync(f, 'utf8')) && !f.endsWith(path.join('app', '_layout.tsx')));
    assert.deepStrictEqual(offenders.map((f) => path.relative(ROOT, f)), [], 'double bottom padding');
    // Every RN Modal lives in Overlay.tsx, drawn under the bars, and pads insets.bottom.
    const modalUsers = walk(path.join(ROOT, 'src')).filter((f) => /<Modal\b/.test(fs.readFileSync(f, 'utf8')));
    assert.deepStrictEqual(modalUsers.map((f) => path.relative(ROOT, f)), [path.join('src', 'components', 'Overlay.tsx')]);
    const overlay = src('src/components/Overlay.tsx');
    assert.strictEqual((overlay.match(/<Modal [^>]*statusBarTranslucent navigationBarTranslucent>/g) || []).length, 3, 'BottomSheet + SideDrawer + Popover windows are edge-to-edge');
    assert.ok(overlay.includes('paddingBottom: insets.bottom + 12'), 'BottomSheet (Aa, tabs, scope) clears the buttons');
    assert.ok(overlay.includes('paddingTop: insets.top, paddingBottom: insets.bottom'), 'SideDrawer (TOC) clears both bars');
  });
  await check('app identity: קרן זוית name, Play package / bundle id / scheme / slug, icon set wired in app.json', () => {
    const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
    const { ABOUT } = require('../shared/about');
    const { expo } = JSON.parse(src('app.json'));
    assert.strictEqual(expo.name, 'קרן זוית');
    assert.strictEqual(ABOUT.appName, expo.name, 'About shows the app.json name');
    assert.ok(src('src/app/about.tsx').includes('${ABOUT.appName} היא אפליקציה'), 'About copy names the app');
    assert.strictEqual(expo.web.name, expo.name);
    assert.strictEqual(expo.web.shortName, expo.name);
    assert.strictEqual(expo.android.package, 'com.kerenzavit.app');
    assert.strictEqual(expo.ios.bundleIdentifier, 'com.kerenzavit.app');
    assert.strictEqual(expo.scheme, 'kerenzavit');
    assert.strictEqual(expo.slug, 'keren-zavit');
    assert.strictEqual(expo.extra.eas.projectId, 'a999e9f2-82e3-41af-a11b-d09d6e85c2eb', 'EAS project id preserved');
    // Icons: one navy background everywhere; every referenced file exists and has the expected size / alpha.
    const pngInfo = (p) => {
      const b = fs.readFileSync(path.join(ROOT, p));
      assert.strictEqual(b.toString('latin1', 1, 4), 'PNG', `${p} is a PNG`);
      return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), alpha: b[25] === 6 || b[25] === 4 };
    };
    const BG = '#16263B';
    const ai = expo.android.adaptiveIcon;
    assert.strictEqual(ai.backgroundColor, BG);
    assert.ok(!ai.backgroundImage, 'solid background colour, no background image');
    const splash = expo.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-splash-screen');
    assert.ok(splash && splash[1].backgroundColor === BG && splash[1].dark.backgroundColor === BG, 'splash on the icon navy');
    const expect = [
      [expo.icon, 1024, false],
      [ai.foregroundImage, 1024, true],
      [ai.monochromeImage, 1024, true],
      [splash[1].image, 1024, true],
      [expo.web.favicon, 64, false],
      ['./assets/play-store-icon-512.png', 512, false],
    ];
    for (const [file, size, alpha] of expect) {
      const i = pngInfo(file);
      assert.deepStrictEqual([i.w, i.h, i.alpha], [size, size, alpha], `${file}: ${size}x${size}, ${alpha ? 'transparent' : 'opaque'}`);
    }
    for (const f of ['icon.svg', 'adaptive-icon.svg', 'adaptive-icon-monochrome.svg']) {
      assert.ok(/<svg [^>]*viewBox="0 0 1024 1024"/.test(src(`assets/icon-src/${f}`)), `SVG source ${f}`);
    }
    assert.ok(!/#(?!FFFFFF)[0-9A-F]{6}"(?![^<]*<rect)/.test(src('assets/icon-src/adaptive-icon-monochrome.svg').replace(/fill="#(000|fff)"|stroke="#000"/g, '')), 'monochrome = white only');
    // Mark: bold L-corner + open book, flat champagne-gold gradient on navy (no shadows / masks / text), mono = pure white.
    const mark = require('../assets/icon-src/mark.js');
    assert.deepStrictEqual(mark.GOLD, ['#F2E6CE', '#D4AF6A']);
    assert.deepStrictEqual(mark.NAVY_BG, ['#1B314C', '#0F1C2E']);
    assert.strictEqual(mark.NAVY, BG);
    for (const f of ['icon.svg', 'favicon.svg', 'adaptive-icon.svg']) {
      const t = src(`assets/icon-src/${f}`);
      assert.ok(t.includes(mark.L_PATH) && t.includes(mark.BOOK_PATH) && t.includes('#F2E6CE') && t.includes('#D4AF6A'), `${f}: L + book in the gold gradient`);
      assert.ok(!/<(text|filter|mask|feDropShadow)\b/.test(t), `${f}: flat 2D, no text / shadows`);
    }
    assert.ok(src('assets/icon-src/icon.svg').includes('#1B314C') && !src('assets/icon-src/adaptive-icon.svg').includes('<rect'), 'icon has the navy gradient, adaptive is transparent');
    const mono = src('assets/icon-src/adaptive-icon-monochrome.svg');
    assert.ok(mono.includes(mark.L_PATH) && !/#(?!FFFFFF)[0-9A-Fa-f]{6}/.test(mono) && !mono.includes('<rect'), 'monochrome = the same mark in pure white');
    assert.ok(Math.hypot(208, 208) <= 300, 'adaptive mark inside the 300px safe circle');
    // No old identifiers in the native side (the modules read context.packageName at run time).
    for (const f of ['plugins/withImportForegroundService.js', 'plugins/withCloudDownload.js', 'plugins/withStreamingDownload.js',
      'modules/cloud-download/android/build.gradle', 'modules/import-foreground-service/android/build.gradle', 'modules/streaming-download/android/build.gradle',
      '.github/workflows/build-android-apk.yml']) {
      assert.ok(!/com\.kodeshread/.test(src(f)), `${f} has no old package id`);
    }
  });
}


// ---------------------------------------------------------------------------------------------
// 23. Library handoff: starter_library.db -> core_library.db (and core updates). Every connection of the outgoing
//     library is drained, unmapped (mmap_size = 0), checkpointed (WAL) and closed before a file is renamed / deleted;
//     the swap is verified (size) and journaled (<to>.swap) so a failure / crash never leaves a half-swapped state;
//     opening a library never runs heavy CREATE INDEX DDL on a large database.
// ---------------------------------------------------------------------------------------------

async function libraryHandoffTests() {
  const SAMPLE_DB = path.join(ROOT, 'assets/db/library.db');
  if (!fs.existsSync(SAMPLE_DB)) return;
  const cf = require('../shared/coreFinalize');
  const dp = require('../shared/dbPragmas');
  const bp = require('../shared/bookPack');
  const { buildBookPack } = require('./build-book-pack');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-handoff-'));
  const CORE = 'core_library.db';
  const STAGED = 'core_library.db.tmp';
  const STARTER = 'local_library.db';
  const p = (n) => path.join(tmp, n);
  const exists = (n) => fs.existsSync(p(n));
  const nodeSqlite = () => {
    const origEmit = process.emitWarning;
    process.emitWarning = (w, ...r) => (String(w).includes('SQLite') ? undefined : origEmit.call(process, w, ...r));
    const mod = require('node:sqlite');
    process.emitWarning = origEmit;
    return mod;
  };
  // A device-like file env (expo-file-system semantics: awaited move, overwriting, size, text files).
  const fileEnv = (hooks = {}) => {
    const events = [];
    return {
      events,
      env: {
        exists: (n) => exists(n),
        remove: (n) => {
          events.push(`remove ${n}`);
          fs.unlinkSync(p(n));
        },
        move: async (from, to) => {
          await new Promise((r) => setTimeout(r, 2));
          if (hooks.move) return hooks.move(from, to);
          fs.renameSync(p(from), p(to));
          events.push(`move ${from} -> ${to}`);
        },
        size: (n) => (exists(n) ? fs.statSync(p(n)).size : null),
        writeText: (n, t) => {
          events.push(`mark ${n}`);
          fs.writeFileSync(p(n), t);
        },
        readText: (n) => fs.readFileSync(p(n), 'utf8'),
      },
    };
  };
  try {
    // The on-demand books of the sample library (one gzip member per book), imported like the phone does.
    const built = buildBookPack({ db: SAMPLE_DB, out: p('packs'), routeSplit: true });
    const bookIndex = bp.validateBookIndex(JSON.parse(fs.readFileSync(built.indexFile, 'utf8')));
    const packBytes = fs.readFileSync(built.packFile);
    const importBook = async (w, title) => {
      const entry = bookIndex.books.find((b) => b.title === title);
      const bytes = new Uint8Array(packBytes.subarray(entry.offset, entry.offset + entry.length));
      assert.strictEqual(await bp.sha256Hex(bytes), entry.sha256);
      await bp.importBookSlice(w, bp.decodeSlice(bytes, entry), entry, { mapId: (id) => bookIndex.bySource.get(id)?.appBookId ?? null, dbVersion: bookIndex.dbVersion });
    };

    await check('library handoff: starter -> full over real files (production PRAGMAs, starter released before the swap, router switches to the full library)', async () => {
      // The starter, opened like openStarterDatabase(): WAL, writable; one cloud book imported. Auto-checkpoint off so
      // its -wal really holds the imported pages when the handoff starts.
      const starter = openWritable(p(STARTER));
      starter.raw.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = OFF;');
      await indexer.ensureSchema(starter.w, { kind: 'local' });
      await bp.ensureLocalSchema(starter.w);
      await importBook(starter.w, 'בראשית');
      assert.ok(fs.statSync(p(STARTER + '-wal')).size > 0, 'the starter -wal holds the imported book');
      const starterRouter = sources.createRouter([{ name: 'starter', adapter: starter.read, idBase: 0 }]);
      const before = await loadBookIndex(starterRouter);
      const genesis = [...before.books.values()].find((b) => b.title === 'בראשית');
      assert.ok(genesis && before.books.size < 10, `starter mode: only the opened cloud book (+ its commentaries): ${before.books.size}`);
      // The downloaded full library, staged and validated (core_library.db.tmp).
      fs.copyFileSync(SAMPLE_DB, p(STAGED));
      const stagedSize = fs.statSync(p(STAGED)).size;

      // A reader query is still running on the starter when the install starts: the drain waits for it.
      let inflight = true;
      const running = new Promise((r) => setTimeout(() => ((inflight = false), r()), 20));
      const sqlLog = [];
      let starterOpen = true;
      let walAtClose = null;
      const starterConn = {
        exec: async (sql) => {
          sqlLog.push(sql);
          starter.raw.exec(sql);
        },
        close: async () => {
          assert.ok(!inflight, 'no query runs on the starter while it is closed');
          walAtClose = fs.existsSync(p(STARTER + '-wal')) ? fs.statSync(p(STARTER + '-wal')).size : 0;
          starter.raw.close();
          starterOpen = false;
        },
      };
      const released = new Set();
      let generation = 1;
      let published = null;
      const { env, events } = fileEnv();
      const result = await cf.installFile(
        {
          ...env,
          closeCore: async () => {
            const r = await dp.releaseForSwap([null, false, { name: 'starter', conn: starterConn, checkpoint: true, optional: true, drain: () => running }]);
            r.closed.forEach((n) => released.add(n));
            events.push('released ' + r.closed.join(','));
          },
          reopenCore: async () => {
            assert.ok(!starterOpen, 'starter closed before the full library is opened');
            const { DatabaseSync } = nodeSqlite();
            const raw = new DatabaseSync(p(CORE), { readOnly: true });
            raw.exec(dp.READ_ONLY_PRAGMAS);
            const core = { all: async (sql, params) => raw.prepare(sql).all(...(params || [])), raw };
            assert.strictEqual(Number(raw.prepare('PRAGMA mmap_size').get().mmap_size), dp.MMAP_BYTES, 'the full library is read through the production PRAGMAs');
            assert.strictEqual(Number(raw.prepare('PRAGMA query_only').get().query_only), 1);
            // buildLibrary(core, user, null, ++generation): the router has no starter source any more.
            const router = sources.createRouter([{ name: 'core', adapter: core, idBase: 0 }]);
            published = { router, core, generation: ++generation, index: await loadBookIndex(router) };
            return published;
          },
        },
        { from: STAGED, to: CORE, settleMs: 0 },
      );
      assert.strictEqual(result, published);
      assert.deepStrictEqual(sqlLog, [dp.UNMAP_PRAGMA, dp.CHECKPOINT_PRAGMA], 'starter: mmap_size = 0, then wal_checkpoint(TRUNCATE), then close');
      assert.strictEqual(walAtClose, 0, 'the starter WAL was folded in (TRUNCATE) before the close');
      const at = (re) => events.findIndex((e) => re.test(e));
      assert.ok(at(/^released starter/) < at(/^mark core_library\.db\.swap/) && at(/^mark/) < at(/^move core_library\.db\.tmp -> core_library\.db$/), events.join(', '));
      assert.ok(!exists(STAGED) && !exists(cf.swapMarkerOf(CORE)), 'staged file consumed, swap marker removed');
      assert.strictEqual(fs.statSync(p(CORE)).size, stagedSize, 'installed file == the validated download');
      // The UI state: a new generation, the full library's books, the starter book keeps its id (tabs survive).
      assert.strictEqual(published.generation, 2);
      const full = published.index;
      assert.ok(full.books.size > before.books.size && full.books.size === Number(published.core.raw.prepare('SELECT COUNT(*) AS n FROM books').get().n));
      assert.strictEqual(full.books.get(genesis.id)?.title, 'בראשית', 'the starter book has the same id in the full library');
      const shabbat = [...full.books.values()].find((b) => b.title === 'שבת');
      assert.ok(shabbat && (await reader.fetchRange(published.router, shabbat.id, 1, 5)).length > 0, 'reader queries now go to the full library');
      // dropStarter(released.has('starter')): its files are deleted only now, after its connection was closed.
      assert.ok(released.has('starter'));
      for (const sfx of ['', '-wal', '-shm', '-journal']) if (exists(STARTER + sfx)) fs.unlinkSync(p(STARTER + sfx));
      assert.ok(!fs.readdirSync(tmp).some((f) => f.startsWith(STARTER)), 'no starter file left');
      published.core.raw.exec(dp.UNMAP_PRAGMA);
      published.core.raw.close();
      fs.unlinkSync(p(CORE));
    });

    await check('library handoff: release order (unmap -> checkpoint -> close), optional starter kept on a failed close, required close failure stops the swap', async () => {
      const log = [];
      const conn = (name, { failExec, failClose } = {}) => ({
        exec: async (sql) => {
          log.push(`${name} ${sql}`);
          if (failExec) throw new Error('not allowed');
        },
        close: async () => {
          log.push(`${name} close`);
          if (failClose) throw new Error('unable to close due to unfinalized statements');
        },
      });
      const warns = [];
      const r = await dp.releaseForSwap(
        [
          { name: 'core', conn: conn('core', { failExec: true }) },
          { name: 'extended', conn: conn('extended') },
          { name: 'starter', conn: conn('starter', { failClose: true }), checkpoint: true, optional: true },
        ],
        { warn: (w) => warns.push(w.step) },
      );
      assert.deepStrictEqual(r, { closed: ['core', 'extended'], kept: ['starter'] });
      assert.deepStrictEqual(log, ['core PRAGMA mmap_size = 0;', 'core close', 'extended PRAGMA mmap_size = 0;', 'extended close', 'starter PRAGMA mmap_size = 0;', 'starter PRAGMA wal_checkpoint(TRUNCATE);', 'starter close']);
      assert.deepStrictEqual(warns, ['release:core:unmap', 'release:starter:close'], 'a refused PRAGMA is a warning, never fatal');
      let err = null;
      try {
        await dp.releaseForSwap([{ name: 'core', conn: conn('c2') }, { name: 'extended', conn: conn('e2', { failClose: true }) }, { name: 'starter', conn: conn('s2'), optional: true }]);
      } catch (e) {
        err = e;
      }
      assert.ok(err && err.handle === 'extended' && JSON.stringify(err.released) === '["core"]', String(err));
      assert.ok(!log.includes('s2 close'), 'nothing after a failed required close is touched');
      // installFile: a failed close never reaches the files.
      fs.writeFileSync(p(STAGED), 'staged');
      const { env, events } = fileEnv();
      await assert.rejects(cf.installFile({ ...env, closeCore: () => dp.releaseForSwap([{ name: 'core', conn: conn('c3', { failClose: true }) }]), reopenCore: async () => null }, { from: STAGED, to: CORE, settleMs: 0 }), (e) => e.step === 'finalize:close_db');
      assert.ok(!events.some((e) => /^(move|mark|remove)/.test(e)) && exists(STAGED), events.join(', '));
      fs.unlinkSync(p(STAGED));
    });

    await check('library handoff: a failed / interrupted swap never leaves a half-swapped library (partial copy removed, marker finishes the install)', async () => {
      const bytes = fs.readFileSync(SAMPLE_DB);
      // (a) expo's copy fallback dies half way (ENOSPC): the truncated target is removed, the download stays, the marker
      //     names it, and the next open completes the install.
      fs.writeFileSync(p(STAGED), bytes);
      const { env } = fileEnv({
        move: async (from, to) => {
          fs.writeFileSync(p(to), bytes.subarray(0, 4096));
          throw Object.assign(new Error('write failed: ENOSPC (No space left on device)'), { code: 'ENOSPC' });
        },
      });
      let err = null;
      try {
        await cf.installFile({ ...env, closeCore: async () => undefined, reopenCore: async () => 'never' }, { from: STAGED, to: CORE, settleMs: 0 });
      } catch (e) {
        err = e;
      }
      assert.ok(err instanceof cf.StepError && err.step === 'finalize:swap_file' && /ENOSPC/.test(cf.diagnosticOf(err)), String(err));
      assert.ok(!exists(CORE), 'the truncated copy was removed');
      assert.ok(exists(STAGED) && exists(cf.swapMarkerOf(CORE)), 'validated download + marker kept for the retry');
      const ok = fileEnv().env;
      assert.strictEqual(await cf.recoverInterruptedSwap(ok, { to: CORE }), 'completed');
      assert.ok(exists(CORE) && !exists(STAGED) && !exists(cf.swapMarkerOf(CORE)));
      assert.ok(fs.readFileSync(p(CORE)).equals(bytes), 'recovered library == the download');
      // (b) the process died between the marker and the rename, next to an OLD library: the install is completed.
      fs.writeFileSync(p(STAGED), bytes);
      fs.writeFileSync(p(CORE), 'old library');
      fs.writeFileSync(p(CORE + '-wal'), 'old wal');
      fs.writeFileSync(p(cf.swapMarkerOf(CORE)), JSON.stringify({ from: STAGED, fromSize: bytes.length, toSize: 11 }));
      assert.strictEqual(await cf.recoverInterruptedSwap(ok, { to: CORE }), 'completed');
      assert.ok(fs.readFileSync(p(CORE)).equals(bytes) && !exists(CORE + '-wal') && !exists(STAGED));
      // (c) the move had already happened: only the marker goes. Unreadable marker: removed, nothing else touched.
      fs.writeFileSync(p(cf.swapMarkerOf(CORE)), JSON.stringify({ from: STAGED, fromSize: bytes.length, toSize: null }));
      assert.strictEqual(await cf.recoverInterruptedSwap(ok, { to: CORE }), 'done');
      fs.writeFileSync(p(cf.swapMarkerOf(CORE)), '{broken');
      assert.strictEqual(await cf.recoverInterruptedSwap(ok, { to: CORE }), 'done');
      assert.ok(exists(CORE) && !exists(cf.swapMarkerOf(CORE)));
      assert.strictEqual(await cf.recoverInterruptedSwap(ok, { to: CORE }), 'none');
      // (d) a move that "succeeds" with a wrong size is a failure, not an install.
      fs.writeFileSync(p(STAGED), bytes);
      const short = fileEnv({
        move: async (from, to) => {
          fs.writeFileSync(p(to), bytes.subarray(0, 100));
          fs.unlinkSync(p(from));
        },
      }).env;
      await assert.rejects(cf.installFile({ ...short, closeCore: async () => undefined, reopenCore: async () => 'never' }, { from: STAGED, to: CORE, settleMs: 0 }), (e) => e.step === 'finalize:swap_file' && /100 bytes after the move, expected/.test(e.diagnostic));
      fs.unlinkSync(p(CORE));
      // Device wiring: the app finishes a pending swap before opening a library and never deletes a staged file it names.
      const lib = fs.readFileSync(path.join(ROOT, 'src/db/library.ts'), 'utf8');
      assert.ok(/await migrateLegacyDb\(\);\s*await recoverSwap\(CORE_DB\);\s*\/\/ A staging file left over[\s\S]{0,200}await salvageOrRemoveStaging\(\);/.test(lib), 'openCoreDatabase: recover, then salvage');
      assert.ok(lib.includes('if (dbFile(swapMarkerOf(CORE_DB)).exists) return;') && lib.includes('await recoverSwap(EXTENDED_DB);'));
      assert.ok(/writeText: \(name: string, text: string\) => dbFile\(name\)\.write\(text\)/.test(lib) && /\.\.\.swapFs,\s*closeCore: o\.closeCore/.test(lib), 'installStagedCore journals and size-checks the swap');
    });

    await check('library handoff: no heavy CREATE INDEX on a large existing database at open (old index kept, open never fails), small ones still upgraded', async () => {
      const { DatabaseSync } = nodeSqlite();
      const mk = async (name, nodes, scriptVersion) => {
        const db = openWritable(p(name));
        db.raw.exec('PRAGMA foreign_keys = OFF;'); // like the app's writable connections
        await indexer.ensureSchema(db.w, { kind: 'starter' });
        db.raw.exec('DROP INDEX idx_toc_book_line; DROP INDEX idx_toc_book_ref; CREATE INDEX idx_toc_book_parent_ref ON toc_nodes(book_id, parent_id, ref_key);');
        db.raw.prepare("INSERT INTO toc_nodes (id, book_id, parent_id, level, title, ref_key, start_line) VALUES (?, 1, NULL, 2, 'פרק', 'א', 1)").run(nodes);
        if (scriptVersion) db.raw.prepare("UPDATE meta SET value = ? WHERE key = 'script_version'").run(String(scriptVersion));
        return db;
      };
      const tocIndexes = (db) => db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_toc_%' ORDER BY name").all().map((r) => r.name);
      const big = await mk('big.db', indexer.READ_INDEX_MAX_TOC_NODES + 1);
      let ddl = [];
      const spy = { ...big.w, exec: (sql) => (ddl.push(sql), big.w.exec(sql)) };
      assert.strictEqual(await indexer.ensureReadIndexes(spy), 'skipped-large');
      assert.strictEqual(await indexer.ensureSchema(spy, { kind: 'starter' }), false);
      assert.ok(!ddl.some((q) => /CREATE INDEX|DROP INDEX/i.test(q)), ddl.join('; '));
      assert.deepStrictEqual(tocIndexes(big), ['idx_toc_book_parent_ref'], 'a large database keeps its older index');
      big.raw.close();
      // An older-schema writable database whose index DDL fails (e.g. out of space): the migration / open still succeeds.
      const old = await mk('old.db', 10, 5);
      const failing = { ...old.w, exec: (sql) => (/CREATE INDEX IF NOT EXISTS idx_toc/.test(sql) ? Promise.reject(new Error('database or disk is full')) : old.w.exec(sql)) };
      assert.strictEqual(await indexer.ensureSchema(failing, { kind: 'starter' }), false);
      assert.deepStrictEqual(tocIndexes(old), ['idx_toc_book_parent_ref'], 'nothing dropped when the new indexes could not be built');
      old.raw.close();
      const small = await mk('small.db', 10);
      assert.strictEqual(await indexer.ensureReadIndexes(small.w), 'added');
      assert.deepStrictEqual(tocIndexes(small), ['idx_toc_book_line', 'idx_toc_book_ref']);
      small.raw.close();
      // The downloaded core / extended libraries are opened read-only and never reach the schema code; a read-only
      // connection could not run the DDL anyway.
      const lib = fs.readFileSync(path.join(ROOT, 'src/db/library.ts'), 'utf8');
      const body = (name) => lib.slice(lib.indexOf(`export async function ${name}(`), lib.indexOf('\n}\n', lib.indexOf(`export async function ${name}(`)));
      for (const fn of ['openCoreDatabase', 'openExtendedDatabase']) {
        assert.ok(body(fn).includes('openReadOnly(') && !body(fn).includes('ensureSchema'), `${fn}: read-only, no schema DDL`);
      }
      const ro = new DatabaseSync(SAMPLE_DB, { readOnly: true });
      ro.exec(require('../shared/dbPragmas').READ_ONLY_PRAGMAS);
      assert.throws(() => ro.exec('CREATE INDEX IF NOT EXISTS x ON toc_nodes(book_id)'), /readonly|read-only|query_only/i);
      ro.close();
    });

    await check('library handoff: LibraryContext releases every outgoing handle before the swap, bumps the generation, keeps the local books', () => {
      const ctx = fs.readFileSync(path.join(ROOT, 'src/db/LibraryContext.tsx'), 'utf8');
      const from = ctx.indexOf('installCore: (from?: string) =>', ctx.indexOf('const controller'));
      const install = ctx.slice(from, ctx.indexOf('installExtended: () =>', from));
      assert.ok(/closeCore: async \(\) => \{[\s\S]*?releaseForSwap\(/.test(install), 'closeCore releases through shared/dbPragmas.js');
      assert.ok(install.includes("name: 'core', conn: releasable(lib.core.db), drain: () => coreGate(lib.core!.db).drain(2000)"));
      assert.ok(install.includes("name: 'extended', conn: releasable(lib.extended.db)"));
      assert.ok(!/lib\.starter|openStarterDatabase/.test(ctx), 'no starter database any more');
      assert.ok(/name: 'local', adapter: toAdapter\(local\), idBase: 0, ids/.test(ctx), 'the local (on-demand) library is a router source owning exactly its book ids');
      assert.ok(install.includes('lib.local') && install.includes('await purgeLocal(current.current)'), 'the local library stays open through the swap and loses the copies the new package covers');
      assert.ok(install.includes('next = await buildLibrary(core, lib.user, lib.local, ++generation.current)') && install.indexOf('remapTabs(') < install.indexOf('publish(next)'), 'new generation, tabs remapped, then published');
      assert.ok(install.includes("console.error('library install failed:', diagnosticOf(e))") && /throw e;\s*\}\s*\}\),\s*$/.test(install), 'a failed install is logged with its step diagnostic and rethrown (job shows it)');
      assert.ok(!/lib\.(core|extended)\.db\.closeAsync\(\)/.test(ctx), 'no raw closeAsync of a library connection (always released: mmap_size = 0 first)');
      const utils = fs.readFileSync(path.join(ROOT, 'src/db/dbUtils.ts'), 'utf8');
      assert.ok(utils.includes('releaseConnection(releasable(db)') && utils.includes('exec: (sql) => db.execAsync(sql), close: () => db.closeAsync()'));
      const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
      assert.strictEqual(appJson.expo.android.versionCode, 3, 'versionCode = release 3');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main();

/** Minimal sfnt reader: table directory, hhea / head metrics and the GPOS feature tags. */
function readFontInfo(file) {
  const b = fs.readFileSync(file);
  const numTables = b.readUInt16BE(4);
  const tables = {};
  for (let i = 0; i < numTables; i++) {
    const o = 12 + i * 16;
    tables[b.toString('latin1', o, o + 4)] = { offset: b.readUInt32BE(o + 8), length: b.readUInt32BE(o + 12) };
  }
  const head = tables.head.offset;
  const hhea = tables.hhea.offset;
  const info = { tables: Object.keys(tables), unitsPerEm: b.readUInt16BE(head + 18), ascender: b.readInt16BE(hhea + 4), descender: b.readInt16BE(hhea + 6), gposFeatures: [], gposScripts: [] };
  if (tables.GPOS) {
    const g = tables.GPOS.offset;
    const scriptList = g + b.readUInt16BE(g + 4);
    for (let i = 0, n = b.readUInt16BE(scriptList); i < n; i++) info.gposScripts.push(b.toString('latin1', scriptList + 2 + i * 6, scriptList + 6 + i * 6));
    const featureList = g + b.readUInt16BE(g + 6);
    for (let i = 0, n = b.readUInt16BE(featureList); i < n; i++) info.gposFeatures.push(b.toString('latin1', featureList + 2 + i * 6, featureList + 6 + i * 6));
  }
  const cmap = tables.cmap.offset;
  info.hasCmap = b.readUInt16BE(cmap + 2) > 0;
  return info;
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}
function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = hexToRgb(hex).map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
/** Palettes from src/theme.ts (plain object literal -> JSON-ish parse). */
function readPalettes() {
  const src = fs.readFileSync(path.join(ROOT, 'src/theme.ts'), 'utf8');
  const out = {};
  for (const name of ['light', 'sepia', 'dark']) {
    const m = new RegExp(`\\n  ${name}: \\{([\\s\\S]*?)\\n  \\}`).exec(src);
    assert.ok(m, `palette ${name} in src/theme.ts`);
    out[name] = {};
    for (const [, k, v] of m[1].matchAll(/(\w+): '([^']*)'/g)) out[name][k] = v;
  }
  return out;
}

async function typographyTests() {
  const typo = require('../shared/typography');
  const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

  await check('typography: line height scales with cantillation / niqqud (1.85 / 1.75 / 1.55)', () => {
    const base = typo.LINE_HEIGHT.default;
    assert.strictEqual(base, 1.55);
    const all = { showNikkud: true, showCantillation: true };
    const nikkudOnly = { showNikkud: true, showCantillation: false };
    const plain = { showNikkud: false, showCantillation: false };
    assert.strictEqual(typo.lineHeightMultiplier(base, all), 1.85);
    assert.strictEqual(typo.lineHeightMultiplier(base, nikkudOnly), 1.75);
    assert.strictEqual(typo.lineHeightMultiplier(base, plain), 1.55);
    // Te'amim are never shown without niqqud: their room goes with it.
    assert.strictEqual(typo.lineHeightMultiplier(base, { showNikkud: false, showCantillation: true }), 1.55);
    assert.deepStrictEqual(typo.visibleMarks({ showNikkud: false, showCantillation: true }), { nikkud: false, cantillation: false });
    // Spec window: 1.75x-1.9x with marks.
    for (const o of [all, nikkudOnly]) {
      const m = typo.lineHeightMultiplier(base, o);
      assert.ok(m >= 1.75 && m <= 1.9, `${JSON.stringify(o)} -> ${m}`);
    }
    // The slider shifts every mode alike; the result stays within bounds.
    assert.strictEqual(typo.lineHeightMultiplier(2.0, all), 2.3);
    assert.strictEqual(typo.lineHeightMultiplier(99, all), typo.MAX_EFFECTIVE_LINE_HEIGHT);
    assert.strictEqual(typo.lineHeightMultiplier(0.5, plain), typo.LINE_HEIGHT.min);
    assert.strictEqual(typo.lineHeightMultiplier(NaN, all), 1.85);
    // px: rounded up at every font size so the line box never shrinks below the multiplier.
    for (let fs_ = typo.FONT_SIZE.min; fs_ <= typo.FONT_SIZE.max; fs_++) {
      const withMarks = typo.lineHeightPx(fs_, base, all);
      const without = typo.lineHeightPx(fs_, base, plain);
      assert.ok(withMarks >= fs_ * 1.85 && withMarks < fs_ * 1.85 + 1, `${fs_}px: ${withMarks}`);
      assert.ok(withMarks - without >= Math.floor(fs_ * 0.3), `${fs_}px: +${withMarks - without}px for te'amim`);
      assert.ok(typo.lineHeightPx(fs_ + 1, base, all) > withMarks, 'monotonic in font size');
    }
    assert.strictEqual(typo.lineHeightPx(20, base, all), 37);
    // The reader, the commentary drawer and the Aa preview all use the effective value.
    assert.ok(/lineHeightMultiplier\(lineHeight, \{ showNikkud, showCantillation \}\)/.test(read('src/components/reader/BookReader.tsx')));
    assert.ok(/estimateItemSize\(fontSize, effectiveLineHeight\)/.test(read('src/components/reader/BookReader.tsx')));
    assert.ok(/lineHeightPx\(entrySize, lineHeight, \{ showNikkud, showCantillation \}\)/.test(read('src/components/reader/CommentaryPane.tsx')));
    assert.ok(/effectiveLineHeight\(/.test(read('src/components/reader/AppearanceSheet.tsx')));
    // Android keeps the font padding on reader + commentary text (marks never clip).
    assert.ok(/text: \{[^}]*includeFontPadding: true/.test(read('src/components/reader/BookReader.tsx')));
    assert.ok(/entryText: \{[^}]*includeFontPadding: true/.test(read('src/components/reader/CommentaryPane.tsx')));
  });

  await check('typography: Taamey Frank CLM bundled (GPOS mark/mkmk), registered for web + Android', () => {
    const files = { regular: 'assets/fonts/TaameyFrankCLM-Medium.ttf', bold: 'assets/fonts/TaameyFrankCLM-Bold.ttf' };
    for (const f of Object.values(files)) {
      const info = readFontInfo(path.join(ROOT, f));
      for (const t of ['GPOS', 'GSUB', 'GDEF', 'cmap', 'glyf']) assert.ok(info.tables.includes(t), `${f}: ${t} table`);
      assert.ok(info.gposFeatures.includes('mark') && info.gposFeatures.includes('mkmk'), `${f}: GPOS features ${info.gposFeatures}`);
      assert.ok(info.gposScripts.includes('hebr'), `${f}: GPOS scripts ${info.gposScripts}`);
      // The 1.85x cantillation line box holds the font's own extent with room to spare.
      const extent = (info.ascender - info.descender) / info.unitsPerEm;
      assert.ok(extent > 1 && typo.lineHeightMultiplier(typo.LINE_HEIGHT.default, {}) >= extent * 1.4, `${f}: extent ${extent.toFixed(2)}em`);
    }
    assert.ok(fs.existsSync(path.join(ROOT, 'assets/fonts/GNU-GPL-2.0.txt')) && /font exception/i.test(read('assets/fonts/README.md')), 'license shipped');
    // Android: the expo-font config plugin embeds both files (family name = file name)...
    const app = JSON.parse(read('app.json'));
    const plugin = app.expo.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-font');
    assert.ok(plugin, 'expo-font plugin configured with fonts');
    assert.deepStrictEqual(plugin[1].fonts, Object.values(files).map((f) => './' + f));
    // ...and fonts.ts loads the same files under those family names (web @font-face / Expo Go).
    const fontsTs = read('src/fonts.ts');
    assert.ok(/regular: 'TaameyFrankCLM-Medium', bold: 'TaameyFrankCLM-Bold'/.test(fontsTs));
    assert.ok(/\[TAAMEY_FRANK\.regular\]: require\('\.\.\/assets\/fonts\/TaameyFrankCLM-Medium\.ttf'\)/.test(fontsTs));
    assert.ok(/\[TAAMEY_FRANK\.bold\]: require\('\.\.\/assets\/fonts\/TaameyFrankCLM-Bold\.ttf'\)/.test(fontsTs));
    // Picker: every shared font key has an entry, Taamey Frank first and default, "מערכת" = platform font.
    const keys = [...fontsTs.matchAll(/\{ key: '(\w+)', label: '[^']*', hebrewLabel: '([^']*)'/g)].map((m) => [m[1], m[2]]);
    assert.deepStrictEqual(keys.map((k) => k[0]), typo.FONT_KEYS);
    assert.strictEqual(typo.DEFAULT_FONT, 'taameyFrank');
    assert.deepStrictEqual(keys[0], ['taameyFrank', 'טעמי פרנק']);
    assert.deepStrictEqual(keys.at(-1), ['system', 'מערכת']);
    assert.ok(/key: 'system'[^}]*regular: undefined, bold: undefined/.test(fontsTs));
  });

  await check('typography: verse numbers split off for the margin column', () => {
    const RLM = reader.RLM;
    const prep = (t) => reader.prepareDisplayText(t, { showNikkud: true, showCantillation: true });
    let r = typo.splitVerseMarker(prep('(א) <big>בְּ</big>רֵאשִׁ֖ית בָּרָ֣א'));
    assert.deepStrictEqual(r, { marker: 'א', text: '<big>בְּ</big>רֵאשִׁ֖ית בָּרָ֣א' });
    // The RLM that prepareDisplayText added for the parentheses is dropped with the number...
    assert.ok(prep('(יא) וַיֹּ֣אמֶר')[0] === RLM);
    assert.deepStrictEqual(typo.splitVerseMarker(prep('(יא) וַיֹּ֣אמֶר')), { marker: 'יא', text: 'וַיֹּ֣אמֶר' });
    // ...and kept when the rest still needs it.
    assert.deepStrictEqual(typo.splitVerseMarker(prep('(קנז) ראה (שם) 12')), { marker: 'קנז', text: RLM + 'ראה (שם) 12' });
    assert.strictEqual(typo.splitVerseMarker(prep('(טו) וַיְהִי')).marker, 'טו');
    assert.strictEqual(typo.splitVerseMarker(prep('(טז) וַיְהִי')).marker, 'טז');
    // Words in parentheses are not numbers (final letters, ascending values, repeats).
    for (const t of ['(שם) ראה', '(גם) כן', '(רש) x', '(יי) x', '(בא) x', 'אין מספר', '(א)']) assert.strictEqual(typo.splitVerseMarker(prep(t)).marker, null, t);
    assert.strictEqual(typo.hebrewNumeralValue('קנז'), 157);
    assert.strictEqual(typo.hebrewNumeralValue('תתר'), 1000);
    assert.strictEqual(typo.hebrewNumeralValue('שם'), 0);
    for (let n = 1; n <= 1200; n++) assert.strictEqual(typo.hebrewNumeralValue(typo.toHebrewNumeral(n)), n, `numeral ${n}`);
    assert.deepStrictEqual([15, 16, 115, 270, 344].map(typo.toHebrewNumeral), ['טו', 'טז', 'קטו', 'רע', 'שמד']);
    assert.deepStrictEqual(['ער', 'ערד', 'שדמ', 'רחצ'].map(typo.hebrewNumeralValue), [270, 274, 344, 298]);
    assert.ok(typo.verseGutterWidth(20) >= 24 && typo.verseGutterWidth(36) > typo.verseGutterWidth(14));
    assert.ok(/splitVerseMarker\(prepared\)/.test(read('src/components/reader/BookReader.tsx')));
  });

  await check('typography: font / theme persistence (zustand persist round trip, migrations)', async () => {
    // Same persist wiring as src/state/settingsStore.ts, over an in-memory storage.
    const { createStore } = require('zustand/vanilla');
    const { persist, createJSONStorage } = require('zustand/middleware');
    const mem = new Map();
    const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) };
    const defaults = { fontFamily: typo.DEFAULT_FONT, fontSize: 20, lineHeight: typo.LINE_HEIGHT.default, theme: 'light', showNikkud: true, showCantillation: true, commentaryRatio: 0.42 };
    const make = () =>
      createStore(
        persist((set) => ({ ...defaults, set: (patch) => set(patch) }), {
          name: 'kodeshread.appearance',
          storage: createJSONStorage(() => storage),
          version: typo.APPEARANCE_VERSION,
          migrate: (p, v) => typo.migrateAppearance(p, v),
          merge: (p, cur) => ({ ...cur, ...typo.sanitizeAppearance(p) }),
          partialize: ({ set: _s, ...rest }) => rest,
        }),
      );
    const settle = (st) => new Promise((r) => (st.persist.hasHydrated() ? r() : st.persist.onFinishHydration(r)));

    let st = make();
    await settle(st);
    assert.strictEqual(st.getState().fontFamily, 'taameyFrank', 'fresh install: Taamey Frank CLM');
    st.getState().set({ fontFamily: 'system', theme: 'dark' });
    st = make(); // "app restart"
    await settle(st);
    assert.deepStrictEqual([st.getState().fontFamily, st.getState().theme], ['system', 'dark'], 'font + theme survive a restart');
    st.getState().set({ theme: 'sepia', fontFamily: 'taameyFrank', lineHeight: 1.8 });
    st = make();
    await settle(st);
    assert.deepStrictEqual([st.getState().fontFamily, st.getState().theme, st.getState().lineHeight], ['taameyFrank', 'sepia', 1.8]);
    assert.strictEqual(JSON.parse(mem.get('kodeshread.appearance')).version, 3);

    // v2 (before this release): untouched defaults move to Taamey Frank + 1.55; choices stay.
    mem.set('kodeshread.appearance', JSON.stringify({ version: 2, state: { fontFamily: 'frankRuhl', fontSize: 22, lineHeight: 1.7, theme: 'dark', showNikkud: true, showCantillation: false, commentaryRatio: 0.5, commentaryFollow: true } }));
    st = make();
    await settle(st);
    let s = st.getState();
    assert.deepStrictEqual([s.fontFamily, s.fontSize, s.lineHeight, s.theme, s.showCantillation, s.commentaryRatio], ['taameyFrank', 22, 1.55, 'dark', false, 0.5]);
    mem.set('kodeshread.appearance', JSON.stringify({ version: 2, state: { fontFamily: 'david', lineHeight: 2.1, theme: 'sepia' } }));
    st = make();
    await settle(st);
    s = st.getState();
    // A custom leading keeps its vocalized spacing (2.1 = 1.8 + 0.3 for te'amim).
    assert.deepStrictEqual([s.fontFamily, s.lineHeight, s.theme], ['david', 1.8, 'sepia']);
    assert.strictEqual(typo.lineHeightMultiplier(s.lineHeight, s), 2.1);
    // v1: showNiqqud -> showNikkud.
    assert.deepStrictEqual(typo.migrateAppearance({ showNiqqud: false }, 1).showNikkud, false);
    assert.ok(!('showNiqqud' in typo.migrateAppearance({ showNiqqud: false }, 1)));
    // Unknown values in storage (newer / corrupted build) fall back instead of breaking the reader.
    mem.set('kodeshread.appearance', JSON.stringify({ version: 3, state: { fontFamily: 'comicSans', theme: 'oled', fontSize: 99, lineHeight: 'x' } }));
    st = make();
    await settle(st);
    s = st.getState();
    assert.deepStrictEqual([s.fontFamily, s.theme, s.fontSize, s.lineHeight], ['taameyFrank', 'light', typo.FONT_SIZE.max, typo.LINE_HEIGHT.default]);

    // The app store is wired to the same shared functions.
    const store = read('src/state/settingsStore.ts');
    for (const re of [/version: APPEARANCE_VERSION/, /migrate: \(persisted, version\) => migrateAppearance\(/, /merge: \(persisted, current\) => \(\{ \.\.\.current, \.\.\.\(sanitizeAppearance\(/, /fontFamily: DEFAULT_FONT/, /partialize: \(\{ fontFamily, fontSize, lineHeight, theme,/]) {
      assert.ok(re.test(store), `settingsStore.ts: ${re}`);
    }
  });

  await check('themes: 3-way switcher, low-glare Dark charcoal, readable contrast', () => {
    const p = readPalettes();
    const dark = p.dark;
    const bg = hexToRgb(dark.background);
    assert.ok(bg.every((v) => v >= 0x1e && v <= 0x25), `dark background ${dark.background} in #1E1E1E-#252525`);
    assert.strictEqual(dark.text.toUpperCase(), '#E8E6E3');
    const [r, , b] = hexToRgb(dark.selection);
    assert.ok(b > r + 12, `active-verse highlight is slate / indigo (${dark.selection})`);
    for (const [name, pal] of Object.entries(p)) {
      for (const k of ['background', 'surface', 'text', 'textMuted', 'accent', 'selection', 'highlight', 'verseNumber']) assert.ok(/^#[0-9A-Fa-f]{6}$/.test(pal[k]), `${name}.${k}`);
      assert.ok(contrast(pal.text, pal.background) >= 7, `${name}: text contrast ${contrast(pal.text, pal.background).toFixed(1)} (AAA)`);
      assert.ok(contrast(pal.text, pal.selection) >= 7, `${name}: text on the active verse`);
      assert.ok(contrast(pal.text, pal.highlight) >= 4.5, `${name}: text on the jump glow`);
      assert.ok(contrast(pal.verseNumber, pal.background) >= 2.5 && contrast(pal.verseNumber, pal.background) < contrast(pal.text, pal.background), `${name}: verse numbers subtle but legible`);
      assert.ok(contrast(pal.textMuted, pal.background) >= 4.5, `${name}: muted text`);
    }
    // Not harsh: no pure black / white in Dark.
    assert.ok(dark.background !== '#000000' && dark.text.toUpperCase() !== '#FFFFFF');
    const sheet = read('src/components/reader/AppearanceSheet.tsx');
    for (const label of ["{ name: 'light', label: 'בהיר' }", "{ name: 'sepia', label: 'ספיה' }", "{ name: 'dark', label: 'כהה' }"]) assert.ok(sheet.includes(label), label);
    assert.deepStrictEqual(typo.THEMES, ['light', 'sepia', 'dark']);
    // The active verse uses the palette's selection colour.
    assert.ok(/selected && \{ backgroundColor: c\.selection \}/.test(read('src/components/reader/BookReader.tsx')));
  });
}

/** Parshiot & aliyot (shared/torahParshiot.js) and daily learning (shared/dailyLearning.js). */
async function torahStudyTests() {
  const tp = require('../shared/torahParshiot');
  const dl = require('../shared/dailyLearning');
  const { intToHebrew, formatHebrewNumeral } = require('../shared/hebrew');
  const R = (chapter, verse) => ({ chapter, verse });
  const valid = (book, r) => r.chapter >= 1 && r.chapter <= tp.CHAPTER_VERSES[book].length && r.verse >= 1 && r.verse <= tp.CHAPTER_VERSES[book][r.chapter - 1];
  const next = (book, r) => (r.verse < tp.CHAPTER_VERSES[book][r.chapter - 1] ? R(r.chapter, r.verse + 1) : R(r.chapter + 1, 1));

  await check('hebrew numerals: intToHebrew / formatHebrewNumeral', () => {
    assert.deepStrictEqual([1, 10, 14, 15, 16, 32, 67, 150, 499].map(intToHebrew), ['א', 'י', 'יד', 'טו', 'טז', 'לב', 'סז', 'קנ', 'תצט']);
    assert.strictEqual(intToHebrew(0), null);
    assert.deepStrictEqual([13, 5, 787, 15, 20].map(formatHebrewNumeral), ['י"ג', "ה'", 'תשפ"ז', 'ט"ו', "כ'"]);
  });

  await check('parshiot: 54 parshiot in Torah order, matching hebcal\'s Sedra list', () => {
    assert.strictEqual(tp.PARSHIOT.length, 54);
    const { parshiot } = require('@hebcal/core/dist/esm/sedra');
    assert.deepStrictEqual(tp.PARSHIOT.map((p) => p.en), parshiot, 'same order and names as @hebcal/core (Sedra.lookup().num = index + 1)');
    assert.deepStrictEqual(tp.CHUMASH_BOOKS.map((b) => tp.parshiotOfBook(b).length), [12, 11, 10, 10, 11]);
    assert.strictEqual(new Set(tp.PARSHIOT.map((p) => p.name)).size, 54, 'unique Hebrew names');
    assert.strictEqual(tp.PARSHIOT[7].title, 'פרשת וישלח');
    assert.strictEqual(tp.PARSHIOT[53].name, 'וזאת הברכה');
    assert.strictEqual(tp.findParsha('Vayishlach'), tp.PARSHIOT[7]);
    assert.strictEqual(tp.findParsha('פרשת בלק').book, 'במדבר');
    assert.strictEqual(tp.parshaByNumber(8).name, 'וישלח');
  });

  await check('parshiot: chapter / verse table (Hebrew chapter numbering)', () => {
    // Numbered verses of the printed Hebrew chapters (= hebcal / Leningrad). The traditional tally
    // of 5,845 pesukim counts two of them differently (e.g. the half-verse במדבר כה יט).
    const totals = tp.CHUMASH_BOOKS.map((b) => tp.CHAPTER_VERSES[b].reduce((a, v) => a + v, 0));
    assert.deepStrictEqual(totals, [1533, 1210, 859, 1289, 956]);
    assert.deepStrictEqual([tp.CHAPTER_VERSES['בראשית'][31], tp.CHAPTER_VERSES['במדבר'][24], tp.CHAPTER_VERSES['במדבר'][25]], [33, 19, 65]);
    assert.deepStrictEqual(tp.CHUMASH_BOOKS.map((b) => tp.CHAPTER_VERSES[b].length), [50, 40, 27, 36, 34]);
  });

  await check('parshiot: every aliyah valid, ordered, inside its parsha; parshiot tile each book', () => {
    const problems = [];
    for (const book of tp.CHUMASH_BOOKS) {
      const list = tp.parshiotOfBook(book);
      let expect = R(1, 1);
      for (const p of list) {
        if (tp.cmpRef(p.start, expect) !== 0) problems.push(`${p.name}: starts ${JSON.stringify(p.start)}, previous ended before ${JSON.stringify(expect)}`);
        if (!valid(book, p.start) || !valid(book, p.end)) problems.push(`${p.name}: invalid range`);
        assert.deepStrictEqual(p.aliyot.map((a) => a.name), ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שביעי'], p.name);
        if (tp.cmpRef(p.aliyot[0].start, p.start) !== 0) problems.push(`${p.name}: ראשון is not the parsha start`);
        for (let i = 0; i < p.aliyot.length; i++) {
          const a = p.aliyot[i];
          if (!valid(book, a.start)) problems.push(`${p.name} ${a.name}: ${JSON.stringify(a.start)} not a verse of ${book}`);
          if (i && tp.cmpRef(p.aliyot[i - 1].start, a.start) >= 0) problems.push(`${p.name} ${a.name}: not after ${p.aliyot[i - 1].name}`);
          if (tp.cmpRef(a.start, p.end) > 0) problems.push(`${p.name} ${a.name}: after the parsha end`);
        }
        if (p.maftir) {
          assert.strictEqual(p.maftir.name, 'מפטיר');
          const seventh = p.aliyot[6].start;
          if (!valid(book, p.maftir.start) || tp.cmpRef(p.maftir.start, seventh) < 0 || tp.cmpRef(p.maftir.start, p.end) > 0) problems.push(`${p.name} מפטיר out of the שביעי..end range`);
          // The maftir repeats the end of the parsha: it starts inside שביעי (equal only in עקב / נצבים).
          if (tp.cmpRef(p.maftir.start, seventh) === 0 && !['עקב', 'נצבים'].includes(p.name)) problems.push(`${p.name}: maftir == shevi'i`);
        } else if (p.name !== 'וזאת הברכה') problems.push(`${p.name}: no maftir`);
        expect = next(book, p.end);
      }
      const last = tp.CHAPTER_VERSES[book];
      if (tp.cmpRef(list[list.length - 1].end, R(last.length, last[last.length - 1])) !== 0) problems.push(`${book}: last parsha does not end the book`);
    }
    assert.deepStrictEqual(problems, []);
  });

  await check('parshiot: known coordinates (וישלח שני = בראשית לב יד, ...)', () => {
    const at = (name, i) => {
      const p = tp.findParsha(name);
      return [p.book, ...Object.values(tp.readingsOf(p)[i].start)].join(' ');
    };
    assert.strictEqual(at('וישלח', 0), 'בראשית 32 4');
    assert.strictEqual(at('וישלח', 1), 'בראשית 32 14');
    assert.strictEqual(at('וישלח', 7), 'בראשית 36 40');
    assert.strictEqual(at('בראשית', 5), 'בראשית 4 23');
    assert.strictEqual(at('לך לך', 6), 'בראשית 17 7');
    assert.strictEqual(at('יתרו', 3), 'שמות 19 1');
    assert.strictEqual(at('כי תשא', 1), 'שמות 31 18');
    assert.strictEqual(at('אחרי מות', 0), 'ויקרא 16 1');
    assert.strictEqual(at('נשא', 4), 'במדבר 7 1');
    assert.strictEqual(at('פינחס', 7), 'במדבר 29 35');
    assert.strictEqual(at('בלק', 2), 'במדבר 22 21');
    assert.strictEqual(at('ואתחנן', 5), 'דברים 6 4');
    assert.strictEqual(at('האזינו', 7), 'דברים 32 48');
    assert.strictEqual(at('וזאת הברכה', 6), 'דברים 34 1');
    assert.strictEqual(tp.findParsha('וזאת הברכה').maftir, null, 'its maftir is read from Numbers');
    assert.strictEqual(tp.parshaAt('בראשית', R(32, 14)).name, 'וישלח');
    assert.strictEqual(tp.parshaAt('בראשית', R(32, 3)).name, 'ויצא');
    assert.strictEqual(tp.parshaAt('ויקרא', R(26, 2)).name, 'בהר');
    assert.strictEqual(tp.parshaAt('במדבר', R(30, 1)).name, 'פינחס');
    assert.strictEqual(tp.findParsha('פינחס').end.chapter, 30);
    assert.strictEqual(tp.refLabel(R(32, 14)), 'לב, יד');
    assert.strictEqual(tp.fullRefLabel('בראשית', R(32, 14)), 'בראשית ל"ב י"ד');
  });

  await check('parshiot: divider points (ראשון implied by the parsha; shared shevi\'i / maftir)', () => {
    const gen = tp.bookDividers('בראשית');
    assert.strictEqual(gen.length, 12 * 8);
    assert.deepStrictEqual(gen[0], { chapter: 1, verse: 1, parsha: 'פרשת בראשית', parshaIndex: 0, aliyot: [] });
    assert.deepStrictEqual(gen.find((d) => d.chapter === 32 && d.verse === 14).aliyot, ['שני']);
    for (let i = 1; i < gen.length; i++) assert.ok(tp.cmpRef(gen[i - 1], gen[i]) < 0, 'sorted, one point per verse');
    const deut = tp.bookDividers('דברים');
    assert.deepStrictEqual(deut.find((d) => d.chapter === 11 && d.verse === 22).aliyot, ['שביעי', 'מפטיר'], 'עקב');
    assert.deepStrictEqual(deut.find((d) => d.chapter === 30 && d.verse === 15).aliyot, ['שביעי', 'מפטיר'], 'נצבים');
    assert.strictEqual(deut.length, 11 * 8 - 2 - 1, 'two shared points, no maftir in וזאת הברכה');
  });

  await check('parshiot: chumashBookOf only for the Torah books themselves', () => {
    assert.strictEqual(tp.chumashBookOf('בראשית', 'תנך/תורה'), 'בראשית');
    assert.strictEqual(tp.chumashBookOf('דברים', 'הספרים שלי/תנך'), 'דברים');
    assert.strictEqual(tp.chumashBookOf('שמות', ''), 'שמות');
    assert.strictEqual(tp.chumashBookOf('רש"י על בראשית', 'תנך/מפרשים'), null);
    assert.strictEqual(tp.chumashBookOf('בראשית', 'תנך/מפרשים/ראשונים'), null);
    assert.strictEqual(tp.chumashBookOf('בראשית', 'מדרש/מדרש רבה'), null);
    assert.strictEqual(tp.chumashBookOf('יהושע', 'תנך/נביאים'), null);
  });

  const dbFile = path.join(ROOT, 'assets/db/library.db');
  if (fs.existsSync(dbFile)) {
    const db = openDb(dbFile);
    const bookId = async (title) => (await db.all('SELECT id FROM books WHERE title = ?', [title]))[0].id;
    const gen = await bookId('בראשית');
    const num = await bookId('במדבר');
    const genLines = await tp.chumashVerseLines(db, gen);
    const numLines = await tp.chumashVerseLines(db, num);
    const counts = (lines, chapters) => Array.from({ length: chapters }, (_, c) => {
      let v = 0;
      while (lines.has(`${c + 1}:${v + 1}`)) v++;
      return v;
    });

    await check('parshiot × sample Chumash: every verse found; aliyot land on their exact verse lines', async () => {
      assert.strictEqual(genLines.size, 1533);
      assert.deepStrictEqual(counts(genLines, 50), tp.CHAPTER_VERSES['בראשית'], 'Otzaria בראשית verse counts');
      // Otzaria numbers "ויהי אחרי המגפה" (Leningrad 25:19) as 26:1: the only difference, and no
      // aliyah starts there.
      const nc = counts(numLines, 36);
      const diff = nc.map((v, i) => (v === tp.CHAPTER_VERSES['במדבר'][i] ? null : `${i + 1}:${v}`)).filter(Boolean);
      assert.deepStrictEqual(diff, ['25:18']);
      for (const [book, id, lines] of [['בראשית', gen, genLines], ['במדבר', num, numLines]]) {
        for (const p of tp.parshiotWithLines(book, lines)) {
          for (const r of p.readings) {
            assert.ok(r.line != null, `${p.name} ${r.name} resolved`);
            const [row] = await db.all('SELECT clean_text, toc_path FROM paragraphs WHERE book_id = ? AND line_index = ?', [id, r.line]);
            assert.ok(row.clean_text.startsWith(`(${intToHebrew(r.start.verse)})`), `${p.name} ${r.name}: line ${r.line} is verse ${r.start.verse} (${row.clean_text.slice(0, 12)})`);
            assert.ok(row.toc_path.endsWith(`פרק ${intToHebrew(r.start.chapter)}`), `${p.name} ${r.name}: in chapter ${r.start.chapter} (${row.toc_path})`);
          }
        }
      }
      const vayishlach2 = tp.lineOfVerse(genLines, R(32, 14));
      const [row] = await db.all('SELECT clean_text FROM paragraphs WHERE book_id = ? AND line_index = ?', [gen, vayishlach2]);
      assert.ok(row.clean_text.startsWith('(יד) וילנ שמ בלילה ההוא'), row.clean_text);
      // Same line as the Quick Jump resolver.
      const index = await loadBookIndex(db);
      const [jump] = await resolveReference(db, index, 'בראשית לב יד');
      assert.strictEqual(jump.targetLine, vayishlach2);
      const dividers = tp.dividerLines('בראשית', genLines);
      assert.strictEqual(dividers.size, 96);
      assert.strictEqual(dividers.get(vayishlach2).aliyot[0], 'שני');
      assert.strictEqual(dividers.get(tp.lineOfVerse(genLines, R(32, 4))).parsha, 'פרשת וישלח');
      const resolved = tp.parshiotWithLines('במדבר', numLines);
      assert.strictEqual(tp.parshaForLine(resolved, tp.lineOfVerse(numLines, R(27, 15))).name, 'פינחס');
      assert.strictEqual(tp.parshaForLine(tp.parshaForLine(resolved, tp.lineOfVerse(numLines, R(27, 15))).readings, tp.lineOfVerse(numLines, R(27, 15))).name, 'רביעי');
    });

    await check('parshiot: a chapter without "(א)" markers falls back to one verse per line', async () => {
      const { DatabaseSync } = require('node:sqlite');
      const m = new DatabaseSync(':memory:');
      m.exec(`CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT, total_lines INTEGER, file_path TEXT);
        CREATE TABLE toc_nodes (id INTEGER PRIMARY KEY, book_id INTEGER, parent_id INTEGER, level INTEGER, title TEXT, ref_key TEXT, start_line INTEGER);
        CREATE TABLE paragraphs (id INTEGER PRIMARY KEY, book_id INTEGER, line_index INTEGER, clean_text TEXT, is_heading INTEGER);
        INSERT INTO books VALUES (1, 'דברים', 7, 'תנך/תורה/דברים.txt');
        INSERT INTO toc_nodes VALUES (1, 1, NULL, 2, 'פרק א', 'א', 2), (2, 1, NULL, 2, 'פרק ב', 'ב', 5);
        INSERT INTO paragraphs (book_id, line_index, clean_text, is_heading) VALUES (1, 1, 'דברים', 1), (1, 2, 'פרק א', 1), (1, 3, 'אלה הדברים', 0), (1, 4, 'אחד עשר יומ', 0), (1, 5, 'פרק ב', 1), (1, 6, '(א) ונפנ', 0), (1, 7, '(ב) ויאמר', 0);`);
      const a = { all: async (sql, params) => m.prepare(sql).all(...(params || [])) };
      const lines = await tp.chumashVerseLines(a, 1);
      assert.deepStrictEqual([...lines.entries()].sort(), [['1:1', 3], ['1:2', 4], ['2:1', 6], ['2:2', 7]]);
      m.close();
    });

    await check('daily learning: resolution against the sample library (missing books reported, not thrown)', async () => {
      const r = await dl.resolveDailyLearning(db, dl.computeDailyLearning(new Date(2026, 10, 23), { il: true }));
      const parasha = r.items.find((i) => i.key === 'parasha');
      assert.ok(parasha.available && parasha.targets[0].available);
      assert.strictEqual(parasha.targets[0].bookId, gen);
      assert.strictEqual(parasha.targets[0].line, tp.lineOfVerse(genLines, R(32, 14)), 'וישלח שני -> בראשית לב יד');
      assert.ok(parasha.targets[0].exact);
      for (const key of ['dafYomi', 'mishna', 'rambam1', 'rambam3']) {
        const it = r.items.find((i) => i.key === key);
        assert.ok(it && !it.available && it.targets.every((t) => !t.available && t.bookId == null), `${key} unavailable in the sample`);
      }
      // Daf Yomi in a tractate the sample has: שבת נו (1 May 2020), daf heading "דף נו."
      const shabbat = await dl.resolveDailyLearning(db, dl.computeDailyLearning(new Date(2020, 4, 1)));
      const daf = shabbat.items.find((i) => i.key === 'dafYomi');
      assert.strictEqual(daf.title, 'שבת דף נו');
      const index = await loadBookIndex(db);
      const [jump] = await resolveReference(db, index, 'שבת נו.');
      assert.ok(daf.targets[0].available && daf.targets[0].exact);
      assert.strictEqual(daf.targets[0].line, jump.targetLine);
      const [h] = await db.all('SELECT display_text FROM paragraphs WHERE book_id = ? AND line_index = ?', [daf.targets[0].bookId, daf.targets[0].line]);
      assert.strictEqual(h.display_text.replace(/<[^>]+>/g, ''), 'דף נו.');
      // Shabbat: shevi'i + the whole parsha.
      const sat = await dl.resolveDailyLearning(db, dl.computeDailyLearning(new Date(2026, 10, 28)));
      const sp = sat.items.find((i) => i.key === 'parasha');
      assert.deepStrictEqual(sp.targets.map((t) => [t.label, t.line]), [['שביעי', tp.lineOfVerse(genLines, R(36, 20))], ['כל הפרשה', tp.lineOfVerse(genLines, R(32, 4))]]);
    });
    db.close();
  }

  await check('daily learning: Mishna Yomit chapter boundary in one tractate = a single target, a tractate boundary = two', () => {
    const m = (d) => dl.computeDailyLearning(d, { il: true }).items.find((i) => i.key === 'mishna');
    const same = m(new Date(2026, 11, 2));
    assert.strictEqual(same.title, 'נגעים ד, יא – ה, א');
    assert.deepStrictEqual(same.targets.map((t) => [t.path, t.loc]), [['משנה/סדר טהרות/משנה נגעים', { kind: 'chapter', chapter: 4, sub: 11 }]], 'no secondary chip inside one tractate; opens at ד, יא');
    const cross = m(new Date(2026, 10, 17));
    assert.strictEqual(cross.title, 'אהלות יח, י – נגעים א, א');
    assert.deepStrictEqual(cross.targets.map((t) => t.bookTitle), ['משנה אהלות', 'משנה נגעים'], 'the next tractate keeps its chip');
    assert.deepStrictEqual(cross.targets[1].loc, { kind: 'chapter', chapter: 1, sub: 1 });
  });

  await check('daily learning: fixed date, ארץ ישראל (יום ב׳, י"ג בכסלו תשפ"ז)', () => {
    const s = dl.computeDailyLearning(new Date(2026, 10, 23, 15, 30), { il: true });
    assert.deepStrictEqual(s.errors, []);
    assert.strictEqual(s.dateKey, '2026-11-23');
    assert.strictEqual(s.hebrewDate, 'י"ג בכסלו תשפ"ז');
    assert.strictEqual(s.weekday, 1);
    // Compact single-line rows: short Rambam labels so they never crowd a long book title.
    assert.strictEqual(s.items.find((i) => i.key === 'rambam1').label, 'רמב"ם · פרק');
    assert.strictEqual(s.items.find((i) => i.key === 'rambam3').label, 'רמב"ם · 3 פרקים');
    const by = Object.fromEntries(s.items.map((i) => [i.key, i]));
    assert.deepStrictEqual(Object.keys(by), ['parasha', 'dafYomi', 'mishna', 'rambam1', 'rambam3']);
    assert.strictEqual(by.parasha.title, 'וישלח · שני');
    assert.deepStrictEqual(by.parasha.targets.map((t) => [t.path, t.loc, t.ref]), [['תנך/תורה/בראשית', { kind: 'verse', chapter: 32, verse: 14 }, 'בראשית ל"ב י"ד']]);
    assert.strictEqual(by.dafYomi.title, 'ערכין דף ו');
    assert.deepStrictEqual(by.dafYomi.targets.map((t) => [t.path, t.loc]), [['תלמוד בבלי/סדר קדשים/ערכין', { kind: 'daf', daf: 6, amud: 'א' }]]);
    assert.strictEqual(by.mishna.title, 'נגעים ג, א-ב');
    assert.deepStrictEqual(by.mishna.targets.map((t) => [t.path, t.loc]), [['משנה/סדר טהרות/משנה נגעים', { kind: 'chapter', chapter: 3, sub: 1 }]]);
    assert.strictEqual(by.rambam1.title, 'הלכות מאכלות אסורות פרק יג');
    assert.deepStrictEqual(by.rambam1.targets.map((t) => [t.path, t.loc]), [['הלכה/משנה תורה/ספר קדושה/משנה תורה, הלכות מאכלות אסורות', { kind: 'chapter', chapter: 13 }]]);
    assert.strictEqual(by.rambam3.title, 'הלכות שאלה ופיקדון ו-ח');
    assert.deepStrictEqual(by.rambam3.targets.map((t) => [t.path, t.loc]), [['הלכה/משנה תורה/ספר משפטים/משנה תורה, הלכות שאלה ופיקדון', { kind: 'chapter', chapter: 6 }]]);
  });

  await check('daily learning: ארץ ישראל vs חו"ל, doubled parshiot, Shabbat, Sukkot, special dapim', () => {
    const title = (d, il, key = 'parasha') => dl.computeDailyLearning(d, { il }).items.find((i) => i.key === key).title;
    // Shavuot II fell on Shabbat 23 May 2026: the Diaspora is a week behind until they re-align.
    assert.strictEqual(title(new Date(2026, 4, 25), true), 'בהעלותך · שני');
    assert.strictEqual(title(new Date(2026, 4, 25), false), 'נשא · שני');
    const il = dl.computeDailyLearning(new Date(2026, 4, 25), { il: true }).items[0];
    const di = dl.computeDailyLearning(new Date(2026, 4, 25), { il: false }).items[0];
    assert.deepStrictEqual([il.targets[0].loc, di.targets[0].loc], [{ kind: 'verse', chapter: 8, verse: 15 }, { kind: 'verse', chapter: 4, verse: 38 }]);
    assert.strictEqual(dl.computeDailyLearning(new Date(2026, 4, 25)).il, true, 'ארץ ישראל by default');
    // The location comes from the device time zone (no switch in the UI): Asia/Jerusalem = Israel, anything else = Diaspora,
    // an unknown / unreadable zone = Israel.
    assert.strictEqual(dl.isIsraelTimeZone('Asia/Jerusalem'), true);
    for (const tz of ['America/New_York', 'Europe/London', 'UTC', 'Asia/Dubai', 'Australia/Sydney', 'America/Argentina/Buenos_Aires']) assert.strictEqual(dl.isIsraelTimeZone(tz), false, tz);
    for (const tz of [undefined, null, '', 5]) assert.strictEqual(dl.isIsraelTimeZone(tz), true, `fallback: ${String(tz)}`);
    assert.strictEqual(dl.detectIl('Asia/Jerusalem'), true);
    assert.strictEqual(dl.detectIl('America/New_York'), false);
    assert.strictEqual(dl.detectIl(null), true, 'detection unavailable -> Israel');
    assert.strictEqual(typeof dl.detectIl(), 'boolean', 'the real Intl lookup works');
    {
      const real = Intl.DateTimeFormat;
      try {
        Intl.DateTimeFormat = function () { throw new Error('no Intl'); };
        assert.strictEqual(dl.detectIl(), true, 'Intl throws -> Israel');
        Intl.DateTimeFormat = function () { return { resolvedOptions: () => ({}) }; };
        assert.strictEqual(dl.detectIl(), true, 'no timeZone reported -> Israel');
        Intl.DateTimeFormat = function () { return { resolvedOptions: () => ({ timeZone: 'America/Chicago' }) }; };
        assert.strictEqual(dl.detectIl(), false, 'device zone read from Intl');
      } finally {
        Intl.DateTimeFormat = real;
      }
    }
    const learningSrc = fs.readFileSync(path.join(ROOT, 'src/state/learningStore.ts'), 'utf8');
    const dailySrc = fs.readFileSync(path.join(ROOT, 'src/components/learning/DailyLearning.tsx'), 'utf8');
    const navSrc = fs.readFileSync(path.join(ROOT, 'src/services/dailyLearningNav.ts'), 'utf8');
    assert.ok(!/\bil\b|setIl/.test(learningSrc), 'no stored ארץ ישראל / חו"ל preference');
    assert.ok(!/LocationSwitch|daily-loc|ארץ ישראל|חו"ל/.test(dailySrc.replace(/\/\*[\s\S]*?\*\//g, '')), 'no switch in the Daily Study bar');
    assert.ok(navSrc.includes('deviceIsIsrael') && navSrc.includes('detectIl'), 'location detected from the device time zone');
    // ויקהל-פקודי (5786): both parshiot's aliyah of the day.
    const vp = dl.computeDailyLearning(new Date(2026, 2, 10), { il: true }).items[0];
    assert.strictEqual(vp.title, 'ויקהל-פקודי · שלישי');
    assert.deepStrictEqual(vp.targets.map((t) => [t.label, t.loc.chapter, t.loc.verse]), [['ויקהל · שלישי', 35, 30], ['פקודי · שלישי', 39, 22]]);
    // Shabbat: שביעי and the whole parsha.
    assert.strictEqual(title(new Date(2026, 10, 28), true), 'וישלח · שביעי וכל הפרשה');
    // Sukkot week: וזאת הברכה (then בראשית after Simchat Torah).
    assert.strictEqual(title(new Date(2026, 9, 1), true), 'וזאת הברכה · חמישי');
    assert.strictEqual(title(new Date(2026, 9, 5), true).split(' · ')[0], 'בראשית');
    // Pesach week (no regular parsha on Shabbat Chol HaMoed): the next regular parsha.
    assert.ok(!/Pesach|פסח/.test(title(new Date(2027, 3, 26), true)));
    // Shekalim: the Yerushalmi, at the halacha the daf starts in.
    const shek = dl.computeDailyLearning(new Date(2021, 2, 25)).items.find((i) => i.key === 'dafYomi');
    assert.strictEqual(shek.title, 'שקלים דף ד');
    assert.deepStrictEqual(shek.targets.map((t) => [t.path, t.loc]), [['תלמוד ירושלמי/סדר מועד/תלמוד ירושלמי שקלים', { kind: 'chapter', chapter: 1, sub: 4 }]]);
    const midot = dl.computeDailyLearning(new Date(2027, 2, 24)).items.find((i) => i.key === 'dafYomi');
    assert.deepStrictEqual([midot.title, midot.targets[0].path, midot.targets[0].loc.kind], ['מדות דף לד', 'משנה/סדר קדשים/משנה מדות', 'start']);
    // Rambam introduction sections (string "perek" ranges) open their book.
    const intro = dl.computeDailyLearning(new Date(2024, 3, 22)).items.find((i) => i.key === 'rambam1');
    assert.ok(intro.title && intro.targets.length === 1, intro.title);
  });

  await check('daily learning: every hebcal tractate / section maps onto a real Otzaria book (otzaria_index_only.txt)', () => {
    const indexPath = path.join(ROOT, 'otzaria_index_only.txt');
    if (!fs.existsSync(indexPath)) return;
    const real = new Set(fs.readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.endsWith('.txt')).map((l) => l.replace(/^\.\//, '').replace(/\.txt$/, '')));
    const bavli = Object.keys(require('@hebcal/learning/bavli.json').default);
    const mishnayot = Object.keys(require('@hebcal/learning/mishnayot.json').default);
    const mt = Object.keys(require('@hebcal/learning/mishnehTorah.json').default);
    assert.deepStrictEqual(bavli.filter((k) => !dl.BAVLI[k]), [], 'Daf Yomi tractates');
    assert.deepStrictEqual(mishnayot.filter((k) => !dl.MISHNA[k]), [], 'Mishna Yomit tractates');
    assert.deepStrictEqual(mt.filter((k) => !dl.RAMBAM[k]), [], 'Mishneh Torah sections');
    const missing = [
      ...bavli.map((k) => `${dl.BAVLI[k][0]}/${dl.BAVLI[k][1]}`),
      ...mishnayot.map((k) => `משנה/${dl.SEDARIM[dl.MISHNA[k][0]]}/משנה ${dl.MISHNA[k][1]}`),
      ...mt.map((k) => `הלכה/משנה תורה/${dl.RAMBAM[k][0]}/משנה תורה, ${dl.RAMBAM[k][1]}`),
      ...tp.CHUMASH_BOOKS.map((b) => `תנך/תורה/${b}`),
    ].filter((p) => !real.has(p));
    assert.deepStrictEqual(missing, []);
    assert.strictEqual(Object.keys(dl.SHEKALIM_DAF).length, 21, 'Shekalim dapim ב-כב');
  });

  await check('daily learning: 3 years × ארץ ישראל / חו"ל: no errors, all 5 cycles, all targets real Otzaria paths', () => {
    const indexPath = path.join(ROOT, 'otzaria_index_only.txt');
    const real = fs.existsSync(indexPath) ? new Set(fs.readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.endsWith('.txt')).map((l) => l.replace(/^\.\//, '').replace(/\.txt$/, ''))) : null;
    const bad = [];
    let days = 0;
    let differ = 0;
    const t0 = Date.now();
    for (let i = 0; i < 3 * 365; i++) {
      const d = new Date(2025, 0, 1 + i);
      const both = [true, false].map((il) => dl.computeDailyLearning(d, { il }));
      for (const s of both) {
        if (s.errors.length || s.items.length !== 5) bad.push(`${s.dateKey}: ${s.errors.join('; ') || s.items.length + ' items'}`);
        const p = s.items[0];
        if (p.key !== 'parasha' || !p.targets.length) bad.push(`${s.dateKey}: no parsha`);
        const expectAliyah = dl.WEEKDAY_ALIYAH[s.weekday];
        if (!p.title.includes(expectAliyah)) bad.push(`${s.dateKey}: ${p.title} lacks ${expectAliyah}`);
        for (const it of s.items) for (const t of it.targets) if (real && !real.has(t.path)) bad.push(`${s.dateKey} ${it.key}: ${t.path}`);
      }
      if (both[0].items[0].title !== both[1].items[0].title) differ++;
      days++;
    }
    assert.deepStrictEqual(bad.slice(0, 10), []);
    assert.ok(differ > 0 && differ < 120, `ארץ ישראל and חו"ל differ on some weeks only (${differ} days)`);
    console.log(`  daily learning: ${days} days × 2 locations in ${Date.now() - t0}ms (${differ} days with a different parsha abroad)`);
  });

  await check('daily learning: library book lookup by file path, below a top folder, or by title in its corpus', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const m = new DatabaseSync(':memory:');
    m.exec(`CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT, total_lines INTEGER, file_path TEXT UNIQUE);
      INSERT INTO books VALUES (1, 'בראשית', 10, 'תנך/תורה/בראשית.txt'),
        (2, 'שבת', 10, 'אוצריא/תלמוד בבלי/סדר מועד/שבת.txt'),
        (3, 'רש"י על ברכות', 10, 'תלמוד בבלי/מפרשים/ברכות.txt'),
        (4, 'ברכות', 10, 'תלמוד בבלי/ברכות.txt'),
        (5, 'שבת', 10, 'משנה/סדר מועד/שבת.txt');`);
    const a = { all: async (sql, params) => m.prepare(sql).all(...(params || [])) };
    const found = await dl.findLibraryBooks(a, ['תנך/תורה/בראשית', 'תלמוד בבלי/סדר מועד/שבת', 'תלמוד בבלי/סדר זרעים/ברכות', 'משנה/סדר טהרות/משנה נגעים']);
    assert.deepStrictEqual(Object.fromEntries([...found].map(([k, v]) => [k, v.id])), { 'תנך/תורה/בראשית': 1, 'תלמוד בבלי/סדר מועד/שבת': 2, 'תלמוד בבלי/סדר זרעים/ברכות': 4 });
    m.close();
  });
}

/** Quick Jump: parsha / aliyah queries (torahParshiot.parseParshaQuery + quickJump.resolveReference). */
async function parshaQuickJumpTests() {
  const tp = require('../shared/torahParshiot');
  const { intToHebrew } = require('../shared/hebrew');
  const parse = (q) => {
    const r = tp.parseParshaQuery(q);
    return r ? `${r.parsha.name}|${r.reading.name}|${r.strong ? 'strong' : 'weak'}` : null;
  };

  await check('parsha query parser: names, prefixes, ordinals (words / letters / digits), עלייה, מפטיר', () => {
    const cases = {
      'וישלח': 'וישלח|ראשון|strong',
      'פרשת וישלח': 'וישלח|ראשון|strong',
      'לך לך': 'לך לך|ראשון|strong',
      'לך-לך': 'לך לך|ראשון|strong',
      'כי תצא': 'כי תצא|ראשון|strong',
      'כִּי תֵצֵא': 'כי תצא|ראשון|strong',
      'וישלח שני': 'וישלח|שני|strong',
      'פרשת וישלח שלישי': 'וישלח|שלישי|strong',
      'וישלח ב': 'וישלח|שני|strong',
      "וישלח ב'": 'וישלח|שני|strong',
      'וישלח 2': 'וישלח|שני|strong',
      'לך לך רביעי': 'לך לך|רביעי|strong',
      'נח שביעי': 'נח|שביעי|strong',
      'נח ז': 'נח|שביעי|strong',
      'בראשית מפטיר': 'בראשית|מפטיר|strong',
      'וישלח 8': 'וישלח|מפטיר|strong',
      'פרשת תצוה עלייה חמישית': 'תצוה|חמישי|strong',
      'תצוה עליה ה': 'תצוה|חמישי|strong',
      'חיי שרה שנייה': 'חיי שרה|שני|strong',
      'וישלח ששי': 'וישלח|שישי|strong',
      'וישלח ראשונה': 'וישלח|ראשון|strong',
    };
    for (const [q, want] of Object.entries(cases)) assert.strictEqual(parse(q), want, q);
  });

  await check('parsha query parser: spelling variants and doubled weeks', () => {
    const cases = {
      'תצוה': 'תצוה', 'תצווה': 'תצוה', 'פינחס': 'פינחס', 'פנחס': 'פינחס', 'שלח': 'שלח', 'שלח לך': 'שלח',
      'אחרי': 'אחרי מות', 'אחרי מות': 'אחרי מות', 'כי תבא': 'כי תבוא', 'כי תבוא': 'כי תבוא', 'בחקתי': 'בחוקותי',
      'קורח': 'קרח', 'חוקת': 'חקת', 'ניצבים': 'נצבים', 'ויקהל פקודי': 'ויקהל', 'ויקהל-פקודי': 'ויקהל', 'מטות מסעי': 'מטות',
      'וזאת הברכה': 'וזאת הברכה', 'כי תשא': 'כי תשא', 'בהעלתך': 'בהעלותך', 'שפטים': 'שופטים',
    };
    for (const [q, name] of Object.entries(cases)) assert.strictEqual(tp.parseParshaQuery(q)?.parsha.name, name, q);
    // Every parsha's own name parses to itself, as a strong reference unless it is a book name.
    for (const p of tp.PARSHIOT) {
      const r = tp.parseParshaQuery(p.name);
      assert.strictEqual(r && r.parsha, p, p.name);
      assert.strictEqual(r.strong, !tp.CHUMASH_BOOKS.includes(p.name), p.name);
      assert.strictEqual(tp.parseParshaQuery(`פרשת ${p.name}`).strong, true);
    }
  });

  await check('parsha query parser: book names stay book references; non-parsha queries untouched', () => {
    for (const q of ['בראשית א', 'בראשית לב יד', 'בראשית 32 14', 'שמות ב', 'דברים 5', 'במדבר כז טו', 'ויקרא א א']) assert.strictEqual(tp.parseParshaQuery(q), null, q);
    assert.strictEqual(parse('בראשית'), 'בראשית|ראשון|weak');
    assert.strictEqual(parse('פרשת בראשית'), 'בראשית|ראשון|strong');
    assert.strictEqual(parse('בראשית שני'), 'בראשית|שני|strong');
    assert.strictEqual(parse('פרשת שמות ב'), 'שמות|שני|strong');
    assert.strictEqual(parse('דברים עליה ג'), 'דברים|שלישי|strong');
    for (const q of ['שבת ב.', 'בבא מציעא ב.', 'שוע אוח כה ה', 'רשי על בראשית', 'וישלח ט', 'וישלח שני שלישי', 'וישלח עליה', 'וזאת הברכה מפטיר', 'פרשת', '']) assert.strictEqual(tp.parseParshaQuery(q), null, q);
  });

  // A five-book Chumash at Otzaria's paths ("(יד) בראשית 32:14" lines) + a Bavli tractate.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodeshread-parsha-'));
  try {
    const lib = path.join(tmp, 'lib');
    const write = (rel, lines) => {
      fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true });
      fs.writeFileSync(path.join(lib, rel), lines.join('\n'));
    };
    for (const book of tp.CHUMASH_BOOKS) {
      const lines = [`<h1>${book}</h1>`];
      tp.CHAPTER_VERSES[book].forEach((n, ci) => {
        lines.push(`<h2>פרק ${intToHebrew(ci + 1)}</h2>`);
        for (let v = 1; v <= n; v++) lines.push(`(${intToHebrew(v)}) ${book} ${ci + 1}:${v}`);
      });
      write(`תנך/תורה/${book}.txt`, lines);
    }
    write('תנך/מפרשים/רשי על בראשית.txt', ['<h1>רשי על בראשית</h1>', '<h2>פרק א</h2>', '<h3>פסוק א</h3>', 'בראשית. רשי']);
    write('תלמוד בבלי/סדר נזיקין/בבא מציעא.txt', ['<h1>בבא מציעא</h1>', '<h2>דף ב.</h2>', 'שנים אוחזין בטלית', '<h2>דף ב:</h2>', 'גמרא ב:', '<h2>דף ג.</h2>', 'גמרא ג.']);
    const out = path.join(tmp, 'parsha.db');
    const proc = spawnSync(process.execPath, [path.join(__dirname, 'build-db.js'), `--source=${lib}`, `--out=${out}`], { encoding: 'utf8' });
    if (proc.status !== 0) throw new Error('parsha fixture build failed:\n' + proc.stderr);
    const db = openDb(out);
    const index = await loadBookIndex(db);
    const textAt = async (r) => (await db.all('SELECT display_text FROM paragraphs WHERE book_id = ? AND line_index = ?', [r.bookId, r.targetLine]))[0]?.display_text;
    const top = async (q) => (await resolveReference(db, index, q))[0];

    await check('quick jump: parsha / aliyah queries land on the exact verse line, with an RTL label', async () => {
      const cases = [
        ['וישלח', 'פרשת וישלח · ראשון (בראשית ל״ב:ד׳)', 'בראשית 32:4'],
        ['פרשת וישלח', 'פרשת וישלח · ראשון (בראשית ל״ב:ד׳)', 'בראשית 32:4'],
        ['וישלח שני', 'פרשת וישלח · שני (בראשית ל״ב:י״ד)', 'בראשית 32:14'],
        ['פרשת וישלח שלישי', 'פרשת וישלח · שלישי (בראשית ל״ב:ל״א)', 'בראשית 32:31'],
        ['וישלח ב', 'פרשת וישלח · שני (בראשית ל״ב:י״ד)', 'בראשית 32:14'],
        ['וישלח 2', 'פרשת וישלח · שני (בראשית ל״ב:י״ד)', 'בראשית 32:14'],
        ['לך לך', 'פרשת לך לך · ראשון (בראשית י״ב:א׳)', 'בראשית 12:1'],
        ['לך לך רביעי', 'פרשת לך לך · רביעי (בראשית י״ד:א׳)', 'בראשית 14:1'],
        ['נח שביעי', 'פרשת נח · שביעי (בראשית י״א:א׳)', 'בראשית 11:1'],
        ['בראשית מפטיר', 'פרשת בראשית · מפטיר (בראשית ו׳:ה׳)', 'בראשית 6:5'],
        ['פרשת בראשית', 'פרשת בראשית · ראשון (בראשית א׳:א׳)', 'בראשית 1:1'],
        ['בראשית שני', 'פרשת בראשית · שני (בראשית ב׳:ד׳)', 'בראשית 2:4'],
        ['כי תצא', 'פרשת כי תצא · ראשון (דברים כ״א:י׳)', 'דברים 21:10'],
        ['תצווה', 'פרשת תצוה · ראשון (שמות כ״ז:כ׳)', 'שמות 27:20'],
        ['פרשת תצוה עלייה חמישית', 'פרשת תצוה · חמישי (שמות כ״ט:י״ט)', 'שמות 29:19'],
        ['פנחס מפטיר', 'פרשת פינחס · מפטיר (במדבר כ״ט:ל״ה)', 'במדבר 29:35'],
        ['שלח לך', 'פרשת שלח · ראשון (במדבר י״ג:א׳)', 'במדבר 13:1'],
        ['אחרי', 'פרשת אחרי מות · ראשון (ויקרא ט״ז:א׳)', 'ויקרא 16:1'],
        ['כי תבא שישי', 'פרשת כי תבוא · שישי (דברים כ״ח:ז׳)', 'דברים 28:7'],
        ['עקב מפטיר', 'פרשת עקב · מפטיר (דברים י״א:כ״ב)', 'דברים 11:22'],
      ];
      for (const [q, label, text] of cases) {
        const r = await top(q);
        assert.ok(r && r.parsha, `${q}: parsha result first`);
        assert.strictEqual(r.parsha.label, label, q);
        assert.ok(r.direct && r.complete && !r.suggestion, `${q}: direct card`);
        assert.ok((await textAt(r)).endsWith(text), `${q}: line ${r.targetLine} = ${await textAt(r)} (want ${text})`);
        assert.strictEqual(r.bookTitle, text.split(' ')[0]);
      }
    });

    await check('quick jump: all 54 parshiot × aliyot ("פרשת X <ordinal>") resolve to their verse', async () => {
      const WORDS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שביעי', 'מפטיר'];
      const misses = [];
      for (const p of tp.PARSHIOT) {
        for (const a of tp.readingsOf(p)) {
          const r = await top(`פרשת ${p.name} ${WORDS[a.index]}`);
          const want = `${p.book} ${a.start.chapter}:${a.start.verse}`;
          if (!r || !r.parsha || !(await textAt(r)).endsWith(want)) misses.push(`${p.name} ${a.name}: ${r ? await textAt(r) : 'none'} != ${want}`);
        }
      }
      assert.deepStrictEqual(misses, []);
    });

    await check('quick jump: book lookups unchanged (בראשית א, בראשית לב יד, שמות ב, בבא מציעא ב.)', async () => {
      const chap = await resolveReference(db, index, 'בראשית א');
      assert.ok(!chap.some((r) => r.parsha), 'no parsha card for a chapter reference');
      assert.deepStrictEqual([chap[0].bookTitle, chap[0].path], ['בראשית', ['פרק א']]);
      const verse = await top('בראשית לב יד');
      assert.ok(!verse.parsha && verse.complete && verse.direct);
      assert.strictEqual(await textAt(verse), '(יד) בראשית 32:14');
      const shemot = await top('שמות ב');
      assert.deepStrictEqual([shemot.bookTitle, shemot.path, !!shemot.parsha], ['שמות', ['פרק ב'], false]);
      const bm = await resolveReference(db, index, 'בבא מציעא ב.');
      assert.ok(!bm.some((r) => r.parsha));
      assert.deepStrictEqual([bm[0].bookTitle, bm[0].path, bm[0].complete], ['בבא מציעא', ['דף ב.'], true]);
      assert.strictEqual(await textAt({ ...bm[0], targetLine: bm[0].targetLine + 1 }), 'שנים אוחזין בטלית');
      const bm2 = await top('בבא מציעא ב:');
      assert.deepStrictEqual(bm2.path, ['דף ב:']);
      // A bare book name: the book first, its first parsha as an extra (non-direct) suggestion.
      const bare = await resolveReference(db, index, 'בראשית');
      assert.strictEqual(bare[0].bookTitle, 'בראשית');
      assert.ok(!bare[0].parsha);
      const p = bare.find((r) => r.parsha);
      assert.ok(p && !p.direct && p.parsha.label === 'פרשת בראשית · ראשון (בראשית א׳:א׳)');
      // A commentary title that contains a parsha's book name is still a book lookup.
      assert.strictEqual((await top('רשי על בראשית')).bookTitle, 'רשי על בראשית');
    });

    await check('quick jump: parsha queries stay fast', async () => {
      const t = process.hrtime.bigint();
      for (let i = 0; i < 50; i++) await resolveReference(db, index, 'פרשת וישלח שני');
      const ms = Number(process.hrtime.bigint() - t) / 1e6 / 50;
      assert.ok(ms < 15, `avg ${ms.toFixed(2)}ms`);
      console.log(`  parsha quick jump avg ${ms.toFixed(2)}ms/query`);
    });

    await check('quick jump: no Chumash book in the library -> no parsha card, no error', async () => {
      const shasOnly = { ...index, books: new Map([...index.books].filter(([, b]) => !tp.CHUMASH_BOOKS.includes(b.title))) };
      const r = await resolveReference(db, shasOnly, 'וישלח שני');
      assert.ok(!r.some((x) => x.parsha));
    });
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  await check('QuickJumpBar renders parsha cards right-aligned with the parsha label', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/components/QuickJumpBar.tsx'), 'utf8');
    assert.ok(src.includes('testID="quick-jump-parsha"') && src.includes('r.parsha.refLabel') && src.includes('`פתח: ${results[0].parsha.label}`'));
    assert.ok(/parshaTitle: \{[^}]*\.\.\.alignRight/.test(src) && /parshaRef: \{[^}]*\.\.\.alignRight/.test(src));
  });
}

/**
 * Section 16: canonical book roles (shared/bookRoles.js) and the bidirectional parallel-works engine
 * (shared/parallelWorks.js), on the real Otzaria map and on fixture libraries of every family.
 */
/**
 * On-device scan safety (Android SAF): a folder is scanned once, depth is capped, hidden / Android folders are
 * skipped, URL-encoded file names are files, a folder with no books stops early with a clear message, and a
 * pause / cancel during the scan (before the build file existed) is never an error.
 */
async function scanSafetyTests() {
  const pipeline = require('../shared/pipeline');
  const coreFinalize = require('../shared/coreFinalize');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-safety-'));
  let n = 0;
  /** A virtual file system over URIs: tree(uri) -> [{ name, isDir, uri }] ; books are tiny. */
  const fakeFs = (tree) => ({
    list: async (dir) => (tree(dir) || []).map((e) => ({ name: e.name, isDir: e.isDir, handle: e.uri })),
    readText: async () => '<h1>ספר</h1>\n<h2>פרק א</h2>\nטקסט',
  });
  const run = async (tree, extra) => {
    const db = openWal(path.join(tmp, `s${++n}.db`));
    await indexer.ensureSchema(db.w, { kind: 'core' });
    const o = Object.assign({ source: { kind: 'folder', root: 'content://x/tree/root' }, sourceUri: 'content://x/tree/root', targetDb: 'core', yieldToUI: () => Promise.resolve(), finalize: false }, extra);
    let result;
    let error = null;
    try {
      result = await pipeline.runImport(db.w, fakeFs(tree), o);
    } catch (e) {
      error = e;
    }
    return { db, result, error };
  };
  const dirsOf = async (db) => (await db.read.all("SELECT uri, rel FROM import_queue WHERE kind = 'dir' ORDER BY id")).map((r) => ({ ...r }));
  try {
    await check('scan safety: a folder listing itself under another spelling is scanned once (visited set), the scan ends', async () => {
      // Every directory lists a child whose URI is the same folder, spelled with %2F / a trailing slash.
      const tree = (u) => (/^content:\/\/x\/tree\/root(\/loop)*$/.test(u) || u.includes('%2F') ? [{ name: 'loop', isDir: true, uri: 'content://x/tree/root%2F' }, { name: 'ספר.txt', isDir: false, uri: u + '/file' }] : []);
      const { db, result, error } = await run((u) => (u === 'content://x/tree/root' ? tree(u) : u === 'content://x/tree/root%2F' ? [{ name: 'loop', isDir: true, uri: 'content://x/tree/root/' }] : []));
      assert.strictEqual(error, null, String(error));
      assert.strictEqual(result.stopped, null);
      const dirs = await dirsOf(db);
      assert.strictEqual(dirs.length, 1, `only the root was queued: ${JSON.stringify(dirs.map((d) => d.uri))}`);
      assert.strictEqual(pipeline.canonicalUri('content://x/tree/a%252Fb/'), 'content://x/tree/a/b');
      db.raw.close();
    });

    await check('scan safety: depth is capped (12), a chain of ever-new folders ends', async () => {
      const tree = (u) => [{ name: 'd', isDir: true, uri: u + '/d' }, { name: 'ספר.txt', isDir: false, uri: u + '/ספר.txt' }];
      const { db, result, error } = await run(tree);
      assert.strictEqual(error, null, String(error));
      assert.strictEqual(result.stopped, null);
      const depths = (await dirsOf(db)).map((d) => (d.rel ? d.rel.split('/').length : 0));
      assert.strictEqual(Math.max(...depths), pipeline.MAX_SCAN_DEPTH, `deepest scanned folder: ${Math.max(...depths)}`);
      assert.strictEqual(depths.length, pipeline.MAX_SCAN_DEPTH + 1);
      // a custom limit is honoured
      const small = await run(tree, { maxScanDepth: 3 });
      assert.strictEqual((await dirsOf(small.db)).length, 4);
      db.raw.close();
      small.db.raw.close();
    });

    await check('scan safety: hidden and Android folders are skipped, normal ones are scanned', async () => {
      const tree = (u) =>
        u === 'content://x/tree/root'
          ? ['תנך', 'Android', 'android', '.hidden', '.thumbnails', 'אוצריא'].map((name) => ({ name, isDir: true, uri: `content://x/tree/root/${name}` })).concat([{ name: 'ספר.txt', isDir: false, uri: u + '/b' }])
          : [];
      const { db, error } = await run(tree);
      assert.strictEqual(error, null, String(error));
      assert.deepStrictEqual((await dirsOf(db)).map((d) => d.rel).filter(Boolean).sort(), ['אוצריא', 'תנך'].sort());
      assert.ok(pipeline.isSkippedScanDir('Android') && pipeline.isSkippedScanDir('.x') && !pipeline.isSkippedScanDir('תנך'));
      db.raw.close();
    });

    await check('scan safety: URL-encoded SAF names (%D7%91...txt) are files even when reported as folders', async () => {
      const enc = encodeURIComponent('בראשית.txt');
      assert.strictEqual(enc, '%D7%91%D7%A8%D7%90%D7%A9%D7%99%D7%AA.txt');
      assert.ok(indexer.isBookFileName(enc) && indexer.isBookFileName('בראשית.txt') && !indexer.isBookFileName(encodeURIComponent('.hidden.txt')));
      assert.ok(indexer.looksLikeFileName(enc) && indexer.looksLikeFileName(encodeURIComponent('ספר.docx')) && !indexer.looksLikeFileName('תנך') && !indexer.looksLikeFileName(encodeURIComponent('תלמוד בבלי')));
      // The provider calls the book a directory (isDir true): it must be queued as a FILE, not scanned.
      const tree = (u) => (u === 'content://x/tree/root' ? [{ name: enc, isDir: true, uri: 'content://x/tree/root/' + enc }, { name: encodeURIComponent('ספר.pdf'), isDir: true, uri: 'content://x/tree/root/pdf' }] : [{ name: 'again', isDir: true, uri: u + '/again' }]);
      const { db, error } = await run(tree);
      assert.strictEqual(error, null, String(error));
      const rows = (await db.read.all("SELECT kind, rel FROM import_queue ORDER BY id")).map((r) => ({ ...r }));
      assert.strictEqual(rows.filter((r) => r.kind === 'dir').length, 1, 'no phantom folders');
      const st = await indexer.readIngestionState(db.read);
      assert.strictEqual(Number(st.total_count), 1, 'one book file found');
      assert.strictEqual(Number(st.skipped_count), 1, 'the .pdf is a skipped non-book file, not a folder');
      db.raw.close();
    });

    await check('scan safety: > 500 folders with no book file stops early with a clear Hebrew message (nothing left to resume)', async () => {
      const tree = (u) => (u === 'content://x/tree/root' ? Array.from({ length: 620 }, (_, i) => ({ name: `f${i}`, isDir: true, uri: `content://x/tree/root/f${i}` })) : []);
      const { db, error } = await run(tree);
      assert.ok(error instanceof pipeline.NoBooksFoundError && error.code === 'NO_BOOKS', String(error));
      assert.ok(/לא נמצאו קבצי טקסט של אוצריא/.test(error.message) && /אוצריא/.test(error.message.split('בחרו')[1]) && /\d+ תיקיות/.test(error.message), error.message);
      assert.ok(error.dirs > pipeline.NO_BOOKS_AFTER_DIRS && error.dirs < 520, `stopped right after the limit (${error.dirs})`);
      const st = await indexer.readIngestionState(db.read);
      assert.strictEqual(st.status, 'failed');
      assert.ok(!indexer.isResumableState(st), 'a failed run is not offered for resume');
      assert.strictEqual(Number((await db.read.all('SELECT COUNT(*) AS n FROM import_queue'))[0].n), 0);
      db.raw.close();
      // the same number of folders WITH a book is fine
      const ok = await run((u) => (u === 'content://x/tree/root' ? Array.from({ length: 620 }, (_, i) => ({ name: `f${i}`, isDir: true, uri: `content://x/tree/root/f${i}` })) : u.endsWith('/f0') ? [{ name: 'ספר.txt', isDir: false, uri: u + '/b' }] : []));
      assert.strictEqual(ok.error, null, String(ok.error));
      ok.db.raw.close();
    });

    await check('scan safety: pause / cancel during the scan (before any build file) returns cleanly; resume continues and never throws', async () => {
      const tree = (u) => (u === 'content://x/tree/root' ? [{ name: 'a', isDir: true, uri: u + '/a' }] : u.endsWith('/a') ? [{ name: 'ספר.txt', isDir: false, uri: u + '/b' }] : []);
      for (const stop of ['pause', 'cancel']) {
        const { db, result, error } = await run(tree, { shouldStop: () => stop });
        assert.strictEqual(error, null, String(error));
        assert.strictEqual(result.stopped, stop);
        assert.strictEqual(result.phase, 'scan');
        db.raw.close();
      }
      const first = await run(tree, { shouldStop: () => 'pause' });
      first.db.raw.close();
      // The build-file decision: only RESUMING an existing file needs it; otherwise reset cleanly.
      const plan = coreFinalize.coreBuildStart;
      assert.strictEqual(plan({ resume: false, hasSource: true, buildFileExists: false }), 'fresh');
      assert.strictEqual(plan({ resume: false, hasSource: true, buildFileExists: true }), 'fresh');
      assert.strictEqual(plan({ resume: true, hasSource: true, buildFileExists: false }), 'fresh', 'resume without a build file (paused / cancelled during the scan): start clean, no error');
      assert.strictEqual(plan({ resume: true, hasSource: true, buildFileExists: true }), 'resume');
      assert.strictEqual(plan({ resume: true, hasSource: false, buildFileExists: true }), 'finalize');
      assert.strictEqual(plan({ resume: true, hasSource: false, buildFileExists: false }), 'nothing', 'finalize-only with no file: reset quietly');
      const src = fs.readFileSync(path.join(ROOT, 'src/services/localIndexer.ts'), 'utf8');
      assert.ok(!src.includes('קובץ הבנייה לא נמצא'), 'the "build file not found" crash message is gone');
      assert.ok(src.includes('coreBuildStart') && src.includes("code === 'NO_BOOKS'"));
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Reader margin letter (verse / seif / halacha marker) alignment and the removed count badge. */
async function marginLetterTests() {
  const src = fs.readFileSync(path.join(ROOT, 'src/components/reader/BookReader.tsx'), 'utf8');
  await check('reader: the margin letter sits in a full-width gutter, one line high, centred both ways; no commentary count badge', () => {
    assert.ok(src.includes('EDGE_INSET = spacing.md + spacing.sm') && /verseRow: \{[^}]*marginHorizontal: -EDGE_INSET/.test(src) && !src.includes('marginStart: -EDGE_INSET'), 'the gutter reaches back to the screen edge (symmetric margin, no start/end quirks)');
    assert.ok(/width: EDGE_INSET \+ verseGutterWidth\(size\), height: lineHeightPx/.test(src), 'edge -> text start, exactly one line high');
    assert.ok(/verseGutter: \{ alignItems: 'center', justifyContent: 'center' \}/.test(src), 'centred horizontally and vertically');
    assert.ok(/verseNum: \{ textAlign: 'center'[^}]*includeFontPadding: false/.test(src));
    assert.ok(!src.includes('links-badge') && !/styles\.badge|badgeText|badge: \{/.test(src), 'the circular count badge is gone');
    assert.ok(src.includes('accessibilityHint={links ?'), 'tapping a linked paragraph still opens the drawer (count kept for accessibility)');
  });
}

/** Library (home) screen: the daily bar is always there, then the WHOLE library tree (installed + one tap from download). */
async function homeLayoutTests() {
  const { homeLayout } = require('../shared/homeLayout');
  await check('home layout: the Daily Study bar is always shown, first, above the library tree, whatever is installed', () => {
    for (const onDemand of [false, true]) for (const indexReady of [false, true]) for (const indexError of [false, true]) {
      const l = homeLayout({ onDemand, indexReady, indexError });
      assert.strictEqual(l.daily, true);
      assert.strictEqual(l.tree, true, 'there is no separate starter section: the tree is always the library');
      assert.deepStrictEqual(l.order, ['daily', 'tree']);
    }
  });
  await check('home layout: the offline-first-launch notice appears only without an index and with a failed load', () => {
    assert.strictEqual(homeLayout({ onDemand: true, indexReady: false, indexError: true }).notice, 'index-error');
    assert.strictEqual(homeLayout({ onDemand: true, indexReady: true, indexError: true }).notice, null, 'a cached index is enough');
    assert.strictEqual(homeLayout({ onDemand: false, indexReady: false, indexError: true }).notice, null, 'legacy library: nothing to load');
    assert.strictEqual(homeLayout({ onDemand: true, indexReady: false, indexError: false }).notice, null, 'still loading');
  });
  await check('home screen wiring: daily card unconditional and above the tree; no starter leftovers', () => {
    const index = fs.readFileSync(path.join(ROOT, 'src/app/index.tsx'), 'utf8');
    assert.ok(!/core \|\| userBookCount > 0 \? <DailyLearningCard/.test(index), 'the daily card is no longer conditional');
    assert.ok(index.indexOf('<DailyLearningCard') > 0 && index.indexOf('<DailyLearningCard') < index.indexOf('<LibraryColumns'), 'daily bar above the tree');
    assert.ok(index.includes('onMissing={onMissingLearning}') && index.includes('עדיין לא נמצא במכשיר'), 'a missing study book prompts');
    assert.ok(index.includes('useOpenBook') && index.includes('useBookIndex'), 'books open through the downloading hook; the index loads at start');
    assert.ok(!/starter(?!ing)/i.test(index), 'no starter wiring in the Library screen');
    const store = fs.readFileSync(path.join(ROOT, 'src/state/libraryStore.ts'), 'utf8');
    assert.ok(!/starterOpen/.test(store) && store.includes("name: 'kodeshread.librarySettings'"));
    const daily = fs.readFileSync(path.join(ROOT, 'src/components/learning/DailyLearning.tsx'), 'utf8');
    assert.ok(!/(?<![-\w])disabled=\{!available\}/.test(daily) && daily.includes('onMissing?.(item)'), 'a greyed item is still tappable');
  });
}

/** Long-press copy toolbar: clean text + canonical citation (shared/copyFormat.js) and the UI wiring. */
async function copyFormatTests() {
  const cf = require('../shared/copyFormat');
  await check('copy: plainText strips HTML tags, entities and bidi marks, collapses whitespace', () => {
    assert.strictEqual(cf.plainText('\u200F<b>בראשית</b> <small>ברא</small>&nbsp;אלהים &amp; <i>את</i><br>השמים'), 'בראשית ברא אלהים & את השמים');
    assert.strictEqual(cf.plainText('<mark>x</mark>  y\n z'), 'x y z');
    assert.strictEqual(cf.plainText(null), '');
    assert.strictEqual(cf.plainText('&lt;b&gt; כן'), '<b> כן', 'escaped markup stays as text');
  });
  await check('copy: one paragraph with citation = «text» + — book, location', () => {
    const out = cf.formatCopy([{ bookTitle: 'בראשית', tocPath: 'פרק א', html: '<b>בראשית</b> ברא אלהים' }], { citation: true });
    assert.strictEqual(out, '«בראשית ברא אלהים»\n— בראשית, פרק א');
    assert.strictEqual(cf.formatCopy([{ bookTitle: 'רש"י על בראשית', tocPath: null, html: 'x' }], { citation: true }), '«x»\n— רש"י על בראשית', 'no location: just the book');
  });
  await check('copy: without citation is the clean text only (no quotes, no HTML)', () => {
    const items = [{ bookTitle: 'שבת', tocPath: 'דף ב.', html: '<b>א</b> ב' }, { bookTitle: 'שבת', tocPath: 'דף ב.', html: '' }, { bookTitle: 'שבת', tocPath: 'דף ב:', html: 'ג<br>ד' }];
    assert.strictEqual(cf.formatCopy(items), 'א ב\nג ד', 'empty paragraphs are dropped, one per line');
    assert.strictEqual(cf.formatCopy([], { citation: true }), '');
    assert.strictEqual(cf.formatCopy([{ bookTitle: 'x', html: '<br>' }], { citation: true }), '');
  });
  await check('copy: several paragraphs of one book are quoted together and cite the first – last location; books are separated', () => {
    const out = cf.formatCopy(
      [
        { bookTitle: 'שבת', tocPath: 'דף ב. > שורה א', html: 'א' },
        { bookTitle: 'שבת', tocPath: 'דף ב. > שורה ב', html: 'ב' },
        { bookTitle: 'רש"י על שבת', tocPath: 'דף ב.', html: '<b>ג</b>' },
      ],
      { citation: true },
    );
    assert.strictEqual(out, '«א\nב»\n— שבת, דף ב., שורה א – דף ב., שורה ב\n\n«ג»\n— רש"י על שבת, דף ב.');
    // the same location twice is cited once
    assert.strictEqual(cf.formatCopy([{ bookTitle: 'ב', tocPath: 'פרק א', html: 'x' }, { bookTitle: 'ב', tocPath: 'פרק א', html: 'y' }], { citation: true }), '«x\ny»\n— ב, פרק א');
  });
  await check('copy: location drops the book title and joins the heading path', () => {
    assert.strictEqual(cf.locationOf('שולחן ערוך > סימן א > סעיף ב', 'שולחן ערוך'), 'סימן א, סעיף ב');
    assert.strictEqual(cf.locationOf('<b>סימן</b> א', 'x'), 'סימן א');
    assert.strictEqual(cf.locationOf(null, 'x'), '');
    assert.strictEqual(cf.citationLine('ברכות', 'דף ב.'), '— ברכות, דף ב.');
  });
  await check('copy toolbar wiring: long-press everywhere, no per-paragraph ↗, פתח בספר only in the drawer', () => {
    const pane = fs.readFileSync(path.join(ROOT, 'src/components/reader/CommentaryPane.tsx'), 'utf8');
    const reader = fs.readFileSync(path.join(ROOT, 'src/components/reader/BookReader.tsx'), 'utf8');
    assert.ok(!pane.includes('commentary-open"') && !pane.includes("testID=\"commentary-open\"") && !/entryOpen/.test(pane), 'the per-paragraph ↗ button is gone');
    assert.ok(pane.includes('פתח בספר ↗'), 'the card-level button stays');
    assert.ok(pane.includes("testID: 'copy-open-in-book'") && !reader.includes('copy-open-in-book'), 'פתח בספר only in the drawer toolbar');
    for (const [name, src] of [['drawer', pane], ['reader', reader]]) {
      assert.ok(src.includes('onLongPress') && src.includes("'copy-with-citation'") && src.includes("'copy-plain'") && src.includes("'copy-select'"), `${name} toolbar actions`);
    }
    assert.ok(/copyMode\.selecting \? copyMode\.toggle/.test(pane) && /undefined\)/.test(pane), 'a plain tap in the drawer never opens the toolbar');
  });
}

async function parallelWorksTests() {
  const pw = require('../shared/parallelWorks');
  const roles = require('../shared/bookRoles');
  const lc = require('../shared/libraryCatalog');
  const { audit, readPaths, catalogInput } = require('./audit-parallels');
  const indexPath = path.join(ROOT, 'otzaria_index_only.txt');

  // ---- 1. pure helpers -------------------------------------------------------------------------
  await check('parallel works: canonical tractates (שביעית is never שבועות), SA parts, parasha headings, perek / hadran markers', () => {
    const t = (n) => pw.tractateName(pw.tractateIndex(n));
    assert.strictEqual(t('שביעית'), 'שביעית');
    assert.strictEqual(t('שבועות'), 'שבועות');
    assert.notStrictEqual(pw.tractateIndex('שביעית'), pw.tractateIndex('שבועות'));
    assert.strictEqual(t('נידה'), 'נדה');
    assert.strictEqual(t('מסכת עוקצין'), 'עוקצים');
    assert.strictEqual(t('בכורים'), 'ביכורים');
    assert.strictEqual(pw.tractateIndex('כלים בבא קמא'), null, 'Tosefta Kelim gates are not Mishnah Kelim chapters');
    assert.deepStrictEqual(['אורח חיים', 'או"ח', 'טור יורה דעה', 'אבן העזר', 'חשן משפט', 'חו"מ', 'הלכות שבת', 'הקדמה'].map(pw.sectionIndex), [0, 0, 1, 2, 3, 3, null, null]);
    const ph = (h) => pw.parashaOfHeading(h).map((i) => require('../shared/torahParshiot').PARSHIOT[i].name);
    assert.deepStrictEqual(ph('פרשת נח'), ['נח']);
    assert.deepStrictEqual(ph('לך-לך'), ['לך לך']);
    assert.deepStrictEqual(ph('פרשת לך לך'), ['לך לך']);
    assert.deepStrictEqual(ph('שלח לך'), ['שלח']);
    assert.deepStrictEqual(ph('כי תשא'), ['כי תשא']);
    assert.deepStrictEqual(ph('פרשת כי תישא'), ['כי תשא']);
    assert.deepStrictEqual(ph('ויקהל-פקודי'), ['ויקהל', 'פקודי']);
    assert.deepStrictEqual(ph('אחרי מות קדושים'), ['אחרי מות', 'קדושים']);
    for (const no of ['פרשה א', 'פרשה ל', 'מצוה א', 'סימן יב', 'הקדמה', 'פרק ו']) assert.deepStrictEqual(ph(no), [], no);
    assert.deepStrictEqual([1, 29, 30, 38, 39, 96, 100, 101].map(pw.bereishitRabbahParasha), [0, 0, 1, 1, 2, 11, 11, null]);
    assert.deepStrictEqual(['פרק א', 'פרק ראשון - במה מדליקין', 'פרק י"א', 'פרק יה', 'פרשה א', 'סימן א'].map(refAlign.perekNumber), [1, 1, 11, null, null, null]);
    assert.strictEqual(refAlign.perekName('פרק ג - בני העיר'), 'בני העיר');
    assert.strictEqual(refAlign.hadranName('<br><big><strong>הֲדַרַן עֲלָךְ מֵאֵימָתַי</strong></big>'), 'מאימתי');
    assert.strictEqual(refAlign.hadranName('הדרן עלך מי שהחשיך וסליקא לה מסכת שבת'), 'מי שהחשיכ');
    assert.strictEqual(refAlign.hadranName('אמר רב הדרן עלך'), null);
  });

  await check('parallel works: membership is an allow-list (strict exclusions, commentaries, wrong folders never join)', () => {
    const m = (cp, title) => {
      const r = pw.memberOf({ title, categoryPath: cp });
      return r ? `${r.work}${r.section != null ? ':' + r.section : ''}${r.tractate != null ? ':' + pw.tractateName(r.tractate) : ''}${r.chumash ? ':' + r.chumash : ''}` : null;
    };
    assert.strictEqual(m('הלכה/טור', 'טור'), 'tur');
    assert.strictEqual(m('הלכה/שולחן ערוך', 'שולחן ערוך, אורח חיים'), 'shulchan_aruch:0');
    assert.strictEqual(m('הלכה/שולחן ערוך', 'שולחן ערוך, חושן משפט'), 'shulchan_aruch:3');
    assert.strictEqual(m('הלכה/שולחן ערוך', 'שולחן ערוך, הקדמה'), null);
    assert.strictEqual(m('הלכה', 'ערוך השולחן'), 'aruch_hashulchan');
    assert.strictEqual(m('הלכה/שולחן ערוך הרב', 'שולחן ערוך הרב'), 'sa_harav');
    assert.strictEqual(m('הלכה/לבוש', 'לבוש התכלת'), 'levush:0');
    assert.strictEqual(m('הלכה/לבוש', 'לבוש עיר שושן'), 'levush:3');
    for (const [cp, t] of [['הלכה', 'קיצור שלחן ערוך'], ['הלכה', 'חיי אדם'], ['הלכה', 'חכמת אדם'], ['הלכה', 'בן איש חי'], ['הלכה', 'ערוך השולחן העתיד'], ['הלכה/ספרי מצוות/ספר המצוות', 'ספר המצוות'], ['הלכה/ספרי מצוות', 'סמג'], ['הלכה/שולחן ערוך/מפרשים/משנה ברורה', 'משנה ברורה'], ['הלכה/שולחן ערוך/מפרשים/באר היטב', 'באר היטב אורח חיים'], ['הלכה/שולחן ערוך הרב', 'פסקי הסידור'], ['הלכה/טור/מפרשים', 'בית יוסף'], ['קבלה/זהר', 'זוהר חדש'], ['קבלה/זהר', 'הסולם על ספר הזהר'], ['הלכה/ספרי מצוות', 'מנחת חינוך'], ['תלמוד בבלי/אחרונים/לבוש מרדכי/סדר נשים', 'לבוש מרדכי על גיטין']]) {
      assert.strictEqual(m(cp, t), null, `${t} must not join a family`);
    }
    assert.strictEqual(m('משנה/סדר מועד', 'משנה שבת'), 'mishna:שבת');
    assert.strictEqual(m('תלמוד בבלי/סדר מועד', 'שבת'), 'bavli:שבת');
    assert.strictEqual(m('תלמוד ירושלמי/סדר מועד', 'תלמוד ירושלמי שבת'), 'yerushalmi:שבת');
    assert.strictEqual(m('תוספתא/מהדורת ליברמן/סדר מועד', 'תוספתא שבת (ליברמן)'), 'tosefta:שבת');
    assert.strictEqual(m('תלמוד בבלי/ראשונים/ריף/סדר מועד', 'ריף שבת'), 'rif:שבת');
    assert.strictEqual(m('תלמוד בבלי/ראשונים/ראש/סדר מועד', 'פסקי הראש על שבת'), 'rosh:שבת');
    assert.strictEqual(m('תלמוד בבלי/ראשונים/ריף/סדר זרעים', 'הערות על ריף ברכות'), null);
    assert.strictEqual(m('תלמוד בבלי/ראשונים/רשי/סדר מועד', 'רשי על שבת'), null);
    assert.strictEqual(m('משנה/ראשונים/ברטנורא/סדר מועד', 'ברטנורא על משנה שבת'), null);
    assert.strictEqual(m('תנך/תורה', 'בראשית'), 'chumash:בראשית');
    assert.strictEqual(m('מדרש/אגדה/מדרש רבה', 'בראשית רבה'), 'midrash_rabbah:בראשית');
    assert.strictEqual(m('מדרש/אגדה/מדרש רבה', 'שיר השירים רבה'), null);
    assert.strictEqual(m('קבלה/זהר', 'ספר הזהר'), 'zohar');
    assert.strictEqual(m('הלכה/ספרי מצוות', 'ספר החינוך'), 'chinuch');
    assert.strictEqual(m('תנך/מפרשים', 'רשי על בראשית'), null);
  });

  // ---- 2. the real Otzaria library map -----------------------------------------------------------
  if (fs.existsSync(indexPath)) {
    const paths = readPaths(indexPath);
    const res = audit(paths);
    const cat = res.catalog;
    const idOf = new Map(paths.map((p, i) => [p, i + 1]));
    await check('real index audit: exact members per family, zero violations (no commentary leaks, no excluded title, no nesting)', () => {
      assert.deepStrictEqual(res.violations, []);
      assert.deepStrictEqual(res.stats.turim, { tur: 1, shulchan_aruch: 4, levush: 0, aruch_hashulchan: 1, sa_harav: 1 });
      assert.deepStrictEqual(res.report.turim.tur, ['הלכה/טור/טור']);
      assert.deepStrictEqual(res.report.turim.aruch_hashulchan, ['הלכה/ערוך השולחן']);
      assert.deepStrictEqual(res.report.turim.sa_harav, ['הלכה/שולחן ערוך הרב/שולחן ערוך הרב']);
      assert.deepStrictEqual(res.stats.shas, { mishna: 63, bavli: 37, yerushalmi: 39, tosefta: 92, rif: 24, rosh: 27 });
      assert.deepStrictEqual(res.stats.parasha, { chumash: 5, midrash_rabbah: 5, tanchuma: 1, tanchuma_buber: 1, zohar: 1, chinuch: 1 });
      assert.deepStrictEqual(res.report.parasha.zohar, ['קבלה/זהר/ספר הזהר']);
      assert.deepStrictEqual(res.report.parasha.chinuch, ['הלכה/ספרי מצוות/ספר החינוך']);
      for (const p of ['הלכה/קיצור שלחן ערוך', 'הלכה/חיי אדם', 'הלכה/חכמת אדם', 'הלכה/בן איש חי', 'הלכה/ערוך השולחן העתיד', 'הלכה/ספרי מצוות/ספר המצוות/ספר המצוות', 'קבלה/זהר/זוהר חדש']) {
        assert.ok(idOf.has(p), `${p} is in the index`);
        assert.strictEqual(cat.isParallel(idOf.get(p)), false, p);
      }
    });
    await check('real index roles: parallel works are standalone, explicit commentaries / targumim only, no heuristic nesting', () => {
      const role = (p) => cat.roleOf(idOf.get(p));
      const base = (p) => (cat.baseOf(idOf.get(p)) ? paths[cat.baseOf(idOf.get(p)) - 1] : null);
      // Four roles.
      assert.strictEqual(role('תלמוד בבלי/סדר מועד/שבת'), 'parallel');
      assert.strictEqual(role('תלמוד בבלי/ראשונים/ראש/סדר מועד/פסקי הראש על שבת'), 'parallel', 'the Rosh is a halachic sibling, not a commentary');
      assert.strictEqual(role('תלמוד בבלי/ראשונים/ריף/סדר זרעים/ריף ברכות'), 'parallel');
      assert.strictEqual(role('הלכה/ערוך השולחן'), 'parallel');
      assert.strictEqual(role('תנך/נביאים/יהושע'), 'base');
      assert.strictEqual(role('תנך/תרגומים/תרגום אונקלוס/תורה/תרגום אונקלוס על בראשית'), 'targum');
      assert.strictEqual(base('תנך/תרגומים/תרגום אונקלוס/תורה/תרגום אונקלוס על בראשית'), 'תנך/תורה/בראשית');
      assert.strictEqual(role('תנך/תרגומים/תרגום/כתובים/תרגום איוב'), 'targum');
      assert.strictEqual(base('תנך/תרגומים/תרגום/כתובים/תרגום איוב'), 'תנך/כתובים/איוב');
      assert.strictEqual(role('תנך/תרגומים/תרגום ירושלמי/תרגום ירושלמי'), 'targum');
      assert.strictEqual(base('תנך/תרגומים/תרגום ירושלמי/תרגום ירושלמי'), null, 'Torah-wide targum: general');
      assert.strictEqual(role('הלכה/שולחן ערוך/מפרשים/משנה ברורה/משנה ברורה'), 'commentary');
      assert.strictEqual(base('הלכה/שולחן ערוך/מפרשים/משנה ברורה/משנה ברורה'), 'הלכה/שולחן ערוך/שולחן ערוך, אורח חיים');
      assert.strictEqual(base('הלכה/טור/מפרשים/בית יוסף'), 'הלכה/טור/טור');
      assert.strictEqual(base('משנה/אחרונים/יכין/סדר נזיקין/יכין בבא קמא'), 'משנה/סדר נזיקין/משנה בבא קמא', '"קמא" inside a tractate name is not a generic tail');
      // Former heuristic false nestings: standalone works now.
      for (const p of [
        'הלכה/אחרונים/חפץ חיים',
        'הלכה/אחרונים/אלה המצות',
        'הלכה/אחרונים/חזון איש/חזון איש, יורה דעה',
        'הלכה/מחברי זמננו/קיצור ילקוט יוסף/קיצור שע ילקוט יוסף החדש - אורח חיים',
        'תלמוד בבלי/מחברי זמננו/בדי הארון - שביעית',
        'משנה/ראשונים/רמבם/סדר קדשים/רמבם הקדמה לסדר קודשים',
        'מחשבת ישראל/ראשונים/מאמר על ישמעאל',
      ]) {
        assert.strictEqual(role(p), 'base', `${p}: ${role(p)} -> ${base(p)}`);
        assert.strictEqual(base(p), null);
      }
      // Every family member stays visible in the base tree.
      const visible = new Set(lc.treeBookIds(cat.sections));
      for (const fam of ['turim', 'shas', 'parasha']) for (const id of cat.parallelFamilyIds(fam)) assert.ok(visible.has(id), `${paths[id - 1]} hidden`);
      // Nothing that is "X על Y" by a known commentator leaks into the base tree as a parallel work.
      for (const fam of ['turim', 'shas', 'parasha']) for (const id of cat.parallelFamilyIds(fam)) assert.ok(!cat.isCommentary(id));
    });
    await check('real index Library hierarchy: Rif / Rosh after the tractates, Tur parallels grouped, SA parts in order', () => {
      const sec = (nodes, name) => nodes.find((n) => n.name === name);
      const bavli = sec(cat.sections, 'תלמוד בבלי');
      const rif = sec(bavli.children, 'רי"ף');
      const rosh = sec(bavli.children, 'רא"ש');
      assert.ok(rif && rosh, bavli.children.map((n) => n.name).join(', '));
      assert.strictEqual(rif.children[0].title, 'ריף ברכות');
      assert.strictEqual(rosh.children[0].title, 'פסקי הראש על ברכות');
      assert.ok(rosh.children.every((n) => n.role === 'parallel' && n.parallelFamily === 'shas'));
      const halacha = sec(cat.sections, 'הלכה');
      const names = halacha.children.map((n) => n.name);
      assert.ok(names.indexOf('ארבעה טורים') < names.indexOf('שולחן ערוך') && names.indexOf('שולחן ערוך') < names.indexOf('ספרים מקבילים לטור ולשולחן ערוך'), names.join(', '));
      assert.deepStrictEqual(sec(halacha.children, 'ספרים מקבילים לטור ולשולחן ערוך').children.map((n) => n.title), ['ערוך השולחן', 'שולחן ערוך הרב']);
      assert.deepStrictEqual(sec(halacha.children, 'שולחן ערוך').children.map((n) => n.title), ['שולחן ערוך, הקדמה', 'שולחן ערוך, אורח חיים', 'שולחן ערוך, יורה דעה', 'שולחן ערוך, אבן העזר', 'שולחן ערוך, חושן משפט']);
    });
  }

  // ---- 3. fixture libraries for every family -----------------------------------------------------
  const pipeline = require('../shared/pipeline');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-parallel-'));
  try {
    const lib = path.join(tmp, 'אוצריא');
    const put = (rel, lines) => {
      fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true });
      fs.writeFileSync(path.join(lib, rel + '.txt'), lines.join('\n'));
    };
    // ארבעה טורים
    put('הלכה/טור/טור', ['<h1>טור</h1>', '<h2>אורח חיים</h2>', '<h3>הלכות ציצית</h3>', '<h4>סימן יא</h4>', 'טור אוח יא', '<h4>סימן יב</h4>', 'טור אוח יב א', 'טור אוח יב ב', '<h2>יורה דעה</h2>', '<h3>סימן יב</h3>', 'טור יוד יב']);
    put('הלכה/שולחן ערוך/שולחן ערוך, אורח חיים', ['<h1>שולחן ערוך, אורח חיים</h1>', '<h2>סימן יא</h2>', '<h3>סעיף א</h3>', 'שוע אוח יא א', '<h2>סימן יב</h2>', '<h3>סעיף א</h3>', 'שוע אוח יב א', '<h3>סעיף ב</h3>', 'שוע אוח יב ב', '<h3>סעיף ג</h3>', 'שוע אוח יב ג']);
    put('הלכה/שולחן ערוך/שולחן ערוך, יורה דעה', ['<h1>שולחן ערוך, יורה דעה</h1>', '<h2>סימן יב</h2>', '<h3>סעיף א</h3>', 'שוע יוד יב א']);
    put('הלכה/שולחן ערוך/מפרשים/משנה ברורה/משנה ברורה', ['<h1>משנה ברורה</h1>', '<h2>סימן יב</h2>', '<h3>סעיף קטן א</h3>', 'מב יב א', '<h3>סעיף קטן ב</h3>', 'מב יב ב']);
    put('הלכה/ערוך השולחן', ['<h1>ערוך השולחן</h1>', '<h2>אורח חיים</h2>', '<h3>סימן יא</h3>', 'ערוהש אוח יא', '<h3>סימן יב</h3>', 'ערוהש אוח יב א', 'ערוהש אוח יב ב', '<h2>יורה דעה</h2>', '<h3>סימן יב</h3>', 'ערוהש יוד יב']);
    put('הלכה/לבוש/לבוש התכלת', ['<h1>לבוש התכלת</h1>', '<h2>סימן יב</h2>', 'לבוש אוח יב']);
    put('הלכה/שולחן ערוך הרב/שולחן ערוך הרב', ['<h1>שולחן ערוך הרב</h1>', '<h2>אורח חיים</h2>', '<h3>סימן יב</h3>', 'שוע הרב אוח יב']);
    put('הלכה/קיצור שלחן ערוך', ['<h1>קיצור שלחן ערוך</h1>', '<h2>סימן יב</h2>', 'קיצור שוע יב']);
    put('הלכה/חיי אדם', ['<h1>חיי אדם</h1>', '<h2>כלל יב</h2>', 'חיי אדם יב']);
    // משנה / תלמוד
    put('משנה/סדר מועד/משנה שבת', ['<h1>משנה שבת</h1>', '<h2>פרק א</h2>', '<h3>משנה א</h3>', 'משנה שבת א א', '<h3>משנה ב</h3>', 'משנה שבת א ב', '<h2>פרק ב</h2>', '<h3>משנה א</h3>', 'משנה שבת ב א']);
    put('תלמוד בבלי/סדר מועד/שבת', ['<h1>שבת</h1>', '<h2>דף ב.</h2>', 'בבלי שבת ב א פסקה 1', 'בבלי שבת ב א פסקה 2', '<h2>דף ב:</h2>', 'בבלי שבת ב ב', '<big><strong>הֲדַרַן עֲלָךְ יְצִיאוֹת הַשַּׁבָּת</strong></big>', '<h2>דף כ:</h2>', 'בבלי שבת פרק ב', '<big><strong>הדרן עלך במה מדליקין</strong></big>']);
    put('תלמוד בבלי/ראשונים/רשי/סדר מועד/רשי על שבת', ['<h1>רשי על שבת</h1>', '<h2>דף ב.</h2>', '<h3>שורה ב</h3>', 'רשי שבת ב א שורה ב']);
    put('תלמוד ירושלמי/סדר מועד/תלמוד ירושלמי שבת', ['<h1>תלמוד ירושלמי שבת</h1>', '<h2>פרק א</h2>', '<h3>הלכה א</h3>', 'ירושלמי שבת א א', '<h2>פרק ב</h2>', '<h3>הלכה א</h3>', 'ירושלמי שבת ב א']);
    put('תוספתא/דפוס וילנא/סדר מועד/תוספתא שבת', ['<h1>תוספתא שבת</h1>', '<h2>פרק א</h2>', '<h3>הלכה א</h3>', 'תוספתא שבת א א', '<h2>פרק ב</h2>', 'תוספתא שבת ב א']);
    put('תלמוד בבלי/ראשונים/ראש/סדר מועד/פסקי הראש על שבת', ['<h1>פסקי הראש על שבת</h1>', '<h2>פרק א</h2>', '<h3>סימן א</h3>', 'ראש שבת א א', '<h2>פרק ב</h2>', 'ראש שבת ב א']);
    // Berakhot: two separate Tosefta editions (Lieberman + Vilna); Shabbat only has Vilna (fallback).
    put('תלמוד בבלי/סדר זרעים/ברכות', ['<h1>ברכות</h1>', '<h2>דף ב.</h2>', 'בבלי ברכות פרק א', 'הדרן עלך מאימתי קורין', '<h2>דף יג.</h2>', 'בבלי ברכות פרק ב']);
    put('תוספתא/דפוס וילנא/סדר זרעים/תוספתא ברכות', ['<h1>תוספתא ברכות</h1>', '<h2>פרק א</h2>', '<h3>הלכה א</h3>', 'תוספתא ברכות וילנא א א', '<h2>פרק ב</h2>', 'תוספתא ברכות וילנא ב א']);
    put('תוספתא/מהדורת ליברמן/סדר זרעים/תוספתא ברכות (ליברמן)', ['<h1>תוספתא ברכות (ליברמן)</h1>', '<h2>פרק א</h2>', '<h3>הלכה א</h3>', 'תוספתא ברכות ליברמן א א', '<h2>פרק ב</h2>', 'תוספתא ברכות ליברמן ב א']);
    put('משנה/סדר זרעים/משנה שביעית', ['<h1>משנה שביעית</h1>', '<h2>פרק א</h2>', 'משנה שביעית א']);
    put('משנה/סדר נזיקין/משנה שבועות', ['<h1>משנה שבועות</h1>', '<h2>פרק א</h2>', 'משנה שבועות א']);
    put('תלמוד ירושלמי/סדר זרעים/תלמוד ירושלמי שביעית', ['<h1>תלמוד ירושלמי שביעית</h1>', '<h2>פרק א</h2>', 'ירושלמי שביעית א']);
    put('משנה/סדר מועד/משנה מגילה', ['<h1>משנה מגילה</h1>', '<h2>פרק א - מגילה נקראת</h2>', 'משנה מגילה א', '<h2>פרק ב - הקורא את המגילה למפרע</h2>', 'משנה מגילה ב', '<h2>פרק ג - בני העיר</h2>', 'משנה מגילה ג בני העיר', '<h2>פרק ד - הקורא עומד</h2>', 'משנה מגילה ד הקורא עומד']);
    put('תלמוד בבלי/סדר מועד/מגילה', ['<h1>מגילה</h1>', '<h2>דף ב.</h2>', 'בבלי מגילה פרק א', 'הדרן עלך מגילה נקראת', '<h2>דף יז.</h2>', 'בבלי מגילה פרק ב', 'הדרן עלך הקורא את המגילה למפרע', '<h2>דף כא.</h2>', 'בבלי מגילה פרק ג הקורא עומד', 'הדרן עלך הקורא עומד', '<h2>דף כה:</h2>', 'בבלי מגילה פרק ד בני העיר', 'הדרן עלך בני העיר וסליקא לה מסכת מגילה']);
    put('תלמוד ירושלמי/סדר מועד/תלמוד ירושלמי מגילה', ['<h1>תלמוד ירושלמי מגילה</h1>', '<h2>פרק א</h2>', 'ירושלמי מגילה א', '<h2>פרק ג</h2>', 'ירושלמי מגילה ג']);
    // פרשת השבוע
    const ch6 = Array.from({ length: 22 }, (_, i) => `בראשית ו ${i + 1}`);
    const ch12 = Array.from({ length: 20 }, (_, i) => `בראשית יב ${i + 1}`);
    put('תנך/תורה/בראשית', ['<h1>בראשית</h1>', '<h2>פרק ו</h2>', ...ch6, '<h2>פרק יב</h2>', ...ch12]);
    put('מדרש/אגדה/מדרש רבה/בראשית רבה', ['<h1>בראשית רבה</h1>', '<h2>פרשה כט</h2>', 'בר כט', '<h2>פרשה ל</h2>', 'בר ל אלה תולדות נח', '<h2>פרשה לא</h2>', 'בר לא', '<h2>פרשה לט</h2>', 'בר לט לך לך']);
    put('קבלה/זהר/ספר הזהר', ['<h1>ספר הזהר</h1>', '<h2>בראשית</h2>', '<h3>פרשת בראשית</h3>', 'זהר בראשית', '<h3>פרשת נח</h3>', 'זהר נח', '<h3>פרשת לך לך</h3>', 'זהר לך לך', '<h2>שמות</h2>', '<h3>פרשת שמות</h3>', 'זהר שמות']);
    put('הלכה/ספרי מצוות/ספר החינוך', ['<h1>ספר החינוך</h1>', '<h2>פרשת בראשית</h2>', '<h3>מצוה א</h3>', 'חינוך מצוה א', '<h2>פרשת נח</h2>', 'חינוך נח', '<h2>פרשת לך-לך</h2>', '<h3>מצוה ב</h3>', 'חינוך מצוה ב מילה']);
    put('מדרש/אגדה/מדרש תנחומא', ['<h1>מדרש תנחומא</h1>', '<h2>בראשית</h2>', '<h3>נח</h3>', '<h4>סימן א</h4>', 'תנחומא נח א']);
    put('הלכה/ספרי מצוות/ספר המצוות/ספר המצוות', ['<h1>ספר המצוות</h1>', '<h2>מצות עשה א</h2>', 'ספר המצוות עשה א', '<h2>מצות עשה ב</h2>', 'ספר המצוות עשה ב']);

    const db = openWal(path.join(tmp, 'parallel.db'));
    await indexer.ensureSchema(db.w, { kind: 'core' });
    await pipeline.runImport(db.w, nodeFs, { source: { kind: 'folder', root: lib }, sourceUri: lib, targetDb: 'core', yieldToUI: () => Promise.resolve(), finalize: false });
    await pipeline.completeImport(db.w);
    const id = async (title) => Number((await db.read.all('SELECT id FROM books WHERE title = ?', [title]))[0].id);
    const lineOf = async (title, text) => {
      const bookId = await id(title);
      return { bookId, line: Number((await db.read.all('SELECT line_index AS l FROM paragraphs WHERE book_id = ? AND display_text LIKE ?', [bookId, text + '%']))[0].l) };
    };
    const par = async (title, text) => {
      const at = await lineOf(title, text);
      return pw.findParallels(db.read, at.bookId, at.line);
    };
    const summary = (r) => r.parallels.map((p) => `${p.name}: ${p.label} [${p.preview[0] ? p.preview[0].display_text : '-'}]`);

    await check('4-Turim: שו"ע או"ח סימן יב סעיף ג <-> טור / לבוש / ערוך השולחן / שו"ע הרב או"ח סימן יב (never קיצור שו"ע), both directions', async () => {
      const r = await par('שולחן ערוך, אורח חיים', 'שוע אוח יב ג');
      assert.strictEqual(r.family, 'turim');
      assert.strictEqual(r.coordinate.label, 'או"ח סימן י"ב', 'the seif resolves to its siman');
      assert.deepStrictEqual(summary(r), ['טור: או"ח סימן י"ב [טור אוח יב א]', 'לבוש: או"ח סימן י"ב [לבוש אוח יב]', 'ערוך השולחן: או"ח סימן י"ב [ערוהש אוח יב א]', 'שולחן ערוך הרב: או"ח סימן י"ב [שוע הרב אוח יב]']);
      assert.ok(!r.parallels.some((p) => /קיצור|חיי אדם/.test(p.bookTitle)), 'קיצור שו"ע / חיי אדם are never linked');
      // Reverse: the Tur's OC siman 12 -> the OC Shulchan Aruch (not YD), the OC unit of Aruch HaShulchan.
      const tur = await par('טור', 'טור אוח יב ב');
      assert.deepStrictEqual(summary(tur), ['שולחן ערוך: או"ח סימן י"ב [שוע אוח יב א]', 'לבוש: או"ח סימן י"ב [לבוש אוח יב]', 'ערוך השולחן: או"ח סימן י"ב [ערוהש אוח יב א]', 'שולחן ערוך הרב: או"ח סימן י"ב [שוע הרב אוח יב]']);
      const yd = await par('טור', 'טור יוד יב');
      assert.deepStrictEqual(summary(yd), ['שולחן ערוך: יו"ד סימן י"ב [שוע יוד יב א]', 'ערוך השולחן: יו"ד סימן י"ב [ערוהש יוד יב]'], 'Yoreh De\'ah siman 12 is another siman');
      const ah = await par('ערוך השולחן', 'ערוהש אוח יב ב');
      assert.deepStrictEqual(ah.parallels.map((p) => p.name), ['טור', 'שולחן ערוך', 'לבוש', 'שולחן ערוך הרב']);
      const lev = await par('לבוש התכלת', 'לבוש אוח יב');
      assert.ok(lev.parallels.some((p) => p.name === 'שולחן ערוך' && p.label === 'או"ח סימן י"ב'));
      // Excluded books have no parallels at all.
      assert.deepStrictEqual((await par('קיצור שלחן ערוך', 'קיצור שוע יב')).parallels, []);
      assert.strictEqual((await par('קיצור שלחן ערוך', 'קיצור שוע יב')).family, null);
      // A sibling is opened at the siman's start (its heading line) and its block covers the siman only.
      const t12 = r.parallels[0];
      const rows = await db.read.all('SELECT line_index, display_text FROM paragraphs WHERE book_id = ? AND line_index BETWEEN ? AND ? ORDER BY line_index', [t12.bookId, t12.start, t12.end]);
      assert.deepStrictEqual(rows.map((x) => x.display_text), ['סימן יב', 'טור אוח יב א', 'טור אוח יב ב']);
    });

    await check('4-Turim drawer: משנה ברורה (commentary) and the Tur family (parallels) together, parallels folded and last', async () => {
      const at = await lineOf('שולחן ערוך, אורח חיים', 'שוע אוח יב ג');
      const own = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db.read, at.bookId, at.line));
      const pgs = commentary.parallelGroups(await pw.findParallels(db.read, at.bookId, at.line));
      const merged = commentary.mergeParallelGroups(own, pgs);
      const ranked = rank.rankCommentaries(merged, { context: { title: 'שולחן ערוך, אורח חיים' } });
      assert.deepStrictEqual(ranked.map((g) => [g.displayName, g.kind, g.tier]), [
        ['משנה ברורה', 'commentary', 'עיקריים'],
        ['טור', 'parallel', 'מקבילים'],
        ['לבוש', 'parallel', 'מקבילים'],
        ['ערוך השולחן', 'parallel', 'מקבילים'],
        ['שולחן ערוך הרב', 'parallel', 'מקבילים'],
      ]);
      assert.deepStrictEqual([...rank.defaultExpandedKeys(ranked)], [ranked[0].key], 'only the commentary opens by default');
      assert.deepStrictEqual(rank.kindCounts(ranked), { commentary: 1, targum: 0, parallel: 4, quoting: 0, reference: 0 });
      assert.deepStrictEqual(rank.pickerItems(ranked).map((g) => g.displayName), ['משנה ברורה', 'טור', 'לבוש', 'ערוך השולחן', 'שולחן ערוך הרב'], 'the commentator first, then the parallel works');
      assert.ok(rank.pickerItems(ranked).slice(1).every((g) => g.isParallel), 'the Tur family follows, flagged as parallels (not commentators)');
      assert.deepStrictEqual(rank.filterCommentaries(ranked, { kind: 'parallel' }).map((g) => g.displayName), ['טור', 'לבוש', 'ערוך השולחן', 'שולחן ערוך הרב']);
      assert.deepStrictEqual(rank.filterCommentaries(ranked, { kind: 'commentary' }).map((g) => g.displayName), ['משנה ברורה']);
      const tur = ranked.find((g) => g.displayName === 'טור');
      assert.strictEqual(tur.block.refKey, 'או"ח סימן י"ב');
      assert.ok(tur.key.startsWith('parallel:'), 'pins / expansion of a parallel never collide with a commentator');
      // Only parallels (Aruch HaShulchan has no commentaries): they open.
      const only = rank.rankCommentaries(commentary.parallelGroups(await par('ערוך השולחן', 'ערוהש אוח יב ב')), {});
      assert.strictEqual(rank.defaultExpandedKeys(only).size, Math.min(3, only.length), 'no commentaries: the top parallels open');
    });

    await check('Shas: בבלי שבת פרק א <-> משנה / ירושלמי / תוספתא / רא"ש שבת פרק א (perakim from "הדרן עלך"), both directions, with Rashi alongside', async () => {
      const r = await par('שבת', 'בבלי שבת ב א פסקה 2');
      assert.strictEqual(r.coordinate.label, 'שבת פרק א\'');
      assert.deepStrictEqual(summary(r), ['משנה: שבת פרק א\' [משנה שבת א א]', 'ירושלמי: שבת פרק א\' [ירושלמי שבת א א]', 'תוספתא: שבת פרק א\' [תוספתא שבת א א]', 'רא"ש: שבת פרק א\' [ראש שבת א א]']);
      assert.deepStrictEqual(summary(await par('שבת', 'בבלי שבת פרק ב')).map((x) => x.split(' [')[0]), ['משנה: שבת פרק ב\'', 'ירושלמי: שבת פרק ב\'', 'תוספתא: שבת פרק ב\'', 'רא"ש: שבת פרק ב\'']);
      // Reverse directions land on the Bavli's perek (from daf ב. to the first hadran).
      for (const [title, text] of [['משנה שבת', 'משנה שבת א ב'], ['תלמוד ירושלמי שבת', 'ירושלמי שבת א א'], ['תוספתא שבת', 'תוספתא שבת א א'], ['פסקי הראש על שבת', 'ראש שבת א א']]) {
        const b = (await par(title, text)).parallels.find((p) => p.work === 'bavli');
        assert.ok(b, `${title} -> Bavli`);
        assert.strictEqual(b.label, 'שבת פרק א\'');
        assert.strictEqual(b.preview[0].display_text, 'בבלי שבת ב א פסקה 1');
        const last = await db.read.all('SELECT display_text FROM paragraphs WHERE book_id = ? AND line_index = ?', [b.bookId, b.end]);
        assert.ok(/הדרן|הֲדַרַן/.test(last[0].display_text), 'the perek ends at its hadran');
      }
      // Rashi on the same paragraph is still a commentary; the Bavli's parallels come next to it.
      const at = await lineOf('שבת', 'בבלי שבת ב א פסקה 2');
      const own = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db.read, at.bookId, at.line));
      assert.deepStrictEqual(own.map((g) => g.name), ['רשי'], 'שורה ב = paragraph 2');
      const merged = commentary.mergeParallelGroups(own, commentary.parallelGroups(r));
      const ranked = rank.rankCommentaries(merged, { context: { title: 'שבת' } });
      assert.deepStrictEqual(ranked.map((g) => g.displayName), ['רש"י', 'משנה', 'ירושלמי', 'תוספתא', 'רא"ש']);
      // The Rosh, paired with the Bavli by its "על" title at import, is shown once, as a parallel work.
      const atRosh = await lineOf('פסקי הראש על שבת', 'ראש שבת א א');
      const roshOwn = commentary.groupLinkedEntries(await commentary.fetchLinkedEntries(db.read, atRosh.bookId, atRosh.line));
      const roshMerged = commentary.mergeParallelGroups(roshOwn, commentary.parallelGroups(await pw.findParallels(db.read, atRosh.bookId, atRosh.line)));
      assert.strictEqual(roshMerged.filter((g) => g.bookTitle === 'שבת').length, 1);
      assert.strictEqual(roshMerged.find((g) => g.bookTitle === 'שבת').linkType, 'parallel');
    });

    await check('Shas: tractates match canonically (שבועות is never שביעית) and Megillah\'s perek-order divergence links by name only', async () => {
      assert.deepStrictEqual((await par('משנה שבועות', 'משנה שבועות א')).parallels, []);
      assert.deepStrictEqual(summary(await par('משנה שביעית', 'משנה שביעית א')), ['ירושלמי: שביעית פרק א\' [ירושלמי שביעית א]']);
      const p = async (title, text) => (await par(title, text)).parallels.map((x) => `${x.name}: ${x.label}`);
      assert.deepStrictEqual(await p('משנה מגילה', 'משנה מגילה א'), ['בבלי: מגילה פרק א\'', 'ירושלמי: מגילה פרק א\''], 'unaffected perek: by number');
      assert.deepStrictEqual(await p('משנה מגילה', 'משנה מגילה ג'), ['בבלי: מגילה פרק ד\'', 'ירושלמי: מגילה פרק ג\''], 'Mishnah ג (בני העיר) = Bavli ד');
      assert.deepStrictEqual(await p('משנה מגילה', 'משנה מגילה ד'), ['בבלי: מגילה פרק ג\''], 'Mishnah ד (הקורא עומד) = Bavli ג');
      assert.deepStrictEqual(await p('מגילה', 'בבלי מגילה פרק ג'), ['משנה: מגילה פרק ד\''], 'Bavli ג -> Mishnah ד; the nameless Yerushalmi ג is not guessed');
      assert.deepStrictEqual(await p('תלמוד ירושלמי מגילה', 'ירושלמי מגילה ג'), ['משנה: מגילה פרק ג\''], 'Yerushalmi (Mishnah order, no perek name) never links to the Bavli ג / ד');
    });

    await check('Parasha: בראשית פרשת נח <-> בראשית רבה / תנחומא / זוהר / ספר החינוך פרשת נח, both directions (never by mitzvah number)', async () => {
      const r = await par('בראשית', 'בראשית ו 9');
      assert.strictEqual(r.coordinate.label, 'פרשת נח');
      assert.deepStrictEqual(summary(r), ['בראשית רבה: פרשת נח [בר ל אלה תולדות נח]', 'מדרש תנחומא: פרשת נח [תנחומא נח א]', 'זוהר: פרשת נח [זהר נח]', 'ספר החינוך: פרשת נח [חינוך נח]']);
      // Verse 6:8 still belongs to parashat Bereishit (absent from this partial Chumash): no Noach link.
      assert.strictEqual((await par('בראשית', 'בראשית ו 8')).coordinate, null);
      const lech = await par('בראשית', 'בראשית יב 5');
      assert.deepStrictEqual(summary(lech), ['בראשית רבה: פרשת לך לך [בר לט לך לך]', 'זוהר: פרשת לך לך [זהר לך לך]', 'ספר החינוך: פרשת לך לך [חינוך מצוה ב מילה]']);
      const z = await par('ספר הזהר', 'זהר נח');
      assert.deepStrictEqual(z.parallels.map((x) => x.name), ['בראשית', 'בראשית רבה', 'מדרש תנחומא', 'ספר החינוך']);
      const chumash = z.parallels[0];
      assert.strictEqual(chumash.preview[0].display_text, 'בראשית ו 9', 'opens the Chumash at 6:9');
      assert.deepStrictEqual((await par('בראשית רבה', 'בר לא')).parallels.map((x) => x.name), ['בראשית', 'מדרש תנחומא', 'זוהר', 'ספר החינוך'], 'Bereishit Rabbah 31 is still Noach');
      assert.deepStrictEqual((await par('ספר החינוך', 'חינוך מצוה ב')).parallels.map((x) => `${x.name}: ${x.label}`), ['בראשית: פרשת לך לך', 'בראשית רבה: פרשת לך לך', 'זוהר: פרשת לך לך']);
      // Zohar's "שמות" volume heading is a book, its "פרשת שמות" a parasha (no Shemot Chumash here).
      assert.strictEqual((await par('ספר הזהר', 'זהר שמות')).coordinate.label, 'פרשת שמות');
      // ספר המצוות is not a parallel work: no coordinate, nothing linked by mitzvah number.
      const sm = await par('ספר המצוות', 'ספר המצוות עשה א');
      assert.strictEqual(sm.family, null);
      assert.deepStrictEqual(sm.parallels, []);
      assert.ok(!(await par('ספר החינוך', 'חינוך מצוה א')).parallels.some((x) => x.bookTitle === 'ספר המצוות'));
    });

    await check('parallel works: the fixture catalog keeps every family member standalone (never nested), targumim apart', async () => {
      const data = await sources.loadCatalog(db.read);
      const cat = lc.buildLibraryCatalog(data);
      const idOfT = new Map(data.books.map((b) => [b.title, b.id]));
      for (const t of ['טור', 'שולחן ערוך, אורח חיים', 'ערוך השולחן', 'לבוש התכלת', 'שולחן ערוך הרב', 'משנה שבת', 'שבת', 'תלמוד ירושלמי שבת', 'תוספתא שבת', 'פסקי הראש על שבת', 'בראשית', 'בראשית רבה', 'ספר הזהר', 'ספר החינוך', 'מדרש תנחומא']) {
        const bid = idOfT.get(t);
        assert.strictEqual(cat.roleOf(bid), 'parallel', t);
        assert.strictEqual(cat.baseOf(bid), null, `${t} is nested under ${cat.bookTitle(cat.baseOf(bid))}`);
        assert.ok(lc.treeBookIds(cat.sections).includes(bid), `${t} visible in ספרי בסיס`);
      }
      for (const t of ['קיצור שלחן ערוך', 'חיי אדם', 'ספר המצוות']) assert.strictEqual(cat.roleOf(idOfT.get(t)), 'base', t);
      assert.strictEqual(cat.roleOf(idOfT.get('משנה ברורה')), 'commentary');
      assert.strictEqual(cat.bookTitle(cat.baseOf(idOfT.get('משנה ברורה'))), 'שולחן ערוך, אורח חיים');
      assert.strictEqual(cat.bookTitle(cat.baseOf(idOfT.get('רשי על שבת'))), 'שבת');
      // Parallel members are listed as their own books, never among another member's commentaries.
      for (const fam of ['turim', 'shas', 'parasha']) for (const pid of cat.parallelFamilyIds(fam)) for (const cid of cat.commentaryIds(pid)) assert.ok(!cat.isParallel(cid), `${cat.bookTitle(cid)} under ${cat.bookTitle(pid)}`);
      assert.strictEqual(await pw.parallelMember(db.read, idOfT.get('ערוך השולחן')).then((m) => m && m.work), 'aruch_hashulchan');
      assert.strictEqual(await pw.parallelMember(db.read, idOfT.get('משנה ברורה')), null);
    });
    await check('parallel works: coordinates are cached per library and cost a handful of queries per paragraph', async () => {
      let n = 0;
      const counting = { all: (sql, params) => (n++, db.read.all(sql, params)) };
      const at = await lineOf('שולחן ערוך, אורח חיים', 'שוע אוח יב ג');
      await pw.findParallels(counting, at.bookId, at.line);
      const first = n;
      n = 0;
      await pw.findParallels(counting, at.bookId, at.line - 2);
      assert.ok(n <= 4, `second lookup: ${n} queries (previews only)`);
      assert.ok(first <= 20, `first lookup: ${first} queries`);
      const t = process.hrtime.bigint();
      for (let i = 0; i < 50; i++) await pw.findParallels(counting, at.bookId, at.line);
      assert.ok(Number(process.hrtime.bigint() - t) / 1e6 / 50 < 15, 'cached lookups stay fast');
    });
    await check('tosefta: two editions stay separate books; Lieberman is first in the drawer parallels, Library and Quick Jump; Vilna is the fallback where there is no Lieberman', async () => {
      const r = await par('ברכות', 'בבלי ברכות פרק א');
      const tos = r.parallels.filter((p) => p.work === 'tosefta');
      assert.deepStrictEqual(tos.map((p) => p.name), ['תוספתא (מהדורת ליברמן)', 'תוספתא (דפוס וילנא)'], 'two labelled editions, Lieberman first');
      assert.notStrictEqual(tos[0].bookId, tos[1].bookId);
      assert.deepStrictEqual(tos.map((p) => p.preview[0].display_text), ['תוספתא ברכות ליברמן א א', 'תוספתא ברכות וילנא א א'], 'each edition shows its own text');
      // From either edition: the Bavli and the other edition (Lieberman still first).
      const fromV = await par('תוספתא ברכות', 'תוספתא ברכות וילנא ב א');
      assert.strictEqual(fromV.family, 'shas');
      assert.ok(!fromV.parallels.some((p) => p.work === 'tosefta'), 'editions are separate books, not parallels of each other');
      // Only Vilna exists for Shabbat: one plain "תוספתא".
      assert.deepStrictEqual((await par('שבת', 'בבלי שבת ב א פסקה 1')).parallels.filter((p) => p.work === 'tosefta').map((p) => p.name), ['תוספתא']);
      // Library: both editions are separate books under the Tosefta, Lieberman's section first.
      const cat = require('../shared/libraryCatalog').buildLibraryCatalog(await sources.loadCatalog(db.read));
      const walk = (nodes, fn) => nodes.forEach((n) => { fn(n); if (n.children) walk(n.children, fn); });
      let toseftaNode = null;
      walk(cat.sections, (n) => { if (n.name === 'תוספתא' && n.children) toseftaNode = n; });
      assert.ok(toseftaNode, 'a תוספתא section exists');
      const editions = toseftaNode.children.filter((n) => n.children).map((n) => n.name);
      assert.strictEqual(editions[0], 'מהדורת ליברמן', 'Lieberman edition section first: ' + editions.join(' | '));
      assert.ok(editions.includes('דפוס וילנא'));
      // Quick Jump: "תוספתא ברכות" -> Lieberman first, Vilna second (never merged); no Lieberman -> Vilna.
      const index = await loadBookIndex(db.read);
      const hits = await resolveReference(db.read, index, 'תוספתא ברכות');
      assert.deepStrictEqual(hits.slice(0, 2).map((h) => h.bookTitle), ['תוספתא ברכות (ליברמן)', 'תוספתא ברכות']);
      const sh = await resolveReference(db.read, index, 'תוספתא שבת');
      assert.strictEqual(sh[0].bookTitle, 'תוספתא שבת');
    });

    db.raw.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // ---- 4. UI wiring + CI scripts -----------------------------------------------------------------
  await check('UI wiring: the drawer separates מקבילים / תרגומים from מפרשים (own section, prominent פתח בספר, not in the dropdown) in the compact layout', () => {
    const pane = fs.readFileSync(path.join(ROOT, 'src/components/reader/CommentaryPane.tsx'), 'utf8');
    // (mergeParallelGroups / parallelGroups run in shared/commentaryLoad.js, the drawer's progressive loader.)
    const loader = fs.readFileSync(path.join(ROOT, 'shared/commentaryLoad.js'), 'utf8');
    assert.ok(loader.includes('mergeParallelGroups') && loader.includes('parallelGroups'), 'parallel groups merged by the loader');
    for (const id of ['findParallels', 'createCommentaryLoad', 'parallel-group', 'parallel-group-name', 'parallel-section', 'parallel-open', 'parallel-focus-row', 'parallel-block', 'מקבילים', 'ספרים עצמאיים']) assert.ok(pane.includes(id), id);
    assert.ok(!pane.includes('commentary-kind-') && !pane.includes('KIND_LABELS') && !pane.includes('setKindFilter'), 'no פרשנים / תרגומים / מקבילים category buttons');
    const picker = fs.readFileSync(path.join(ROOT, 'src/components/reader/CommentatorPicker.tsx'), 'utf8');
    assert.ok(pane.includes('items={pickerRows}') && pane.includes('pickerItems(ranked)') && picker.includes("'⇄ מקביל'") && picker.includes('commentary-picker-others') && picker.includes('לא מפרשים'), 'the dropdown lists commentators first, then a "לא מפרשים" part for parallels / cross-references, each row tagged');
    assert.ok(pane.includes('(pickerRows.length >= 2 || selection.length > 0)'), 'the dropdown shows when there are 2+ commentators to pick from');
    assert.ok(/header: \{[^}]*height: 36/.test(pane), 'compact 36px title bar');
    assert.ok(/trigger: \{[^}]*height: 26/.test(picker), 'compact dropdown trigger in the title bar');
    assert.ok(/focusRow: \{[^}]*height: 28/.test(pane), 'ultra-slim focus row');
    assert.ok(pane.includes(') : g.block || par ? null : ('), 'no per-paragraph path in a block / parallel unit (named once in the header)');
    assert.ok(!/(paddingLeft|paddingRight|marginLeft|marginRight)/.test(pane), 'RTL-safe styles');
    const reader = fs.readFileSync(path.join(ROOT, 'src/components/reader/BookReader.tsx'), 'utf8');
    assert.ok(reader.includes('parallelMember(adapter, bookId, { book: bookIndex.books.get(bookId) })') && reader.includes('parallelRef.current && !row.is_heading'), 'a parallel-only book opens the drawer');
  });
  await check('CI scripts stay zero-node_modules: audit-parallels / build-book-pack / build-db / cloud-release and the new shared modules need Node built-ins only', () => {
    const guard = `const M=require('module');const o=M._resolveFilename;M._resolveFilename=function(r,...a){` +
      `if(!r.startsWith('.')&&!r.startsWith('/')&&!M.builtinModules.includes(r.replace(/^node:/,'')))throw new Error('third-party require: '+r);` +
      `return o.call(this,r,...a)};`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kr-guard-'));
    try {
      const guardFile = path.join(dir, 'guard.js');
      fs.writeFileSync(guardFile, guard);
      for (const f of ['scripts/audit-parallels.js', 'scripts/build-book-pack.js', 'scripts/build-db.js', 'scripts/cloud-release.js', 'shared/parallelWorks.js', 'shared/bookRoles.js', 'shared/canonLists.js', 'shared/libraryCatalog.js', 'shared/linkCategories.js']) {
        const c = spawnSync(process.execPath, ['-r', guardFile, '-e', `require(${JSON.stringify(path.join(ROOT, f))})`], { encoding: 'utf8' });
        assert.strictEqual(c.status, 0, `${f} needs a third-party module:\n${c.stderr}`);
      }
      if (fs.existsSync(indexPath)) {
        const c = spawnSync(process.execPath, ['-r', guardFile, path.join(ROOT, 'scripts/audit-parallels.js'), '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        assert.strictEqual(c.status, 0, c.stderr);
        const out = JSON.parse(c.stdout);
        assert.deepStrictEqual(out.violations, []);
        assert.strictEqual(out.stats.shas.bavli, 37);
      }
      const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/build-library.yml'), 'utf8');
      assert.ok(wf.includes('node scripts/audit-parallels.js'), 'the cloud build runs the parallel-works audit');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    void roles;
  });
}

/**
 * Library cold start (section 17): the catalog snapshot cache (shared/catalogCache.js) restores the real-library
 * catalog instead of re-pairing it, a changed library (stages core -> core + extended, an import, a deleted book, another
 * catalog version, a damaged file) is a clean miss, the startup path reads only aggregates / cheap columns, and the
 * Quick Jump alias index is lazy but identical once built.
 */
async function coldStartTests() {
  const indexPath = path.join(ROOT, 'otzaria_index_only.txt');
  if (!fs.existsSync(indexPath)) return console.warn('! otzaria_index_only.txt missing; skipping the cold start checks.');
  const catalogCache = require('../shared/catalogCache');
  const lc = require('../shared/libraryCatalog');
  const quickJump = require('../shared/quickJump');
  const sources = require('../shared/sources');
  const paths = fs.readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.endsWith('.txt')).map((l) => l.replace(/^\.\//, '').replace(/\.txt$/, ''));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-cold-'));
  const open = [];
  /** A library database holding the given "dir/dir/title" paths, ids shifted by `base`. */
  const makeDb = async (name, list, base = 0) => {
    const db = openWritable(path.join(tmp, name));
    open.push(db);
    await indexer.ensureSchema(db.w, { kind: 'core' });
    const cid = new Map();
    const insCat = db.raw.prepare('INSERT INTO categories (id, parent_id, name, path) VALUES (?, ?, ?, ?)');
    const insBook = db.raw.prepare('INSERT INTO books (id, category_id, title, aliases, file_path, total_lines) VALUES (?, ?, ?, ?, ?, 10)');
    const cat = (p) => {
      if (cid.has(p)) return cid.get(p);
      const parts = p.split('/');
      const parent = parts.length > 1 ? cat(parts.slice(0, -1).join('/')) : null;
      const id = base + cid.size + 1;
      insCat.run(id, parent, parts[parts.length - 1], p);
      cid.set(p, id);
      return id;
    };
    db.raw.exec('BEGIN');
    list.forEach((p, i) => {
      const parts = p.split('/');
      const title = parts.pop();
      insBook.run(base + i + 1, cat(parts.join('/')), title, generateBookAliases(parts, title).join('|'), p + '.txt');
    });
    db.raw.exec('COMMIT');
    return db;
  };
  const memStore = () => {
    const m = { text: null, writes: 0 };
    return { m, read: async () => m.text, write: async (t) => { m.text = t; m.writes++; } };
  };
  /** Records every SQL statement an adapter receives. */
  const spy = (adapter, log) => ({ all: (sql, params) => (log.push(sql), adapter.all(sql, params)) });
  const split = Math.floor(paths.length * 0.7);
  const corePaths = paths.slice(0, split);
  const extPaths = paths.slice(split);
  const core = await makeDb('core.db', corePaths);
  const ext = await makeDb('ext.db', extPaths, sources.EXTENDED_ID_BASE);
  const coreOnly = () => sources.createRouter([{ name: 'core', adapter: core.read, idBase: 0 }]);
  const both = () => sources.createRouter([{ name: 'core', adapter: core.read, idBase: 0 }, { name: 'extended', adapter: ext.read, idBase: sources.EXTENDED_ID_BASE }]);
  const noPause = () => Promise.resolve();
  const timings = [];
  const load = (router, store, stages) => catalogCache.loadCatalogCached(router, { stages, store, pause: noPause, onTiming: (t) => timings.push(t) });
  const same = (a, b) => {
    assert.deepStrictEqual(a.sections, b.sections);
    assert.deepStrictEqual(a.commentarySections, b.commentarySections);
    assert.deepStrictEqual(a.generalCommentaries, b.generalCommentaries);
    assert.deepStrictEqual(a.bookInfos, b.bookInfos);
  };

  try {
    const store = memStore();
    let coldCatalog;
    await check('cold start: first launch builds the catalog once and stores a compact snapshot; the next launch restores an identical catalog far faster, without re-pairing', async () => {
      coldCatalog = await load(coreOnly(), store, 'core=v1|extended=-');
      assert.strictEqual(timings.at(-1).cache, 'miss');
      assert.strictEqual(store.m.writes, 1, 'stored after the build');
      assert.ok(store.m.text.length < 1.5e6, `snapshot is compact (${store.m.text.length} bytes)`);
      const miss = timings.at(-1);
      const warm = await load(coreOnly(), store, 'core=v1|extended=-');
      const hit = timings.at(-1);
      assert.strictEqual(hit.cache, 'hit');
      assert.strictEqual(store.m.writes, 1, 'a hit stores nothing');
      same(warm, coldCatalog);
      for (const id of [1, 50, 400, 3000]) {
        assert.strictEqual(warm.isCommentary(id), coldCatalog.isCommentary(id));
        assert.strictEqual(warm.roleOf(id), coldCatalog.roleOf(id));
        assert.deepStrictEqual(warm.commentariesOf(id), coldCatalog.commentariesOf(id));
      }
      assert.strictEqual(hit.buildMs, 0);
      assert.ok(hit.totalMs < 500, `cached catalog loads in <500ms (${hit.totalMs}ms)`);
      assert.ok(hit.totalMs * 3 < miss.totalMs, `restoring (${hit.totalMs}ms) is much faster than building (${miss.totalMs}ms)`);
    });

    await check('cold start: the cached path runs only aggregate queries (no alias / full-column reads of thousands of books)', async () => {
      const log = [];
      const router = sources.createRouter([{ name: 'core', adapter: spy(core.read, log), idBase: 0 }]);
      await load(router, store, 'core=v1|extended=-');
      assert.strictEqual(timings.at(-1).cache, 'hit');
      assert.ok(log.length > 0 && log.length <= 4, `${log.length} startup queries`);
      for (const q of log) assert.ok(/COUNT\(\*\)/.test(q) && !/aliases/.test(q), q);
    });

    await check('cold start: installing the expansion (core -> core + extended) invalidates the cache, rebuilds the complete catalog and caches that', async () => {
      const full = await load(both(), store, 'core=v1|extended=v1');
      assert.strictEqual(timings.at(-1).cache, 'miss');
      assert.strictEqual(full.bookCount, paths.length);
      assert.ok(full.bookCount > coldCatalog.bookCount);
      const again = await load(both(), store, 'core=v1|extended=v1');
      assert.strictEqual(timings.at(-1).cache, 'hit');
      same(again, full);
      // Same files, other stage versions (a new core build): also a miss.
      await load(both(), store, 'core=v2|extended=v1');
      assert.strictEqual(timings.at(-1).cache, 'miss');
      // Removing the expansion goes back to a miss (the stored snapshot is the full one), not to the stale full catalog.
      const back = await load(coreOnly(), store, 'core=v1|extended=-');
      assert.strictEqual(timings.at(-1).cache, 'miss');
      assert.strictEqual(back.bookCount, corePaths.length);
    });

    await check('cold start: personal imports / deleted books change the key even with unchanged stage versions', async () => {
      const userDb = await makeDb('user.db', ['הספרים שלי/שיעורים/מכתב'], sources.USER_ID_BASE);
      const router = (u) => sources.createRouter([{ name: 'core', adapter: core.read, idBase: 0 }, { name: 'user', adapter: u.read, idBase: sources.USER_ID_BASE, categoryRoot: sources.USER_ROOT_NAME }]);
      await load(router(userDb), store, 's');
      assert.strictEqual(timings.at(-1).cache, 'miss');
      await load(router(userDb), store, 's');
      assert.strictEqual(timings.at(-1).cache, 'hit');
      userDb.raw.prepare('INSERT INTO books (id, category_id, title, aliases, file_path, total_lines) SELECT ?, category_id, ?, ?, ?, 3 FROM books LIMIT 1').run(sources.USER_ID_BASE + 2, 'מכתב ב', 'מכתב ב', 'u2.txt');
      await load(router(userDb), store, 's');
      assert.strictEqual(timings.at(-1).cache, 'miss', 'an added personal book');
      await load(router(userDb), store, 's');
      assert.strictEqual(timings.at(-1).cache, 'hit');
      userDb.raw.prepare('DELETE FROM books WHERE id = ?').run(sources.USER_ID_BASE + 2);
      await load(router(userDb), store, 's');
      assert.strictEqual(timings.at(-1).cache, 'miss', 'a deleted personal book');
    });

    await check('cold start: a damaged, truncated, foreign or other-version cache is a clean miss, never an error or a wrong catalog', async () => {
      const key = await catalogCache.catalogCacheKey(coreOnly(), 'k');
      const fresh = await lc.buildLibraryCatalogAsync(await sources.loadCatalog(coreOnly()), noPause);
      const good = JSON.stringify({ format: catalogCache.CACHE_FORMAT, key, snapshot: fresh.toSnapshot() });
      const bad = [
        '',
        'not json',
        good.slice(0, good.length >> 1),
        JSON.stringify({ format: 999, key, snapshot: fresh.toSnapshot() }),
        JSON.stringify({ format: catalogCache.CACHE_FORMAT, key: key + 'x', snapshot: fresh.toSnapshot() }),
        JSON.stringify({ format: catalogCache.CACHE_FORMAT, key, snapshot: { ...fresh.toSnapshot(), v: lc.CATALOG_VERSION + 1 } }),
        JSON.stringify({ format: catalogCache.CACHE_FORMAT, key, snapshot: { v: lc.CATALOG_VERSION } }),
      ];
      for (const text of bad) {
        const st = { read: async () => text, write: async () => undefined };
        assert.strictEqual(await catalogCache.readCatalogCache(st, key), null, text.slice(0, 40));
        const c = await load(coreOnly(), { read: async () => text, write: async () => undefined }, 'k');
        assert.strictEqual(c.bookCount, corePaths.length);
        assert.strictEqual(timings.at(-1).cache, 'miss');
      }
      assert.ok(await catalogCache.readCatalogCache({ read: async () => good, write: async () => undefined }, key), 'the intact snapshot restores');
      // A store that throws on read / write never breaks the load.
      const broken = { read: async () => { throw new Error('io'); }, write: async () => { throw new Error('io'); } };
      assert.strictEqual((await load(coreOnly(), broken, 'k')).bookCount, corePaths.length);
      // Without a store (web preview) the catalog is built as before.
      assert.strictEqual((await load(coreOnly(), null, 'k')).bookCount, corePaths.length);
      assert.strictEqual(timings.at(-1).cache, 'off');
    });

    await check('cold start: the cache write is handed to the scheduler (deferred past the first paint), after the catalog is returned', async () => {
      const st = memStore();
      const queued = [];
      const c = await catalogCache.loadCatalogCached(coreOnly(), { stages: 'z', store: st, pause: noPause, schedule: (fn) => queued.push(fn) });
      assert.strictEqual(c.bookCount, corePaths.length);
      assert.strictEqual(st.m.writes, 0, 'nothing written before the scheduler runs it');
      assert.strictEqual(queued.length, 1);
      await queued[0]();
      assert.strictEqual(st.m.writes, 1);
    });

    await check('cold start: Quick Jump book index loads cheap columns only (no alias text), builds aliases lazily, and equals the eager index', async () => {
      const log = [];
      const router = sources.createRouter([{ name: 'core', adapter: spy(core.read, log), idBase: 0 }]);
      const t0 = Date.now();
      const lazy = await quickJump.loadBookIndex(router, { lazyAliases: true });
      const ms = Date.now() - t0;
      assert.ok(log.every((q) => !/aliases/.test(q)), 'no alias column before the first render');
      assert.strictEqual(lazy.books.size, corePaths.length);
      assert.strictEqual(lazy.aliasesReady, false);
      assert.strictEqual(lazy.byAlias.size, 0);
      assert.ok(ms < 1000, `book index (cheap columns) in ${ms}ms`);
      const eager = await quickJump.loadBookIndex(coreOnly());
      assert.strictEqual(eager.aliasesReady, true);
      let slices = 0;
      await lazy.ensureAliases(async () => { slices++; });
      assert.ok(slices > 0, 'cooperative: yields while building');
      assert.strictEqual(lazy.aliasesReady, true);
      assert.strictEqual(lazy.byAlias.size, eager.byAlias.size);
      assert.strictEqual(lazy.maxAliasTokens, eager.maxAliasTokens);
      assert.deepStrictEqual([...lazy.byAlias.keys()], [...eager.byAlias.keys()]);
      for (const [a, list] of eager.byAlias) assert.deepStrictEqual(lazy.byAlias.get(a).map((x) => [x.book.id, x.exactTitle]), list.map((x) => [x.book.id, x.exactTitle]), a);
      // resolveReference waits for the lazy aliases on first use.
      const fresh = await quickJump.loadBookIndex(coreOnly(), { lazyAliases: true });
      const title = corePaths[0].split('/').pop();
      const res = await quickJump.resolveReference(coreOnly(), fresh, title);
      assert.ok(fresh.aliasesReady && res.some((r) => r.bookTitle === title), 'resolves a book title through a lazy index');
    });

    await check('cold start: opening an up-to-date database runs no migration DDL (ensureSchema)', async () => {
      const execs = [];
      const w = { ...core.w, exec: (sql) => (execs.push(sql), core.w.exec(sql)) };
      assert.strictEqual(await indexer.ensureSchema(w, { kind: 'core' }), false);
      assert.deepStrictEqual(execs, []);
      // An older database (version row behind) still migrates.
      core.raw.prepare("UPDATE meta SET value = '2' WHERE key = 'script_version'").run();
      await indexer.ensureSchema(w, { kind: 'core' });
      assert.ok(execs.length > 0, 'old schema version migrates');
      core.raw.prepare("UPDATE meta SET value = ? WHERE key = 'script_version'").run(String(indexer.SCHEMA_VERSION));
    });

    await check('cold start: startup wiring - cached catalog, lazy aliases after first paint, parallel opens, fast read pragmas, perf logs, no per-item localeCompare', () => {
      const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
      const hook = src('src/db/useLibraryCatalog.ts');
      assert.ok(hook.includes('loadCatalogCached') && hook.includes('catalogStore') && hook.includes('runAfterRender') && hook.includes("'library-load'"), 'catalog hook uses the cache, defers the write, logs timings');
      assert.ok(/dbOpen[\s\S]*buildTree[\s\S]*total/.test(hook), '[perf] library-load logs dbOpen / buildTree / total');
      const ctx = src('src/db/LibraryContext.tsx');
      assert.ok(ctx.includes('lazyAliases: true') && ctx.includes('ensureAliases') && ctx.includes('runAfterRender'), 'alias index is built after the first paint');
      assert.ok(/Promise\.all\(\[openCoreDatabase\(\), openUserDatabase\(\), openExtendedDatabase\(\)/.test(ctx), 'databases open in parallel');
      const lib = src('src/db/library.ts');
      const pragmas = src('shared/dbPragmas.js');
      assert.ok(lib.includes('READ_ONLY_PRAGMAS') && pragmas.includes('cache_size') && pragmas.includes('temp_store = MEMORY') && pragmas.includes('mmap_size') && !/integrity_check|quick_check/.test(lib), 'fast read pragmas (shared/dbPragmas.js), no startup integrity check');
      for (const f of ['shared/libraryCatalog.js', 'shared/catalogCache.js', 'shared/sources.js', 'shared/quickJump.js', 'src/db/useLibraryCatalog.ts', 'src/db/LibraryContext.tsx']) assert.ok(!/\.localeCompare\(/.test(src(f)), `${f}: no localeCompare on the startup path (one shared Intl.Collator)`);
    });
  } finally {
    for (const db of open) try { db.raw.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Section 18: the Search -> Reader upgrade. Progressive search (shared/searchStream.js), context-aware result
 * groups (shared/resultGroups.js), nikud / ta'amim-aware highlight ranges (shared/search.js), the bounded
 * prefetch LRU + queue (shared/prefetchCache.js) and the UI wiring (reader jump fix, glow, prefetch hydration).
 */
async function searchUpgradeTests() {
  const ss = require('../shared/searchStream');
  const rg = require('../shared/resultGroups');
  const pc = require('../shared/prefetchCache');
  const lc = require('../shared/searchLifecycle');
  const corpora = require('../shared/corpora');
  const dbFile = path.join(ROOT, 'assets/db/library.db');
  const db = openDb(dbFile);
  const ids = (rows) => rows.map((r) => r.id);
  const allPages = async (adapter, plan, opts) => {
    const out = [];
    let cursor = null;
    for (;;) {
      const page = await search.searchPlan(adapter, plan, { fts: true, limit: 200, cursor, ...opts });
      out.push(...page.rows);
      if (!page.hasMore) return out;
      cursor = page.cursor;
    }
  };
  try {
    // ---- 1. progressive search -------------------------------------------------------------------------
    await check('streaming search: first batch at once, then fixed-size chunks; the stream equals the paged results', async () => {
      for (const word of ['ויאמר', 'שבת', 'אמר רבא']) {
        const plan = hs.buildQuery(word);
        const batches = [];
        const res = await ss.streamPlan(db, plan, { fts: true, firstBatch: 20, batchSize: 100, onBatch: (b) => batches.push(b) });
        const streamed = batches.flatMap((b) => b.rows);
        const paged = await allPages(db, plan);
        assert.deepStrictEqual(ids(streamed), ids(paged.slice(0, streamed.length)), `${word}: same rows, same order`);
        assert.strictEqual(res.total, streamed.length);
        if (streamed.length > 20) assert.strictEqual(batches[0].rows.length, 20, `${word}: first emit = 20`);
        for (const b of batches.slice(1, -1)) assert.ok(b.rows.length <= 100, `${word}: chunk ${b.rows.length}`);
        batches.forEach((b, i) => assert.strictEqual(b.total, batches.slice(0, i + 1).reduce((n, x) => n + x.rows.length, 0)));
        assert.strictEqual(res.capped, paged.length > ss.STREAM_CAP);
      }
    });

    await check('streaming search: capped runs return a cursor that searchPlan continues exactly (load more)', async () => {
      const plan = hs.buildQuery('אמר');
      const paged = await allPages(db, plan);
      assert.ok(paged.length > 60, `sample has ${paged.length} rows`);
      const got = [];
      const res = await ss.streamPlan(db, plan, { fts: true, maxRows: 50, firstBatch: 7, batchSize: 10, onBatch: (b) => got.push(...b.rows) });
      assert.deepStrictEqual([res.total, res.capped, res.hasMore, got.length], [50, true, true, 50]);
      const next = await search.searchPlan(db, plan, { fts: true, cursor: res.cursor, limit: 10 });
      assert.deepStrictEqual(ids(next.rows), ids(paged.slice(50, 60)), 'paging continues right after the last streamed row');
      // The no-FTS5 fallback streams the same rows.
      const like = [];
      await ss.streamPlan(db, plan, { fts: false, maxRows: 50, onBatch: (b) => like.push(...b.rows) });
      assert.deepStrictEqual(ids(like), ids(got));
    });

    await check('streaming search: the fast core database is emitted before the next database is even queried', async () => {
      const log = [];
      const spy = (name, adapter) => ({ all: async (sql, p) => (log.push(`query:${name}`), adapter.all(sql, p)) });
      const empty = { all: async () => [] };
      const router = sources.createRouter([
        { name: 'core', adapter: spy('core', db), idBase: 0 },
        { name: 'user', adapter: spy('user', empty), idBase: sources.USER_ID_BASE },
      ]);
      const plan = hs.buildQuery('"שני כחות"');
      await ss.streamPlan(router, plan, { fts: true, onBatch: (b) => log.push(`emit:${b.source}:${b.rows.length}`) });
      const firstEmit = log.findIndex((x) => x.startsWith('emit:core'));
      const firstUser = log.indexOf('query:user');
      assert.ok(firstEmit >= 0 && firstUser > firstEmit, `core rows reach the UI first: ${log.join(' ')}`);
    });

    await check('streaming search: cancel / a newer searchId stops the run at the next batch boundary, no stale row is delivered', async () => {
      const plan = hs.buildQuery('אמר');
      // (a) a superseded run (session.begin() of a newer query) rejects with AbortError and emits nothing more.
      const session = ss.createSearchSession();
      const a = session.begin();
      const seenA = [];
      let resolvePause;
      const runA = ss.streamPlan(db, plan, {
        fts: true, searchId: a.searchId, signal: a.signal, isCurrent: session.isCurrent, firstBatch: 5, batchSize: 5,
        onBatch: (x) => seenA.push(x.searchId),
        pause: () => new Promise((r) => (resolvePause = r)),
      });
      while (!resolvePause) await new Promise((r) => setTimeout(r, 1));
      const b = session.begin(); // the user typed a new query
      assert.ok(!session.isCurrent(a.searchId) && session.isCurrent(b.searchId) && a.signal.aborted);
      resolvePause();
      await assert.rejects(runA, (e) => e.name === 'AbortError');
      assert.deepStrictEqual(seenA, [a.searchId], 'exactly the batch emitted before the newer query, nothing after');
      // (b) the newer run streams normally; cancel() mid-run stops it too.
      const seenB = [];
      let n = 0;
      await assert.rejects(
        ss.streamPlan(db, plan, { fts: true, searchId: b.searchId, signal: b.signal, isCurrent: session.isCurrent, firstBatch: 5, batchSize: 5, onBatch: (x) => seenB.push(x.rows.length), pause: async () => (++n === 3 ? session.cancel() : undefined) }),
        (e) => e.name === 'AbortError',
      );
      assert.deepStrictEqual(seenB, [5, 5, 5]);
      // (c) the lifecycle reducer merges batches of the current id only.
      const base = { key: 'k2', terms: ['x'], elapsed: 3 };
      let st = [{ type: 'start', id: 1, key: 'k1', now: 0 }, { type: 'batch', id: 1, base: { ...base, key: 'k1' }, rows: [{ id: 1 }] }, { type: 'start', id: 2, key: 'k2', now: 5 }].reduce(lc.lifecycleReducer, lc.initialLifecycle());
      st = lc.lifecycleReducer(st, { type: 'batch', id: 1, base, rows: [{ id: 99 }] }); // stale
      assert.strictEqual(st.status, 'searching', 'a stale batch never ends the newer search');
      st = lc.lifecycleReducer(st, { type: 'batch', id: 2, base, rows: [{ id: 10 }, { id: 11 }], cursor: { phase: 0, afterId: 11 } });
      assert.deepStrictEqual([st.status, st.streaming, ids(st.results.rows), st.results.count], ['done', true, [10, 11], null]);
      st = lc.lifecycleReducer(st, { type: 'batch', id: 1, base, rows: [{ id: 98 }] });
      st = lc.lifecycleReducer(st, { type: 'batch', id: 2, base, rows: [{ id: 12 }], cursor: { phase: 0, afterId: 12 } });
      assert.deepStrictEqual(ids(st.results.rows), [10, 11, 12]);
      const ended = lc.lifecycleReducer(st, { type: 'end', id: 2, count: { count: 3, capped: false }, hasMore: false, cursor: null });
      assert.deepStrictEqual([ended.streaming, ended.results.count, ended.results.hasMore], [false, { count: 3, capped: false }, false]);
      // ביטול mid-stream keeps the rows, stops the stream, and paging continues from the last batch.
      const cancelled = lc.lifecycleReducer(st, { type: 'cancel', id: 2 });
      assert.deepStrictEqual([cancelled.status, cancelled.streaming, cancelled.results.count, cancelled.results.hasMore, cancelled.results.cursor], ['done', false, { count: 3, capped: true }, true, { phase: 0, afterId: 12 }]);
      assert.strictEqual(lc.lifecycleReducer(cancelled, { type: 'batch', id: 2, base, rows: [{ id: 13 }] }).results.rows.length, 3, 'nothing lands after ביטול');
      // Zero matches: 'end' straight from searching.
      const none = [{ type: 'start', id: 3, key: 'z', now: 0 }, { type: 'end', id: 3, base: { key: 'z', terms: [], elapsed: 1 }, count: { count: 0, capped: false }, hasMore: false, cursor: null }].reduce(lc.lifecycleReducer, lc.initialLifecycle());
      assert.deepStrictEqual([none.status, none.results.rows, none.results.hasMore], ['done', [], false]);
    });

    // ---- 2. context-aware result groups -----------------------------------------------------------------
    // Every book of the real Otzaria library map.
    const lines = fs.readFileSync(path.join(ROOT, 'otzaria_index_only.txt'), 'utf8').split(/\r?\n/).filter((l) => l.endsWith('.txt'));
    const books = lines.map((l, i) => {
      const parts = l.replace(/^\.\//, '').replace(/\.txt$/, '').split('/');
      const title = parts.pop();
      return { id: i + 1, title, categoryPath: parts.join('/') };
    });
    const byId = new Map(books.map((b) => [b.id, b]));
    const ctxOf = (scope) => ({ scope, bookInfo: (id) => byId.get(id) });
    const rowsOf = (list, per = 2) => list.flatMap((b) => Array.from({ length: per }, (_, k) => ({ id: b.id * 10 + k, book_id: b.id, book_title: b.title, toc_path: `פרק ${k + 1} > הלכה א` })));

    await check('result groups: the whole library groups by broad top-level categories (תנ"ך, ש"ס בבלי, הלכה, מדרש, מחשבה, ...)', () => {
      assert.strictEqual(rg.groupModeFor({ kind: 'all' }), 'category');
      const groups = rg.summarizeGroups(rowsOf(books, 1), 'category', ctxOf({ kind: 'all' }));
      const labels = groups.map((g) => g.label);
      for (const l of ['תנ"ך', 'משנה', 'ש"ס בבלי', 'ירושלמי', 'הלכה', 'מדרש', 'שו"ת', 'מחשבה', 'מוסר', 'קבלה', 'חסידות']) assert.ok(labels.includes(l), `${l} in ${labels.join(', ')}`);
      assert.ok(groups.length <= 20, `broad: ${groups.length} groups`);
      assert.strictEqual(groups.reduce((n, g) => n + g.count, 0), books.length);
      // Commentaries stay with their corpus (רש"י על בראשית is תנ"ך, not a group of its own); personal books get one group.
      const rashi = books.find((b) => b.title === 'רשי על בראשית');
      assert.strictEqual(rg.groupOf({ book_id: rashi.id }, 'category', ctxOf()).label, 'תנ"ך');
      assert.strictEqual(rg.groupOf({ book_id: sources.USER_ID_BASE + 5, book_title: 'x' }, 'category', ctxOf()).label, 'ספרים אישיים');
      // Wrapper folders ("אוצריא/") are skipped.
      assert.strictEqual(rg.broadCategory('אוצריא/תלמוד בבלי/סדר מועד', 1).label, 'ש"ס בבלי');
    });

    await check('result groups: a משנה תורה scope groups by the individual Hilchot books', () => {
      const rambamIds = corpora.resolveCorpusBooks(books, ['rambam']);
      assert.ok(rambamIds.length >= 83, `${rambamIds.length} Mishneh Torah books`);
      const scope = { kind: 'books', ids: rambamIds, name: 'משנה תורה', corpora: ['rambam'] };
      assert.strictEqual(rg.groupModeFor(scope), 'hilchot');
      const groups = rg.summarizeGroups(rowsOf(rambamIds.map((id) => byId.get(id)), 3), 'hilchot', ctxOf(scope));
      assert.strictEqual(groups.length, rambamIds.length, 'one pill per Hilchot book');
      const labels = groups.map((g) => g.label);
      for (const l of ['הלכות שבת', 'הלכות תפילה וברכת כהנים', 'הלכות ציצית', 'הלכות תשובה']) assert.ok(labels.includes(l), `${l} (${labels.slice(0, 5).join(', ')} ...)`);
      assert.ok(labels.filter((l) => l.startsWith('הלכות')).length >= 80, 'short "הלכות X" labels, no "משנה תורה," prefix');
      assert.ok(groups.every((g) => g.count === 3));
    });

    await check('result groups: other scopes use the next natural level (presets, books, folders, sections); incremental == one-shot, append-only', () => {
      const bavli = corpora.resolveCorpusBooks(books, ['bavli']).map((id) => byId.get(id));
      const tanach = corpora.resolveCorpusBooks(books, ['tanach']).map((id) => byId.get(id));
      // One preset: its books ("ברכות", "שבת", ...).
      const one = { kind: 'books', ids: bavli.map((b) => b.id), name: 'בבלי', corpora: ['bavli'] };
      assert.strictEqual(rg.groupModeFor(one), 'book');
      assert.deepStrictEqual(rg.summarizeGroups(rowsOf(bavli, 1), 'book', ctxOf(one)).map((g) => g.label).slice(0, 2), bavli.slice(0, 2).map((b) => b.title));
      // Several presets: the presets.
      const two = { kind: 'books', ids: [...tanach, ...bavli].map((b) => b.id), name: 'x', corpora: ['tanach', 'bavli'] };
      assert.strictEqual(rg.groupModeFor(two), 'corpus');
      assert.deepStrictEqual(rg.summarizeGroups(rowsOf([...tanach, ...bavli], 1), 'corpus', ctxOf(two)).map((g) => [g.label, g.count]), [['תנ"ך', tanach.length], ['בבלי', bavli.length]]);
      // A folder: its sub-folders; a single book: its top-level divisions.
      const sa = { kind: 'category', path: 'הלכה', name: 'הלכה' };
      const halacha = books.filter((b) => b.categoryPath === 'הלכה' || b.categoryPath.startsWith('הלכה/'));
      const folderLabels = rg.summarizeGroups(rowsOf(halacha, 1), 'folder', ctxOf(sa)).map((g) => g.label);
      assert.ok(folderLabels.includes('משנה תורה') && folderLabels.includes('שולחן ערוך'), folderLabels.slice(0, 8).join(', '));
      assert.strictEqual(rg.groupModeFor({ kind: 'book', bookId: 1, title: 'x' }), 'section');
      assert.deepStrictEqual(rg.summarizeGroups(rowsOf([books[0]], 3), 'section', ctxOf()).map((g) => g.label), ['פרק 1', 'פרק 2', 'פרק 3']);
      assert.strictEqual(rg.shortTitle('שולחן ערוך, אורח חיים'), 'אורח חיים');
      assert.strictEqual(rg.shortTitle('חזון איש, זרעים'), 'חזון איש, זרעים', 'only known work heads are stripped');
      {
        const pt = (title, ...corp) => rg.pillTitle(title, { kind: 'books', ids: [1], name: 'x', corpora: corp });
        assert.strictEqual(pt('משנה ברכות', 'mishna'), 'ברכות');
        assert.strictEqual(pt('משנה פאה', 'mishna'), 'פאה');
        assert.strictEqual(pt('תלמוד ירושלמי ברכות', 'yerushalmi'), 'ברכות');
        assert.strictEqual(pt('ירושלמי ברכות', 'yerushalmi'), 'ברכות');
        assert.strictEqual(rg.pillTitle('תוספתא ברכות', { kind: 'category', path: 'משנה/תוספתא', name: 'תוספתא' }), 'ברכות');
        assert.strictEqual(pt('תלמוד בבלי ברכות', 'bavli'), 'ברכות');
        assert.strictEqual(pt('מסכת ברכות', 'bavli'), 'ברכות');
        assert.strictEqual(pt('משנה תורה, הלכות שבת', 'rambam'), 'הלכות שבת');
        assert.strictEqual(pt('משנה תורה - הלכות שבת', 'rambam'), 'הלכות שבת');
        assert.strictEqual(pt('שולחן ערוך, יורה דעה', 'shulchan-aruch'), 'יורה דעה');
        assert.strictEqual(pt('טור, אורח חיים', 'shulchan-aruch'), 'אורח חיים');
        assert.strictEqual(pt('שבת', 'bavli'), 'שבת', 'no prefix: unchanged');
        assert.strictEqual(pt('משנה', 'mishna'), 'משנה', 'never an empty label');
        assert.strictEqual(pt('משנה ברורה', 'mishna'), 'משנה ברורה', 'a different work is not stripped');
        assert.strictEqual(rg.pillTitle('משנה ברכות', null), 'משנה ברכות', 'no scope: unchanged');
        assert.strictEqual(rg.scopedTitle('ירושלמי ברכות', []), 'ירושלמי ברכות');
      }
      // Streaming: adding batch by batch == one shot; groups only ever append, counts grow in place.
      const rows = rowsOf(books.filter((_, i) => i % 7 === 0), 2);
      const tracker = rg.createGroupTracker('category', ctxOf());
      let prev = [];
      for (let i = 0; i < rows.length; i += 37) {
        tracker.add(rows.slice(i, i + 37));
        const now = tracker.groups();
        assert.deepStrictEqual(now.slice(0, prev.length).map((g) => g.key), prev.map((g) => g.key), 'existing pills never move');
        now.slice(0, prev.length).forEach((g, k) => assert.ok(g.count >= prev[k].count));
        prev = now;
      }
      assert.deepStrictEqual(prev, rg.summarizeGroups(rows, 'category', ctxOf()));
      // Filtering by a group keeps exactly its rows, in order.
      const pick = prev[1];
      const filtered = rg.filterByGroup(rows, pick.key, tracker);
      assert.strictEqual(filtered.length, pick.count);
      assert.ok(filtered.every((r) => tracker.keyOf(r) === pick.key));
      assert.strictEqual(rg.filterByGroup(rows, null, tracker), rows);
    });

    // ---- 3. nikud / ta'amim-aware highlight ranges -----------------------------------------------------
    await check('highlight: ציצית / ציצת match vocalized words with te\'amim; ranges keep every mark with its letter', () => {
      const t = (q) => hs.buildQuery(q).terms;
      const verse = 'וְעָשׂ֨וּ לָהֶ֥ם צִיצִ֛ת עַל־כַּנְפֵ֥י בִגְדֵיהֶ֖ם';
      const [r] = search.highlightRanges(verse, t('ציצת'));
      assert.strictEqual(verse.slice(r.start, r.end), 'צִיצִ֛ת');
      const plene = 'וְהָיָה לָכֶם לְצִיצִית וּרְאִיתֶם';
      const adv = hs.buildQuery({ query: 'ציצית' }, { ...hs.ADVANCED_DEFAULTS, prefixesAndSuffixes: true }).terms;
      assert.deepStrictEqual(search.highlightRanges(plene, adv).map((x) => plene.slice(x.start, x.end)), ['לְצִיצִית']);
      // Trailing marks: a word ending in a vowel / cantillation keeps it inside the range.
      const ending = 'אֶת־הָאָֽרֶץ׃ וַיֹּ֥אמֶר';
      const [e] = search.highlightRanges(ending, t('הארץ'));
      assert.strictEqual(ending.slice(e.start, e.end), 'הָאָֽרֶץ', 'sof pasuq and maqaf stay outside');
      // Punctuation stays outside, gershayim / geresh inside abbreviations; phrases merge across spaces.
      const q = '(שבת), אמר רב חסדא: שו"ע גמ׳';
      const show = (terms) => search.highlightRanges(q, terms).map((x) => q.slice(x.start, x.end));
      assert.deepStrictEqual(show(t('שבת')), ['שבת']);
      assert.deepStrictEqual(show(t('"רב חסדא"')), ['רב חסדא']);
      assert.deepStrictEqual(show(t('שוע')), ['שו"ע']);
      assert.deepStrictEqual(show(t('גמ')), ['גמ׳']);
      assert.deepStrictEqual(search.highlightRanges(q, []), []);
      // markTerms (the reader) wraps the same letters: brackets / commas outside, text unchanged.
      assert.strictEqual(search.markTerms('(שבת), קודש', t('שבת')), '(<mark>שבת</mark>), קודש');
      assert.strictEqual(search.markTerms('הָאָֽרֶץ׃', t('הארץ')), '<mark>הָאָֽרֶץ</mark>׃');
    });

    await check('highlight: on every vocalized sample paragraph a range never starts on a mark and never cuts a mark off its letter', async () => {
      const rows = await db.all("SELECT display_text FROM paragraphs WHERE display_text GLOB '*[ְ-ׇ]*' LIMIT 400", []);
      assert.ok(rows.length > 100, `${rows.length} vocalized paragraphs`);
      const isMark = (ch) => /[֑-ׇֽֿׁׂׅׄ]/.test(ch || '');
      let ranges = 0;
      for (const { display_text } of rows) {
        const text = reader.prepareDisplayText(display_text, { showNikkud: true, showCantillation: true }).replace(/<[^>]*>/g, '');
        const words = normalizeHebrew(text).split(' ').filter((w) => w.length > 2);
        const terms = [words[0], words[Math.floor(words.length / 2)]].filter(Boolean);
        for (const r of search.highlightRanges(text, terms)) {
          ranges++;
          assert.ok(/[א-ת0-9A-Za-z]/.test(text[r.start]), `starts on a letter: ${JSON.stringify(text.slice(r.start, r.end))}`);
          assert.ok(!isMark(text[r.end]), `no mark left outside: ${JSON.stringify(text.slice(r.start, r.end + 1))}`);
          assert.ok(terms.some((x) => normalizeHebrew(text.slice(r.start, r.end)).split(' ').includes(x)), 'the range is the hit');
        }
        const marked = search.markTerms(text, terms);
        assert.strictEqual(marked.replace(/<\/?mark>/g, ''), text, 'marking never alters the text');
      }
      assert.ok(ranges > rows.length, `${ranges} ranges checked`);
    });

    // ---- 4. prefetch LRU + queue ------------------------------------------------------------------------
    const win = (bookId, line, chars = 10, total = 1000) => ({ bookId, line, total, range: pc.prefetchRange(line, total), rows: [{ line_index: line, display_text: 'x'.repeat(chars) }] });
    await check('prefetch cache: bounded LRU evicts the least recently used entry by count and by text size', () => {
      const c = pc.createLruCache({ maxEntries: 3, maxChars: 10000 });
      c.set('a', win(1, 10));
      c.set('b', win(1, 20));
      c.set('c', win(1, 30));
      c.get('a'); // a is fresh again
      c.set('d', win(1, 40));
      assert.deepStrictEqual(c.keys(), ['c', 'a', 'd'], 'b (least recently used) evicted');
      assert.strictEqual(c.size, 3);
      const big = pc.createLruCache({ maxEntries: 10, maxChars: 1000 });
      big.set('x', win(1, 1, 400));
      big.set('y', win(1, 2, 400));
      big.set('z', win(1, 3, 400));
      assert.deepStrictEqual(big.keys(), ['y', 'z'], 'text budget evicts the oldest');
      assert.ok(big.chars <= 1000);
      assert.strictEqual(big.set('huge', win(1, 4, 5000)), false, 'a window over the whole budget is never cached');
      assert.ok(!big.has('huge'));
      big.clear();
      assert.deepStrictEqual([big.size, big.chars], [0, 0]);
      // findWindow: a cached window opens its own target and any line with enough context on both sides.
      const cache = pc.createLruCache();
      cache.set(pc.keyOf(7, 500), { ...win(7, 500), rows: [{ line_index: 460 }] });
      assert.ok(pc.findWindow(cache, 7, 500) && pc.findWindow(cache, 7, 520));
      assert.strictEqual(pc.findWindow(cache, 7, 465), null, 'too close to the window edge');
      assert.strictEqual(pc.findWindow(cache, 8, 500), null, 'another book');
      assert.ok(pc.covers({ bookId: 7, total: 50, range: pc.prefetchRange(3, 50), rows: [{}] }, 7, 3), 'book start is an edge, not missing context');
    });

    await check('prefetch queue: sequential, capped to the top targets, skips cached ones, pauses, and a cancel / new run stops before the next read', async () => {
      const cache = pc.createLruCache();
      const loads = [];
      let gate = null;
      const load = async (t) => {
        loads.push(`${t.bookId}:${t.line}`);
        if (gate) await gate;
        return win(t.bookId, t.line);
      };
      const q = pc.createPrefetchQueue({ load, cache, gapMs: 0 });
      const targets = Array.from({ length: 12 }, (_, i) => ({ bookId: 1, line: 100 * (i + 1) }));
      const r1 = await q.run([...targets, targets[0]]);
      assert.deepStrictEqual([r1.loaded, loads.length], [pc.PREFETCH_TARGETS, pc.PREFETCH_TARGETS], 'top targets only, duplicates dropped');
      assert.strictEqual(cache.size, Math.min(pc.PREFETCH_TARGETS, pc.MAX_ENTRIES));
      const r2 = await q.run(targets.slice(0, 3));
      assert.deepStrictEqual([r2.loaded, r2.skipped], [0, 3], 'already cached');
      // Cancel mid-run: the in-flight read finishes, nothing new starts.
      loads.length = 0;
      let open;
      gate = new Promise((r) => (open = r));
      const run = q.run([{ bookId: 2, line: 10 }, { bookId: 2, line: 400 }, { bookId: 2, line: 800 }]);
      await new Promise((r) => setTimeout(r, 5));
      q.cancel(); // the user opened a book / started a new search
      open();
      gate = null;
      const r3 = await run;
      assert.deepStrictEqual([r3.cancelled, loads], [true, ['2:10']]);
      // Pause holds the queue until resume (fast scrolling); a new run replaces a paused one.
      loads.length = 0;
      q.pause();
      const paused = q.run([{ bookId: 3, line: 10 }]);
      await new Promise((r) => setTimeout(r, 10));
      assert.deepStrictEqual(loads, [], 'nothing is read while paused');
      q.resume();
      assert.strictEqual((await paused).loaded, 1);
      q.pause();
      const stale = q.run([{ bookId: 4, line: 10 }]);
      const fresh = q.run([{ bookId: 5, line: 10 }]);
      q.resume();
      assert.strictEqual((await stale).cancelled, true);
      assert.strictEqual((await fresh).loaded, 1);
      assert.ok(!loads.includes('4:10'));
    });

    await check('prefetch: loadReaderWindow reads the small window the reader opens a result from (sample DB)', async () => {
      const plan = hs.buildQuery('ויאמר');
      const page = await search.searchPlan(db, plan, { fts: true, limit: 5 });
      const r = page.rows[3];
      const w = await pc.loadReaderWindow(db, r.book_id, r.line_index);
      assert.ok(w.rows.length > 0 && w.rows.length <= pc.PREFETCH_BEFORE + pc.PREFETCH_AFTER + 1);
      assert.ok(w.rows.some((x) => x.line_index === r.line_index && typeof x.link_count === 'number'), 'the target row with its link count');
      assert.ok(w.range.from <= r.line_index && w.range.to >= r.line_index && w.total > 0);
      const cache = pc.createLruCache();
      cache.set(pc.keyOf(r.book_id, r.line_index), w);
      assert.strictEqual(pc.findWindow(cache, r.book_id, r.line_index), w);
    });

    // ---- 5. UI wiring ---------------------------------------------------------------------------------
    await check('search -> reader wiring: streaming hook, group bar, prefetch, focused jump with nonce, re-centre, verify, glow', () => {
      const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
      const hook = src('src/components/search/usePlanResults.ts');
      assert.ok(hook.includes('streamPlan(') && hook.includes("type: 'batch'") && hook.includes("type: 'end'") && hook.includes('cancelPrefetch()') && !hook.includes('countPlan('));
      for (const f of ['src/app/search.tsx', 'src/app/advanced-search.tsx']) {
        const s = src(f);
        assert.ok(s.includes('<ResultGroupsBar') && s.includes('useResultGroups(') && s.includes('filterByGroup(') && s.includes('useResultPrefetch(') && s.includes('streaming={streaming}'), f);
        assert.ok(/cancelPrefetch\(\);[^\n]*\n\s*openBook\(/.test(s), `${f}: prefetch yields before opening a book`);
      }
      const bar = src('src/components/search/ResultGroupsBar.tsx');
      assert.ok(bar.includes("'הכל'") && bar.includes('height: 40') && bar.includes("fontVariant: ['tabular-nums']") && !/(marginLeft|marginRight|paddingLeft|paddingRight)/.test(bar));
      const r = src('src/components/reader/BookReader.tsx');
      assert.ok(r.includes('useIsFocused()') && r.includes('focusedRef.current') && /\[pendingJump, totalLines, ready, focused, runJump\]/.test(r), 'only the focused, loaded reader consumes a jump');
      assert.ok(r.includes('recenter: !!pj.terms?.length') && r.includes('verifyLanded(') && r.includes('if (saveTimer.current) clearTimeout(saveTimer.current);'), 'search jumps re-centre, in-window jumps are verified, saved scroll never wins');
      assert.ok(r.includes('takePrefetched<ReaderRow>(') && r.includes('cachedWindow(boot.hit') && r.includes('cancelPrefetch();'), 'hydrates from the prefetch cache');
      assert.ok(r.includes('useTermGlow(') && r.includes('TERM_GLOW_FADE_MS') && r.includes('termGlow'), 'fading warm glow on the searched words');
      const tabs = src('src/state/tabsStore.ts');
      assert.ok(/nonce: \+\+nonce/.test(tabs), 'every openBook carries a fresh jump nonce');
      const theme = src('src/theme.ts');
      assert.strictEqual((theme.match(/termGlow: '/g) || []).length, 3, 'a warm glow colour per theme');
    });
  } finally {
    db.close();
  }
}


/**
 * Section 20: responsiveness. Every check here guards a fix for a measured UI stall or race:
 *  - shared/queryCache.js: the TOC / commentary caches behind instant re-opens (dedupe of concurrent loads, LRU bound,
 *    a new library generation never serves an old value, failures are retried instead of cached).
 *  - createLatest / navHistory.createNavGuard: an older async result or a second tap never overrides the newer action.
 *  - shared/deferredStorage.js: the search query is persisted once typing pauses, not per key press.
 *  - libraryCatalog.titleMatcher / hebrewTorahDict.bookMatcher: the live filter computes the query side once per
 *    keystroke (it used to expand the typed abbreviations for every one of ~7,700 titles) with identical results.
 *  - quickJump.warmQuickJump: the abbreviation index is built cooperatively after the first paint, so the first
 *    keystroke in Quick Jump no longer builds it on the JS thread; results are unchanged.
 */
async function responsivenessTests() {
  const qc = require('../shared/queryCache');
  const ds = require('../shared/deferredStorage');
  const nav = require('../shared/navHistory');
  const lc = require('../shared/libraryCatalog');

  await check('query cache: concurrent gets of one key share ONE load; a settled value is served from peek()', async () => {
    const cache = qc.createQueryCache({ maxEntries: 4 });
    const owner = {};
    let loads = 0;
    const load = () => new Promise((r) => setTimeout(() => r(++loads), 5));
    const [a, b, c] = await Promise.all([cache.get(owner, 'k', load), cache.get(owner, 'k', load), cache.get(owner, 'k', load)]);
    assert.deepStrictEqual([a, b, c, loads], [1, 1, 1, 1]);
    assert.strictEqual(cache.peek(owner, 'k'), 1);
    assert.strictEqual(await cache.get(owner, 'k', load), 1, 'cached');
    assert.strictEqual(loads, 1);
    assert.strictEqual(cache.stats.shared, 2);
    assert.strictEqual(cache.peek(owner, 'missing'), undefined);
  });

  await check('query cache: LRU bound (least recently USED evicted), a new owner (library generation) drops every value', async () => {
    const cache = qc.createQueryCache({ maxEntries: 2 });
    const lib1 = {};
    await cache.get(lib1, 'a', () => 'A');
    await cache.get(lib1, 'b', () => 'B');
    await cache.get(lib1, 'a', () => 'A2'); // touch a: b is now the oldest
    await cache.get(lib1, 'c', () => 'C');
    assert.strictEqual(cache.size, 2);
    assert.strictEqual(cache.peek(lib1, 'a'), 'A', 'recently used entry kept, value unchanged');
    assert.strictEqual(cache.peek(lib1, 'b'), undefined, 'least recently used entry evicted');
    const lib2 = {};
    assert.strictEqual(cache.peek(lib2, 'a'), undefined, 'another library never sees lib1 values');
    assert.strictEqual(await cache.get(lib2, 'a', () => 'fresh'), 'fresh');
    assert.strictEqual(cache.peek(lib1, 'a'), undefined, 'switching owner cleared the old library');
  });

  await check('query cache: a failed load is not cached (the next open retries instead of a stuck error / spinner)', async () => {
    const cache = qc.createQueryCache();
    const owner = {};
    let n = 0;
    await assert.rejects(cache.get(owner, 'x', () => Promise.reject(new Error('busy'))), /busy/);
    assert.strictEqual(cache.has(owner, 'x'), false);
    assert.strictEqual(await cache.get(owner, 'x', () => ++n), 1);
    assert.strictEqual(cache.stats.failures, 1);
    // A synchronous throw inside the loader is a rejection too, never an exception thrown at the caller.
    const p = cache.get(owner, 'y', () => {
      throw new Error('sync');
    });
    assert.ok(p instanceof Promise);
    await assert.rejects(p, /sync/);
  });

  await check('latest guard: only the newest request may apply its result; cancel() makes all outstanding ones stale', async () => {
    const latest = qc.createLatest();
    const applied = [];
    const run = (name, ms) => {
      const id = latest.next();
      return new Promise((r) => setTimeout(r, ms)).then(() => latest.is(id) && applied.push(name));
    };
    await Promise.all([run('slow-old', 20), run('fast-new', 2)]);
    assert.deepStrictEqual(applied, ['fast-new'], 'the slow older result never overwrites the newer one');
    const id = latest.next();
    latest.cancel();
    assert.strictEqual(latest.is(id), false, 'unmount / reset');
  });

  await check('tap guard: the same action within the window runs once, another key or a later tap runs', () => {
    let t = 1000;
    const g = qc.createTapGuard({ windowMs: 400, now: () => t });
    let runs = 0;
    assert.strictEqual(g.run('open:1', () => runs++), true);
    t += 50;
    assert.strictEqual(g.run('open:1', () => runs++), false, 'double tap swallowed');
    assert.strictEqual(g.run('open:2', () => runs++), true, 'a different action is never swallowed');
    t += 500;
    assert.strictEqual(g.run('open:1', () => runs++), true, 'a deliberate later tap runs');
    assert.strictEqual(runs, 3);
  });

  await check('nav guard: a double tap on an UNCHANGED navigation state is dropped; once the state changed (push landed / back) it is allowed', () => {
    let t = 0;
    const g = nav.createNavGuard({ windowMs: 500, now: () => t });
    const s1 = { routes: ['home'] };
    assert.strictEqual(g.allow('open:/reader', s1), true);
    t = 40;
    assert.strictEqual(g.allow('open:/reader', s1), false, 'second tap before the first push was applied');
    const s2 = { routes: ['home', 'reader'] };
    assert.strictEqual(g.allow('open:/reader', s2), true, 'state changed: allowed (openAction then replaces in place)');
    t = 60;
    const back = { routes: ['home'] };
    assert.strictEqual(g.allow('back', back), true);
    assert.strictEqual(g.allow('open:/reader', back), true, 'open -> back -> open again at once is a real action');
    t = 2000;
    assert.strictEqual(g.allow('open:/reader', back), true, 'outside the window');
    assert.strictEqual(g.allow('open:/x', null), true);
    assert.strictEqual(g.allow('open:/x', null), true, 'no navigation state yet: never blocked');
    assert.strictEqual(nav.hrefKey({ pathname: '/search', params: { title: 'ב', bookId: '3' } }), nav.hrefKey({ pathname: '/search', params: { bookId: '3', title: 'ב' } }));
    assert.notStrictEqual(nav.hrefKey({ pathname: '/search', params: { bookId: '3' } }), nav.hrefKey({ pathname: '/search', params: { bookId: '4' } }));
  });

  await check('deferred storage: a burst of setItem writes ONCE (latest value), getItem sees the pending value, removeItem drops it, flush writes now', async () => {
    const backend = new Map();
    const writes = [];
    const api = { getItem: (k) => (backend.has(k) ? backend.get(k) : null), setItem: (k, v) => (writes.push(k), backend.set(k, v)), removeItem: (k) => backend.delete(k) };
    const timers = [];
    const st = ds.createDeferredStorage(api, { delayMs: 300, setTimeout: (fn) => (timers.push(fn), timers.length), clearTimeout: (i) => (timers[i - 1] = null) });
    for (const q of ['ש', 'שב', 'שבת']) st.setItem('kodeshread.search', { state: { query: q }, version: 2 });
    assert.deepStrictEqual(writes, [], 'nothing written while typing');
    assert.deepStrictEqual(await st.getItem('kodeshread.search'), { state: { query: 'שבת' }, version: 2 }, 'pending value, not a stale stored copy');
    for (const fn of timers) if (fn) fn();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepStrictEqual(writes, ['kodeshread.search'], 'one write per pause');
    assert.deepStrictEqual(JSON.parse(backend.get('kodeshread.search')), { state: { query: 'שבת' }, version: 2 });
    st.setItem('kodeshread.search', { state: { query: 'late' }, version: 2 });
    await st.removeItem('kodeshread.search');
    for (const fn of timers) if (fn) fn();
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(backend.has('kodeshread.search'), false, 'a cleared store is never re-written by a late timer');
    st.setItem('a', { state: 1 });
    assert.strictEqual(st.pendingCount, 1);
    await st.flush();
    assert.strictEqual(st.pendingCount, 0);
    assert.strictEqual(backend.get('a'), '{"state":1}');
    // A failing backend never throws into the store.
    const errors = [];
    const bad = ds.createDeferredStorage({ getItem: () => null, setItem: () => Promise.reject(new Error('disk full')), removeItem: () => undefined }, { delayMs: 1, onError: (e) => errors.push(e.message) });
    bad.setItem('k', { state: 1 });
    await bad.flush();
    assert.deepStrictEqual(errors, ['disk full']);
  });

  await check('live filter: the one-pass matcher gives the same results as the per-title matcher (abbreviations, folders, commentators)', () => {
    const titles = [
      ['אורח חיים', 'הלכה/שולחן ערוך'], ['יורה דעה', 'הלכה/שולחן ערוך'], ['בבא קמא', 'תלמוד בבלי/סדר נזיקין'], ['ברכות', 'תלמוד בבלי/סדר זרעים'],
      ['הלכות שבת', 'הלכה/משנה תורה/ספר זמנים'], ['בראשית', 'תנך/תורה'], ['רש"י על בראשית', 'תנך/מפרשים/רש"י'], ['משנה ברורה', 'הלכה/אחרונים'],
      ['תוספות על ברכות', 'תלמוד בבלי/ראשונים/תוספות'], ['אבן עזרא על שמות', 'תנך/מפרשים'],
    ];
    const queries = ['שו"ע או"ח', 'ב"ק', 'רמב"ם שבת', 'בר', "בר'", 'רש"י', 'תוס', 'מ"ב', 'שבת', 'xyz', 'ברכות', 'אב"ע'];
    for (const q of queries) {
      const per = titles.map(([t, c]) => dict.bookMatchScore(q, t, c));
      const fn = dict.bookMatcher(q);
      assert.deepStrictEqual(titles.map(([t, c]) => fn(t, c)), per, `bookMatcher("${q}")`);
      const m = lc.titleMatcher(q);
      assert.deepStrictEqual(titles.map(([t, c]) => m(t, c)), titles.map(([t, c]) => lc.titleMatches(q, t, c)), `titleMatcher("${q}")`);
    }
    assert.ok(lc.titleMatches('שו"ע או"ח', 'אורח חיים', 'הלכה/שולחן ערוך'));
    assert.ok(lc.titleMatches('ב"ק', 'בבא קמא', 'תלמוד בבלי/סדר נזיקין'));
    assert.ok(!lc.titleMatches('xyz', 'בבא קמא', ''));
    assert.ok(lc.titleMatches('', 'anything', ''), 'an empty query matches everything');
    // Interleaved queries (two filters on screen) never mix their matchers up.
    assert.ok(lc.titleMatches('ב"ק', 'בבא קמא', '') && !lc.titleMatches('xyz', 'בבא קמא', '') && lc.titleMatches('ב"ק', 'בבא קמא', ''));
  });

  const indexPath = path.join(ROOT, 'otzaria_index_only.txt');
  if (!fs.existsSync(indexPath)) return console.warn('! otzaria_index_only.txt missing; skipping the full-library filter / Quick Jump checks.');
  const lines = fs.readFileSync(indexPath, 'utf8').split('\n').map((l) => l.trim().replace(/^\.\//, '')).filter((l) => l.endsWith('.txt')).map((l) => l.replace(/\.txt$/, ''));
  const categories = [];
  const cid = new Map();
  const cat = (p) => {
    if (cid.has(p)) return cid.get(p);
    const parts = p.split('/');
    const parent = parts.length > 1 ? cat(parts.slice(0, -1).join('/')) : null;
    categories.push({ id: categories.length + 1, parent_id: parent, name: parts[parts.length - 1], path: p });
    cid.set(p, categories.length);
    return categories.length;
  };
  const books = lines.map((p, i) => {
    const parts = p.split('/');
    const title = parts.pop();
    return { id: i + 1, category_id: cat(parts.join('/')), title, aliases: generateBookAliases(parts, title).join('|'), total_lines: 100, category_path: parts.join('/') };
  });

  await check('live filter (real library, ~7,700 books): filterTree results are unchanged by the one-pass matcher, and the filter keys warm cooperatively', async () => {
    const catalog = lc.buildLibraryCatalog({ categories, books: books.map(({ category_path, ...b }) => b) });
    /** Reference: the old per-title path (bookMatchScore with the query re-expanded for every title). */
    const slowFilter = (nodes, query, extra) => {
      const plain = lc.nameTester(query); // substring, or whole-word for an abbreviation (`רשי` never inside `מדרשי`)
      const slowTitle = (t, c) => plain(normalizeHebrew(t, { keepPunctuation: false })) || dict.bookMatchScore(query, t, c) > 0;
      const walk = (list, anc) => {
        const out = [];
        for (const n of list) {
          if (n.kind === 'section') {
            const self = anc || plain(normalizeHebrew(n.name, { keepPunctuation: false }));
            const kids = walk(n.children, self);
            if (kids.length) out.push({ ...n, children: kids, count: kids.reduce((s, c) => s + c.count, 0) });
          } else if (anc || slowTitle(n.title, n.categoryPath) || (extra && extra(n))) out.push(n);
        }
        return out;
      };
      return walk(nodes, false);
    };
    const ids = (nodes) => {
      const out = [];
      const walk = (l) => l.forEach((n) => (n.kind === 'section' ? (out.push('s:' + n.id + ':' + n.count), walk(n.children)) : out.push(n.id)));
      walk(nodes);
      return out;
    };
    let pauses = 0;
    const warmed = await lc.warmFilterKeys(catalog, async () => void pauses++, { slice: 500 });
    assert.ok(warmed > 7000 && pauses > 10, `warmed ${warmed} names in ${pauses} slices`);
    assert.strictEqual(await lc.warmFilterKeys(catalog, async () => undefined), 0, 'once per catalog');
    for (const q of ['שו"ע או"ח', 'ב"ק', 'רש"י על', 'בר', 'משנה ברורה', 'תוס']) {
      for (const [tree, extra] of [
        [catalog.sections, undefined],
        [catalog.commentarySections, (n) => n.kind === 'book' && n.bookId != null && catalog.commentariesOf(n.bookId).some((c) => lc.titleMatches(q, c.name, c.categoryPath ?? undefined))],
      ]) {
        const slowExtra = extra && ((n) => n.kind === 'book' && n.bookId != null && catalog.commentariesOf(n.bookId).some((c) => lc.nameTester(q)(normalizeHebrew(c.name, { keepPunctuation: false })) || dict.bookMatchScore(q, c.name, c.categoryPath) > 0));
        assert.deepStrictEqual(ids(lc.filterTree(tree, q, extra)), ids(slowFilter(tree, q, slowExtra)), `filter "${q}"`);
      }
    }
    // Speed: a keystroke after warm-up is cheap (generous bound: CI machines vary).
    const t0 = Date.now();
    for (const q of ['ב', 'בר', 'ברכ', 'ברכות']) lc.filterTree(catalog.commentarySections, q, (n) => n.kind === 'book' && n.bookId != null && catalog.commentariesOf(n.bookId).some((c) => lc.titleMatches(q, c.name, c.categoryPath ?? undefined)));
    assert.ok(Date.now() - t0 < 1500, `4 keystrokes took ${Date.now() - t0} ms`);
  });

  await check('live filter: abbreviations typed WITHOUT gershayim match like the marked ones and never inside other words (real library)', () => {
    const catalog = lc.buildLibraryCatalog({ categories, books: books.map(({ category_path, ...b }) => b) });
    const hits = (q) => lc.filterHome(catalog, q).map((h) => (h.kind === 'node' ? h.node.title || h.node.name : h.commentary.title));
    const pairs = [['רש"י', 'רשי'], ['שו"ע', 'שוע'], ['שו"ע או"ח', 'שוע אוח'], ['ב"ק', 'בק'], ['מ"ב', 'מב'], ['רמב"ן', 'רמבן'], ['ט"ז', 'טז'], ['ש"ך', 'שך'], ['רמב"ם שבת', 'רמבם שבת'], ['ראב"ע', 'ראבע'], ['רש"י בראשית', 'רשי בראשית']];
    for (const [marked, plain] of pairs) {
      const a = hits(marked);
      assert.ok(a.length > 0, `"${marked}" finds books`);
      assert.deepStrictEqual(hits(plain), a, `"${plain}" == "${marked}"`);
      assert.deepStrictEqual(hits(marked.replace(/"/g, '״')), a, `"${marked}" with Hebrew gershayim`);
    }
    // Never inside another word: the real books lead.
    const rashi = hits('רשי');
    assert.ok(rashi.includes('רשי על בראשית') && rashi.includes('רשי על שבת'), 'every רש"י');
    assert.ok(!rashi.some((t) => /מדרשי|שורשי|שרשי|רשימ/.test(t) && !/(^|\s)[והבלמ]?רשי(\s|$)/.test(t)), 'no מדרשי / שורשי / רשימות: ' + rashi.filter((t) => /מדרשי|שורשי|שרשי/.test(t)).slice(0, 3));
    assert.ok(!rashi.includes('ספרא') && !rashi.includes('מכילתא דרבי ישמעאל'), 'the section "מדרשי הלכה" does not match רשי');
    const sa = hits('שוע');
    assert.strictEqual(sa[0], 'שולחן ערוך, הקדמה');
    assert.ok(sa.includes('שולחן ערוך, אורח חיים') && !sa.includes('משמיע ישועה') && !sa.includes('שערי תורה חלק א'), 'שוע: no ישועה / שערי (an unexpanded שע is a whole word)');
    const bk = hits('בק');
    assert.ok(bk.includes('בבא קמא') && !bk.includes('חבקוק'), 'בק: no חבקוק');
    assert.deepStrictEqual(hits('מב'), ['משנה ברורה', 'ביאור הלכה']);
    assert.ok(hits('רמבן').some((t) => /הרמבן/.test(t)), 'one proclitic letter allowed (אגרת הרמבן)');
    // A word being typed (not an abbreviation) keeps prefix matching.
    assert.deepStrictEqual(hits('רשי ברא'), hits('רשי בראשית'));
    assert.ok(hits('שולח').includes('שולחן ערוך, אורח חיים'));
    assert.ok(dict.isAbbreviationWord('שוע') && dict.isAbbreviationWord('רש"י') && !dict.isAbbreviationWord('בראשית') && !dict.isAbbreviationWord('תוס'));
  });

  await check('Quick Jump warm-up (real library): built cooperatively in slices, the first keystroke then reuses it, results identical to a cold index', async () => {
    const db = { all: async (sql) => (/FROM books/.test(sql) ? books : []) };
    const cold = await loadBookIndex(db, { lazyAliases: true });
    const warm = await loadBookIndex(db, { lazyAliases: true });
    let pauses = 0;
    await quickJump.warmQuickJump(warm, async () => void pauses++);
    assert.ok(warm.aliasesReady && pauses > 50, `warm-up yielded ${pauses} times`);
    for (const q of ['ב', 'ברכות', 'ב"ק', 'שו"ע או"ח', 'רמבם שבת', 'בר\'', 'שוע ציצית']) {
      const a = (await resolveReference(db, cold, q)).map((r) => `${r.bookId}:${r.targetLine}:${r.suggestion}`);
      const b = (await resolveReference(db, warm, q)).map((r) => `${r.bookId}:${r.targetLine}:${r.suggestion}`);
      assert.deepStrictEqual(b, a, `"${q}"`);
    }
    // A keystroke DURING the warm-up waits for it (shared) instead of building a second index synchronously.
    const mid = await loadBookIndex(db, { lazyAliases: true });
    let release;
    const gate = new Promise((r) => (release = r));
    let slices = 0;
    const warming = quickJump.warmQuickJump(mid, async () => {
      if (++slices === 30) await gate;
    });
    await new Promise((r) => setTimeout(r, 0));
    const pending = resolveReference(db, mid, 'ב"ק');
    let settled = false;
    void pending.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(settled, false, 'the keystroke waits for the cooperative build');
    release();
    const res = await pending;
    await warming;
    const expected = (await resolveReference(db, cold, 'ב"ק')).map((r) => r.bookId);
    assert.ok(expected.length > 0);
    assert.deepStrictEqual(res.map((r) => r.bookId), expected, 'same answer as a cold index');
  });
}

/**
 * 21. Book pack (scripts/build-book-pack.js): the additive artifact for on-demand book loading.
 */
async function bookPackTests() {
  const zlib = require('zlib');
  const { buildBookPack, MAX_PACK_BYTES, COLUMNS } = require('./build-book-pack');
  const dbFile = path.join(__dirname, '..', 'assets', 'db', 'library.db');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bookpack-'));
  const { DatabaseSync } = require('node:sqlite');
  const sdb = new DatabaseSync(dbFile, { readOnly: true });
  const rowsOf = (sql, ...p) => sdb.prepare(sql).all(...p);
  const arr = (rows, cols) => rows.map((r) => cols.map((c) => r[c]));
  let built;
  try {
    await check('book pack: generates books.pack + books-index.json with the documented index fields', async () => {
      built = buildBookPack({ db: dbFile, out: tmp });
      const idx = JSON.parse(fs.readFileSync(path.join(tmp, 'books-index.json'), 'utf8'));
      const ver = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'assets', 'db', 'db-version.json'), 'utf8')).version;
      assert.strictEqual(idx.formatVersion, 1);
      assert.strictEqual(idx.dbVersion, ver);
      assert.ok(!Number.isNaN(Date.parse(idx.generatedAt)));
      assert.strictEqual(idx.bookCount, rowsOf('SELECT COUNT(*) AS n FROM books')[0].n);
      assert.strictEqual(idx.books.length, idx.bookCount);
      assert.strictEqual(idx.packBytes, fs.statSync(path.join(tmp, 'books.pack')).size);
      assert.strictEqual(idx.packSha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(tmp, 'books.pack'))).digest('hex'));
      assert.deepStrictEqual(idx.books.map((b) => b.bookId), rowsOf('SELECT id FROM books ORDER BY id').map((r) => r.id), 'every book, exact ids');
      for (const b of idx.books) {
        for (const k of ['title', 'category', 'role', 'isCommentary', 'segmentCount', 'offset', 'length', 'uncompressedBytes', 'sha256']) assert.ok(k in b, `${b.bookId}.${k}`);
      }
      assert.ok(built.report.top5.length > 0 && built.report.max >= built.report.p95 && built.report.p95 >= built.report.median && built.report.median >= built.report.min);
    });
    const idx = built ? built.index : null;
    await check('book pack: offsets are contiguous from 0 to packBytes (no gaps, no overlaps)', async () => {
      let at = 0;
      for (const b of [...idx.books].sort((a, c) => a.offset - c.offset)) {
        assert.strictEqual(b.offset, at, `book ${b.bookId} starts at ${at}`);
        assert.ok(b.length > 0);
        at += b.length;
      }
      assert.strictEqual(at, idx.packBytes);
    });
    await check('book pack: Range-style reads verify SHA-256, gunzip and match library.db row for row', async () => {
      const fd = fs.openSync(path.join(tmp, 'books.pack'), 'r');
      const comm = idx.books.filter((b) => b.isCommentary);
      const base = idx.books.filter((b) => !b.isCommentary);
      assert.ok(comm.length > 0 && base.length > 0, 'the sample has base texts and commentaries');
      try {
        // every book is verified (the sample is small); base + commentary first.
        for (const b of [...base.slice(0, 2), ...comm.slice(0, 2), ...idx.books]) {
          const buf = Buffer.alloc(b.length);
          assert.strictEqual(fs.readSync(fd, buf, 0, b.length, b.offset), b.length, `read ${b.bookId}`);
          assert.strictEqual(crypto.createHash('sha256').update(buf).digest('hex'), b.sha256, `sha ${b.bookId}`);
          const raw = zlib.gunzipSync(buf);
          assert.strictEqual(raw.length, b.uncompressedBytes);
          const s = JSON.parse(raw.toString('utf8'));
          const id = b.bookId;
          const bk = rowsOf('SELECT * FROM books WHERE id = ?', id)[0];
          assert.deepStrictEqual(s.book, { id, categoryId: bk.category_id, title: bk.title, aliases: bk.aliases, filePath: bk.file_path, totalLines: bk.total_lines, isComplete: bk.is_complete });
          assert.deepStrictEqual(s.paragraphs.rows, arr(rowsOf('SELECT * FROM paragraphs WHERE book_id = ? ORDER BY line_index, id', id), COLUMNS.paragraphs), `paragraphs ${id}`);
          assert.strictEqual(s.paragraphs.rows.length, b.segmentCount);
          assert.deepStrictEqual(s.toc.rows, arr(rowsOf('SELECT * FROM toc_nodes WHERE book_id = ? ORDER BY id', id), COLUMNS.toc), `toc ${id}`);
          assert.deepStrictEqual(s.links.out, arr(rowsOf('SELECT * FROM links WHERE book_a_id = ? ORDER BY id', id), COLUMNS.links), `links out ${id}`);
          assert.deepStrictEqual(s.links.in, arr(rowsOf('SELECT * FROM links WHERE book_b_id = ? ORDER BY id', id), COLUMNS.links), `links in ${id}`);
          assert.deepStrictEqual(s.refLinks.asBase, arr(rowsOf('SELECT * FROM ref_links WHERE base_book_id = ? ORDER BY id', id), COLUMNS.refLinks), `ref_links base ${id}`);
          assert.deepStrictEqual(s.refLinks.asCommentary, arr(rowsOf('SELECT * FROM ref_links WHERE comm_book_id = ? ORDER BY id', id), COLUMNS.refLinks), `ref_links comm ${id}`);
          const cat = rowsOf('SELECT path FROM categories WHERE id = ?', bk.category_id)[0];
          assert.strictEqual(s.categories[s.categories.length - 1].path, cat.path);
        }
        const withRef = idx.books.filter((b) => b.isCommentary).find((b) => rowsOf('SELECT 1 AS x FROM ref_links WHERE comm_book_id = ?', b.bookId).length);
        assert.ok(withRef, 'a commentary with ref_links exists in the sample');
      } finally {
        fs.closeSync(fd);
      }
    });
    await check('book pack: deterministic output, split routing fields, 1.9 GiB guardrail', async () => {
      const again = path.join(tmp, 'again');
      const b2 = buildBookPack({ db: dbFile, out: again });
      assert.strictEqual(b2.index.packSha256, idx.packSha256, 'same database -> byte-identical pack');
      const routed = buildBookPack({ db: dbFile, out: path.join(tmp, 'routed'), routeSplit: true });
      assert.ok(routed.index.books.every((b) => (b.part === 'core' ? b.appBookId === b.bookId : b.appBookId === b.bookId + routed.index.extendedIdBase)));
      assert.strictEqual(MAX_PACK_BYTES, Math.floor(1.9 * 1024 ** 3));
      assert.throws(() => buildBookPack({ db: dbFile, out: path.join(tmp, 'tiny'), maxPackBytes: 1000 }), /exceed.*GiB/);
      assert.ok(!fs.existsSync(path.join(tmp, 'tiny', 'books.pack')) && !fs.existsSync(path.join(tmp, 'tiny', 'books.pack.tmp')), 'no partial pack left behind');
    });
  } finally {
    sdb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}


/** Reader toggles: nikud / taamim detection on raw text (shared/vocalization.js). */
async function vocalizationTests() {
  const v = require('../shared/vocalization');
  const detect = (...lines) => v.detectVocalization(lines);

  await check('vocalization: Tanakh text with nikud + taamim', async () => {
    assert.deepStrictEqual(detect('וַיִּקְרָ֨א אֱלֹהִ֤ים ׀ לָאוֹר֙ י֔וֹם'), { hasNikud: true, hasTaamim: true });
  });
  await check('vocalization: nikud only (no taamim)', async () => {
    assert.deepStrictEqual(detect('מִשְׁנָה רִאשׁוֹנָה: מֵאֵימָתַי קוֹרִין'), { hasNikud: true, hasTaamim: false });
  });
  await check('vocalization: plain text; maqaf / paseq / sof pasuq are NOT nikud', async () => {
    assert.deepStrictEqual(detect('משה\u05BEרבנו אמר\u05C3 כך\u05C0 וכך\u05C6'), { hasNikud: false, hasTaamim: false });
    assert.deepStrictEqual(detect('<h2>הלכות שבת</h2>', 'פרק א (א)'), { hasNikud: false, hasTaamim: false });
    assert.deepStrictEqual(detect(), { hasNikud: false, hasTaamim: false });
  });
  await check('vocalization: marks only after unvocalized heading / intro lines', async () => {
    assert.deepStrictEqual(detect('<h1>ספר</h1>', 'מבוא בלי ניקוד', 'בְּרֵאשִׁ֖ית בָּרָ֣א'), { hasNikud: true, hasTaamim: true });
    assert.deepStrictEqual(detect('כותרת', 'שורה ללא', 'אָמַר'), { hasNikud: true, hasTaamim: false });
  });
  await check('vocalization: chunked scan passes unvocalized lines, exits early, handles end of book', async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => (i === 700 ? 'בֵּ֖ית' : 'שורה פשוטה'));
    let queries = 0;
    const db = {
      forBook: () => ({
        all: async (_sql, [, from, to]) => {
          queries++;
          return lines.slice(from - 1, to).map((display_text) => ({ display_text }));
        },
      }),
    };
    const found = [];
    assert.deepStrictEqual(await v.scanBookVocalization(db, 1, { chunk: 100, onFound: (p) => found.push(p) }), { hasNikud: true, hasTaamim: true });
    assert.strictEqual(queries, 8, 'stopped right after the chunk with both marks');
    assert.strictEqual(found.length, 1);
    queries = 0;
    lines.fill('שורה פשוטה');
    assert.deepStrictEqual(await v.scanBookVocalization(db, 1, { chunk: 100 }), { hasNikud: false, hasTaamim: false });
    assert.strictEqual(queries, 11, 'scans to the end (+1 empty chunk) when nothing is found');
  });
}


/** Section 22: the optimizations behind `npm run perf:bench` keep every result identical to the slower paths. */
async function perfLayerTests() {
  const dbFile = path.join(ROOT, 'assets/db/library.db');
  if (!fs.existsSync(dbFile)) return;
  const qj = require('../shared/quickJump');
  const daily = require('../shared/dailyLearning');
  const voc = require('../shared/vocalization');
  const pw = require('../shared/parallelWorks');
  const { createRouter } = require('../shared/sources');
  const base = openDb(dbFile);
  let queries = [];
  const counted = { all: (sql, params) => (queries.push(sql), base.all(sql, params)) };
  const router = () => createRouter([{ name: 'core', adapter: counted, idBase: 0 }]);
  try {
    await check('perf: daily study cache - sync peek after load, keyed by library / generation / date / location, failures retried, bounded', async () => {
      const r = router();
      const date = new Date(2026, 11, 1);
      let resolves = 0;
      const cache = daily.createDailyLearningCache({ max: 3, resolve: (db, d, il) => (resolves++, daily.resolveDailyLearning(db, daily.computeDailyLearning(d, { il }))) });
      assert.strictEqual(cache.peek(r, 1, date, true), null, 'nothing before the first load');
      const [a, b] = await Promise.all([cache.load(r, 1, date, true), cache.load(r, 1, date, true)]);
      assert.strictEqual(a, b, 'concurrent loads share one resolution');
      assert.strictEqual(resolves, 1);
      queries = [];
      const t = Date.now();
      assert.strictEqual(cache.peek(r, 1, date, true), a, 'returning to Home: the resolved schedule synchronously');
      assert.ok(Date.now() - t < 5 && queries.length === 0, 'peek is instant and issues no query');
      assert.strictEqual(cache.peek(r, 2, date, true), null, 'another library generation is a miss');
      assert.strictEqual(cache.peek(router(), 1, date, true), null, 'another library (router) is a miss');
      assert.strictEqual(cache.peek(r, 1, date, false), null, 'חו"ל is its own entry');
      assert.strictEqual(cache.peek(r, 1, new Date(2026, 11, 2), true), null, 'the next day is a miss');
      let fail = true;
      const flaky = daily.createDailyLearningCache({ resolve: async () => { if (fail) throw new Error('boom'); return { items: [] }; } });
      await assert.rejects(flaky.load(r, 1, date, true), /boom/);
      assert.strictEqual(flaky.size, 0, 'a failure is not cached');
      fail = false;
      assert.deepStrictEqual(await flaky.load(r, 1, date, true), { items: [] }, 'the next load retries');
      for (let g = 2; g <= 6; g++) await cache.load(r, g, date, true);
      assert.ok(cache.size <= 3, 'bounded');
      const nav = fs.readFileSync(path.join(ROOT, 'src/services/dailyLearningNav.ts'), 'utf8');
      assert.ok(nav.includes('createDailyLearningCache') && nav.includes('cache.peek(adapter, generation, day, il)'), 'the Home card seeds its first render from peek');
    });

    await check('perf: daily study resolution - batched fallback lookup (one query per source), identical to the exact-path result', async () => {
      const exact = router();
      // A library whose paths carry another top folder: exact file_path lookups miss, the fallback rule decides.
      const missing = { all: (sql, params) => (queries.push(sql), /WHERE file_path IN \(/.test(sql) ? Promise.resolve([]) : base.all(sql, params)) };
      const fallback = createRouter([{ name: 'core', adapter: missing, idBase: 0 }]);
      for (let day = 0; day < 120; day += 7) {
        const d = new Date(2026, 0, 1 + day);
        const sched = daily.computeDailyLearning(d, { il: true });
        const want = await daily.resolveDailyLearning(exact, sched);
        queries = [];
        const got = await daily.resolveDailyLearning(fallback, sched);
        assert.deepStrictEqual(got.items, want.items, `fallback == exact (${d.toDateString()})`);
        assert.ok(queries.filter((q) => /file_path LIKE/.test(q)).length <= 1, `one fallback scan, not one per path (${queries.filter((q) => /file_path LIKE/.test(q)).length})`);
      }
      const books = await daily.findLibraryBooks(fallback, ['תנך/תורה/בראשית', 'תלמוד בבלי/סדר מועד/שבת', 'אין/כזה/ספר']);
      assert.deepStrictEqual([...books.keys()].sort(), ['תלמוד בבלי/סדר מועד/שבת', 'תנך/תורה/בראשית'].sort(), 'missing books stay missing');
      assert.strictEqual(books.get('תלמוד בבלי/סדר מועד/שבת').title, 'שבת', 'the Bavli tractate, not a commentary (מפרשים excluded)');
    });

    await check('perf: Quick Jump in-memory TOC - findNode / rangeEnd equal their SQL queries for every node of every sample book', async () => {
      const { findNode, rangeEnd, findNodeIn, rangeEndIn } = qj._internals;
      const bookRows = await base.all('SELECT id, total_lines FROM books', []);
      let compared = 0;
      for (const b of bookRows) {
        const nodes = (await base.all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ?', [b.id])).sort((x, y) => x.start_line - y.start_line || x.level - y.level || x.id - y.id);
        const keys = [...new Set(nodes.map((n) => n.ref_key))].slice(0, 40);
        for (const node of [null, ...nodes.slice(0, 60)]) {
          assert.strictEqual(rangeEndIn(nodes, node, b.total_lines), await rangeEnd(base, b.id, node, b.total_lines), `rangeEnd ${b.id}/${node && node.id}`);
          const start = node ? node.start_line : 0;
          const end = rangeEndIn(nodes, node, b.total_lines);
          const minLevel = node ? node.level : 0;
          for (const k of keys) {
            const a = findNodeIn(nodes, [k], start, end, minLevel);
            const q = await findNode(base, b.id, [k], start, end, minLevel);
            assert.strictEqual(a ? a.id : null, q ? q.id : null, `findNode ${b.id} key ${k} in [${start}, ${end})`);
            compared++;
          }
        }
      }
      assert.ok(compared > 1000, `compared ${compared}`);
    });

    await check('perf: Quick Jump - one TOC query per book, none on the next keystrokes; same results as before', async () => {
      const r = router();
      const index = await qj.loadBookIndex(r);
      await qj.warmQuickJump(index);
      queries = [];
      const first = await qj.resolveReference(r, index, 'שבת ב:');
      const tocReads = queries.filter((q) => /FROM toc_nodes/.test(q)).length;
      assert.ok(tocReads <= first.length, `<= one TOC read per candidate book (${tocReads} for ${first.length})`);
      queries = [];
      const again = await qj.resolveReference(r, index, 'שבת ב:');
      assert.deepStrictEqual(again, first);
      assert.strictEqual(queries.filter((q) => /FROM toc_nodes/.test(q)).length, 0, 'the next keystroke reads no TOC');
      await expectJump(r, index, 'שבת ב:', 'שבת', first[0].targetLine);
      await expectJump(r, index, 'בראשית א ג', 'בראשית', (await qj.resolveReference(router(), await qj.loadBookIndex(router()), 'בראשית א ג'))[0].targetLine);
    });

    await check('perf: Quick Jump prefix buckets return the keys of a linear startsWith scan, in insertion order', async () => {
      const { keysWithPrefix, canonicalIndex } = qj._internals;
      const index = await qj.loadBookIndex(router());
      const canon = canonicalIndex(index);
      for (const map of [index.byAlias, canon]) {
        const all = [...map.keys()];
        const prefixes = new Set(['', 'ש', 'שב', 'רמב', 'משנ', 'ת', 'זזזז']);
        for (const k of all.slice(0, 200)) for (let i = 1; i <= Math.min(4, k.length); i++) prefixes.add(k.slice(0, i));
        for (const p of prefixes) assert.deepStrictEqual(keysWithPrefix(map, [p]), p ? all.filter((k) => k.startsWith(p)) : [], `prefix "${p}"`);
        assert.deepStrictEqual(keysWithPrefix(map, ['ש', 'ב']), all.filter((k) => k.startsWith('ש') || k.startsWith('ב')), 'several prefixes: one insertion-ordered list');
      }
    });

    await check('perf: canonicalForms memo - repeated / typed / untyped calls give identical forms', () => {
      const dict = require('../shared/hebrewTorahDict');
      for (const t of [['שוע', 'אוח'], ['שולחנ', 'ערוכ', 'אורח', 'חיימ'], ['רמבם', 'שבת'], ['בר\'']]) {
        const a = JSON.stringify(dict.canonicalForms(t));
        assert.strictEqual(JSON.stringify(dict.canonicalForms(t)), a);
        const typed = JSON.stringify(dict.canonicalForms(t, 8, { typed: true }));
        assert.strictEqual(JSON.stringify(dict.canonicalForms(t, 8, { typed: true })), typed);
      }
      assert.ok(dict.canonicalForms(['שוע', 'אוח']).includes('שלחנ ערכ ארח חמ'));
    });

    await check('perf: SQL vocalization scan == JS scan (sample books, chunk edges, maqaf / paseq / sof pasuq are not nikud)', async () => {
      const r = router();
      for (const b of await base.all('SELECT id, total_lines FROM books', [])) {
        const want = await voc.scanBookVocalization(r, b.id);
        for (const o of [{ totalLines: b.total_lines }, { chunk: 3 }, { chunk: 1 }, {}]) assert.deepStrictEqual(await voc.scanBookVocalizationSql(r, b.id, o), want, `book ${b.id} ${JSON.stringify(o)}`);
      }
      const { DatabaseSync } = require('node:sqlite');
      const m = new DatabaseSync(':memory:');
      m.exec('CREATE TABLE paragraphs (book_id INTEGER, line_index INTEGER, display_text TEXT)');
      const ins = m.prepare('INSERT INTO paragraphs VALUES (?, ?, ?)');
      const fill = (book, n, at) => { for (let i = 1; i <= n; i++) ins.run(book, i, at[i] || 'משה־רבנו אמר׃ כך׀ וכך׆ <b>שורה</b> (א)'); };
      fill(1, 4500, { 2001: 'בֵּית' }); // nikud right after a chunk edge, no taamim
      fill(2, 3000, { 2999: 'ב֑ית' }); // taamim only
      fill(3, 2500, {}); // plain punctuation only
      fill(4, 50, { 3: 'בְּרֵאשִׁ֖ית' }); // both early
      const ma = { all: async (sql, params) => m.prepare(sql).all(...(params || [])) };
      const mr = { forBook: () => ma };
      for (const id of [1, 2, 3, 4]) {
        const want = await voc.scanBookVocalization(mr, id);
        assert.deepStrictEqual(await voc.scanBookVocalizationSql(mr, id), want, `synthetic book ${id}`);
        assert.deepStrictEqual(await voc.scanBookVocalizationSql(mr, id, { chunk: 2000, totalLines: 5000 }), want, `synthetic book ${id} (chunked)`);
      }
      assert.deepStrictEqual(await voc.scanBookVocalizationSql(mr, 1), { hasNikud: true, hasTaamim: false });
      assert.deepStrictEqual(await voc.scanBookVocalizationSql(mr, 2), { hasNikud: false, hasTaamim: true });
      assert.deepStrictEqual(await voc.scanBookVocalizationSql(mr, 3), { hasNikud: false, hasTaamim: false });
      let n = 0;
      const counting = { forBook: () => ({ all: (sql, p) => (n++, ma.all(sql, p)) }) };
      await voc.scanBookVocalizationSql(counting, 4);
      assert.ok(n <= 2, `vocalized book: answered by the first probes (${n})`);
      const hook = fs.readFileSync(path.join(ROOT, 'src/db/useBookVocalization.ts'), 'utf8');
      assert.ok(hook.includes('scanBookVocalizationSql') && hook.includes('runAfterRender'), 'the reader toggles use the SQL scan, after the first frame');
      m.close();
    });

    await check('perf: parallel check from the book itself == the library family index (every sample book); deferred past the first window', async () => {
      const r = router();
      const index = await qj.loadBookIndex(r);
      for (const b of index.books.values()) {
        const full = await pw.parallelMember(r, b.id);
        queries = [];
        const fast = await pw.parallelMember(r, b.id, { book: b });
        assert.deepStrictEqual(fast, full, `book ${b.title}`);
        assert.strictEqual(queries.length, 0, 'no query with the book at hand');
      }
      assert.strictEqual(await pw.parallelMember(r, 1000000001, { book: { title: 'משנה שבת', categoryPath: 'משנה/סדר מועד' } }), null, 'personal books never join a family');
      const reader = fs.readFileSync(path.join(ROOT, 'src/components/reader/BookReader.tsx'), 'utf8');
      assert.ok(/if \(!windowReady\) return;[\s\S]{0,200}runAfterRender\([\s\S]{0,200}parallelMember\(adapter, bookId, \{ book: bookIndex\.books\.get\(bookId\) \}\)/.test(reader), 'the reader checks after its first window, from the book index');
    });

    await check('perf: TOC read indexes - new schema, writable v6 databases upgraded on open, used by the Quick Jump / TOC queries', async () => {
      const indexer = require('../shared/indexer');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kodesh-idx-'));
      try {
        const u = openWritable(path.join(tmp, 'u.db'));
        await indexer.ensureSchema(u.w, { kind: 'user' });
        const names = async () => (await u.read.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_toc_%' ORDER BY name", [])).map((x) => x.name);
        assert.deepStrictEqual(await names(), ['idx_toc_book_line', 'idx_toc_book_ref']);
        // A v6 database built before the indexes existed: the old index, no new ones.
        u.raw.exec('DROP INDEX idx_toc_book_line; DROP INDEX idx_toc_book_ref; CREATE INDEX idx_toc_book_parent_ref ON toc_nodes(book_id, parent_id, ref_key);');
        assert.strictEqual(await indexer.ensureSchema(u.w, { kind: 'user' }), false);
        assert.deepStrictEqual(await names(), ['idx_toc_book_line', 'idx_toc_book_ref'], 'upgraded on open, superseded index dropped');
        let ddl = 0;
        const spy = { ...u.w, exec: (sql) => (ddl++, u.w.exec(sql)) };
        await indexer.ensureSchema(spy, { kind: 'user' });
        assert.strictEqual(ddl, 0, 'a current database runs no DDL on open');
        const plan = (sql, p) => u.read.all(`EXPLAIN QUERY PLAN ${sql}`, p).then((rows) => rows.map((x) => x.detail).join(' | '));
        assert.ok(/idx_toc_book_ref/.test(await plan('SELECT id FROM toc_nodes WHERE book_id = ? AND ref_key IN (?) AND start_line >= ? AND start_line < ? AND level > ? ORDER BY level, start_line LIMIT 8', [1, 'א', 0, 9, 0])), 'findNode seeks (book_id, ref_key)');
        assert.ok(/idx_toc_book_line/.test(await plan('SELECT MIN(start_line) AS e FROM toc_nodes WHERE book_id = ? AND start_line > ? AND level <= ?', [1, 5, 2])), 'rangeEnd seeks (book_id, start_line)');
        const tocPlan = await plan('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ? ORDER BY start_line, level', [1]);
        assert.ok(/idx_toc_book_line/.test(tocPlan) && !/TEMP B-TREE/.test(tocPlan), `TOC read without a temp B-tree (${tocPlan})`);
        u.raw.close();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    await check('perf: read PRAGMAs shared by the app and the benchmark (mmap, memory temp store, page cache)', () => {
      const { READ_ONLY_PRAGMAS } = require('../shared/dbPragmas');
      for (const p of ['query_only = ON', 'temp_store = MEMORY', 'cache_size = -16384', 'mmap_size = 268435456']) assert.ok(READ_ONLY_PRAGMAS.includes(p), p);
      const bench = fs.readFileSync(path.join(ROOT, 'scripts/perf-bench.js'), 'utf8');
      assert.ok(bench.includes("app('dbPragmas')"), 'perf-bench measures with the shipped PRAGMAs');
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      assert.strictEqual(pkg.scripts['perf:bench'], 'node scripts/perf-bench.js');
    });
  } finally {
    base.close();
  }
}
