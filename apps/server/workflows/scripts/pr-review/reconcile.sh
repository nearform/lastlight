#!/bin/sh
# pr-review · reconcile — repair findings.json before post-review reads it.
#
# What it does: runs `lastlight-facts findings --repair`.
#
# Inputs (env):
#   LASTLIGHT_FACTS_BIN  the lastlight-facts binary
# Inputs (files): .lastlight/pr-review/findings.json.
#
# Output contract: always exits 0. Rewrites findings.json in place; a failure
# prints one `reconcile: …` line and leaves the file as it was.
set -u
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
if ! "$FACTS" findings --dir .lastlight/pr-review --repair; then
  echo "reconcile: could not repair findings.json; it stands as site-finalize wrote it"
fi
exit 0
