/**
 * `dependabot-ci-fix` on the durable engine (#435 Phase 2): fix a dependency-update PR (Dependabot /
 * Renovate) that cannot merge on its own. It never classifies or merges:
 * once the checks go green, `dependabot-pr-merge` owns that decision.
 *
 * - `diagnose` (`prompts/diagnose-ci.md`, skill `fixing`), skipped when the
 *   dispatch's `reason` is `dirty` / `behind` / `blocked` (the PR is
 *   merge-blocked, not red: the repair is mechanical, and this phase's
 *   CI-failure taxonomy would read green checks as `infra-dependent`).
 * - `fix` (`prompts/dependabot-ci-fix.md`, skills `fixing`, `building`): the
 *   shared fix loop (`lib/fix-loop.ts`), skipped on a stopping class.
 *
 * **A bot-owned branch (#442).** On `dependabot/…` / `renovate/…` the prompt
 * has the agent drive the bot (`@dependabot rebase` / `recreate`, Renovate's
 * rebase label) instead of pushing (`github_publish` refuses such a branch
 * anyway), write a no-op push gate, and close the round on it: `until` does
 * not match (nothing was pushed), the gate exits 0, the loop completes. The
 * success note then says no fix was pushed: `{{#if botOwnedBranch}}`, the
 * run var dispatch sets from `isBotOwnedBranch(branch)`.
 *
 * PR-scoped and fix-shaped, as `pr-fix` (one shared `${repo}-${pr}-fix`
 * workspace per PR; the run lock admits one fix at a time). No park point.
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
  dependencyPr,
  retryDependency,
} from "lastlight-core/workflows";

export const options = fixOptions;
export type DependabotCiFixOptions = FixOptions;

export function configLayer(cfg: DurableConfigView): Partial<DependabotCiFixOptions> {
  return fixConfigLayer(cfg);
}

/** The diagnose phase's `skip_if` values of `reason` (the YAML's three rows). */
export const MERGE_BLOCKED_REASONS = ["dirty", "behind", "blocked"] as const;

export const DIAGNOSE_MESSAGES: PhaseMessages = {
  onStart: "Diagnosing the failing checks on PR #{{prNumber}}...",
  onFailure: "**Couldn't diagnose** the failing checks on PR #{{prNumber}}.",
};

export const FIX_MESSAGES: PhaseMessages = {
  onStart: "On it — investigating the failing checks on PR #{{prNumber}}...",
  onSuccess:
    "{{#if botOwnedBranch}}**No fix pushed** — `{{branch}}` is owned by its dependency-update bot, so I asked the bot to update it (or flagged it for a human) instead.{{/if}}{{#if !botOwnedBranch}}**Fix pushed** to `{{branch}}`.{{/if}}",
  onFailure: "**Couldn't auto-fix** the failing checks on PR #{{prNumber}} — leaving it for a human.",
  onSkippedDone: "**No fix attempted** — the diagnosis says this isn't fixable from here. See the verdict above.",
};

export function run(ctx: WorkflowContext<DependabotCiFixOptions>, opts: DependabotCiFixOptions = ctx.options): Promise<WorkflowOutcome> {
  const reason = ctx.vars.reason;
  return diagnoseThenFix(ctx, opts, {
    diagnoseMessages: DIAGNOSE_MESSAGES,
    fixMessages: FIX_MESSAGES,
    fixPrompt: "prompts/dependabot-ci-fix.md",
    skipDiagnose: typeof reason === "string" && (MERGE_BLOCKED_REASONS as readonly string[]).includes(reason),
  });
}

export const definition = defineWorkflow({
  name: "dependabot-ci-fix",
  version: "1",
  description:
    "Fix a dependency-update PR (Dependabot / Renovate) that cannot merge on its\nown — CI is red, or it is `behind` its base / `dirty` / `blocked`. Brings the\nbranch up to date, makes CI green, and pushes.\n\nIt never classifies or merges: once the checks go green the\n`pr.checks_passed` webhook hands off to `dependabot-pr-merge`, the single\nowner of the classify → label → auto-merge decision. The one label it applies\nis `requires-human`, when it cannot land the PR at all.\n",
  options,
  policy: {
    gitAccess: "repo-write",
    workspace: "per-target-reuse",
    prScoped: true,
    prFixShaped: true,
  },
  // The retired YAML's phase labels.
  checklist: {
    steps: [
      { key: "diagnose", label: "Diagnose the failing checks" },
      { key: "fix", label: "Fix failing checks" },
    ],
  },
  // What the classifier and router read for this workflow (`catalog.ts`). No `chat:`.
  classification: {
    intent: "dependabot-ci-fix",
    description:
      "DEPENDABOTCIFIX — a dependency-update pull request (opened by Dependabot or\nRenovate, e.g. \"Bump <pkg> from X to Y\", \"chore(deps): update <pkg>\") whose\nCI checks have FAILED and needs its build / lockfile / call sites repaired so\nthe update can land. Choose this over REVIEW or BUILD when the subject is a\nred dependency-bump PR. Also choose it when a maintainer's comment asks the\nbot to handle/look at/fix such a PR and `PR CHECKS` is `failing` (with a\n`PR AUTHOR` of dependabot[bot]/renovate[bot]) — but keep REVIEW when they\nexplicitly ask for a review.\n",
    examples: [
      'PR "Bump lodash from 4.17.20 to 4.17.21" by dependabot[bot] — its CI checks have failed. → INTENT: DEPENDABOTCIFIX, REPO: NONE, ISSUE: NONE, REASON: NONE',
      'PR "chore(deps): bump actions/checkout from 3 to 4" by dependabot[bot] — its CI checks have failed. → INTENT: DEPENDABOTCIFIX, REPO: NONE, ISSUE: NONE, REASON: NONE',
      'PR AUTHOR: dependabot[bot], PR CHECKS: failing, COMMENT: "@bot can you take a look at this?" → INTENT: DEPENDABOTCIFIX, REPO: NONE, ISSUE: NONE, REASON: NONE',
    ],
  },
  on: [
    { event: "pr.checks_failed", guard: dependencyPr },
    { command: "retry", in: ["pr"], guard: retryDependency },
    // The issue surface is today's (latent) behaviour, kept for a deliberate fix later.
    { intent: "dependabot-ci-fix", in: ["pr", "issue"] },
  ],
  assets: { prompts: ["prompts/dependabot-ci-fix.md", "prompts/diagnose-ci.md"], skills: ["building", "fixing"] },
  run: (ctx) => run(ctx),
});
