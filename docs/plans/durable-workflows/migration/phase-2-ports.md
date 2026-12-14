# Phase 2: dormant ports

**Goal:** all 15 agent workflows exist as `defineWorkflow` modules on main, tested on the durable engine, and unreachable from dispatch.

**Changes prod behaviour?** No.

**Entry gate:** Phase 1 exit. #497 merged or explicitly parked (#451 merged as #539) ([in-flight PRs](README.md#in-flight-prs-snapshot-2026-12-12)).

**Exit gate:**
- all 15 ports merged;
- graph gate green, with zero opaque nodes and names;
- the decision 8 must-pass e2e scenarios green on the durable engine;
- recorded histories captured for every port;
- the parity ledger empty.

## Starting a session

Phase 1 is merged (#555); everything below runs on `main`. **Resuming Phase 2? Read [Next session](#next-session-handoff-2026-12-14) under Progress first.**

- **What exists.** `apps/server/src/workflows/durable/`: `engine/` (the OpenWorkflow adapter), `runtime.ts`, `services.ts` (+ `git-access`, `sessions`, `prompts`, `projection`, `middleware`, `checkpoint`, `workspace`, `telemetry`), `bridge.ts` (queue, admission, gates, capacity parks, cancel, sweeps), `retired-versions.ts`, `notify.ts`, `boot.ts` (`bootDurable`, built by `startServer` only when `durable.enabled`). The kernel and the `defineWorkflow` API are in `packages/workflow-engine/src/durable/`. Orientation: `apps/server/src/workflows/CLAUDE.md` (the `durable/` rows) and `phase-1-foundation.md` (decisions and deviations, per slice).
- **How a port is reached.** `startServer({ durableWorkflows: [definition] })` plus `durable.enabled: true`: `dispatchWorkflow` sends that workflow name to `DurableBoot.enqueue` instead of `runSimpleWorkflow`. Production ships neither until Phase 3.
- **Tests.** Unit: the in-memory harness (`workflowTest` from `lastlight-workflow-engine/durable/testing`; see `tests/workflows/durable/kernel.test.ts`). Database legs: `tests/workflows/durable/support/legs.ts` (SQLite, PGlite, and real Postgres with `PG_INTEGRATION=1 PG_TEST_URL=…` against a throwaway `postgres:16` container on its own port). E2E: `pnpm --filter lastlight-core test:e2e`. Gate: `pnpm turbo run lint typecheck test --filter=lastlight-core --filter=lastlight-workflow-engine`.

## Progress

Local branch `feat/durable-phase-2` (worktree `.claude/worktrees/durable-runtime-2`), unpushed.

- **Slice 1: issue-triage (done, 2026-12-14).** `workflows/durable/workflows/issue-triage.ts`: one `triage` agent step on the `issue-triage` skill, `issues-write`, with the YAML's `requires_marker` as a typed `parse` (`parseTriageReport`). Options `{ model, variant }`, and `configLayer` maps `models.triage || models.default` (and the same for `variants`), matching how the YAML engine resolves `{{models.triage}}`. The YAML's `classification` and `chat` are copied verbatim, and a test pins them equal. `workflows/durable/workflows/index.ts` holds the port registry: `builtInDurableWorkflows` (registered nowhere yet) and `configOptionLayer(name, cfg)`. `config-view.ts` is the `DurableConfigView` each `configLayer` reads.
  - **Dispatch:** the durable branch now runs `resolveRepoRunConfig`. It honours the repo's `disabled.workflows` refusal, builds the port's config layer from the EFFECTIVE models and variants (the repo layer folded in), passes it as `optionLayers`, and records `repoConfig` on the row.
  - **Lint:** `scripts/lint-import-boundaries.mjs` rule `durable-ports-no-live-config`. A port under `workflows/durable/workflows/` may reach `src/config/` only through `config-view.ts`.
  - **Tests:** `tests/workflows/durable/workflows/issue-triage.test.ts` (13): success, no marker, failed turn, usage-limit park and resume, replay, parse, config layer, YAML parity. E2E `tests/e2e/issue-triage-durable.e2e.test.ts`: the YAML scenario's webhook and script on the durable engine. Its history `histories/issue-triage-durable.json` matches `issue-triage.json` except for the scenario name.
  - **Not done in slice 1:** a dispatch-level test of the durable repo refusal (the e2e `FakeGitHub` serves no `.lastlight/` contents, and the YAML path has no such test either).
- **Slice 2: the graph gate (done locally, 2026-12-14).** On `openworkflow-graph` **0.2.0** (released 2026-12-14, npm with provenance), pinned exactly in core.
  - **openworkflow-graph 0.2.0:** `diffWorkflows` / `diffToMarkdown` (and the browser-safe `./diff` entry), a `diff` CLI command, an `@openworkflow-step` `renamedFrom=<argpath>` option (the node records a step's previous name), and `@openworkflow-inline fn=<i>` (a host helper that is not a step but runs its callback in place: `ctx.sandboxSession`).
  - **Tags:** `context.ts` tags every kernel call (`recorded=` for `approval`, `notify`, `admit`; `renamedFrom=` for `step`, `agent`, `bash` and the session's `agent`/`bash`; `@openworkflow-parallel` on `parallel`; `@openworkflow-inline` on `sandboxSession`). `defineWorkflow` carries `@openworkflow-workflow spec=0 fn=0.run`. A throwaway probe port using every kernel call and `reviewLoop` extracted with 0 opaque nodes and 0 opaque names.
  - **Committed graphs:** `apps/server/workflow-graphs/<name>@<version>.json`, written by `pnpm --filter lastlight-core graphs` (`scripts/workflow-graphs.ts generate`, through `tsconfig.graph.json`, which maps the engine to its source so library helpers are followed). `tests/workflows/durable/graphs.test.ts` is the drift and zero-opaque gate, in the normal suite: every registered port is extracted at its version, committed, and matches its source.
  - **Compatibility gate:** `graphs:check --base <ref>` diffs each port's current graph against the one committed at the base for the same version, with park kinds `approval`, `sleep` and `admit` (a usage-limit park inside `ctx.agent` is not counted; see the script's header). The CI `check` job runs it on pull requests against `origin/<base_ref>` and appends the report to the job summary. Proven on the probe: a pre-gate rename fails with the fix named, the same rename with `renamedFrom` is one info line, a step added before a gate warns.
  - **Matching runs:** `src/workflows/durable/graph-names.ts` (`graphStepName`) folds the kernel's extra recorded names (`:request`, `:check`, `:park`, `:usage-limit:N`, `:resume:N`) onto the node they belong to. The issue-triage test matches every recorded name of a normal and a usage-limited run onto its committed graph.
  - **Deviations from decision 21:** the report goes to the CI job summary, not a PR comment (no write permission on the CI token, and the summary is equally quiet). A gate that a helper only MAY open (`reviewLoop`'s optional `approvalGate`) still counts as a park point, so changes before it warn even when a port never passes one.
- **Slice 3: repo assets per durable run (done locally, 2026-12-14).** `workflows/durable/repo-assets.ts` (`runAssetsFor`), called by `boot.ts` for every execution before `createWorkflowServices`. `ServicesFactory` may now be async.
  - **Always restored, never re-resolved.** Every execution, the first one included, reads the row's `context.repoConfig` record and restores the layer with `restoreRepoRunConfig` at the recorded tree sha. A run that sat in the queue while the repo's default branch moved still runs under the dispatch tree. If the tree is gone, the run falls back to the operator's assets, and `scratch.repoConfig.restoreWarnings` says so.
  - **Dispatch records the persisted form.** The durable branch of `dispatchWorkflow` used to store the whole `RunRepoConfig` (including the `assetRoot` cache path) on the row. It now stores `repoConfigRunRecord(repoConfig)`, the shape the YAML row and `resume.ts` use.
  - **Resolver.** It is built the same way as `runAssetResolver`: the operator's layers plus the repo layer, with `agentContextAdditiveOnly`. It backs `services.assets` (skills) and the prompt snapshots, so the first read of a template the repo overrides snapshots the repo's text.
  - **Agent context.** It is composed once per run, written to `runs/<runId>/agent-context.md`, and passed as `ExecutorConfig.agentContext` through `baseConfig`. Later executions read the snapshot, even after the tree is gone. Files the resolver drops (a repo file shadowing `rules.md` and the like) are recorded as `scratch.repoConfig.assetWarnings`. `scratch.repoConfig` is read and merged, so a later `restoreWarnings` does not overwrite them. A run with no repo layer, or a layer with no assets, keeps the module loader and no `agentContext`, the same as a YAML run.
  - **Skills are not snapshotted.** A tree lost between executions drops back to the operator's skills, the same as a YAML resume.
  - **Tests:** `tests/workflows/durable/repo-assets.test.ts` (5): a prompt override snapshotted, a skill override, an additive file kept and a shadowing one dropped (with its warning); resume after the tree moves (prompt and agent context kept, skills fall back, both warnings on the row); the first execution pinned too; no layer and an empty layer. Plus a `bootDurable` run that parks at a gate while the tree moves: both turns get the repo prompt and the first agent context. `bootDurable` takes a `resolveRepoLayer` test seam.
  - **Not done:** e2e coverage of a repo layer (`FakeGitHub` serves no `.lastlight/` contents, the same gap as slice 1's refusal test).

### Next session (handoff, 2026-12-14)

State: `feat/durable-phase-2` = `d3a391b4` (plan) + `368f2682` (slice 1) + `ddb9fe96` (slice 2) + `6bb66270` (handoff) + the slice 3 commit, unpushed, gate and e2e green. The branch has no upstream. Slices stay local until the user asks to push.

**Order:**

1. ~~Slice 3: repo assets per durable run~~ (done; see Progress).
2. **Slice 4: the simple single-agent ports.** `issue-comment`, `pr-comment`, `repo-health`, `security-review`, `security-feedback` (`repo-write`), and `answer` (two phases: a `type: context` marker, then the agent; Slack-triggered, so check the `slack:` triggerId path through the durable branch of `dispatchWorkflow`). None has an approval gate or is `pr_scoped`. Use `issue-triage.ts` as the template: options plus `configLayer`, `run(ctx, opts)` exported, the YAML's marker as a typed `parse`, `classification`/`chat` copied verbatim with a parity test, registered in `workflows/durable/workflows/index.ts`, `pnpm --filter lastlight-core graphs`, and the unit tests. Each needs an e2e scenario on the durable engine. Only issue-triage, build and pr-review have scenarios today, so write a YAML scenario and its `-durable` twin together, with matching histories. One commit per port, or a few per slice.
3. **Slice 5: `dependabot-pr-merge` plus the PR-scoped dispatch gate.** It is the only `pr_scoped` workflow in the clean eight. The durable branch of `dispatchWorkflow` must resolve `PrState` and cross `applyPrDispatchGate` exactly as the YAML path does (run lock, dedup, escalation), and the dispatch-time `prState` belongs in the run input.
4. Then the next group in "Order" below (build, explore, verify, qa-test, demo).

**For every port:** after changing a port, run `pnpm --filter lastlight-core graphs` and commit the JSON; the graphs test fails otherwise. `pnpm --filter lastlight-core graphs:check --base origin/main` shows what the CI compatibility gate will say. Update this Progress section each slice.

## Carried over from Phase 1

Left out of Phase 1 on purpose, each to land with the first port that needs it (issue-triage is the first):

- **The PR gate and the repo config layer for durable dispatch.** The repo config layer landed with issue-triage (see Progress): the refusal, and models/variants as options. Repo assets landed in slice 3. Still open: the PR-scoped dispatch gate (with the first `pr_scoped` port) and the build/stage gate (with `build`). There is no operator `workflowOptions.<name>` block yet: each port's options come from its `configLayer` over existing config keys.
- **Durable Retry.** Refused today (server `retryWorkflow` and the dashboard route, 409) because the row id is the engine's idempotency key. A retry needs a per-attempt key, and a decision on what a retried run replays.
- **A cancelled YAML run still leaves its gate pending** (a durable run's gates are closed when it ends, #555). Leave it unless a port's parity needs it.

## Every port

- Lives at `apps/server/src/workflows/durable/workflows/<name>.ts`, with the step-composing helpers in `workflows/durable/lib/`.
- Declares its `options` schema, covering every setting the YAML version reads from config today. There are no live config reads.
- Parses agent output into typed values with `ctx.agent(name, { parse })`. `scratch.*` harvests become explicit parse steps.
- Follows design rules 1–7 (`10-prerequisites.md`) and decisions 16–24.
- Has unit tests on the in-memory engine covering its branches: BLOCKED, caps, skipped phases and parse failures. The edge-coverage report is reviewed in the PR.
- Has an e2e scenario run on the durable engine, through the real server: the e2e harness already takes `durableWorkflows` (handed to `startServer({ durableWorkflows })`) and an overlay `config.yaml` with `durable.enabled: true`, which routes that workflow name to the durable engine. `tests/e2e/durable.e2e.test.ts` is the template (trigger via `/api/run`, park, restart, approve via the admin API, finish).
- Commits its graph file (`pnpm --filter lastlight-core graphs`; the graphs test fails until it does) and records its e2e history.
- From its merge on, it's covered by the parity ledger: any later YAML change to the workflow must change the port too.
- Exports its `definition` and a composable `run(ctx, options)` from its module, so the `lastlight-core/workflows` barrel can re-export it and an overlay can shadow it by composing ([Phase 6](phase-6-overlay-workflows.md)).

The YAML→TS converter on the spike branch is a **reference only**. It shows what each workflow does today, including the hidden `scratch.*` writers. Ports are written by hand, in their final shape.

## Order

1. **The clean eight:** answer, dependabot-pr-merge, issue-comment, issue-triage, pr-comment, repo-health, security-feedback, security-review. Start with issue-triage, the first must-pass scenario.
2. **build, explore, verify, qa-test, demo.**
   - The checklist reporter moves onto `ctx.notify` plus hooks.
   - `requires_sandbox` and `final_message` become options and steps.
   - Must-pass for `build`: the BLOCKED stop; and park → restart → approve via the admin API → reviewer fix cycle → PR.
   - Carry #539's stage approval gates (`_autonomyGates`, add-only) as frozen options, with a test that they hold across resume. Carry #512's autonomy setting.
3. **pr-fix and dependabot-ci-fix.** Fix markers become explicit parse steps. Add the bot-branch routing case (#442).
4. **pr-review last**, in the [port shape from `10-prerequisites.md`](../10-prerequisites.md#pr-review-port-shape):
   - survey wrapped in one step, using the cache in `cache/unit-survey/`;
   - the site fan-out in one `sandboxSession`;
   - post-review split into plan, publish (idempotent) and ledger steps;
   - the classification block from `7db4fdb1`;
   - the dispatch half of #455 (`headFetchRef`, `prePopulateBranch`), plus reading `policy.prepopulatePrHeadRef`;
   - the dispatch-time `prState` in the run input for `resolveReviewPost`;
   - `ctx.agent` keeps the same executor, so #496 still holds, and so does #497's Claude Code runtime if it landed. So do #540's per-turn credentials and #541's model gateway: the site fan-out's lanes each resolve their own turn's credential, and the credential canary from Phase 1 runs on the port.

   Must-pass: inline comments posted, and a re-review on push that resolves threads, with `review.analysis` on.

## Checkpoint before Phase 3

Re-check the [in-flight PR table](README.md#in-flight-prs-snapshot-2026-12-12) and the [cut-over criteria](README.md#when-to-cut-over-all-must-hold). Pick the cut-over window with the user.
