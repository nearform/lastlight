# Phase 5: the release after

**Goal:** remove what the cut-over kept for rollback, and start the deferred work.

**Entry gate:** Phase 4 exit, with both hosts healthy on the cut-over release and no rollback expected.

- **Drop the YAML-only schema** (tables and columns only the YAML engine used), on both dialects. From this release on, rolling back past the cut-over is no longer possible. Say so in the release notes.
- **Snapshots and `forkRun`** (decision 11): built on the BlobStore run namespace and the checkpoint format from decision 17, with more checkpoints plus a fork API that overrides options (decision 20).
- **File the follow-up issues:**
  - `submit_result` / typed agent outcomes (text in the [`10-prerequisites.md` appendix](../10-prerequisites.md#appendix-follow-up-issue-draft-typed-agent-outcomes-through-submit_result));
  - the plan interpreter (decision 2);
  - graph-edge coverage as a gate for new workflows (decision 23).
- **Upstream asks**, raised once with evidence and never pressed: a hook or log line for a missing definition, and a version filter on `listWorkflowRuns`.
- **Clean up:** delete the spike branches and worktrees (`spike/durable-workflows`, `spike/durable-prereqs`, `spike/prereqs-*`).

## Outcome (2026-12-17)

Done, with three changes to the list above, all the user's calls:

- **No schema drop.** The audit found no YAML-only table and only two YAML-only columns: `workflow_runs.restart_count` (the YAML runner's crash-loop budget; nothing writes it or shows it) and `workflow_approvals.requested_by` (blank on every durable gate). `phase_history` and `current_phase` are live: the durable projection writes both. Both columns stay, so the schema rule stays additive-only and rolling back past the cut-over remains possible.
- **Snapshots and `forkRun` are split out** into #588, to get their own design pass first.
- **The upstream asks are PRs**, not issues: a warn log when a worker claims a run whose definition is not registered, and a `version` filter on `listWorkflowRuns`.

What shipped (`chore/durable-phase-5`):

- `retire-yaml-runs.ts` became `engine-less-runs.ts`. A NULL `engine` still exists after the cut-over: the PR escalation, fork-notice and retry-intervention records (`engine/pr-escalation.ts`) and the evals bookkeeping row are written without one. A crash between creating such a row (`running`) and finishing it left it open, and the YAML sweep was what closed it. `closeEngineLessRuns` keeps that job, without the YAML notice. `PREDATES_DURABLE_ERROR` is now `NO_ENGINE_ERROR` (retry route, admission's defensive branch).
- Removed: the approval-straggler guards (route and dispatcher), the YAML socratic explore-reply resume in the dispatcher, `WorkflowRunStore` `getByTrigger`/`restorePaused`/`setRunning`/`restartRun`/`requeueRunning`/`incrementRestartCount`/`resolveGateAndResume`/`enqueuePausedRun`/`resolveReplyGateAndResume`, `ExecutionStore` `isCompleted`/`markAllStaleForTrigger`/`consecutiveFailures`, and `harvestReviewTriage`/`reviewTriageSeed`/`readReviewTriage`. Spec 01/06/10 and the workflows guide follow.
- Left alone: the engine package's `WorkflowStateStore` port (still passed through `services.ts`; trimming it is a published-API change for another day).
- Filed: #586 (`submit_result`), #587 (graph-edge coverage). #447 already tracked the plan interpreter.
- Deleted: `spike/durable-prereqs`, `spike/durable-workflows` (local and remote), `spike/prereqs-{be,c,d,d2,f}` and their worktrees; local `archive/spike/*` tags keep the commits.
