# Phase 3: the cut-over PR

**Goal:** one PR switches Last Light to the durable engine and deletes the YAML dialect.

**Changes prod behaviour?** Yes. Everything about how workflows run.

**Entry gate:** Phase 2 exit, the parity ledger empty, and the [cut-over criteria](README.md#when-to-cut-over-all-must-hold) met. Announce the freeze when the PR is ready for review ([principle 3](README.md#principles)).

**Exit gate:** merged after the rollback rehearsal in Phase 4 step 1 passes against this PR's build.

## Starting a session

Read in this order: this file, then [`README.md`](README.md) (principles, cut-over criteria, in-flight PRs), [`00-engine-design.md`](00-engine-design.md), [`phase-2-ports.md`](phase-2-ports.md) → "Phase 2 status against the exit gate" and the Progress log (every port's deviations from its YAML are recorded there), and [`../06-evals-dashboard.md`](../06-evals-dashboard.md). Then `apps/server/src/workflows/CLAUDE.md` (the durable rows) and `packages/workflow-engine/CLAUDE.md`.

Work the cut-over the way Phase 2 was worked: local slices stacked on one branch, the plan's Progress below updated each slice for handoff, every CI leg green before a push, push and merge only on the user's OK. Branch from `main` (Phase 2 is merged).

### Where things stand (end of 2026-12-14)

- **Phase 2 is merged**: #558 (`f89aaa37`, 16 ports, the shared PR/issue dispatch, FakeSlack, the YAML bug fixes, scripts as files) and #560 (`a566ce36`, `ticket-comment`, the 17th, and the Jira twins). All 17 YAML agent workflows have a port. The Jira PRs #528 and #556 merged between them.
- **The durable engine is dormant** behind `durable.enabled` (default off). With it on, `dispatchWorkflow` (`src/server.ts`, the `durable && durableDef` branch) queues a registered workflow as a durable run; `bootDurable` (`workflows/durable/boot.ts`) wires admission's durable branch, the approval and reply responders, the sweeps and the worker, and calls `registerRunEngine("durable")`.
- **Twin e2e.** Every port runs its e2e scenario on both engines (`tests/e2e/twins.ts`), and the YAML and `-durable` histories match (28 pairs, the two Jira scenarios included). The accepted differences are the `expectTwinHistories` allowances (`yamlOnlyPhases`, `foldRepeatedPhases`, `foldRepeatedLabelMoves`; the harness writes a fan-out's lane rows in skill order).
- **Parity ledger** is empty.

### Entry checks (do these first)

1. **In-flight PRs.** Re-run `gh pr list --state open` and classify each against the [criteria](README.md#when-to-cut-over-all-must-hold). Open at the end of 2026-12-14:
   - #512 (autonomous builds per repo): reads `isAutonomousRepo()` live; the `build` port's gate (`gateIssueDispatch`) must call it too. Land and port, or park.
   - #552 (Claude Code runtime, local only): below `ctx.agent`, carries over; confirm.
   - #553 (`admitted_at` backfill): state only; confirm it doesn't change admission semantics the bridge relies on.
   Any PR that changes a ported workflow's behaviour from now on needs the port changed in the same PR or a [parity-ledger](parity-ledger.md) line.
2. **The window.** Ask the user. Late December is a poor window; early January is better ([criteria](README.md#when-to-cut-over-all-must-hold)). No other risky release may be in flight (the unreleased Postgres Phase 6, a sandbox image change).
3. **Owed before the next release** (from the #435 notes): run the survey-cache rename (`<stateDir>/unit-survey-cache` → `blobs/cache/unit-survey`) on a COPY of the canary host's state dir. **Checked 2026-12-14: nothing to move on drizby.** Its state dir has no `unit-survey-cache/` (and no `blobs/` yet): PR review is disabled there on cost grounds (last `pr-review` run 2026-08-30), and `survey-units` has never run on it. The rename returns `absent` on drizby. **Tested on real data 2026-12-14:** a copy of the nearform state volume's `unit-survey-cache/` (242 MB, 52,828 entries, all under `nearform/`, from the old GCP host, whose volumes are kept since the labs move) was placed in a scratch docker volume. The release's compiled `moveLegacyUnitSurveyCache` + `LocalBlobStore` then ran over it as uid 10001 in `node:22-alpine`. Result: `moved` in 8 ms (one same-filesystem rename); 52,828 entries before and after, every sha256 identical; `store.list("cache/unit-survey/")` sees all of them; a sample entry reads back through the store and parses (`ok: true`); a second boot reports `absent`; ownership stays 10001. The scratch volume, files and image were removed afterwards, and the original volume was mounted read-only throughout. The live labs host (same data lineage, needs an AWS SSO login) was not touched; its first boot on the release does the same move. **Entry check 3 is closed.**

### Missing from the contents above (found 2026-12-14)

- **The evals harness calls the YAML runner directly.** `apps/evals` imports `runWorkflow` (`apps/server/src/evals-api.ts`; `evals-contract.test.ts` pins its arity), in `run-instance.ts`, `rereview-node.ts`, `arm.ts` and others. Deleting the YAML dialect breaks evals unless the barrel first gains `runDurableWorkflow` as [`06-evals-dashboard.md`](../06-evals-dashboard.md) describes (in-memory engine driven by `tick()`, step hooks feeding `bucketSessionsByPhase`, gates off, chained re-review passing the previous output in). Build and switch evals over **before** the delete slice, and run a $0 eval smoke on both engines to compare.
- ~~**The `github_publish` gap in e2e.**~~ Closed: FakeGitHub serves the git-data endpoints and GraphQL `createCommitOnBranch`, and the `build` and `pr-fix` scenarios publish through `github_publish` on both engines (the build e2e asserts every branch commit was built by GitHub, none pushed by git).
- **YAML observations recorded, not fixed** (Phase 2 Progress): `on_blocked` never shown (rule message wins), `hostPublishesArtifacts` not passed (claude-code only), `EXPLORE_DEFAULT_REPO` not forwarded into a docker sandbox, a Slack `explore` checklist titled `explore for explore`, `explore.defaultRepo` unused. Each port mirrors the YAML; fix or file them, don't let the cut-over change them silently.
- **Durable-only deviations to confirm with the user** (accepted in Phase 2, become the only behaviour here): pr-review freezes the effective repo-clamped `review:` block at dispatch (YAML read the operator block at post time); the site-review model falls back to `models.site-review`; a gate executor that throws fails its step. And (found 2026-12-14, slice 15) a **skill-only turn's auto-generated prompt** lists a different "Context:" on each engine: the durable one dumps the raw run vars (`source`, `triggerId`, `jira`, `_triggerType`, …), the YAML one its own template context. Every skill-only port is affected; the twins don't compare prompts. Decide which list the durable prompt should carry (and drop internal `_`-keys) before the YAML one goes away.

### Suggested slices

1. **Evals on the durable engine** (`runDurableWorkflow` in the barrel, evals switched, contract test extended). Lands with the old export still present.
2. **Switch over**: built-ins always registered, `durable.enabled` removed (hard cut, no dual engine; rollback is the previous release), `KNOWN_RUN_ENGINES = ['durable']`, boot fails in-flight YAML runs with the re-run link, approvals / router reply gates / crons / Retry on the durable path only. e2e drops the YAML twin: the `-durable` histories become the baseline, and the replay test runs over them.
3. **Delete the YAML dialect** (the list above) and the old evals export; loader rejects `instance/workflows/*.yaml` with the Phase 6 pointer.
4. **Docs** (docs-sync, spec, www, the CLAUDE.md rewrites, the breaking-change note).

### Progress

Branch `feat/durable-phase-3` (local, from `c29f3365`). Decisions taken at the start (2026-12-14): the cut-over window is **as soon as it is ready** (merge, then drizby as the canary); evals **keep their own context** (the TemplateContext they already build becomes the run's vars; dispatch's builder is not refactored).

- **Slice 1, evals on the durable engine (2026-12-14, local).** `apps/server/src/workflows/durable/evals.ts`: `runDurableWorkflow({ workflow, vars, config, executorConfig, repoConfig?, hooks?, runId? })` runs one built-in port to completion over a `:memory:` StateDb with the production engine adapter, `DurableRuntime` and `createWorkflowServices`, driven by `tick()`; a bookkeeping `workflow_runs` row so the projection and post-review's scratch land. The config view goes through the port's own `configLayer` (`configOptionLayer`) with `approval: {}`; absent `gate` backfills `effectiveGate()` (and the vars get `gate`/`timeouts`, as `runWorkflow` backfills them); a repo layer's maps apply as dispatch applies them, its assets through `repoLayerResolver` (extracted from `repo-assets.ts`). A run that parks is a harness error (gates are off, so it waited on something nobody answers). New in `services.ts`: an optional `observe` turn observer (`observedPort`), outermost around the projection, the source of the YAML-shaped per-step rows (`phase`, `success`, `output`, `error`, plus the `model` the step ran on) and of the phase-window hooks. Barrel: `runDurableWorkflow`, `getDurableWorkflow`, the request/result/hook types, `DurableConfigView`; `evals-contract.test.ts` pins them beside the frozen `runWorkflow`. Evals: `--engine durable|yaml` (default `durable`, `EVAL_ENGINE`, stamped `meta.engine`); `run-instance.ts` adapts either engine's result to one `EngineRun`, records a durable row's real model instead of the template lookup, reads a chained round's scratch off the result, and refuses an overlay-only workflow on `durable` with a pointer to `--engine yaml`. **Known gap:** an overlay that SHADOWS a built-in workflow YAML still runs the built-in port on `durable` (no overlay repo has ever forked one). Tests: `tests/workflows/durable/evals-entry.test.ts` (a real port, hooks, failure, missing marker); `apps/evals/src/engine-smoke.test.ts` — the $0 both-engine smoke: the shipped `triage__bug-with-repro-ready` case end to end on both engines with agentic-pi's scripted model, graded green on both. Skill + `apps/evals/CLAUDE.md` updated for the flag.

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
