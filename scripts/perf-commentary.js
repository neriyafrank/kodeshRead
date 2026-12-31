#!/usr/bin/env node
/**
 * Commentary drawer benchmark (`npm run perf:commentary`): the drawer's open / ‹ › stepping / rapid stepping and the
 * reader's per-window link counts, over a synthetic TWO-STAGE library with Phase 1b `links` populated
 * (scripts/perf/synthCommentary.js: core + extended, up to ~88 commentators on one verse, ~2.7M link rows).
 *
 * Every flow runs the SAME shared modules the app runs (shared/commentary.js, commentaryRank.js, parallelWorks.js,
 * queryCache.js) over node:sqlite, through a router of the two databases. Each query yields one event-loop turn
 * first (expo-sqlite's async API is a native hop per statement), so interleaving of concurrent loads is realistic;
 * `q` = SQL statements issued, the device-relevant number (each one is a JS <-> native round trip on Android).
 *
 *   node scripts/perf-commentary.js [--runs=5] [--code=<checkout>] [--json=<out.json>] [--compare=<before.json>]
 *                                   [--explain] [--rebuild]
 *
 *   --code      load shared/*.js from another checkout (e.g. a `git worktree` of the commit before an optimization)
 *   --explain   EXPLAIN QUERY PLAN of every distinct statement the flows issued (full scans / temp B-trees flagged)
 */
/* global __dirname */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const args = { code: ROOT, runs: 5, json: null, compare: null, explain: false, rebuild: false };
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  if (!m) continue;
  const [, k, v] = m;
  if (k === 'runs') args.runs = Math.max(1, Number(v) || 5);
  else if (k === 'code') args.code = path.resolve(v);
  else if (k === 'json') args.json = path.resolve(v);
  else if (k === 'compare') args.compare = path.resolve(v);
  else if (k === 'explain') args.explain = true;
  else if (k === 'rebuild') args.rebuild = true;
  else throw new Error(`unknown option --${k}`);
}
const app = (mod) => require(path.join(args.code, 'shared', mod));

const origEmit = process.emitWarning;
process.emitWarning = (w, ...r) => (String(w).includes('SQLite') ? undefined : origEmit.call(process, w, ...r));
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = origEmit;

const statements = new Map(); // sql -> { params, file }
let queryCount = 0;
const hop = () => new Promise((resolve) => setImmediate(resolve));

function openDb(file) {
  const raw = new DatabaseSync(file, { readOnly: true });
  let pragmas = 'PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384;';
  try {
    pragmas = app('dbPragmas').READ_ONLY_PRAGMAS.replace(/PRAGMA query_only = ON;/i, '');
  } catch {
    /* older checkout */
  }
  raw.exec(pragmas);
  const prepared = new Map();
  const adapter = {
    all: async (sql, params) => {
      queryCount++;
      if (!statements.has(sql)) statements.set(sql, { params: params || [], file });
      await hop();
      let st = prepared.get(sql);
      if (!st) prepared.set(sql, (st = raw.prepare(sql)));
      return st.all(...(params || []));
    },
  };
  return { raw, adapter };
}

/** A fresh router over core + extended (cold JS caches; the OS file cache stays warm across runs). */
function openLibrary(fx) {
  const { createRouter, EXTENDED_ID_BASE } = app('sources');
  const core = openDb(fx.core);
  const ext = openDb(fx.extended);
  const router = createRouter([
    { name: 'core', adapter: core.adapter, idBase: 0 },
    { name: 'extended', adapter: ext.adapter, idBase: EXTENDED_ID_BASE },
  ]);
  return { router, close: () => (core.raw.close(), ext.raw.close()) };
}

