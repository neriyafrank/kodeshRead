/**
 * Library scopes of the cloud build (scripts/build-db.js --scope=..., .github/workflows/build-library.yml).
 *
 *   all             every folder of the source
 *   classical_full  the classical Torah corpora (Tanach, Mishnah, Bavli, Yerushalmi, Midrash, Rishonim,
 *                   Rambam, Tur, Shulchan Aruch and the classic commentaries): every folder EXCEPT the
 *                   contemporary authors' folders `מחברי זמננו` / `אחרוני זמננו` (smaller DB, clean public-domain
 *                   footing). This is the "classic" edition of shared/editions.js; `all` is the "full" edition.
 *
 * In both scopes the `links/` folder of an Otzaria download is never walked AS BOOKS (it holds JSON link
 * files, not texts); build-db.js --links=auto ingests it separately into the `links` table
 * (indexer.indexLinks). The filter is applied while the folder tree is walked: excluded folders are
 * never listed, read or indexed.
 *
 * Extra books (`extraBooks/אוצריא/...` in Sivan22/otzaria-library): a second books tree NEXT TO the main `אוצריא`
 * folder, laid out with the same category folders (הלכה / מחשבת ישראל / משנה / שות / תלמוד בבלי / תלמוד ירושלמי ...).
 * Otzaria's own files_manifest.json does not list it, so the old tarball filter (only the `אוצריא` and `links` folders) never
 * unpacked it. build-db.js (`--extra-books=auto`, default) finds it with findExtraBooksRoots() and walks it as an
 * OVERLAY of the main tree: the same relative paths, so its books land in the existing categories (no `extraBooks`
 * category), appended after the main books (main book / category ids unchanged). The main walk never enters an
 * extra-books folder (isExtraBooksDir), so it is never indexed twice or under a bogus `extraBooks/...` category.
 */
'use strict';

const { aliasKey } = require('./hebrew');

const SCOPES = ['classical_full', 'all'];

/** Folder names (aliasKey-normalized) dropped by every scope. */
const ALWAYS_SKIPPED = new Set(['links'].map(aliasKey));
/** Folder names dropped by classical_full only. */
const MODERN_AUTHORS = new Set(['מחברי זמננו', 'מחברי זמנינו', 'אחרוני זמננו', 'אחרוני זמנינו'].map(aliasKey));

/** Spellings of the extra-books folder (compared lower-case, without spaces / `_` / `-`): extraBooks, extra books, extra_books, ... */
const EXTRA_BOOKS_KEYS = new Set(['extrabooks', 'ספריםנוספים']);

/** True for an extra-books folder name (`extraBooks`, `extra books`, `Extra_Books`, `ספרים נוספים`). */
function isExtraBooksDir(name) {
  return EXTRA_BOOKS_KEYS.has(String(name == null ? '' : name).toLowerCase().replace(/[\s_\-]+/g, ''));
}

/** True for a contemporary-authors folder name (excluded by classical_full). */
function isModernAuthorsDir(name) {
  return MODERN_AUTHORS.has(aliasKey(String(name)));
}

/** Throws on an unknown scope; returns the name. */
function assertScope(scope) {
  if (!SCOPES.includes(scope)) throw new Error(`--scope must be one of ${SCOPES.join(' / ')} (got "${scope}")`);
  return scope;
}

/** True when a folder called `name` is left out of `scope`. */
function isExcludedDir(scope, name) {
  const k = aliasKey(String(name));
  if (ALWAYS_SKIPPED.has(k)) return true;
  return scope === 'classical_full' && MODERN_AUTHORS.has(k);
}

/**
 * Wraps a shared/indexer.js file adapter so excluded folders never show up in `list()`.
 * `stats.excluded` counts the dropped folders (for the build log). Extra-books folders are always left out of
 * the walk (they are walked separately as an overlay: findExtraBooksRoots). `scope` null = no scope filter.
 */
function scopedFs(fsa, scope, opts) {
  if (scope != null) assertScope(scope);
  // opts.excluded: shared/excludedFolders.js excludedMatcher (config/excluded_folders.txt): a folder of that name is
  // never listed, at any depth, whatever the scope; counted per configured name in stats.forbidden.
  const forbidden = opts && opts.excluded && opts.excluded.size ? opts.excluded : null;
  const stats = { excluded: 0, excludedNames: new Set(), forbidden: new Map(), forbiddenDirs: [] };
  return {
    stats,
    list: async (dir) => {
      const out = [];
      for (const e of await fsa.list(dir)) {
        const hit = e.isDir && forbidden ? forbidden.name(e.name) : null;
        if (hit) {
          stats.excluded++;
          stats.excludedNames.add(e.name);
          stats.forbidden.set(hit, (stats.forbidden.get(hit) || 0) + 1);
          stats.forbiddenDirs.push({ name: hit, handle: e.handle });
        } else if (e.isDir && (isExtraBooksDir(e.name) || (scope != null && isExcludedDir(scope, e.name)))) {
          stats.excluded++;
          stats.excludedNames.add(e.name);
        } else out.push(e);
      }
      return out;
    },
    readText: (h) => fsa.readText(h),
  };
}

