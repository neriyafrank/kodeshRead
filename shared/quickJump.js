/**
 * Quick Source Reference Jump ("קפיצה מהירה למקור") resolver.
 *
 * Shared between the app (expo-sqlite) and the Node self-test (node:sqlite) via
 * a minimal async adapter: { all(sql, params) => Promise<row[]> }.
 *
 *   "שוע אוח כה ה"   -> Shulchan Aruch OC, siman כה, seif ה
 *   "רמבם שבת א א"   -> Rambam Hilchot Shabbat, perek א, halacha א
 *   "ברכות ב."  / "ברכות ב א" / "ברכות ב"  -> daf ב amud א
 *   "בראשית א ג"    -> Genesis chapter א, verse marker "(ג)" inside the chapter
 *
 * Abbreviation-aware (shared/hebrewTorahDict.js): book names may be typed as
 * abbreviations or in another spelling ("שו\"ע או\"ח", "ב\"ק", "רמב\"ם הל' שבת",
 * "בר'", "שלחן ערוך"), and locations may carry structural words / abbreviations
 * ("סי' שכח", "סעיף ד", "פ\"א", "דף ב ע\"ב", "דף יג עמוד ב") or digits ("328").
 *
 * Torah parshiot (shared/torahParshiot.js): "וישלח", "פרשת וישלח שני", "וישלח ב" / "וישלח 2",
 * "תצוה עלייה חמישית", "בראשית מפטיר" open that parsha / aliyah's verse in the Chumash book
 * (spelling variants: תצוה / תצווה, פינחס / פנחס, שלח לך, אחרי, כי תבא ...). The five book names
 * stay book references ("בראשית א", "בראשית לב יד"); see parseParshaQuery for the rules.
 */
'use strict';

const { normalizeHebrew, stripHtml, decodeEntities } = require('./hebrew');
const { sourcesOf, adapterForBook } = require('./sources');
const { introSeifMarker } = require('./seifIntro');
const dict = require('./hebrewTorahDict');
const tocCols = require('./tocColumns');
const torah = require('./torahParshiot');
const halacha = require('./halachaTopics');
const tosefta = require('./toseftaEditions');
const undividedSiman = require('./undividedSiman');

const MAX_BOOK_CANDIDATES = 5;

/**
 * Load every book's title + aliases once and index them in memory.
 * `db` may be a router: the books of every library database are indexed together
 * (their ids never collide), core books first.
 *
 * `{ lazyAliases: true }` (the app's cold start): only the `books` map (id -> title / folder / lines, cheap columns, no
 * alias strings, no normalization) is loaded before the first render. The alias index (`byAlias`, `maxAliasTokens`)
 * is built later by `index.ensureAliases()` (cooperative, idempotent; `resolveReference` awaits it), so a library of
 * thousands of books never blocks the Library screen on ~1MB of alias text.
 */
async function loadBookIndex(db, opts) {
  const lazy = !!(opts && opts.lazyAliases);
  const books = new Map();
  for (const s of sourcesOf(db)) {
    const rows = await s.adapter.all(
      `SELECT b.id, b.title, b.total_lines, c.path AS category_path
       FROM books b LEFT JOIN categories c ON c.id = b.category_id ORDER BY b.id`,
      [],
    );
    for (const r of rows) {
      books.set(r.id, { id: r.id, title: r.title, categoryPath: r.category_path || '', totalLines: r.total_lines });
    }
  }
  const index = { byAlias: new Map(), books, maxAliasTokens: 1, aliasesReady: false, ensureAliases: null };
  let building = null;
  index.ensureAliases = (pause) => {
    if (index.aliasesReady) return Promise.resolve();
    if (!building) {
      building = buildAliasIndex(db, index, pause).then(
        () => {
          index.aliasesReady = true;
        },
        (e) => {
          building = null; // retry on the next call
          throw e;
        },
      );
    }
    return building;
  };
  if (!lazy) await index.ensureAliases();
  return index;
}

/** Fills index.byAlias / maxAliasTokens from the aliases column; yields (`pause`) every few hundred books when given. */
async function buildAliasIndex(db, index, pause) {
  const byAlias = new Map();
  let n = 0;
  let since = Date.now();
  let maxAliasTokens = 1;
  for (const s of sourcesOf(db)) {
    const rows = await s.adapter.all('SELECT id, title, aliases FROM books ORDER BY id', []);
    since = Date.now();
    for (const r of rows) {
      const book = index.books.get(r.id);
      if (!book) continue; // removed since the index was loaded
      const titleKey = normalizeHebrew(r.title, { keepPunctuation: false });
      const aliases = String(r.aliases).split('|').filter(Boolean);
      if (!aliases.includes(titleKey)) aliases.unshift(titleKey);
      for (const a of aliases) {
        let list = byAlias.get(a);
        if (!list) {
          list = [];
          byAlias.set(a, list);
          const words = a.split(' ').length;
          if (words > maxAliasTokens) maxAliasTokens = words;
        }
        list.push({ book, exactTitle: a === titleKey });
      }
      // Yields every few hundred books, and sooner when a slice runs long (a slow phone): taps stay answered.
      if (pause && (++n % 500 === 0 || Date.now() - since >= WARM_BUDGET_MS)) {
        await pause();
        since = Date.now();
      }
    }
  }
  index.byAlias = byAlias;
  index.maxAliasTokens = maxAliasTokens;
}

function tokenize(input) {
  return normalizeHebrew(input, { keepAmud: true, keepPunctuation: false }).split(' ').filter(Boolean);
}

/** Leading words users often type that are not part of a book's stored name. */
const OPTIONAL_LEADING = new Set(['מסכת', 'מס', 'ספר', 'מסכתא']);

/** A location number: a Hebrew numeral or digits, with an optional amud mark ("כה", "25", "ב."). */
const isNumberToken = (t) => /^\d+[.:]?$/.test(t) || dict.isHebrewNumeral(String(t).replace(/[.:]$/, ''));
const DASH_RE = /[-\u2010-\u2015\u05BE]/;

/**
 * Raw-aware tokens: [{ tok, raw }] (raw keeps gershayim / geresh, e.g. "פ\"א", "סי'").
 * A range of numbers ("כה-כז", "כה – כז", "1-3": daily-study chapters, a span of halachot) keeps only its START: the end
 * is not a sub-location (it used to be read as "halacha כז" of chapter כה and left the reference unmatched).
 */
function rawTokens(input) {
  const out = [];
  let rangeOpen = false; // a dash on its own followed a number: the next number is the range's end
  for (const raw of String(input || '').split(/\s+/)) {
    if (!raw) continue;
    if (!tokenize(raw).length && DASH_RE.test(raw)) {
      rangeOpen = out.length > 0 && isNumberToken(out[out.length - 1].tok);
      continue;
    }
    const parts = raw.split(DASH_RE).filter(Boolean);
    if (parts.length === 2 && DASH_RE.test(raw)) {
      const [a, b] = parts.map((x) => tokenize(x));
      if (a.length === 1 && b.length === 1 && isNumberToken(a[0]) && isNumberToken(b[0])) {
        out.push({ tok: a[0], raw: parts[0], rangeEnd: b[0] });
        rangeOpen = false;
        continue;
      }
    }
    const toks = tokenize(raw);
    if (rangeOpen && toks.length === 1 && isNumberToken(toks[0])) {
      out[out.length - 1].rangeEnd = toks[0];
      rangeOpen = false;
      continue;
    }
    rangeOpen = false;
    if (toks.length === 1) out.push({ tok: toks[0], raw });
    else for (const t of toks) out.push({ tok: t, raw: t });
  }
  // "תוס שבת ב" (as in Bar-Ilan's Responsa Project): a bare leading "תוס" followed by more words is Tosafot. Only here:
  // in the dictionary it would turn "תוס" into a whole-word abbreviation everywhere and break typing "תוספתא".
  if (out.length >= 2 && out[0].tok === 'תוס' && out[0].raw === 'תוס') out[0] = { ...out[0], raw: "תוס'" };
  return out;
}

