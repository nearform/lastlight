#!/bin/sh
# pr-review · units — cut the PR into review units.
#
# What it does: clears the last head's documents (a reused per-PR workspace
# still holds them), copies the harness-built inputs into
# .lastlight/pr-review/, then runs `lastlight-facts units`. A process that
# dies without writing units.json leaves a `coverage: none` fallback with an
# EMPTY units array, so `survey-units` reads "nothing was cut", never
# "nothing to survey".
#
# Inputs (env):
#   LASTLIGHT_FACTS_BIN  the lastlight-facts binary
# Inputs (files, each optional; the env var holds its path, absent = none):
#   PRIOR_REVIEW_FILE    the last review's units (issue #429): each unit gets a delta
#   RISK_RULES_FILE      the configured risk rules (the repo's, then the operator's)
#   SPEC_OBLIGATIONS_FILE  the PR's spec obligations, one line of JSON (review-spec.ts)
#
# Output contract: always exits 0. Removes any findings.json. Writes
# .lastlight/pr-review/units.json and the copies prior-review.json /
# risk-rules.json / spec-obligations.json (each the input plus a trailing
# newline); stdout is the `units: …` lines.
set -u
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
OUT=.lastlight/pr-review/units.json
SPEC=.lastlight/pr-review/spec-obligations.json
PRIOR=.lastlight/pr-review/prior-review.json
RISK=.lastlight/pr-review/risk-rules.json
FINDINGS=.lastlight/pr-review/findings.json
mkdir -p .lastlight/pr-review
# A reused per-PR workspace still holds the LAST head's document. Remove
# it first, so a process that dies before writing leaves no stale units
# for `survey-units` to spend money on — and no stale prior review or
# risk rules for this run to scope by. findings.json goes too: only this
# run's `site-finalize` may write it, so a finalize that fails leaves no
# review document rather than an older one (post-review then fails loudly).
rm -f "$OUT" "$SPEC" "$PRIOR" "$RISK" "$FINDINGS"

# An input file, copied with a trailing newline (the shape the heredoc the
# inline command used wrote). Absent: no file.
copy_input() {
  if [ -n "$1" ]; then { cat "$1"; echo; } > "$2"; fi
}

# Issue #429 — the units the LAST review had (the PR's review ledger),
# so each unit gets a `delta` (new / changed / affected / unchanged) and
# the sites skip what is unchanged. Absent on a first review: nothing is
# scoped.
copy_input "${PRIOR_REVIEW_FILE:-}" "$PRIOR"
# …and the configured risk rules (the repo's, then the operator's).
copy_input "${RISK_RULES_FILE:-}" "$RISK"
set --
[ -s "$RISK" ] && set -- --risk-rules "$RISK"
if [ -s "$PRIOR" ]; then echo "units: re-review — scoping against the last review's units"; fi

# The spec obligations are built HARNESS-side (the PR body and the issues
# it closes; `review-spec.ts`), so they reach the sandbox only as this input
# file: the raw set, as the one line of JSON `specContext` projects, for
# `units` to cut into units. No set (nothing to say, nothing degraded)
# writes no file; the `rm` above already removed a stale one.
copy_input "${SPEC_OBLIGATIONS_FILE:-}" "$SPEC"
if [ -s "$SPEC" ]; then
  echo "units: spec obligations written, $(wc -c < "$SPEC") bytes"
else
  echo "units: no spec obligations for this PR"
fi

# The fallback must read downstream as "nothing was cut into units", never
# as "there was nothing to survey": `coverage: none`, the reason in
# `degraded[]`, and an EMPTY `units` array `survey-units` accepts.
fallback() {
  printf '{"version":1,"generatedAt":"%s","baseSha":null,"headSha":"%s","promptVersion":null,"coverage":"none","degraded":[{"extractor":"units","reason":"%s"}],"responseSchema":null,"units":[]}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$(git rev-parse HEAD 2>/dev/null || echo unknown)" "$1" > "$OUT"
}

# `--never-fail` covers what the CLI can see; the shell covers a process
# that DIES (OOM, a segfault in the native parser). The fallback is
# written only when nothing was — a document the CLI wrote on its way to
# a non-zero exit carries more than this one can.
"$FACTS" units --dir .lastlight/pr-review --repo . "$@" --never-fail
CODE=$?
if [ ! -s "$OUT" ]; then
  fallback "the units process exited $CODE without writing units.json (OOM, a segfault in the native parser, or a CLI that could not be executed) — NOTHING here may be read as 'no findings'"
fi
N=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).units.length)' "$OUT" 2>/dev/null || echo "?")
echo "units: exit $CODE, $N unit(s), $(wc -c < "$OUT" 2>/dev/null || echo 0) bytes"
exit 0
