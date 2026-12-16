/**
 * Corpus-aware commentary priority ranking for the commentary drawer (shared by the app and
 * scripts/selftest.js; pure, no database access).
 *
 * A passage can have 40-100+ linked commentaries. They are ordered so the well-known ones are
 * always on top, never buried alphabetically among obscure works:
 *   1. user-pinned favorites (⭐), in pin order — they override everything;
 *   2. the base text itself (when reading a commentary, its source is the main link: "מקור");
 *   3. the canonical core list of the corpus being read (תנ"ך, משנה, בבלי, ירושלמי, משנה תורה,
 *      שולחן ערוך, טור), in the list's order;
 *   4. era tier from Otzaria's real folder layout: תרגומים -> ראשונים -> אחרונים -> מחברי זמננו
 *      -> the rest ("תנך/ראשונים/רמבן/תורה/רמבן על בראשית", "תלמוד בבלי/אחרונים/...");
 *   5. alphabetical (Hebrew), then book id.
 * Sections come first: direct commentaries (+ pinned parallel works, as before) -> quoting commentary ("פרשנות מצטטת",
 * shared/quotingCommentary.js: notes on OTHER passages that cite this one, ranked by the same rules among themselves, a ⭐
 * never lifts one above the direct commentators) -> parallel works -> cross-references (`reference`: linked books that are
 * not commentaries, shared/linkCategories.js), by category (תנ"ך, משנה, תוספתא, תלמוד, מדרש, הלכה, שו"ת, קבלה, חסידות,
 * מחשבת ישראל, ספרי מוסר, סדר התפילה, מילונים וספרי יעץ, ספרים נוספים), then era, then name. A quoting card keeps its
 * commentator's key (the dropdown selection / ⭐ hold for both) but has its own expansion key (expandKey). The commentator
 * dropdown (pickerItems) lists commentators only: parallel works and cross-references are books of their own.
 *
 * Names are matched spelling- and punctuation-insensitively: Otzaria file titles carry no
 * gershayim ("רשי על בראשית", "מלבים", "ריטבא", "בח"), commentaries on commentaries ("הערות על
 * רשי על …") are not their parent, and series titles without "על" ("יכין ברכות", "באר היטב
 * אורח חיים") match by their leading name.
 *
 * Every ranked item also gets a `tier` label (עיקריים / תרגומים / ראשונים / אחרונים / נוספים, + מקור for a
 * base text) that drives the ORDER only; the drawer shows no עיקריים / נוספים distinction (it badges just
 * תרגומים / מקבילים / מקור, and the library catalog still reads `tier`), and the drawer's name filter understands Torah abbreviations
 * through shared/hebrewTorahDict.js ("מ"ב", "אב"ע", "תוס", "רש").
 */
'use strict';

const { acronyms } = require('./hebrew');
const { isQuotingType } = require('./quotingCommentary');
const linkCategories = require('./linkCategories');
const { normKey, skeletonPhrase, expandAbbreviation } = require('./hebrewTorahDict');

// ---------------------------------------------------------------------------
// Canonical core lists (first form = display name; "|" separates aliases)
// ---------------------------------------------------------------------------

