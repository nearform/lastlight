/**
 * `lastlight-core/workflows`: the public API a durable workflow compiles
 * against (#435 Phase 6, decision 2).
 *
 * The built-in workflows (`apps/server/workflows/*.ts`) import ONLY from:
 *
 *   - `lastlight-workflow-engine/durable` (the kernel: `defineWorkflow`,
 *     `iterate`, `reviewLoop`, `WorkflowContext`, …),
 *   - this module, by its package specifier `lastlight-core/workflows`,
 *   - `zod` and `node:*`.
 *
 * `tests/workflows/durable/port-imports.test.ts` fails CI on anything else.
 * So a built-in copied byte-for-byte into an overlay's `instance/workflows/`
 * (`lastlight fork`) compiles on day one, and a change to a helper here breaks
 * the built-ins in core's CI before it breaks anyone's fork.
 *
 * Everything here is a re-export of the helpers the built-ins already use;
 * nothing is defined in this file. Adding an export makes it part of the
 * surface forks may depend on; changing one is called out in the release notes
 * (a courtesy, not a contract: decision 8). Keep it to what workflows need,
 * never core internals a workflow has no business reaching.
 */

// ── schemas ─────────────────────────────────────────────────────────────────
// A workflow's `options` are a zod object; re-exported so a fork can take its
// zod from the same place as everything else.
export { z } from "zod";

// ── engine helpers outside the durable entry ───────────────────────────────
// The fan-out manifest parser and the soft-outcome test pr-review's
// `site-review` lanes use (the engine's root barrel).
export { isSoftOutcome, parseBranchManifest, resolveDynamicBranches } from "lastlight-workflow-engine";
// Reading a file the agent wrote into its workspace (no link followed, no FIFO
// opened, byte-capped): what a port uses on `env.hostAgentCwd`.
export { AgentFsError, readAgentText } from "../sandbox/agent-fs.js";

// ── `on:` triggers ─────────────────────────────────────────────────────────
// Guards a workflow's `on:` matchers carry (the router's per-branch policies),
// and `defineGuard` for a workflow's own (#435 Phase 6, slice 2).
export {
  autonomyStage,
  defineGuard,
  dependencyPr,
  issueIsQuestion,
  issueIsWork,
  issueRunLimited,
  notDependencyPr,
  oneBuildPerIssue,
  oneBuildPerTicket,
  oneExplorationPerTicket,
  oneTriagePerTicket,
  reporterRetriage,
  requestedFromBot,
  retryDependency,
  retryNonDependency,
  reviewRequestLabel,
  securityScanSummary,
  slackBuildTarget,
  slackRepoOptional,
  slackRepoTarget,
} from "./triggers/index.js";
export type {
  EventFacts,
  Guard,
  GuardCatalog,
  GuardDeps,
  GuardInput,
  GuardVerdict,
  SlackRepoTargetOptions,
} from "./triggers/index.js";

// ── config → options ────────────────────────────────────────────────────────
// The effective-config view a workflow's `configLayer` reads, and the one
// model/variant lookup rule every built-in applies.
export { modelFor, variantFor } from "./durable/config-view.js";
export type { DurableConfigView } from "./durable/config-view.js";