// --- Abbreviation / spelling-insensitive book keys ---------------------------

const canonCache = new WeakMap();
const canonBuilding = new WeakMap();

/**
 * Adds the canonical keys of one alias. Duplicate books per key are checked linearly while the key has few books (the
 * common case, no allocation) and through a Set (`ids`, only while building) once it has many: the former linear
 * `cur.some(...)` check alone was quadratic for keys shared by hundreds of books.
 */
const LINEAR_DEDUPE = 8;
function addCanonical(m, alias, list, ids) {
  for (const key of dict.canonicalForms(alias.split(' '))) {
    let cur = m.get(key);
    if (!cur) {
      cur = [];
      m.set(key, cur);
    }
    let seen = ids.get(key);
    for (const c of list) {
      if (seen ? seen.has(c.book.id) : cur.some((x) => x.book.id === c.book.id)) continue;
      cur.push({ book: c.book, exactTitle: false });
      if (seen) seen.add(c.book.id);
      else if (cur.length > LINEAR_DEDUPE) {
        seen = new Set(cur.map((x) => x.book.id));
        ids.set(key, seen);
      }
    }
  }
}

/** canonical key -> candidates, built lazily once per book index (see dict.canonicalForms). */
function canonicalIndex(index) {
  let m = canonCache.get(index);
  if (m) return m;
  m = new Map();
  const ids = new Map();
  for (const [alias, list] of index.byAlias) addCanonical(m, alias, list, ids);
  canonCache.set(index, m);
  return m;
}

/**
 * The same index built cooperatively (`await pause()` every few hundred aliases): tens of thousands of aliases expanded
 * through the abbreviation dictionary would otherwise freeze the JS thread on the FIRST Quick Jump keystroke (~0.4 s
 * on desktop V8, seconds on Hermes). Shared while in progress; `resolveReference` awaits it instead of rebuilding.
 */
function canonicalIndexAsync(index, pause) {
  if (canonCache.has(index)) return Promise.resolve(canonCache.get(index));
  let p = canonBuilding.get(index);
  if (!p) {
    p = (async () => {
      const m = new Map();
      const ids = new Map();
      let n = 0;
      let since = Date.now();
      for (const [alias, list] of index.byAlias) {
        addCanonical(m, alias, list, ids);
        if (pause && (++n % 300 === 0 || Date.now() - since >= WARM_BUDGET_MS)) {
          await pause();
          since = Date.now();
        }
      }
      if (!canonCache.has(index)) canonCache.set(index, m);
      return canonCache.get(index);
    })();
    canonBuilding.set(index, p);
    p.then(
      () => canonBuilding.delete(index),
      () => canonBuilding.delete(index),
    );
  }
  return p;
}

/**
 * Candidates for a token sequence: literal title / alias first, then abbreviation-expanded keys.
 * `raws` (as typed) decide whether a truncation may expand ("בר'" -> בראשית, "בר" not yet).
 */
function lookupBook(index, tokens, raws) {
  const literal = index.byAlias.get(tokens.join(' '));
  if (literal) return literal;
  const canon = canonicalIndex(index);
  const out = [];
  const keys = raws ? dict.canonicalForms(raws, 8, { typed: true }) : dict.canonicalForms(tokens);
  for (const key of keys) {
    for (const c of canon.get(key) || []) if (!out.some((x) => x.book.id === c.book.id)) out.push(c);
  }
  return out.length ? out : null;
}

// --- Location parsing ---------------------------------------------------------

/** Structural words dropped from a location (normalized): "סימן", "סי'", "סעיף", "פרק", "דף", "עמוד"... */
const STRUCTURE_WORDS = new Set(
  ['סימן', 'סימנים', 'סי', 'סימ', 'סעיף', 'סעיפים', 'סע', 'סעי', 'סק', 'פרק', 'פרקים', 'פר', 'הלכה', 'הלכות', 'הל', 'הלכ',
    'דף', 'דפים', 'עמוד', 'עמ', 'פסוק', 'פסוקים', 'פס', 'משנה', 'מש', 'אות', 'שער', 'מאמר', 'פרשת', 'פרשה', 'תשובה', 'תשו', 'שאלה']
    .map((w) => normalizeHebrew(w, { keepPunctuation: false })),
);
/** Single letters that are structural only when written with a geresh: "פ'" (פרק), "ס'" (סימן), "ד'" is 4. */
const STRUCTURE_LETTERS = new Set(['פ', 'ס']);
/** First letters of combined "structure + number" tokens: פ"א = פרק א, ה"ב = הלכה ב, ס"ק ד... */
const COMBINED_LEADS = new Set(['פ', 'ה', 'ס', 'מ']);

/**
 * Location tokens of a reference (everything after the book name):
 *   [{ key, alt? }]  key: normalized ref token ("שכח", "ב.", "עב"); alt: fallback key when a
 *   combined abbreviation is ambiguous ("פ\"א" -> key "פא" (81) with alt "א" (פרק א)).
 */
