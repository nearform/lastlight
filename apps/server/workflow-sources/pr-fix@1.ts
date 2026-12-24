/**
 * `pr-fix` on the durable engine (#435 Phase 2):
 * the lightweight PR fix, no architect and no reviewer.
 *
 * - `diagnose` (`prompts/diagnose-ci.md`, skill `fixing`): classifies the
 *   failure and signs off with `DIAGNOSIS_COMPLETE:`.
 * - `fix` (`prompts/pr-fix.md`, skills `fixing`, `building`): skipped on a
 *   `flaky` / `infra-dependent` / `upstream-broken` diagnosis (`flaky` only
 *   until the dispatch promotes it), else up to `fix.localIterations` rounds
 *   until the agent reports `outcome=pushed tried=` or its push gate
 *   (`.git/lastlight-verify.sh`) goes green; signs off with `CI_FIX_COMPLETE:`.
 *
 * The shape is shared with `dependabot-ci-fix` (`lib/fix-loop.ts`), and so are
 * the options: models per phase (the fix model escalated at dispatch), the
 * loop and gate budgets, the frozen flaky promotion.
 *
 * PR-scoped and fix-shaped: it crosses the PR dispatch gate (run lock, dedup,
 * escalation) at dispatch, runs in the fix family's shared
 * `${repo}-${pr}-fix` workspace (pre-cloned at the PR head, as every
 * fix-shaped workflow is), and gets the issue thread as `combinedContext`.
 * No park point, so a step rename never needs a version bump (decision 21).
 */

import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { WorkflowContext, WorkflowOutcome } from "lastlight-workflow-engine/durable";
import {
  diagnoseThenFix,
  fixConfigLayer,
  fixOptions,
  type DurableConfigView,
  type FixOptions,
  type PhaseMessages,
  notDependencyPr,
  retryNonDependency,
} from "lastlight-core/workflows";

export const options = fixOptions;
export type PrFixOptions = FixOptions;

export function configLayer(cfg: DurableConfigView): Partial<PrFixOptions> {
  return fixConfigLayer(cfg);
}

export const DIAGNOSE_MESSAGES: PhaseMessages = {
  onStart: "Diagnosing the failure on PR #{{prNumber}}...",
  onFailure: "**Couldn't diagnose** the failure on PR #{{prNumber}}.",
};

export const FIX_MESSAGES: PhaseMessages = {
  onStart: "On it — fixing PR #{{prNumber}}...",
  onSuccess: "**Fix pushed** to `{{branch}}`. CI should re-run automatically.",
  onFailure: "**Fix failed** — I wasn't able to resolve this automatically.",
  onSkippedDone: "**No fix attempted** — the diagnosis says this isn't fixable from here. See the verdict above.",
};

export function run(ctx: WorkflowContext<PrFixOptions>, opts: PrFixOptions = ctx.options): Promise<WorkflowOutcome> {
  return diagnoseThenFix(ctx, opts, {
    diagnoseMessages: DIAGNOSE_MESSAGES,
    fixMessages: FIX_MESSAGES,
    fixPrompt: "prompts/pr-fix.md",
    mustSucceed: ["github_publish"],
  });
}

export const definition = defineWorkflow({
  name: "pr-fix",
  version: "1",
  description: "Lightweight PR fix — no architect/reviewer, just fix and push",
  options,
  policy: {
    gitAccess: "repo-write",
    workspace: "per-target-reuse",
    prScoped: true,
    prFixShaped: true,
    enrichIssueThread: true,
  },
  // The retired YAML's phase labels.
  checklist: {
    steps: [
      { key: "diagnose", label: "Diagnose the failure" },
      { key: "fix", label: "Fix" },
    ],
  },
  // The YAML declares neither `classification:` nor `chat:`.
  on: [
    { event: "pr.checks_failed", guard: notDependencyPr },
    { command: "retry", in: ["pr"], guard: retryNonDependency },
    { intent: "build", in: ["pr"] },
  ],
  assets: { prompts: ["prompts/diagnose-ci.md", "prompts/pr-fix.md"], skills: ["building", "fixing"] },
  run: (ctx) => run(ctx),
});
