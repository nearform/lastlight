/**
 * Public API barrel for `lastlight-evals` (and any external harness that drives
 * Last Light's real workflows out of process).
 *
 * This is the ENTIRE supported surface for running a workflow against mocked
 * GitHub: the durable entry the eval harness drives, the asset-root setup it
 * needs first, plus the overlay bootstrap helpers it reuses to scaffold a
 * fresh evals/overlay repo.
 *
 * Consumers import from `"lastlight/evals"` (see the `exports` map in
 * package.json) — never deep `lastlight/dist/...` paths — so core's internal
 * file layout can change without breaking them.
 *
 * The mock seam is `ExecutorConfig.githubApiBaseUrl`: point it at an in-process
 * fake GitHub and every `github_*` tool call is redirected there. Approval
 * gates are always off in `runDurableWorkflow`. The YAML runner
 * (`runWorkflow`) is no longer exported: every workflow is durable (#435).
 */

// ── asset roots ─────────────────────────────────────────────────────────────
// Where prompts, skills and agent-context resolve from (built-ins + overlay);
// a harness calls this before any run.
export { configureWorkflowAssets } from "lastlight-shared/workflow-loader";
export type { WorkflowAssetConfig } from "lastlight-shared/workflow-loader";
export type { ExecutorConfig } from "./engine/github/profiles.js";
// The agent context (persona + hard rules) a run composes off those layers, for
// a harness that runs agentic-pi itself and must pass it as `run({ agentContext })`.
export { agentContextFor, loadAgentContext } from "./engine/github/profiles.js";

// ── the durable engine (#435 Phase 3) ───────────────────────────────────────
// The same built-in workflows production registers, run to completion in
// process over an in-memory StateDb. The caller hands over the vars (its run
// context) and the run's effective config; approval gates are always off.
// An evals workspace is an overlay directory: with `overlayDir` a run picks
// its workflow from the workspace's `workflows/*.ts` through the server's own
// loader (#435 Phase 6, slice 5), and every result stamps the workflow's
// version + source hash.
export { runDurableWorkflow, getDurableWorkflow, resolveEvalWorkflow } from "./workflows/durable/evals.js";
export type {
  DurableEvalRequest,
  DurableEvalResult,
  DurableEvalHooks,
  EvalWorkflow,
  EvalWorkflowStamp,
} from "./workflows/durable/evals.js";
export type { DurableConfigView } from "./workflows/durable/config-view.js";

// ── per-repo config layer (issue #180) ──────────────────────────────────────
// A harness that wants to exercise a managed repo's own `.lastlight/` layer
// drives the same entry point `dispatchWorkflow` uses, then hands the result to
// `runDurableWorkflow`'s `repoConfig`. `invalidateRepoLayer` is exported
// because the fetch is cached per repo with a ~60s TTL — an A/B across two
// arms in one process would otherwise reuse the first arm's layer.
export { resolveRepoRunConfig } from "./workflows/repo-run-config.js";
export type { RunRepoConfig, RepoRunConfigOptions } from "./workflows/repo-run-config.js";
export { invalidateRepoLayer } from "./config/repo-config.js";
export { parseDotEnv } from "./config/dotenv.js";

// ── the PR state machine (issues #251, #252) ────────────────────────────────
//
// A harness driving a PR-scoped workflow (`pr-fix`, `dependabot-ci-fix`,
// `dependabot-pr-merge`, `pr-review`) has the same problem the repo-config
// block above solves: in production those workflows are dispatched, never
// called directly, and `dispatchWorkflow` resolves ONE `PrState` snapshot and
// projects it into the template context. Every variable the fix and merge
// prompts render — `{{ciSection}}`, `{{attempt}}`, `{{mayMerge}}`,
// `{{priorNotes}}`, `{{verifyScript}}` — comes from that projection.
//
// So a harness that builds its own context by hand runs those workflows blind:
// not a smaller version of production, a DIFFERENT one, with every `{{#if}}`
// guard taking the empty branch. `renderContext` is exported so it can supply
// the snapshot (which it must fabricate — there is no real PR) and let CORE do
// the projection, exactly as `resolveRepoRunConfig` above lets core do the
// per-repo merge. The alternative is a second copy of the projection in the
// harness, free to drift from what ships.
//
// `mayMerge` and the marker parsers ride along because they are the other half
// of the same job: the merge gate's verdict is projected by `renderContext`,
// and what a run CONCLUDED is a marker line in the phase output, which only
// these parsers read correctly (`lastMarkerLine` recognises `<TAG>:`, not a
// bare mention — see `fix-markers.ts`).
export { renderContext, mayMerge, reviewLedgerContext } from "./engine/pr-decisions.js";
export type { PrState } from "./engine/pr-state.js";
export type { CiFailureReport, CiJobFailure } from "./engine/github/github.js";

