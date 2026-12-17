/**
 * `dependabot-pr-merge` on the durable engine (#435 Phase 2).
 *
 * One agent step, `assess`: `prompts/dependabot-pr-merge.md` on the
 * `code-review` and `dependency-impact` skills, model `models.review`, a
 * `repo-write` token (for `github_enable_auto_merge`) and no checkout. The
 * `ASSESSMENT_COMPLETE` marker is the step's `parse`, and the failure note is
 * posted through `ctx.notify` when the turn fails or never signs off.
 *
 * It is PR-scoped (`policy.prScoped`). The PR gate (run lock, per-head-SHA
 * dedup, escalation) is crossed at dispatch, before the run exists, by
 * `preparePrDispatch` (`engine/pr-dispatch.ts`);
 * the run only reads the snapshot's projection from its vars (`checksState`,
 * `mayMerge`, `prLabels`, `dependencies.*`, …), which the prompt renders. The
 * merge gate itself (`mayMerge`) is decided in code at dispatch, never here.
 *
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import { modelFor, PR_HARVEST_HOOK, variantFor, type DurableConfigView } from "lastlight-core/workflows";

export const options = z.object({
  /** The `assess` turn's model; empty = the executor's default. */
  model: z.string().default(""),
  /** The `assess` turn's reasoning effort; empty = no `--thinking` flag. */
  variant: z.string().default(""),
});

export type DependabotPrMergeOptions = z.output<typeof options>;

/**
 * `models.review`, falling back (`modelFor`) to the step's own key
 * (`models.assess`), then the default; the variant is
 * `variants.assess || variants.default`.
 */
export function configLayer(cfg: DurableConfigView): Partial<DependabotPrMergeOptions> {
  return {
    model: modelFor(cfg, "review", "assess"),
    variant: variantFor(cfg, undefined, "assess"),
  };
}

/** The note posted when the run fails. */
export const FAILURE_NOTE = "Couldn't assess the dependency PR — leaving for a human.";

const MARKER = "ASSESSMENT_COMPLETE";

/** The `ASSESSMENT_COMPLETE` sign-off the prompt ends on. */
export interface Assessment {
  pr?: number;
  verdict?: "TRIVIAL" | "FUNCTIONAL";
  impact?: "none" | "low" | "medium" | "high";
  action?: string;
}

/**
 * Read the sign-off line. Throws when there is none, which becomes the step's
 * `parseError`. Like the YAML's `requires_marker`, the marker may sit anywhere
 * in the output; the fields are best-effort (the YAML never read them).
 */
export function parseAssessment(output: string): Assessment {
  const line = output.split("\n").find((l) => l.includes(MARKER));
  if (line === undefined) throw new Error(`phase produced no outcome — missing completion marker "${MARKER}"`);
  const out: Assessment = {};
  for (const [, key, value] of line.slice(line.indexOf(MARKER) + MARKER.length).matchAll(/(\w+)=(\S+)/g)) {
    if (key === "pr" && /^\d+$/.test(value!)) out.pr = Number(value);
    else if (key === "verdict" && (value === "TRIVIAL" || value === "FUNCTIONAL")) out.verdict = value;
    else if (key === "impact" && (value === "none" || value === "low" || value === "medium" || value === "high")) out.impact = value;
    else if (key === "action") out.action = value;
  }
  return out;
}

export async function run(
  ctx: WorkflowContext<DependabotPrMergeOptions>,
  opts: DependabotPrMergeOptions = ctx.options,
): Promise<WorkflowOutcome> {
  const assess = await ctx.agent("assess", {
    prompt: "prompts/dependabot-pr-merge.md",
    skills: ["code-review", "dependency-impact"],
    model: opts.model || undefined,
    variant: opts.variant || undefined,
    access: "repo-write",
    // The YAML `onPhaseEnd` harvest: a PR-scoped run drains the PR journal
    // (a note the agent wrote is read back by the next dispatch's snapshot).
    turnHook: PR_HARVEST_HOOK,
    parse: parseAssessment,
  });
  if (!assess.success || !assess.value) {
    await ctx.notify("failure-note", FAILURE_NOTE);
    return {
      success: false,
      summary: !assess.success
        ? assess.error || `assess failed (${assess.stopReason ?? "unknown"})`
        : assess.parseError ?? `missing completion marker "${MARKER}"`,
    };
  }
  const { verdict, impact, action } = assess.value;
  return { success: true, summary: `Assessed: ${verdict ?? "?"} (impact ${impact ?? "?"}), action ${action ?? "?"}` };
}

export const definition = defineWorkflow({
  name: "dependabot-pr-merge",
  version: "1",
  description:
    "Assess an already-GREEN dependency-update PR and, when the change is trivial, enable GitHub auto-merge (squash). Always runs against a single PR. When a bump is merely behind its base or has a lockfile conflict it asks the bot that opened the PR to rebase or recreate its own branch; it never pushes or rebases itself. The companion to dependabot-ci-fix, which repairs a RED bump instead.",
  options,
  policy: { gitAccess: "repo-write", workspace: "per-target-reuse", prScoped: true },
  // What the classifier and router read for this workflow (`catalog.ts`).
  classification: {
    intent: "dependabot-pr-merge",
    description:
      "DEPENDABOTPRMERGE — a GREEN dependency-update pull request (opened by\nDependabot or Renovate, e.g. \"Bump <pkg> from X to Y\", \"chore(deps): update\n<pkg>\") whose CI checks have PASSED and which may be safe to auto-merge with\nno code change. Choose this ONLY for a passing dependency-bump PR that needs\nno fix; prefer DEPENDABOTCIFIX when a dependency PR's checks have FAILED, and\nREVIEW for a normal (non-dependency) PR. Also choose it when a maintainer's\ncomment asks the bot to handle/look at/land such a PR and `PR CHECKS` is\n`passing` (with a `PR AUTHOR` of dependabot[bot]/renovate[bot]) — but keep\nREVIEW when they explicitly ask for a review.\n",
    examples: [
      'PR "Bump lodash from 4.17.20 to 4.17.21" by dependabot[bot] — its CI checks have passed. → INTENT: DEPENDABOTPRMERGE, REPO: NONE, ISSUE: NONE, REASON: NONE',
      'PR "chore(deps): bump actions/checkout from 3 to 4" by renovate[bot] — its CI checks have passed. → INTENT: DEPENDABOTPRMERGE, REPO: NONE, ISSUE: NONE, REASON: NONE',
      'PR AUTHOR: renovate[bot], PR CHECKS: passing, COMMENT: "@bot can you look at this?" → INTENT: DEPENDABOTPRMERGE, REPO: NONE, ISSUE: NONE, REASON: NONE',
    ],
  },
  on: [
    { event: "pr.checks_passed" },
    // The issue surface is today's (latent) behaviour, kept for a deliberate fix later.
    { intent: "dependabot-pr-merge", in: ["pr", "issue"] },
  ],
  assets: { prompts: ["prompts/dependabot-pr-merge.md"], skills: ["code-review", "dependency-impact"] },
  run: (ctx) => run(ctx),
});
