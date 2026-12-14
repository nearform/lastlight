#!/bin/sh
# pr-review · merge — fold the sites' findings into one list for `select`.
#
# What it does: runs `lastlight-facts sites --merge`. Its stdout is `select`'s
# input (`{{phaseOutputs.siteMerge}}`); a stdout opening `SITE_MERGE_EMPTY`
# means no site produced a finding and `select` is skipped.
#
# Inputs (env):
#   LASTLIGHT_FACTS_BIN  the lastlight-facts binary
# Inputs (files): .lastlight/pr-review/sites/.
#
# Output contract: always exits 0. A failed merge prints one
# `MERGE NOT AVAILABLE — …` line telling `select` to write no items.
set -u
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
if ! "$FACTS" sites --merge --dir .lastlight/pr-review --repo . --never-fail; then
  echo "MERGE NOT AVAILABLE — \`lastlight-facts sites --merge\` failed. Write {\"items\": []}."
fi
exit 0
