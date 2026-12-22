# Workflow runtime

This is where the harness executes agent work. Everything that runs more than
one agent call (build cycles, triage scans, health reports, PR reviews) is a
**durable TypeScript workflow**: a `defineWorkflow` definition in
`apps/server/workflows/<name>.ts` (beside its prompts and scripts, where an
overlay keeps its own), run on OpenWorkflow through the engine adapter in
`durable/engine/`. The YAML dialect and its runner were deleted in #435 Phase 3,
slice 4c; an overlay `workflows/*.yaml` now fails the boot, and an overlay adds
or replaces a workflow with `workflows/<name>.ts` instead (Phase 6, `overlay/`).
The kernel itself (`WorkflowContext`, `DurableStep`, the `workflowTest`
harness) lives in `packages/workflow-engine/src/durable/`; see
[`packages/workflow-engine/CLAUDE.md`](../../../../packages/workflow-engine/CLAUDE.md).

## Files

| File | Role |
|---|---|
| `loader.ts` | Re-export of `lastlight-shared/workflow-loader`: layered prompts, scripts, skills, agent-context and crons. Reads no workflow YAML; an overlay `workflows/*.yaml` fails the boot (#435 Phase 3, slice 4c). |
| `admission.ts` | The workflow cap: admits `queued` rows (durable branch: `durable.dispatch`), one PR-scoped run per PR at a time (the first queued, and only while none on the PR is running or paused: the PR run lock's admission half, #435 Phase 6 slice 2f, whose waiters the TTL never expires), expires a row queued past `maxQueueWaitMs` (its notice through `transportFor`), and fails an engine-less queued row (defensive; nothing queues one) with `NO_ENGINE_ERROR`. |
| `boot-recovery.ts` | Boot requeue of `queued` rows left by the last process (after `closeEngineLessRuns`). |
| `live-runs.ts` | In-process registry of live runs (`isRunLive`, `waitForRunToStop`), read by the supersede wait and the prePopulate guard. `DurableRuntime` registers a run for each execution and for each step body until it settles (a cancelled step's body can outlive the execution the engine ended). |
| `handlers/` | What the durable pr-review effects run: `post-review.ts` (`reviewPoster`, `publishReviewPost`), `survey-units.ts` (`surveyUnitsBody`), `fanout.ts` (the site-review lane helpers: `BACKEND_MAX_CONCURRENT`, `branchContextAppendix`, `gateRetrySection`, `isProviderError`). No phase-type handlers remain. |
| `templates.ts` | Mustache-ish template engine. Handles `{{branch}}`, `{{issueDir}}`, `{{contextSnapshot}}`, `{{models.architect}}`, `{{phaseOutputs.guardrails.output}}`, list iteration, and `unless_*` clauses. |
| `repo-run-config.ts` | The per-repo `.lastlight/` layer of one run (issue #180): `resolveRepoRunConfig` (dispatch), `repoConfigRunRecord` (the record on `context.repoConfig`), `restoreRepoRunConfig` (every durable execution, via `durable/repo-assets.ts`), `RunRepoConfig`. Exported through `src/evals-api.ts`. |
| `run-setup.ts` | Run-scope facts resolved at dispatch: `resolveRunBranch` (`{{branch}}` + pre-clone), `artifactIssueDir` (`{{issueDir}}`), `buildContextSnapshot` (`{{contextSnapshot}}`). |
| `run-approval.ts` | What an autonomous dispatch changes: `composeRunApproval` (the run's frozen approval map, `ApprovalGateConfig`) and `resolveAutonomyMerge` (`{{autonomyMerge.*}}`). |
| `fix-policy.ts` | Per-attempt fix policy resolved at dispatch: `escalateFixModel`, `isFlakyPromoted`. |
| `target-policy.ts` | The other five per-workflow runtime facts, read off each registered definition's `policy` block through the catalog and memoised on `catalogVersion()`: `gitAccess` (the token profile a run is minted), `workspace` (`per-run` / `per-target-reuse` / `per-target-recreate`), `prepopulateSynthBranch`, `prepopulatePrHeadRef`, `prFixShaped`. Each was a hardcoded name table until issue #368. A name with no definition (an in-process handler) gets `DEFAULT_POLICY`. |
| `pr-scope.ts` | Which workflows are PR-SCOPED, derived from each definition's `policy.prScoped` through the catalog. The span of the PR run lock, the per-head-SHA dedup, escalation and the `PrState` snapshot. Metadata rather than a hardcoded name set because which workflow handles a PR event is configurable (each workflow's `on:`; the `routes.github.*` remap it replaced used to drop the whole gate silently, issue #256); `validateTriggers` warns when a pull-request trigger targets a workflow that is not PR-scoped. |
| `catalog.ts` + `catalog-validate.ts` | The workflow catalog (#435 Phase 3, slice 4): every question ABOUT the workflows — `listWorkflows()`, `findWorkflow(name)`, `workflowByIntent(intent)` — answered from the registered durable definitions (`startServer` installs the built-ins plus any `durableWorkflows` with `setWorkflowCatalog`), minus `disabled.workflows`. The router's intent fallback, the composed classifier and chat prompts, the trigger table, `pr-scope.ts`, `target-policy.ts` and the admin route graph read it; none reads workflow YAML. `validateWorkflowCatalog` runs at boot: unique, non-reserved, token-distinct classifier intents; policy invariants (`prFixShaped` ⇒ `prScoped`; `per-target-recreate` needs a pre-populate source); every prompt and skill an enabled workflow declares (`definition.assets`; a definition with none is skipped) resolves and is not disabled; every `on:` trigger (`validateTriggers`). Tests build definitions with `tests/workflows/support/catalog.ts`. |
| `public.ts` | The public module `lastlight-core/workflows` (#435 Phase 6, decision 2; an `exports` subpath built like `./evals`): re-exports of the helpers a workflow uses (`modelFor`/`variantFor`/`DurableConfigView`, `phaseNote`/`postFinal`/`postPrLink`, `phase`/`phaseIfAvailable`/`turnFailed`, `sandboxAvailable`, `textBrowserSynth`, `lookupVar`/`varText`, the fix loop, pr-review's effects/triage/analysis and fan-out lane helpers, the engine's dynamic-branch parsers, `z`). **The import rule**: a port (any `apps/server/workflows/*.ts`) imports only `lastlight-workflow-engine/durable`, `lastlight-core/workflows`, `zod`, `node:*` and sibling ports, so a port copied verbatim into an overlay compiles; `tests/workflows/durable/port-imports.test.ts` fails on anything else, naming file and specifier. A port needing a new helper re-exports it here. The self-reference resolves through `package.json` `exports` at run time (Node resolves a package's own name); `tsconfig.json` / `tsconfig.graph.json` `paths` and the vitest alias map it to this source file for tsc, the graph extractor and tests. Each built-in also declares `assets` (its prompts and skills), pinned to its source by `tests/workflows/workflow-assets-manifest.test.ts`, which writes `apps/server/workflow-assets.json` for the CLI's `fork` (`UPDATE_WORKFLOW_ASSETS=1`). |
| `overlay/` | Overlay TypeScript workflows (#435 Phase 6, slice 3). `load.ts`: `loadOverlayWorkflows(overlayDir)` imports `<overlay>/workflows/*.ts` (top level; helpers in a subdirectory), each exporting `definition` (from `defineWorkflow`, named after its file) and optionally `configLayer`, and hashes each file plus its relative-import closure (`overlaySourceHash`); errors name the file. `hooks.ts`: `registerOverlayRoot` installs one `module.registerHooks` (bare imports from an overlay file resolve from core's location; `./x.js` → `./x.ts`; overlay `.ts` loads as ESM), for the image (`node dist`) and dev (`tsx`); vitest needs none (vite resolves bare imports from its root and aliases `lastlight-core/workflows`). `versions.ts`: `checkOverlayVersions` records `{ version, hash }` per workflow in `harness_settings` (`overlay-workflow-sources`) and refuses a hash change without a version bump. The registry (`durable/registry.ts`: `installOverlayWorkflows`, `registeredWorkflows`, `configOptionLayer`) lays them over the built-ins: a same-name file replaces the built-in (and must not reuse its version), a new name adds. `startServer` loads them before installing the catalog. `check.ts` + `check-cli.ts` (slice 4): the `lastlight-workflows check <overlayDir>` bin, run in the image by `lastlight server update` and the overlay's `validate.yml`: typechecks `workflows/**/*.ts` with core's `typescript` (files copied to a temp dir beside a `node_modules` link to core's, `lastlight-core/workflows` mapped to `public.ts`/`public.d.ts`), then, if clean, the loader's DB-free checks (`loadOverlayWorkflowFile`, built-in version reuse, declared assets resolve, used assets declared, `workflows.<name>` blocks), each `file:line:col`. Then, for every overlay, `boot-checks.ts` `runBootChecks`: every DB-free boot refusal (config incl. `routes:`, asset layers, overlay registry, the whole catalog, option blocks), the one function `startServer` also calls; and, with `--previous-hashes` (the running server's records, from `lastlight-workflows hashes` in the live container), `versions.ts` `overlayVersionProblems`, the rule boot's `checkOverlayVersions` applies. The hash helpers (`overlaySourceHash`, `overlayWorkflowFiles`) live in `lastlight-shared/overlay-workflow-files` so the CLI's graph extraction stamps the same hash. |
| `workflow-options.ts` | `validateWorkflowOptionBlocks`: the operator's `workflows.<name>:` blocks (config.yaml, #435 Phase 6 decision 11) checked at boot against the registered definitions (unknown workflow, an undeclared key at any depth via `unknownOptionKeys`, a key the configLayer composes from approval/autonomy (`approvalOwnedOptionKeys`, probed; `build`'s `approvalGates`/`autonomous`/`autonomyMerge`), a value the schema rejects once laid over the workflow's `configLayer` (`bootOptionBlockBase`, `portConfigLayer`)). `configOptionLayer` lays a block over the workflow's `configLayer` at dispatch. |
| `verdict.ts` | Re-export of `lastlight-workflow-engine` (`parseReviewerVerdict(output) → { verdict, viaFallback }`, the one pure parser for a reviewer's `VERDICT:` marker). The durable `reviewLoop` reads verdicts through it, and `handlers/verdict-reader.ts` recovers one from `reviewer-verdict.md` when the marker is missing. |
| `triggers.ts` | Routing facts read off each workflow's `on:` (#435 Phase 6; `routes:` is retired, an overlay that sets it fails the boot): the trigger table the dashboard shows (event, command, intent and Slack rows, a guarded row naming its guard; plus `getCrons()`), `resolveIntentHandler` (the workflow whose `on:` names the intent on Slack → the workflow claiming it → `CONTROL_INTENT_HANDLERS` → the intent), `issueTriggerWorkflows` (the board's allow-list: `issue.opened` / `issue.labeled` / a `build` request on an issue) and `prBuildWorkflow` (the PR retry fallback). The admin `/route-graph` derives its edges from the same matchers. |
| `triggers/` | `on:` trigger guards (#435 Phase 6, slice 2): `defineGuard` + `GuardInput` (`guard.ts`), `EventFacts` (`facts.ts`: the per-event model calls, memoised, the classifier injected), the built-in guards (`guards.ts`: `issueIsQuestion`/`issueIsWork`, `autonomyStage`, `reviewRequestLabel`, `requestedFromBot`, `dependencyPr`/`notDependencyPr`, `retryDependency`/`retryNonDependency`, `reporterRetriage`, `securityScanSummary`, `slackRepoTarget(opts)`, `slackRepoOptional`, `oneExplorationPerTicket`, `oneBuildPerTicket`), re-exported by `public.ts`, and `policy.ts` (the router's helpers, moved so router and guards share them). Must never import `catalog.ts` or the classifier, even transitively (the catalog imports the ports, which import the guards): `tests/workflows/triggers/import-cycle.test.ts`. Built-ins declare `on:`; `tests/workflows/workflow-triggers-manifest.test.ts` pins each one's matchers and `validateTriggers` (`catalog-validate.ts`) checks them at boot. The router (`src/engine/router.ts`) reads them through `match.ts` (`candidates(defs, probe)`: which matchers fit an event, a typed command or a classified intent on a surface; `commandVerbs`: the order verbs are tried) and builds each matched workflow's context with `context.ts` (one table reproducing every historical context shape and `_routeKey`; the handler keys `github.pr_fix` / `github.issue_build` / `slack.build` only for the PR-fix family and `build`). A throwing guard skips its own candidate only; a workflow runs once per event (one `ran` set across the event and mention paths); a comment's event routes keep the mention path's reply (`handlers` + `reply`); unguarded label matchers never see a bot-sent label event. Every matching workflow runs: the router returns `{ action: "handlers", routes }` and the dispatcher loops (transcript wrap and 👀 ack once per event; kill switch, PR state, gate and handler per route). |
| `usage-wait.ts` | `nextNotBefore`, re-exported by `admission.ts`. The durable kernel clamps its own usage-limit wait (`usageLimitNotBefore` in the engine's `durable/context.ts`). |
| `durable/engine/` | The durable-workflow engine adapter (#435; the only engine since the Phase 3 cut-over): `OpenWorkflowEngine` runs OpenWorkflow over `StateDb`'s client and its `ow_*` tables, and implements the `DurableStep` port (per-step abort signal plus a cancel watcher, `renamedFrom`, one-attempt default retries, a clock-independent `parked` status). The only directory in core allowed to import `openworkflow*` (`scripts/lint-import-boundaries.mjs`). Conformance runs on SQLite, PGlite and real Postgres (`tests/workflows/durable/engine*.test.ts`). |
| `apps/server/workflows/*.ts` + `durable/registry.ts` + graphs | The ported workflows (#435 Phase 2; every dispatch runs one since the Phase 3 cut-over, and a name with no port is refused): one module per workflow at `apps/server/workflows/<name>.ts`, beside `workflows/prompts/` and `workflows/scripts/` (the same relative path an overlay fork takes), exporting `definition` and a composable `run`, plus `configLayer(cfg)` mapping the run's effective config (`durable/config-view.ts`) to its options. `durable/registry.ts` is the registry (`BUILT_IN_NAMES`, `builtInDurableWorkflows`, `configOptionLayer`). The ports are outside `src/` (core's `tsc` has rootDir `src`), so the registry loads them by path with a top-level await, from `apps/server/workflows/<name>.ts` under tsx and vitest and from `dist/builtin-workflows/<name>.js` once built; `build` runs a second `tsc -p tsconfig.workflows.build.json` that emits them there, resolving `lastlight-core/workflows` through the package's own `exports` to `dist/workflows/public.d.ts`. `tsconfig.workflows.json` typechecks them against the sources (in `typecheck`) and is the project `lint:durable` / `lint:promises` lint them through; tests import them as `#workflows/<name>.js`; `tests/workflows/durable/registry.test.ts` pins `BUILT_IN_NAMES` to the directory. The raw `.ts` files are left out of the npm package (`!workflows/*.ts`; `workflow-sources/` ships the byte copies `lastlight fork` uses). A port may not import config (`durable-ports-no-live-config` in `scripts/lint-import-boundaries.mjs`). Each port's flow graph is committed as `apps/server/workflow-graphs/<name>@<version>.json` — regenerate with `pnpm --filter lastlight-core graphs` after changing a port (`tests/workflows/durable/graphs.test.ts` fails on drift or any opaque node/name). `graphs:check --base <ref>` is decision 21's compatibility gate (CI, pull requests): removing or retyping a step that can run before a park point fails — add `renamedFrom` to the replacing step or bump `version`. `durable/graph-names.ts` maps a recorded step name onto its graph node. `durable/graph-catalog.ts` `lookupGraph` serves them, and an overlay workflow's from `<overlay>/workflow-graphs/` (written by the CLI's `lastlight workflow graph` on deploy) only while its `sourceHash` matches the loaded file. Each port's source is also snapshotted as `apps/server/workflow-sources/<name>@<version>.ts` + `current.json` (`pnpm --filter lastlight-core sources`; `workflow-sources.test.ts`), what `lastlight fork` copies and `--upstream-diff` compares; old versions are never deleted. A port's e2e scenario (`tests/e2e/`) writes `histories/<scenario>.json`, its behavioural baseline. A PR-scoped port (`policy.prScoped`, e.g. `dependabot-pr-merge`) crosses the PR dispatch gate: `dispatchWorkflow` calls `preparePrDispatch` (`src/engine/pr-dispatch.ts`), and the run gets the snapshot's projection and the PR checkout in its vars, and the projection on its row (keyed `owner/repo#<pr>`), where the next dispatch's run lock and dedup read it. A Jira-started run (`issue-comment` from a mention, `answer` from the trigger label, `explore`) needs nothing Jira-specific in a port beyond its GitHub access (`githubAccess`: read-only on a Jira run): the router formats the ticket into the route's `body` and the mention into `commentBody` before dispatch, the durable branch freezes them into the vars and the `jira` handle onto the row, and `jira.e2e.test.ts` runs both scenarios (the history's `jira` field is the ticket's comments with their threads). Dispatch also keys a Jira run on its ticket where an issue run keys on its number: `runTarget` (`src/workflows/run-target.ts`) gives one value, a GitHub issue or PR number or the ticket of a `jira:` trigger id, which names the branch (`lastlight/jira-kan-7`), the workspace and the build-asset key (`jira-kan-7`); dispatch, the asset store (from the frozen vars) and the admin artifact routes (from the row) each derive it the same way. A Jira run's context is the router's read of the ticket: the connector reads the ticket and its latest comments for every event, and the router passes that read (screened with the comment) as the run's `body`, so it is the run's `issueBody`; dispatch does not re-read it, even for a port that declares `policy.enrichIssueThread`. Dispatch also freezes the run's `triggerId` into its vars. The subject vars `subjectRef` / `subjectLink` / `forSubject` that the build prompts use in place of `#{{issueNumber}}` are not stored: `deriveSubjectVars` (`src/workflows/subject-vars.ts`) works them out from `issueNumber` / `prNumber` / `triggerId` each time `DurableRuntime` builds an execution's context, so a run parked across a deploy, a retried run and an eval context all get them, however late a prompt is first loaded. Dispatch records the run's actor (`triggeredBy` / `triggerActorType`, #205) from one derivation in `dispatchWorkflow`. Messages a port posts (a reply, an answer, a start or failure note) go through `ctx.notify` with the text as a template VAR, never the template, so `{{…}}` in agent output is posted as written. Dispatch also resolves the issue side of the checkout (`src/engine/issue-dispatch.ts`) and writes the run-scope template names into the vars (`branch`, `prePopulateBranch`, `baseBranch`, `issueDir`, `externalizeArtifacts`, `skipAgentPublish`, `publicUrl`, `artifactBaseUrl`, `botMention`) and `branch`/`issueDir`/`prePopulateBranch`/`baseBranch` onto the row; `services.ts` `runAssetsConfig` derives `buildAssetsKey`/`buildAssetsRelocated` (server mode) or `notesDir` (repo mode) from those frozen vars. **Port helpers** live in `durable/lib/`: `phaseNote(ctx, key, event, messages, vars?)` and `postFinal(ctx, name, result)` (a YAML phase's `messages:` block and `final_message` as `ctx.notify` with checklist meta), `sandboxAvailable(ctx, name, { requires, image? })` (`requires_sandbox` / `sandbox_image: qa` as the one recorded step `<name>:available`, reading `ctx.host`). A `skipped` note also writes a skipped ledger row (`boot.ts`'s notify wiring), as the YAML scheduler did. A phase is `phase(ctx, key, messages, turn, { ok?, vars?, ledger? })` (`lib/phase.ts`: start note → turn → success or failure note, returning the result; cascade skips and the outcome stay at the call site), `phaseIfAvailable` puts it behind `sandboxAvailable`, `turnFailed` is the failed-turn outcome; `verify` and `qa-test` are one `textBrowserSynth(ctx, spec)` call each (`lib/text-browser-synth.ts`; `synthesize` is `all_done` behind the text pass: a skipped or failed browser phase still lets it run on the text report, #509; `phaseIfAvailable` passes `{{skipReason}}` to the skip message). Call them directly with literal keys (in `textBrowserSynth`, literal `key`s in the inline spec), or the graph extractor cannot name their nodes (a helper returning closures is not followed; an `@openworkflow-inline` helper draws only its callback, so its own notes vanish). The port tests pin every recorded step name, in order, through `tests/workflows/durable/support/step-names.ts` (`UPDATE_STEP_NAMES=1` regenerates the fixture). Every `configLayer` resolves models through `modelFor(cfg, template, phase, fallback?)` / `variantFor` (`durable/config-view.ts`): the `{{models.<template>}}` → `models.<phase>` → `models.default` → loop-fix fallback rule in one place. Committed graphs carry source spans (for highlighting; they are not a compatibility concern). `phaseNote`'s last argument `ledger: "phase"` records the step's phase-history entry for a step run with `deferPhaseRecord` (a note with `ledger: "failed"` marks its row failed: a BLOCKED rule); `build` uses both so its phase ledger reads as it did under the YAML engine. `postPrLink(ctx, key, output)` is the YAML terminal-phase PR-link wrap-up, and `WorkflowOutcome.terminalPhase` the `on_success.set_phase` ledger marker (`bridge.finish`). **Reply gates** (`explore`): the engine's `iterate` names rounds and gates with the YAML ledger labels (`<name>_iter_<i>`) and hands each round the typed `exchanges`; a gate with a checklist `step` reaches `bridge.postGate` (`boot.ts`) once its row exists, which marks the step `awaiting` and posts the note beside the checklist; a human's reply arrives through the router's reply-gate short-circuit → `explore-reply` → `DurableResponder.reply`. **The fix family** (`pr-fix`, `dependabot-ci-fix`, one shape in `lib/fix-loop.ts`): the YAML `onPhaseEnd` harvest is a **turn hook**, `ctx.agent(name, { turnHook: "pr-harvest" })`, which runs `services.turnHooks["pr-harvest"]` (core: `harvestFixMarkers`, so `scratch.fixMarkers` has the YAML shape) inside the agent step, its return recorded, so a replay never drains the journal twice. **Shell scripts are files, never TS strings** (slice 14): a port's bash step runs `ctx.bash(name, { script: "<workflow>/<name>.sh", env, files })`, a script under `apps/server/workflows/scripts/` (build's `guardrails-gate.sh`, the fix family's `push-gate.sh`, pr-review's ten pipeline scripts and gates), each with a header naming its inputs and output contract. It resolves through the layered asset resolver like a prompt (an overlay's `workflows/scripts/<path>` wins; a repo `.lastlight/` layer is never consulted) and is snapshotted per run (`prompts.ts` `scriptSnapshots`, `runs/<runId>/scripts/<sha256(path)>`), so a parked run keeps the script it started with. The text is never rendered: every value is an env var on that one command (`ISSUE_DIR`, `GATE_TIMEOUT_SECONDS`, `BASE_BRANCH`, `SITE_ID`, …; `lib/script-vars.ts` reads a var as `{{key}}` rendered it), and a large document (prior review, risk rules, spec obligations) is an input file written beside the staged script (`.lastlight-scripts/<step>/inputs/<NAME>`, its path in `$NAME`; absent = no file). The orchestrator (`stageShellFile`) stages and runs it as `sh <path>` from the step's usual cwd; on kubernetes the text is the `sh -c` body and input files are refused. The mirrored command (transcript, a check row's output) shows the script path and env NAMES, never values. `tests/workflows/durable/scripts.test.ts` pins the inventory, the layers, shellcheck (where on PATH) and each script's behaviour. `iterate`'s `untilBash` (a template string or a script reference) is a `condition` bash step (`ctx.bash(..., { condition: true })`): the projection records it as the YAML `<name>_iter_N_check` row (`condition_met` / `condition_not_met`, no phase entry). The model escalation and the `flaky` promotion are resolved at dispatch (`escalateFixModel`, `isFlakyPromoted`) into frozen options. **`pr-review`** (slices 13a + 13b, analysis off and on): post-review is three **app effects**, `ctx.effect(name, effect, args)` running `services.effects[effect]` as one recorded step (core: `reviewEffects` in `services.ts`, onto `handlers/post-review.ts`'s `reviewPoster`), `post-review:plan` → `post-review:publish` → `post-review:ledger`; publish is idempotent (`publishReviewPost` reads the head's reviews before every POST and posts nothing when this run's is already there). With `review.analysis` on, the evidence pipeline (`evidencePipeline` in the port; its scripts, gates and policies in `durable/lib/pr-review-analysis.ts`) runs in YAML order: `survey-units` is the app effect `pr-review:survey-units`, which runs `surveyUnitsBody` (`handlers/survey-units.ts`) behind the executions projection, cached under `cache/unit-survey/`; `site-review` is ONE `ctx.sandboxSession` whose branch list is read host-side by `session.step("site-review:manifest", …)` and whose lanes are `ctx.parallel` agent steps (`site-review_branch_<id>`, clamped to `BACKEND_MAX_CONCURRENT`, the YAML provider/soft retry and the post-join gates and regate from `handlers/fanout.ts`'s exported helpers); the plan goes to `scratch.fanout` through the `pr-review:fanout-plan` effect. The `last-light/review` check is bound to the row in `EnqueueRequest.afterCreate` (after the row exists, before admission) and concluded by the run store's terminal observer. |
| `durable/runtime.ts` + services | The only workflow runtime since the #435 Phase 3 cut-over (the YAML runner was deleted in slice 4c). **Retry** of a failed/cancelled durable run is a NEW run from the same frozen input (`DurableBridge.retry`: `context.retryOf` / `scratch.retriedAs`, a double-click returns the same new run); a row with no engine (a record or a pre-durable run) is refused with `NO_ENGINE_ERROR`. At boot `engine-less-runs.ts` fails every engine-less row a crash left in flight and rejects its gates, before boot recovery. `DurableRuntime` registers `defineWorkflow` definitions on the engine and builds a fresh `WorkflowContext` per execution; `ctx.runId` is the `workflow_runs` id (carried in the engine input, also the idempotency key), and options are resolved once at `start` (decision 20). `services.ts` builds core's `WorkflowServices` per run: the executor as the agent port (abort signal forwarded), `git-access.ts` (the full `GitSandboxAccess` from the definition's `policy`, not a YAML lookup), `sessions.ts` (`ctx.sandboxSession` over `withAgentSession`, per-turn timeout and signal, a `<workflow>:<session>:sandbox` usage row) `prompts.ts` (prompt snapshots under `runs/<runId>/prompts/`), `repo-assets.ts` (the run's repo layer: every execution restores it from the row's `context.repoConfig` record at the dispatch tree sha, never today's tree; a per-run resolver with `agentContextAdditiveOnly` backs the prompts, so a repo override is what gets snapshotted, and the skills; the agent context is composed once into `runs/<runId>/agent-context.md` and carried as `ExecutorConfig.agentContext`; drops and a lost tree are recorded on `scratch.repoConfig`), `projection.ts` (one `executions` row per turn or command a step really ran, linked to the run, wrapping the agent port and each session handle so a replay writes nothing) `middleware.ts` (redaction ahead of the blob codec: step outputs live in `runs/<runId>/steps/`, the engine keeps a hash-checked ref) and `checkpoint.ts` (decision 17: a whole-working-tree snapshot commit built on a temporary index, bundled against the base, `.lastlight/` beside it, under `runs/<runId>/checkpoints/<id>/`; restore into a fresh clone brings the edits back uncommitted; a manifest in the workspace's harness-only dir (`<sandboxes>-harness/<taskId>/manifests/`, never mounted into a sandbox) says which checkpoint a checkout reflects) and `workspace.ts` (the wiring: the orchestrator's `afterProvision` hook rebuilds a workspace that is not at the run's latest checkpoint before the turn runs; the end of each `sandboxSession` checkpoints after its sandbox is disposed (a checkout held by a live sandbox of the run is never checkpointed or restored), and `parkCheckpoints` checkpoints before a `waitForSignal`/`sleep` when a step used the workspace since the last one (a replay never provisions, so never re-checkpoints); a `checkpoints/LATEST` pointer, written last, is the run's latest; host-readable backends only) and `telemetry.ts` (a `lastlight.workflow.run` span opened and ended at start, its ids on the `workflow_runs` row; each executed step a `lastlight.workflow.phase` span parented on it as a remote context, so the executor's spans nest under the step; the projection emits the per-step cost metric) and `bridge.ts` (the run lifecycle: a durable run is born `queued` with `engine: 'durable'` and validated options; admission's `durable.dispatch` branch starts its engine run on the first admission (keyed on the row id) or delivers the wake it is owed; `approvals`/`admission` services park the row (`pauseForApproval` / `requeueForAdmit` with a wake); `decide`/`reply` record a decision and re-queue the parked row with the wake carrying it; after each execution the engine's snapshot decides whether the row finishes; a cancelled row cancels the engine run, and any finished row has its still-pending gates closed (rejected by `lastlight`), so a late approve is "already resolved"; `sweep` is the reconciler (re-dispatch a running row with no engine run, re-send an owed wake to a parked run, finish a row whose engine run ended unobserved), the gate timeout (`durable.gateTimeoutHours`), the retired-version sweep (`retired-versions.ts`) and hourly retention (`durable.retentionDays`: the engine's `ow_*` history and `runs/<runId>/` blobs, never the row)) and `checklist.ts` (the YAML `status_checklist` reporter for a definition that declares `checklist: { steps }`: seeded by the bridge's `onStart` at the first admission; `ctx.notify` with `{ step, status }` / `{ footer: true }` meta edits the ONE comment / Slack message in place, the model persisted as `scratch.checklist` and the handles as `scratch.notifier` so any execution in any process edits the same surface, every scratch write serialized per run; without a checklist or a surface, a plain post, empty dropped; the bridge's `onFinish` fails a still-running step and sends the `✅`/`❌` completion ping to Slack before the chat closing line) and `notify.ts` (`durableRunPoster`, one resolver for every message a durable run posts, from its row through `runSubject` → `transportFor` (#501 §10, so a new surface such as Jira needs no durable code): a workflow's own `ctx.notify` messages on the DISPATCH rules (a Slack answer registers its feedback anchor), and the bridge's notices — a gate's message, the retired-version notice, and the `*<workflow>* completed.` / `failed: …` line a run started from a chat message gets when it finishes (dispatch sets `context.replyOnFinish`; a durable dispatch returns `queued`, so the dispatcher's own closing line never comes) — on the resume rules). `boot.ts` (`bootDurable`, always built by `startServer`: registers the built-in ports with the overlay's workflows laid over them (`registeredWorkflows()`; `startServer({ durableWorkflows })` layers test fixtures on top), gives admission its `durable` branch, the dispatcher and the dashboard a `DurableResponder` for gates on durable runs, and runs the retired-version sweep before the engine worker starts; `dispatchWorkflow` queues every workflow through it, with the run's vars carrying the template names (`issueTitle`, `issueBody`, `issueLabels`) beside the raw context). #502's run events need no durable code: the store's start/approval/terminal observers fire on `admitRun`/`pauseForApproval`/`finishRun`. Ownership is `registerRunEngine("durable")` in `workflow-run-store.ts`, called by `bootDurable` together with handing admission its branch. |
| `durable/evals.ts` | The evals entry (#435 Phase 3): `runDurableWorkflow` runs one built-in port to completion in process (engine adapter + `DurableRuntime` + `createWorkflowServices` over a `:memory:` StateDb, a bookkeeping `workflow_runs` row, `tick()` until terminal) and returns a report shaped like the old YAML `WorkflowResult` (the evals scorecard reads it). The caller's context is the vars (backfilled with `gate`/`timeouts` as dispatch does), its config view goes through the port's `configLayer` with an empty approval map, and a resolved repo layer backs the assets via `repoLayerResolver` (shared with `repo-assets.ts`). Per-step rows come from `services.ts`'s `observe` hook (`observedPort`), outermost around the projection. With `overlayDir` (#435 Phase 6, slice 5) it resolves the workflow through `resolveEvalWorkflow`: the workspace's `workflows/*.ts` via `overlay/load.ts` (cached per overlay per process, `checkOverlayPorts` applied), layered over the built-ins with the explicit `ports` argument `registeredWorkflows` / `configOptionLayer` take (the installed registry is never touched), `config.workflows` checked by `validateWorkflowOptionBlocks`; the version-hash refusal (`overlay/versions.ts`) is skipped (no persistent store). Every result carries `workflow: EvalWorkflowStamp` (version, origin, `forkedFrom`, `overlaySourceHash` of the file, or of the shipped `workflow-sources/` snapshot for a built-in). Exported through `src/evals-api.ts`, the barrel's only workflow entry (`runWorkflow` / `getWorkflow` / `RunnerCallbacks` / `WorkflowResult` / `TemplateContext` left it in slice 4c, with evals' `--engine yaml`). |


## How a run flows

```
EventEnvelope
  → src/engine/router.ts            which workflows (global gates, classifier, the definitions' `on:` matchers + guards)
  → src/engine/dispatcher.ts        PR-scoped run lock, approval replies, chat
  → dispatchWorkflow()              [src/server.ts] the one choke point
      managed-repo check → resolveRepoRunConfig (repo layer; a repo's disabled.workflows refuses)
      → gateIssueDispatch (build/stage gate) → preparePrDispatch (PR snapshot, gate, checkout)
      → hydrateIssueFacts (an issue dispatch with only a number reads its title/body/labels)
      → configOptionLayer (effective models/variants/approval/gate/fix/review → frozen options)
      → durableTaskId + resolveIssueCheckout + run-scope vars (branch, issueDir, …)
      → durable.enqueue()           [durable/bridge.ts] row born `queued`, engine 'durable'
  → admission.ts                    the cap: CAS queued → running, then durable.dispatch(run)
      → DurableBridge.dispatch      first admission: onStart (checklist seed, stale build
                                    branch) + DurableRuntime.start(); later: deliver the owed wake
  → OpenWorkflow worker             runs the definition's `run(ctx)`, one recorded step at a time
      → ctx.agent / ctx.bash / ctx.sandboxSession → services.ts → engine/agent-executor.ts
           → the Sandbox orchestrator (docker / gondolin / none / smol / kubernetes)
      → projection.ts               one `executions` row per turn/command actually run
      → checklist.ts / notify.ts    ctx.notify → the run's checklist comment / Slack thread / Jira
  → bridge (after each execution)   engine snapshot: terminal → finishRun; parked → stays
```

A name with no registered definition is refused at dispatch (a cron or
`/api/run` can still name one). Everything the run needs from the moment
of dispatch is **frozen into its input** (decision 20): the vars (template
names, the PR projection, the checkout) and the resolved, validated options.
Nothing is re-resolved on a later execution, so a run parked for days resumes
with the config it started with, with one exception: admission cancels a run
whose repo settings became STRICTER since it was queued (`run-settings.ts`,
"repo settings changed"), and restore re-clamps its repo-won policy leaves
against the operator's current blocks.

**Execution model.** Each execution replays `run(ctx)` from the top; a step
already recorded returns its stored result without running again (outputs live
in `runs/<runId>/steps/` behind `middleware.ts`'s redaction + blob codec, the
engine keeps a hash-checked ref). Step names must be deterministic and unique
per execution (`DuplicateStepNameError`); a step failure must not be caught
inside workflow code. `apps/server/scripts/lint-durable-workflows.mjs` enforces
both, plus "a long-running step honours its abort signal".

**Ledger labels.** The step and `executions` names keep the YAML engine's
labels so the dashboard, CLI, histories and dedup keys read the same as
before: `reviewLoop` writes `<name>_fix_<n>` / `<name>_recheck_<n>`, `iterate`
writes `<name>_iter_<i>` and its `untilBash` check `<name>_iter_<i>_check`
(`condition_met` / `condition_not_met`, never a phase entry), and a pr-review
lane is `site-review_branch_<id>`. A YAML-era run renders as a plain list of its
own rows (`dashboard/src/lib/run-phase-list.ts`).

## Parking: approvals, capacity, usage limits

A durable run gives its concurrency slot back whenever it waits:

- **Approval gates.** `ctx.approval(gate, { message, … })` records
  `approval:<gate>:request` (the `workflow_approvals` row + the "review &
  decide" message, rendered once the id exists so `{{approvalUrl}}` deep-links
  the focused approval view at `/admin/?approval=<id>`), a check step
  `approval:<gate>:check`, then waits on the signal `approval:<gate>`. The
  bridge flips the row `paused`. Whether a gate fires is a frozen option
  (e.g. build's `approvalGates`), resolved at dispatch by `composeRunApproval`
  (`run-approval.ts`): operator `approval:` → repo `approval:`, then for an
  autonomous run the stage's gates → repo `autonomy.gates`.
- **Resolving one.** GitHub `@bot approve|reject` (dispatcher), Slack (a
  typed `approve` / `reject` in the thread, or the buttons), and the dashboard (`POST /admin/api/approvals/:id/respond`)
  all call `DurableResponder.decide` (`boot.ts` → `DurableBridge.decide`): the
  decision is recorded and the paused row re-queued with priority, the wake
  carrying the decision, in one transaction. A decision never wakes the engine
  directly: admission delivers the wake when a slot is free. Reply gates
  (`explore`) arrive through the router's reply-gate short-circuit →
  `explore-reply` (which screens the answer for prompt injection, as a
  mention is) → `DurableResponder.reply`. A rejection ends the run
  (`notices.ts` `rejectionNotice`). `durable.gateTimeoutHours` (default off)
  rejects a gate left pending too long.
- **Capacity / usage limits / quota.** `ctx.admit(key)` parks through
  admission (`requeueForAdmit` with a wake); an agent turn that hits a
  provider usage limit parks the same way with a `not_before`
  (`usageLimitNotBefore`, at most `MAX_USAGE_LIMIT_RESUMES` times per step)
  instead of failing. An agent or bash step whose sandbox the k8s
  `ResourceQuota` refused (`stopReason: "error_quota"`, returned by the
  orchestrator or thrown by a session's provision) parks too:
  `admit:<step>:quota:<n>` with `quotaNotBefore`'s backoff (30 s doubling,
  at most 5 minutes; at most `MAX_QUOTA_RESUMES` = 30 times), then
  `<step>:resume:<n>`. One counter numbers a step's resumes, whichever wait
  preceded them.
- **Parallel lanes parking together.** The row holds one wake and
  `requeueForAdmit` only flips a `running` row, so when two `ctx.parallel`
  lanes park in one execution the second joins the first's wait: the bridge
  appends its signal to `scratch.owedWakes`, re-admission delivers the row's
  wake and every owed one, a lane's check step takes an owed wake as granted,
  and the sweep re-sends them (`bridge.ts` rule 5).

Signals are not buffered, so every park is preceded by a recorded check step
that reads the row; a wake that finds no waiter stays owed and the bridge's
sweep re-sends it.

## Cancel and abort

Every cancel path (dashboard `POST /workflow-runs/:id/cancel`, supersede, queue
TTL) flips the row `cancelled`; the run store's terminal observer has the bridge
cancel the engine run. `OpenWorkflowEngine.cancel` aborts a step this process is
running at once (`StepCancelledError`); a step running in another process aborts
when the worker's cancel watcher notices (`cancelPollMs`, 5 s). The signal
reaches the sandbox through `ExecutorConfig` → `src/sandbox/abort.ts`, which
kills the turn or command (`SandboxAbortedError`, exit 130). A finished row has
its still-pending gates rejected by `lastlight`, so a late approve is "already
resolved". The admin route also kills the run's containers and reaps its
workspace.

A run is **live** in this process (`live-runs.ts`) while an execution of it
runs and until every step body it started has settled: `DurableRuntime`
registers the execution and wraps each step body. The engine races a step
against its abort signal, so after a cancel the execution ends at once while
the sandbox turn is still being killed; the body's registration keeps the run
live until it has really stopped. Supersede's wait (`waitForRunToStop`) and the
pre-populate guard in `sandbox/index.ts` (`isRunLive`) read it. A parked run
is not live. The engine worker runs in the server process, the only one
(Postgres included), so the process-local registry sees every execution.

## Retry

Retry (dashboard button, `lastlight workflow retry <id>`) goes
`config.retryWorkflow` (`src/server.ts`) → `DurableBridge.retry`: a **new** run
of the same workflow from the failed/cancelled run's frozen input (stored vars
+ resolved options), same trigger and workspace key, starting from the top. An
ended engine run cannot be reopened. The rows link both ways
(`context.retryOf`, `scratch.retriedAs`), and a second click returns the first
retry's id. A row with no stored durable input (a pre-durable run) is refused.

Within a run, a failed step attempt is retried by the engine: the kernel's
`retryDefaults` middleware caps every step (agent 2 attempts, bash / TS step /
notify / gate 3, with backoff; a call's own `retry` wins, `services.retry`
overrides per kind). A thrown error is what retries; a turn that completes
unsuccessfully is a result the workflow decides about (soft and provider
retries in the fix family and pr-review lanes are explicit steps).

## Versions, retired versions, and crashes

A definition's `version` is bumped only when a change is not replay-compatible
with parked runs. `graphs:check --base <ref>` (CI, decision 21) fails when a
step that can run before a park point is removed or retyped: add `renamedFrom`
to the replacing step or bump `version`. The run records
`workflow_runs.engine_version` (`engine/version.ts`, e.g. `openworkflow@0.12.0`).

`retired-versions.ts` runs at boot **before** the worker starts and on every
bridge sweep: an engine run whose `(name, version)` no registered definition
matches has its gates rejected, its row failed ("workflow version retired") and
its engine run cancelled, and its surface is told how to start it again.
`engine-less-runs.ts` closes, at boot, any row no engine owns (a PR
escalation / fork-notice / intervention record or an eval bookkeeping row, or a
pre-durable run) that a crash left in flight; `admission.ts` fails an
engine-less queued row with `NO_ENGINE_ERROR`.

Crash recovery needs no resume code: the worker re-claims a running engine run
when its lease lapses and replays it; `boot-recovery.ts` only refreshes the
enqueue clock of `queued` rows. The bridge's `sweep` is the reconciler:
re-dispatch a running row with no engine run, re-send an owed wake, finish a row
whose engine run ended unobserved, plus the gate timeout and hourly retention
(`durable.retentionDays`: `ow_*` history and `runs/<runId>/` blobs, never the
row).

## Workspace, taskId and checkpoints

The workspace key (`taskId`) is computed once at dispatch by `durableTaskId`
(`durable/git-access.ts`) from the definition's `policy`, stored in the vars and
on `context.taskId`. `<repoKey>` is `workspaceRepoKey(owner, repo)`: the
slugged, lowercased `<owner>-<repo>` plus a short hash, so same-named repos
under different owners never share a checkout:

| Policy | taskId | Behaviour on a different run |
|---|---|---|
| `prFixShaped` (`pr-fix`, `dependabot-ci-fix`) | `<repoKey>-<n>-fix` | the whole fix family shares ONE checkout per PR (the PR run lock admits one at a time) |
| `workspace: per-target-reuse` (`pr-review`, `dependabot-pr-merge`) | `<repoKey>-<n>-<workflow>` | `git fetch` + `reset --hard` + `git clean -fdx -e node_modules` (deps stay warm, #107) |
| `workspace: per-target-recreate` (`build`) | `<repoKey>-<n>-build` | delete the leftover checkout and re-clone from the default branch (#153) |
| `workspace: per-run` (everything else) | `<repoKey\|slack>-<n\|run>-<workflow>-<runId[0..8]>` | own directory per run |

Every step of a run shares that one workspace. The owning run is a marker
the harness keeps outside it, at `<sandboxes>-harness/<taskId>/run`
(`src/sandbox/workspace-state.ts`; same id → keep the checkout; different id →
the policy's refresh). Nothing the harness writes for itself lives in the
workspace the sandbox mounts. `durableGitAccess` builds the step's `GitSandboxAccess`
from the policy and the frozen vars: profile `policy.gitAccess` (or the step's
own), `shallow` unless the profile is `repo-write`, `recreateFromBase` for
`per-target-recreate`, plus `prePopulateBranch` / `baseBranch` /
`headFetchRef`. The clone logic is `prePopulateWorkspace` in
`src/sandbox/index.ts`. The remote `lastlight/N-slug` branch of a build is
handled at first admission (`stale-build-branch.ts`, from the bridge's
`onStart`).

Workspaces are **checkpointed** (decision 17, `checkpoint.ts` + `workspace.ts`):
at the end of each `sandboxSession` (once its sandbox is disposed) and before
any park, the working tree is snapshotted under `runs/<runId>/checkpoints/<id>/`
(never while a sandbox of the run is live on the checkout: each provision holds
it until disposal, `RunWorkspace.acquire`); before a step uses the
workspace, the orchestrator's `afterProvision` hook rebuilds it from the latest
checkpoint if it was lost, reaped or reused. Host-readable backends only (a
no-op on kubernetes). A succeeded run's `per-run` workspace is reaped when its
row finishes (`reap.ts`, `cleanup.sandbox.reapOnCompletion`, from the bridge's
finish hook); per-target workspaces and failed runs' are left to the hourly
sandbox sweep (`src/cron/sandbox-sweep.ts`).

PR concurrency is the **PR-scoped run lock**: `runInFlight` on the snapshot the
dispatch gate resolves (`src/engine/pr-state.ts`; one live run across the
`policy.prScoped` workflows, `paused` included). A different kind of work
waits in admission instead of being dropped (`queuedBehind`, slice 2f):
`enqueueQueuedWaiter` (`pr-dispatch.ts`) dedupes same-kind waiters and creates
the row under one in-process serializer per PR; admission's holder is any
owned started run dispatched PR-scoped (`context.prScoped`), PR-scoped now, or
of a workflow the catalog no longer knows; and a waiter is re-read on
admission (`staleWaiterReason`: PR closed/merged, or a moved head for
pr-review and the fix family, cancels it with the reason). A waiter behind a
paused holder never expires; a queued pr-review keeps its check open. The old
`db.executions.isRunning(skill, triggerId)` guard never matched a row, and
was removed (#633); a non-PR workflow that must not run twice says so with a
trigger guard (`oneBuildPerIssue`).

## Per-repo config on a run (issue #180)

The target repo's `.lastlight/` layer (contract: `apps/server/CLAUDE.md` →
"Per-repo config layer", `spec/02-configuration.md`):

- **Enters once**, at `dispatchWorkflow`: `resolveRepoRunConfig`
  (`repo-run-config.ts`). Its effective maps (`models`, `variants`, `approval`,
  `gate`, `fix`, `review`, already `base ⊕ repo`) go through the port's
  `configLayer` into the frozen options; `repoConfigRunRecord` stores the layer
  (with its tree sha) on `context.repoConfig`.
- **Every execution restores, never re-resolves** (`durable/repo-assets.ts` →
  `restoreRepoRunConfig`): the asset tree is pinned by the dispatch tree sha. A
  per-run `AssetResolver` (`createAssetResolver([...layers, repo], disabled,
  { agentContextAdditiveOnly: true })`) backs prompts, scripts and skills;
  never `configureWorkflowAssets`, which is process-global. The agent context
  is composed once into `runs/<runId>/agent-context.md` and passed as
  `ExecutorConfig.agentContext`; `agentContextAdditiveOnly` stops a repo
  shadowing `soul.md` / `rules.md` / `security.md`.
- **Failure rule.** Best-effort throughout: an unreadable file or lost tree
  drops the layer with a warning on `scratch.repoConfig`, and the run goes on
  on the operator's assets. A repo's config never fails a run. A repo may never
  supply a script.

## Templates, prompts and scripts

`templates.ts` (the engine's `{{…}}` renderer) renders prompts, gate messages
and notes against the run's vars plus the step's own `vars`. Run-scope names
are set at dispatch: `owner`, bare `repo`, `issueNumber`, `issueTitle`,
`issueBody` (cleared when `combinedContext` is enriched), `issueLabels`,
`commentBody`, `sender`, `taskId`, `branch`, `issueDir`, `contextSnapshot`,
`triggerId`, the subject vars `subjectRef` / `subjectLink` / `forSubject`
(worked out from the run's own vars when the context is built,
`src/workflows/subject-vars.ts`), the PR projection (`checksState`, `prState`, …), `gate`, `timeouts`,
`botMention`, `publicUrl`, `artifactBaseUrl`. Models and variants are options,
resolved by each port's `configLayer` (`modelFor` / `variantFor`), not template
lookups at run time. `review` is never seeded: build's reviewer loop output is
`{{review.*}}`. Agent output posted by a port goes in as a VAR, never as the
template, so `{{…}}` in it is posted verbatim. Config a prompt needs is an
option passed as a step var, never read from the agent's environment (e.g.
explore's `explore.defaultRepo` → `{{defaultRepo}}` in the publish prompt, so
it reaches a docker sandbox). Between the run vars and a step's own `vars`
sits `services.promptContext(model)` (`services.ts`): for a `claude-code`
step, `skipAgentPublish` + `hostPublishesArtifacts`, the retired YAML
runner's `promptContextFor`.

In an agent prompt (a template or a skill step's context) every var value
is wrapped in untrusted-content markers unless it is on the trusted list,
`src/engine/screen/prompt-vars.ts` (`services.promptValue`): trusted vars
carry a format and are wrapped when the value fails it, harness-composed
blocks (`contextSnapshot`, `ciSection`, …) wrap their own untrusted parts,
and an unknown key is wrapped. `tests/engine/prompt-vars.test.ts` fails on a
prompt `{{key}}` that is not classified. Callers never wrap a var
themselves.

A run renders each prompt from the text it first read (`prompts.ts`:
`runs/<runId>/prompts/<sha256(path)>`), and each shell script likewise
(`runs/<runId>/scripts/…`), so a parked run never resumes under a newer
release's prompt. Scripts are never rendered: parameters are env vars, large
documents input files.

## Testing

- **Port unit tests** (`tests/workflows/durable/workflows/*.test.ts`) use the
  engine's `workflowTest` harness (`lastlight-workflow-engine/durable/testing`):
  agents and bash stubbed by step name, `t.restart()` / `t.approve()` /
  `t.admit()` / `t.elapse()`, in-memory engine with crash + replay. Every
  recorded step name is pinned, in order, by
  `tests/workflows/durable/support/step-names.ts` (`UPDATE_STEP_NAMES=1`
  regenerates).
- **Graphs**: `pnpm --filter lastlight-core graphs` regenerates
  `workflow-graphs/<name>@<version>.json`; `tests/workflows/durable/graphs.test.ts`
  fails on drift or an opaque node.
- **Runtime/adapter**: `tests/workflows/durable/` (bridge, runtime, services,
  projection, checkpoint, workspace, retired versions, crash, conformance on
  SQLite + PGlite + Postgres).
- **End-to-end**: `pnpm --filter lastlight-core test:e2e` runs the real server
  in-process against FakeGitHub / FakeSlack / FakeJira and scripted models;
  each scenario rewrites `tests/e2e/histories/<scenario>.json`, so a diff there
  is a behaviour change.
- Dispatch-time policy: `catalog`, `target-policy`, `pr-scope`, `run-setup`,
  `fix-policy`, `admission*`, `boot-recovery`, `templates` tests in
  `tests/workflows/`.

Run them with `pnpm --filter lastlight-core test -- tests/workflows`.
