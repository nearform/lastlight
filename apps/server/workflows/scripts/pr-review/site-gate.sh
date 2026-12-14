#!/bin/sh
# pr-review · site-gate — one `site-review` branch's gate (`site-review_branch_<id>_check`).
#
# What it does: runs `lastlight-facts sites --check <site>`: has the site's
# investigator answered every obligation it was given?
#
# Inputs (env):
#   SITE_ID              the branch's site id (a manifest item id: [A-Za-z0-9._/-])
#   LASTLIGHT_FACTS_BIN  the lastlight-facts binary
# Inputs (files): .lastlight/pr-review/sites/.
#
# Output contract: the CLI's stdout and exit code (0 = the branch is done).
# Writes nothing.
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
"$FACTS" sites --check "${SITE_ID:-}" --dir .lastlight/pr-review --repo .
