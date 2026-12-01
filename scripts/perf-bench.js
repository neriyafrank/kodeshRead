#!/usr/bin/env node
/**
 * Repeatable performance benchmark of the four core flows (`npm run perf:bench`):
 *
 *   1. Library      open (connection + book index + FTS probe), catalog (cache miss = pairing + trees, cache hit =
 *                   snapshot restore), column navigation, live filter keystrokes, Quick Jump alias warm-up
 *   2. Daily study  schedule (offline calendar), resolution against the library (cold / warm / cached = returning
 *                   to Home), and the jump: the reader's first window at every resolved target
 *   3. Reader       small / medium / very large book: first window at the start and deep inside (Time to First
 *                   Text), scrolling (10 forward chunks), and the background work started on open
 *   4. Quick Jump   shortcut lookups ("שבת ב:", "רמב\"ם מלכים ז", ...), per-keystroke autocomplete, deep jump-to-line
 *
 * Every flow calls the SAME shared modules the app runs (shared/*.js) over node:sqlite, with the connection PRAGMAs of
 * the app's read-only library connections (shared/dbPragmas.js).
 *
 *   cold  a fresh connection (empty SQLite page cache) and fresh JS caches (new adapter / router / book index)
 *   warm  the same connection and caches, called again
 * Each number is the median of --runs runs (after one unmeasured priming pass, so the OS file cache is warm for
 * both phases of a before / after comparison). `q` = SQL statements issued by the flow.
 *
 * Database: by default a deterministic synthetic FULL-SCALE library (scripts/perf/synthLibrary.js: every book path
 * of otzaria_index_only.txt, ~7,700 books / 3.7M paragraphs / 1.7M TOC nodes, plus the real sample books), built
 * once into dist/perf/ (git-ignored, ~2 minutes) and reused. `--db=<file>` benchmarks any library file instead (a
 * downloaded core_library.db, or assets/db/library.db).
 *
 *   node scripts/perf-bench.js [--runs=5] [--db=<file>] [--code=<checkout>] [--rebuild] [--explain] [--json=<out.json>]
 *                              [--compare=<baseline.json>] [--date=2026-12-01] [--only=library,daily,reader,quickjump]
 *
 *   --explain   EXPLAIN QUERY PLAN of every distinct statement the flows issued; flags full scans, temp B-trees and
 *               unindexed LIKE (exit code stays 0: it is a report)
 *   --compare   prints Before / After / Δ against a --json file of an earlier run
 *   --code      load the app modules (shared/*.js) from another checkout, e.g. a `git worktree` of the commit
 *               before an optimization: the same benchmark and database measure the old code
 *               (git worktree add dist/perf/before <commit> && npm run perf:bench -- --code=dist/perf/before)
 *
 * The commentary drawer (open / ‹ › stepping / rapid stepping over a two-stage library with Phase 1b links) has its own
 * benchmark: `npm run perf:commentary` (scripts/perf-commentary.js, same --code / --json / --compare / --explain).
 */
/* global __dirname */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
/** Root of the app modules under test (--code). */
let CODE = ROOT;
const app = (mod) => require(path.join(CODE, 'shared', mod));
const PERF_DIR = path.join(ROOT, 'dist', 'perf');

// --- CLI ---------------------------------------------------------------------------------------------------------
const args = { code: null, runs: 5, db: null, rebuild: false, explain: false, json: null, compare: null, date: '2026-12-01', only: null };
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  if (!m) continue;
  const [, k, v] = m;
  if (k === 'runs') args.runs = Math.max(1, Number(v) || 5);
  else if (k === 'db') args.db = path.resolve(v);
  else if (k === 'code') args.code = path.resolve(v);
  else if (k === 'rebuild') args.rebuild = true;
  else if (k === 'explain') args.explain = true;
  else if (k === 'json') args.json = path.resolve(v);
  else if (k === 'compare') args.compare = path.resolve(v);
  else if (k === 'date') args.date = v;
  else if (k === 'only') args.only = new Set(v.split(','));
  else throw new Error(`unknown option --${k}`);
}
if (args.code) CODE = args.code;

// node:sqlite prints an ExperimentalWarning once: keep the report clean.
const origEmit = process.emitWarning;
process.emitWarning = (w, ...r) => (String(w).includes('SQLite') ? undefined : origEmit.call(process, w, ...r));
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = origEmit;