const CORE_LISTS = {
  tanach: [
    'אונקלוס|תרגום אונקלוס|אונקלוס הגר',
    'רש"י',
    'רמב"ן',
    'אבן עזרא|אב"ע|ראב"ע',
    'ספורנו',
    'אור החיים|אור החיים הקדוש|אוה"ח',
    'כלי יקר',
    'בעל הטורים',
    'רשב"ם',
    'רד"ק',
    'מצודת דוד',
    'מצודת ציון',
    'מלבי"ם',
    'שפתי חכמים',
    'רלב"ג',
    'אברבנאל|אברבנל|אבארבנאל',
    'חזקוני',
    'אלשיך|תורת משה',
    'העמק דבר|נצי"ב',
    // Last of every commentator on purpose (see LATE_DISPLAY): Onkelos #1, Rashi #2, Yonatan at the end.
    'תרגום יונתן|יונתן בן עוזיאל|תרגום יונתן בן עוזיאל|תרגום יהונתן|תי"ב',
  ],
  mishna: [
    'ברטנורא|ברטנורה|רע"ב|ר"ע מברטנורא|רבי עובדיה מברטנורא',
    'תוספות יום טוב|תוי"ט|תויו"ט',
    'עיקר תוספות יום טוב|עיקר תוי"ט',
    'פירוש המשניות לרמב"ם|רמב"ם|פירוש המשניות|פיהמ"ש|רמב"ם על המשנה',
    'יכין',
    'בועז',
    'תפארת ישראל',
    'מלאכת שלמה',
    'קהתי|פירוש קהתי|משניות קהתי',
  ],
  bavli: [
    'רש"י',
    'תוספות|תוס\'',
    'רשב"ם',
    'ר"ן|הר"ן|חידושי הר"ן',
    'רי"ף|הרי"ף|הלכות הרי"ף',
    'רא"ש|הרא"ש|פסקי הרא"ש|רבנו אשר',
    'רשב"א|הרשב"א|חידושי הרשב"א',
    'ריטב"א|הריטב"א|חידושי הריטב"א',
    'רמב"ן|הרמב"ן|חידושי הרמב"ן',
    'מאירי|בית הבחירה',
    'מהרש"א|חידושי אגדות|חידושי הלכות|מהרש"א חידושי הלכות|מהרש"א חידושי אגדות',
    'מהר"ם|מהר"ם שיף|מהר"ם לובלין',
    'מהרש"ל|חכמת שלמה',
    'פני יהושע|פנ"י',
    'שיטה מקובצת|שטמ"ק',
    'רבינו חננאל|רבנו חננאל|ר"ח|ר\' חננאל',
    'שטיינזלץ|ביאור שטיינזלץ',
    'חברותא|ביאור חברותא',
  ],
  yerushalmi: [
    'פני משה',
    'קרבן העדה',
    'מראה הפנים',
    'שירי קרבן',
    'ר"ש סיריליאו|רבי שלמה סיריליאו|סיריליאו',
  ],
  rambam: [
    'השגות הראב"ד|ראב"ד|הראב"ד',
    'מגיד משנה',
    'כסף משנה',
    'לחם משנה',
    'משנה למלך',
    'רדב"ז',
    'הגהות מימוניות',
    'אור שמח',
    'קרית ספר',
  ],
  shulchan_aruch: [
    'משנה ברורה|מ"ב|משנ"ב',
    'מגן אברהם|מג"א',
    'ט"ז|טורי זהב',
    'ש"ך|שפתי כהן',
    'באר היטב|באה"ט',
    'ביאור הגר"א|הגר"א',
    'באר הגולה',
    'כף החיים',
    'ערוך השולחן',
    'פרי מגדים|פמ"ג',
    'בית שמואל',
    'חלקת מחוקק',
    'סמ"ע|ספר מאירת עינים|מאירת עינים',
    'פתחי תשובה|פת"ש',
    'הגהות רעק"א|הגהות רבי עקיבא איגר|רעק"א',
    'שערי תשובה',
    'שולחן ערוך הרב|שו"ע הרב',
    'אליה רבה',
  ],
  tur: [
    'בית יוסף|ב"י',
    'דרכי משה|ד"מ',
    'ב"ח|בית חדש',
    'פרישה',
    'דרישה',
  ],
};

/**
 * First word after a core name that makes a title a DIFFERENT commentary: "תוספות רבי יהודה החסיד ברכות",
 * "תוספות ישנים ...", "תוספות הרא"ש ...", "תוספות רי"ד ..." are never the plain תוספות (series matching).
 */
const DISTINCT_QUALIFIERS = new Set(
  ['רבי', 'רבינו', 'רבנו', 'ר', 'ישנים', 'ישן', 'הראש', 'ראש', 'ריד', 'הריד', 'שאנץ', 'הרשבא', 'הרמבן'].flatMap((w) => [normKey(w), skeletonPhrase(normKey(w))]),
);

/** Core entries that sort after EVERY other commentary (but before parallel works). */
const LATE_DISPLAY = new Set(['תרגום יונתן']);

/** Hebrew corpus names (for display / debugging). */
const CORPUS_LABEL = {
  tanach: 'תנ"ך',
  mishna: 'משנה',
  bavli: 'תלמוד בבלי',
  yerushalmi: 'תלמוד ירושלמי',
  rambam: 'משנה תורה',
  shulchan_aruch: 'שולחן ערוך',
  tur: 'טור',
};