// ── phases and messages ─────────────────────────────────────────────────────
export { phaseNote, postFinal, postPrLink } from "./durable/lib/phase-notes.js";
export type { PhaseEvent, PhaseMessages } from "./durable/lib/phase-notes.js";
export { phase, phaseIfAvailable, turnFailed } from "./durable/lib/phase.js";
export type { PhaseOptions, PhaseTurn } from "./durable/lib/phase.js";
export { githubAccess, isJiraRun, JIRA_POST_EFFECT, JIRA_TICKET_ACTIONS_EFFECT } from "./durable/lib/jira.js";
export { ISSUE_LABEL_EFFECT } from "./durable/lib/issue-label.js";
export { SECURITY_SCAN_ANCHOR_EFFECT } from "./durable/lib/security-scan-anchor.js";
export type { SecurityScanAnchorResult } from "./durable/lib/security-scan-anchor.js";
export { ISSUE_ACTIONS_EFFECT, PUBLISH_SPEC_EFFECT, parseIssueActions, hasIssueActions, issueActionsArgs } from "./durable/lib/issue-actions.js";
export type { IssueActions, IssueActionsResult, PublishSpecResult } from "./durable/lib/issue-actions.js";
export { DEPENDENCY_PR_ACTIONS_EFFECT, dependencyPrArgs, parseDependencyComments, dependencyMergeDecision } from "./durable/lib/dependency-merge.js";
export { BUILD_AUTO_MERGE_EFFECT, buildAutoMergeArgs, buildAutoMergeDecision } from "./durable/lib/build-merge.js";
export type { BuildAutoMergeArgs, BuildAutoMergeResult } from "./durable/lib/build-merge.js";
export type { DependencyPrArgs, DependencyPrResult } from "./durable/lib/dependency-merge.js";
export type { JiraPostResult, JiraTicketActionsResult } from "./durable/lib/jira.js";
export { sandboxAvailable } from "./durable/lib/sandbox.js";
export type { SandboxRequirement } from "./durable/lib/sandbox.js";
export { textBrowserSynth } from "./durable/lib/text-browser-synth.js";
export type { PassSpec, TextBrowserSynthSpec } from "./durable/lib/text-browser-synth.js";

// ── run vars as shell-script env ────────────────────────────────────────────
export { lookupVar, varText } from "./durable/lib/script-vars.js";

// ── the fix family (`pr-fix`, `dependabot-ci-fix`) ──────────────────────────
export {
  DIAGNOSE_MARKER,
  FIX_MARKER,
  FIX_SKIP_CLASSES,
  PR_HARVEST_HOOK,
  PUSH_GATE_SCRIPT,
  UNTIL_PUSHED,
  diagnoseThenFix,
  fixConfigLayer,
  fixOptions,
  skipsFix,
} from "./durable/lib/fix-loop.js";
export type { FixLoopSpec, FixOptions } from "./durable/lib/fix-loop.js";

// ── pr-review: post-review effects, triage, the evidence pipeline ───────────
export {
  REVIEW_FANOUT_PLAN_EFFECT,
  REVIEW_GUARD_BASELINE_EFFECT,
  REVIEW_GUARD_EFFECT,
  REVIEW_LEDGER_EFFECT,
  REVIEW_PLAN_EFFECT,
  REVIEW_PUBLISH_EFFECT,
  REVIEW_SURVEY_EFFECT,
} from "./durable/lib/review-effects.js";
export type {
  FanoutPlanArgs,
  ReviewGuardArgs,
  ReviewGuardBaseline,
  ReviewGuardResult,
  PostReviewPolicy,
  ReviewLedgerArgs,
  ReviewPlan,
  ReviewPlanArgs,
  ReviewPostPlan,
  ReviewPublishResult,
  ReviewSurveyArgs,
} from "./durable/lib/review-effects.js";
export { parseTriageMarker } from "../engine/review-triage.js";
export type { ReviewDepth, ReviewTriageScratch } from "../engine/review-triage.js";
export {
  ANALYSIS_SCRIPTS,
  SELECT_POLICY_REASON,
  SITE_FANOUT,
  SITE_MERGE_EMPTY,
  SITE_POLICY_REASON,
  analysisScript,
  siteGateCheckText,
  siteGateScript,
} from "./durable/lib/pr-review-analysis.js";

// ── fan-out lanes ───────────────────────────────────────────────────────────
// The per-backend concurrency ceiling, the provider-error retry test, a
// branch's attached context and the gate re-run section; and whether a backend
// leaves the workspace readable from the host.
export { BACKEND_MAX_CONCURRENT, branchContextAppendix, gateRetrySection, isProviderError } from "./handlers/fanout.js";
export { HOST_READABLE_WORKSPACE } from "./handlers/host-repo-dir.js";
