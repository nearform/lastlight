/**
 * pr-review's evidence pipeline (`review.analysis` on, #435 Phase 2 slices
 * 13b and 14): the shell scripts its bash phases run, the policy text, and
 * the `site-review` fan-out's branch template.
 *
 * Each bash phase runs a script FILE (`workflows/scripts/pr-review/<name>.sh`,
 * resolved like a prompt, snapshotted per run) with its parameters as env and
 * the harness-built documents (prior review, risk rules, spec obligations) as
 * input files: {@link analysisScript} builds each step's reference from the
 * frozen vars. The YAML phases keep their own inline commands until the
 * cut-over; each script's header says what it does and its contract.
 */
import type { PhaseDefinition } from "lastlight-workflow-engine";
import type { Json, ScriptRef } from "lastlight-workflow-engine/durable";
import { varText } from "./script-vars.js";

/** Every script the pipeline runs, by step: the logical names under `workflows/scripts/`. */
export const ANALYSIS_SCRIPTS = {
  facts: "pr-review/facts.sh",
  seed: "pr-review/seed.sh",
  units: "pr-review/units.sh",
  "units-ingest": "pr-review/units-ingest.sh",
  "site-plan": "pr-review/site-plan.sh",
  merge: "pr-review/merge.sh",
  "site-finalize": "pr-review/site-finalize.sh",
  reconcile: "pr-review/reconcile.sh",
  /** One `site-review` branch's gate (`SITE_ID`). */
  "site-gate": "pr-review/site-gate.sh",
  /** `select`'s `iterate` exit check. */
  "select-gate": "pr-review/select-gate.sh",
} as const;

/**
 * The script reference for an analysis step, its env and input files from
 * the frozen `vars` (the dispatch's `specContext` + `reviewLedgerContext`).
 * `sitePair` is `models.review-site-pair` (site-plan's `--pair`).
 */
export function analysisScript(
  step: Exclude<keyof typeof ANALYSIS_SCRIPTS, "site-gate">,
  vars: Record<string, Json>,
  sitePair = "",
): ScriptRef {
  const script = ANALYSIS_SCRIPTS[step];
  switch (step) {
    case "facts":
      return {
        script,
        env: { REPO_SLUG: `${varText(vars.owner) ?? ""}/${varText(vars.repo) ?? ""}`, BASE_BRANCH: varText(vars.baseBranch) ?? "" },
      };
    case "seed":
      return {
        script,
        env: {
          OBLIGATION_CONTRACT: varText(vars.obligationContract),
          MAX_OBLIGATIONS: varText(vars.maxObligations),
          MINT: varText(vars.mint),
        },
      };
    case "units":
      return {
        script,
        files: {
          PRIOR_REVIEW_FILE: varText(vars.priorReviewJson),
          RISK_RULES_FILE: varText(vars.riskRulesJson),
          SPEC_OBLIGATIONS_FILE: varText(vars.specObligationsJson),
        },
      };
    case "site-plan":
      return { script, env: { SITE_TOP: varText(vars.siteTop), SITE_PAIR: sitePair ? "1" : undefined } };
    default:
      return { script };
  }
}

/** One `site-review` branch's gate: `sites --check <id>`. */
export function siteGateScript(siteId: string): ScriptRef {
  return { script: ANALYSIS_SCRIPTS["site-gate"], env: { SITE_ID: siteId } };
}

/**
 * The check a regated branch is shown and asked to run itself before it stops
 * (`gateRetrySection`): what `site-gate.sh` runs, as the agent can type it in
 * its own shell. Prompt TEXT, never executed by the harness; it reads as the
 * YAML branch's rendered `until_bash`, so both engines' regate prompts match.
 */
export function siteGateCheckText(siteId: string): string {
  return (
    'FACTS="${LASTLIGHT_FACTS_BIN:-$(command -v lastlight-facts || echo /opt/lastlight/bin/lastlight-facts)}"\n' +
    `"$FACTS" sites --check ${siteId} --dir .lastlight/pr-review --repo .\n`
  );
}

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
 * template, so a manifest resolves to the same branch names, models and
 * context files on both engines. Every branch is gated by
 * {@link siteGateScript} (the YAML template's `until_bash`).
 */
export const SITE_FANOUT: Pick<PhaseDefinition, "name" | "branches_from" | "branch"> = {
  name: "site-review",
  branches_from: { file: ".lastlight/pr-review/sites/branches.json", max: 16 },
  branch: {
    name: "{{item.id}}",
    model: "{{#if item.pair}}{{models.review-site-pair}}{{/if}}",
    context_file: ".lastlight/pr-review/sites/{{item.id}}.md",
  },
};