/** Display groups. `מקור` is the base text shown from inside a commentary. */
const TIERS = { source: 'מקור', core: 'עיקריים', targum: 'תרגומים', rishonim: 'ראשונים', acharonim: 'אחרונים', other: 'נוספים', parallel: 'מקבילים', reference: 'קישורים' };
/** Kind of a linked book: what the drawer groups and filters by. */
const KINDS = { commentary: 'מפרשים', targum: 'תרגומים', parallel: 'מקבילים', source: 'מקור', quoting: 'פרשנות מצטטת', reference: 'קישורים' };
const TARGUM_TITLE_RE = /^(?:תרגום|אונקלוס|תפסיר)(?:\s|$)/;

/** Era fallback order (lower first). */
const ERA_RANK = { targum: 0, rishonim: 1, acharonim: 2, modern: 3 };
const UNKNOWN_ERA_RANK = 4;

// ---------------------------------------------------------------------------
// Name normalization
// ---------------------------------------------------------------------------

/** Leading words that do not change which commentator is meant ("ביאור הגר"א" ~ "הגר"א"). */
const GENERIC_LEAD = new Set(['ביאור', 'באור', 'פירוש', 'פרוש', 'חידושי', 'חדושי', 'תרגום', 'רבינו', 'רבנו', 'ר'].map(normKey));

/** "[מיוחס להריטבא]" / "(מהדורה ב)" annotations are not part of the name. */
const stripAnnotations = (s) => String(s || '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');

/** Normalized key of a commentator name (pins and expansion state are keyed by it). */
function commentatorKey(name) {
  return normKey(stripAnnotations(name));
}

/** Match forms of a name: the key, without a generic leading word, and their ktiv-chaser skeletons. */
function nameForms(name) {
  const k = commentatorKey(name);
  const forms = new Set();
  if (!k) return forms;
  forms.add(k);
  const w = k.split(' ');
  if (w.length > 1 && GENERIC_LEAD.has(w[0])) forms.add(w.slice(1).join(' '));
  for (const f of [...forms]) forms.add(skeletonPhrase(f));
  return forms;
}

/**
 * Commentator part of a book title (as shared/commentary.js commentatorName): "רש"י על שבת" ->
 * "רש"י"; notes on a commentary keep their parent ("הערות על מלבים על בראשית" -> "הערות על
 * מלבים"); titles without " על " are kept whole.
 */
function commentatorOf(title) {
  const t = String(title || '').trim();
  const i = t.lastIndexOf(' על ');
  return i > 0 ? t.slice(0, i) : t;
}

// Precomputed: corpus -> [{ display, aliases: string[], forms: Set, index }]
const CORE = {};
for (const [corpus, list] of Object.entries(CORE_LISTS)) {
  CORE[corpus] = list.map((spec, index) => {
    const aliases = spec.split('|');
    const forms = new Set();
    for (const a of aliases) for (const f of nameForms(a)) forms.add(f);
    return { display: aliases[0], aliases, forms, index, corpus, late: LATE_DISPLAY.has(aliases[0]) };
  });
}
const ALL_CORPORA = Object.keys(CORE_LISTS);

const intersects = (a, b) => {
  for (const x of a) if (b.has(x)) return true;
  return false;
};

/**
 * Core entry of a commentator in a corpus: { entry, alias } (alias = the list spelling that
 * matched, for display), or null when not core there. `corpus` null/unknown searches every list
 * (the earliest position wins). `title` is the full book title, used for series titles without
 * "על" ("יכין ברכות" -> יכין) when the name itself does not match.
 */
function findCore(name, corpus, title) {
  const lists = corpus && CORE[corpus] ? [CORE[corpus]] : ALL_CORPORA.map((c) => CORE[c]);
  const forms = nameForms(name);
  let best = null;
  for (const list of lists) {
    for (const e of list) {
      if (intersects(forms, e.forms) && (!best || e.index < best.index)) best = e;
    }
  }
  if (best) return { entry: best, alias: best.aliases.find((a) => intersects(forms, nameForms(a))) || best.display };
  // Series without "על": the title starts with a core name followed by the base ("באר היטב אורח חיים").
  const t = String(title || name || '');
  if (t.includes(' על ')) return null;
  const tk = commentatorKey(t);
  const tks = skeletonPhrase(tk);
  let alias = null;
  let bestLen = 0;
  for (const list of lists) {
    for (const e of list) {
      for (const a of e.aliases) {
        for (const f of nameForms(a)) {
          const rest = tk.startsWith(f + ' ') ? tk.slice(f.length + 1) : tks.startsWith(f + ' ') ? tks.slice(f.length + 1) : null;
          if (rest != null && f.length > bestLen && f.length >= 3 && !DISTINCT_QUALIFIERS.has(rest.split(' ')[0])) {
            best = e;
            alias = a;
            bestLen = f.length;
          }
        }
      }
    }
  }
  return best ? { entry: best, alias } : null;
}