function parseLocation(words) {
  const out = [];
  for (const w of words) {
    const tok = w.tok;
    const marked = dict.hasAbbrevMark(w.raw);
    // A structure word ("הל'" = הלכות, "פר'" = פרק) is dropped, unless it is written as a combined structure + number
    // abbreviation: ה"ל = הלכה ל (30), ס"ע = סימן ע (it used to vanish: "פ"א ה"ל" landed on the chapter, marked complete).
    if (STRUCTURE_WORDS.has(tok.replace(/[.:]$/, '')) && !/[.:]$/.test(tok) && !combinedNumber(w)) continue;
    if (tok.length === 1 && STRUCTURE_LETTERS.has(tok) && /['׳]$/.test(w.raw)) continue;
    const digits = /^(\d+)([.:]?)$/.exec(tok);
    if (digits) {
      const heb = dict.intToHebrewNumeral(parseInt(digits[1], 10));
      if (heb) {
        out.push({ key: heb + digits[2] });
        continue;
      }
    }
    let alt = null;
    const bare = tok.replace(/[.:]$/, '');
    if (marked && /["״]/.test(w.raw) && bare.length >= 2 && COMBINED_LEADS.has(bare[0]) && dict.isHebrewNumeral(bare.slice(1))) alt = bare.slice(1) + tok.slice(bare.length);
    out.push(alt ? { key: tok, alt } : { key: tok });
  }
  return out;
}

/** ה"ל / ס"ע / פ"ר: a combined structure-letter + number abbreviation (ס"ק = סעיף קטן is a structure word). */
function combinedNumber(w) {
  const bare = w.tok.replace(/[.:]$/, '');
  return /["״]/.test(w.raw) && bare.length >= 2 && bare !== 'סק' && COMBINED_LEADS.has(bare[0]) && dict.isHebrewNumeral(bare.slice(1));
}

/** Human label of a parsed location ("סימן שכח › סעיף ד") from the matched TOC titles. */
function locationLabel(path, marker) {
  const parts = path.slice();
  if (marker) parts.push(`(${marker})`);
  return parts.join(' › ');
}

/** Candidate ref_keys for tokens[i], with how many tokens each consumes. */
function refOptions(tokens, i) {
  const t = tokens[i];
  const next = tokens[i + 1];
  const opts = [{ key: t, consume: 1 }];
  const hasMarker = /[.:]$/.test(t);
  const bare = hasMarker ? t.slice(0, -1) : t;
  if (!hasMarker) {
    if (next === 'א' || next === 'עא') opts.unshift({ key: t + '.', consume: 2 });
    else if (next === 'ב' || next === 'עב') opts.unshift({ key: t + ':', consume: 2 });
    opts.push({ key: t + '.', consume: 1 }); // "ברכות ב" -> daf ב amud א
  } else {
    // "ב." typed but the book uses "דף ב" > "עמוד א" headings.
    opts.push({ key: bare, consume: 1, thenAmud: t.endsWith('.') ? 'א' : 'ב' });
  }
  return opts;
}

// --- in-memory TOC of a book (resolveInBook) -------------------------------------------------------------------------

/** Books up to this many lines get their whole TOC read once (a few hundred to a few thousand nodes). */
const TOC_MEMO_MAX_LINES = 30000;
/** Books kept per library generation (router). */
const TOC_MEMO_BOOKS = 32;
const tocMemo = new WeakMap(); // router / adapter -> Map(bookId -> Promise<nodes[]>) (LRU by insertion order)

/**
 * The TOC nodes of a book sorted by (start_line, level), read with ONE query and kept per library generation (the
 * router object; a new library / import is a new router), or null for very large books (their TOC can hold tens of
 * thousands of nodes: those keep the indexed per-step queries). resolveInBook used to issue rangeEnd + findNode per
 * location token and per spelling option (up to ~6 queries per candidate book, 30 for "שבת ב:", repeated on every
 * keystroke); with the TOC in memory a lookup is one query per book, and none for the next keystrokes.
 */
function memoToc(owner, db, book) {
  if (!owner || typeof owner !== 'object' || !(book.totalLines > 0) || book.totalLines > TOC_MEMO_MAX_LINES) return null;
  let m = tocMemo.get(owner);
  if (!m) {
    m = new Map();
    tocMemo.set(owner, m);
  }
  let p = m.get(book.id);
  if (p) {
    m.delete(book.id);
    m.set(book.id, p);
    return p;
  }
  p = db
    .all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ?', [book.id])
    .then((rows) => rows.slice().sort((a, b) => a.start_line - b.start_line || a.level - b.level || a.id - b.id));
  m.set(book.id, p);
  p.catch(() => {
    if (m.get(book.id) === p) m.delete(book.id);
  });
  while (m.size > TOC_MEMO_BOOKS) m.delete(m.keys().next().value);
  return p;
}

/** rangeEnd over an in-memory TOC (same rule as the SQL: first later node at the same or a shallower level). */
function rangeEndIn(nodes, node, totalLines) {
  if (!node) return totalLines + 1;
  for (const n of nodes) if (n.start_line > node.start_line && n.level <= node.level) return n.start_line;
  return totalLines + 1;
}

/** findNode over an in-memory TOC (same filter, order, LIMIT 8 and key priority as the SQL). */
function findNodeIn(nodes, keys, start, end, minLevel) {
  const want = new Set(keys);
  const rows = nodes
    .filter((n) => want.has(n.ref_key) && n.start_line >= start && n.start_line < end && n.level > minLevel)
    .sort((a, b) => a.level - b.level || a.start_line - b.start_line)
    .slice(0, 8);
  if (!rows.length) return null;
  const lvl = rows[0].level;
  for (const k of keys) {
    const hit = rows.find((r) => r.level === lvl && r.ref_key === k);
    if (hit) return hit;
  }
  return rows[0];
}

async function rangeEnd(db, bookId, node, totalLines) {
  if (!node) return totalLines + 1;
  const r = await db.all(
    'SELECT MIN(start_line) AS e FROM toc_nodes WHERE book_id = ? AND start_line > ? AND level <= ?',
    [bookId, node.start_line, node.level],
  );
  return r[0] && r[0].e != null ? r[0].e : totalLines + 1;
}

/** Shallowest TOC node inside [start, end) whose ref_key is one of keys. */
async function findNode(db, bookId, keys, start, end, minLevel) {
  const ph = keys.map(() => '?').join(',');
  const rows = await db.all(
    `SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes
     WHERE book_id = ? AND ref_key IN (${ph}) AND start_line >= ? AND start_line < ? AND level > ?
     ORDER BY level, start_line LIMIT 8`,
    [bookId, ...keys, start, end, minLevel],
  );
  if (!rows.length) return null;
  // Respect option priority (first key wins) among the shallowest level.
  const lvl = rows[0].level;
  for (const k of keys) {
    const hit = rows.find((r) => r.level === lvl && r.ref_key === k);
    if (hit) return hit;
  }
  return rows[0];
}

/** Inline markers inside a section, e.g. Tanach verses "(ג) ..." within "פרק א". */
async function findInlineMarker(db, bookId, token, start, end) {
  const t = token.replace(/[.:]$/, '');
  const rows = await db.all(
    `SELECT line_index, clean_text FROM paragraphs
     WHERE book_id = ? AND line_index >= ? AND line_index < ? AND is_heading = 0
       AND (clean_text LIKE ? OR clean_text LIKE ? OR (clean_text LIKE '%ובו%' AND clean_text LIKE ?))
     ORDER BY line_index LIMIT 12`,
    [bookId, start, end, `(${t})%`, `[${t}]%`, `%: (${t})%`],
  );
  for (const r of rows) {
    const text = String(r.clean_text || '');
    if (text.startsWith(`(${t})`) || text.startsWith(`[${t}]`)) return r.line_index;
    // Siman summary + seif on one line: "... ובו ח סעיפים: (א) ...".
    const intro = introSeifMarker(text);
    if (intro && intro.key === t) return r.line_index;
  }
  return null;
}

/** A counted plain marker ("ג. ...", "הלכה ג ...") inside [start, end): see tocColumns.plainMarkerLines. */
async function findPlainMarker(db, bookId, token, start, end) {
  const t = token.replace(/[.:]$/, '');
  if (!dict.isHebrewNumeral(t)) return null;
  const rows = await db.all(
    `SELECT line_index, substr(clean_text, 1, 16) AS head FROM paragraphs
     WHERE book_id = ? AND line_index >= ? AND line_index < ? AND is_heading = 0 ORDER BY line_index LIMIT ${tocCols.PLAIN_MARKER_SCAN}`,
    [bookId, start, end],
  );
  const hit = tocCols.plainMarkerLines(rows).find((m) => m.key === t);
  return hit ? hit.line : null;
}

/** A daf heading ("דף ב", Bavli / Yerushalmi with "עמוד א / ב" sub-headings): the only place "ב:" means amud ב. */
function isDafNode(node) {
  return /^דף(\s|$)/.test(String((node && node.title) || '').trim());
}

/** The book is divided into numbered TOC sections (chapters, simanim, dapim): at least two numeral ref_keys. */
async function hasNumberedSections(db, bookId, toc) {
  const rows = toc || (await db.all('SELECT ref_key FROM toc_nodes WHERE book_id = ? LIMIT 200', [bookId]));
  let n = 0;
  for (const r of rows) {
    if (dict.isHebrewNumeral(String(r.ref_key || '').replace(/[.:]$/, '')) && ++n >= 2) return true;
  }
  return false;
}

async function resolveInBook(router, book, locTokens) {
  const db = adapterForBook(router, book.id);
  const tocP = locTokens.length ? memoToc(router, db, book) : null;
  const toc = tocP ? await tocP : null;
  const end_ = (node) => (toc ? rangeEndIn(toc, node, book.totalLines) : rangeEnd(db, book.id, node, book.totalLines));
  const find = (keys, start, end, minLevel) => (toc ? findNodeIn(toc, keys, start, end, minLevel) : findNode(db, book.id, keys, start, end, minLevel));
  const path = [];
  let node = null;
  let targetLine = 1;
  let i = 0;
  let marker = null;
  let toks = locTokens.slice();
  // The Tur is ONE book with the four parts as its top headings: "טור או"ח א" / "טור אורח חיים א" opens the part first.
  const undivided = undividedSiman.isUndividedSimanBook(book.title, book.categoryPath);
  if (undivided && toks.length) {
    const part = undividedSiman.turPartKey(toks.map((t) => t.key));
    const hit = part ? await find(part.refKeys, 0, book.totalLines + 1, 0) : null;
    if (hit) {
      node = hit;
      path.push(hit.title);
      targetLine = hit.start_line;
      i = part.consume;
    }
  }
  while (i < toks.length) {
    const start = node ? node.start_line : 0;
    const end = await end_(node);
    const minLevel = node ? node.level : 0;
    const keys = toks.map((t) => t.key);
    const opts = refOptions(keys, i);
    if (toks[i].alt) {
      const altKeys = keys.slice();
      altKeys[i] = toks[i].alt;
      opts.push(...refOptions(altKeys, i));
    }
    let matched = null;
    for (const opt of opts) {
      const hit = await find([opt.key], start, end, minLevel);
      if (hit) {
        matched = { hit, opt };
        break;
      }
    }
    if (matched) {
      node = matched.hit;
      path.push(node.title);
      targetLine = node.start_line;
      i += matched.opt.consume;
      // "ב." / "ב:" typed for a book with "דף ב" > "עמוד א / ב" headings. Anywhere else the mark only separates two
      // numbers ("בראשית לט:ז", "39:7" = chapter לט, verse ז): it never reads as amud ב (it used to land on verse ב).
      if (matched.opt.thenAmud && isDafNode(node) && !(i < toks.length && isNumberToken(toks[i].key))) {
        toks = toks.slice(0, i).concat({ key: matched.opt.thenAmud }, toks.slice(i));
      }
      continue;
    }
    // A number at the top of a book divided into numbered sections names a section that does not exist ("בראשית נא א"):
    // never search the whole book for a "(נא)" marker (it used to land on verse נא of chapter כד).
    if (!node && isNumberToken(toks[i].key) && (await hasNumberedSections(db, book.id, toc))) break;
    // No heading matched: maybe an inline marker such as a verse number.
    let line = await findInlineMarker(db, book.id, toks[i].key, node ? node.start_line : 1, end);
    let used = toks[i].key;
    if (line == null && toks[i].alt) {
      line = await findInlineMarker(db, book.id, toks[i].alt, node ? node.start_line : 1, end);
      used = toks[i].alt;
    }
    if (line == null) {
      // No "(ג)" marker: a counted "א. / ב. / ג." list (other Rambam / halacha editions, personal imports).
      for (const key of [toks[i].key, toks[i].alt].filter(Boolean)) {
        line = await findPlainMarker(db, book.id, key, node ? node.start_line : 1, end);
        if (line != null) {
          used = key;
          break;
        }
      }
    }
    if (line != null) {
      marker = used;
      targetLine = line;
      i += 1;
      // The Tur: "(א)" of a siman without "(ב)" is its only paragraph, no se'if: "טור או"ח א:א" = "טור או"ח א" (the siman).
      if (undivided && node && used === 'א' && (await findInlineMarker(db, book.id, 'ב', node.start_line, end)) == null) {
        marker = undividedSiman.soleSeifMarker(marker, [{ key: 'א' }], book);
        if (!marker) targetLine = node.start_line;
      }
    }
    break;
  }
  return { path, targetLine, marker, unmatched: toks.slice(i).map((t) => t.key) };
}

async function previewText(router, bookId, line) {
  const rows = await adapterForBook(router, bookId).all(
    'SELECT line_index, display_text FROM paragraphs WHERE book_id = ? AND line_index >= ? AND is_heading = 0 ORDER BY line_index LIMIT 1',
    [bookId, line],
  );
  if (!rows[0]) return '';
  const t = decodeEntities(stripHtml(rows[0].display_text)).replace(/\s+/g, ' ').trim();
  return t.length > 160 ? t.slice(0, 160) + '…' : t;
}

// --- per-index book lists, built in steps -------------------------------------------------------------------------

/** Books per step of a list builder: a step is a few milliseconds even on a slow phone. */
const STEP_BOOKS = 10;
/** Longest stretch (ms) the cooperative warm-up runs before it yields to the UI (taps, frames). */
const WARM_BUDGET_MS = 8;

/** The finished result of a step generator, run to the end at once (on demand: a query needs it now). */
function runSteps(it) {
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
  }
}

/** The same, cooperatively: `pause()` whenever one stretch has run `budgetMs` (the steps are small). */
async function runStepsAsync(it, pause, budgetMs = WARM_BUDGET_MS) {
  let since = Date.now();
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
    if (pause && Date.now() - since >= budgetMs) {
      await pause();
      since = Date.now();
    }
  }
}

/** `cache.get(index)`, else the steps' result (built at once) stored there. */
function cachedSteps(cache, index, steps) {
  let v = cache.get(index);
  if (v === undefined) {
    v = runSteps(steps(index));
    cache.set(index, v);
  }
  return v;
}

/** Fills `cache[key]` from `steps(index)` cooperatively (a synchronous build that finished first wins: same content). */
async function warmSteps(cache, key, steps, index, pause) {
  if (cache.has(key)) return cache.get(key);
  const v = await runStepsAsync(steps(index), pause);
  if (!cache.has(key)) cache.set(key, v);
  return cache.get(key);
}

// --- Torah parshiot / aliyot --------------------------------------------------------------

const chumashCache = new WeakMap();
/** The library's Chumash books: Map(book name -> indexed book), core first. */
function chumashBooks(index) {
  return cachedSteps(chumashCache, index, chumashSteps);
}
function* chumashSteps(index) {
  const m = new Map();
  let n = 0;
  for (const b of index.books.values()) {
    if (++n % STEP_BOOKS === 0) yield;
    const name = torah.chumashBookOf(b.title, b.categoryPath);
    if (name && !m.has(name)) m.set(name, b);
  }
  return m;
}

/** A parsha / aliyah query resolved to its verse line in the library's Chumash book, or null. */
async function resolveParsha(db, index, hit) {
  const book = chumashBooks(index).get(hit.parsha.book);
  if (!book) return null;
  const start = hit.reading.start;
  const r = await resolveInBook(db, book, [{ key: dict.intToHebrewNumeral(start.chapter) }, { key: dict.intToHebrewNumeral(start.verse) }]);
  if (r.unmatched.length) return null;
  const ref = torah.printedRef(hit.parsha.book, start);
  const location = `${hit.parsha.title} · ${hit.reading.name}`;
  return {
    bookId: book.id,
    bookTitle: book.title,
    categoryPath: book.categoryPath,
    path: r.path,
    targetLine: r.targetLine,
    marker: r.marker,
    unmatched: [],
    preview: await previewText(db, book.id, r.targetLine),
    complete: true,
    suggestion: false,
    location,
    direct: hit.strong,
    parsha: { index: hit.parsha.index, name: hit.parsha.name, title: hit.parsha.title, aliyah: hit.reading.name, readingIndex: hit.readingIndex, book: hit.parsha.book, ref: { ...start }, refLabel: ref, label: `${location} (${ref})` },
  };
}

/**
 * Resolve a quick-jump query: book references, plus a parsha / aliyah card when the query names
 * one (first when it clearly does, after the book results for a bare "בראשית" / "שמות" ...).
 * @returns {Promise<Array<{ bookId, bookTitle, categoryPath, path: string[], targetLine, marker, unmatched: string[], preview, complete: boolean, parsha? }>>}
 */
async function resolveReference(db, index, input, opts) {
  // The alias index is built lazily after the first render (loadBookIndex { lazyAliases }): wait for it on first use.
  if (index.ensureAliases && !index.aliasesReady) await index.ensureAliases();
  // The abbreviation index is being built cooperatively (warmQuickJump): wait for it rather than rebuild it at once.
  if (!canonCache.has(index) && canonBuilding.has(index)) await canonBuilding.get(index);
  const hit = torah.parseParshaQuery(rawTokens(input).map((w) => w.tok));
  const [parsha, books] = await Promise.all([hit ? resolveParsha(db, index, hit) : null, resolveBookReference(db, index, input, opts)]);
  if (!parsha) return books;
  const others = books.filter((b) => !(b.bookId === parsha.bookId && b.targetLine === parsha.targetLine));
  if (!hit.strong) return [...others, parsha];
  // Clearly a parsha: book-name completions of the same words stay below it, not as the direct card.
  return [parsha, ...others.map((b) => ({ ...b, direct: false }))];
}

// --- Rambam scoped prefix matcher ("רמבם תפילה ב ג") ---------------------------------------------------------

const RAMBAM_TOKEN = normalizeHebrew('רמב"ם', { keepPunctuation: false });
const MT = normalizeHebrew('משנה תורה', { keepPunctuation: false }).split(' ');
/** Words typed before the work's own name that carry no identity ("הלכות תפילה", "מסכת ברכות", "על ברכות"). */
const RAMBAM_NOISE = new Set(['הלכות', 'הלכה', 'הל', 'מסכת', 'מס', 'ספר', 'על', 'מסכתא'].map((w) => normalizeHebrew(w, { keepPunctuation: false })));
/** Leading words that select the Mishnah commentary ("רמבם פירוש המשנה ברכות", "רמבם משנה ברכות"). */
const PM_HINT = new Set(['פירוש', 'פירוש', 'המשנה', 'המשניות', 'משניות', 'משנה', 'לפירוש'].map((w) => normalizeHebrew(w, { keepPunctuation: false })));
const RAMBAM_NORM = RAMBAM_TOKEN; // final letters are folded by normalizeHebrew (רמבם -> רמבמ)
const PM_TITLE = new RegExp(`^(?:${RAMBAM_NORM} על (?:ה)?משנ(?:ה|יות)|פירוש (?:ה)?משנ(?:ה|יות) (?:ל)?ה?${RAMBAM_NORM})\\s*`);

const rambamCache = new WeakMap();

/**
 * Rambam's OWN works, identified by folder path / title (never by "X על רמבם"):
 *   mt  משנה תורה (a `משנה תורה` folder segment outside מפרשים, or a "משנה תורה, ..." title outside commentary folders)
 *   pm  פירוש המשנה לרמב"ם ("רמבם על משנה X" / "פירוש המשנה לרמב"ם X", outside מפרשים / אחרונים)
 * Each entry carries the name tokens used for matching (title minus the work's prefix and "הלכות").
 */
function rambamBooks(index) {
  return cachedSteps(rambamCache, index, rambamSteps);
}
function* rambamSteps(index) {
  const list = [];
  let n = 0;
  // Folder names repeat across thousands of books: normalize each distinct one once.
  const memo = new Map();
  const T = (x) => {
    let v = memo.get(x);
    if (v === undefined) {
      v = normalizeHebrew(x, { keepPunctuation: false });
      memo.set(x, v);
    }
    return v;
  };
  const segCache = new Map();
  for (const b of index.books.values()) {
    if (++n % STEP_BOOKS === 0) yield;
    const path = String(b.categoryPath || '');
    let segs = segCache.get(path);
    if (!segs) {
      segs = path.split('/').map(T);
      segCache.set(path, segs);
    }
    const title = normalizeHebrew(b.title, { keepPunctuation: false }).replace(/^[\u200E\u200F]+/, '');
    const commentaryFolder = segs.includes(T('מפרשים')) || segs.includes(T('אחרונים'));
    let kind = null;
    let rest = '';
    if (!commentaryFolder && PM_TITLE.test(title)) {
      kind = 'pm';
      rest = title.replace(PM_TITLE, '');
    } else if (!segs.includes(T('מפרשים')) && (segs.includes(T('משנה תורה')) || /^משנה תורה\b/.test(title))) {
      if (/\sעל\s/.test(title) && !/^משנה תורה/.test(title)) continue; // "X על משנה תורה"
      kind = 'mt';
      rest = title.replace(/^משנה תורה\s*/, '');
    }
    if (!kind) continue;
    const tokens = rest.split(' ').filter((t) => t && !RAMBAM_NOISE.has(t));
    if (tokens.length) list.push({ book: b, kind, tokens, order: list.length });
  }
  return list;
}

/**
 * Comparison key of a name word: no ו- conjunction, no ה- article, defective spelling (internal ו / י dropped,
 * hebrewTorahDict.skeleton). Otzaria writes the plene forms (תפילה, מלווה ולווה, ואבידה, ופיקדון, ביכורים, הכפורים,
 * יסודי התורה, שמירת נפש); users type every spelling (תפלה, מלוה ולוה, ואבדה, ופקדון, בכורים, הכיפורים, יסודי תורה,
 * שמירת הנפש). bכורים / בכורות stay apart (different consonants).
 */
function rambamKey(t) {
  let w = t;
  if (w.length > 2 && w[0] === 'ו') w = w.slice(1);
  if (w.length > 3 && w[0] === 'ה') w = w.slice(1);
  return dict.skeleton(w);
}

/**
 * Score (0 = no match) of query tokens against a name's tokens: contiguous, word-equal (optional ו- prefix); `prefix` lets
 * the last token be a word start. 6 / 4 / 2 = whole name / its start / inside it, one less when a word matched only by
 * spelling (rambamKey): an exact spelling outranks a variant.
 */
function rambamScore(q, name, prefix) {
  const strip = (t) => (t.length > 2 && t[0] === 'ו' ? t.slice(1) : t);
  const exact = (a, b) => a === b || strip(b) === a;
  const loose = (a, b) => rambamKey(a) === rambamKey(b);
  for (let at = 0; at + q.length <= name.length; at++) {
    let ok = true;
    let fuzzy = false;
    for (let i = 0; i < q.length && ok; i++) {
      const n = name[at + i];
      const last = i === q.length - 1;
      if (exact(q[i], n)) continue;
      if (prefix && last && q[i].length >= 2 && (n.startsWith(q[i]) || strip(n).startsWith(q[i]))) continue;
      if (loose(q[i], n) || (prefix && last && q[i].length >= 3 && rambamKey(n).startsWith(rambamKey(q[i])))) fuzzy = true;
      else ok = false;
    }
    if (ok) return (q.length === name.length && at === 0 ? 6 : at === 0 ? 4 : 2) - (fuzzy ? 1 : 0);
  }
  return 0;
}

/**
 * Traditional / colloquial names of Mishneh Torah sections -> the words of Otzaria's titles (normalized). Applied to the
 * name part of a "רמבם ..." query as an alternative reading (the literal reading is tried too; the better match wins).
 */
const RAMBAM_SYNONYMS = [
  ['עבודת כוכבים', 'עבודה זרה'],
  ['עבודת אלילים', 'עבודה זרה'],
  ['עכום', 'עבודה זרה'],
  ['וחוקותיהם', 'וחוקות הגויים'],
  ['ומלחמותיהם', 'ומלחמות'],
  ['אבילות', 'אבל'],
  ['אבלות', 'אבל'],
  ['יוהכ', 'יום הכפורים'],
  ['יוהכפ', 'יום הכפורים'],
].map(([a, b]) => [normalizeHebrew(a, { keepPunctuation: false }).split(' '), normalizeHebrew(b, { keepPunctuation: false }).split(' ')]);

const nameWordCache = new WeakMap();
/** rambamKey of every word of every Rambam title (per book list). */
function rambamNameWords(list) {
  let set = nameWordCache.get(list);
  if (!set) {
    set = new Set(list.flatMap((e) => e.tokens.map(rambamKey)));
    nameWordCache.set(list, set);
  }
  return set;
}

/** Name-zone words of a "רמבם" query (up to the first number or structure word): only these are rewritten. */
const RAMBAM_NAME_MAX = 7;

/**
 * Readings of the name part of a Rambam query: the literal tokens, then the synonym-rewritten ones, then a dictionary
 * abbreviation expanded (יוה"כ, ע"ז, ת"ת, ק"ש, מאכ"א; a number-looking abbreviation like ע"ז only as the first word, a
 * location abbreviation like פ"ה / ה"ג never). Each reading maps a count of its tokens back to the count of query words
 * it consumed (`back`), so the location still starts at the right word.
 */
function rambamReadings(words, isNameWord) {
  const toks = words.map((w) => w.tok);
  const zone = Math.min(toks.length, RAMBAM_NAME_MAX);
  const readings = [{ toks, back: (n) => n }];
  const rewrite = (spans) => {
    // spans: [{ at, len, to: [...] }] sorted, non-overlapping
    const out = [];
    const origEnd = [];
    let i = 0;
    for (const sp of spans) {
      while (i < sp.at) {
        out.push(toks[i]);
        origEnd.push(i + 1);
        i++;
      }
      for (const t of sp.to) {
        out.push(t);
        origEnd.push(sp.at + sp.len);
      }
      i = sp.at + sp.len;
    }
    while (i < toks.length) {
      out.push(toks[i]);
      origEnd.push(i + 1);
      i++;
    }
    return { toks: out, back: (n) => (n <= 0 ? 0 : origEnd[Math.min(n, origEnd.length) - 1]) };
  };
  const syn = [];
  for (let i = 0; i < zone; i++) {
    for (const [from, to] of RAMBAM_SYNONYMS) {
      if (from.every((f, k) => toks[i + k] === f)) {
        syn.push({ at: i, len: from.length, to });
        i += from.length - 1;
        break;
      }
    }
  }
  if (syn.length) readings.push(rewrite(syn));
  for (let i = 0; i < zone; i++) {
    const w = words[i];
    if (combinedNumber(w) || STRUCTURE_WORDS.has(w.tok)) continue;
    const numberLike = isNumberToken(w.tok);
    if (numberLike && i > 0) break; // the location starts here
    // Unmarked: only the first word, and only when it is no Rambam title word itself ("עז" yes, "שבת" never).
    if (!dict.hasAbbrevMark(w.raw) && !(i === 0 && w.tok.length >= 2 && !isNameWord(w.tok))) continue;
    const full = dict.expandAbbreviation(w.raw)[0];
    if (!full) continue;
    readings.push(rewrite([{ at: i, len: 1, to: full.split(' ') }]));
  }
  return readings;
}

/**
 * "רמבם <name> [location]": match the remainder against Rambam's own works only (see rambamBooks), longest name first,
 * the rest of the query is the chapter / halakha / mishna reference. Null when the query is not scoped or nothing matches
 * (the generic resolver then runs as before).
 */
async function resolveRambamScoped(db, index, words, limit) {
  const tokens = words.map((w) => w.tok);
  if (tokens.length < 2 || tokens[0] !== RAMBAM_TOKEN) return null;
  let at = 1;
  let prefer = null;
  if (tokens.slice(at, at + 2).join(' ') === MT.join(' ')) {
    prefer = 'mt';
    at += 2;
  }
  while (at < tokens.length - 1 && (PM_HINT.has(tokens[at]) || RAMBAM_NOISE.has(tokens[at]))) {
    if (PM_HINT.has(tokens[at]) && !prefer) prefer = 'pm';
    at++;
  }
  const all = rambamBooks(index);
  if (!all.length || at >= tokens.length) return null;
  // Longest name match of one reading (literal / synonyms / an abbreviation expanded); the reading that matches best
  // (score, then query words consumed) wins, the literal one on ties. "עבודת כוכבים ב ג" used to stop at "עבודת" and open
  // הלכות עבודת יום הכפורים.
  const matchReading = (rest) => {
    for (const prefix of [false, true]) {
      for (let n = rest.length; n >= 1; n--) {
        if (prefix && n !== rest.length) continue; // a word start is only accepted while typing the last word
        const q = rest.slice(0, n);
        const hits = [];
        for (const e of all) {
          if (prefer === 'mt' && e.kind !== 'mt') continue;
          const score = rambamScore(q, e.tokens, prefix);
          if (score) hits.push({ e, score });
        }
        // A spelling variant counts only when nothing matches as typed: "ברכות" is הלכות ברכות, never "וברכת כהנים"
        // (same consonants), while "תפלה" (no literal match) still finds הלכות תפילה.
        const literal = hits.filter((h) => h.score % 2 === 0);
        const kept = literal.length ? literal : hits;
        if (kept.length) return { hits: kept, n, best: Math.max(...kept.map((h) => h.score)) };
      }
    }
    return null;
  };
  let found = null;
  const nameWords = rambamNameWords(all);
  for (const reading of rambamReadings(words.slice(at), (t) => nameWords.has(rambamKey(t)))) {
    const m = matchReading(reading.toks);
    if (!m) continue;
    const used = reading.back(m.n);
    if (!found || m.best > found.best || (m.best === found.best && used > found.n)) found = { hits: m.hits, n: used, best: m.best };
  }
  if (!found) return null;
  const rank = (e) => (prefer ? (e.kind === prefer ? 0 : 1) : e.kind === 'mt' ? 0 : 1);
  // A name that STARTS with the query ("סנהדרין" -> הלכות סנהדרין והעונשין, "מעשר שני" -> מעשר שני ונטע רבעי) counts as
  // much as a whole-name match, so Mishneh Torah is not pushed below פירוש המשנה ("רמבם על משנה סנהדרין") by a longer
  // title; a word inside a name ("אבות" in שאר אבות הטומאות) stays below.
  const tier = (score) => (score >= 3 ? 1 : 0);
  found.hits.sort((a, b) => tier(b.score) - tier(a.score) || rank(a.e) - rank(b.e) || b.score - a.score || a.e.order - b.e.order);
  const loc = parseLocation(words.slice(at + found.n));
  const results = [];
  for (const { e, score } of found.hits.slice(0, limit)) {
    const r = await resolveInBook(db, e.book, loc);
    results.push({
      bookId: e.book.id, bookTitle: e.book.title, categoryPath: e.book.categoryPath, path: r.path, targetLine: r.targetLine, marker: r.marker,
      unmatched: r.unmatched, preview: await previewText(db, e.book.id, r.targetLine), complete: r.unmatched.length === 0, suggestion: false,
      location: locationLabel(r.path, r.marker), direct: r.unmatched.length === 0 && loc.length > 0 && (r.path.length > 0 || !!r.marker), _score: score,
    });
  }
  // Fully resolved first, then name quality, then Mishneh Torah before Peirush HaMishnah (kept stable by the sort above).
  const keyed = results.map((r, i) => ({ r, i }));
  keyed.sort((a, b) => Number(b.r.complete) - Number(a.r.complete) || tier(b.r._score) - tier(a.r._score) || a.i - b.i);
  return keyed.map(({ r }) => {
    delete r._score;
    return r;
  });
}

// --- Shulchan Aruch / Tur topics ("שוע ציצית", "טור בשר בחלב") -------------------------------------------------

const SA_WORD = normalizeHebrew('שו"ע', { keepPunctuation: false });
const TUR_WORD = normalizeHebrew('טור', { keepPunctuation: false });
const topicBookCache = new WeakMap();

/** [{ book, info }] of the library's Shulchan Aruch / Tur section books (commentaries never), core first. */
function topicBooks(index) {
  return cachedSteps(topicBookCache, index, topicSteps);
}
function* topicSteps(index) {
  const list = [];
  let n = 0;
  for (const b of index.books.values()) {
    if (++n % STEP_BOOKS === 0) yield;
    const info = halacha.sectionOfBook(b.title, b.categoryPath);
    if (info) list.push({ book: b, info });
  }
  return list;
}

/** "שוע" | "שו"ע" | "שולחן ערוך" | "טור" at the start: { kind, at } (tokens consumed) or null. */
function topicPrefix(tokens) {
  if (tokens[0] === TUR_WORD) return { kind: 'tur', at: 1 };
  if (tokens[0] === SA_WORD) return { kind: 'sa', at: 1 };
  if ((tokens[0] === normalizeHebrew('שולחן') || tokens[0] === normalizeHebrew('שלחן')) && tokens[1] === normalizeHebrew('ערוך')) return { kind: 'sa', at: 2 };
  return null;
}

/** First siman line of a topic inside a Tur book holding all four sections (its section heading found by title). */
async function turSimanInSection(db, book, sec, siman) {
  const rows = await db.all('SELECT id, title, level, start_line FROM toc_nodes WHERE book_id = ? AND level <= 2 ORDER BY start_line', [book.id]);
  const node = rows.find((r) => normalizeHebrew(r.title, { keepPunctuation: false }).includes(halacha.SECTION_NAME[sec]));
  if (!node) return null;
  const end = await rangeEnd(db, book.id, node, book.totalLines);
  const hit = await findNode(db, book.id, [dict.intToHebrewNumeral(siman)], node.start_line, end, node.level);
  return hit ? { node, hit } : null;
}

/**
 * "<שוע|שו"ע|שולחן ערוך|טור> [section] <topic>": matches the bundled הלכות topics (shared/halachaTopics.js) and opens the
 * section book at the topic's first siman. Numeric / abbreviated references ("שוע אוח ח", "טור יו"ד פז") are left to the
 * generic resolver. Null when not a topic query or no topic / book matches.
 */
async function resolveHalachaTopic(db, index, words, limit) {
  if (!halacha.hasData()) return null;
  const tokens = words.map((w) => w.tok);
  const pre = topicPrefix(tokens);
  if (!pre || tokens.length <= pre.at) return null;
  let rest = tokens.slice(pre.at);
  let sec = null;
  for (const k of halacha.SECTION_KEYS) {
    for (const alias of halacha.SECTION_ALIASES[k]) {
      const a = alias.split(' ');
      if (rest.length > a.length && a.every((x, i) => rest[i] === x)) {
        sec = k;
        rest = rest.slice(a.length);
        break;
      }
    }
    if (sec) break;
  }
  // A pure location ("ח", "כה ה", "סימן ח") is a reference, not a topic.
  if (rest.every((t) => /^\d+$/.test(t) || dict.isHebrewNumeral(t) || STRUCTURE_WORDS.has(t))) return null;
  const matches = halacha.matchTopics(pre.kind, rest, sec ? { sec } : undefined);
  if (!matches.length) return null;
  const books = topicBooks(index).filter((b) => b.info.kind === pre.kind);
  const results = [];
  for (const m of matches) {
    const cand = books.find((b) => b.info.sec === m.sec) || books.find((b) => b.info.sec === null);
    if (!cand) continue;
    const book = cand.book;
    const adapter = adapterForBook(db, book.id);
    let r;
    if (cand.info.sec) {
      r = await resolveInBook(db, book, [{ key: dict.intToHebrewNumeral(m.topic.from) }]);
      if (r.unmatched.length) continue;
    } else {
      const f = await turSimanInSection(adapter, book, m.sec, m.topic.from);
      if (!f) continue;
      r = { path: [f.node.title, f.hit.title], targetLine: f.hit.start_line, marker: null, unmatched: [] };
    }
    const location = `${m.topic.t} (סימן ${halacha.simanLabel(m.topic.from)})`;
    results.push({
      bookId: book.id, bookTitle: book.title, categoryPath: book.categoryPath, path: r.path, targetLine: r.targetLine, marker: null, unmatched: [],
      preview: await previewText(db, book.id, r.targetLine), complete: true, suggestion: false, location,
      direct: results.length === 0, topic: { section: m.sec, name: m.topic.t, from: m.topic.from, to: m.topic.to, label: `${cand.info.kind === 'tur' ? 'טור' : 'שולחן ערוך'} ${halacha.SECTION_LABEL[m.sec]} · ${location}` },
    });
    if (results.length >= limit) break;
  }
  return results.length ? results : null;
}

/** A literal title hit; Lieberman's Tosefta ("תוספתא ברכות (ליברמן)") counts as one: the edition label is not part of the name. */
const exactEdition = (c) => c.exactTitle || (tosefta.isToseftaBook(c.book) && tosefta.editionRank(c.book) === tosefta.LIEBERMAN_RANK);

/**
 * A Tosefta hit also brings the other edition(s) of the same tractate ("תוספתא ברכות" -> + "תוספתא ברכות (ליברמן)"): the
 * edition label is not part of the name typed, and both editions stay separate candidates (Lieberman first, see above).
 */
const editionStem = (t) => String(t || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
const toseftaListCache = new WeakMap();
/** The library's base Tosefta books (index order) with their edition-free names, once per book index. */
function toseftaBooks(index) {
  let list = toseftaListCache.get(index.books);
  if (!list) {
    list = runSteps(toseftaSteps(index));
    toseftaListCache.set(index.books, list);
  }
  return list;
}
function* toseftaSteps(index) {
  const list = [];
  let n = 0;
  for (const b of index.books.values()) {
    if (++n % STEP_BOOKS === 0) yield;
    if (tosefta.isToseftaBook(b)) list.push({ book: b, stem: editionStem(b.title) });
  }
  return list;
}

function withOtherEditions(index, candidates) {
  const wanted = new Set(candidates.filter((c) => tosefta.isToseftaBook(c.book)).map((c) => editionStem(c.book.title)));
  if (!wanted.size) return candidates;
  const have = new Set(candidates.map((c) => c.book.id));
  const extra = [];
  for (const { book: b, stem } of toseftaBooks(index)) {
    if (!have.has(b.id) && wanted.has(stem)) extra.push({ book: b, exactTitle: false });
  }
  return extra.length ? [...candidates, ...extra] : candidates;
}

// --- prefix lookup (book names still being typed) ------------------------------------------------------------------

const prefixBuckets = new WeakMap();
const bucketOf = (k) => (k.length >= 2 ? k.slice(0, 2) : k);
/**
 * The keys of `map` grouped by their first two characters (one-character keys by themselves), each bucket in the map's
 * insertion order with the keys' insertion ordinals. Built once per map in one pass (no sort).
 */
function bucketsOf(map) {
  return cachedSteps(prefixBuckets, map, bucketSteps);
}
function* bucketSteps(map) {
  const b = new Map();
  let o = 0;
  for (const k of map.keys()) {
    if (o % 1000 === 999) yield;
    const id = bucketOf(k);
    let e = b.get(id);
    if (!e) {
      e = { keys: [], ords: [] };
      b.set(id, e);
    }
    e.keys.push(k);
    e.ords.push(o++);
  }
  return b;
}

/**
 * Keys of `map` starting with any of `prefixes`, in the map's INSERTION order (the order the former linear scan
 * visited them in, so the suggestions and their tie order are unchanged): only the bucket(s) of each prefix's first
 * letters are scanned instead of every alias (~60,000) / canonical key (~100,000) on each keystroke.
 */
function keysWithPrefix(map, prefixes) {
  const b = bucketsOf(map);
  const hits = new Map();
  for (const p of prefixes) {
    if (!p) continue;
    const ids = p.length >= 2 ? [p.slice(0, 2)] : [...b.keys()].filter((id) => id.startsWith(p));
    for (const id of ids) {
      const e = b.get(id);
      if (!e) continue;
      for (let i = 0; i < e.keys.length; i++) if (e.keys[i].startsWith(p)) hits.set(e.keys[i], e.ords[i]);
    }
  }
  return [...hits].sort((x, y) => x[1] - y[1]).map((e) => e[0]);
}

async function resolveBookReference(db, index, input, opts) {
  const limit = (opts && opts.limit) || MAX_BOOK_CANDIDATES;
  const words = rawTokens(input);
  const tokens = words.map((w) => w.tok);
  if (!tokens.length) return [];

  const scoped = await resolveRambamScoped(db, index, words, limit);
  if (scoped && scoped.length) return scoped;
  const topical = await resolveHalachaTopic(db, index, words, limit);
  if (topical) return topical;
  const generic = await resolveGenericReference(db, index, words, limit);
  // "הלכות <name> ..." without "רמב"ם": Mishneh Torah's section names. When the title / alias lookup resolves nothing
  // (a spelling the aliases lack: "הלכות תפלה ב ד", "הלכות עבודת כוכבים"), read it as a Rambam reference.
  if (tokens.length > 1 && tokens[0] === HALACHOT && !generic.some((r) => r.complete)) {
    const viaRambam = await resolveRambamScoped(db, index, [{ tok: RAMBAM_TOKEN, raw: 'רמב"ם' }, ...words], limit);
    if (viaRambam && viaRambam.some((r) => r.complete)) {
      const seen = new Set(viaRambam.map((r) => r.bookId));
      return [...viaRambam, ...generic.filter((r) => !seen.has(r.bookId))].slice(0, limit);
    }
  }
  return generic;
}

const HALACHOT = normalizeHebrew('הלכות', { keepPunctuation: false });

/** Title / alias lookup ("שוע אוח כה ה", "ברכות ב.") + location, or book-name suggestions while typing. */
async function resolveGenericReference(db, index, words, limit) {
  const tokens = words.map((w) => w.tok);

  // Longest leading token sequence that is a book title/alias ("מסכת"/"ספר" optional),
  // literally or after abbreviation / spelling normalization ("שו\"ע או\"ח", "ב\"ק", "בר'").
  let candidates = null;
  let restStart = 0;
  const starts = tokens.length > 1 && OPTIONAL_LEADING.has(tokens[0]) ? [0, 1] : [0];
  for (const s of starts) {
    for (let n = Math.min(tokens.length - s, index.maxAliasTokens + 2); n >= 1 && !candidates; n--) {
      const hit = lookupBook(index, tokens.slice(s, s + n), words.slice(s, s + n).map((w) => w.raw));
      if (hit) {
        candidates = hit;
        restStart = s + n;
      }
    }
    if (candidates) break;
  }

  if (!candidates) {
    // Still typing a book name: prefix suggestions (literal, then abbreviation-expanded).
    const q = tokens.join(' ');
    const seen = new Set();
    const out = [];
    for (const alias of keysWithPrefix(index.byAlias, [q])) {
      const list = index.byAlias.get(alias);
      for (const c of list) {
        if (seen.has(c.book.id)) continue;
        seen.add(c.book.id);
        out.push({ c, alias });
      }
    }
    if (!out.length) {
      const qs = dict.canonicalForms(words.map((w) => w.raw), 8, { typed: true });
      const canon = canonicalIndex(index);
      for (const key of keysWithPrefix(canon, qs)) {
        const list = canon.get(key);
        for (const c of list) {
          if (seen.has(c.book.id)) continue;
          seen.add(c.book.id);
          out.push({ c, alias: key });
        }
      }
    }
    out.sort((a, b) => Number(exactEdition(b.c)) - Number(exactEdition(a.c)) || tosefta.compareEditions(a.c.book, b.c.book) || a.alias.length - b.alias.length);
    const results = [];
    for (const { c } of out.slice(0, limit)) {
      results.push({
        bookId: c.book.id, bookTitle: c.book.title, categoryPath: c.book.categoryPath, path: [], targetLine: 1,
        marker: null, unmatched: [], preview: await previewText(db, c.book.id, 1), complete: false, suggestion: true, location: '', direct: false,
      });
    }
    return results;
  }

  candidates = withOtherEditions(index, candidates);
  const unique = [];
  const seen = new Set();
  for (const c of [...candidates].sort((a, b) => Number(exactEdition(b)) - Number(exactEdition(a)) || tosefta.compareEditions(a.book, b.book))) {
    if (!seen.has(c.book.id)) {
      seen.add(c.book.id);
      unique.push(c.book);
    }
  }

  const loc = parseLocation(words.slice(restStart));
  const results = [];
  for (const book of unique.slice(0, limit)) {
    const r = await resolveInBook(db, book, loc);
    const complete = r.unmatched.length === 0;
    // A location was typed and none of it exists in the book ("בראשית נא א"): "לא נמצא", never the book's first line.
    const notFound = loc.length > 0 && r.path.length === 0 && !r.marker;
    results.push({
      bookId: book.id,
      bookTitle: book.title,
      categoryPath: book.categoryPath,
      path: r.path,
      targetLine: r.targetLine,
      marker: r.marker,
      unmatched: r.unmatched,
      preview: await previewText(db, book.id, r.targetLine),
      complete,
      suggestion: false,
      location: locationLabel(r.path, r.marker),
      // A fully resolved reference to a place inside the book ("פתח: ... — ...").
      direct: complete && loc.length > 0 && (r.path.length > 0 || !!r.marker),
      notFound,
    });
  }
  // Fully resolved references first, then the most specific.
  results.sort((a, b) => Number(b.complete) - Number(a.complete) || a.unmatched.length - b.unmatched.length || tosefta.compareEditions(a, b));
  return results;
}

/**
 * Builds every lazy per-index structure Quick Jump uses (alias index, abbreviation index, Chumash / Rambam / Shulchan
 * Aruch book lists) cooperatively, after the first paint, so the first keystroke resolves as fast as the next ones.
 * Idempotent per index.
 */
async function warmQuickJump(index, pause) {
  if (index.ensureAliases && !index.aliasesReady) await index.ensureAliases(pause);
  const canon = await canonicalIndexAsync(index, pause);
  // The per-book lists in small steps (each was one long task on the JS thread right after startup).
  await warmSteps(chumashCache, index, chumashSteps, index, pause);
  await warmSteps(rambamCache, index, rambamSteps, index, pause);
  await warmSteps(topicBookCache, index, topicSteps, index, pause);
  await warmSteps(toseftaListCache, index.books, toseftaSteps, index, pause);
  await warmSteps(prefixBuckets, index.byAlias, bucketSteps, index.byAlias, pause);
  await warmSteps(prefixBuckets, canon, bucketSteps, canon, pause);
}

module.exports = {
  warmQuickJump,
  rambamBooks,
  loadBookIndex,
  resolveReference,
  resolveInBook,
  findInlineMarker,
  tokenize,
  parseLocation,
  lookupBook,
  rawTokens,
  TOC_MEMO_MAX_LINES,
  // Self-test hooks: the in-memory TOC rules must equal their SQL counterparts; prefix lookup must equal a linear scan.
  _internals: { findNode, rangeEnd, findNodeIn, rangeEndIn, keysWithPrefix, canonicalIndex },
};
