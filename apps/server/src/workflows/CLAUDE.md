# Workflow runner

This is where the harness actually executes agent work. Everything that runs
more than one agent call — build cycles, triage scans, health reports, PR
reviews — goes through here. The design goal is that adding a new workflow
should require **only a YAML file** in `workflows/`, no runner changes.

## Files

| File | Role |
|---|---|
| `schema.ts` | Zod schema for `AgentWorkflowDefinition`, `PhaseDefinition`, `PhaseLoop`, `GenericLoop`, `CronWorkflowDefinition`. Source of truth for what a YAML file is allowed to contain. Also home to the optional top-level `classification:` block (`intent`/`description`/`examples`) — how a workflow contributes its category to the composed intent classifier and claims a routable intent (issue #164) — its chat-facing counterpart `chat:` (`trigger`/`summary`/`deflect`/`reply`), which is how a workflow advertises itself in the composed chat system prompt (`src/engine/chat/chat-prompt.ts`; an explicit opt-in, NOT derived from `classification` — see the schema doc for the three workflows where the two diverge), (`RESERVED_CONTROL_INTENTS` + `intentToken()` now live in the engine's `core/intents.ts`), the top-level `pr_scoped:` flag (see `pr-scope.ts`), and the five runtime-policy keys `git_access` / `workspace` / `prepopulate_synth_branch` / `prepopulate_pr_head_ref` / `pr_fix_shaped` (see `target-policy.ts`). |
| `loader.ts` | Reads `workflows/*.yaml`, validates against the schema, caches parsed definitions. `getWorkflow(name)` is the only lookup the rest of the code uses. |
| `templates.ts` | Mustache-ish template engine. Handles `{{branch}}`, `{{issueDir}}`, `{{contextSnapshot}}`, `{{models.architect}}`, `{{phaseOutputs.guardrails.output}}`, list iteration, and `unless_*` clauses. |
| `repo-run-config.ts` | The per-repo `.lastlight/` layer of one run (issue #180): `resolveRepoRunConfig` (dispatch), `repoConfigRunRecord` (the record on `context.repoConfig`), `restoreRepoRunConfig` (resume / every durable execution), `RunRepoConfig`. Moved out of `simple.ts` (#435); exported through `src/evals-api.ts`. |
| `run-setup.ts` | Run-scope facts resolved at dispatch: `resolveRunBranch` (`{{branch}}` + pre-clone), `artifactIssueDir` (`{{issueDir}}`), `buildContextSnapshot` (`{{contextSnapshot}}`). |
| `run-approval.ts` | What an autonomous dispatch changes: `composeRunApproval` (the run's frozen approval map, `ApprovalGateConfig`) and `resolveAutonomyMerge` (`{{autonomyMerge.*}}`). |
| `fix-policy.ts` | Per-attempt fix policy resolved at dispatch: `escalateFixModel`, `isFlakyPromoted`. |
| `simple.ts` | Top-of-stack entry: `runSimpleWorkflow(workflowName, request, …)`. Picks the trigger id, builds the template context, creates or reuses a `workflow_runs` row, then calls `runWorkflow`. |
| `runner.ts` | The **scheduler**. One sequential walk over a chain-synthesized DAG — no separate linear/DAG paths. Owns the `phases[]`/`outputs{}` accumulation, node status, cancel/skip handling, and the terminal `set_phase`/PR wrap-up. Delegates each node's body to `PhaseExecutor`. Also: `gitAccessProfileForWorkflow` (a lookup over each workflow's own `git_access` key — see `target-policy.ts`), `gitSandboxAccessForWorkflow`. Re-exports `isTerminated`. |
| `phase-executor.ts` | `PhaseExecutor` — owns every per-phase body (context / standard agent / reviewer-loop / generic-loop, plus approval & reply gates) behind `execute(node, outputs) → PhaseOutcome`. Constructed once per run from three collaborators: run-scoped data, a `PhaseReporter`, a `PhaseResolver`. Also home to `runPhase`, `buildPhasePrompt`, `phaseConfigFor`; re-exports `isTerminated` (now in the engine's `core/outcome.ts`). Unit-tested with fakes (`phase-executor.test.ts`). |
| `dag.ts` | Pure graph logic: `buildDag(phases, { chainIfNoDeps })`, `evaluateTriggerRule`, `getReadyNodes`, `getNodesToSkip`, `isComplete`, `topoSort`. No IO. `chainIfNoDeps` synthesizes a previous-phase chain when no phase declares `depends_on`. |
| `target-policy.ts` | The other five per-workflow runtime facts, read off each registered definition's `policy` block through the catalog and memoised on `catalogVersion()`: `gitAccess` (the token profile a run is minted), `workspace` (`per-run` / `per-target-reuse` / `per-target-recreate`), `prepopulateSynthBranch`, `prepopulatePrHeadRef`, `prFixShaped`. Each was a hardcoded name table until issue #368. A name with no definition (an in-process handler) gets `DEFAULT_POLICY`. |
| `pr-scope.ts` | Which workflows are PR-SCOPED, derived from each definition's `policy.prScoped` through the catalog. The span of the PR run lock, the per-head-SHA dedup, escalation and the `PrState` snapshot. Metadata rather than a hardcoded name set because the handlers are operator-configurable through `routes.github.*` — remapping a route used to drop the whole gate silently (issue #256); `validateWorkflowCatalog` warns when a PR route targets a workflow that is not PR-scoped. |
| `catalog.ts` + `catalog-validate.ts` | The workflow catalog (#435 Phase 3, slice 4): every question ABOUT the workflows — `listWorkflows()`, `findWorkflow(name)`, `workflowByIntent(intent)` — answered from the registered durable definitions (`startServer` installs the built-ins plus any `durableWorkflows` with `setWorkflowCatalog`), minus `disabled.workflows`. The router's intent fallback, the composed classifier and chat prompts, the trigger table, `pr-scope.ts`, `target-policy.ts` and the admin route graph read it; none reads workflow YAML. `validateWorkflowCatalog` runs at boot: unique, non-reserved, token-distinct classifier intents; policy invariants (`prFixShaped` ⇒ `prScoped`; `per-target-recreate` needs a pre-populate source); every route target an in-process handler or an enabled workflow; a warning for a PR route whose target is not PR-scoped. Tests build definitions with `tests/workflows/support/catalog.ts`. |
| `phase-ref.ts` | `PhaseRef` value object — the single authority for building loop-iteration labels (`format()`) and parsing them back (`parse()` → base + kind). No IO. |
| `verdict.ts` | `parseReviewerVerdict(output) → { verdict, viaFallback }` — the one pure parser for a reviewer phase's `VERDICT:` marker (with the fallback heuristic). Both runner verdict sites call it. |
| `loop-eval.ts` | Expression evaluator for `generic_loop.until` conditions (`output.contains('PASS')`, `verdict == 'APPROVED'`). |
| `resume.ts` | Startup orphan recovery + approval-gate resume entry point. Called both on harness boot (recover `running` / `paused` runs) and when a user responds to an approval gate. |
| `durable/engine/` | The durable-workflow engine adapter (#435; the only engine since the Phase 3 cut-over): `OpenWorkflowEngine` runs OpenWorkflow over `StateDb`'s client and its `ow_*` tables, and implements the `DurableStep` port (per-step abort signal plus a cancel watcher, `renamedFrom`, one-attempt default retries, a clock-independent `parked` status). The only directory in core allowed to import `openworkflow*` (`scripts/lint-import-boundaries.mjs`). Conformance runs on SQLite, PGlite and real Postgres (`tests/workflows/durable/engine*.test.ts`). Nothing in the YAML runner uses it yet. |
| `durable/workflows/` + graphs | The ported workflows (#435 Phase 2; every dispatch runs one since the Phase 3 cut-over, and a name with no port is refused): one module per workflow exporting `definition` and a composable `run`, plus `configLayer(cfg)` mapping the run's effective config (`config-view.ts`) to its options; `index.ts` is the registry (`builtInDurableWorkflows`, `configOptionLayer`). A port may not import config (`durable-ports-no-live-config` in `scripts/lint-import-boundaries.mjs`). Each port's flow graph is committed as `apps/server/workflow-graphs/<name>@<version>.json` — regenerate with `pnpm --filter lastlight-core graphs` after changing a port (`tests/workflows/durable/graphs.test.ts` fails on drift or any opaque node/name). `graphs:check --base <ref>` is decision 21's compatibility gate (CI, pull requests): removing or retyping a step that can run before a park point fails — add `renamedFrom` to the replacing step or bump `version`. `durable/graph-names.ts` maps a recorded step name onto its graph node. A port's e2e scenario runs on both engines through `tests/e2e/twins.ts`: the YAML run writes `histories/<scenario>.json`, the durable one `<scenario>-durable.json`, and `expectTwinHistories` asserts they match (a YAML `type: context` marker is the one allowed difference: it writes a ledger row and has no durable step). A PR-scoped port (`policy.prScoped`, e.g. `dependabot-pr-merge`) crosses the same PR dispatch gate as its YAML twin: both branches of `dispatchWorkflow` call `preparePrDispatch` (`src/engine/pr-dispatch.ts`), and the durable run gets the snapshot's projection and the PR checkout in its vars, and the projection on its row (keyed `owner/repo#<pr>`), where the next dispatch's run lock and dedup read it. A Jira-started run (`ticket-comment`, `answer` from the trigger label) needs nothing Jira-specific in a port: the router formats the ticket into the route's `body` and the mention into `commentBody` before dispatch, the durable branch freezes them into the vars and the `jira` handle onto the row, and `jira.e2e.test.ts` twins both scenarios (the history's `jira` field is the ticket's comments with their threads). Both branches record the run's actor (`triggeredBy` / `triggerActorType`, #205) from one derivation in `dispatchWorkflow`. Messages a port posts (a reply, an answer, a start or failure note) go through `ctx.notify` with the text as a template VAR, never the template, so `{{…}}` in agent output is posted as written. The durable branch also resolves the issue side of the checkout (`src/engine/issue-dispatch.ts`) and writes the YAML run's run-scope names into the vars (`branch`, `prePopulateBranch`, `baseBranch`, `issueDir`, `externalizeArtifacts`, `skipAgentPublish`, `publicUrl`, `artifactBaseUrl`, `botMention`) and `branch`/`issueDir`/`prePopulateBranch`/`baseBranch` onto the row; `services.ts` `runAssetsConfig` derives `buildAssetsKey`/`buildAssetsRelocated` (server mode) or `notesDir` (repo mode) from those frozen vars. **Port helpers** live in `durable/lib/`: `phaseNote(ctx, key, event, messages, vars?)` and `postFinal(ctx, name, result)` (a YAML phase's `messages:` block and `final_message` as `ctx.notify` with checklist meta), `sandboxAvailable(ctx, name, { requires, image? })` (`requires_sandbox` / `sandbox_image: qa` as the one recorded step `<name>:available`, reading `ctx.host`). A `skipped` note also writes the YAML scheduler's skipped ledger row (`boot.ts`'s notify wiring), so twin histories match. A phase is `phase(ctx, key, messages, turn, { ok?, vars?, ledger? })` (`lib/phase.ts`: start note → turn → success or failure note, returning the result; cascade skips and the outcome stay at the call site), `phaseIfAvailable` puts it behind `sandboxAvailable`, `turnFailed` is the failed-turn outcome; `verify` and `qa-test` are one `textBrowserSynth(ctx, spec)` call each (`lib/text-browser-synth.ts`; `synthesize` is `none_failed_min_one_success`: a skipped browser phase still lets it run on the text report). Call them directly with literal keys (in `textBrowserSynth`, literal `key`s in the inline spec), or the graph extractor cannot name their nodes (a helper returning closures is not followed; an `@openworkflow-inline` helper draws only its callback, so its own notes vanish). The port tests pin every recorded step name, in order, through `tests/workflows/durable/support/step-names.ts` (`UPDATE_STEP_NAMES=1` regenerates the fixture). Every `configLayer` resolves models through `modelFor(cfg, template, phase, fallback?)` / `variantFor` (`durable/workflows/config-view.ts`), the YAML engine's `{{models.<template>}}` → `models.<phase>` → `models.default` → loop-fix fallback rule in one place; each port's test checks it against the YAML engine itself, with routing, checklist, policy, messages and loop bounds, through `tests/workflows/durable/support/yaml-parity.ts` (`expectYamlParity`). Committed graphs carry source spans (for highlighting; they are not a compatibility concern). `phaseNote`'s last argument `ledger: "phase"` records the step's phase-history entry for a step run with `deferPhaseRecord` (a note with `ledger: "failed"` marks its row failed: a BLOCKED rule); `build` uses both so its ledger matches the YAML `persistPhase`. `postPrLink(ctx, key, output)` is the YAML terminal-phase PR-link wrap-up, and `WorkflowOutcome.terminalPhase` the `on_success.set_phase` ledger marker (`bridge.finish`). **Reply gates** (`explore`): the engine's `iterate` names rounds and gates with the YAML ledger labels (`<name>_iter_<i>`) and hands each round the typed `exchanges`; a gate with a checklist `step` reaches `bridge.postGate` (`boot.ts`) once its row exists, which marks the step `awaiting` and posts the note beside the checklist; a human's reply arrives through the router's reply-gate short-circuit → `explore-reply` → `DurableResponder.reply`. **The fix family** (`pr-fix`, `dependabot-ci-fix`, one shape in `lib/fix-loop.ts`): the YAML `onPhaseEnd` harvest is a **turn hook**, `ctx.agent(name, { turnHook: "pr-harvest" })`, which runs `services.turnHooks["pr-harvest"]` (core: `harvestFixMarkers`, so `scratch.fixMarkers` has the YAML shape) inside the agent step, its return recorded, so a replay never drains the journal twice. **Shell scripts are files, never TS strings** (slice 14): a port's bash step runs `ctx.bash(name, { script: "<workflow>/<name>.sh", env, files })`, a script under `apps/server/workflows/scripts/` (build's `guardrails-gate.sh`, the fix family's `push-gate.sh`, pr-review's ten pipeline scripts and gates), each with a header naming its inputs and output contract. It resolves through the layered asset resolver like a prompt (an overlay's `workflows/scripts/<path>` wins; a repo `.lastlight/` layer is never consulted, as for workflow YAML) and is snapshotted per run (`prompts.ts` `scriptSnapshots`, `runs/<runId>/scripts/<sha256(path)>`), so a parked run keeps the script it started with. The text is never rendered: every value is an env var on that one command (`ISSUE_DIR`, `GATE_TIMEOUT_SECONDS`, `BASE_BRANCH`, `SITE_ID`, …; `lib/script-vars.ts` reads a var as `{{key}}` rendered it), and a large document (prior review, risk rules, spec obligations) is an input file written beside the staged script (`.lastlight-scripts/<step>/inputs/<NAME>`, its path in `$NAME`; absent = no file). The orchestrator (`stageShellFile`) stages and runs it as `sh <path>` from the step's usual cwd; on kubernetes the text is the `sh -c` body and input files are refused. The mirrored command (transcript, a check row's output) shows the script path and env NAMES, never values. `tests/workflows/durable/scripts.test.ts` pins the inventory, the layers, shellcheck (where on PATH) and each script's behaviour. The YAML keeps its inline commands until the cut-over. `iterate`'s `untilBash` (a template string or a script reference) is a `condition` bash step (`ctx.bash(..., { condition: true })`): the projection records it as the YAML `<name>_iter_N_check` row (`condition_met` / `condition_not_met`, no phase entry). The model escalation and the `flaky` promotion are resolved at dispatch (`escalateFixModel`, `isFlakyPromoted`) into frozen options. **`pr-review`** (slices 13a + 13b, analysis off and on): post-review is three **app effects**, `ctx.effect(name, effect, args)` running `services.effects[effect]` as one recorded step (core: `reviewEffects` in `services.ts`, onto `handlers/post-review.ts`'s `reviewPoster`), `post-review:plan` → `post-review:publish` → `post-review:ledger`; publish is idempotent (`publishReviewPost` reads the head's reviews before every POST and posts nothing when this run's is already there). With `review.analysis` on, the evidence pipeline (`evidencePipeline` in the port; its scripts, gates and policies in `durable/lib/pr-review-analysis.ts`) runs in YAML order: `survey-units` is the app effect `pr-review:survey-units`, which runs the YAML handler's own `surveyUnitsBody` (`handlers/survey-units.ts`) behind the executions projection, so both engines share the `cache/unit-survey/` keys; `site-review` is ONE `ctx.sandboxSession` whose branch list is read host-side by `session.step("site-review:manifest", …)` and whose lanes are `ctx.parallel` agent steps (`site-review_branch_<id>`, clamped to `BACKEND_MAX_CONCURRENT`, the YAML provider/soft retry and the post-join gates and regate from `handlers/fanout.ts`'s exported helpers); the plan goes to `scratch.fanout` through the `pr-review:fanout-plan` effect. The `last-light/review` check is bound to the row in `EnqueueRequest.afterCreate` (after the row exists, before admission) and concluded by the run store's terminal observer, as for a YAML row. |
| `durable/runtime.ts` + services | The only workflow runtime since the #435 Phase 3 cut-over (the YAML runner below is unreachable and goes in the delete slice). **Retry** of a failed/cancelled durable run is a NEW run from the same frozen input (`DurableBridge.retry`: `context.retryOf` / `scratch.retriedAs`, a double-click returns the same new run); a YAML row is refused. At boot `retire-yaml-runs.ts` fails every YAML run left in flight, rejects its gates and posts a "start it again" notice, before boot recovery. `DurableRuntime` registers `defineWorkflow` definitions on the engine and builds a fresh `WorkflowContext` per execution; `ctx.runId` is the `workflow_runs` id (carried in the engine input, also the idempotency key), and options are resolved once at `start` (decision 20). `services.ts` builds core's `WorkflowServices` per run: the executor as the agent port (abort signal forwarded), `git-access.ts` (the full `GitSandboxAccess` from the definition's `policy`, not a YAML lookup), `sessions.ts` (`ctx.sandboxSession` over `withAgentSession`, per-turn timeout and signal, a `<workflow>:<session>:sandbox` usage row) `prompts.ts` (prompt snapshots under `runs/<runId>/prompts/`), `repo-assets.ts` (the run's repo layer: every execution restores it from the row's `context.repoConfig` record at the dispatch tree sha, never today's tree; a per-run resolver with `agentContextAdditiveOnly` backs the prompts, so a repo override is what gets snapshotted, and the skills; the agent context is composed once into `runs/<runId>/agent-context.md` and carried as `ExecutorConfig.agentContext`; drops and a lost tree are recorded on `scratch.repoConfig` as on the YAML path), `projection.ts` (one `executions` row per turn or command a step really ran, linked to the run, wrapping the agent port and each session handle so a replay writes nothing) `middleware.ts` (redaction ahead of the blob codec: step outputs live in `runs/<runId>/steps/`, the engine keeps a hash-checked ref) and `checkpoint.ts` (decision 17: a whole-working-tree snapshot commit built on a temporary index, bundled against the base, `.lastlight/` beside it, under `runs/<runId>/checkpoints/<id>/`; restore into a fresh clone brings the edits back uncommitted; a `.git/lastlight-manifest.json` says which checkpoint a workspace reflects) and `workspace.ts` (the wiring: the orchestrator's `afterProvision` hook rebuilds a workspace that is not at the run's latest checkpoint before the turn runs; the end of each `sandboxSession` checkpoints, and `parkCheckpoints` checkpoints before a `waitForSignal`/`sleep` when a step used the workspace since the last one (a replay never provisions, so never re-checkpoints); a `checkpoints/LATEST` pointer, written last, is the run's latest; host-readable backends only) and `telemetry.ts` (a `lastlight.workflow.run` span opened and ended at start, its ids on the `workflow_runs` row; each executed step a `lastlight.workflow.phase` span parented on it as a remote context, so the executor's spans nest under the step; the projection emits the per-step cost metric) and `bridge.ts` (the run lifecycle: a durable run is born `queued` with `engine: 'durable'` and validated options; admission's `durable.dispatch` branch starts its engine run on the first admission (keyed on the row id) or delivers the wake it is owed; `approvals`/`admission` services park the row (`pauseForApproval` / `requeueForAdmit` with a wake); `decide`/`reply` record a decision and re-queue the parked row with the wake carrying it; after each execution the engine's snapshot decides whether the row finishes; a cancelled row cancels the engine run, and any finished row has its still-pending gates closed (rejected by `lastlight`), so a late approve is "already resolved"; `sweep` is the reconciler (re-dispatch a running row with no engine run, re-send an owed wake to a parked run, finish a row whose engine run ended unobserved), the gate timeout (`durable.gateTimeoutHours`), the retired-version sweep (`retired-versions.ts`) and hourly retention (`durable.retentionDays`: the engine's `ow_*` history and `runs/<runId>/` blobs, never the row); boot recovery and Retry never YAML-resume a durable row) and `checklist.ts` (the YAML `status_checklist` reporter for a definition that declares `checklist: { steps }`: seeded by the bridge's `onStart` at the first admission; `ctx.notify` with `{ step, status }` / `{ footer: true }` meta edits the ONE comment / Slack message in place, the model persisted as `scratch.checklist` and the handles as `scratch.notifier` so any execution in any process edits the same surface, every scratch write serialized per run; without a checklist or a surface, a plain post, empty dropped; the bridge's `onFinish` fails a still-running step and sends the `✅`/`❌` completion ping to Slack before the chat closing line, as a YAML run does) and `notify.ts` (`durableRunPoster`, one resolver for every message a durable run posts, from its row through `runSubject` → `transportFor` (#501 §10, so a new surface such as Jira needs no durable code): a workflow's own `ctx.notify` messages on the DISPATCH rules (a Slack answer registers its feedback anchor, as a YAML run's does), and the bridge's notices — a gate's message, the retired-version notice, and the `*<workflow>* completed.` / `failed: …` line a run started from a chat message gets when it finishes (dispatch sets `context.replyOnFinish`; a durable dispatch returns `queued`, so the dispatcher's own closing line never comes) — on the resume rules). `boot.ts` (`bootDurable`, always built by `startServer`: registers the built-in ports (`builtInDurableWorkflows`; `startServer({ durableWorkflows })` layers test fixtures on top), gives admission its `durable` branch, the dispatcher and the dashboard a `DurableResponder` for gates on durable runs, and runs the retired-version sweep before the engine worker starts; `dispatchWorkflow` queues a registered durable workflow through it instead of `runSimpleWorkflow`, with the run's vars carrying the YAML path's template names (`issueTitle`, `issueBody`, `issueLabels`) beside the raw context). #502's run events need no durable code: the store's start/approval/terminal observers fire on `admitRun`/`pauseForApproval`/`finishRun`. Ownership is `registerRunEngine("durable")` in `workflow-run-store.ts`, called only at the cut-over together with the admission branch. |
| `durable/evals.ts` | The evals entry (#435 Phase 3): `runDurableWorkflow` runs one built-in port to completion in process (engine adapter + `DurableRuntime` + `createWorkflowServices` over a `:memory:` StateDb, a bookkeeping `workflow_runs` row, `tick()` until terminal) and returns a YAML-`WorkflowResult`-shaped report. The caller's context is the vars (backfilled with `gate`/`timeouts` as `runWorkflow` does), its config view goes through the port's `configLayer` with an empty approval map, and a resolved repo layer backs the assets via `repoLayerResolver` (shared with `repo-assets.ts`). Per-step rows come from `services.ts`'s `observe` hook (`observedPort`), outermost around the projection. Exported through `src/evals-api.ts`, the barrel's only workflow entry (`runWorkflow` / `getWorkflow` / `RunnerCallbacks` / `WorkflowResult` / `TemplateContext` left it in slice 4c, with evals' `--engine yaml`). |

## Call graph

```
EventEnvelope
  → src/engine/router.ts           (decides which workflow to run)
    → src/workflows/simple.ts
      → runSimpleWorkflow()
        → loader.getWorkflow(name)   loads + validates YAML
        → db.createWorkflowRun()     or reuses an existing paused/running row
        → runWorkflow()              [src/workflows/runner.ts] — the scheduler
          └─ PhaseExecutor.execute()  [src/workflows/phase-executor.ts]
               └─ runPhase()          per node: context / agent / loop
                    └─ executeAgent()  [src/engine/agent-executor.ts]
                         └─ spawns a docker sandbox, runs the agent,
                           parses the event stream + writes the dashboard shim jsonl
```

Approval-gate resumption bypasses the router and re-enters via
`src/workflows/resume.ts → resumeOrphanedWorkflows → runWorkflow` (boot
recovery) or `runSimpleWorkflow` (a fresh trigger on a paused/running run).
`runSimpleWorkflow` claims the run (`claimRun`, `live-runs.ts`) before it
creates or reuses the row and holds it until it returns, so a trigger that
meets a run already executing in this process is a no-op there, not a second
`runWorkflow` on the same run id (issue #488). The one wait: a run at
`waiting_approval` whose scheduler is still posting the gate message is
resumed once that scheduler returns. This covers the `runSimpleWorkflow` path
only — retry, admission and boot recovery enter through `resumeSimpleRun`,
which does not claim.
Resume is **ledger-driven**: the runner always re-runs from the top and the
`executions` table (via `shouldRunPhase`) skips already-completed phases — no
per-workflow branching, no `currentPhase`-derived resume index.

**Retry a failed run.** The dashboard's Retry button (and `lastlight workflow
retry <id>`) reuses the exact same ledger-driven machinery via
`config.retryWorkflow` (`src/server.ts`) → `WorkflowRunStore.restartRun` (flips
`failed → running`, clears `finished_at`/`context.error`, compare-and-set so a
double-click no-ops) → `resumeSimpleRun`. The failed phase's ledger row is
`success=0`, so `shouldRunPhase` re-runs it while already-succeeded phases skip —
resuming from the phase that failed with the same context, taskId and workspace.
Unlike the approval `resumeWorkflow` path (which rebuilds a lossy
owner/repo/issueNumber context), retry reconstructs the full context from the
stored `workflow_runs.context` + `scratch`, so it also retries Slack-thread-scoped
runs (e.g. an `explore` started from Slack).

> **Caveat — skipped phases don't re-expose outputs.** A phase skipped on resume
> because its ledger row is already `success=1` contributes **nothing** to the
> in-memory `outputs` map: `PhaseExecutor.runStandard` returns no `outputVars` on
> a dedup-`done` skip, and standard phases never persist `output_text`. So a
> still-to-run phase that reads a *skipped* upstream via
> `{{phaseOutputs.X.output}}` / an `output_var` would see it EMPTY. Every
> production workflow avoids this by handing large context between phases through
> committed build-assets / workspace files / `scratch` (explore writes
> `explore-context.md` + `scratch.socratic.qa`; build/pr-review hand off via
> committed docs), not `{{phaseOutputs}}` across a resume boundary. Keep it that
> way when authoring retryable workflows.

## Phase types

A phase is one entry in the `phases:` array of a workflow YAML.

```yaml
phases:
  - name: phase_0
    label: Context
    type: context          # no agent run; just marks a checkpoint for the dashboard

  - name: guardrails
    label: Guardrails
    prompt: prompts/guardrails.md    # renders this template, runs an agent
    model: "{{models.guardrails}}"
    variant: "{{variants.guardrails}}"  # reasoning-effort, e.g. minimal/high
    on_output:
      contains_BLOCKED:
        action: fail
        unless_label: "lastlight:bootstrap"
      contains_READY:
        action: continue

  - name: guardrails_gate          # harness-run full suite: no LLM, verdict = exit code
    type: bash
    timeout_seconds: { from: gate.phaseTimeoutSeconds }
    command: |                     # runs .git/lastlight-gate.sh under timeout {{gate.timeoutSeconds}},
      ...                          # prints READY / BLOCKED — on_output applies to bash phases too
    on_output:
      contains_BLOCKED: { action: fail, unless_label: "lastlight:bootstrap" }

  - name: reviewer
    label: Reviewer
    prompt: prompts/reviewer.md
    model: "{{models.reviewer}}"
    variant: "{{variants.reviewer}}"
    approval_gate: post_reviewer     # pause before moving on
    loop:                             # iterate on REQUEST_CHANGES
      max_cycles: 3
      on_request_changes:
        fix_prompt: prompts/executor.md
        fix_model: "{{models.fix}}"
        fix_variant: "{{variants.fix}}"
        re_review_prompt: prompts/reviewer-rereview.md
```

`model:` resolves through `LASTLIGHT_MODELS` (or the `default` fallback);
`variant:` resolves through `LASTLIGHT_THINKINGS` (or `LASTLIGHT_THINKING`).
Both are optional — omit the YAML entry and the runner uses the env-level
default, omit env-level too and agentic-pi picks its built-in default
(model: `LASTLIGHT_MODEL`, variant: no `--thinking`/`--variant` flag passed).
(The legacy `OPENCODE_*` env names are still accepted as aliases.)

Phase kinds the runner recognises:

- **context** (`type: context`) — no agent execution. Runner persists a
  phase-history entry and moves on. Used for `Context` / `complete` markers
  so the dashboard pipeline shows a checkpoint.
- **agent** (`type: agent`, default) — runs one agent session via
  `executeAgent`. The phase supplies a user prompt via `prompt:` and/or
  a skill catalogue via `skill:`/`skills:`. They can be set
  independently, together, or both:
  - `prompt: prompts/architect.md` renders a template file and passes
    the result as the user prompt.
  - `skills: [pr-review, issue-triage]` (or sugar `skill: pr-review`
    for a single skill) makes each named `skills/<name>/` directory
    available to the agent. Phase setup stages each one into a
    **per-phase bundle** at
    `<workspaceRoot>/.lastlight-skills/<phaseName>/<name>/` (symlink in
    gondolin/none, copy in docker) before the run, then maps the bundle
    to the agent explicitly via pi's `--skill`/`skillPaths` (absolute
    paths, so cwd is irrelevant). The bundle lives at the **workspace
    root** — a sibling of any checked-out repo, never inside its git tree
    (so the agent never sees or commits it) — and is keyed per phase so
    two phases sharing a workspace (sequential today, parallel via
    worktrees later) can't clobber each other's catalogue. pi surfaces
    the mapped skills in the system prompt as an
    XML `<available_skills>` catalogue; the agent reads each SKILL.md via
    its `read` tool on demand — pi.dev's progressive-disclosure model.
    Whole skill *directories* travel along, so any `scripts/` /
    `references/` / `assets/` next to a SKILL.md come too.
  - **When both are set** — the prompt template is the user prompt
    (skill content is *not* auto-embedded), and the staged catalogue
    is available alongside. The template can reference skills by name
    ("see the `pr-review` skill for the structured-feedback format")
    and the agent reads them on demand.
  - **When only skills are set** — the runner emits a short
    auto-generated user prompt nudging the agent to start by reading
    the primary (first-listed) skill's SKILL.md.
  - Phases with neither (`type: context`) get no skill bundle staged at
    all.

  > **cwd + skill-bundle placement.** When the harness pre-clones the
  > repo (`prePopulateBranch`), the agent's cwd **is** the checkout, so
  > commands run inside the repo with no `cd` preamble. The skill bundle
  > stays a sibling at the workspace root, reached by an absolute
  > `--skill`/`skillPaths` path — on docker the whole workspace is mounted
  > so this resolves even with cwd inside the repo; on `none` the host FS
  > is fully visible in-process. **gondolin** mounts *only* cwd, so a
  > workspace-root sibling would be invisible — there the bundle is staged
  > under the repo instead and added to the checkout's local
  > `.git/info/exclude` (never committed). Non-pre-cloned workflows run
  > with cwd = the workspace root and clone the repo into a subdir.
  > `build`, `pr-review`, `pr-fix`, **`verify`, and `qa-test`** pre-clone
  > (`prepopulate_synth_branch: true` in their YAML + the pr-* dispatcher);
  > verify/qa-test were added so their browser-QA screenshots, written to
  > `.lastlight/<key>/` under the repo, land where `serverArtifacts()`
  > harvests them rather than orphaned at the workspace root.
- **bash** (`type: bash`) — runs a deterministic shell command
  (`command:`) **inside the sandbox container** (no LLM). Built on
  `DockerSandbox.runCommand` (the non-agent sibling of `runAgent`:
  `docker exec --user agent -w <cwd> … sh -c <cmd>`), running in the same
  workspace agent phases use (the host `workDir` persists across phases by
  taskId). Exit 0 = success; a non-zero exit **fails the phase** and cascades
  like any phase failure. The command is rendered through the template engine
  first (so it can reference `{{phaseOutputs.*}}`, `{{branch}}`, …), then a
  post-render `validateShellCommand` guard rejects any leftover `{{` marker.
  stdout is exposed downstream exactly like an agent phase
  (`output_var` → `{{phaseOutputs.<name>}}`); upstream string outputs
  are also forwarded as `LL_OUT_<PHASE>` env vars (single-line, ≤4KB).
  Honours `unrestricted_egress` / `sandbox_image` / `timeout_seconds` and
  `on_output` (`contains_BLOCKED` with its `unless_*` bypass, and
  `requires_marker`) exactly like an agent phase — build's `guardrails_gate`
  exits 0 and prints its READY/BLOCKED verdict for this. With no
  `timeout_seconds` it uses `sandbox.commandTimeoutSeconds` from resolved config. The run
  is mirrored to a session jsonl (command → `bash` tool_use, output →
  tool_result) so it shows in the dashboard + `lastlight session log` like an
  agent turn, with `turns: 0` and no model cost. On gondolin/none the command
  falls back to a host `spawnSync` in the workspace.
- **script** (`type: script`) — same machinery as `bash`, but runs an inline
  program (`script:`) with a runtime selected by `runtime:` — `js`/`ts` →
  `node` (TS via `--experimental-strip-types`), `python` → `uv run`. The source
  is written to a workspace-root sibling beside the skill bundle (`.lastlight-scripts/<phase>/script.<ext>`,
  never inside the repo git tree) and executed there. Python sources may carry
  a PEP 723 `# /// script` inline-dependency block — `uv run` resolves it from
  PyPI (already on the strict egress allowlist) into a cached venv
  (`UV_CACHE_DIR=/cache/uv`, `UV_PYTHON_DOWNLOADS=never` so it uses the baked-in
  python3).
- **fanout** (`type: fanout`) — N agent sessions run **concurrently
  inside ONE provisioned workspace**, declared as `branches:`. Handler:
  `handlers/fanout.ts`, registered on `EnginePorts.handlers` in
  `runner.ts` — the same seam `post-review` uses, so the engine core
  stays generic. Each branch inherits the phase's
  `prompt`/`skills`/`model`/`variant` and may override them, gets its own
  skill bundle, and gets its own `executions` row under
  `<phase>_branch_<name>` — which is what preserves resume, dedup,
  per-branch cost and the dashboard's longest-prefix grouping.
  `max_concurrent` is clamped by a backend ceiling (`none` 16, `docker` 6;
  `gondolin`/`smol`/`kubernetes` **1**, because each branch would be a
  micro-VM in the harness process). A ceiling of 1 runs them as a chain,
  byte-identical to declaring sequential phases. Branch `until_bash`
  gates run **after** the join and **sequentially** —
  `InProcessSandbox.runCommand` is a `spawnSync` that blocks the event
  loop, so interleaving would serialise the whole fan-out on the one
  backend it exists to speed up. They are observational unless the phase
  declares `on_branch_gate_failure: { retries: 1 }` (the `pr-review`
  `site-review` fan-out does): then a branch whose gate ran and said no is re-run once
  (`_regate` row) with the gate's output appended to its prompt, and
  gated again. **`skip_satisfied_branches: true`** runs each branch's
  gate once BEFORE the pool, sequentially: a branch whose gate already
  closes is reported done and starts no session. A **dynamic** fan-out
  (`branches_from: { file, max }` + a `branch:` template, which is
  `site-review`'s shape) reads its branch list from a workspace manifest
  INSIDE the session, before the pre-gate: `resolveManifest` reads it
  host-side through `hostAgentCwd` and resolves it with the engine's
  pure `resolveDynamicBranches` (`{{item.*}}` in scope; `until_bash`
  sees only the item). Zero items is a no-op success; past `max` is
  truncated with a warn; a bad manifest or name fails the PHASE (a
  `BranchManifestError`, one row, no branch started) rather than the
  run. The resolved plan lands in `scratch.fanout[<phase>]` before any
  branch runs (the dashboard's pending chips), and every branch result
  row carries `modelTemplate` for the evals recorder. A branch that died on a provider error (`error_agent`) is
  re-run once regardless of the soft policy. The node fails only when
  every branch failed; otherwise its failed branch rows carry
  `tolerated: true`, which the scheduler does not count against the
  workflow (a failed pr-review run leaves the head unassessed, and the
  review sweep re-dispatches it). No `approval_gate` (a fan-out cannot
  pause mid-flight) and no `loop:`/`generic_loop:` (the branches are the
  iteration shape). Isolation is by **disjoint output paths**, not
  separate checkouts. A branch may also declare **`context_file`** — a
  path relative to the AGENT'S CWD whose contents the harness reads and
  appends to that branch's prompt, so the model resolves no path at all
  (measured: 27 of 133 obligation reads across three stored `pr-review`
  runs resolved against the workspace root instead of the checkout and
  hit ENOENT). It resolves against `ProvisionResult.hostAgentCwd` — the
  host end of the `cwd` a `type: bash` phase runs in — and an unreadable
  path appends a loud NOT AVAILABLE notice rather than nothing. See
  `spec/06-workflow-engine.md` → "`fanout`".
- **survey-units** (`type: survey-units`) — the per-unit review survey of
  the `review.analysis` evidence pipeline (refused at boot on kubernetes,
  which has no host checkout). Handler: `handlers/survey-units.ts`, registered on
  `EnginePorts.handlers` in `runner.ts` like `post-review`/`fanout`. Runs
  **in the harness process — no sandbox, no agent**: reads
  `.lastlight/pr-review/units.json` (from the preceding `units` bash phase)
  out of the host checkout and makes ONE bounded, non-agentic model call per
  unit — `prompt:` (schema-required) as the system prompt, the unit's
  pre-rendered request as the user message — `surveyUnitConcurrency` at a
  time under one whole-phase deadline (`timeout_seconds`). Replies go back
  into the workspace for `units-ingest`, and into a reply cache under
  the BlobStore's `cache/unit-survey/<owner>/<repo>/` (`src/storage/`;
  `<stateDir>/blobs/…` on the default local store). It writes one virtual
  transcript through `AgenticShim` and an `executions` row (cost included),
  and it **succeeds on every path inside the phase** — `units-ingest`
  records every unanswered obligation. Needs a host-readable workspace
  (`handlers/host-repo-dir.ts`), so config load refuses the engine on
  `kubernetes`. See `docs/plans/pr-review-units-sites.md`.
- **loop-phase** — any phase with `loop:` set. Always executes as an
  agent phase internally, but repeated in `reviewer → fix → reviewer`
  pairs up to `max_cycles`. See loop iteration naming below.

`type: bash`/`type: script` phases share the agent phase's dedup ledger
(`runCommandPhase` → `runPhaseLedger`), so they get an `executions` row and
dedup on resume like everything else.

`generic_loop` is a second, newer loop mechanism with an `until`
expression (evaluated by `loop-eval.ts`) instead of fixed review/fix
cycles. Used for custom "retry until X" phases. Its `until_bash` exit-condition
runs **inside the sandbox** (via `executeCommand`, `writeSession: false`)
against the persisted workspace — exit 0 ends the loop. (It used to run on the
harness host via `execSync`; it now executes in the same container the phase
does.)

**`until` short-circuits `until_bash`.** A loop may declare both; `until` is
evaluated first and a match skips the command entirely. That pairing is how the
fix family stops paying for a gate that has nothing left to gate: both fix
workflows carry `until: "output.contains('outcome=pushed tried=')"` alongside
the `.git/lastlight-verify.sh` gate, so once the agent's `CI_FIX_COMPLETE`
marker says it pushed, the harness does **not** spin up a fresh container to
re-run a slower copy of the CI suite GitHub is already running on that commit.
It fires on `pushed` only — `no-change` / `gave-up` pushed nothing, so no
external check exists, the local gate is the only evidence there is, and its red
verdict is what earns the agent the next iteration (short-circuiting those too
would make `fix.localIterations` dead config). `tried=` is in the needle because
`renderAttemptLine` writes a replayed `{{priorAttempts}}` line *without* it, so
a quoted journal line from an earlier attempt can't trip the short-circuit —
`scratch` isn't available as an alternative inside a loop, since the scheduler
refreshes it per phase node rather than per iteration. Full contract +
the safety trade-off in [`spec/06-workflow-engine.md`](../../spec/06-workflow-engine.md).

**Templated phase budgets.** `timeout_seconds` and
`generic_loop.max_iterations` take either a plain positive integer or
`{ from: <dotted context path> }`. `from` is the same lookup
`{{a.b}}` performs, resolved once before the first iteration
(`resolveTemplatedNumber`, in the engine's `core/templated-number.ts`).
**There is no numeric fallback (issue #385):** a `from` that resolves to
nothing usable throws, naming the key — config is the single source of every
budget. (A legacy `default: N` is still accepted for overlay-forked YAML and
falls back with a warning; packaged workflows never use it.) Both fix workflows
read `fix.localIterations` / `gate.timeoutSeconds` this way, against the run's
effective (already repo-clamped) blocks; build reads `gate.phaseTimeoutSeconds`.
An agent phase's `timeout_seconds` bounds each agent run (standard and
reviewer-loop phases); on a `generic_loop` phase it bounds only the
`until_bash` check, which otherwise reads `timeouts.untilBashSeconds`.

**Soft-failure policy (`generic_loop.on_soft_failure`).** By default any
non-success iteration hard-fails the whole workflow. That's wrong for a
long interactive loop like `explore`'s `socratic` phase: a single degenerate
turn — the agent exits cleanly but emits no final text and no `agent_end`, so
`mapStopReason` returns `"unknown"` (a *soft* outcome, distinct from a real
crash) — would discard every accumulated Q&A round. Declaring
`on_soft_failure: { retries: N, then: fail | complete }` makes the loop
resilient: a soft iteration re-runs up to `N` times (under a distinct
`_iter_n_retry` ledger label), and if it's *still* soft, `then: complete`
treats the loop as finished (as if `until` matched) and advances downstream
with the work gathered so far, while `then: fail` (the default) keeps the
old hard-fail. The soft/hard split is the generic `isSoftOutcome(result)`
classifier (the engine's `core/outcome.ts`, shared with the reviewer loop's fallback
recovery and the durable context) — soft = `stopReason` `unknown` / `error_truncated`; hard =
terminated / `error_fatal` / `error_tool` / `error_exit_*`. Field absent ⇒
today's behavior exactly (only `explore.yaml`'s socratic phase opts in).

**No-op / empty-completion backstops.** Two guards stop a run that never
produced a real result from passing green — see
[`spec/06-workflow-engine.md`](../../spec/06-workflow-engine.md) for the
contract: (1) `on_output.requires_marker: "<MARKER>"` fails a phase whose final
output lacks the marker (a per-workflow postcondition — e.g. dependabot-pr-merge
requires `ASSESSMENT_COMPLETE`); (2) `reclassifySuccess` (executors/shared.ts)
demotes a terminal `agent_end` that carried **no final answer** (an empty
completion, including agentic-pi's synthesized backstop) from `success` to the
soft `unknown`, so it fails a plain phase and retries in a loop. It likewise demotes a run whose last reply stopped at the
provider's output-token cap (pi stop reason `length`) with no text of its own to
`error_truncated`, even when an earlier turn left text behind; a capped reply
that did write text passes as before.

## Per-phase sandbox requirement (`requires_sandbox`)

A phase can declare `requires_sandbox: docker | gondolin | none` to gate itself
on the backend the harness is actually running. If the active backend (the
run-level `config.sandbox`, defaulting to gondolin) doesn't match, the scheduler
**silently skips** the phase — recorded as a *non-failing* skip in the
`executions` ledger, exactly like a trigger-rule skip, and surfaced via the
phase's `messages.on_skipped_done`. This is safe-by-default graceful
degradation for phases whose tooling is baked only into a specific sandbox image
(e.g. a future `/demo` video-render step that needs the docker image): on a
gondolin-only host the step no-ops instead of failing the workflow.

The gate lives in `runWorkflow`'s scheduling loop (it filters ready nodes before
execution), not in `phaseConfigFor`. Because a skipped node is not `succeeded`,
a downstream phase depending on a gated phase via the default `all_success` rule
would itself skip — keep gated phases **terminal**, or give their dependants
`trigger_rule: all_done`.

### Per-phase sandbox image (`sandbox_image`)

A phase can declare `sandbox_image: qa` to run on the enriched browser-QA image
(`lastlight-sandbox-qa:latest` — Playwright + Chromium baked in) instead of the
lean default (`lastlight-sandbox:latest`). The field is overlaid by
`phaseConfigFor` onto `ExecutorConfig.sandboxImage`; only the docker path acts on
it (the orchestrator's `withSandbox` resolves `imageName` from `sandbox_image`
and passes it to `sandboxFor`; the `DockerSandbox` adapter forwards it to
`createTaskSandbox({ imageName })`). The image name is a fixed constant in
`src/sandbox/images.ts` (`SANDBOX_IMAGE_QA`) — not env-overridable.

Pair it with `requires_sandbox: docker` so the phase skips on gondolin. On the
docker backend the scheduler *also* skips it when the QA image isn't built
(`qaImageAvailable()` in `images.ts`, kept docker-free so the runner can import
it), recorded as the same non-failing skip. So the phase runs only where browser
QA is genuinely possible; otherwise it no-ops. This is the Tier B browser-QA
mechanism — see `docs/tier-b-browser-qa-scope.md` and `skills/browser-qa/`.

## Conditional skip (`skip_if`)

A phase can declare `skip_if:` — one expression, or a list (OR-ed) — evaluated
when the node becomes *ready*, against `{ ...ctx, phaseOutputs, scratch }`. A
match takes the **same non-failing skip path** as `requires_sandbox` above, so
the run still records `succeeded`. The grammar is the `until:` one
(`core/loop-eval.ts`); the useful form is a dotted read of a value an upstream
phase already **parsed** into `scratch`, e.g.
`scratch.fixMarkers.diagnosis.class == 'flaky'` on `pr-fix`/`dependabot-ci-fix`.
A `.contains()` against `phaseOutputs.<phase>` is available and is what those
rows used to do — don't: that is a substring match on the agent's whole
free-form output, so prose ("this is not `class=flaky`…") and a replayed
`{{priorAttempts}}` line both match it, `class=flaky-timeout` matches while
`class=probably-flaky` doesn't, and it is empty across a resume boundary (next
paragraph) so it fails open on exactly the verdicts it guards.

`requires_sandbox` gates on the phase being *unavailable*; `skip_if` gates on it
being *unnecessary*. The distinction from `on_output.contains_BLOCKED:
{action: fail}` is the whole point: a phase whose correct outcome is "there is
nothing downstream to do" must not paint the run red — a red run posts
`messages.on_failure`, offers a Retry that cannot succeed, pollutes the cost and
failure stats, and defeats the SHA dedup (which ignores failed runs).

Two scoping notes: `phaseOutputs` is empty across a resume boundary (see the
caveat above), so a guard that must survive resume should read `scratch`; and
every expression fails **open** — an unrecognised form or an absent variable
runs the phase. The `all_success` caveat for downstream phases applies here too.

**The guard list is composed per run, not just declared.** The grammar has no
negation, so a conditional row is not expressible — and the `flaky` cap needs
one ("skip on `class=flaky`, *unless* this PR already deferred twice"). Its
second term is a fact about the PR known before the run starts, so
`promoteFlakyDiagnosis` (`simple.ts`) drops that one expression from the `fix`
phase when `flakyDeferrals >= fix.maxFlakyDeferrals`, on a shallow copy of the
loader's cached definition (it is a process-global). Same seam, same run:
`escalateFixModel` swaps `models["pr-fix"]` for `models["pr-fix-retry"]` above
`fix.escalateModelAfterAttempt`, before `context.models` is persisted so the
admin panel shows the model the attempt used. Both read off `request.extra`,
where `renderContext` put them at dispatch, and both are inert when those are
absent — `promoteFlakyDiagnosis` reads `flakyDeferrals`, and `escalateFixModel`
reads `priorAttempts.length` rather than `attempt`: `attempt` re-arms on a push
or a recorded retry, the journal survives a retry, so the journal is the count
that knows how many times the PR has actually been tried.

## Per-phase egress policy

Any phase can declare `unrestricted_egress: true` to bypass the sandbox
HTTP egress allowlist for that phase only. Default (field absent or
`false`) runs with the allowlist from `src/sandbox/egress-allowlist.ts` —
GitHub, LLM provider hosts, public package registries. When `true`:

- **gondolin**: agentic-pi receives `allowedHttpHosts: ["*"]` (wildcard
  allow-all). The QEMU-layer block is bypassed but private-IP rules at
  lower layers still apply.
- **docker**: the sandbox container's `--dns` flag points at
  `coredns-open` (172.30.0.11) instead of `coredns-strict`. That coredns
  resolves any hostname to `nginx-egress-open`'s IP, which tunnels
  whatever SNI it sees. Cloud-metadata literals (`169.254.169.254`,
  `metadata.google.internal`) are still NXDOMAIN'd by coredns-open as
  a hard SSRF floor.

Use sparingly — this is the exfil control the allowlist exists to enforce.
Typical use case is an `explore` phase that needs to search third-party
documentation. The setting is propagated by `phaseConfigFor()` in
`runner.ts`, which overlays `phase.unrestricted_egress` onto the
`ExecutorConfig` before each `runPhase` call.

A sibling YAML field, `web_search: true`, opts the phase into
agentic-pi's `web_search` / `web_fetch` tools. It uses the same
`phaseConfigFor` overlay and the same opt-in-per-phase convention as
`unrestricted_egress`. Phases that opt into web search usually also
want `unrestricted_egress: true` because `web_fetch` against
third-party docs goes through the same firewall path. See the
"Environment" section of the top-level `CLAUDE.md` for the required
provider env vars.

## Per-phase command policy (`command_policy`)

An agent phase or fan-out branch can allow / log / block the `install`,
`install-scratch`, `test` and `host` (reaching outside the workspace, #404)
bash command classes (issue #403). The schema and
the templated-mode resolver are `packages/workflow-engine/src/core/command-policy.ts`;
`phaseConfigFor` resolves it onto `ExecutorConfig.commandPolicy` (so it needs
the run `ctx` — every call site passes it); the orchestrator forwards it as the
`commandPolicy` run option and the `AGENTIC_PI_COMMAND_POLICY` sandbox env; the
enforcement and pattern table live in `packages/agentic-pi/src/command-policy.ts`.
A branch policy replaces the phase's whole (`fanout.ts` `branchPhase`). A
`{ from: key }` mode with no `default` throws when the key is absent — the
pr-review keys (`probeTestPolicy`, `probeScratchInstallPolicy`,
`reviewInstallPolicy`) are seeded in `pr-decisions.ts` `specContext`, so a test
that hand-builds a pr-review context must seed them too.

## One scheduler (every workflow is a DAG)

There is a single scheduler — no separate linear/DAG paths. `runWorkflow`
builds a DAG with `buildDag(phases, { chainIfNoDeps: true })`:

- **No `depends_on`** (every production workflow) → chain synthesis adds
  `depends_on: [previousPhase]` (`all_success`) to each phase, reproducing the
  old linear semantics including the failure cascade.
- **Any `depends_on` declared** (only `examples/parallel-review.yaml`) → the
  declared edges are used as-is.

The scheduler then loops `while (!isComplete(dag))`: it skips nodes whose
trigger rule fails (a failure cascades down the chain as **skips**, recorded
in the `executions` ledger), and runs the earliest-declared ready node — **one
at a time, sequentially, in declaration order**.

**Concurrency across DAG nodes is still deferred** (it needs per-phase git
worktrees; see `docs/plans/deterministic-pr-levers.md` §WP5 for
the four blockers). **Concurrency *within* a node exists today** — `type:
fanout` runs N agent sessions against the one provisioned workspace. See "Phase
types" above.

- **One workspace.** Every phase and every loop iteration uses the single
  `ctx.taskId`. The sandbox workspace persists between phases (architect writes
  `plan.md`, executor reads it). The old DAG path's per-phase
  `${taskId}-${phaseName}` clones are gone.
- **Uniform skip semantics.** A node runs iff its trigger rule (`all_success`
  default, `one_success`, `none_failed`, `none_failed_min_one_success`,
  `all_done`) is satisfied by its deps' statuses — `none_failed` is the one
  that passes when every dep was skipped; otherwise it is skipped (no downstream agent calls; the
  run ends `success: false`). `isTerminated` errors (OOM/cancel) are not
  reported as phase failures, and the failing node's error propagates to the
  run.
- Loop iterations run serially within their node because each fix cycle reads
  the previous reviewer verdict.

## Loop iteration naming

The dashboard's pipeline diagram and the approval gate state machine both
rely on predictable phase names for dynamically-created iterations.

```
First reviewer pass       → reviewer
  approves                → workflow continues
  requests changes
    Fix cycle 1           → reviewer_fix_1       (runs the executor with fix_prompt)
    Re-review (cycle 1)   → reviewer_recheck_1   (runs reviewer again)
    …
    Fix cycle 2           → reviewer_fix_2
    Re-review (cycle 2)   → reviewer_recheck_2
```

All generated labels are built by `PhaseRef.format()` (`phase-ref.ts`) — the
single authority — and parsed back via `PhaseRef.parse()` (base + kind).
`n` is the 1-based **cycle**; `fix_k` and `recheck_k` pair within a
cycle:

- `${parentPhaseName}` — the initial run
- `${parentPhaseName}_fix_${n}` — the nth fix cycle
- `${parentPhaseName}_recheck_${n}` — the nth re-review
- `${parentPhaseName}_iter_${n}` — generic-loop iteration n
- `${parentPhaseName}_iter_${n}_retry` — the one-shot retry of a generic-loop
  iteration whose first attempt came back soft (see `on_soft_failure` above); it
  gets its own ledger row so resume/dedup treats it as a distinct step, and the
  dashboard's longest-prefix grouping still nests it under the parent
- `${parentPhaseName}_iter_${n}_check` — the `generic_loop.until_bash` exit
  check that follows iteration n (see "Recording the loop" below). Ledger row
  only: it is never a phase, never enters `phase_history`, and never becomes
  `current_phase`.
- `${parentPhaseName}_branch_${name}` — one branch of a `type: fanout` phase,
  plus `_retry` (its one-shot soft retry), `_check` (its `until_bash` gate) and
  `_regate` (its `on_branch_gate_failure` re-run).
  This is why a fanout **branch name may not contain an underscore** and may not
  end in `-retry`/`-check`/`-regate`: the name is a ledger key and `PhaseRef` parses these
  suffixes off it. The schema rejects both, and `parse()` is ordered so the
  suffixed forms win.

The legacy bare-numeric re-review form (`reviewer_2`) is **dropped** — it was
untagged, ambiguous with literal phase names, and inconsistent with the
`_fix_`/`_iter_` tags. It is neither produced nor recognized on resume.

The dashboard's YAML pipeline diagram (deleted with the YAML endpoints) grouped
these under the declared parent by longest prefix; a YAML-era run now renders as
a plain list of its own rows (`dashboard/src/lib/run-phase-list.ts`).

### Recording the loop

**An iteration is persisted when its WORK finishes, not when the loop's exit
condition resolves.** Everything after the agent turn — the `until` expression
and especially the `until_bash` command — is the loop asking "are we done?", not
the iteration still working. So `persistPhase(<phase>_iter_N, "iteration N —
work complete")` and the iteration's `recordOutputText` both fire *before* the
condition is evaluated. Prod run `49c101aa` is why: it sat 6m48s in `until_bash`
advertising `currentPhase: "diagnose"` (a phase that had ended 12 minutes
earlier) with `fix_iter_1` missing from `phase_history` although it had
completed.

**`until_bash` gets its own `executions` row** (`<phase>_iter_N_check`) —
`recordStart` before the command, `recordFinish` + `recordOutputText` after. It
is a real sandbox command that can run for minutes, and an open row with a start
time is how every renderer already draws "in flight, since N". Two deliberate
properties:

- It **bypasses** `runPhaseLedger` / `shouldRunPhase`. A condition must be
  re-evaluated every time it is asked; a dedup hit replaying a stale verdict
  against a since-changed workspace is the bug the row exists to expose. Its
  dedup key is distinct from the iteration's, so it can never mark a phase done
  or be resumed into.
- `success` records whether the check **ran**, not what it said. A red gate is
  the loop working as designed, so the verdict lands in `stop_reason` as
  `condition_met` / `condition_not_met`. The dashboard renders the latter as its
  own muted `unmet` tone (neither green nor red) and the CLI as `↻`.

When the condition IS met, a *second* history entry is appended for the same
label (`iteration N — condition met`). Two distinct events, and keeping them
apart is what makes the gap legible; every reader folds a repeated label
last-wins (the pipeline's history `Map`, both resume paths' `Set` of names,
`PhaseDetailPanel`'s `.at(-1)`). Covered by
`tests/workflows/generic-loop-check-row.test.ts`.

## Approval gates

Any phase can declare `approval_gate: <name>` (or `loop.approval_gate:
<name>`). When the runner reaches one it:

1. Calls `persistPhase(phaseName, …)` so the `phase_history` records it.
2. Writes a row to `workflow_approvals` with status `pending`.
3. Sets the workflow run status to `paused` and returns
   `{ success: true, paused: true, phases }`. The dispatch path in
   `src/server.ts` swallows this as a non-failure.

A gate can also name the artifact it's asking a human to approve via
`approval_artifact: <filename>` (alongside `approval_gate` / inside `loop:`),
e.g. `architect-plan.md` or `reviewer-verdict.md`. The filename is stored on
the `workflow_approvals` row (`artifact` column) and powers the **focused
approval view** (below). The gate's `approval_gate_message` can deep-link to
that view with the `{{approvalUrl}}` template helper — `PhaseExecutor.
pauseForApproval` injects the freshly-minted `approvalId` into the message
render context, and `{{approvalUrl}}` renders `${publicUrl}/admin/?approval=<id>`
(empty when no `PUBLIC_URL` is configured, so the rest of the message still
posts). This works identically for GitHub- and Slack-initiated runs — both
build the same template context with `publicUrl = callbacks.publicUrl`.

The user then resolves the gate via one of:

- **GitHub comment**: `@last-light approve` / `@last-light reject <reason>`.
  Router classifies it and dispatches the `approval-response` skill.
- **Slack slash**: `/approve [workflowRunId]`, `/reject [id] [reason]`.
- **Dashboard**: approve/reject button on the workflow detail page, or the
  **focused approval view** at `/admin/?approval=<id>` (deep-linked from the
  gate message / the run-detail banner's "Open focused review" link). It loads
  `GET /admin/api/approvals/:id`, which enriches the approval with an
  `artifactRef` derived from the run (`context.owner` + bare `repo` +
  `buildAssetIssueKey`): in **server** storage mode the view embeds the
  artifact editor (edit + save the store doc, then approve); in **repo** mode it
  links out to the doc's file on GitHub (`context.branch` + `issueDir`). Both
  approve/reject go through the same `POST /approvals/:id/respond` →
  `config.resumeWorkflow` path as the inline button.

All three paths funnel into the same `resumeWorkflowRun(run, sender)`
callback wired in `src/server.ts`. It updates `workflow_approvals`,
flips the run back to `running`, and re-enters `runSimpleWorkflow`. The
runner re-runs from the top and the `executions` ledger (`shouldRunPhase`)
skips already-completed phases, so the re-entry picks up exactly where it
paused. For a standalone **approve** gate the gated phase is already `done` so
the runner proceeds past it; for a **reply** gate the generic-loop node resumes
from `scratch.iteration`. A **reviewer-loop** gate (`loop.approval_gate`) is
mid-loop, so it persists `scratch["rloop:<phase>"].pausedAtCycle` before
pausing and persists each review's output: on resume the loop re-derives the
prior review's verdict from that output (a dedup-`done` review is **not**
assumed APPROVED) and runs the fix cycle for the approved gate rather than
re-pausing. No `currentPhase`-reset scaffolding is involved.

## taskId scoping

Linear and DAG runs compute the taskId once in `simple.ts` and store it
on `workflow_runs.context.taskId`:

```
${repo}-${issueNumber}-${workflowName}-${runId.slice(0, 8)}
```

- Includes the run id suffix so two parallel runs against the same
  issue can't collide on the sandbox workspace.
- The scheduler passes this exact taskId to every `runPhase` call →
  all phases **and all loop iterations** share one workspace (fixes read
  the reviewer's output from the same checkout). The old DAG path's
  per-phase `${taskId}-${phaseName}` clones are gone.

`resume.ts` reconstructs the taskId from the stored `context.taskId` so
a resumed run lands in the same sandbox dir the original started in. It also
restores the dispatch's whole template context from the row
(`restoredDispatchContext` — everything but the keys resume owns: bare `repo`,
taskId, branch, models, …). Every resume path needs it — boot recovery,
Retry, and an **admission promotion** of a run created `queued` at the cap: a
pr-review that lost `analysisEnabled` skipped all its analysis phases and
posted the light review instead.

**Per-PR reuse exception (issue #107).** A workflow declaring
`workspace: per-target-reuse` (`pr-review`, `pr-fix`, `dependabot-ci-fix`,
`dependabot-pr-merge`) **drops** the run-id
suffix — their taskId is keyed by (repo, PR) rather than per-run. A
re-review of the same PR (push → `synchronize`, cron PR-review fanout)
therefore lands in the **same** sandbox dir, so `prePopulateWorkspace` does
`git fetch` + `reset --hard` + `git clean -fdx -e node_modules` instead of
a fresh 1.3G clone + full install, and N dirs/PR collapse to 1 (cutting the
#106 churn at its source).

**The fix family shares one workspace.** Every workflow declaring
`pr_fix_shaped: true` (`pr-fix`, `dependabot-ci-fix`) uses the *same*
key, `${repo}-${prNumber}-fix`, rather than `…-${workflowName}`. The
PR-scoped run lock (below) means only one of them can be in flight for a PR
at a time, so two directories were pure waste — and routing genuinely
varies: an `@bot fix this` comment on a red Dependabot PR is an LLM
decision that can land on either workflow, so attempt 2 would otherwise
re-clone and re-install from cold just because the event arrived
differently. Everything else keeps `${repo}-${number}-${workflowName}`;
`dependabot-pr-merge` has no checkout to share and `pr-review` must not
share a tree with an agent that is rewriting it.

**Per-target recreate (issue #153).** `workspace: per-target-recreate`
(`build`) *also* drops the run-id suffix (taskId `${repo}-${issueNumber}-build`)
so a re-triggered build lands in the **same** sandbox dir — but on a
*different*-run marker it **deletes the leftover checkout and re-clones from the
default branch** instead of refreshing the (stale) feature branch. An incomplete
build is therefore disposable: re-running it starts again off current `main`,
and its `lastlight/N-slug` branch is always cut from the latest default, never a
stale pushed branch. This is driven by `recreateFromBase` on `GitSandboxAccess`
/ `PrePopulateSpec` (set in `gitSandboxAccessForWorkflow`). The REMOTE branch of the same name is handled
separately, at the run's first admission (`stale-build-branch.ts`, called from
the durable bridge's `onStart`): deleted when it holds only the bot's commits
and no open PR, otherwise kept with a warning — see `spec/09-sandbox.md`.

Concurrency on a PR is held off by the **PR-scoped run lock** — the
`runInFlight` field of the snapshot the dispatch gate resolves
(`src/engine/pr-state.ts`; one live run at a time across `pr-fix`,
`dependabot-ci-fix`, `dependabot-pr-merge`, `pr-review`, `paused` included,
because a paused run still owns its workspace). This is not a refinement of the
old `isRunning(skill, triggerId)` guard: **that guard never worked at all.** It
is called with a bare workflow name and a bare issue number, while every phase
ledger row is written by `phase-executor.ts` with `skill = "<workflow>:<phase>"`
and `trigger_id = "owner/repo#N"` — no row could ever match both predicates, so
it always returned false. It survives only for the non-PR workflows, which have
no snapshot. Everything else here is unchanged: `runs.getByTrigger` reuse, and
the cross-run vs same-run distinction made by
a `<workDir>/.lastlight-run` marker stamped with the owning run id (same id →
preserve the checkout for the next phase — the architect's `plan.md` survives;
different id → refresh for pr-review/pr-fix, recreate-from-base for build). The
workspace-provisioning policy sets live in `src/workflows/target-policy.ts`; the
clone logic is in `src/sandbox/index.ts`.

## Per-repo config layer (issue #180)

The target repo may commit a `.lastlight/` directory that overrides a bounded
subset of config for runs against itself (full contract:
`apps/server/CLAUDE.md` → "Per-repo config layer", `spec/02-configuration.md`).
What the runner has to know:

- **Where it enters.** `resolveRepoRunConfig` (`repo-run-config.ts`) runs once at the
  `dispatchWorkflow` choke point in `src/server.ts` and the result rides
  `SimpleWorkflowRequest.repoConfig`. `runWorkflow` takes it as a trailing,
  **defaulted** 10th parameter — defaulted so `runWorkflow.length` stays 9, the
  frozen `lastlight/evals` surface pinned by `evals-contract.test.ts`.
- **Effective maps, not deltas.** `repoConfig.models` / `.variants` / `.approval`
  are already `base ⊕ repo`, so `simple.ts` and `runWorkflow` just substitute
  them (`effectiveModels`, `effectiveVariants`, `effectiveApproval`) — the
  `{{models.<phase>}}` template chain and `gateEnabled` need no knowledge of the
  layer. No repo layer ⇒ these are the caller's own maps by identity.
- **Per-run asset resolver, never a global.** `runAssetResolver()` builds
  `createAssetResolver([...getAssetLayers(), makeLayer("repo", assetRoot)],
  getDisabledAssets(), { agentContextAdditiveOnly: true })` and that resolver
  backs `EnginePorts.assets` (`loadPromptTemplate` + `resolveSkillPaths`) for the
  whole run. **Not** `configureWorkflowAssets` — several workflows and a cron
  fan-out are in flight at once, so mutating the module globals would leak one
  repo's prompts into another run.
- **Agent context is composed once, here.** `runAgentContext()` calls
  `assets.loadAgentContext()` and the result is threaded as
  `ExecutorConfig.agentContext`. This is the *only* channel by which a repo's
  `agent-context/*.md` reaches `AGENTS.md`, and `agentContextAdditiveOnly` is
  what stops a repo shadowing `soul.md` / `rules.md` / `security.md`. Downstream
  (the orchestrator's workspace write, the k8s `AgentContextSink`) uses the value
  verbatim.
- **Failure rule.** Every step above is best-effort: a missing cache dir or an
  unreadable file drops the layer with a logged warning and the run continues on
  the operator's assets. A repo's config can never fail a run.
- **Reporting.** Resolver warnings (a dropped repo agent-context file) are
  written to `workflow_runs.scratch.repoConfig.assetWarnings` in `runWorkflow`'s
  `finally`, so a failed run still explains what was ignored.
- **Resume restores, never re-resolves.** `resume.ts` rebuilds the layer from
  `context.repoConfig` (`restoreRepoRunConfig`), pinning the asset tree by exact
  tree sha; an edit made while the run was paused/queued/dead cannot retarget it
  mid-flight. If the tree is gone, the asset layer is dropped with a
  `scratch.repoConfig.restoreWarnings` note rather than swapped for today's.
- **Durable runs do the same** (`durable/repo-assets.ts`): dispatch stores the
  same `repoConfigRunRecord` on the row, and every execution (the first one
  too) restores the layer at its tree sha. The agent context is composed once
  and snapshotted with the run's blobs, and prompts are snapshotted, so a lost
  tree degrades only the skills.

## Templates

`templates.ts` renders phase prompts, approval-gate messages, and
notification strings. Variables come from two places:

- **Run-scoped context** built in `simple.ts`: `owner`, `repo`,
  `issueNumber`, `issueTitle`, `issueBody`, `issueLabels`, `commentBody`,
  `sender`, `branch`, `taskId`, `issueDir`, `contextSnapshot`, plus the
  **effective** `models` / `variants` maps (the repo layer already folded in)
  and `...request.extra`.
- **Phase-scoped context** assembled inside `runPhase`: `phaseOutputs`
  (a map keyed by declared `output_var` in each phase), `fixCycle`
  (loop only), and the most recent `previousOutput`.

Loop phases render the `fix_prompt` and `re_review_prompt` through the
same engine, so they can reference `{{phaseOutputs.reviewer.output}}`
and similar.

## Testing

Unit tests for every non-trivial piece live alongside the source:

- `runner.test.ts` — covers the unified scheduler: chain + declared-DAG
  workflows, context phases, loop cycles, approval gates, ledger-driven
  resume, guardrails bypass, sequential ordering, one-workspace, and
  skip-in-ledger.
- `phase-executor.test.ts` — direct unit tests for `PhaseExecutor.execute`
  with fake collaborators (each per-phase body, gates, dedup).
- `golden-build.test.ts` — pins `build.yaml`'s phase sequence under the
  unified scheduler (regression guard against reorders).
- `dag.test.ts` — pure graph scheduling + chain synthesis.
- `loader.test.ts` — YAML validation.
- `templates.test.ts` — variable substitution and `unless_*`.
- `loop-eval.test.ts` — expression evaluator.

Run them with `npx vitest run src/workflows/` from the repo root.
