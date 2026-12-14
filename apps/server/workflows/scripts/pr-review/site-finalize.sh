#!/bin/sh
# pr-review · site-finalize — write findings.json from the selected findings.
#
# What it does: runs `lastlight-facts sites --finalize`.
#
# Inputs (env):
#   LASTLIGHT_FACTS_BIN  the lastlight-facts binary
# Inputs (files): .lastlight/pr-review/ (the sites and select's selection).
#
# Output contract: always exits 0. Writes .lastlight/pr-review/findings.json;
# a failure prints one `site-finalize: …` line (reconcile's floor then files
# every hypothesis internal).
set -u
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
if ! "$FACTS" sites --finalize --dir .lastlight/pr-review --repo .; then
  echo "site-finalize: sites --finalize failed; reconcile's floor files every hypothesis internal"
fi
exit 0
