#!/bin/sh
# pr-review · facts — the deterministic analysis of the PR's diff.
#
# What it does: resolves the merge base of origin/$BASE_BRANCH and HEAD and
# runs `lastlight-facts all` over that range, staging the per-file patches
# (`--stage-diff`). No merge base, or a process that dies, writes a VALID
# `coverage: none` fallback envelope instead, so downstream reads "nothing
# was analysed", never "nothing was found".
#
# Inputs (env):
#   REPO_SLUG            owner/repo, for the fallback envelope
#   BASE_BRANCH          the PR's base branch
#   LASTLIGHT_FACTS_BIN  optional: the lastlight-facts binary (default: PATH, then /opt/lastlight/bin)
# Inputs (files): the checkout (cwd).
#
# Output contract: always exits 0. Writes .lastlight/pr-review/facts.json
# (and diff/ when staged); stdout is the `facts: …` progress lines.
set -u
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
REPO_SLUG="${REPO_SLUG:-}"
BASE_BRANCH="${BASE_BRANCH:-}"
OUT=.lastlight/pr-review/facts.json
mkdir -p .lastlight/pr-review

# The fallback envelope must VALIDATE — `seed` rejects a malformed one —
# so that a failure reads downstream as "nothing was analysed" rather
# than as "nothing was found".
fallback() {
  printf '{"version":2,"generatedAt":"%s","extractor":"all","repo":"%s","baseSha":"%s","headSha":"%s","tier":3,"engine":"none","languages":[],"coverage":"none","degraded":[{"extractor":"facts","reason":"%s"}],"toolchain":{"manifest":2,"bundled":{},"binaries":{}},"extractors":{}}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$REPO_SLUG" "${BASE:-unknown}" "$(git rev-parse HEAD 2>/dev/null || echo unknown)" "$1" > "$OUT"
}

# The MERGE BASE, never the base branch tip — a two-dot range attributes
# every commit that landed on the base since the fork to this author. An
# unresolvable base writes the fallback envelope; it never guesses.
if ! BASE="$(git merge-base "origin/$BASE_BRANCH" HEAD 2>/dev/null)" || [ -z "$BASE" ]; then
  fallback "no merge base between origin/$BASE_BRANCH and HEAD (unrelated histories, or a clone too shallow to share one) — the diff range could not be established, so NOTHING here may be read as 'no findings'"
  echo "facts: no merge base — wrote a coverage:none envelope"
  exit 0
fi

# The shell-level catch covers what `--never-fail` cannot: a process that
# DIES (OOM, a segfault in the native parser). `--stage-diff` writes the
# per-file patches here, where the merge base is already resolved, so no
# investigator has to derive the range again.
if ! "$FACTS" all --repo . --base "$BASE" --head HEAD --out "$OUT" --stage-diff --never-fail; then
  fallback "the analysis process died without writing an envelope (OOM, a segfault in the native parser, or a compiler binary that cannot exec) — NOTHING here may be read as 'no findings'"
fi
echo "facts: $(wc -c < "$OUT" 2>/dev/null || echo 0) bytes, base $BASE"
# Logged separately so "nothing was staged" and "the investigators never
# found it" are two lines rather than one silence.
if [ -s .lastlight/pr-review/diff/index.md ]; then
  # shellcheck disable=SC2012 # a count of generated patch names, never parsed
  echo "facts: staged $(ls .lastlight/pr-review/diff/*.patch 2>/dev/null | wc -l) per-file patch(es) under .lastlight/pr-review/diff/"
else
  echo "facts: NO staged diff — every investigator will have to derive the range itself"
fi
