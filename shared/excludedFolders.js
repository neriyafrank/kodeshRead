/**
 * Folders that must never enter the library (config/excluded_folders.txt): one folder name per line, `#` comments.
 * A name matches a folder of that name at ANY depth of a path, case-insensitively (`MoreBooks` = `morebooks/...` =
 * `x/MOREBOOKS/y`). Pure JS: used by scripts/ci/library-sources.js (download plan, merge, audit), scripts/build-db.js
 * (the index walk) and scripts/selftest.js.
 */
'use strict';

const DEFAULT_FILE = 'config/excluded_folders.txt';

/** The folder names of an excluded_folders file's text (trimmed, comments and blank lines dropped, duplicates once). */
function parseExcluded(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text == null ? '' : text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const name = raw.trim();
    if (!name || name.startsWith('#')) continue;
    if (/[\\/]/.test(name)) throw new Error(`excluded folder "${name}": one folder NAME per line, not a path`);
    const k = name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(name);
  }
  return out;
}

/** Reads and parses the file (fs / path injected). */
function loadExcluded(fs, file) {
  return parseExcluded(fs.readFileSync(file, 'utf8'));
}

/**
 * Matcher over a list of names: `name(n)` = the configured name a folder name matches (or null), `path(p)` = the
 * configured name the first matching segment of a `/` or `\` separated path matches (or null).
 */
function excludedMatcher(names) {
  const byKey = new Map((names || []).map((n) => [String(n).trim().toLowerCase(), String(n).trim()]));
  const name = (n) => (n == null ? null : byKey.get(String(n).trim().toLowerCase()) || null);
  const pathMatch = (p) => {
    for (const seg of String(p == null ? '' : p).split(/[\\/]+/)) {
      const hit = name(seg);
      if (hit) return hit;
    }
    return null;
  };
  return { names: [...byKey.values()], size: byKey.size, name, path: pathMatch };
}

module.exports = { DEFAULT_FILE, parseExcluded, loadExcluded, excludedMatcher };
