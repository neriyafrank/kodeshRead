/**
 * Deterministic synthetic TWO-STAGE commentary fixture for scripts/perf-commentary.js (git-ignored output in dist/perf/).
 *
 * Models the drawer's worst realistic case on the full library (Phase 1b links populated, core + extended installed):
 *   core_library.db       בראשית (50 chapters x 30 verses) + 8 verse-level core commentators (3 with chapter intros =
 *                         parent rows next to finer verse rows), their ref_links, the line-exact `links` of every
 *                         commentator on בראשית (canonical orientation: base book first, so they live with the base),
 *                         plus ~1.5M unrelated filler link rows (index depth of a real links table)
 *   extended_library.db   60 verse-level commentators (each on a deterministic ~60% of the verses) + 20 chapter-level
 *                         ("coarse") commentators, ids >= EXTENDED_ID_BASE, their ref_links (rows live with the
 *                         commentary), ~1M filler link rows
 * Up to ~88 commentators on one verse; ~250k explicit link rows touch בראשית. Also: one commentator with a BOOK-wide
 * intro row (a parent row spanning the whole base book) and one chapter-level commentator whose פרק א block is longer
 * than MAX_BLOCK_LINES (truncation). `scale: 'small'` builds the same shapes in miniature for scripts/selftest.js.
 */
/* global __dirname */
'use strict';

const fs = require('fs');
const path = require('path');

const GENERATOR_VERSION = 2;
/** Full-scale (benchmark) and small (scripts/selftest.js) shapes of the fixture. */
const SCALES = {
  full: { chapters: 50, verses: 30, extVerse: 60, extCoarse: 20, fillerCore: 1500000, fillerExt: 1000000 },
  small: { chapters: 4, verses: 6, extVerse: 10, extCoarse: 4, fillerCore: 3000, fillerExt: 2000 },
};

function load(mod, code) {
  return require(path.join(code || path.resolve(__dirname, '..', '..'), 'shared', mod));
}

/** Small deterministic PRNG (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = 'אמר רבי יוחנן ויאמר אלהים יהי אור ויהי בראשית ברא השמים ואת הארץ והארץ היתה תהו ובהו וחשך על פני תהום ורוח מרחפת המים פירוש כלומר שנאמר וזהו שכתוב לפי פשוטו ומדרשו'.split(' ');
const NIQQUD = ['ְ', 'ִ', 'ַ', 'ָ', 'ּ', 'ֶ', 'ֹ'];

function text(r, n, vocalized) {
  const out = [];
  for (let i = 0; i < n; i++) {
    let w = WORDS[Math.floor(r() * WORDS.length)];
    if (vocalized) w = w.split('').map((ch) => ch + NIQQUD[Math.floor(r() * NIQQUD.length)]).join('');
    out.push(i === 0 ? `<b>${w}</b>` : w);
  }
  return out.join(' ') + '.';
}

const CORE_NAMES = ['רש"י', 'רמב"ן', 'אבן עזרא', 'אונקלוס', 'מצודת דוד', 'ספורנו', 'אור החיים', 'כלי יקר'];

/**
 * Writes the two databases into `dir` (reused when the stamp matches). Returns { core, extended, baseId, info }.
 */
