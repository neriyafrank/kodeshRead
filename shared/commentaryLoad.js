/**
 * Progressive (viewport-first) loading of one paragraph's commentary drawer, shared by CommentaryPane and
 * scripts/selftest.js. Pure JS over a LibraryDb (shared/sources.js router or a plain adapter).
 *
 * A full load (shared/commentary.js fetchLinkedEntries + parallelWorks.findParallels) reads the text of EVERY linked
 * commentator (64+ cards on a busy verse) before anything is drawn, and the drawer then mounted all of it in one commit.
 * Here the same work is split:
 *
 *   phase 1 (first paint)  planLinkedEntries with book titles (which commentators, their blocks / scope / link type: no
 *                          paragraph text) -> header-only `pending` groups -> `prioritize(skeleton)` picks the books
 *                          the first frame shows open (pins + the top expanded cards, or the active chip selection) ->
 *                          only their text is read. One snapshot is emitted: the title counts, the chip bar and every
 *                          card header can render, the open cards have their text.
 *   phase 2 (background)   after `yieldFn` (the app: the next painted frame), the parallel works and the remaining books,
 *                          `batchBooks` per statement batch, one snapshot per batch. `want(ids)` (a chip tap, a card
 *                          opened) reads those books at once, ahead of the queue.
 *
 * `isStale()` true (the drawer stepped to another paragraph) stops the work at its next statement: the session PAUSES
 * (plan + loaded books kept) and `start()` resumes where it stopped when the paragraph is wanted again.
 * Once complete, `snapshot().groups` is exactly what the full load gives:
 *   mergeParallelGroups(groupLinkedEntries(fetchLinkedEntries(...)), parallelGroups(findParallels(...)))
 * (every rule of commentary.js works within one book, so per-book loading cannot change a group; selftest-checked).
 * No vocalization (niqqud / te'amim) detection runs on this path: the drawer only applies the user's display toggles to
 * the entries it renders (shared/reader.js prepareDisplayText, memoized per entry).
 */
'use strict';

const commentary = require('./commentary');
const { normalizeHebrew } = require('./hebrew');

/** Books whose text the first frame needs at most, by default (the expanded cards at the top of the drawer). */
const FIRST_BOOKS = 3;
/** Books read per background batch (one block statement + one explicit-link statement per owning database). */
const BATCH_BOOKS = 16;

const dupName = (s) => normalizeHebrew(s || '', { keepPunctuation: false });

/**
 * Default priority (no drawer state): the commentaryRank order and its default-open cards (pins + top 3).
 * -> { first: book ids for the first frame, order: every book id, display order }.
 */
function defaultPrioritize(skeleton, o) {
  const rank = require('./commentaryRank');
  const ranked = rank.rankCommentaries(skeleton, { pinned: o.pinned || [], context: o.context });
  const open = rank.defaultExpandedKeys(ranked);
  const limit = o.firstBooks != null ? o.firstBooks : FIRST_BOOKS;
  return { first: ranked.filter((g) => open.has(g.key)).slice(0, limit).map((g) => g.bookId), order: ranked.map((g) => g.bookId) };
}

/** Cards whose text the drawer's first frame reads (the top of the drawer: an open card usually fills the visible area). */
const FRAME_BOOKS = 2;

/**
 * The drawer's first-frame priority (CommentaryPane and the reader's background preload use the SAME one, so a preloaded
 * paragraph opens with exactly the cards the drawer would open): the active dropdown selection, else the cards that will be
 * open at the top of the drawer (⭐ pins + the default top cards, the user's own open / close choices), at most FRAME_BOOKS;
 * the rest (collapsed cards, off-screen ones, parallels) loads after that frame. Rank order is the background order too.
 * @param p { bookTitle?, pinned: string[], selection: string[], expanded: Record<string, boolean> }
 */
function framePriority(skeleton, p) {
  const rank = require('./commentaryRank');
  const ranked = rank.rankCommentaries(skeleton, { pinned: p.pinned || [], context: { title: p.bookTitle } });
  const order = ranked.map((g) => g.bookId);
  const selection = p.selection || [];
  const chosen = selection.length ? rank.selectCommentaries(ranked, selection) : [];
  if (chosen.length) return { first: chosen.map((g) => g.bookId), order };
  const open = rank.defaultExpandedKeys(ranked);
  const expanded = p.expanded || {};
  const first = ranked.filter((g) => expanded[rank.expandKey(g)] ?? open.has(rank.expandKey(g))).slice(0, FRAME_BOOKS);
  return { first: first.map((g) => g.bookId), order };
}

/**
 * @param db       LibraryDb
 * @param options  { isStale?, parallels?: () => Promise<ParallelResult|null>, prioritize?: (skeleton) => { first, order? },
 *                   parallelsFirst?: () => boolean, yieldFn?: () => Promise, batchBooks?, firstBooks?, pinned?, context? }
 */
