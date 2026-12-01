/**
 * Connection PRAGMAs of the app's READ-ONLY library connections (core_library.db, extended_library.db, the web seed),
 * shared by src/db/library.ts and the benchmark (scripts/perf-bench.js), so what is measured is what ships.
 *
 *   query_only = ON          the downloaded libraries are never written at runtime
 *   temp_store = MEMORY      GROUP BY / ORDER BY temp B-trees (link counts, catalog reads) never touch the disk
 *   cache_size = -16384      16 MB page cache per connection: the book index / catalog scan a few thousand rows once
 *   mmap_size = 268435456    pages up to 256 MB are read through a memory map instead of read() + a copy into the
 *                            page cache (Android's SQLite supports it; ignored where unavailable). Safe here: these
 *                            connections only read, and a library swap closes the connection before the rename.
 */
'use strict';

const MMAP_BYTES = 256 * 1024 * 1024;

const READ_ONLY_PRAGMAS = `PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384; PRAGMA mmap_size = ${MMAP_BYTES};`;

module.exports = { READ_ONLY_PRAGMAS, MMAP_BYTES };