// ---------------------------------------------------------------------------
// Corpus & era detection (Otzaria folder layout)
// ---------------------------------------------------------------------------

const K = (s) => normKey(s);
const TOP_CORPUS = new Map([
  [K('תנך'), 'tanach'],
  [K('משנה'), 'mishna'],
  [K('תלמוד בבלי'), 'bavli'],
  [K('תלמוד ירושלמי'), 'yerushalmi'],
]);
const HALACHA_DIR = new Map([
  [K('משנה תורה'), 'rambam'],
  [K('רמבם'), 'rambam'],
  [K('שולחן ערוך'), 'shulchan_aruch'],
  [K('שלחן ערוך'), 'shulchan_aruch'],
  [K('טור'), 'tur'],
]);
const ERA_DIRS = new Map([
  [K('תרגומים'), 'targum'],
  [K('ראשונים'), 'rishonim'],
  [K('אחרונים'), 'acharonim'],
  [K('מחברי זמננו'), 'modern'],
  [K('מחברי זמנינו'), 'modern'],
]);

/** Corpus named by a title: "משנה תורה, הלכות שבת", "X על שולחן ערוך אורח חיים", "משנה ברכות". */
function corpusOfTitle(title) {
  const t = K(title);
  if (!t) return null;
  if (/(^| )משנה תורה( |$)/.test(t) || /^רמבמ הלכות /.test(t)) return 'rambam';
  if (/(^| )(שולחנ|שלחנ) ערוכ( |$)/.test(t) && !/(שולחנ|שלחנ) ערוכ הרב/.test(t)) return 'shulchan_aruch';
  if (/(^| )על טור( |$)|^טור( |$)/.test(t)) return 'tur';
  if (/(^| )(על )?תלמוד ירושלמי( |$)|(^| )ירושלמי /.test(t)) return 'yerushalmi';
  if (/(^| )על משנה (?!תורה|ברורה|למלכ)/.test(t) || /^משנה (?!תורה|ברורה|למלכ|אחרונה)/.test(t)) return 'mishna';
  return null;
}

/**
 * Corpus of a book from its Otzaria category path (and title): tanach / mishna / bavli /
 * yerushalmi / rambam / shulchan_aruch / tur, or null.
 */
function detectCorpus(categoryPath, title) {
  const dirs = String(categoryPath || '').split('/').filter(Boolean).map(K);
  for (const d of dirs) if (HALACHA_DIR.has(d)) return HALACHA_DIR.get(d);
  const byTitle = corpusOfTitle(title);
  if (byTitle) return byTitle;
  if (dirs.length && TOP_CORPUS.has(dirs[0])) return TOP_CORPUS.get(dirs[0]);
  return null;
}

/** Era of a commentary from its folder ("תנך/ראשונים/…" -> rishonim), or its link type. */
function eraOf(categoryPath, linkType) {
  for (const d of String(categoryPath || '').split('/').filter(Boolean).map(K)) {
    if (ERA_DIRS.has(d)) return ERA_DIRS.get(d);
  }
  if (linkType === 'targum' || linkType === 'translation') return 'targum';
  return null;
}

/**
 * Corpus of the passage: the reading book's own (when known), else the majority of its
 * linked books (commentaries live in the corpus' folder tree).
 */
