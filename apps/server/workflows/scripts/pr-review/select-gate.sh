#!/bin/sh
# pr-review · select-gate — the `select` loop's exit check (`select_iter_<n>_check`).
#
# What it does: runs `lastlight-facts sites --check-select`: did `select`
# write a well-formed selection?
#
# Inputs (env):
#   LASTLIGHT_FACTS_BIN  the lastlight-facts binary
# Inputs (files): .lastlight/pr-review/.
#
# Output contract: the CLI's stdout and exit code (0 = the loop stops).
# Writes nothing.
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
"$FACTS" sites --check-select --dir .lastlight/pr-review
