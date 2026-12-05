#!/usr/bin/env bash
# Streams an Otzaria library source into <dest> without ever holding a second multi-GB copy:
# every archive is extracted and deleted right away, a repository tarball is piped straight
# into tar. Used by .github/workflows/build-library.yml.
#
#   fetch-otzaria-source.sh <owner/repo> <dest>
#
# 1. The repository's latest GitHub Release is inspected (API). Its library archives are used:
#    `otzaria_latest.zip` when present (Otzaria/otzaria-library), otherwise every .zip / .7z (or
#    split .zip.001 / .7z.001) asset that is not a PDF / Dicta side archive.
# 2. Without a usable release (Sivan22/otzaria-library has none) the default-branch tarball is
#    streamed and only the `אוצריא` (books), `extraBooks` (extra books: `extraBooks/אוצריא/<category>/...`,
#    not listed in Otzaria's files_manifest.json) and `links` (line-exact `<Book>_links.json`, also for
#    the extra books) folders are unpacked, side by side: <dest>/אוצריא, <dest>/extraBooks, <dest>/links.
#    build-db.js --extra-books=auto merges <dest>/extraBooks/אוצריא into the library tree (same categories).
# The `links/` folder is REQUIRED: build-db.js --links=auto ingests it into the `links` table
# (commentary + targum rows, validated). The fetch fails when it is missing. A missing extraBooks
# folder is only reported (the library is built from אוצריא alone).
#
# Environment:
#   OTZARIA_EXTRA_BOOKS=0   leave extraBooks out (default 1 = unpack it)
#   OTZARIA_TARBALL=<file>  use a local repository tarball instead of the GitHub API (self-tests, offline)
set -euo pipefail
export LANG=C.UTF-8 LC_ALL=C.UTF-8

repo="${1:?owner/repo}"
dest="${2:?destination}"
mkdir -p "$dest"
tmp="$(mktemp -d "${RUNNER_TEMP:-/tmp}/otzaria-dl.XXXXXX")"
mkdir -p "$tmp/dl"
trap 'rm -rf "$tmp"' EXIT

extra_books="${OTZARIA_EXTRA_BOOKS:-1}"
zip_excludes=('*.pdf')
# GNU tar's `*` also matches `/` here, so each pattern selects that folder at any depth of the tarball.
tar_patterns=('*/אוצריא/*' '*/links/*')
tar_excludes=()
if [[ "$extra_books" == 1 ]]; then
  tar_patterns+=('*/extraBooks/*')
else
  tar_excludes=(--exclude='*/extraBooks/*' --exclude='*/extra books/*' --exclude='*/extra_books/*')
  zip_excludes+=('extraBooks/*' '*/extraBooks/*')
fi

free_gb() { df -BG --output=avail "$dest" | tail -1 | tr -dc '0-9'; }
echo "free space before download: $(free_gb) GB"

# --- 1. release assets ---------------------------------------------------------------------------
assets="$tmp/assets.tsv"
if [[ -n "${OTZARIA_TARBALL:-}" ]]; then
  echo "local tarball: $OTZARIA_TARBALL"; : > "$assets"
elif gh api "repos/$repo/releases/latest" --jq '.assets[] | [.name, .size] | @tsv' > "$assets" 2> "$tmp/api.err"; then
  echo "latest release of $repo:"; sed 's/^/  /' "$assets"
else
  echo "no usable latest release for $repo ($(head -c 200 "$tmp/api.err"))"; : > "$assets"
fi

pick=()
if awk -F'\t' '$1=="otzaria_latest.zip"{f=1} END{exit !f}' "$assets"; then
  pick=(otzaria_latest.zip)
else
  while IFS=$'\t' read -r name _; do
    [[ -z "$name" ]] && continue
    shopt -s nocasematch
    if [[ "$name" =~ \.(zip|7z)(\.[0-9]+)?$ && ! "$name" =~ (dicta|pdf|bavli|aux) ]]; then pick+=("$name"); fi
    shopt -u nocasematch
  done < "$assets"
fi

extract_zip() { # <file>
  unzip -q -o -d "$dest" "$1" -x "${zip_excludes[@]}"
}

