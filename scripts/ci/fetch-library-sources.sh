#!/usr/bin/env bash
# Fetches the library's text sources into <dest> (build-library.yml; the logic is scripts/ci/library-sources.js):
#
#   <dest>/אוצריא/<category>/.../<book>.txt      Otzaria/otzaria-library (allowed folders only) + the Sefaria books
#   <dest>/links/<book>_links.json                their line-exact links
#   <dest>/extraBooks/אוצריא/...                  ONLY with INCLUDE_EXTRABOOKS=1 (Sivan22/otzaria-library extraBooks)
#   $REPORT (default <dest>.sources.json)         provenance + counts, read by `library-sources.js audit`
#
# config/excluded_folders.txt is applied before anything is downloaded: the otzaria-library clone is blob-less and its
# sparse checkout lists exactly the allowed files, so no book of an excluded folder is ever fetched.
#
# Environment:
#   INCLUDE_EXTRABOOKS   1 = add ExtraBooks (default 0: none, at no stage)
#   EXCLUDED_FOLDERS     the exclusion list (default config/excluded_folders.txt)
#   SEFARIA_TAG          Otzaria/SefariaExport release tag (default: the latest release)
#   REPORT               where to write the sources report (default <dest>.sources.json, outside <dest>)
#   FETCH_WORK           scratch folder (default <dest>.fetch; removed at the end unless FETCH_KEEP_WORK=1)
#   Local runs / self-tests: OTZARIA_LIBRARY_URL, EXTRABOOKS_URL (git URLs or paths), SEFARIA_ARCHIVE_DIR (a folder with
#   release_metadata.json + its parts: no download), SEFARIA_CONVERTED (an already converted folder with אוצריא/ +
#   links/: no download, no conversion), FETCH_RETRY_SLEEP (seconds between attempts, default 20), SEFARIA_MIN_BOOKS
#   (fewer converted Sefaria books fail the fetch, default 1000), SEFARIA_UNPACK (auto | tar | python: how the archive is
#   unpacked; auto = tar when the zstd CLI exists, else Python + zstandard).
set -euo pipefail

DEST="${1:?usage: fetch-library-sources.sh <dest>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SOURCES_JS="$HERE/library-sources.js"
INCLUDE_EXTRABOOKS="${INCLUDE_EXTRABOOKS:-0}"
EXCLUDED_FOLDERS="${EXCLUDED_FOLDERS:-$ROOT/config/excluded_folders.txt}"
REPORT="${REPORT:-${DEST%/}.sources.json}"
FETCH_WORK="${FETCH_WORK:-${DEST%/}.fetch}"
OTZARIA_LIBRARY_URL="${OTZARIA_LIBRARY_URL:-https://github.com/Otzaria/otzaria-library.git}"
EXTRABOOKS_URL="${EXTRABOOKS_URL:-https://github.com/Sivan22/otzaria-library.git}"
SEFARIA_REPO="${SEFARIA_REPO:-Otzaria/SefariaExport}"
RETRY_SLEEP="${FETCH_RETRY_SLEEP:-20}"

case "$INCLUDE_EXTRABOOKS" in 1|true) INCLUDE_EXTRABOOKS=1 ;; *) INCLUDE_EXTRABOOKS=0 ;; esac
[ -f "$EXCLUDED_FOLDERS" ] || { echo "::error::exclusion list not found: $EXCLUDED_FOLDERS"; exit 1; }
rm -rf "$DEST" "$FETCH_WORK"
mkdir -p "$DEST" "$FETCH_WORK"
WORKDIR="$(cd "$FETCH_WORK" && pwd)"

echo "excluded folders ($EXCLUDED_FOLDERS):"
grep -vE '^\s*(#|$)' "$EXCLUDED_FOLDERS" | sed 's/^/  - /'
echo "ExtraBooks: $([ "$INCLUDE_EXTRABOOKS" = 1 ] && echo 'included (include_extrabooks)' || echo 'not included')"

retry() { # retry <what> <command...>
  local what="$1"; shift
  for attempt in 1 2 3; do
    if "$@"; then return 0; fi
    [ "$attempt" = 3 ] && { echo "::error::$what failed after 3 attempts"; return 1; }
    echo "$what failed (attempt $attempt), retrying in $((attempt * RETRY_SLEEP)) s"
    sleep $((attempt * RETRY_SLEEP))
  done
}

# sparse_clone <url> <dir> <plan cmd> <plan.json>: a blob-less clone (trees only), the plan from its file list, then
# exactly the planned files are checked out (their blobs are the only ones downloaded).
sparse_clone() {
  local url="$1" dir="$2" cmd="$3" plan="$4"
  rm -rf "$dir"
  git clone --quiet --depth 1 --filter=blob:none --no-checkout "$url" "$dir"
  node "$SOURCES_JS" "$cmd" --repo="$dir" --excluded="$EXCLUDED_FOLDERS" --out="$plan" --patterns="$plan.patterns"
  git -C "$dir" sparse-checkout set --no-cone --stdin < "$plan.patterns"
  git -C "$dir" -c advice.detachedHead=false checkout --quiet HEAD
}