function createCommentaryLoad(db, bookId, line, options) {
  const o = options || {};
  const key = `${bookId}:${line}`;
  const batchBooks = Math.max(1, o.batchBooks || BATCH_BOOKS);
  const opts = { isStale: o.isStale };
  let plan = null;
  /** Loaded books: id -> their entries (possibly none). */
  const loaded = new Map();
  const inflight = new Set();
  const jobs = new Set();
  /** undefined = parallels not read yet. */
  let par;
  let parJob = null;
  let firstDone = false;
  let status = 'idle'; // idle | running | paused | complete | failed
  let error = null;
  let order = [];
  const urgent = [];
  let running = null;
  let snap = null;
  let version = 0;
  const listeners = new Set();
  const stats = { firstBooks: [], batches: 0, parallelsInFirst: false };
  /** Someone wants the WHOLE paragraph (the drawer); false while only a background preload asked for its first frame. */
  let full = false;

  const emit = () => {
    snap = null;
    version++;
    for (const fn of [...listeners]) fn();
  };

  function snapshot() {
    if (snap) return snap;
    const ready = firstDone;
    let groups = [];
    if (plan && ready) {
      const entries = [];
      for (const list of loaded.values()) for (const e of list) entries.push(e);
      groups = commentary.groupLinkedEntries(entries, commentary.pendingGroups(plan, new Set(loaded.keys())));
      if (par !== undefined) groups = commentary.mergeParallelGroups(groups, commentary.parallelGroups(par));
    }
    snap = {
      key,
      bookId,
      line,
      ready,
      complete: status === 'complete',
      status,
      error: status === 'failed' ? error : null,
      groups,
      coordinate: par && par.coordinate ? par.coordinate.label : null,
      parallelsLoaded: par !== undefined,
      version,
    };
    return snap;
  }

  function loadBooks(ids) {
    const todo = ids.filter((id) => !loaded.has(id) && !inflight.has(id));
    if (!todo.length) return Promise.resolve();
    for (const id of todo) inflight.add(id);
    const job = commentary
      .loadPlanEntries(db, plan, todo, opts)
      .then((entries) => {
        const per = new Map(todo.map((id) => [id, []]));
        for (const e of entries) {
          const list = per.get(e.book_id);
          if (list) list.push(e);
        }
        for (const [id, list] of per) loaded.set(id, list);
      })
      .finally(() => {
        for (const id of todo) inflight.delete(id);
        jobs.delete(job);
      });
    jobs.add(job);
    return job;
  }

  function loadParallels() {
    if (par !== undefined) return Promise.resolve();
    if (!parJob) {
      parJob = Promise.resolve()
        .then(() => (o.parallels ? o.parallels() : null))
        .catch(() => null)
        .then((r) => {
          par = r || null;
          if (firstDone) emit();
        });
    }
    return parJob;
  }

  function nextBatch() {
    const out = [];
    const take = (id) => {
      if (out.length < batchBooks && !loaded.has(id) && !inflight.has(id) && !out.includes(id)) out.push(id);
    };
    while (urgent.length && out.length < batchBooks) take(urgent.shift());
    for (const id of order) take(id);
    return out;
  }

  async function run() {
    status = 'running';
    try {
      if (!plan) plan = await commentary.planLinkedEntries(db, bookId, line, { isStale: o.isStale, meta: true });
      if (!firstDone) {
        const skeleton = commentary.pendingGroups(plan, new Set(loaded.keys()));
        const pri = (o.prioritize ? o.prioritize(skeleton) : defaultPrioritize(skeleton, o)) || {};
        const known = new Set(plan.ids);
        order = [...(pri.order || []), ...plan.ids].filter((id, i, a) => known.has(id) && a.indexOf(id) === i);
        const first = new Set([...urgent.splice(0), ...(pri.first || [])].filter((id) => known.has(id)));
        // Two copies of one commentary (same name, e.g. two edition folders) are deduplicated by their TEXT: both are
        // read now, so a duplicate chip never shows up for a frame and then disappears.
        const names = new Map();
        for (const g of skeleton) {
          const n = dupName(g.name || g.bookTitle);
          if (n) names.set(n, [...(names.get(n) || []), g.bookId]);
        }
        for (const ids of names.values()) if (ids.length > 1) for (const id of ids) first.add(id);
        // Nothing but parallel works here (or a parallel chip is the active selection): they ARE the first frame.
        const parFirst = !plan.ids.length || !!(o.parallelsFirst && o.parallelsFirst());
        stats.firstBooks = [...first];
        stats.parallelsInFirst = parFirst;
        await Promise.all([loadBooks([...first]), parFirst ? loadParallels() : null]);
        commentary.checkpoint(opts);
        firstDone = true;
        emit();
        // A background preload (start({ firstOnly: true })) stops here: the drawer opens on this frame at once, and the
        // rest is read only if the drawer asks (a later start() resumes from here).
        if (!full) {
          status = 'paused';
          return;
        }
        if (o.yieldFn) await o.yieldFn();
      }
      const pj = loadParallels();
      for (;;) {
        commentary.checkpoint(opts);
        const next = nextBatch();
        if (!next.length) break;
        await loadBooks(next);
        stats.batches++;
        emit();
      }
      await pj;
      while (jobs.size) await Promise.all([...jobs]);
      // A book asked for while the last batch ran, whose own read was abandoned: read it now.
      if (order.some((id) => !loaded.has(id))) return run();
      status = 'complete';
      emit();
    } catch (e) {
      if (commentary.isStaleError(e)) status = 'paused';
      else {
        status = 'failed';
        error = e;
      }
      emit();
    } finally {
      running = null;
    }
  }

  const session = {
    key,
    bookId,
    line,
    /**
     * Starts (or resumes after a pause) the loading; the promise settles when it completes, pauses or fails.
     * `firstOnly` (background preload): stop once the first frame is ready (plan + the prioritized books' text). A
     * plain start() while such a run is going on lets it continue to the end.
     */
    start(so) {
      if (!(so && so.firstOnly)) full = true;
      if (status === 'complete') return Promise.resolve();
      if (!full && firstDone) return running || Promise.resolve();
      if (!running) running = run();
      return running;
    },
    /** Read these books now (a chip tap / a card opened): ahead of the background queue, even while it runs. */
    want(ids) {
      const list = (ids || []).filter((id) => id != null);
      if (!list.length || status === 'complete') return Promise.resolve();
      if (!plan || !firstDone) {
        urgent.unshift(...list);
        return session.start();
      }
      const known = new Set(plan.ids);
      const job = loadBooks(list.filter((id) => known.has(id))).then(emit, () => undefined);
      if (status !== 'running') session.start();
      return job;
    },
    snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** Whether the text of `bookId` is loaded (false for a book that is not linked here at all). */
    isLoaded: (id) => loaded.has(id),
    stats: () => {
      let entries = 0;
      let chars = 0;
      for (const list of loaded.values()) {
        entries += list.length;
        for (const e of list) chars += (e.display_text || '').length;
      }
      return { ...stats, firstBooks: stats.firstBooks.slice(), loadedBooks: loaded.size, entries, chars };
    },
  };
  return session;
}