if ((${#pick[@]})); then
  echo "using release assets: ${pick[*]}"
  need7z=0
  for n in "${pick[@]}"; do [[ "$n" =~ \.7z(\.[0-9]+)?$ || "$n" =~ \.zip\.[0-9]+$ ]] && need7z=1; done
  if ((need7z)) && ! command -v 7z >/dev/null; then sudo apt-get install -y -qq p7zip-full >/dev/null; fi
  for n in "${pick[@]}"; do
    # Later volumes (.002, ...) are fetched together with the first one.
    [[ "$n" =~ \.(zip|7z)\.([0-9]+)$ && "${BASH_REMATCH[2]}" != 001 ]] && continue
    rm -f "$tmp"/dl/*
    if [[ "$n" =~ ^(.*\.(zip|7z))\.001$ ]]; then
      gh release download -R "$repo" --pattern "${BASH_REMATCH[1]}.*" --dir "$tmp/dl" --clobber
      7z x -y -bd -o"$dest" "$tmp/dl/$n" >/dev/null
    else
      gh release download -R "$repo" --pattern "$n" --dir "$tmp/dl" --clobber
      if [[ "$n" =~ \.7z$ ]]; then 7z x -y -bd -o"$dest" "$tmp/dl/$n" >/dev/null; else extract_zip "$tmp/dl/$n"; fi
    fi
    rm -f "$tmp"/dl/*      # archive deleted before the next one is fetched
    echo "extracted $n; free: $(free_gb) GB"
  done
else
  # --- 2. repository tarball, streamed straight into tar ---------------------------------------------
  echo "no library archive in the release: streaming the repository tarball (only אוצריא + links$([[ "$extra_books" == 1 ]] && echo ' + extraBooks'))"
  ok=0
  for attempt in 1 2 3; do
    rm -rf "${dest:?}"/* 2>/dev/null || true
    if [[ -n "${OTZARIA_TARBALL:-}" ]]; then
      if tar -xz --strip-components=1 -C "$dest" "${tar_excludes[@]}" --wildcards "${tar_patterns[@]}" < "$OTZARIA_TARBALL"; then ok=1; break; fi
      break
    fi
    if curl -fsSL --retry 3 -H "Authorization: Bearer ${GH_TOKEN:?GH_TOKEN is required}" -H 'Accept: application/vnd.github+json' \
        "https://api.github.com/repos/$repo/tarball" \
      | tar -xz --strip-components=1 -C "$dest" "${tar_excludes[@]}" --wildcards "${tar_patterns[@]}"; then ok=1; break; fi
    echo "tarball attempt $attempt failed" >&2; sleep $((attempt * 15))
  done
  ((ok)) || { echo "could not download the repository tarball" >&2; exit 1; }
fi

if ! find "$dest" -maxdepth 4 -type d -name 'אוצריא' -print -quit | grep -q .; then
  echo "WARNING: no 'אוצריא' folder under $dest; build-db will index the whole tree. Top level:" >&2
  ls -1 "$dest" | head -20 >&2
fi
links_dir="$(find "$dest" -maxdepth 3 -type d -name links -print -quit)"
if [[ -z "$links_dir" ]] || ! find "$links_dir" -maxdepth 2 -type f -name '*.json' -print -quit | grep -q .; then
  echo "::error::no links/ folder with *_links.json files under $dest (line-exact commentary links are required)" >&2
  exit 1
fi
extra_dir="$(find "$dest" -maxdepth 2 -type d \( -name extraBooks -o -name 'extra books' -o -name extra_books \) -print -quit)"
if [[ "$extra_books" != 1 ]]; then
  echo "extra books: left out (OTZARIA_EXTRA_BOOKS=$extra_books)"
elif [[ -n "$extra_dir" ]]; then
  echo "extra books ready: $extra_dir, $(find "$extra_dir" -type f -name '*.txt' | wc -l) .txt files, $(du -sh "$extra_dir" | cut -f1)"
else
  echo "extra books: no extraBooks folder in this source (library = אוצריא only)"
fi
echo "links ready: $links_dir, $(find "$links_dir" -type f -name '*.json' | wc -l) .json files, $(du -sh "$links_dir" | cut -f1)"
echo "source ready: $(find "$dest" -type f -name '*.txt' | wc -l) .txt files, $(du -sh "$dest" | cut -f1); free: $(free_gb) GB"
