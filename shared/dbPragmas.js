/**
 * Connection PRAGMAs of the app's READ-ONLY library connections (core_library.db, extended_library.db, the web seed),
 * shared by src/db/library.ts and the benchmark (scripts/perf-bench.js), so what is measured is what ships.
 *
 *   query_only = ON          the downloaded libraries are never written at runtime
 *   temp_store = MEMORY      GROUP BY / ORDER BY temp B-trees (link counts, catalog reads) never touch the disk
 *   cache_size = -16384      16 MB page cache per connection: the book index / catalog scan a few thousand rows once
 *   mmap_size = 268435456    pages up to 256 MB are read through a memory map instead of read() + a copy into the
 *                            page cache (Android's SQLite supports it; ignored where unavailable). Safe here: these
 *                            connections only read, and a library swap RELEASES them first (releaseConnection below:
 *                            mmap_size = 0, then close) before any file is renamed or deleted.
 *
 * Library handoff (starter -> full, core update, expansion install, removal): every connection whose file, or a file
 * next to it, is about to be renamed / deleted goes through releaseConnection / releaseForSwap:
 *   1. PRAGMA mmap_size = 0              unmaps the file: no live mapping of an inode that is replaced underneath it
 *   2. PRAGMA wal_checkpoint(TRUNCATE)   (writable WAL databases: the starter) folds the WAL into the main file and
 *                                        empties it, so no committed page lives only in a -wal the swap deletes
 *   3. close()                           explicit; a failure is NOT swallowed for a required handle (the caller must not
 *                                        touch that file), an optional handle (the starter) is kept on disk instead
 * Steps 1-2 are best effort (a connection may refuse them): reported to `warn`, never fatal.
 */
'use strict';

const MMAP_BYTES = 256 * 1024 * 1024;

const READ_ONLY_PRAGMAS = `PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384; PRAGMA mmap_size = ${MMAP_BYTES};`;

/** Run on a connection right before it is closed for a file swap / delete (see above). */
const UNMAP_PRAGMA = 'PRAGMA mmap_size = 0;';
const CHECKPOINT_PRAGMA = 'PRAGMA wal_checkpoint(TRUNCATE);';

const messageOf = (e) => String((e && e.message) || e);

function report(warn, w) {
  if (!warn) return;
  try {
    warn(w);
  } catch {
    // a broken logger never breaks a library swap
  }
}

/**
 * Unmaps (and, with `checkpoint`, checkpoints) one connection, then closes it.
 * @param conn { exec(sql): Promise<unknown>, close(): Promise<unknown> }
 * @param opts { checkpoint?: boolean, name?: string, warn?: ({ step, message }) => void }
 * Throws only when close() fails.
 */
async function releaseConnection(conn, opts) {
  const o = opts || {};
  const name = o.name || 'db';
  const soft = async (step, sql) => {
    try {
      await conn.exec(sql);
    } catch (e) {
      report(o.warn, { step: `release:${name}:${step}`, message: messageOf(e) });
    }
  };
  await soft('unmap', UNMAP_PRAGMA);
  if (o.checkpoint) await soft('checkpoint', CHECKPOINT_PRAGMA);
  await conn.close();
}

/**
 * Releases the connections of a library handoff in order: each one is drained (its running queries finish, new ones
 * are refused), unmapped, checkpointed when asked, and closed.
 *
 * @param handles [{ name, conn, checkpoint?, optional?, drain?(): Promise }] (null entries are skipped)
 * @param opts { warn? }
 * @returns { closed: string[], kept: string[] }  kept = optional handles whose close failed (still open: their file
 *          must NOT be deleted now; it is cleaned up on the next launch)
 * A required handle whose close fails throws; the error carries `released` (the names closed before it) and `handle`.
 */
async function releaseForSwap(handles, opts) {
  const o = opts || {};
  const closed = [];
  const kept = [];
  for (const h of handles) {
    if (!h || !h.conn) continue;
    try {
      if (h.drain) await h.drain();
      await releaseConnection(h.conn, { checkpoint: !!h.checkpoint, name: h.name, warn: o.warn });
      closed.push(h.name);
    } catch (e) {
      if (h.optional) {
        kept.push(h.name);
        report(o.warn, { step: `release:${h.name}:close`, message: messageOf(e) });
        continue;
      }
      const err = e instanceof Error ? e : new Error(messageOf(e));
      err.released = closed.slice();
      err.handle = h.name;
      throw err;
    }
  }
  return { closed, kept };
}

module.exports = { READ_ONLY_PRAGMAS, MMAP_BYTES, UNMAP_PRAGMA, CHECKPOINT_PRAGMA, releaseConnection, releaseForSwap };