# --- 1. Otzaria/otzaria-library ------------------------------------------------------------------------------------
echo "::group::Otzaria/otzaria-library (allowed folders only)"
retry "clone of $OTZARIA_LIBRARY_URL" sparse_clone "$OTZARIA_LIBRARY_URL" "$WORKDIR/otzaria-library" plan "$WORKDIR/plan.json"
echo "commit: $(git -C "$WORKDIR/otzaria-library" rev-parse HEAD)"
du -sh "$WORKDIR/otzaria-library" | sed 's/^/checkout: /'
echo "::endgroup::"

# --- 2. Otzaria/SefariaExport -> Otzaria .txt (Otzaria's own converter) --------------------------------------------
SEF="$WORKDIR/sefaria"
mkdir -p "$SEF"
if [ -n "${SEFARIA_CONVERTED:-}" ]; then
  echo "Sefaria books: already converted ($SEFARIA_CONVERTED)"
  SEFARIA_OUT="$SEFARIA_CONVERTED"
  SEFARIA_TAG="${SEFARIA_TAG:-local}"
else
  echo "::group::Otzaria/SefariaExport"
  if [ -n "${SEFARIA_ARCHIVE_DIR:-}" ]; then
    ARCH="$SEFARIA_ARCHIVE_DIR"
    SEFARIA_TAG="${SEFARIA_TAG:-local}"
  else
    if [ -z "${SEFARIA_TAG:-}" ]; then
      SEFARIA_TAG="$(gh api "repos/$SEFARIA_REPO/releases/latest" --jq .tag_name)"
    fi
    ARCH="$SEF/archive"
    mkdir -p "$ARCH"
    base="https://github.com/$SEFARIA_REPO/releases/download/$SEFARIA_TAG"
    retry "release_metadata.json of $SEFARIA_TAG" curl -fsSL --retry 3 -o "$ARCH/release_metadata.json" "$base/release_metadata.json"
    node -e "for (const p of require(process.argv[1]).archive.parts) console.log(p.name)" "$ARCH/release_metadata.json" | while read -r part; do
      retry "download of $part" curl -fsSL --retry 3 -C - -o "$ARCH/$part" "$base/$part"
    done
  fi
  echo "release: $SEFARIA_REPO $SEFARIA_TAG"
  # Every part against release_metadata.json (size + SHA-256), then the whole archive while it is concatenated.
  node -e '
    const fs = require("fs"), path = require("path"), crypto = require("crypto");
    const dir = process.argv[1], meta = JSON.parse(fs.readFileSync(path.join(dir, "release_metadata.json"), "utf8")).archive;
    const sha = (f) => { const h = crypto.createHash("sha256"), fd = fs.openSync(f, "r"), b = Buffer.alloc(1 << 22); let n; while ((n = fs.readSync(fd, b, 0, b.length, null)) > 0) h.update(b.subarray(0, n)); fs.closeSync(fd); return h.digest("hex"); };
    for (const p of meta.parts) {
      const f = path.join(dir, p.name), size = fs.statSync(f).size;
      if (size !== p.size) throw new Error(`${p.name}: ${size} bytes, expected ${p.size}`);
      if (sha(f) !== p.sha256) throw new Error(`${p.name}: SHA-256 mismatch`);
    }
    console.log(`archive: ${meta.parts.map((p) => p.name).join(", ")} (SHA-256 verified)`);
  ' "$ARCH"
  # Concatenate (one part = the archive itself), verify the whole archive, unpack.
  mkdir -p "$SEF/export"
  node -e "
    const fs = require('fs'), path = require('path'), crypto = require('crypto');
    const [dir, out] = process.argv.slice(1), meta = JSON.parse(fs.readFileSync(path.join(dir, 'release_metadata.json'), 'utf8')).archive;
    const h = crypto.createHash('sha256'), fd = fs.openSync(out, 'w'), b = Buffer.alloc(1 << 22);
    for (const p of meta.parts) { const r = fs.openSync(path.join(dir, p.name), 'r'); let n; while ((n = fs.readSync(r, b, 0, b.length, null)) > 0) { h.update(b.subarray(0, n)); fs.writeSync(fd, b, 0, n); } fs.closeSync(r); }
    fs.closeSync(fd);
    if (meta.sha256 && h.digest('hex') !== meta.sha256) { console.error('archive SHA-256 mismatch'); process.exit(1); }
  " "$ARCH" "$SEF/archive.tar.zst"
  if [ -z "${SEFARIA_ARCHIVE_DIR:-}" ]; then rm -rf "$ARCH"; fi
  # GNU tar + the zstd CLI (both on GitHub's Ubuntu runners). Never probe with an empty input: zstd rejects it, and
  # that once sent the runner to the Python path without its module.
  unpack="${SEFARIA_UNPACK:-auto}"
  if [ "$unpack" = auto ]; then
    if command -v zstd >/dev/null 2>&1 && tar --help 2>/dev/null | grep -q -- '--zstd'; then unpack=tar; else unpack=python; fi
  fi
  if [ "$unpack" = tar ]; then
    echo "unpacking with tar --zstd"
    tar --zstd -xf "$SEF/archive.tar.zst" -C "$SEF/export" --exclude=textimages
  else
    echo "unpacking with Python (zstandard)"
    python3 -c "import zstandard" 2>/dev/null || python3 -m pip install --quiet --disable-pip-version-check zstandard
    python3 -I -c "
