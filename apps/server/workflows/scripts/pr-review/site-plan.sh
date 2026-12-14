#!/bin/sh
# pr-review · site-plan — plan the investigation sites from the hypotheses.
#
# What it does: runs `lastlight-facts sites --plan`, which writes the
# `site-review` fan-out's manifest (sites/branches.json) and one context file
# per site.
#
# Inputs (env, each optional):
#   SITE_TOP             review.analysis.siteTop: passed as --top only when non-empty
#   SITE_PAIR            non-empty when models.review-site-pair is set: plans paired sites (--pair)
#   LASTLIGHT_FACTS_BIN  the lastlight-facts binary
# Inputs (files): .lastlight/pr-review/hypotheses/.
#
# Output contract: always exits 0 (`--never-fail`). Writes
# .lastlight/pr-review/sites/; stdout is the CLI's.
set -u
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
# Test-then-flag: an empty value would swallow the following flag.
TOP="${SITE_TOP:-}"
set --
[ -n "$TOP" ] && set -- "$@" --top "$TOP"
if [ -n "${SITE_PAIR:-}" ]; then set -- "$@" --pair; fi
"$FACTS" sites --plan "$@" --dir .lastlight/pr-review --never-fail
exit 0