function inferCorpus(items, context) {
  const ctx = context || {};
  const own = ctx.corpus || detectCorpus(ctx.categoryPath, ctx.title);
  if (own) return own;
  const votes = new Map();
  for (const it of items || []) {
    const c = detectCorpus(it.categoryPath, it.bookTitle);
    if (c) votes.set(c, (votes.get(c) || 0) + 1);
  }
  let best = null;
  let n = 0;
  for (const [c, v] of votes) if (v > n) [best, n] = [c, v];
  return best;
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

const collator = typeof Intl !== 'undefined' && Intl.Collator ? new Intl.Collator('he') : null;
const compareNames = (a, b) => (collator ? collator.compare(a, b) : a < b ? -1 : a > b ? 1 : 0);

/**
 * Classifies one linked book. `item`: { bookTitle, name?, linkType?, categoryPath? }.
 * Returns { key, displayName, corpus, core, coreIndex, era, tier, isSource }.
 */
function classifyCommentary(item, corpus) {
  const name = item.name || commentatorOf(item.bookTitle);
  const isSource = item.linkType === 'source';
  if (item.linkType === 'parallel') {
    // A standalone parallel work (טור / משנה / ירושלמי / מדרש רבה ...): never a commentator.
    return {
      key: 'parallel:' + commentatorKey(name),
      displayName: name,
      corpus: corpus || null,
      core: false,
      coreIndex: null,
      era: null,
      tier: TIERS.parallel,
      isSource: false,
      kind: 'parallel',
      isParallel: true,
      isQuoting: false,
      isReference: false,
      parallelOrder: item.parallel && item.parallel.order != null ? item.parallel.order : 0,
    };
  }
  if (item.reference || item.linkType === 'reference') {
    // A cross-reference: a book of its own (מדרש, תלמוד, הלכה, שו"ת ...), never a commentator; named by its full title.
    const cat = item.reference ? linkCategories.categoryById(item.reference.category) : linkCategories.categoryOf(item.categoryPath);
    const title = String(item.bookTitle || name);
    return {
      key: 'reference:' + commentatorKey(title),
      displayName: title,
      corpus: corpus || null,
      core: false,
      coreIndex: null,
      era: eraOf(item.categoryPath, null),
      tier: TIERS.reference,
      isSource: false,
      kind: 'reference',
      isParallel: false,
      isQuoting: false,
      isReference: true,
      category: cat.id,
      categoryLabel: cat.label,
      categoryOrder: cat.order,
      parallelOrder: null,
    };
  }
  const hit = isSource ? null : findCore(name, corpus, item.bookTitle);
  const entry = hit ? hit.entry : null;
  const era = eraOf(item.categoryPath, item.linkType);
  // The list's spelling of the name that matched ("רשי" -> רש"י, "יכין ברכות" -> יכין); another
  // work of the same author keeps its own title ("חידושי אגדות").
  const displayName = hit ? hit.alias : name;
  const quoting = !isSource && (!!item.quoting || isQuotingType(item.linkType));
  const targum = !isSource && (item.linkType === 'targum' || item.linkType === 'translation' || era === 'targum' || TARGUM_TITLE_RE.test(String(item.bookTitle || '').trim()));
  let tier;
  if (isSource) tier = TIERS.source;
  else if (targum) tier = TIERS.targum;
  else if (entry) tier = TIERS.core;
  else if (era === 'targum') tier = TIERS.targum;
  else if (era === 'rishonim') tier = TIERS.rishonim;
  else if (era === 'acharonim') tier = TIERS.acharonim;
  else tier = TIERS.other;
  return {
    // Canonical for core commentators, so a ⭐ on רש"י holds on every book ("רשי על שבת" too).
    key: entry ? commentatorKey(entry.display) : commentatorKey(name),
    displayName,
    corpus: corpus || null,
    core: !!entry,
    coreIndex: entry ? entry.index : null,
    late: !!(entry && entry.late),
    era,
    tier,
    isSource,
    kind: isSource ? 'source' : quoting ? 'quoting' : targum ? 'targum' : 'commentary',
    isParallel: false,
    isQuoting: quoting,
    isReference: false,
    parallelOrder: null,
  };
}

/**
 * Orders linked commentary groups (any objects with bookTitle / name / linkType / categoryPath /
 * bookId) by priority. Options:
 *   pinned:  commentator keys (commentatorKey) pinned by the user, in pin order;
 *   corpus:  force a corpus; otherwise inferred from `context` ({ title, categoryPath } of the book
 *            being read) or from the groups' own folders.
 * Returns new objects: the group's fields + classifyCommentary() + { pinned, pinIndex, rank }.
 */
function rankCommentaries(groups, opts) {
  const o = opts || {};
  const list = (groups || []).map((g) => ({ ...g, name: g.name || commentatorOf(g.bookTitle) }));
  const corpus = o.corpus || inferCorpus(list, o.context);
  const pinIdx = new Map((o.pinned || []).map((k, i) => [k, i]));
  const ranked = list.map((g) => {
    const c = classifyCommentary(g, corpus);
    const pinIndex = pinIdx.has(c.key) ? pinIdx.get(c.key) : null;
    return { ...g, ...c, pinned: pinIndex != null, pinIndex };
  });
  const inf = Number.POSITIVE_INFINITY;
  const sortKey = (r) => [
    // Section: direct (and pinned parallel works, as before) -> quoting commentary -> parallel works -> cross-references.
    r.isReference ? 3 : r.isQuoting ? 1 : r.isParallel && !r.pinned ? 2 : 0,
    // Cross-references by category (תנ"ך, משנה, ... מילונים וספרי יעץ); never lifted by a ⭐.
    r.isReference ? r.categoryOrder : 0,
    r.pinned && !r.isReference ? r.pinIndex : inf,
    r.isSource ? 0 : 1,
    // Parallel works after every commentary / translation, in their family order.
    r.isParallel ? 1 : 0,
    r.late ? 1 : 0,
    r.isParallel ? r.parallelOrder : r.core ? r.coreIndex : inf,
    r.era && ERA_RANK[r.era] !== undefined ? ERA_RANK[r.era] : UNKNOWN_ERA_RANK,
  ];
  ranked.sort((a, b) => {
    const ka = sortKey(a);
    const kb = sortKey(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
    return compareNames(a.displayName, b.displayName) || (a.bookId || 0) - (b.bookId || 0);
  });
  ranked.forEach((r, i) => (r.rank = i));
  return ranked;
}

/**
 * Expansion keys (`expandKey`) open by default: pinned favorites + the first `top` (3) others in
 * priority order (the primary commentators whenever the passage has any). Short lists
 * (<= `allBelow`, default 3 groups) open entirely. Every quoting card (`quoting:<key>`) is open too,
 * under its `פרשנים מצטטים` section header; it never counts toward `top` / `allBelow`.
 */
function defaultExpandedKeys(ranked, opts) {
  const top = opts && opts.top != null ? opts.top : 3;
  const allBelow = opts && opts.allBelow != null ? opts.allBelow : 3;
  const out = new Set();
  // Quoting commentary opens by default (its own section after the direct cards); the direct rules below ignore it.
  for (const r of ranked) if (r.isQuoting) out.add(expandKey(r));
  ranked = ranked.filter((r) => !r.isQuoting);
  // Parallel works and cross-references start folded (one tap on their header shows the passage), unless they are all
  // the passage has.
  const own = ranked.filter((r) => !r.isParallel && !r.isReference);
  const pool = own.length ? own : ranked;
  for (const r of ranked) if (r.isParallel && r.pinned) out.add(r.key);
  if (pool.length <= allBelow) {
    for (const r of pool) out.add(r.key);
    return out;
  }
  let n = 0;
  for (const r of pool) {
    if (r.pinned) out.add(r.key);
    else if (n < top) {
      out.add(r.key);
      n++;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Name filter (Hebrew + Torah abbreviations)
// ---------------------------------------------------------------------------

/** Searchable normalized forms of a ranked item: names, core aliases and their acronyms. */
function searchForms(item) {
  const out = new Set();
  const add = (s) => {
    const k = commentatorKey(s);
    if (!k) return;
    out.add(k);
    out.add(skeletonPhrase(k));
    for (const a of acronyms(k)) out.add(a);
  };
  add(item.name || commentatorOf(item.bookTitle));
  if (item.displayName) add(item.displayName);
  if (item.core) {
    const hit = findCore(item.name || commentatorOf(item.bookTitle), item.corpus, item.bookTitle);
    if (hit) for (const a of hit.entry.aliases) add(a);
  }
  return out;
}

/** `q` starts one of the words of `form` ("רמ" is in "רמבנ", not in "בעל הטורימ"). */
const startsWord = (form, q) => form.startsWith(q) || form.includes(' ' + q);

/**
 * True when `item` matches the typed filter: the start of a word of any of its names / aliases
 * (punctuation-, niqqud- and final-letter-insensitive: "רש", "תוס'", "אבן עז", "מלבים"), an
 * acronym ("מ"ב", "אב"ע"), or a dictionary expansion of an abbreviation ("ט"ז" -> טורי זהב).
 */
function matchesCommentatorQuery(query, item) {
  const q = normKey(query);
  if (!q) return true;
  const forms = searchForms(item);
  const qs = [q, skeletonPhrase(q)];
  for (const f of forms) for (const x of qs) if (x && startsWord(f, x)) return true;
  for (const full of expandAbbreviation(query)) {
    const fk = normKey(full);
    const fs = skeletonPhrase(fk);
    for (const f of forms) if (f === fk || f === fs || (fk.length >= 3 && startsWord(f, fk))) return true;
  }
  return false;
}

/**
 * Applies the drawer's view chip and name filter to ranked items.
 * view: 'all' | 'pinned'. (The canonical order is the only priority signal: no עיקריים-only view.)
 */
function filterCommentaries(ranked, opts) {
  const view = (opts && opts.view) || 'all';
  const query = (opts && opts.query) || '';
  const kind = (opts && opts.kind) || 'all';
  return ranked.filter((r) => {
    if (kind !== 'all' && kindOf(r) !== kind && !(kind === 'commentary' && kindOf(r) === 'source')) return false;
    if (view === 'pinned' && !r.pinned) return false;
    return matchesCommentatorQuery(query, r);
  });
}

/** 'commentary' | 'targum' | 'parallel' | 'source' | 'quoting' | 'reference' of a ranked item. */
function kindOf(r) {
  return (
    (r && r.kind) ||
    (r && r.isParallel ? 'parallel' : r && r.isReference ? 'reference' : r && r.isQuoting ? 'quoting' : r && r.isSource ? 'source' : 'commentary')
  );
}

/** Item count per kind (מקור counts with מפרשים): { commentary, targum, parallel, quoting, reference }. */
function kindCounts(ranked) {
  const out = { commentary: 0, targum: 0, parallel: 0, quoting: 0, reference: 0 };
  for (const r of ranked || []) {
    const k = kindOf(r);
    out[k === 'source' ? 'commentary' : k] = (out[k === 'source' ? 'commentary' : k] || 0) + 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Commentator selection (the drawer's commentator dropdown). `selection` is a list of commentator keys;
// empty = הכל. Display order is always the canonical rank order, never the tap order.
// ---------------------------------------------------------------------------

/**
 * Expansion (open / closed card) key of a ranked item: the commentator key, prefixed for a quoting card so opening רש"י's
 * quoting card never opens (or closes) its direct one.
 */
function expandKey(r) {
  return r && r.isQuoting ? 'quoting:' + r.key : r ? r.key : '';
}

/** Hebrew texts of the drawer's bulk open / close button (`commentary-toggle-all`). */
const BULK_TOGGLE_TEXT = {
  collapse: { label: 'סגור הכל', a11yLabel: 'סגור את כל המפרשים' },
  expand: { label: 'פתח הכל', a11yLabel: 'פתח את כל המפרשים' },
};

/**
 * State of the drawer's bulk "סגור הכל" / "פתח הכל" button, derived from the cards actually SHOWN (never a separate flag):
 * `isOpen(item)` is the same rule the card uses to render open. Any open card -> `collapse` ("סגור הכל": every shown card
 * folds); every shown card folded (or none shown) -> `expand` ("פתח הכל": every shown card opens). `patch` = the
 * `commentaryStore.setExpanded` overrides for that action (keys by `expandKey`, so a quoting card never touches its
 * direct one). Recomputed on every render: a new paragraph / book / filter / a card tapped by hand is reflected at once.
 */
function bulkToggleState(items, isOpen) {
  const list = items || [];
  let open = 0;
  for (const r of list) if (isOpen(r)) open++;
  const action = open > 0 ? 'collapse' : 'expand';
  const patch = {};
  for (const r of list) patch[expandKey(r)] = action === 'expand';
  return { action, open, total: list.length, label: BULK_TOGGLE_TEXT[action].label, a11yLabel: BULK_TOGGLE_TEXT[action].a11yLabel, patch };
}

/**
 * Cross-reference sections of ranked items, in order: [{ category, label, count }] (one per category present).
 */
function referenceSections(ranked) {
  const at = new Map();
  for (const r of ranked || []) {
    if (!r.isReference) continue;
    const s = at.get(r.category);
    if (s) s.count++;
    else at.set(r.category, { category: r.category, label: r.categoryLabel, order: r.categoryOrder, count: 1 });
  }
  return [...at.values()].sort((a, b) => a.order - b.order).map(({ category, label, count }) => ({ category, label, count }));
}

/**
 * Rows of the commentator dropdown: one per key, in rank order. The commentators come first (a commentator with direct AND
 * quoting cards is listed once, at its direct place; one with quoting cards only keeps its place, flagged); the books that
 * are NOT commentators (parallel works, then cross-references by category) follow in their own labelled part of the list
 * (`isParallel` / `isReference` + `categoryLabel`), so they can be picked too but never pass for commentators.
 */
function pickerItems(ranked) {
  const seen = new Set();
  const commentators = [];
  const others = [];
  for (const r of ranked || []) {
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    (r.isParallel || r.isReference ? others : commentators).push(r);
  }
  return [...commentators, ...others];
}

/**
 * Next selection after a gesture on commentator `key` in the dropdown.
 *   only:   the row's NAME was tapped -> only `key` (replaces any selection; the dropdown closes);
 *   toggle: the row's CHECKBOX was tapped -> `key` in / out of the current set (the dropdown stays open);
 *           from הכל it starts the set with `key`; unchecking the last one is הכל again.
 * An empty result is הכל.
 */
function nextSelection(selection, key, gesture) {
  const sel = selection || [];
  if (gesture === 'only') return [key];
  return sel.includes(key) ? sel.filter((k) => k !== key) : [...sel, key];
}

/**
 * Text of the dropdown trigger: `הכל`, one name (`רש"י`), or the first selected name in canonical order + the count of the
 * others (`רש"י +2`). Keys of commentators absent from this paragraph still count; `nameOf(key)` names them when none
 * of the selection is on this paragraph (else `N מפרשים`).
 */
function selectionLabel(ranked, selection, nameOf) {
  const sel = selection || [];
  if (!sel.length) return 'הכל';
  const here = selectCommentaries(ranked || [], sel);
  const first = here.length ? here[0].displayName : sel.map((k) => (nameOf ? nameOf(k) : null)).find(Boolean);
  if (!first) return `${sel.length} מפרשים`;
  return sel.length === 1 ? first : `${first} +${sel.length - 1}`;
}

/** Ranked items shown for `selection` (canonical order; keys absent from this passage are ignored). */
function selectCommentaries(ranked, selection) {
  const sel = selection || [];
  if (!sel.length) return ranked;
  const want = new Set(sel);
  return ranked.filter((r) => want.has(r.key));
}

/**
 * The commentator selection scoped to the book it was made in. `state` = { selection, bookId } (the book the selection
 * was picked in); `availableKeys` = commentator keys shown for the first paragraph loaded in `bookId`.
 *  - same book (or no selection): unchanged; a paragraph of the same book where the chosen commentators have nothing
 *    keeps the filter (the drawer offers "הצג את כל המפרשים לפסקה זו");
 *  - another book: keys are canonical commentator keys (רש"י on שבת = רש"י on ברכות), so only the keys that exist
 *    in the new book are kept; none left = הכל. A stale filter never leaves the drawer on an empty state just because
 *    the chosen commentator does not exist in the new book.
 * Returns { selection, bookId, changed }.
 */
function scopeSelection(state, bookId, availableKeys) {
  const sel = (state && state.selection) || [];
  const from = state && state.bookId != null ? state.bookId : null;
  if (!sel.length) return { selection: sel, bookId: from, changed: false };
  if (from === bookId) return { selection: sel, bookId, changed: false };
  if (from == null) return { selection: sel, bookId, changed: true };
  const have = new Set(availableKeys || []);
  return { selection: sel.filter((k) => have.has(k)), bookId, changed: true };
}

module.exports = {
  expandKey,
  bulkToggleState,
  BULK_TOGGLE_TEXT,
  referenceSections,
  pickerItems,
  nextSelection,
  selectionLabel,
  scopeSelection,
  selectCommentaries,
  CORE_LISTS,
  CORPUS_LABEL,
  TIERS,
  KINDS,
  kindOf,
  kindCounts,
  commentatorKey,
  commentatorOf,
  findCore,
  detectCorpus,
  eraOf,
  inferCorpus,
  classifyCommentary,
  rankCommentaries,
  defaultExpandedKeys,
  matchesCommentatorQuery,
  filterCommentaries,
};