import sys, tarfile, zstandard
with open(sys.argv[1], 'rb') as f, zstandard.ZstdDecompressor().stream_reader(f) as r, tarfile.open(fileobj=r, mode='r|') as t:
    for m in t:
        if 'textimages' in m.name.split('/'): continue
        t.extract(m, sys.argv[2], filter='data')
" "$SEF/archive.tar.zst" "$SEF/export"
  fi
  rm -f "$SEF/archive.tar.zst"
  # The export may be wrapped in one folder.
  EXPORT="$SEF/export"
  if [ ! -f "$EXPORT/table_of_contents.json" ]; then
    EXPORT="$(dirname "$(find "$SEF/export" -maxdepth 3 -name table_of_contents.json | head -1)")"
  fi
  [ -f "$EXPORT/table_of_contents.json" ] || { echo "::error::the SefariaExport archive has no table_of_contents.json"; exit 1; }
  for d in json schemas links; do [ -d "$EXPORT/$d" ] || { echo "::error::the SefariaExport archive has no $d/"; exit 1; }; done
  # Otzaria's converter reads <book>/Hebrew/merged.json; the release flattens the Hebrew/ level.
  moved=0
  while IFS= read -r -d '' f; do
    mkdir -p "$(dirname "$f")/Hebrew"
    mv "$f" "$(dirname "$f")/Hebrew/merged.json"
    moved=$((moved + 1))
  done < <(find "$EXPORT/json" -name merged.json -not -path '*/Hebrew/*' -not -path '*/English/*' -print0)
  echo "export: $(find "$EXPORT/json" -name merged.json | wc -l) text(s) ($moved moved under Hebrew/)"
  echo "::endgroup::"

  echo "::group::Sefaria -> Otzaria conversion (sefariaToOtzaria/סקריפטים/from_export)"
  # The converter's config.toml paths are relative to from_export: ../../new_export, ../../new_books.
  CONV="$SEF/conv/sefariaToOtzaria"
  mkdir -p "$CONV"
  cp -a "$WORKDIR/otzaria-library/sefariaToOtzaria/סקריפטים" "$CONV/"
  mv "$EXPORT" "$CONV/new_export"
  python3 -m pip install --quiet --disable-pip-version-check -r "$CONV/סקריפטים/from_export/requirements.txt"
  ( cd "$CONV/סקריפטים/from_export"
    python3 export.py
    # Same order as Otzaria's sefaria-export workflow: the texts are not needed by links.py.
    rm -rf ../../new_export/json ../../new_export/schemas
    python3 links.py )
  SEFARIA_OUT="$CONV/new_books"
  books=$(find "$SEFARIA_OUT/אוצריא" -name '*.txt' | wc -l)
  links=$(find "$SEFARIA_OUT/links" -name '*.json' 2>/dev/null | wc -l)
  echo "converted: $books book(s), $links link file(s)"
  if [ "$books" -lt "${SEFARIA_MIN_BOOKS:-1000}" ]; then echo "::error::the Sefaria conversion produced only $books book(s)"; exit 1; fi
  rm -rf "$CONV/new_export"
  echo "::endgroup::"
fi

# --- 3. ExtraBooks (only with the checkbox) ------------------------------------------------------------------------
EXTRA_ARGS=()
if [ "$INCLUDE_EXTRABOOKS" = 1 ]; then
  echo "::group::ExtraBooks (Sivan22/otzaria-library extraBooks/)"
  retry "clone of $EXTRABOOKS_URL" sparse_clone "$EXTRABOOKS_URL" "$WORKDIR/extrabooks" plan-extra "$WORKDIR/extra-plan.json"
  EXTRA_ARGS=(--extra-plan="$WORKDIR/extra-plan.json" --extra-repo="$WORKDIR/extrabooks")
  echo "::endgroup::"
fi

# --- 4. Merge (Otzaria's order, later wins; exclusions again) ------------------------------------------------------
echo "::group::Merge"
node "$SOURCES_JS" merge --plan="$WORKDIR/plan.json" --repo="$WORKDIR/otzaria-library" --sefaria="$SEFARIA_OUT" \
  --sefaria-tag="$SEFARIA_TAG" --excluded="$EXCLUDED_FOLDERS" --dest="$DEST" --report="$REPORT" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} \
  ${SEFARIA_CONVERTED:+--keep-sefaria}
echo "::endgroup::"
if [ "${FETCH_KEEP_WORK:-0}" != 1 ]; then rm -rf "$WORKDIR"; fi
echo "sources: $(find "$DEST/אוצריא" -name '*.txt' | wc -l) book(s), $(find "$DEST/links" -name '*.json' 2>/dev/null | wc -l) link file(s)$([ -d "$DEST/extraBooks" ] && echo ", $(find "$DEST/extraBooks" -name '*.txt' | wc -l) ExtraBooks book(s)")"
du -sh "$DEST" | sed 's/^/size: /'
