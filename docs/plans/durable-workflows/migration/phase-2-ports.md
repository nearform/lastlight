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
  - **Not done in slice 1:** a dispatch-level test of the durable repo refusal. Closed in slice 4 (`repo-layer.e2e.test.ts`, both engines).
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
  - **E2E coverage** of a repo layer landed in slice 4 (`repo-layer.e2e.test.ts`).
- **Slice 4: the simple single-agent ports (done locally, 2026-12-14).** `issue-comment`, `pr-comment`, `repo-health`, `security-review`, `security-feedback` and `answer`, each a standalone module under `workflows/durable/workflows/` and registered in `index.ts`, with its graph committed. Each `configLayer` copies the YAML engine's fallback: the template key, then the phase's own key, then `default` (e.g. `models.comment || models.respond || models.default`).
  - **Replies through the harness (#501 1c-0a).** `issue-comment`, `pr-comment` and `answer` post the agent's final message with `ctx.notify`, and a failed or empty reply posts the YAML's `on_failure` note. `answer` posts its `on_start` note first. The text goes in as a template var (`"{{reply}}"`, `{ reply }`), never as the template, so `{{…}}` in agent output is posted as written. `answer`'s `type: context` phase (`phase_0`) is a dashboard marker with no agent call, so it has no durable step. That leaves one difference in the phase ledger, which the twin check allows.
  - **`ctx.notify` is wired in core (it was a no-op).** `boot.ts` gives every run `services.notify`, which posts from the row through `durableRunPoster(…, "dispatch")`: `runSubject` → `transportFor`, the #501 §10 resolver. These are the dispatch rules, so a Slack answer registers its feedback anchor as a YAML run's does. The bridge's own notices stay on the resume rules.
  - **The Slack closing line.** A YAML run started from a chat message gets `*<workflow>* completed.` (or `failed: …`) from `handleMessageDispatch`. A durable dispatch returns `queued`, so that line never came. Dispatch now sets `context.replyOnFinish` for a `_triggerType: "chat"` run, and `DurableBridge.finish` posts the line. This differs from YAML in one case: a YAML run that was itself queued gets no closing line, while a durable run always does.
  - **Template names at dispatch.** The durable branch of `dispatchWorkflow` adds `issueTitle`, `issueBody` and `issueLabels` to the run's vars, matching `SimpleWorkflowRequest`, beside the raw `title`/`body`. Before this, `prompts/answer.md` rendered an empty title and body.
  - **Tests.**
    - Unit: `tests/workflows/durable/workflows/{comment-reply,single-turn,answer}.test.ts` cover success, failed and empty turns, a usage-limit park and resume (no failure note while parked), replay without a re-post, graph matching, the config layers, and YAML parity.
    - Boot level: `tests/workflows/durable/notify-wiring.test.ts` runs a Slack-started `answer` and checks the start note, the answer and the closing line in the thread, with anchors on the first two only.
    - E2E twins: `tests/e2e/twins.ts` runs one scenario on both engines and asserts the two histories match. New scenarios: `comment-reply` (issue and PR mentions), `answer`, `security` (review from `/api/run`, feedback on a `security-scan` issue) and `repo-health`.
  - **Repo layer e2e (closes slice 1's and slice 3's gaps).** The fake GitHub now serves a seeded `repoConfig` through the endpoints the real client reads (root tree → `.lastlight` subtree → blobs). An unseeded fake still reads as "no layer". `tests/e2e/repo-layer.e2e.test.ts` (twins) covers a prompt override, an additive agent-context file and a dropped shadowing `rules.md` reaching the turn, and a repo's `disabled.workflows` refusing `answer` on both engines. Writing it exposed a harness bug: the repo-config layer cache is process-wide, so a second harness in one file reused the first one's layer and its deleted tree. `startHarness` now calls `resetRepoConfigForTests()`.
  - **Jira (#501).** Everything a durable port posts goes through `transportFor`, so 1c's `JiraTransport` reaches durable runs without durable code, as long as the subject can be read from the row. Two follow-ups when 1c lands:
    - `runSubject` reads the row's `owner`/`repo`/`issueNumber`/`triggerId`/`channelId`/`threadId`. If a Jira subject needs a field of its own, the durable branch of `dispatchWorkflow` must write it to the row context, as it does `channelId`/`threadId`.
    - 1c makes `issue-comment` subject-aware (the ticket as context, GitHub actions only on a GitHub subject), and the port must change with it (parity ledger).
  - **Not done:** no e2e on Slack (the harness has no Slack connector; the boot-level test covers it).

- **Slice 5: `dependabot-pr-merge` and the PR dispatch gate (done locally, 2026-12-14).** `workflows/durable/workflows/dependabot-pr-merge.ts`: one `assess` step on `prompts/dependabot-pr-merge.md` with the `code-review` and `dependency-impact` skills and a `repo-write` token. The YAML's `requires_marker: "ASSESSMENT_COMPLETE"` is a typed `parse` (`parseAssessment`: `pr`, `verdict`, `impact`, `action`), and `messages.on_failure` goes through `ctx.notify` when the turn fails or never signs off, as the YAML engine posts it in both cases. `configLayer`: `models.review || models.assess || models.default`, `variants.assess || variants.default`. Policy `{ gitAccess: "repo-write", workspace: "per-target-reuse", prScoped: true }`, pinned to the YAML's `git_access`/`workspace`/`pr_scoped` by the parity test. Classification copied verbatim (the YAML has no `chat:`). Registered in `index.ts`, graph committed.
  - **One module for PR dispatch: `src/engine/pr-dispatch.ts`.** Everything that starts PR work goes through it, on both engines. Moved in from `dispatcher.ts`: `applyPrDispatchGate`, `prPolicyConfig` and the snapshot resolver (now `resolveDispatchPrState`, which the webhook route and the cold routes share; the webhook route used to pass no `botName` and let `resolvePrState` derive it from the login). Moved in from `server.ts`: `reviewRouteFromContext`, the YAML branch's gate block, its projection block and its checkout block (`prePopulateBranch`, fork `headFetchRef`, the `getPullRequest` fallback's `baseBranch`). New: `preparePrDispatch(req, deps)` composes `gatePrDispatch` (an inherited `_prState` is taken as already gated; a cold one is resolved and gated: run lock, per-head-SHA dedup, escalation, hold, supersede), `projectPrDispatch` and `resolvePrCheckout`, and returns a skip with its disposition, or the run's `prState`, `explicitRequest`, `projection` and `checkout`. The request names the workflow's PR facts as a `policy` (`prScoped`, `prFixShaped`, `prepopulatePrHeadRef`): the YAML branch passes the YAML lookups, the durable branch its definition's `policy` (OR the YAML's `pr_scoped`, since the lock's span is still `prScopedWorkflows()`, which Phase 3 must re-derive from the definitions when the YAML goes). The webhook dispatcher and the admin retry route keep their own replies and call the gate directly. YAML behaviour is unchanged (the twin baselines did not move); only GitHub reads reorder.
  - **What the durable row and input carry.** The projection goes into the run's vars (the prompt renders `checksState`, `mayMerge`, `mayMergeReason`, `prLabels`, `dependencies.*`, so the run reads the PR as the gate saw it) AND onto the row context, as the YAML row carries `...request.extra`: the next dispatch's run lock reads `context.headSha`, and the dedup and escalation record read `context.prState`. The webhook's raw `_prState` is dropped from the vars (its projection is there instead).
  - **Trigger id and workspace.** The durable branch now keys a PR run as the YAML path does: `issueNumber ?? prNumber` for the row's number and the trigger id (`owner/repo#N`, which `prTriggerId` looks runs up by). Without it a PR-only context keyed the row `owner/repo` and the lock and dedup never saw it. `taskId` comes from the definition's policy (`durableTaskId` in `git-access.ts`, the shapes of `workflowScopedTaskId`): `<repo>-<n>-fix` for `prFixShaped`, `<repo>-<n>-<workflow>` for a per-target workspace, per-run otherwise. `DurableBoot` gained `definition(name)`.
  - **Tests.** Unit `tests/engine/pr-dispatch.test.ts` (8, real test DB, a resolver seam): a cold dispatch resolved, gated and projected; a lock drop; an inherited snapshot neither re-resolved nor re-gated; no PR policy → nothing resolved; the checkout (snapshot head, fork pull ref, a context's own branch, the discovery `branch` fallback, the `getPullRequest` fallback); and a row keyed `prTriggerId` carrying the projection holding the next dispatch's run lock while live and deduping its head once succeeded. Unit `tests/workflows/durable/workflows/dependabot-pr-merge.test.ts` (9): the turn and its token/skills/model, the prompt rendering the dispatch snapshot (open gate, and the closed-gate banner from `mayMerge: false`), the failure note on a failed turn and on a missing marker, a usage-limit park and resume with no note, graph matching, parse, the config layer, YAML parity (phases, marker, messages, policy, classification). E2E twins `tests/e2e/dependabot-pr-merge.e2e.test.ts`: three cold `/api/run` dispatches on one Dependabot PR: dropped while a paused `pr-fix` holds the lock; run once it is released (auto-merge enabled, the row keyed `owner/repo#7` with `context.headSha` and `context.prState.headSha`); dropped again at the same head (already assessed, read back off the durable row). Histories match. With the durable branch's gate removed, the lock and dedup tests fail (checked by hand).
  - **Test support.** `startServer({ testing: { onPrDispatch } })` reports each gate decision; the e2e harness collects them as `h.prDispatches`. A dropped dispatch writes nothing, so that is how the e2e waits for one, with no timing.
  - **Jira (#501).** Nothing Jira-related merged to main since this branch's base (`be5ea069`, still main's tip on 2026-12-14; #528, 1b webhook sync, is a draft). The port's one message, the failure note, goes through `ctx.notify` → `transportFor`, like slice 4's.
  - **Not done (for the ports that need them).** The durable branch now gets the PR checkout (`prePopulateBranch`, `headFetchRef`, `baseBranch` from the PR) through `preparePrDispatch`, but not yet the repo-default `baseBranch` fallback the YAML path applies to issue runs, nor the `last-light/review` check (review only). No e2e of the webhook route (`pr.checks_passed` → the dispatcher gates, then `_prState` is inherited): the cold route is the one that crosses the durable branch's own gate.

### Next session (handoff, 2026-12-14)

State: `feat/durable-phase-2` = `d3a391b4` (plan) + `368f2682` (slice 1) + `ddb9fe96` (slice 2) + `6bb66270` (handoff) + `8e1cf6c0` (slice 3) + `24b9f791` (slice 4) + `0378acc0` (slice 5) + this handoff update, unpushed, gate and e2e green. The clean eight are all ported. The branch has no upstream. Slices stay local until the user asks to push.

**Order:**

1. ~~Slice 3: repo assets per durable run~~ (done; see Progress).
2. ~~Slice 4: the simple single-agent ports~~ (done; see Progress).
3. ~~Slice 5: `dependabot-pr-merge` plus the PR-scoped dispatch gate~~ (done; see Progress).
4. **Next: the second group in "Order" below (build, explore, verify, qa-test, demo).** `build` brings the build/stage gate (`applyBuildDispatchGate`, `_autonomous`, `_autonomyGates`) onto the durable branch, the way slice 5 brought the PR gate: extract the YAML block into a shared closure and call it from both branches. `verify`/`qa-test`/`demo` are `prepopulate_pr_head_ref`/`prepopulate_synth_branch` workflows: the PR checkout already reaches the durable branch through `preparePrDispatch` (their ports set `policy.prepopulatePrHeadRef`); the synthesized-branch and default-`baseBranch` halves do not yet (see slice 5's "Not done"). Consider an issue-side twin of `pr-dispatch.ts` around `build-gate.ts` for those.

**For every port:** after changing a port, run `pnpm --filter lastlight-core graphs` and commit the JSON; the graphs test fails otherwise. `pnpm --filter lastlight-core graphs:check --base origin/main` shows what the CI compatibility gate will say. Update this Progress section each slice.

## Carried over from Phase 1

Left out of Phase 1 on purpose, each to land with the first port that needs it (issue-triage is the first):

- **The PR gate and the repo config layer for durable dispatch.** The repo config layer landed with issue-triage (see Progress): the refusal, and models/variants as options. Repo assets landed in slice 3, with e2e coverage (and the refusal's) in slice 4. The PR-scoped dispatch gate landed in slice 5 (shared with the YAML path). Still open: the build/stage gate (with `build`). There is no operator `workflowOptions.<name>` block yet: each port's options come from its `configLayer` over existing config keys.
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
