#!/usr/bin/env bash
# The security scan's changeset, chosen by commit ancestry.
#
# Usage: changeset.sh --out DIR [--prior-sha SHA] [--since ISO8601] [--repo DIR]
#
#   --prior-sha  the HEAD the previous scan recorded (its scan-sha marker)
#   --since      the date floor, used only when --prior-sha is absent or unusable
#   --repo       the checkout (default: the current directory)
#
# Writes into DIR:
#   base      the commit the range starts after (empty: the whole history)
#   head      the commit scanned now (record it as the next scan's scan-sha)
#   commits   every commit in base..head, `<shortSha>|<subject>`, merges included
#   files     every path that differs between base and head, one per line
#   files.z   the same paths, NUL-separated
#
# A commit date is set by whoever made the commit and nothing verifies it, so
# it never picks which commits are in scope. The prior scan's SHA is used when
# it is a full hex object name of a commit that is an ancestor of HEAD.
# Otherwise the date floor is turned into a base commit along HEAD's
# FIRST-PARENT history (the default branch's own commits and merges), and the
# range is every commit reachable from HEAD but not from that base, whatever
# date each claims. Files come from one diff of base against HEAD, so a commit
# brought in by a merge commit is covered.
set -euo pipefail

out="" prior="" since="" repo="."
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --prior-sha) prior="$2"; shift 2 ;;
    --since) since="$2"; shift 2 ;;
    --repo) repo="$2"; shift 2 ;;
    *) echo "changeset.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$out" ]] || { echo "changeset.sh: --out is required" >&2; exit 2; }
mkdir -p "$out"
cd "$repo"

head=$(git rev-parse --verify HEAD^{commit})
base=""

if [[ "$prior" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] \
  && git cat-file -e "${prior}^{commit}" 2>/dev/null \
  && git merge-base --is-ancestor "$prior" "$head" 2>/dev/null; then
  base="$prior"
elif [[ -n "$prior" ]]; then
  echo "changeset.sh: prior scan sha unusable (not a commit that is an ancestor of HEAD); using the date floor" >&2
fi

if [[ -z "$base" && -n "$since" ]]; then
  base=$(git rev-list -1 --first-parent --before="$since" "$head" -- || true)
fi

printf '%s\n' "$base" > "$out/base"
printf '%s\n' "$head" > "$out/head"

if [[ -n "$base" ]]; then
  git log --format='%h|%s' "${base}..${head}" > "$out/commits"
  git diff --name-only --no-renames -z "$base" "$head" > "$out/files.z"
else
  empty_tree=$(git hash-object -t tree /dev/null)
  git log --format='%h|%s' "$head" > "$out/commits"
  git diff --name-only --no-renames -z "$empty_tree" "$head" > "$out/files.z"
fi
tr '\0' '\n' < "$out/files.z" > "$out/files"
