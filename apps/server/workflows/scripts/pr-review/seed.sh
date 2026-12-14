#!/bin/sh
# pr-review · seed — mint the review's obligations from the facts.
#
# What it does: runs `lastlight-facts seed` over facts.json into
# obligations.json, under the configured contract, backstop and mint list.
#
# Inputs (env, each optional; an empty value means "use the default"):
#   OBLIGATION_CONTRACT  review.analysis.obligationContract (default minimal)
#   MAX_OBLIGATIONS      review.analysis.maxObligations (default 48)
#   MINT                 review.analysis.mint; passed only when non-empty (the CLI refuses an empty --mint)
#   LASTLIGHT_FACTS_BIN  the lastlight-facts binary
# Inputs (files): .lastlight/pr-review/facts.json.
#
# Output contract: always exits 0. Writes .lastlight/pr-review/obligations.json
# (and creates hypotheses/); stdout is the `seed: …` lines.
set -u
FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"
CONTRACT="${OBLIGATION_CONTRACT:-}"
MAX_OBLIGATIONS="${MAX_OBLIGATIONS:-}"
MINT="${MINT:-}"
mkdir -p .lastlight/pr-review/hypotheses
set -- seed --facts .lastlight/pr-review/facts.json \
  --out .lastlight/pr-review/obligations.json \
  --contract "${CONTRACT:-minimal}" \
  --max-obligations "${MAX_OBLIGATIONS:-48}"
if [ -n "$MINT" ]; then set -- "$@" --mint "$MINT"; fi
"$FACTS" "$@" || true
echo "seed: contract ${CONTRACT:-minimal} backstop ${MAX_OBLIGATIONS:-48} mint ${MINT:-none}"
if [ -s .lastlight/pr-review/obligations.json ]; then
  echo "seed: obligations.json $(wc -c < .lastlight/pr-review/obligations.json) bytes"
else
  echo "seed: obligations.json MISSING — every unit will be cut with no obligation"
fi
exit 0
