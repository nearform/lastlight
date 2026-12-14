/**
 * pr-review's evidence pipeline (`review.analysis` on, #435 Phase 2 slice
 * 13b): the YAML phases' shell commands and policy text, VERBATIM from
 * `workflows/pr-review.yaml`, and the `site-review` fan-out's branch
 * template. The port renders each command over the run vars exactly as the
 * YAML engine renders it over the run context, so both engines run the same
 * `lastlight-facts` invocations. `tests/workflows/durable/workflows/pr-review.test.ts`
 * pins every constant here against the YAML, so a YAML edit that is not
 * carried over fails there.
 */
import type { PhaseDefinition } from "lastlight-workflow-engine";

/** The YAML `facts` phase's `command`. */
export const FACTS_COMMAND =
  "set -u\nFACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\nOUT=.lastlight/pr-review/facts.json\nmkdir -p .lastlight/pr-review\n\n# The fallback envelope must VALIDATE — `seed` rejects a malformed one —\n# so that a failure reads downstream as \"nothing was analysed\" rather\n# than as \"nothing was found\".\nfallback() {\n  printf '{\"version\":2,\"generatedAt\":\"%s\",\"extractor\":\"all\",\"repo\":\"{{owner}}/{{repo}}\",\"baseSha\":\"%s\",\"headSha\":\"%s\",\"tier\":3,\"engine\":\"none\",\"languages\":[],\"coverage\":\"none\",\"degraded\":[{\"extractor\":\"facts\",\"reason\":\"%s\"}],\"toolchain\":{\"manifest\":2,\"bundled\":{},\"binaries\":{}},\"extractors\":{}}\\n' \\\n    \"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\" \"${BASE:-unknown}\" \"$(git rev-parse HEAD 2>/dev/null || echo unknown)\" \"$1\" > \"$OUT\"\n}\n\n# The MERGE BASE, never the base branch tip — a two-dot range attributes\n# every commit that landed on the base since the fork to this author. An\n# unresolvable base writes the fallback envelope; it never guesses.\nif ! BASE=\"$(git merge-base origin/{{baseBranch}} HEAD 2>/dev/null)\" || [ -z \"$BASE\" ]; then\n  fallback \"no merge base between origin/{{baseBranch}} and HEAD (unrelated histories, or a clone too shallow to share one) — the diff range could not be established, so NOTHING here may be read as 'no findings'\"\n  echo \"facts: no merge base — wrote a coverage:none envelope\"\n  exit 0\nfi\n\n# The shell-level catch covers what `--never-fail` cannot: a process that\n# DIES (OOM, a segfault in the native parser). `--stage-diff` writes the\n# per-file patches here, where the merge base is already resolved, so no\n# investigator has to derive the range again.\nif ! \"$FACTS\" all --repo . --base \"$BASE\" --head HEAD --out \"$OUT\" --stage-diff --never-fail; then\n  fallback \"the analysis process died without writing an envelope (OOM, a segfault in the native parser, or a compiler binary that cannot exec) — NOTHING here may be read as 'no findings'\"\nfi\necho \"facts: $(wc -c < \"$OUT\" 2>/dev/null || echo 0) bytes, base $BASE\"\n# Logged separately so \"nothing was staged\" and \"the investigators never\n# found it\" are two lines rather than one silence.\nif [ -s .lastlight/pr-review/diff/index.md ]; then\n  echo \"facts: staged $(ls .lastlight/pr-review/diff/*.patch 2>/dev/null | wc -l) per-file patch(es) under .lastlight/pr-review/diff/\"\nelse\n  echo \"facts: NO staged diff — every investigator will have to derive the range itself\"\nfi\n";

/** The YAML `seed` phase's `command`. */
export const SEED_COMMAND =
  "set -u\nFACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\nCONTRACT=\"{{obligationContract}}\"\nMAX_OBLIGATIONS=\"{{maxObligations}}\"\n# Read into a variable, never interpolated straight into the arg list: an\n# absent {{key}} renders EMPTY and would swallow the following flag.\n# Passed only when non-empty — the CLI refuses an empty --mint.\nMINT=\"{{mint}}\"\nmkdir -p .lastlight/pr-review/hypotheses\nset -- seed --facts .lastlight/pr-review/facts.json \\\n  --out .lastlight/pr-review/obligations.json \\\n  --contract \"${CONTRACT:-minimal}\" \\\n  --max-obligations \"${MAX_OBLIGATIONS:-48}\"\nif [ -n \"$MINT\" ]; then set -- \"$@\" --mint \"$MINT\"; fi\n\"$FACTS\" \"$@\" || true\necho \"seed: contract ${CONTRACT:-minimal} backstop ${MAX_OBLIGATIONS:-48} mint ${MINT:-none}\"\nif [ -s .lastlight/pr-review/obligations.json ]; then\n  echo \"seed: obligations.json $(wc -c < .lastlight/pr-review/obligations.json) bytes\"\nelse\n  echo \"seed: obligations.json MISSING — every unit will be cut with no obligation\"\nfi\nexit 0\n";