/**
 * Bounded per-library cache of sessions (the drawer's paragraphs + their ‹ › neighbours): stepping back, reopening the
 * drawer or follow mode returning to a paragraph reuses its loaded text (and resumes a paused session). `owner` = the
 * library router of one generation: another owner drops everything. A failed session is replaced on the next ensure.
 */
function createCommentaryLoadCache(opts) {
  const maxEntries = Math.max(1, (opts && opts.maxEntries) || 48);
  let owner;
  let hasOwner = false;
  const map = new Map();
  const own = (o) => {
    if (!hasOwner || o !== owner) {
      map.clear();
      owner = o;
      hasOwner = true;
    }
  };
  return {
    ensure(o, key, create) {
      own(o);
      let s = map.get(key);
      if (s && s.snapshot().status === 'failed') s = null;
      if (!s) s = create();
      map.delete(key);
      map.set(key, s);
      while (map.size > maxEntries) map.delete(map.keys().next().value);
      return s;
    },
    peek(o, key) {
      return hasOwner && o === owner ? map.get(key) : undefined;
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}

/**
 * Which paragraphs are wanted right now, by any of several owners (the open drawer: its paragraph + ‹ › neighbours; the
 * reader's background preload: the paragraphs around the reading line). A session's `isStale` reads THIS set, not its
 * creator's: a session is cached, so the drawer that reopens on a paragraph (or the preload that started it) shares the
 * same session, and it must not stay paused because the owner that created it is gone.
 */
function createLiveKeys() {
  const owners = new Map(); // owner -> Set<key>
  return {
    /** Replaces the keys `owner` wants (an empty list = none). */
    set(owner, keys) {
      if (keys && keys.length) owners.set(owner, new Set(keys));
      else owners.delete(owner);
    },
    clear(owner) {
      owners.delete(owner);
    },
    has(key) {
      for (const set of owners.values()) if (set.has(key)) return true;
      return false;
    },
    keys() {
      const out = new Set();
      for (const set of owners.values()) for (const k of set) out.add(k);
      return [...out];
    },
  };
}

module.exports = { FIRST_BOOKS, BATCH_BOOKS, FRAME_BOOKS, framePriority, createCommentaryLoad, createCommentaryLoadCache, createLiveKeys, defaultPrioritize };
