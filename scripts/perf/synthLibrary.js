/**
 * Deterministic synthetic full-scale library for `npm run perf:bench` (scripts/perf-bench.js).
 *
 * The sample library (raw_library/sample, 17 books) is far too small to show where the app spends time on a real
 * 7,000+ book Otzaria library. This generator writes one `.txt` book for EVERY book path of the real library map
 * (otzaria_index_only.txt, 7,674 books) with the structure of its corpus, so the library tree, pairing, Quick Jump
 * aliases, daily-study resolution and the reader all run against realistic row counts:
 *
 *   תלמוד בבלי (base)      h2 "דף N." / "דף N:" (2..MAX_DAF), body paragraphs per amud
 *   Bavli commentaries     h2 per amud + h3 "שורה N" sub-headings
 *   משנה (base)            h2 "פרק N", "(א) ..." mishnayot
 *   משנה תורה              h2 "פרק N", "(א) ..." halachot
 *   תנך (base)             h2 "פרק N", "(א) ..." vocalized verses
 *   LARGE_BOOK              ~73,000 lines (h2 סימן + h3 סעיף): the "very large book" of the reader benchmark
 *   anything else          a few h2 "סימן N" sections
 *
 * The real sample books are copied over their synthetic counterparts (same relative paths), so the regression
 * fixtures (שבת, בראשית, רש"י ...) keep their real text. Content is generated from a seeded PRNG: the same
 * GENERATOR_VERSION always produces byte-identical files, so before / after benchmark runs see the same database.
 */
/* global Buffer */
'use strict';

const fs = require('fs');
const path = require('path');
const { intToHebrewNumeral } = require('../../shared/hebrewTorahDict');

const GENERATOR_VERSION = 2;
const MAX_DAF = 120;
const LARGE_BOOK = 'הלכה/אחרונים/כף החיים';

const WORDS = (
  'אמר רבי יוחנן משום רבי שמעון בן יוחי מאי דכתיב והיה כי יבא אליך שאלו תלמידיו את רבן גמליאל ' +
  'הלכה כדברי האומר מותר אסור חייב פטור טמא טהור כשר פסול שבת ברכות תפילה קריאת שמע מצוה עשה ' +
  'לא תעשה דבר אחר תנו רבנן איבעיא להו תא שמע מתני גמרא ואם תאמר יש לומר כדאמרינן לעיל והא ' +
  'דתניא ועוד קשה ונראה לי דהכא במאי עסקינן כגון שעשה כן בשוגג ובמזיד הביא ראיה מן הכתוב'
).split(' ');
const VOWELS = ['ְ', 'ִ', 'ֵ', 'ֶ', 'ַ', 'ָ', 'ֹ', 'ֻ', 'ּ'];
const TAAMIM = ['֑', '֖', '֣', '֥', '֔'];

function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

function sentence(rand, n, vocalized) {
  const out = [];
  for (let i = 0; i < n; i++) {
    let w = WORDS[Math.floor(rand() * WORDS.length)];
    if (vocalized) {
      w = [...w].map((ch) => ch + VOWELS[Math.floor(rand() * VOWELS.length)]).join('');
      if (rand() < 0.4) w += TAAMIM[Math.floor(rand() * TAAMIM.length)];
    }
    out.push(w);
  }
  return out.join(' ') + '.';
}

const heb = (n) => intToHebrewNumeral(n);

/** Book text for one library path (without ".txt"). */
function bookText(rel) {
  const rand = prng(hashString(rel));
  const parts = rel.split('/');
  const title = parts[parts.length - 1];
  const top = parts[0];
  const isComm = parts.includes('מפרשים') || / על /.test(title);
  const lines = [`<h1>${title}</h1>`];
  const para = (words, voc) => lines.push(sentence(rand, words, voc));
  if (rel === LARGE_BOOK) {
    for (let s = 1; s <= 999; s++) {
      lines.push(`<h2>סימן ${heb(s)}</h2>`);
      for (let k = 1; k <= 12; k++) {
        lines.push(`<h3>סעיף ${heb(k)}</h3>`);
        for (let j = 0; j < 5; j++) para(18);
      }
    }
  } else if (top === 'תלמוד בבלי') {
    for (let d = 2; d <= MAX_DAF; d++) {
      for (const amud of ['.', ':']) {
        lines.push(`<h2>דף ${heb(d)}${amud}</h2>`);
        if (isComm) {
          for (let r = 1; r <= 3; r++) {
            lines.push(`<h3>שורה ${heb(r * 2 - 1)}</h3>`);
            para(14);
          }
        } else for (let j = 0; j < 8; j++) para(24);
      }
    }
  } else if (top === 'משנה' && !isComm) {
    for (let p = 1; p <= 10; p++) {
      lines.push(`<h2>פרק ${heb(p)}</h2>`);
      for (let m = 1; m <= 8; m++) lines.push(`(${heb(m)}) ${sentence(rand, 30)}`);
    }
  } else if (parts[1] === 'משנה תורה' && !isComm) {
    for (let p = 1; p <= 25; p++) {
      lines.push(`<h2>פרק ${heb(p)}</h2>`);
      for (let h = 1; h <= 15; h++) lines.push(`(${heb(h)}) ${sentence(rand, 26)}`);
    }
  } else if (top === 'תנך' && !isComm) {
    for (let c = 1; c <= 40; c++) {
      lines.push(`<h2>פרק ${heb(c)}</h2>`);
      for (let v = 1; v <= 25; v++) lines.push(`(${heb(v)}) ${sentence(rand, 12, true)}`);
    }
  } else if (top === 'תנך') {
    for (let c = 1; c <= 40; c++) {
      lines.push(`<h2>פרק ${heb(c)}</h2>`);
      for (let j = 0; j < 4; j++) para(20);
    }
  } else {
    for (let s = 1; s <= 8; s++) {
      lines.push(`<h2>סימן ${heb(s)}</h2>`);
      for (let j = 0; j < 4; j++) para(22);
    }
  }
  return lines.join('\n') + '\n';
}

/** Book paths of the real library map (relative, no ".txt"). */
function libraryPaths(root) {
  const text = fs.readFileSync(path.join(root, 'otzaria_index_only.txt'), 'utf8');
  return text
    .split(/\r?\n/)
    .filter((l) => l.endsWith('.txt'))
    .map((l) => l.replace(/^\.\//, '').replace(/\.txt$/, ''));
}

function copyDir(from, to) {
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) {
      fs.mkdirSync(b, { recursive: true });
      copyDir(a, b);
    } else fs.copyFileSync(a, b);
  }
}

/** Writes the synthetic library folder `dir` (replacing it). Returns { books, bytes }. */
function writeSyntheticLibrary(root, dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  let books = 0;
  let bytes = 0;
  for (const rel of libraryPaths(root)) {
    const file = path.join(dir, rel + '.txt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = bookText(rel);
    fs.writeFileSync(file, text);
    books++;
    bytes += Buffer.byteLength(text);
  }
  copyDir(path.join(root, 'raw_library', 'sample'), dir);
  return { books, bytes };
}

module.exports = { GENERATOR_VERSION, LARGE_BOOK, MAX_DAF, writeSyntheticLibrary, bookText, libraryPaths };