/** The YAML `units` phase's `command`. */
export const UNITS_COMMAND =
  "set -u\nFACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\nOUT=.lastlight/pr-review/units.json\nSPEC=.lastlight/pr-review/spec-obligations.json\nPRIOR=.lastlight/pr-review/prior-review.json\nRISK=.lastlight/pr-review/risk-rules.json\nmkdir -p .lastlight/pr-review\n# A reused per-PR workspace still holds the LAST head's document. Remove\n# it first, so a process that dies before writing leaves no stale units\n# for `survey-units` to spend money on — and no stale prior review or\n# risk rules for this run to scope by.\nrm -f \"$OUT\" \"$SPEC\" \"$PRIOR\" \"$RISK\"\n\n# Issue #429 — the units the LAST review had (the PR's review ledger),\n# so each unit gets a `delta` (new / changed / affected / unchanged) and\n# the sites skip what is unchanged. Absent on a first review: nothing is\n# scoped. Same QUOTED heredoc as the spec obligations below.\n{{#if priorReviewJson}}\ncat > \"$PRIOR\" <<'LASTLIGHT_PRIOR_EOF'\n{{priorReviewJson}}\nLASTLIGHT_PRIOR_EOF\n{{/if}}\n# …and the configured risk rules (the repo's, then the operator's).\n{{#if riskRulesJson}}\ncat > \"$RISK\" <<'LASTLIGHT_RISK_EOF'\n{{riskRulesJson}}\nLASTLIGHT_RISK_EOF\n{{/if}}\nset --\n[ -s \"$RISK\" ] && set -- --risk-rules \"$RISK\"\nif [ -s \"$PRIOR\" ]; then echo \"units: re-review — scoping against the last review's units\"; fi\n\n# The spec obligations are built HARNESS-side (the PR body and the issues\n# it closes; `review-spec.ts`), so they reach the sandbox only through\n# this command: the raw set, as the one line of JSON `specContext`\n# projects, for `units` to cut into units. QUOTED heredoc — nothing in it\n# is expanded — and the value is one line, so it can never be the\n# delimiter line. No set (nothing to say, nothing degraded) writes no\n# file; the `rm` above already removed a stale one.\n{{#if specObligationsJson}}\ncat > \"$SPEC\" <<'LASTLIGHT_SPEC_EOF'\n{{specObligationsJson}}\nLASTLIGHT_SPEC_EOF\n{{/if}}\nif [ -s \"$SPEC\" ]; then\n  echo \"units: spec obligations written, $(wc -c < \"$SPEC\") bytes\"\nelse\n  echo \"units: no spec obligations for this PR\"\nfi\n\n# The fallback must read downstream as \"nothing was cut into units\", never\n# as \"there was nothing to survey\": `coverage: none`, the reason in\n# `degraded[]`, and an EMPTY `units` array `survey-units` accepts.\nfallback() {\n  printf '{\"version\":1,\"generatedAt\":\"%s\",\"baseSha\":null,\"headSha\":\"%s\",\"promptVersion\":null,\"coverage\":\"none\",\"degraded\":[{\"extractor\":\"units\",\"reason\":\"%s\"}],\"responseSchema\":null,\"units\":[]}\\n' \\\n    \"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\" \"$(git rev-parse HEAD 2>/dev/null || echo unknown)\" \"$1\" > \"$OUT\"\n}\n\n# `--never-fail` covers what the CLI can see; the shell covers a process\n# that DIES (OOM, a segfault in the native parser). The fallback is\n# written only when nothing was — a document the CLI wrote on its way to\n# a non-zero exit carries more than this one can.\n\"$FACTS\" units --dir .lastlight/pr-review --repo . \"$@\" --never-fail\nCODE=$?\nif [ ! -s \"$OUT\" ]; then\n  fallback \"the units process exited $CODE without writing units.json (OOM, a segfault in the native parser, or a CLI that could not be executed) — NOTHING here may be read as 'no findings'\"\nfi\nN=$(node -e 'console.log(JSON.parse(require(\"fs\").readFileSync(process.argv[1], \"utf8\")).units.length)' \"$OUT\" 2>/dev/null || echo \"?\")\necho \"units: exit $CODE, $N unit(s), $(wc -c < \"$OUT\" 2>/dev/null || echo 0) bytes\"\nexit 0\n";

