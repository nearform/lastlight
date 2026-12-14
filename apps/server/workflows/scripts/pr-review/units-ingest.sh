#!/bin/sh
# pr-review · units-ingest — fold the survey's replies into hypotheses.
#
# What it does: runs `lastlight-facts units-ingest`, then the POST-CHECK:
# `discharge` per obligation family, REPORTED and never failed on (ingest has
# already written an unanswered row for every obligation a unit could not
# answer; there is no agent to hand a gate failure back to).
#
# Inputs (env):
#   LASTLIGHT_FACTS_BIN  the lastlight-facts binary
# Inputs (files): .lastlight/pr-review/ (units.json, the survey's replies).
#
# Output contract: always exits 0. Writes .lastlight/pr-review/hypotheses/;
# stdout is one `discharge <family>: ok|NOT satisfied` line per family (with
# up to 20 lines of the check's output when not satisfied).
set -u
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
mkdir -p .lastlight/pr-review/hypotheses
if ! "$FACTS" units-ingest --dir .lastlight/pr-review --never-fail; then
  echo "units-ingest: the ingest process died — hypotheses/ holds whatever it wrote before; site-plan reads what is there"
fi

# The POST-CHECK: every seeded obligation carries a discharge, and every
# row gets the canonical id rewrite (issue #405). `spec` is graded
# `--ungraded` — its obligations are not in obligations.json.
# REPORTED, never failed on: there is no agent to hand a gate failure
# back to, and ingest has already written an unanswered row for every
# obligation a unit could not answer — a red phase here would only paint
# the run red over a gap that is already on the record.
for FAMILY in contract enforcement security state spec; do
  if [ "$FAMILY" = spec ]; then set -- --ungraded; else set --; fi
  if RESULT="$("$FACTS" discharge --dir .lastlight/pr-review --family "$FAMILY" "$@" 2>&1)"; then
    echo "discharge $FAMILY: ok"
  else
    echo "discharge $FAMILY: NOT satisfied"
    printf '%s\n' "$RESULT" | head -n 20
  fi
done
exit 0
