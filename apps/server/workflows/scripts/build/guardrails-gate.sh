#!/bin/sh
# build · guardrails_gate — the harness runs the repo's full test suite once.
#
# What it does: runs `.git/lastlight-gate.sh` (written by the guardrails agent)
# under `timeout`, records the verdict as `guardrails_status:` in
# "$ISSUE_DIR/status.md", and appends a "Full test suite gate" section to
# "$ISSUE_DIR/guardrails-report.md". A status already READY, or a BOOTSTRAP
# status with no gate script yet, passes without running anything.
#
# Inputs (env):
#   ISSUE_DIR             the run's build-asset dir ({{issueDir}}), relative to cwd
#   GATE_TIMEOUT_SECONDS  gate.timeoutSeconds: the suite's own time limit
# Inputs (files, relative to cwd = the checkout):
#   .git/lastlight-gate.sh  the full test command
#
# Output contract: always exits 0. The verdict is the stdout: a line starting
# `READY —` (continue) or `BLOCKED —` (the port's BLOCKED rule fails the run
# unless it is a bootstrap task), followed on a failure by the last 60 lines
# of the suite's output. Writes .git/lastlight-gate.log.
dir="${ISSUE_DIR:-}"
limit="${GATE_TIMEOUT_SECONDS:-}"
gate=.git/lastlight-gate.sh
log=.git/lastlight-gate.log
mkdir -p "$dir"
set_status() {
  { grep -v '^guardrails_status:' "$dir/status.md" 2>/dev/null; echo "guardrails_status: $1"; } > "$dir/status.md.tmp"
  mv "$dir/status.md.tmp" "$dir/status.md"
}
report() {
  {
    echo ''
    echo '## Full test suite gate (run by the harness)'
    echo ''
    echo "- Verdict: $1 — $2"
    # shellcheck disable=SC2016 # literal Markdown fences
    if [ -f "$gate" ]; then echo "- Command (\`$gate\`):"; echo '```sh'; cat "$gate"; echo '```'; fi
    if [ -n "${code:-}" ]; then
      echo "- Exit code: $code · duration: ${dur}s · limit: gate.timeoutSeconds=${limit}s"
      # shellcheck disable=SC2016 # literal Markdown fences
      echo ''; echo 'Last 60 lines of output:'; echo '```'; tail -n 60 "$log"; echo '```'
    fi
  } >> "$dir/guardrails-report.md"
}
block() { set_status BLOCKED; report BLOCKED "$1"; echo "BLOCKED — $1"; exit 0; }
if grep -qs '^guardrails_status: READY' "$dir/status.md"; then
  echo 'READY — guardrails already verified (the full test suite passed on an earlier run)'; exit 0
fi
# BOOTSTRAP is written by the agent, so it only waives a suite that does not
# exist yet: a gate script present means there IS a suite, and it always runs.
if [ ! -f "$gate" ] && grep -qs '^guardrails_status: BOOTSTRAP' "$dir/status.md"; then
  echo 'READY — bootstrap build: no test suite to gate yet (the executor establishes it)'; exit 0
fi
case "$limit" in ''|*[!0-9]*) block "gate.timeoutSeconds is not set in the run context (got '$limit')";; esac
[ -f "$gate" ] || block "guardrails did not produce a gate command ($gate is missing)"
start=$(date +%s)
if command -v timeout >/dev/null 2>&1; then
  timeout -k 30 "$limit" bash "$gate" > "$log" 2>&1; code=$?
else
  echo '(no coreutils timeout on this host: bounded by the phase timeout only)' > "$log"
  bash "$gate" >> "$log" 2>&1; code=$?
fi
dur=$(( $(date +%s) - start ))
if [ "$code" -eq 0 ]; then
  set_status READY
  report READY "full test suite passed (exit 0) in ${dur}s"
  echo "READY — full test suite passed (exit 0) in ${dur}s"
  exit 0
fi
if [ "$code" -eq 124 ] || { [ "$code" -eq 137 ] && [ "$dur" -ge "$limit" ]; }; then
  reason="full test suite did not finish within gate.timeoutSeconds (${limit}s) — raise gate.timeoutSeconds in the overlay or .lastlight/lastlight.yml"
else
  reason="full test suite failed (exit $code)"
fi
set_status BLOCKED
report BLOCKED "$reason"
echo "BLOCKED — $reason"
echo ''
echo 'Last 60 lines of output:'
tail -n 60 "$log"
exit 0