/** The YAML `units-ingest` phase's `command`. */
export const UNITS_INGEST_COMMAND =
  "set -u\nFACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\nmkdir -p .lastlight/pr-review/hypotheses\nif ! \"$FACTS\" units-ingest --dir .lastlight/pr-review --never-fail; then\n  echo \"units-ingest: the ingest process died — hypotheses/ holds whatever it wrote before; site-plan reads what is there\"\nfi\n\n# The POST-CHECK: every seeded obligation carries a discharge, and every\n# row gets the canonical id rewrite (issue #405). `spec` is graded\n# `--ungraded` — its obligations are not in obligations.json.\n# REPORTED, never failed on: there is no agent to hand a gate failure\n# back to, and ingest has already written an unanswered row for every\n# obligation a unit could not answer — a red phase here would only paint\n# the run red over a gap that is already on the record.\nfor FAMILY in contract enforcement security state spec; do\n  if [ \"$FAMILY\" = spec ]; then set -- --ungraded; else set --; fi\n  if RESULT=\"$(\"$FACTS\" discharge --dir .lastlight/pr-review --family \"$FAMILY\" \"$@\" 2>&1)\"; then\n    echo \"discharge $FAMILY: ok\"\n  else\n    echo \"discharge $FAMILY: NOT satisfied\"\n    printf '%s\\n' \"$RESULT\" | head -n 20\n  fi\ndone\nexit 0\n";

/** The YAML `site-plan` phase's `command`. */
export const SITE_PLAN_COMMAND =
  "set -u\nFACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\n# Test-then-flag: an absent {{key}} renders EMPTY and would swallow the\n# following flag.\nTOP=\"{{siteTop}}\"\nset --\n[ -n \"$TOP\" ] && set -- \"$@\" --top \"$TOP\"\n{{#if models.review-site-pair}}set -- \"$@\" --pair{{/if}}\n\"$FACTS\" sites --plan \"$@\" --dir .lastlight/pr-review --never-fail\nexit 0\n";

/** The YAML `merge` phase's `command`. */
export const MERGE_COMMAND =
  "set -u\nFACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\nif ! \"$FACTS\" sites --merge --dir .lastlight/pr-review --repo . --never-fail; then\n  echo \"MERGE NOT AVAILABLE — \\`lastlight-facts sites --merge\\` failed. Write {\\\"items\\\": []}.\"\nfi\nexit 0\n";

/** The YAML `site-finalize` phase's `command`. */
export const SITE_FINALIZE_COMMAND =
  "set -u\nFACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\nif ! \"$FACTS\" sites --finalize --dir .lastlight/pr-review --repo .; then\n  echo \"site-finalize: sites --finalize failed; reconcile's floor files every hypothesis internal\"\nfi\nexit 0\n";

/** The YAML `reconcile` phase's `command`. */
export const RECONCILE_COMMAND =
  "set -u\nFACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\nif ! \"$FACTS\" findings --dir .lastlight/pr-review --repair; then\n  echo \"reconcile: could not repair findings.json; it stands as site-finalize wrote it\"\nfi\nexit 0\n";

/** The YAML `site-review` branch template's `until_bash` (`{{item.id}}` is rendered per branch). */
export const SITE_GATE_COMMAND =
  "FACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\n\"$FACTS\" sites --check {{item.id}} --dir .lastlight/pr-review --repo .\n";

/** The YAML `select` phase's `generic_loop.until_bash`. */
export const SELECT_GATE_COMMAND =
  "FACTS=\"${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}\"\n\"$FACTS\" sites --check-select --dir .lastlight/pr-review\n";

/** The YAML `site-review` `command_policy.reason`. */
export const SITE_POLICY_REASON =
  "Installing the repository's dependencies is not this pass's job, and the whole suite is never a probe. Run the one targeted check the site needs (a copied function under `node`, a differential `git show`), or report what you read. Nothing outside the checkout counts.";

/** The YAML `select` `command_policy.reason`. */
export const SELECT_POLICY_REASON =
  "This phase selects; it does not verify. The investigators already ran their probes — read their findings above, and the code only to decide whether two findings are the same defect.";

/** `merge`'s stdout opens with this when no site produced a finding: `select` is skipped (the YAML `skip_if`). */
export const SITE_MERGE_EMPTY = "SITE_MERGE_EMPTY";

/**
 * The `site-review` fan-out as the engine's dynamic-branch resolver reads it
 * (`resolveDynamicBranches`): the YAML `branches_from` and `branch:`
 * template, so a manifest resolves to the same branch names, models,
 * context files and gates on both engines.
 */
export const SITE_FANOUT: Pick<PhaseDefinition, "name" | "branches_from" | "branch"> = {
  name: "site-review",
  branches_from: { file: ".lastlight/pr-review/sites/branches.json", max: 16 },
  branch: {
    name: "{{item.id}}",
    model: "{{#if item.pair}}{{models.review-site-pair}}{{/if}}",
    context_file: ".lastlight/pr-review/sites/{{item.id}}.md",
    until_bash: SITE_GATE_COMMAND,
  },
};
