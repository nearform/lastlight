# Phase 3: the cut-over PR

**Goal:** one PR switches Last Light to the durable engine and deletes the YAML dialect.

**Changes prod behaviour?** Yes. Everything about how workflows run.

**Entry gate:** Phase 2 exit, the parity ledger empty, and the [cut-over criteria](README.md#when-to-cut-over-all-must-hold) met. Announce the freeze when the PR is ready for review ([principle 3](README.md#principles)).

**Exit gate:** merged after the rollback rehearsal in Phase 4 step 1 passes against this PR's build.

## Starting a session

Read in this order: this file, then [`README.md`](README.md) (principles, cut-over criteria, in-flight PRs), [`00-engine-design.md`](00-engine-design.md), [`phase-2-ports.md`](phase-2-ports.md) → "Phase 2 status against the exit gate" and the Progress log (every port's deviations from its YAML are recorded there), and [`../06-evals-dashboard.md`](../06-evals-dashboard.md). Then `apps/server/src/workflows/CLAUDE.md` (the durable rows) and `packages/workflow-engine/CLAUDE.md`.

Work the cut-over the way Phase 2 was worked: local slices stacked on one branch, the plan's Progress below updated each slice for handoff, every CI leg green before a push, push and merge only on the user's OK. Branch from `main` (Phase 2 is merged).

### Where things stand (end of 2026-12-14; see "Next session" below for the latest)

- **Phase 2 is merged**: #558 (`f89aaa37`, 16 ports, the shared PR/issue dispatch, FakeSlack, the YAML bug fixes, scripts as files) and #560 (`a566ce36`, `ticket-comment`, the 17th, and the Jira twins). All 17 YAML agent workflows have a port. The Jira PRs #528 and #556 merged between them.
- **The durable engine is dormant** behind `durable.enabled` (default off). With it on, `dispatchWorkflow` (`src/server.ts`, the `durable && durableDef` branch) queues a registered workflow as a durable run; `bootDurable` (`workflows/durable/boot.ts`) wires admission's durable branch, the approval and reply responders, the sweeps and the worker, and calls `registerRunEngine("durable")`.
- **Twin e2e.** Every port runs its e2e scenario on both engines (`tests/e2e/twins.ts`), and the YAML and `-durable` histories match (28 pairs, the two Jira scenarios included). The accepted differences are the `expectTwinHistories` allowances (`yamlOnlyPhases`, `foldRepeatedPhases`, `foldRepeatedLabelMoves`; the harness writes a fan-out's lane rows in skill order).
- **Parity ledger** is empty.

### Entry checks (do these first)

1. **In-flight PRs. Done 2026-12-14.** #553 (`admitted_at` backfill, data migration only) merged as `44f690a4`. #512 (autonomy toggle) merged as `ddf19c6b`; it changes `isAutonomousRepo()` itself, which both engines' dispatch reaches through `gateIssueDispatch`, so the `build` port needs nothing. #552 (Claude Code local only) has conflicts and mostly touches YAML-runner files the delete slice (slice 4) removes. It is left out; if it lands first, its usage-limit requeue has to be redone in `ctx.agent`. From now on, any PR that changes a ported workflow's behaviour must change the port in the same PR or add a [parity-ledger](parity-ledger.md) line.
2. **The window. Decided 2026-12-14:** as soon as it is ready, drizby first as the canary.
3. **Owed before the next release** (from the #435 notes): run the survey-cache rename (`<stateDir>/unit-survey-cache` → `blobs/cache/unit-survey`) on a COPY of the canary host's state dir. **Checked 2026-12-14: nothing to move on drizby.** Its state dir has no `unit-survey-cache/` (and no `blobs/` yet): PR review is disabled there on cost grounds (last `pr-review` run 2026-08-30), and `survey-units` has never run on it. The rename returns `absent` on drizby. **Tested on real data 2026-12-14:** a copy of the nearform state volume's `unit-survey-cache/` (242 MB, 52,828 entries, all under `nearform/`, from the old GCP host, whose volumes are kept since the labs move) was placed in a scratch docker volume. The release's compiled `moveLegacyUnitSurveyCache` + `LocalBlobStore` then ran over it as uid 10001 in `node:22-alpine`. Result: `moved` in 8 ms (one same-filesystem rename); 52,828 entries before and after, every sha256 identical; `store.list("cache/unit-survey/")` sees all of them; a sample entry reads back through the store and parses (`ok: true`); a second boot reports `absent`; ownership stays 10001. The scratch volume, files and image were removed afterwards, and the original volume was mounted read-only throughout. The live labs host (same data lineage, needs an AWS SSO login) was not touched; its first boot on the release does the same move. **Entry check 3 is closed.**

### Next session (2026-12-15): slice 2, then the switch-over on drizby

**Branch state.** `feat/durable-phase-3` in `.claude/worktrees/durable-runtime-2`, LOCAL, rebased on `ddf19c6b` (main with #553 and #512). On top of main: slice 1 (`03e42b98`), two plan commits, the e2e race fix `6e4683e3` (the durable e2e read the gate comment at park time; it failed once on #512's CI), and this handoff. Core 6,371 passed, evals 500 passed, durable e2e passed 6 out of 6 after the rebase.

**Facts the trial depends on (checked 2026-12-14):**
- **Nothing durable is released.** v0.44.0 (drizby's pin) predates all of Phase 2; main is ~200 commits past it. drizby can only run the durable engine from a new release.
- **Production boot registers NO durable workflows today.** `startServer` builds the registry from `opts.durableWorkflows ?? []` (`server.ts` ~1672) and `index.ts` passes nothing, so `durable.enabled: true` on today's code would run every workflow on YAML. Slice 2's "built-ins always registered" must make `startServer` register `builtInDurableWorkflows` itself (the e2e harness passes them explicitly today, which is why e2e never noticed).
- **No pre-release.** `publish.yml` publishes to npm with no `--tag`, so a GitHub pre-release would still move npm `latest` (only the `:latest` image tag is held back). `workflow_dispatch` builds images only, but the overlay's auto-deploy runs `npm i -g lastlight@<deploy.version>` and fails without the npm package. Use a normal release. It touches no host until that host's overlay `deploy.version` is bumped, so labs stays on v0.44.0 until we choose.
- **drizby's traffic** (last 30 days): `issue-triage` only (44 succeeded, latest 2026-12-13). PR review is off on cost, so pr-review is not exercised by the canary: evals and labs cover it. It also shows 736 failed `dependabot-pr-merge` + 243 failed `dependabot-ci-fix` runs, all before 2026-12-03: look at why before blaming the engine for any dependabot failure. drizby config: `sandbox.backend: docker`, `approval.post_architect: true`, Slack channel for `cliftonc/drizzle-cube`, `review.analysis.enabled: true` (inert while review is off), `keepImageVersions: 1`. Nothing was in flight on 2026-12-14.
- **One deviation drizby's traffic WILL hit:** issue-triage is a skill-only turn, so its auto-generated prompt carries the durable "Context:" list (raw run vars incl. internal `_` keys) rather than the YAML one (see "Durable-only deviations" below). Ask the user to decide this before the release, and fix it in slice 2 if the answer is "match YAML" or "drop the `_` keys".

**Steps:**
1. **Build slice 2** on the branch (the list in "Suggested slices"): register the built-ins in `startServer`; remove `durable.enabled` (config key, schema, docs; keep accepting the key in an overlay with a deprecation warning so drizby's and labs' overlays don't fail to load); `KNOWN_RUN_ENGINES = ['durable']`; at boot, fail in-flight YAML runs with the re-run link; approvals, router reply gates, crons and Retry on the durable path only; e2e drops the YAML twin (the `-durable` histories become the baseline). The evals `--engine yaml` path keeps working until the delete slice (now slice 4).
2. **Gate:** `pnpm turbo run lint typecheck test build`, `test:e2e`, the evals suite + engine smoke. Push, open ONE PR (slice 1, the e2e fix, slice 2), and merge only with the user's OK and every CI leg green (`e2e` and `pg-integration` are not required checks: read them).
2a. **Local trial first (added 2026-12-15, the user's ask).** Run slice 2 from this worktree with the main checkout's local setup: `apps/server/.env` (dev GitHub App, bot `lastlight`; `LASTLIGHT_SANDBOX=docker`; `LASTLIGHT_DEV_DB=postgres`; Slack in socket mode) and `apps/server/instance/` (`managedRepos: [cliftonc/drizzle-cube-help]`). Copy or symlink both into the worktree's `apps/server/`, and run `./scripts/dev-local.sh` (Postgres via `dev:db:up` first). No tunnel, so start runs from the dashboard or `lastlight run`, and approve there or by Slack. That exercises Postgres too, which drizby (SQLite) does not. Smoke list, against `cliftonc/drizzle-cube-help`:
    - Boot log: durable worker started, 17 definitions registered, no YAML runs failed (or the expected ones, with their re-run notice, if the dev DB has old in-flight rows; check that notice is right).
    - `issue-triage` on a throwaway issue; `issue-comment` via `lastlight run`; `build` on a tiny issue: parks at the plan gate, restart the server while parked, approve from the dashboard, PR opens; a second `build` rejected from Slack.
    - `pr-review` on that PR (drizby can't cover it: review is off there); then `pr-fix` from a review comment if cheap.
    - Slack: a question in a channel the dev bot is in (`answer` / chat routing).
    - Dashboard: run detail, transcripts, cost, Retry of a failed run, Cancel of a running one, Run now on a cron.
    - Compare a run's comments and labels with the same workflow's YAML output on `main` where it's cheap to check.
   Fix what it finds on the branch before the PR merges.
3. **Release** a minor (v0.45.0) via `docs/RELEASING.md`. Release notes: the durable engine is the only engine; in-flight YAML runs are failed at boot with a re-run link; the survey cache moves into `blobs/`.
4. **Before the deploy, on drizby** (`ssh lastlight-drizby`, the user OK'd SSH 2026-12-14): confirm nothing is running, paused or queued (query `workflow_runs` with `@libsql/client` via `docker exec -w /app lastlight-agent-1 node -e …`; the container has no `sqlite3`); take a DB snapshot with `VACUUM INTO` (still unverified on libsql, so test it first and check the copy opens) into `~/lastlight-prod-snapshots/`; check disk headroom (`df -h /`, a version is ~10 GB).
5. **Deploy:** bump `deploy.version` in `~/work/lastlight-instance/config.yaml`, commit, push. The overlay Action runs `server update` (only after `npm view lastlight@0.45.0` resolves on the host).
6. **Smoke on drizby**, one at a time, reading `lastlight server logs agent` and the dashboard:
   - Boot: health green; log shows the durable worker started, the engine registered, the survey-cache move `absent`, no failed-YAML-run notices (nothing was in flight).
   - `issue-triage` on a throwaway issue in a managed repo: row `engine: durable`, labels applied, transcript opens, cost recorded.
   - An `@last-light` comment reply on that issue (`issue-comment`).
   - `build` on a small issue: parks at `post_architect`; restart the agent while parked; approve from GitHub; it finishes and opens a PR. Then reject one.
   - A Slack question in the drizzle-cube channel (`answer` or chat routing).
   - Retry a failed run, and cancel a running one, from the dashboard.
   - A cron fire (Run now from the dashboard).
7. **Watch for a day** (the drizby-canary rule), then decide labs.
8. **Then slice 3, the dashboard graphs** ("Dashboard graphs" below), before the YAML delete. The trial does not need it: slice 2 leaves the YAML files on disk, so the Workflows page still draws them, and run views come from the `executions` rows the durable engine writes.

**Rollback:** re-pin drizby's `deploy.version` to `v0.44.0` and push. v0.44.0 does not own `engine: durable` rows (`KNOWN_RUN_ENGINES`), so any durable run in flight is stranded and must be re-run by hand; the `ow_*` tables and `blobs/` are inert to it. So: roll back with nothing parked if at all possible.

### Missing from the contents above (found 2026-12-14)

- **The evals harness calls the YAML runner directly.** `apps/evals` imports `runWorkflow` (`apps/server/src/evals-api.ts`; `evals-contract.test.ts` pins its arity), in `run-instance.ts`, `rereview-node.ts`, `arm.ts` and others. Deleting the YAML dialect breaks evals unless the barrel first gains `runDurableWorkflow` as [`06-evals-dashboard.md`](../06-evals-dashboard.md) describes (in-memory engine driven by `tick()`, step hooks feeding `bucketSessionsByPhase`, gates off, chained re-review passing the previous output in). Build and switch evals over **before** the delete slice, and run a $0 eval smoke on both engines to compare.
- ~~**The `github_publish` gap in e2e.**~~ Closed: FakeGitHub serves the git-data endpoints and GraphQL `createCommitOnBranch`, and the `build` and `pr-fix` scenarios publish through `github_publish` on both engines (the build e2e asserts every branch commit was built by GitHub, none pushed by git).
- **YAML observations recorded, not fixed** (Phase 2 Progress): `on_blocked` never shown (rule message wins), `hostPublishesArtifacts` not passed (claude-code only), `EXPLORE_DEFAULT_REPO` not forwarded into a docker sandbox, a Slack `explore` checklist titled `explore for explore`, `explore.defaultRepo` unused. Each port mirrors the YAML; fix or file them, don't let the cut-over change them silently.
- **Durable-only deviations to confirm with the user** (accepted in Phase 2, become the only behaviour here): pr-review freezes the effective repo-clamped `review:` block at dispatch (YAML read the operator block at post time); the site-review model falls back to `models.site-review`; a gate executor that throws fails its step. And (found 2026-12-14, slice 15) a **skill-only turn's auto-generated prompt** lists a different "Context:" on each engine: the durable one dumps the raw run vars (`source`, `triggerId`, `jira`, `_triggerType`, …), the YAML one its own template context. Every skill-only port is affected; the twins don't compare prompts. Decide which list the durable prompt should carry (and drop internal `_`-keys) before the YAML one goes away.

### Suggested slices

1. **Evals on the durable engine** (`runDurableWorkflow` in the barrel, evals switched, contract test extended). Lands with the old export still present.
2. **Switch over**: built-ins always registered, `durable.enabled` removed (hard cut, no dual engine; rollback is the previous release), `KNOWN_RUN_ENGINES = ['durable']`, boot fails in-flight YAML runs with the re-run link, approvals / router reply gates / crons / Retry on the durable path only. e2e drops the YAML twin: the `-durable` histories become the baseline, and the replay test runs over them.
3. **The dashboard draws the durable graphs** (added 2026-12-15; details in "Dashboard graphs" below). Must land before the delete: the Workflows page and the run pipeline read the YAML definitions today, and without this slice they have nothing to draw.
4. **Delete the YAML dialect** (the list above) and the old evals export; loader rejects `instance/workflows/*.yaml` with the Phase 6 pointer.
5. **Docs** (docs-sync, spec, www, the CLAUDE.md rewrites, the breaking-change note).

### Dashboard graphs (slice 3, added 2026-12-15)

[`06-evals-dashboard.md`](../06-evals-dashboard.md) → Dashboard and [decision 10](../09-decisions.md) call for the diagram to come from the graph extracted from the workflow code, with the run's step trace and park point overlaid. Phases 0–2 built the extraction and the CI gates, but no phase scheduled the UI, so it is a slice here.

**Where things stand (checked 2026-12-15):**
- `pnpm --filter lastlight-core graphs` writes `apps/server/workflow-graphs/<name>@<version>.json` (all 17 ports, `openworkflow-graph` 0.2.0). `tests/workflows/durable/graphs.test.ts` catches drift and `graphs:check` gates changes before a park point.
- The dashboard does not read them. `WorkflowDefinitions.tsx` → `WorkflowDefinitionDiagram.tsx` and the run view `WorkflowPipeline.tsx` draw from the YAML definitions (`GET /workflows`, `/workflows/:name`, `/workflows/:name/full`, `/workflows/:name/yaml` in `src/admin/routes.ts`, all through `getWorkflow()`).
- `openworkflow-graph` ships browser-safe entry points: `/react` (a `WorkflowGraph` component, peers `@xyflow/react` >= 12 and `elkjs` >= 0.9), `/match` (a run's recorded step names onto graph nodes), `/live`, `/schema`. The dashboard already has `@xyflow/react` 13; it needs `openworkflow-graph` and `elkjs`. The demo site (`~/work/openworkflow-graph/site`, `flow.tsx` + `sim.ts`) shows both the component and a live run overlay.
- `workflow-graphs/` is not in core's npm `files`. The image copies `apps/server/` whole into the build stage; check the runtime stage keeps the directory.

**Contents:**
1. **Serve the graphs.** Add `workflow-graphs` to core's `files` and make sure the image's runtime stage has it. Admin routes: list the registered durable workflows (name, version, description, trigger kinds, whether it parks) from the registry plus the graph files, and `GET /workflows/:name/graph` returns the `GraphDocument` for the registered version. A registered workflow with no graph file is a boot warning and an empty-state in the UI, never a crash. Overlay TS workflows (Phase 6) will need extraction at load time; out of scope here.
2. **Definition view.** The Workflows page lists the durable registry and draws each graph with `openworkflow-graph/react`: steps, branches with their conditions, loops, parallel fan-out, and park points (approval, sleep, admit) marked. Keep the page's existing side panels (triggers, prompt, models) and feed them from the registry and the config view instead of the YAML. The YAML-only `/yaml` tab goes; a "source" link to the port's file replaces it.
3. **Run view.** Overlay the run's recorded step names (the `executions` rows and the engine's step attempts) onto the graph with `openworkflow-graph/match`: completed, failed, running, skipped, and where it is parked (the pending approval's gate, a `ctx.admit` wait with its `not_before`). Repeated steps (`reviewer:fix:N`, `site:<id>:N`, `<name>:resume:N`) group under their node with a count. Keep `WorkflowPipeline`'s transcript and cost drill-downs: clicking a node opens the same session panel it opens today.
4. **Old runs.** YAML runs from before the cut-over still have to open. Their phase history stays in `workflow_runs`; draw them with the existing list view (no graph) and label them `engine: yaml`. Do not keep the YAML definitions around just to draw old runs.
5. **Tests.** Dashboard: the definition view renders every committed graph without an opaque node; the matcher places a recorded `build` run (with a fix loop and a parked approval) on the right nodes. Server: the graph route returns the registered version's document and 404s an unknown name. e2e: the `build` scenario's admin calls fetch the graph of the run they created.

**Not in this slice:** per-edge frequencies from history (the definition view's "how often does this branch run"), graph-edge coverage in CI (engine design §109), and diffing two versions in the UI. All after the cut-over.

**Check on drizby after the deploy that includes it:** the Workflows page draws all 17; a parked `build` run shows its gate on the graph; an old YAML run still opens.

### Progress

Branch `feat/durable-phase-3` (local, from `c29f3365`). Decisions taken at the start (2026-12-14): the cut-over window is **as soon as it is ready** (merge, then drizby as the canary); evals **keep their own context** (the TemplateContext they already build becomes the run's vars; dispatch's builder is not refactored).

- **Slice 1, evals on the durable engine (2026-12-14, local).** `apps/server/src/workflows/durable/evals.ts`: `runDurableWorkflow({ workflow, vars, config, executorConfig, repoConfig?, hooks?, runId? })` runs one built-in port to completion over a `:memory:` StateDb with the production engine adapter, `DurableRuntime` and `createWorkflowServices`, driven by `tick()`; a bookkeeping `workflow_runs` row so the projection and post-review's scratch land. The config view goes through the port's own `configLayer` (`configOptionLayer`) with `approval: {}`; absent `gate` backfills `effectiveGate()` (and the vars get `gate`/`timeouts`, as `runWorkflow` backfills them); a repo layer's maps apply as dispatch applies them, its assets through `repoLayerResolver` (extracted from `repo-assets.ts`). A run that parks is a harness error (gates are off, so it waited on something nobody answers). New in `services.ts`: an optional `observe` turn observer (`observedPort`), outermost around the projection, the source of the YAML-shaped per-step rows (`phase`, `success`, `output`, `error`, plus the `model` the step ran on) and of the phase-window hooks. Barrel: `runDurableWorkflow`, `getDurableWorkflow`, the request/result/hook types, `DurableConfigView`; `evals-contract.test.ts` pins them beside the frozen `runWorkflow`. Evals: `--engine durable|yaml` (default `durable`, `EVAL_ENGINE`, stamped `meta.engine`); `run-instance.ts` adapts either engine's result to one `EngineRun`, records a durable row's real model instead of the template lookup, reads a chained round's scratch off the result, and refuses an overlay-only workflow on `durable` with a pointer to `--engine yaml`. **Known gap:** an overlay that SHADOWS a built-in workflow YAML still runs the built-in port on `durable` (no overlay repo has ever forked one). Tests: `tests/workflows/durable/evals-entry.test.ts` (a real port, hooks, failure, missing marker); `apps/evals/src/engine-smoke.test.ts` — the $0 both-engine smoke: the shipped `triage__bug-with-repro-ready` case end to end on both engines with agentic-pi's scripted model, graded green on both. Skill + `apps/evals/CLAUDE.md` updated for the flag.
- **Slice 2, the switch-over (2026-12-15, local).** `startServer` always boots the durable runtime with `builtInDurableWorkflows` (`startServer({ durableWorkflows })` layers test fixtures on top, replacing a same-name built-in). `durable.enabled` is retired: gone from `DurableConfig` and `default.yaml`; an overlay that still sets it loads, and `dropRetiredDurableSwitch` (config.ts) drops the key with a warning. `KNOWN_RUN_ENGINES` starts as `['durable']` (a built-in, never unregistered; `resetRunEnginesForTest({ none: true })` for a build that owns none). `dispatchWorkflow` is durable-only: a name with no registered durable definition is refused with an error naming the TypeScript replacement, and the YAML half of the function (now unreachable) is deleted, with its dead imports. **Parity gap found and fixed:** the `workflow.trigger` activity row (#206) was written only by the YAML path's `onRunStart`; the durable branch now writes it after enqueue (not for `cron`/`system` actors). **YAML runs at the upgrade:** `durable/retire-yaml-runs.ts` runs at boot before `resumeOrphanedWorkflows`: every non-terminal row with no engine is failed (`YAML_RETIRED_ERROR`), its pending gates rejected by `lastlight`, and its surface told to start it again with a run link (best-effort, after the row is failed). **Retry** of a failed/cancelled durable run is now supported: `DurableBridge.retry` enqueues a NEW run from the row's stored input (`context.durable`: vars + resolved options) on the same trigger and workspace key, `context.retryOf` ↔ `scratch.retriedAs`, a second click returns the same new run; the route refuses a YAML row (409, "start it again") and returns `{ retrying, runId }`; the dashboard follows the new run and `lastlight workflow retry` prints it. A retry starts from the top (an ended engine run cannot be reopened), and a retried pr-review gets no `last-light/review` check of its own. **e2e:** the YAML twin is dropped (`twins()` returns the durable run only, `expectTwinHistories` deleted, durable-only assertions moved into the scenarios, `issue-triage-durable.e2e.test.ts` folded into `issue-triage.e2e.test.ts`); every former twin's new `<scenario>.json` is byte-identical to its old `<scenario>-durable.json` bar the name (28 checked), so the switch changed no recorded behaviour. Tests: `retire-yaml-runs.test.ts`, two `DurableBridge` retry tests on both db legs, retry-route tests, the retired-key config test; two suites that used `durable` as their "foreign engine" now use a made-up future one. Gate: `pnpm turbo run lint typecheck test build` 27/27, e2e 17 files / 35 tests. **Seen once, not reproduced:** one gate run failed `lastlight-core#test` and the log was not kept; three later runs passed (6,380 tests). And a pre-existing race on main: `lastlight-evals`' build runs the evals dashboard's `vite build` while turbo runs `@lastlight/evals-dashboard#build` too, and Vite 8's build lock fails the second ("Found another Vite build process"); intermittent, worth a turbo dependency fix. **Still open for slice 2:** the skill-only prompt "Context:" decision (above), then the local trial.

## Contents

**Switch over**

- Dispatch, the router, approvals (`handleApprovalResponse`, `POST /approvals/:id/respond`, the reply path) and the crons switch to the durable runtime and the new store operations.
- Boot order: migrations, then the retired-version sweep, then the durable worker, then admission.
- `KNOWN_RUN_ENGINES = ['durable']`. At boot, YAML runs still in flight are failed with an "engine upgraded, re-run" link on their issue or PR.

**Delete the YAML dialect**

- `schema.ts`, the YAML parts of `templates.ts` (prompt rendering stays), `loop-eval.ts`, `dag.ts`, `scheduler.ts`, `phase-executor.ts`, and the YAML path in `resume.ts`.
- `apps/server/workflows/*.yaml`, the `scratch.*` harvests, `seedReviewTriage` and `promoteFlakyDiagnosis`.
- `lastlight fork` for workflow YAML is retired (prompt and skill forking stays).
- The loader rejects `instance/workflows/*.yaml` at boot, with an error naming the replacement (decision 9).

**No destructive migrations.** YAML-only tables and columns stay until Phase 5.

## Gates

- The decision 8 must-pass e2e scenarios on the durable engine.
- The replay test over recorded histories.
- The graph gate: zero opaque nodes and names for every built-in, and every recorded step name matched.
- The root `pnpm turbo run typecheck test build`.

## Docs

- Run docs-sync.
- Update `apps/server/spec/` (workflows, approvals, dashboard) and the www pages that describe workflows and overlays.
- Rewrite `apps/server/src/workflows/CLAUDE.md` and `packages/workflow-engine/CLAUDE.md` for the durable layer. Update the root `CLAUDE.md` workspace map.
- Breaking-change note: overlay workflow YAML now fails at boot. Say that overlay TypeScript workflows replace it in [Phase 6](phase-6-overlay-workflows.md), with the target release, and make the boot error say the same.