const now = () => Number(process.hrtime.bigint()) / 1e6;
const median = (xs) => {
  const s = xs.slice().sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const results = [];

async function measure(name, fn) {
  const times = [];
  const counts = [];
  let note = '';
  for (let i = 0; i < args.runs + 1; i++) {
    const q0 = queryCount;
    const t0 = now();
    const out = await fn();
    const dt = now() - t0;
    if (i === 0) continue; // priming pass
    times.push(dt);
    counts.push(queryCount - q0);
    if (out) note = String(out);
  }
  results.push({ flow: 'commentary', name, ms: Math.round(median(times) * 100) / 100, q: median(counts), note });
}

async function main() {
  const { ensureCommentaryFixture } = require('./perf/synthCommentary');
  const fx = ensureCommentaryFixture(path.join(ROOT, 'dist', 'perf', 'commentary'), { rebuild: args.rebuild });
  const commentary = app('commentary');
  const rank = app('commentaryRank');
  const parallel = app('parallelWorks');
  const reader = app('reader');
  const { createQueryCache } = app('queryCache');
  const BASE = fx.baseId;
  const probe = new DatabaseSync(fx.core, { readOnly: true });
  const total = probe.prepare('SELECT total_lines FROM books WHERE id = ?').get(BASE).total_lines;
  const verse = (c, v) => 1 + (c - 1) * 31 + 1 + v; // h1, then per chapter: heading + 30 verses
  const links = probe.prepare('SELECT COUNT(*) AS n FROM links').get().n;
  probe.close();
  console.log(`[perf] commentary fixture: core + extended, ${links.toLocaleString('en')}+ link rows in core · runs=${args.runs} · code=${path.relative(ROOT, args.code) || '.'}`);

  /** What CommentaryPane's load does for one paragraph (entries + parallels -> groups -> ranked). */
  const paneLoad = async (router, line, opts) => {
    const [entries, par] = await Promise.all([
      commentary.fetchLinkedEntries(router, BASE, line, opts),
      parallel.findParallels(router, BASE, line).catch(() => null),
    ]);
    const groups = commentary.mergeParallelGroups(commentary.groupLinkedEntries(entries), commentary.parallelGroups(par));
    return rank.rankCommentaries(groups, { context: { title: 'בראשית' } });
  };

  // 1. Opening the drawer on one verse (fresh connections + JS caches).
  for (const [label, line] of [
    ['פרק א פסוק א', verse(1, 1)],
    ['פרק כה פסוק יב', verse(25, 12)],
    ['פרק כה heading (chapter intros)', verse(25, 0)],
  ]) {
    await measure(`open drawer @${label} (cold)`, async () => {
      const lib = openLibrary(fx);
      const ranked = await paneLoad(lib.router, line);
      lib.close();
      return `${ranked.length} commentators, ${ranked.reduce((n, g) => n + g.entries.length, 0)} entries`;
    });
  }
  // 1b. Progressive drawer (shared/commentaryLoad.js): the work before the FIRST frame (every header + the top open cards'
  //     text), vs the full load above. Older checkouts without the module skip it.
  let progressive = null;
  try {
    progressive = app('commentaryLoad');
  } catch {
    /* older checkout */
  }
  if (progressive) {
    for (const [label, line] of [
      ['פרק א פסוק א', verse(1, 1)],
      ['פרק כה פסוק יב', verse(25, 12)],
    ]) {
      await measure(`open drawer @${label}: first frame (progressive, cold)`, async () => {
        const lib = openLibrary(fx);
        let first = null;
        const s = progressive.createCommentaryLoad(lib.router, BASE, line, {
          parallels: () => parallel.findParallels(lib.router, BASE, line),
          context: { title: 'בראשית' },
          yieldFn: async () => {
            first = s.snapshot();
            throw Object.assign(new Error('stale commentary load'), { name: 'StaleLoadError', stale: true }); // stop: first frame only
          },
        });
        await s.start();
        lib.close();
        const g = first.groups;
        return `${g.length} headers, text of ${g.filter((x) => !x.pending).length} (${g.reduce((n, x) => n + x.entries.length, 0)} entries)`;
      });
    }
  }
  // 1c. Background preload while reading (shared/commentaryPreload.js): a tap on a paragraph WITHOUT it (the book is open,
  //     its connection + partner spans warm, this paragraph never loaded) vs the background pass over one screen
  //     (MAX_TARGETS paragraphs: FULL_TARGETS complete, the rest first frames) and a tap on a preloaded paragraph.
  let preloadMod = null;
  try {
    preloadMod = progressive && progressive.createLiveKeys ? app('commentaryPreload') : null;
  } catch {
    /* older checkout */
  }
  if (progressive) {
    // The book is open and the drawer was used once (connection + partner spans warm); each run taps a NEW paragraph.
    const lib = openLibrary(fx);
    await paneLoad(lib.router, verse(30, 1));
    let tap = 0;
    await measure('tap a paragraph while reading, no preload: first frame (warm book)', async () => {
      const line = verse(30, 3 + tap++);
      let first = null;
      const s = progressive.createCommentaryLoad(lib.router, BASE, line, {
        parallels: () => parallel.findParallels(lib.router, BASE, line),
        context: { title: 'בראשית' },
        yieldFn: async () => {
          first = s.snapshot();
          throw Object.assign(new Error('stale commentary load'), { name: 'StaleLoadError', stale: true });
        },
      });
      await s.start();
      return `${first.groups.length} headers, a spinner until then`;
    });
    lib.close();
  }
  if (preloadMod) {
    const rowsOf = async (router, from, to) =>
      commentary.attachLinkCounts(
        Array.from({ length: to - from + 1 }, (_, i) => ({ line_index: from + i, is_heading: 0 })),
        await commentary.fetchLinkCounts(router, BASE, from, to),
      );
    const preloadScreen = async (router, rows, anchorLine, lastLine) => {
      const live = progressive.createLiveKeys();
      const cache = progressive.createCommentaryLoadCache({ maxEntries: 48 });
      const session = (l) =>
        cache.ensure(router, l, () =>
          progressive.createCommentaryLoad(router, BASE, l, {
            isStale: () => !live.has(String(l)),
            parallels: () => parallel.findParallels(router, BASE, l),
            prioritize: (sk) => progressive.framePriority(sk, { bookTitle: 'בראשית', pinned: [], selection: [], expanded: {} }),
            yieldFn: async () => undefined,
          }),
        );
      const at = (l) => rows.findIndex((r) => r.line_index === l);
      const targets = preloadMod.preloadTargets(rows, { anchor: at(anchorLine), last: at(lastLine) });
      const p = preloadMod.createCommentaryPreloader({ live, keyOf: String, session });
      await p.update(targets);
      await p.idle();
      return { p, targets, session, live };
    };
    const plib = openLibrary(fx);
    await paneLoad(plib.router, verse(29, 1));
    let screen = 0;
    await measure(`background preload of one screen (${preloadMod.MAX_TARGETS} paragraphs: ${preloadMod.FULL_TARGETS} complete + first frames), drawer closed`, async () => {
      const c = 34 + 2 * screen++; // a screen never preloaded before
      const rows = await rowsOf(plib.router, verse(c, 1), verse(c + 1, 30));
      const q0 = queryCount;
      const t0 = now();
      const { targets, session } = await preloadScreen(plib.router, rows, verse(c, 3), verse(c, 7));
      const dt = now() - t0;
      const chars = targets.reduce((n, l) => n + session(l).stats().chars, 0);
      return `${targets.length} paragraphs, ${queryCount - q0} statements, ${(dt / targets.length).toFixed(1)} ms each in the background, ${(chars / 1024).toFixed(0)}K chars of text kept`;
    });
    plib.close();
    for (const [label, which] of [
      ['first frame', 'near'],
      ['complete', 'full'],
    ]) {
      let opened = '';
      const lib = openLibrary(fx);
      const rows = await rowsOf(lib.router, verse(32, 1), verse(33, 30));
      const { targets, session, live } = await preloadScreen(lib.router, rows, verse(32, 3), verse(32, 7));
      const line = which === 'full' ? targets[0] : targets[targets.length - 1];
      await measure(`tap a preloaded paragraph: drawer ${label}`, async () => {
        live.set('drawer', [String(line)]);
        const s = session(line);
        const snap = s.snapshot();
        opened = `${snap.groups.length} headers, ready=${snap.ready}, complete=${snap.complete}`;
        return opened;
      });
      lib.close();
    }
  }
  // 2. Stepping › through 15 verses, one at a time (each awaited, like a reader taking a beat per verse).
  await measure('step › 15 verses (sequential, warm connection)', async () => {
    const lib = openLibrary(fx);
    await paneLoad(lib.router, verse(10, 1));
    const t0 = now();
    for (let v = 2; v <= 16; v++) await paneLoad(lib.router, verse(10, v));
    const per = (now() - t0) / 15;
    lib.close();
    return `${per.toFixed(1)} ms / step`;
  });
  // 3. Rapid stepping: 10 taps on › before the first result arrives; time until the LAST paragraph is shown. The pane
  //    keeps a "wanted" key (newer code aborts loads of paragraphs no longer wanted at the next statement).
  await measure('rapid › x10 (time to the last paragraph)', async () => {
    const lib = openLibrary(fx);
    const cache = createQueryCache({ maxEntries: 48 });
    let wanted = '';
    const loads = [];
    for (let v = 1; v <= 10; v++) {
      const key = `${BASE}:${verse(12, v)}`;
      wanted = key;
      loads.push(
        cache.get(lib.router, key, () => paneLoad(lib.router, verse(12, v), { isStale: () => wanted !== key })).catch((e) => (commentary.isStaleError && commentary.isStaleError(e) ? null : Promise.reject(e))),
      );
      await new Promise((resolve) => setTimeout(resolve, 2)); // taps a few ms apart
    }
    const last = await loads[loads.length - 1];
    await Promise.all(loads);
    lib.close();
    return `${last.length} commentators on the last`;
  });
  // 4. Stepping back ‹ over the paragraphs just visited (the pane's per-library LRU).
  await measure('visit 10 verses ›, then step ‹ back over them (back = LRU hits)', async () => {
    const lib = openLibrary(fx);
    const cache = createQueryCache({ maxEntries: 48 });
    for (let v = 1; v <= 10; v++) await cache.get(lib.router, `${verse(14, v)}`, () => paneLoad(lib.router, verse(14, v)));
    const t0 = now();
    for (let v = 10; v >= 1; v--) if (!cache.peek(lib.router, `${verse(14, v)}`)) await cache.get(lib.router, `${verse(14, v)}`, () => paneLoad(lib.router, verse(14, v)));
    const dt = now() - t0;
    lib.close();
    return `the 10 steps back: ${dt.toFixed(2)} ms`;
  });
  // 5. JS only: grouping + ranking of the busiest verse's entries (no SQL).
  {
    const lib = openLibrary(fx);
    const entries = await commentary.fetchLinkedEntries(lib.router, BASE, verse(1, 1));
    lib.close();
    await measure('group + dedupe + rank (JS only, busiest verse)', async () => {
      const ranked = rank.rankCommentaries(commentary.groupLinkedEntries(entries), { context: { title: 'בראשית' } });
      return `${entries.length} entries -> ${ranked.length} cards`;
    });
  }
  // 6. The reader's link counts: first window + 5 forward chunks.
  await measure('reader link counts: first window + 5 chunks', async () => {
    const lib = openLibrary(fx);
    let range = reader.windowAround(verse(20, 1), total);
    let n = (await commentary.fetchLinkCounts(lib.router, BASE, range.from, range.to)).size;
    for (let i = 0; i < 5; i++) {
      const c = reader.nextChunk(range, 'forward', total);
      if (!c) break;
      n += (await commentary.fetchLinkCounts(lib.router, BASE, c.from, c.to)).size;
      range = { from: range.from, to: c.to };
    }
    lib.close();
    return `${n} linked lines`;
  });

  report();
  if (args.explain) explain();
  if (args.json) {
    fs.mkdirSync(path.dirname(args.json), { recursive: true });
    fs.writeFileSync(args.json, JSON.stringify({ fixture: 'synthCommentary', runs: args.runs, results }, null, 2));
    console.log(`[perf] wrote ${path.relative(ROOT, args.json)}`);
  }
}

const pad = (s, n) => (String(s).length >= n ? String(s) : String(s) + ' '.repeat(n - String(s).length));
const lpad = (s, n) => (String(s).length >= n ? String(s) : ' '.repeat(n - String(s).length) + String(s));
const fmt = (ms) => (ms >= 100 ? ms.toFixed(0) : ms >= 10 ? ms.toFixed(1) : ms.toFixed(2));

function report() {
  const before = args.compare && fs.existsSync(args.compare) ? new Map(JSON.parse(fs.readFileSync(args.compare, 'utf8')).results.map((r) => [r.name, r])) : null;
  const w = Math.max(...results.map((r) => r.name.length)) + 2;
  console.log(before ? `\n${pad('', w)}${lpad('before', 10)}${lpad('after', 10)}${lpad('Δ', 8)}  ${lpad('q', 11)}` : `\n${pad('', w)}${lpad('ms', 10)}${lpad('q', 7)}`);
  for (const r of results) {
    const b = before && before.get(r.name);
    if (before) {
      const delta = b ? `${b.ms ? Math.round(((r.ms - b.ms) / b.ms) * 100) : 0}%` : 'new';
      console.log(`${pad(r.name, w)}${lpad(b ? fmt(b.ms) : '—', 10)}${lpad(fmt(r.ms), 10)}${lpad(delta, 8)}  ${lpad(b ? `${b.q}→${r.q}` : r.q, 11)}  ${r.note}`);
    } else console.log(`${pad(r.name, w)}${lpad(fmt(r.ms), 10)}${lpad(r.q, 7)}  ${r.note}`);
  }
  console.log('');
}

function explain() {
  console.log(`── EXPLAIN QUERY PLAN (${statements.size} distinct statements) ──`);
  let flagged = 0;
  const dbs = new Map();
  for (const [sql, { params, file }] of statements) {
    if (!dbs.has(file)) dbs.set(file, new DatabaseSync(file, { readOnly: true }));
    let details;
    try {
      details = dbs.get(file).prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((p) => p.detail);
    } catch (e) {
      details = [`(not explainable: ${e.message})`];
    }
    // A scan of the statement's own VALUES list (the batched keys) is the intended outer loop, not a table scan.
    const bad = details.filter((d) => /^SCAN (?!CONSTANT|\d+-ROW VALUES)/.test(d) || /TEMP B-TREE/.test(d));
    if (bad.length) flagged++;
    console.log(`${bad.length ? '⚠' : '✓'} [${path.basename(file)}] ${sql.replace(/\s+/g, ' ').trim().slice(0, 170)}`);
    for (const d of details) console.log(`     ${/^SCAN (?!CONSTANT|\d+-ROW VALUES)|TEMP B-TREE/.test(d) ? '⚠ ' : ''}${d}`);
  }
  for (const db of dbs.values()) db.close();
  console.log(`\n${flagged} statement(s) with a full scan or temp B-tree.\n`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
