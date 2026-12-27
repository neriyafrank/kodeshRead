/**
 * Text of search results that were streamed without it (shared/searchStream.js `textRows`): a result card asks for
 * its paragraph when it is drawn, and the requests of one frame are read together, ONE statement per owning
 * database (`WHERE id IN (...)`, primary-key seeks). A bounded LRU keeps the texts of the cards around the screen,
 * so scrolling back never re-reads them, while a 40,000-row result never holds 40,000 paragraphs in memory.
 *
 *   createResultTextLoader(db, { max?, schedule? })
 *     peek(row)       the text, synchronously, when the row carries it or it is cached (else undefined)
 *     load(row)       Promise<string> (the batched read; '' for a paragraph that is gone)
 *     subscribe(fn)   fn() after every batch that delivered texts; returns the unsubscribe function
 *
 * Shared by the app (src/services/resultText.ts, one loader per library generation) and scripts/selftest.js.
 */
'use strict';

const { adapterForBook } = require('./sources');

/** Texts kept (about 15 screens of cards). */
const RESULT_TEXT_CACHE = 600;
/** Ids per statement (well under SQLite's bound-parameter limit). */
const IDS_PER_QUERY = 400;

const nextTick = (fn) => setTimeout(fn, 0);

function createResultTextLoader(db, opts) {
  const o = opts || {};
  const max = Math.max(1, o.max || RESULT_TEXT_CACHE);
  const schedule = o.schedule || nextTick;
  const cache = new Map(); // id -> text (insertion order = LRU order)
  const waiting = new Map(); // id -> { row, resolvers: [] }
  const inflight = new Map(); // id -> Promise<string>
  const listeners = new Set();
  let scheduled = false;

  const touch = (id, text) => {
    cache.delete(id);
    cache.set(id, text);
    while (cache.size > max) cache.delete(cache.keys().next().value);
  };

  function peek(row) {
    if (row && typeof row.display_text === 'string') return row.display_text;
    if (!row || !cache.has(row.id)) return undefined;
    const t = cache.get(row.id);
    touch(row.id, t);
    return t;
  }

  async function flush() {
    scheduled = false;
    const batch = [...waiting.values()];
    waiting.clear();
    const byAdapter = new Map();
    for (const w of batch) {
      const a = adapterForBook(db, w.row.book_id);
      let list = byAdapter.get(a);
      if (!list) byAdapter.set(a, (list = []));
      list.push(w);
    }
    await Promise.all(
      [...byAdapter].map(async ([a, list]) => {
        for (let i = 0; i < list.length; i += IDS_PER_QUERY) {
          const part = list.slice(i, i + IDS_PER_QUERY);
          let texts = new Map();
          let error = null;
          try {
            const rows = await a.all(`SELECT id, display_text FROM paragraphs WHERE id IN (${part.map(() => '?').join(', ')})`, part.map((w) => w.row.id));
            texts = new Map(rows.map((r) => [Number(r.id), String(r.display_text || '')]));
          } catch (e) {
            error = e;
          }
          for (const w of part) {
            inflight.delete(w.row.id);
            if (error) {
              for (const r of w.resolvers) r.reject(error);
              continue;
            }
            const t = texts.get(Number(w.row.id)) || '';
            touch(w.row.id, t);
            for (const r of w.resolvers) r.resolve(t);
          }
        }
      }),
    );
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // a broken listener never stops the others
      }
    }
  }

  function load(row) {
    const known = peek(row);
    if (known !== undefined) return Promise.resolve(known);
    if (inflight.has(row.id)) return inflight.get(row.id);
    const p = new Promise((resolve, reject) => {
      let w = waiting.get(row.id);
      if (!w) waiting.set(row.id, (w = { row, resolvers: [] }));
      w.resolvers.push({ resolve, reject });
    });
    inflight.set(row.id, p);
    p.catch(() => undefined);
    if (!scheduled) {
      scheduled = true;
      schedule(() => void flush());
    }
    return p;
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { peek, load, subscribe, size: () => cache.size };
}

module.exports = { RESULT_TEXT_CACHE, IDS_PER_QUERY, createResultTextLoader };