function ensureCommentaryFixture(dir, opts) {
  const { DatabaseSync } = require('node:sqlite');
  const scale = (opts && opts.scale) || 'full';
  const { chapters: CHAPTERS, verses: VERSES, extVerse, extCoarse, fillerCore, fillerExt } = SCALES[scale];
  const indexer = load('indexer', opts && opts.code);
  const { intToHebrew, normalizeHebrew } = load('hebrew', opts && opts.code);
  const coreFile = path.join(dir, 'core_library.db');
  const extFile = path.join(dir, 'extended_library.db');
  const stamp = path.join(dir, 'fixture.version');
  const want = `commentary-gen=${GENERATOR_VERSION}:${scale}`;
  const out = { core: coreFile, extended: extFile, baseId: 1, chapters: CHAPTERS, verses: VERSES };
  if (!(opts && opts.rebuild) && fs.existsSync(coreFile) && fs.existsSync(extFile) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === want) return out;
  fs.mkdirSync(dir, { recursive: true });
  for (const f of [coreFile, extFile]) fs.rmSync(f, { force: true });

  const ddl = indexer.SCHEMA.replace(/CREATE VIRTUAL TABLE paragraphs_fts[\s\S]*?\);/, '') + indexer.REF_LINKS_SCHEMA;
  const open = (file) => {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA foreign_keys = OFF;');
    db.exec(ddl);
    db.exec('BEGIN');
    return {
      db,
      cat: db.prepare('INSERT INTO categories (id, parent_id, name, path) VALUES (?, ?, ?, ?)'),
      book: db.prepare('INSERT INTO books (id, category_id, title, aliases, file_path, total_lines) VALUES (?, ?, ?, ?, ?, ?)'),
      toc: db.prepare('INSERT INTO toc_nodes (book_id, parent_id, level, title, ref_key, start_line) VALUES (?, ?, ?, ?, ?, ?)'),
      par: db.prepare('INSERT INTO paragraphs (book_id, line_index, toc_path, display_text, clean_text, is_heading) VALUES (?, ?, ?, ?, ?, ?)'),
      ref: db.prepare('INSERT INTO ref_links (base_book_id, base_start, base_end, comm_book_id, comm_start, comm_end, ref_key, link_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
      link: db.prepare('INSERT INTO links (book_a_id, line_a, book_b_id, line_b, link_type) VALUES (?, ?, ?, ?, ?)'),
    };
  };
  const core = open(coreFile);
  const ext = open(extFile);
  const EXT = indexer.EXTENDED_ID_BASE;
  core.cat.run(1, null, 'תנך', 'תנך');
  core.cat.run(2, 1, 'תורה', 'תנך/תורה');
  core.cat.run(3, 1, 'מפרשים', 'תנך/מפרשים');
  ext.cat.run(EXT + 1, null, 'תנך', 'תנך');
  ext.cat.run(EXT + 3, EXT + 1, 'מפרשים', 'תנך/מפרשים');
  ext.cat.run(EXT + 4, EXT + 3, 'אחרונים', 'תנך/מפרשים/אחרונים');

  const r = rng(20261201);
  const chap = (c) => `פרק ${intToHebrew(c)}`;
  const vers = (v) => `פסוק ${intToHebrew(v)}`;

  // --- the base book -------------------------------------------------------------------------------------------------
  const BASE = 1;
  const verseLine = new Map(); // "c:v" -> line
  const chapterRange = new Map(); // c -> [heading line, last line]
  {
    let line = 0;
    const p = (t, toc, heading) => core.par.run(BASE, ++line, toc, t, normalizeHebrew(t), heading ? 1 : 0);
    p('<h1>בראשית</h1>', 'בראשית', true);
    core.toc.run(BASE, null, 1, 'בראשית', '', 1);
    for (let c = 1; c <= CHAPTERS; c++) {
      p(`<h2>${chap(c)}</h2>`, `בראשית > ${chap(c)}`, true);
      core.toc.run(BASE, null, 2, chap(c), intToHebrew(c), line);
      const head = line;
      for (let v = 1; v <= VERSES; v++) {
        p(`(${intToHebrew(v)}) ${text(r, 14, true)}`, `בראשית > ${chap(c)}`, false);
        verseLine.set(`${c}:${v}`, line);
      }
      chapterRange.set(c, [head, line]);
    }
    core.book.run(BASE, 2, 'בראשית', 'בראשית', 'תנך/תורה/בראשית.txt', line);
  }

  let linkRows = 0;
  let refRows = 0;
  const baseTotal = chapterRange.get(CHAPTERS)[1];
  /** A verse-level commentator: [book intro], per chapter [intro], per verse (when it comments) heading + 2 dibburim. */
  const verseCommentator = (h, id, catId, title, { intros, density, bookIntro }) => {
    let line = 0;
    const p = (t, toc, heading) => h.par.run(id, ++line, toc, t, normalizeHebrew(t), heading ? 1 : 0);
    p(`<h1>${title}</h1>`, title, true);
    h.toc.run(id, null, 1, title, '', 1);
    if (bookIntro) {
      p(text(r, 40, false), title, false);
      h.ref.run(BASE, 1, baseTotal, id, 1, line, '', 'commentary'); // a parent row over the whole base book
      refRows++;
    }
    for (let c = 1; c <= CHAPTERS; c++) {
      p(`<h2>${chap(c)}</h2>`, `${title} > ${chap(c)}`, true);
      h.toc.run(id, null, 2, chap(c), intToHebrew(c), line);
      const chHead = line;
      if (intros) {
        p(text(r, 30, false), `${title} > ${chap(c)}`, false);
        const [bs, be] = chapterRange.get(c);
        h.ref.run(BASE, bs, be, id, chHead, line, chap(c), 'commentary');
        refRows++;
      }
      for (let v = 1; v <= VERSES; v++) {
        if (r() > density) continue;
        p(`<h3>${vers(v)}</h3>`, `${title} > ${chap(c)} > ${vers(v)}`, true);
        h.toc.run(id, null, 3, vers(v), intToHebrew(v), line);
        const vHead = line;
        const bl = verseLine.get(`${c}:${v}`);
        for (let d = 0; d < 2; d++) {
          p(text(r, 22 + Math.floor(r() * 30), false), `${title} > ${chap(c)} > ${vers(v)}`, false);
          // Phase 1b: canonical orientation (base book first), stored with the base book (core).
          core.link.run(BASE, bl, id, line, 'commentary');
          linkRows++;
        }
        h.ref.run(BASE, bl, bl, id, vHead, line, `${chap(c)}|${vers(v)}`, 'commentary');
        refRows++;
      }
    }
    h.book.run(id, catId, title, title, `תנך/מפרשים/${title}.txt`, line);
  };
  /** A chapter-level ("coarse") commentator: per chapter heading + 8 paragraphs (`long`: 450 in פרק א); a few exact links. */
  const chapterCommentator = (h, id, catId, title, long) => {
    let line = 0;
    const p = (t, toc, heading) => h.par.run(id, ++line, toc, t, normalizeHebrew(t), heading ? 1 : 0);
    p(`<h1>${title}</h1>`, title, true);
    h.toc.run(id, null, 1, title, '', 1);
    for (let c = 1; c <= CHAPTERS; c++) {
      p(`<h2>${chap(c)}</h2>`, `${title} > ${chap(c)}`, true);
      h.toc.run(id, null, 2, chap(c), intToHebrew(c), line);
      const chHead = line;
      for (let k = 0; k < (long && c === 1 ? 450 : 8); k++) {
        p(text(r, 40, false), `${title} > ${chap(c)}`, false);
        if (r() < 0.3) {
          core.link.run(BASE, verseLine.get(`${c}:${1 + Math.floor(r() * VERSES)}`), id, line, 'commentary');
          linkRows++;
        }
      }
      const [bs, be] = chapterRange.get(c);
      h.ref.run(BASE, bs, be, id, chHead, line, chap(c), 'commentary');
      refRows++;
    }
    h.book.run(id, catId, title, title, `תנך/מפרשים/${title}.txt`, line);
  };

  CORE_NAMES.forEach((n, i) => verseCommentator(core, 2 + i, 3, `${n} על בראשית`, { intros: i % 3 === 1, density: 1, bookIntro: i === 6 }));
  for (let i = 0; i < extVerse; i++) verseCommentator(ext, EXT + 10 + i, EXT + 4, `מפרש ${intToHebrew(i + 1)} על בראשית`, { intros: i % 7 === 0, density: 0.6 });
  for (let i = 0; i < extCoarse; i++) chapterCommentator(ext, EXT + 100 + i, EXT + 4, `ביאור ${intToHebrew(i + 1)} על בראשית`, i === 0);

  // --- filler links (a realistic links index depth) -------------------------------------------------------------------
  const filler = (h, n, base) => {
    for (let i = 0; i < n; i++) {
      const a = base + Math.floor(r() * 3000);
      h.link.run(a, 1 + Math.floor(r() * 5000), a + 1 + Math.floor(r() * 3000), 1 + Math.floor(r() * 5000), r() < 0.8 ? 'commentary' : 'targum');
    }
  };
  filler(core, fillerCore, 1000);
  filler(ext, fillerExt, EXT + 1000);

  for (const h of [core, ext]) {
    h.db.exec('COMMIT');
    h.db.exec('ANALYZE');
    h.db.close();
  }
  fs.writeFileSync(stamp, want);
  out.info = { linkRows, refRows };
  return out;
}

module.exports = { ensureCommentaryFixture, GENERATOR_VERSION, SCALES };