/**
 * The folder that holds the books of an Otzaria checkout: `אוצריא` (searched up to `maxDepth`
 * levels down, breadth-first), otherwise the folder itself.
 * @param fsa node `fs`-like { readdirSync, statSync } and `path`
 */
function findBooksRoot(fs, path, dir, maxDepth) {
  const limit = maxDepth == null ? 3 : maxDepth;
  let level = [dir];
  for (let d = 0; d <= limit && level.length; d++) {
    const next = [];
    for (const cur of level) {
      let entries;
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (e.name === 'אוצריא') return path.join(cur, e.name);
        if (!isExtraBooksDir(e.name)) next.push(path.join(cur, e.name)); // never the extra-books tree's own `אוצריא`
      }
    }
    level = next;
  }
  return dir;
}

/**
 * The books folders of every extra-books tree of an Otzaria checkout, in a stable order: an extra-books folder
 * (isExtraBooksDir) next to the main books folder (`<repo>/extraBooks`, as in Sivan22/otzaria-library), inside it,
 * or up to `maxDepth` levels below `sourceDir`; each one's own `אוצריא` folder when it has one
 * (`extraBooks/אוצריא`), else the folder itself. [] when there is none (sample-less / local builds stay unchanged).
 * @param fs node `fs`-like { readdirSync, statSync } and `path`
 */
function findExtraBooksRoots(fs, path, sourceDir, booksDir, maxDepth) {
  const limit = maxDepth == null ? 2 : maxDepth;
  const isDir = (d) => {
    try {
      return fs.statSync(d).isDirectory();
    } catch {
      return false;
    }
  };
  const children = (d) => {
    try {
      return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch {
      return [];
    }
  };
  const found = [];
  const add = (d) => {
    const inner = children(d).find((n) => n === 'אוצריא');
    const root = path.resolve(inner ? path.join(d, inner) : d);
    if (!found.includes(root)) found.push(root);
  };
  const scanIn = (d) => {
    for (const n of children(d)) if (isExtraBooksDir(n)) add(path.join(d, n));
  };
  const books = booksDir || sourceDir;
  const inSource = (d) => {
    const r = path.relative(path.resolve(sourceDir), path.resolve(d));
    return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
  };
  for (const d of [path.dirname(books), books]) if (inSource(d) && isDir(d)) scanIn(d);
  let level = [sourceDir];
  for (let depth = 0; depth <= limit && level.length; depth++) {
    const next = [];
    for (const d of level) {
      scanIn(d);
      for (const n of children(d)) if (!isExtraBooksDir(n) && !ALWAYS_SKIPPED.has(aliasKey(n)) && !n.startsWith('.')) next.push(path.join(d, n));
    }
    level = next;
  }
  return found;
}

/**
 * Merges the scanBooks() trees of the extra-books roots INTO the main tree (overlay by relative path).
 * A book whose relative path the main tree (or an earlier extra root) already holds is skipped, never indexed twice.
 * @returns {{ files, dirs, extra: { books, newDirs, duplicates: string[] } }} main files first, then the extra books.
 */
function mergeExtraTrees(main, extraTrees) {
  const files = main.files.slice();
  const dirs = main.dirs.slice();
  const seenFiles = new Set(files.map((f) => f.rel.join('/')));
  const seenDirs = new Set(dirs.map((d) => d.join('/')));
  const extra = { books: 0, newDirs: 0, duplicates: [] };
  for (const t of extraTrees || []) {
    for (const d of t.dirs) {
      const k = d.join('/');
      if (seenDirs.has(k)) continue;
      seenDirs.add(k);
      dirs.push(d);
      extra.newDirs++;
    }
    for (const f of t.files) {
      const k = f.rel.join('/');
      if (seenFiles.has(k)) {
        extra.duplicates.push(k);
        continue;
      }
      seenFiles.add(k);
      files.push(f);
      extra.books++;
    }
  }
  return { files, dirs, extra };
}

module.exports = { SCOPES, assertScope, isExcludedDir, isModernAuthorsDir, isExtraBooksDir, scopedFs, findBooksRoot, findExtraBooksRoots, mergeExtraTrees };