// --- the synthetic library ----------------------------------------------------------------------------------------
function ensureSyntheticDb() {
  const synth = require('./perf/synthLibrary');
  const dbFile = path.join(PERF_DIR, 'perf_library.db');
  const stamp = path.join(PERF_DIR, 'perf_library.version');
  const want = `gen=${synth.GENERATOR_VERSION}`;
  if (!args.rebuild && fs.existsSync(dbFile) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === want) return dbFile;
  fs.mkdirSync(PERF_DIR, { recursive: true });
  const src = path.join(PERF_DIR, 'src');
  console.log('[perf] generating the synthetic full-scale library (one-time, ~2 minutes)…');
  const t = Date.now();
  const info = synth.writeSyntheticLibrary(ROOT, src);
  console.log(`[perf]   ${info.books} books, ${(info.bytes / 1048576).toFixed(0)} MB of text`);
  // --lean: like the cloud release (no ingestion-only tables).
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-db.js'), `--source=${src}`, `--out=${dbFile}`, '--lean'], { stdio: ['ignore', 'ignore', 'inherit'] });
  fs.rmSync(src, { recursive: true, force: true });
  fs.writeFileSync(stamp, want);
  console.log(`[perf]   built ${path.relative(ROOT, dbFile)} in ${((Date.now() - t) / 1000).toFixed(0)}s`);
  return dbFile;
}

// --- instrumentation ------------------------------------------------------------------------------------------------
const statements = new Map(); // sql -> { params, flows: Set }
let currentFlow = '';
let queryCount = 0;

let PRAGMAS = '';
try {
  PRAGMAS = app('dbPragmas').READ_ONLY_PRAGMAS;
} catch {
  PRAGMAS = 'PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384;';
}