// The `spec` axis's two ends, and the client that reads them.
//
// `renderContext` above projects a snapshot the harness FABRICATES. That is the
// right shape for `{{ciSection}}` and friends — there is no real PR — but it is
// the wrong shape for `PrState.closes` / `.changedFiles`, because those are not
// facts a case declares: they are facts GitHub COMPUTES. `closes` in particular
// is `closingIssuesReferences`, which resolves both the body's closing keywords
// and issues linked by hand through the Development sidebar. A harness that
// seeds them re-implements that resolution, and a harness that seeds only one of
// them silences the whole family — `buildSpecObligations` refuses a one-ended
// seed, because IRIS measured a half mechanism at −3, WORSE than no seed at all.
//
// Both failures happened, one end at a time. So the enrichment step itself is
// exported: the harness points a real `GitHubClient` at its fake GitHub and
// core's own `resolveSpecContext` does both reads, exactly as `dispatchWorkflow`
// does at the choke point. The fake grows the GraphQL route rather than the
// harness growing a copy of the resolver — its stated convention, and the same
// call it already made for `enablePullRequestAutoMerge`.
export { resolveSpecContext, deriveReviewLedger } from "./engine/pr-state.js";
// Issue #429 — the PR's review ledger. A multi-round eval case carries it
// from one round to the next exactly as production does: the run's
// `scratch.reviewLedger` (written by `post-review`) becomes the next round's
// `PrState.reviewLedger`, through the same derivation.
export {
  coerceLedger,
  carriedOpen,
  findingFingerprint,
  foldReviewLedger,
  priorReviewOf,
  renderLedgerForSelect,
  renderLedgerStatus,
  REVIEW_LEDGER_SCRATCH_KEY,
} from "./engine/review-ledger.js";
export type { LedgerFinding, LedgerStatus, LedgerUnit, ReviewLedger } from "./engine/review-ledger.js";
export { REVIEW_COVERAGE_SCRATCH_KEY } from "./workflows/handlers/post-review.js";
export { resolveReviewGitHubClient } from "./workflows/handlers/post-review.js";
export type { GitHubClient } from "./engine/github/github.js";
export {
  parseAttemptMarkers,
  parseDiagnosisMarker,
  parseFixOutcomeMarker,
  DIAGNOSIS_CLASSES,
} from "./engine/fix-markers.js";
export type {
  AttemptMarkers,
  DiagnosisMarker,
  FixOutcomeMarker,
  DiagnosisClass,
} from "./engine/fix-markers.js";
// The two policy blocks the same prompts render as `{{fix.maxAttempts}}` /
// `{{dependencies.autoMergeMaxImpact}}`, with their shipped defaults — a
// harness needs the defaults to stand in for boot config it has no other way
// to obtain.
export { defaultFixConfig, defaultDependenciesConfig } from "lastlight-shared/config-types";
// The COMPLETE review block, durations included, derived from core's own
// `config/default.yaml` — the single source of every timeout (issue #385).
export { defaultReviewConfig } from "./config/config.js";
export type { FixConfig, DependenciesConfig, ReviewConfig } from "lastlight-shared/config-types";

// ── overlay/evals repo bootstrap (reused by `lastlight-evals init`) ──────────
export {
  detectGh,
  bootstrapOverlayRepo,
  scaffoldOverlayFiles,
  OVERLAY_GITIGNORE,
  OVERLAY_CONFIG_PLACEHOLDER,
  OVERLAY_ENV_EXAMPLE,
  OVERLAY_README,
} from "lastlight-shared/overlay-bootstrap";
export type { GhStatus, ScaffoldResult, BootstrapOpts } from "lastlight-shared/overlay-bootstrap";

// ── the unit survey's model half (docs/plans/pr-review-units-sites.md → "Evals") ───────
//
// The `survey-units` phase is one bounded call per unit, and its handler only
// wraps a runner with a ledger row and a transcript. The runner is exported so
// the evals replay (`apps/evals/scripts/unit-survey-replay.ts`) measures the
// SAME calls, retry rule and response records the phase makes — never a copy —
// with the cache off, so every replay pays and measures. `buildSpecObligations`
// rides along because `spec-obligations.json` is built harness-side from the
// PR body and the issues it closes; a replay that skipped it would cut units
// with no spec axis at all.
export { runUnitSurvey, readUnitsDocument, completeUnitCall } from "./workflows/handlers/survey-units.js";
export type {
  RunUnitSurveyOptions,
  UnitSurveyRun,
  UnitOutcome,
  UnitResponseRecord,
  UnitCallUsage,
  UnitModelCall,
  UnitsDocument as SurveyUnitsDocument,
} from "./workflows/handlers/survey-units.js";
export { buildSpecObligations } from "./engine/review-spec.js";
// The site investigator's `{{prIntent}}` block — the replay's `--pr-context`
// renders it from the case's PR with the same function the pipeline uses.
export { renderPrIntent } from "./engine/pr-intent.js";
// An agent prompt as the pipeline renders it: every untrusted var wrapped
// (`engine/screen/prompt-vars.ts`), so a replay sends the same bytes.
export { renderPrompt } from "./engine/screen/prompt-vars.js";
export type { SpecObligationSet, SpecInputs } from "./engine/review-spec.js";

// The event shim — the stream-json session jsonl every agent phase writes, and
// the one the evals dashboard follows live. Exported so a phase replay that
// drives agentic-pi directly (`apps/evals/scripts/micro-{falsify,adjudicate}.ts`)
// records its sessions in exactly the envelope a real run does, and the live
// viewer follows them unchanged — never a second converter.
export { AgenticShim } from "./engine/event-shim.js";
export type { AgenticShimOptions } from "./engine/event-shim.js";