/** A read-only connection with the app's PRAGMAs, as a shared/*.js adapter (and a router of one core source). */
function openLibrary(file, opts) {
  const missExactPaths = !!(opts && opts.missExactPaths);
  const raw = new DatabaseSync(file, { readOnly: true });
  raw.exec(PRAGMAS.replace(/PRAGMA query_only = ON;/i, '')); // node:sqlite readOnly already refuses writes
  const prepared = new Map();
  const adapter = {
    all: async (sql, params) => {
      queryCount++;
      // A library whose file paths carry another top folder (an on-device build of a parent folder): no exact hit.
      if (missExactPaths && /WHERE file_path IN \(/.test(sql)) return [];
      if (!statements.has(sql)) statements.set(sql, { params: params || [], flows: new Set() });
      statements.get(sql).flows.add(currentFlow);
      let st = prepared.get(sql);
      if (!st) {
        st = raw.prepare(sql);
        prepared.set(sql, st);
      }
      return st.all(...(params || []));
    },
  };
  const { createRouter } = app('sources');
  const router = createRouter([{ name: 'core', adapter, idBase: 0 }]);
  return { raw, adapter, router, close: () => raw.close() };
}

const now = () => Number(process.hrtime.bigint()) / 1e6;
const median = (xs) => {
  const s = xs.slice().sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

const results = []; // { flow, name, ms, q, note }
function record(flow, name, ms, q, note) {
  results.push({ flow, name, ms: Math.round(ms * 100) / 100, q, note: note || '' });
}

/**
 * Runs `fn(ctx)` --runs times and records the median. `ctx` = { lib, index } prepared by `setup()` per run (cold) or
 * once (warm). fn returns an optional note.
 */
async function measure(flow, name, setup, fn, { warm = false } = {}) {
  currentFlow = `${flow}:${name}`;
  const times = [];
  const counts = [];
  let note = '';
  let ctx = warm ? await setup() : null;
  if (warm) await fn(ctx); // the first call warms the caches: not measured
  for (let i = 0; i < args.runs + 1; i++) {
    if (!warm) ctx = await setup();
    const q0 = queryCount;
    const t0 = now();
    const out = await fn(ctx);
    const dt = now() - t0;
    if (!warm && ctx.lib) ctx.lib.close();
    if (i === 0 && !warm) continue; // priming pass
    times.push(dt);
    counts.push(queryCount - q0);
    if (out) note = String(out);
  }
  if (warm && ctx.lib) ctx.lib.close();
  record(flow, name, median(times), median(counts), note);
}

// --- flows ---------------------------------------------------------------------------------------------------------
async function main() {
  const dbFile = args.db || ensureSyntheticDb();
  const quickJump = app('quickJump');
  const { hasFts5 } = app('search');
  const { loadCatalogCached } = app('catalogCache');
  const libraryCatalog = app('libraryCatalog');
  const daily = app('dailyLearning');
  const reader = app('reader');
  const commentary = app('commentary');
  const vocalization = app('vocalization');
  const parallel = app('parallelWorks');
  const torah = app('torahParshiot');
  const tocColumns = app('tocColumns');
  const dailyCache = typeof daily.createDailyLearningCache === 'function' ? daily.createDailyLearningCache : null;

  const probe = new DatabaseSync(dbFile, { readOnly: true });
  const stats = probe.prepare("SELECT (SELECT COUNT(*) FROM books) AS books, (SELECT COUNT(*) FROM toc_nodes) AS toc, (SELECT MAX(id) FROM paragraphs) AS paras").get();
  const byTitle = (t) => probe.prepare('SELECT id, title, total_lines FROM books WHERE title = ? ORDER BY id LIMIT 1').get(t);
  const books = {
    small: byTitle('משנה שבת') || probe.prepare('SELECT id, title, total_lines FROM books ORDER BY total_lines LIMIT 1').get(),
    medium: byTitle('שבת') || probe.prepare('SELECT id, title, total_lines FROM books ORDER BY total_lines DESC LIMIT 1 OFFSET 1').get(),
    large: probe.prepare('SELECT id, title, total_lines FROM books ORDER BY total_lines DESC LIMIT 1').get(),
  };
  probe.close();
  const date = (() => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(args.date);
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  })();
  console.log(`[perf] ${path.relative(ROOT, dbFile) || dbFile}: ${stats.books} books, ${stats.paras} paragraphs, ${stats.toc} TOC nodes · runs=${args.runs} · date=${args.date}`);
  console.log(`[perf] reader books: small "${books.small.title}" (${books.small.total_lines}), medium "${books.medium.title}" (${books.medium.total_lines}), large "${books.large.title}" (${books.large.total_lines})`);

  const fresh = async ({ aliases = false, warmed = false, missExactPaths = false } = {}) => {
    const lib = openLibrary(dbFile, { missExactPaths });
    const index = await quickJump.loadBookIndex(lib.router, { lazyAliases: true });
    if (aliases || warmed) await index.ensureAliases();
    if (warmed) await quickJump.warmQuickJump(index);
    return { lib, index };
  };
  const want = (f) => !args.only || args.only.has(f);

  // The reader's first window (BookReader.loadRows over windowAround): rows + link counts in parallel.
  const openWindow = async (lib, bookId, total, line) => {
    const range = reader.windowAround(line, total);
    const [rows, counts] = await Promise.all([reader.fetchRange(lib.router, bookId, range.from, range.to), commentary.fetchLinkCounts(lib.router, bookId, range.from, range.to)]);
    return commentary.attachLinkCounts(rows, counts);
  };

  // 1. Library -----------------------------------------------------------------------------------------------------
  if (want('library')) {
    await measure('library', 'open (connection + book index + FTS probe)', async () => ({}), async (ctx) => {
      ctx.lib = openLibrary(dbFile);
      const [index] = await Promise.all([quickJump.loadBookIndex(ctx.lib.router, { lazyAliases: true }), hasFts5(ctx.lib.router)]);
      return `${index.books.size} books`;
    });
    await measure('library', 'catalog: cache miss (pairing + trees)', () => fresh(), async ({ lib }) => {
      const c = await loadCatalogCached(lib.router, { stages: 'perf' });
      return `${c.sections.length} sections`;
    });
    const store = { text: null, read: async () => store.text, write: async (t) => void (store.text = t) };
    {
      const lib = openLibrary(dbFile);
      await loadCatalogCached(lib.router, { stages: 'perf', store });
      lib.close();
    }
    await measure('library', 'catalog: cache hit (snapshot restore)', () => fresh(), async ({ lib }) => {
      await loadCatalogCached(lib.router, { stages: 'perf', store });
      return `${(store.text.length / 1048576).toFixed(2)} MB snapshot`;
    });
    const navLib = openLibrary(dbFile);
    const catalog = await loadCatalogCached(navLib.router, { stages: 'perf', store });
    navLib.close();
    await measure('library', 'tree navigation (every section, 3 levels + commentaries)', async () => ({}), async () => {
      let rows = 0;
      const walk = (nodes, depth) => {
        for (const n of nodes) {
          rows++;
          if (n.kind === 'section' && n.children && depth < 3) walk(n.children, depth + 1);
          else if (n.kind === 'book' && n.bookId != null) rows += catalog.commentariesOf(n.bookId).length;
        }
      };
      walk(catalog.sections, 0);
      walk(catalog.commentarySections, 0);
      return `${rows} rows`;
    });
    const keystrokes = ['ש', 'שב', 'שבת', 'רמב"ם', 'משנה ברורה', 'רש"י על'];
    for (const q of keystrokes) {
      // First use of a query on a freshly restored catalog (no matcher cache; name keys memoized per title string).
      const setup = async () => {
        libraryCatalog.titleMatcher(`__reset__${Math.random()}`);
        return { catalog: libraryCatalog.catalogFromSnapshot(JSON.parse(store.text).snapshot) };
      };
      await measure('library', `filter "${q}" (keystroke)`, setup, async ({ catalog: c }) => `${libraryCatalog.treeBookIds(libraryCatalog.filterTree(c.sections, q)).length} books`);
    }
    await measure('library', 'Quick Jump warm-up (aliases + abbreviation index)', () => fresh(), async ({ index }) => {
      await index.ensureAliases();
      await quickJump.warmQuickJump(index);
      return `${index.byAlias.size} aliases`;
    });
  }

  // 2. Daily study ------------------------------------------------------------------------------------------------------
  if (want('daily')) {
    await measure('daily', 'schedule (offline calendar)', async () => ({}), async () => {
      const s = daily.computeDailyLearning(date, { il: true });
      return s.items.map((i) => i.key).join(',');
    });
    const schedule = daily.computeDailyLearning(date, { il: true });
    let resolved = null;
    await measure('daily', 'resolve cards (cold)', () => fresh(), async ({ lib }) => {
      resolved = await daily.resolveDailyLearning(lib.router, schedule);
      const t = resolved.items.flatMap((i) => i.targets);
      return `${t.filter((x) => x.available).length}/${t.length} targets`;
    });
    await measure('daily', 'resolve cards (cold, paths not exact: fallback lookup)', () => fresh({ missExactPaths: true }), async ({ lib }) => {
      const r = await daily.resolveDailyLearning(lib.router, schedule);
      const t = r.items.flatMap((i) => i.targets);
      return `${t.filter((x) => x.available).length}/${t.length} targets`;
    });
    await measure(
      'daily',
      'resolve cards (warm connection)',
      () => fresh(),
      async ({ lib }) => {
        await daily.resolveDailyLearning(lib.router, schedule);
      },
      { warm: true },
    );
    // Returning to Home: the app's per-(generation, date, location) cache.
    if (dailyCache) {
      await measure(
        'daily',
        'return to Home (cached)',
        async () => {
          const ctx = await fresh();
          ctx.cache = dailyCache();
          await ctx.cache.load(ctx.lib.router, 1, date, true, ctx.index);
          return ctx;
        },
        async ({ cache, lib }) => (cache.peek(lib.router, 1, date, true) ? 'sync peek: rendered on the first frame' : 'MISS'),
        { warm: true },
      );
    } else {
      await measure(
        'daily',
        'return to Home (cached)',
        async () => {
          const ctx = await fresh();
          ctx.cache = new Map([['k', daily.resolveDailyLearning(ctx.lib.router, schedule)]]);
          await ctx.cache.get('k');
          return ctx;
        },
        async ({ cache }) => {
          await cache.get('k');
          return 'promise: first frame shows "טוען…", cards on the next render';
        },
        { warm: true },
      );
    }
    const targets = resolved.items.flatMap((i) => i.targets.filter((t) => t.available).map((t) => ({ ...t, item: i.key })));
    for (const t of targets) {
      await measure('daily', `jump → reader first window: ${t.item} ${t.label}`, () => fresh(), async ({ lib, index }) => {
        const b = index.books.get(t.bookId);
        const rows = await openWindow(lib, t.bookId, b.totalLines, t.line);
        return `line ${t.line}, ${rows.length} rows`;
      });
    }
  }

  // 3. Reader -------------------------------------------------------------------------------------------------------------
  if (want('reader')) {
    for (const [size, b] of Object.entries(books)) {
      const deep = Math.max(1, Math.floor(b.total_lines * 0.82));
      for (const [where, line] of [
        ['start', 1],
        ['deep', deep],
      ]) {
        if (size === 'small' && where === 'deep') continue;
        await measure('reader', `${size}: first window @${line} (cold)`, () => fresh(), async ({ lib }) => `${(await openWindow(lib, b.id, b.total_lines, line)).length} rows`);
        await measure('reader', `${size}: first window @${line} (warm)`, () => fresh(), async ({ lib }) => void (await openWindow(lib, b.id, b.total_lines, line)), { warm: true });
      }
      await measure('reader', `${size}: scroll 10 chunks forward`, () => fresh(), async ({ lib }) => {
        let range = reader.windowAround(1, b.total_lines);
        let n = 0;
        for (let i = 0; i < 10; i++) {
          const c = reader.nextChunk(range, 'forward', b.total_lines);
          if (!c) break;
          const [rows, counts] = await Promise.all([reader.fetchRange(lib.router, b.id, c.from, c.to), commentary.fetchLinkCounts(lib.router, b.id, c.from, c.to)]);
          commentary.attachLinkCounts(rows, counts);
          range = { from: range.from, to: c.to };
          n++;
        }
        return `${n} chunks`;
      });
      // What the reader starts on open besides its window (app's current call paths; older code ignores the extra
      // options): the nikud / taamim scan of the reading toggles and the parallel-family check of the drawer.
      await measure('reader', `${size}: background work on open (vocalization + parallel check)`, () => fresh(), async ({ lib, index }) => {
        const info = index.books.get(b.id);
        const scan = vocalization.scanBookVocalizationSql || vocalization.scanBookVocalization;
        const voc = await scan(lib.router, b.id, { totalLines: info.totalLines });
        const member = await parallel.parallelMember(lib.router, b.id, { book: info });
        const chumash = torah.chumashBookOf(info.title, info.categoryPath);
        if (chumash) await torah.chumashVerseLines(lib.router, b.id);
        return `nikud=${voc.hasNikud} taamim=${voc.hasTaamim} parallel=${member ? member.family : '-'}`;
      });
      await measure('reader', `${size}: TOC drawer load`, () => fresh(), async ({ lib }) => {
        const nodes = await lib.router.forBook(b.id).all('SELECT id, parent_id, level, title, ref_key, start_line FROM toc_nodes WHERE book_id = ? ORDER BY start_line, level', [b.id]);
        tocColumns.buildTocTree(nodes);
        return `${nodes.length} nodes`;
      });
    }
  }

  // 4. Quick Jump ---------------------------------------------------------------------------------------------------------
  if (want('quickjump')) {
    const queries = ['שבת ב:', 'רמב"ם מלכים ז', 'שוע אוח כה ה', 'בראשית א ג', 'ברכות ב.', 'וישלח שני', `${books.large.title} תתקצט ה`];
    for (const q of queries) {
      const label = (r) => (r[0] ? `${r[0].bookTitle} → ${r[0].targetLine}${r[0].complete ? '' : ' (partial)'}` : 'no result');
      await measure('quickjump', `"${q}" (cold)`, () => fresh({ aliases: true }), async ({ lib, index }) => label(await quickJump.resolveReference(lib.router, index, q)));
      await measure('quickjump', `"${q}" (warm)`, () => fresh({ aliases: true }), async ({ lib, index }) => void (await quickJump.resolveReference(lib.router, index, q)), { warm: true });
    }
    for (const [q, warmed] of [
      ['שבת ב:', false],
      ['רמב"ם מלכים ז', false],
      ['שבת ב:', true],
      ['רמב"ם מלכים ז', true],
      ['שוע אוח כה ה', true],
    ]) {
      const what = warmed ? 'after warm-up' : 'before warm-up';
      await measure('quickjump', `typing "${q}" ${what} (sum of keystrokes)`, () => fresh({ aliases: true, warmed }), async ({ lib, index }) => {
        let worst = 0;
        for (let i = 1; i <= q.length; i++) {
          const t = now();
          await quickJump.resolveReference(lib.router, index, q.slice(0, i));
          worst = Math.max(worst, now() - t);
        }
        return `${q.length} keystrokes, worst ${worst.toFixed(1)}ms`;
      });
    }
    const deepQ = `${books.large.title} תתקצט ה`;
    await measure('quickjump', `deep jump: "${deepQ}" → reader first window`, () => fresh({ aliases: true }), async ({ lib, index }) => {
      const [r] = await quickJump.resolveReference(lib.router, index, deepQ);
      const rows = await openWindow(lib, r.bookId, index.books.get(r.bookId).totalLines, r.targetLine);
      return `line ${r.targetLine}, ${rows.length} rows`;
    });
  }

  report();
  if (args.explain) explain(dbFile);
  if (args.json) {
    fs.mkdirSync(path.dirname(args.json), { recursive: true });
    fs.writeFileSync(args.json, JSON.stringify({ db: path.basename(dbFile), runs: args.runs, date: args.date, results }, null, 2));
    console.log(`[perf] wrote ${path.relative(ROOT, args.json)}`);
  }
}

// --- output ----------------------------------------------------------------------------------------------------------
const pad = (s, n) => (String(s).length >= n ? String(s) : String(s) + ' '.repeat(n - String(s).length));
const lpad = (s, n) => (String(s).length >= n ? String(s) : ' '.repeat(n - String(s).length) + String(s));
const fmt = (ms) => (ms >= 100 ? ms.toFixed(0) : ms >= 10 ? ms.toFixed(1) : ms.toFixed(2));

function report() {
  const before = args.compare && fs.existsSync(args.compare) ? new Map(JSON.parse(fs.readFileSync(args.compare, 'utf8')).results.map((r) => [`${r.flow}|${r.name}`, r])) : null;
  let flow = '';
  const w = Math.min(78, Math.max(...results.map((r) => r.name.length)) + 2);
  for (const r of results) {
    if (r.flow !== flow) {
      flow = r.flow;
      console.log(`\n── ${flow} ${'─'.repeat(Math.max(0, w + 18 - flow.length))}`);
      console.log(before ? `${pad('', w)}${lpad('before', 10)}${lpad('after', 10)}${lpad('Δ', 9)}  ${lpad('q', 9)}` : `${pad('', w)}${lpad('ms', 10)}${lpad('q', 6)}`);
    }
    const b = before && before.get(`${r.flow}|${r.name}`);
    if (before) {
      const delta = b ? `${b.ms ? Math.round(((r.ms - b.ms) / b.ms) * 100) : 0}%` : 'new';
      const q = b ? `${b.q}→${r.q}` : String(r.q);
      console.log(`${pad(r.name, w)}${lpad(b ? fmt(b.ms) : '—', 10)}${lpad(fmt(r.ms), 10)}${lpad(delta, 9)}  ${lpad(q, 9)}  ${r.note}`);
    } else console.log(`${pad(r.name, w)}${lpad(fmt(r.ms), 10)}${lpad(r.q, 6)}  ${r.note}`);
  }
  console.log('');
}

/** EXPLAIN QUERY PLAN of every distinct statement the flows issued. */
function explain(dbFile) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  console.log(`── EXPLAIN QUERY PLAN (${statements.size} distinct statements) ──────────────────────────────────`);
  let flagged = 0;
  for (const [sql, { params, flows }] of statements) {
    let plan;
    try {
      plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
    } catch (e) {
      plan = [{ detail: `(not explainable: ${e.message})` }];
    }
    const details = plan.map((p) => p.detail);
    const bad = details.filter((d) => /^SCAN (?!CONSTANT)/.test(d) || /TEMP B-TREE/.test(d));
    const likeHint = /\bLIKE\s+\?/i.test(sql) && bad.length ? ' (unindexed LIKE)' : '';
    if (bad.length) flagged++;
    console.log(`${bad.length ? '⚠' : '✓'} [${[...flows].map((f) => f.split(':')[0]).filter((v, i, a) => a.indexOf(v) === i).join(',')}] ${sql.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
    for (const d of details) console.log(`     ${/^SCAN (?!CONSTANT)|TEMP B-TREE/.test(d) ? '⚠ ' : ''}${d}${/^SCAN/.test(d) ? likeHint : ''}`);
  }
  console.log(`\n${flagged} statement(s) with a full scan or temp B-tree.\n`);
  db.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
