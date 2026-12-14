# 10 — Prerequisites: readiness report (2026-12-11)

This report closes the prerequisites phase of #435. Six spikes tested the riskiest assumptions in the design against OpenWorkflow 0.12.0 and `openworkflow-drizzle` 0.1.0, and five building blocks were started so the migration has tools to stand on. Decisions changed by this work are recorded as dated amendments in [`09-decisions.md`](09-decisions.md#amendments-2026-12-11).

**Verdict: all six spikes pass. A and F pass as designed; B, C, D and E pass with the redesigns recorded below. Nothing failed, so the migration plan can be written now. Porting should not start until building blocks 1, 3 and 4 are merged or published.**

## Where the evidence lives

All spike branches are local, cut from main at `a0209094` (v0.42.0), and throwaway. Each has its own worktree.

| Spike | Branch | Commits |
|---|---|---|
| A. Storage and concurrency | `spike/durable-prereqs` | `09913b02`, `e413fd30`, `407a163c` |
| B. Admission and approvals | `spike/prereqs-be` | `22814636` |
| E. Versions and redeploys | `spike/prereqs-be` | `702fae8a` |
| C. Executions projection and crash recovery | `spike/prereqs-c` | `2ec971d5`, `424ccce6`, `38d0b0c9`, `686273c9` |
| D. pr-review shape and limits | `spike/prereqs-d` | `955b13ef`, `fb48036f`, `2d1eb90c` |
| D2. Retries and sandbox sessions | `spike/prereqs-d2` | `c7e37fa5`, `2e0f9a06`, `055b198e` |
| F. Graph extraction | `spike/prereqs-f` | `9c795dcc`, `d9a7782b`, `9316d8e7`, `ace16458`, `3f40b075` |

Spike D2 was added during the phase, to settle retries and sandbox reuse in pr-review's site fan-out before fixing the port shape.

## Spikes

### A. Storage and concurrency

**Question.** Does `openworkflow-drizzle` run safely inside `lastlight.db`, sharing Last Light's Drizzle client and SQLite write lock?

**Evidence.**

- `DurableRuntime(db: StateDb, services, { leaseDurationMs, concurrency, log, namespaceId })` runs OpenWorkflow on `BackendDrizzleSqlite` / `BackendDrizzlePg` over `db.client`.
- 42 tests pass on SQLite with the write lock, on PGlite, and on real Postgres 17.
- Hammer test: 8 concurrent runs, an 800 ms lease, and 4k–28k concurrent store writes per round. Zero errors, and every step executed exactly once.
- Lease reclaim took 1.8–2.1 s with a 1.5 s lease, which is the lease plus at most 1 s of poll backoff.
- OpenWorkflow logs through the injected logger. Nothing reaches `console.*`.
- The lock order is always OpenWorkflow's mutex, then the write lock. No deadlock was observed.
- PGlite handles `SKIP LOCKED` and `gen_random_uuid()` without changes.

**Verdict: pass.**

**Design changes.** No write-serializer hook is needed (decision 4 amended). One hazard: libsql's local driver returns promises that are already resolved, so a tight loop of writes never yields to the event loop. Timers starve, OpenWorkflow's heartbeats among them, so a lease can lapse while the worker is alive and another worker can claim the run, executing it twice. Any bulk-write loop (the boot resume sweep, backfills, migrations of data) must yield to the event loop. This becomes a design rule below.

### B. The admission and approval bridge

**Question.** Can Last Light keep admission (the cap, the PR lock, quota, queue TTL) while OpenWorkflow owns execution, with every run executed exactly once?

**Evidence.** 11 cases × 3 dialects pass against the real admission controller, the real stores and `supersedeRun`, with every step executed once:

- approve while parked;
- approve before the run parks, with a free slot and at the cap;
- crash between the admission compare-and-set and the signal (the reconciler re-sends);
- crash between the compare-and-set and OpenWorkflow's create (`idempotencyKey: "wr:<runId>"` gives one OpenWorkflow run);
- approve at the cap (the run goes to the front of the queue and survives the queue TTL; the test fails without the priority sort);
- supersede or cancel while parked (the terminal observer cancels the OpenWorkflow run, and a late approve is refused);
- the PR lock held across a park;
- the explore reply gate;
- a quota park through `ctx.admit` (two cases).

**Verdict: pass with redesign.**

**Design changes.**

- A decision found before the run parks is honoured only when the row is `running`, meaning it has been re-admitted. Without this check a run could consume a decision while it was not holding a slot.
- An approval no longer sends the signal directly. It records a pending wake that admission delivers (see [Final run-mapping design](#final-run-mapping-design)).
- OpenWorkflow's `waitForSignal` timeout (30 days by default) wakes a run without going through admission. Gate timeouts should be driven by Last Light instead.

The store and call-site changes this forces are listed in [Required store and call-site changes](#required-store-and-call-site-changes).

### C. The executions projection and crash recovery

**Question.** Do the dashboard and evals still see every step, with sessions, transcripts, models and costs, including after a crash?

**Evidence.**

- Hooks `onStepStart(runId, name, kind, { model })`, `onSession` and `onStepEnd` fire inside memoized steps. `onStepEnd` receives the full `ExecutionResult`, or a synthetic `error_fatal` result when the step throws.
- `projection.ts` maps the hooks onto `executions`: skill `<workflow>:<step>`; `markStaleAsFailed` (`STALE_RECLAIMED`) and then `recordStart`; `recordSessionId`; `recordFinish` plus `appendPhase`. Projection is best-effort and never fails the step.
- One row per step, with session, transcript, model and cost.
- Steps replayed from storage after a park, a restart or an approval do not re-record.
- The admin route `/workflow-runs/:id/executions` returns the dashboard's shape for a durable run.
- `kill -9` in the middle of the executor step: the run was reclaimed after about 1.95–2.05 s with a 2 s lease, only the executor re-ran, and each step ended with one stale row and one live row. Tested on SQLite only.
- The partial `githubAccess` gap from the original spike is fixed: `services.githubAccess` now goes through `gitSandboxAccessForWorkflow`.

**Verdict: pass with redesign.** The core requirement holds (exactly one live row per step after reclaim, no re-recording on replay). Several views need small changes.

**Design changes and gaps.**

- `reviewLoop`'s step names (`reviewer:fix:1`) do not match the dashboard's `PhaseRef` labels. Spike F's naming rule settles this (see F).
- The executions route omits `transcriptPath` and `model`. This is also true for YAML runs today.
- The evals' `bucketSessionsByPhase` relies on callbacks the durable path does not make in the same way, and needs porting.
- An orphaned row from a killed worker shows as in flight until the lease is reclaimed.
- Notify, approval and plain `ctx.step` steps write no `executions` rows, and skipped phases produce no "skipped" rows. The dashboard should take those from the graph and the OpenWorkflow step history instead.

### D. The pr-review shape and limits

**Question.** Which parts of pr-review are wrapped as-is, which are rewritten, and does it fit OpenWorkflow's limits without duplicate GitHub posts?

**Evidence.** A pr-review prototype ran on a real preserved eval workspace (74 units, 10 sites, 182 findings; the workspace is private and not committed) with scripted agents.

- Step attempts: 37 in the real run, 119 in the worst case (about 27 + 6 × branches), against OpenWorkflow's limit of 1,000.
- `SurveyUnitsHandler.survey` wrapped in one `ctx.step` made 74 calls on the first run and 0 on a re-run, through its existing cache.
- Re-running the publish step after a crash posted nothing twice.
- Splitting post-review into a plan and a publish step also closes two gaps that exist today: the ledger is lost if the process crashes between the POST and the save, and a body-only review is posted twice when an inline POST errored but actually landed.

**Verdict: pass with redesign.** The port shape is in [pr-review port shape](#pr-review-port-shape).

**Behaviours carried by wrapped code** (they stay correct because the code that implements them is reused unchanged): #445, #459, `71291a87`, #491 (now more important, because survey's crash safety depends on its cache), and #496 (provided `ctx.agent` keeps the same executor).

**Behaviours that must be re-expressed:**

- #455 is half covered. The dispatch half, `headFetchRef` and `prePopulateBranch`, must be ported, and `policy.prepopulatePrHeadRef` is currently never read.
- `7db4fdb1` is half covered. Its classification block (the "approve this PR" routing) must be copied into `defineWorkflow`.
- `resolveReviewPost` needs the dispatch-time `prState`, so it must be passed in the run input.

### D2. Retries and sandbox sessions

**Question.** How should step retries and a shared sandbox across several steps work, so that pr-review's site fan-out keeps one provisioned sandbox without re-running finished work after a crash?

**Evidence.**

- A retry policy lives on `DurableStep.run`. Defaults: agent steps 2 attempts; bash, step and notify 3. It can be set per deployment or per call. OpenWorkflow's own default is 10 retries with backoff from 1 s to 100 s by rescheduling the whole run, which is far too aggressive for agent steps.
- `ctx.sandboxSession(name, opts, fn)` with `session.agent` / `session.bash`. The block itself is not memoized; the steps inside it are. The sandbox opens lazily on the first inner step that is not replayed, and closes in `finally`, writing a `_sandbox` usage row through the shared `recordSandboxUsageRow`. It wraps the existing `withAgentSession`, so the sandbox code is not rewritten.
- Four parallel branches made one provision. A crash in the middle of a block made one fresh provision, and only the unfinished branch re-ran. A fully replayed block made no provision.
- pr-review's site fan-out was rewired onto a session.
- `ctx.parallel` now settles every lane before re-throwing.
- Duplicate step names are rejected with `DuplicateStepNameError`. Otherwise OpenWorkflow's `StepHistory.resolveStepName` silently renames them.
- Each step gets its own skill bundle key through `telemetry.phaseName`.

**Verdict: pass with redesign.**

**Design changes.** OpenWorkflow memoizes only completed attempts. A failed step that workflow code catches therefore runs again on every later replay. Workflow code must never catch step failures: either a lint rule forbids it, or `ctx.agent` returns failures as memoized values. D2 removed pr-review's catches. This becomes a design rule below.

**Open:**

- Spike C's hooks are not yet wired into session agent steps, or into survey-units' `onSessionId`.
- There is no `timeoutSeconds` for turns inside a session. The YAML fan-out has the same gap.
- The skill bundle key maps `:` to `_`, which can collide (`a:b` and `a_b`).
- A real `kill -9` inside a session is untested.
- A session run on `InProcessSandbox` (`--sandbox none`) is untested.
- The `_sandbox` row's `workflowRunId` is OpenWorkflow's run id. It must be the `workflow_runs` id.

### E. Versions and redeploys

**Question.** Can decision 5 (replay by name; fail loudly on a retired version) be implemented on OpenWorkflow 0.12?

**Evidence.** 7 cases × 3 dialects.

- Without a sweep, a v1 run parked across a bump to v2 is re-claimed forever with `MISSING_DEFINITION`. OpenWorkflow logs nothing and the `workflow_runs` row stays `running`.
- The sweep (`src/workflows/durable/retired-versions.ts`) runs at boot before the worker starts. It rejects the pending gate, fails the row with `workflow version retired: build@1`, cancels the OpenWorkflow run and posts a re-run notice. After it, OpenWorkflow claims nothing, and running it again changes nothing.
- OpenWorkflow's `rerunWorkflowRun` is not usable for the notice: it keeps the old version and takes no new input.
- A drain window works: registering v1 and v2 together lets the v1 run finish.
- Replay without a version bump: inserting or reordering steps by name is safe. New steps run once. A step inserted before a gate runs after the approval in wall-clock time, because the replay reaches it only then.

**Verdict: pass with redesign.** The sweep is required, not optional.

**Design changes.** Renaming a step re-executes it. Duplicate names get positional suffixes and can swap outputs between steps. Step names must be explicit and unique, and a rename needs a version bump. Two OpenWorkflow API gaps are candidates for upstream asks, never pressed: no hook or log line when a run's definition is missing, and no way to filter `listWorkflowRuns` by version.

### F. Graph extraction

**Question.** Can `openworkflow-graph` extract `build` (including `reviewLoop`) with no opaque nodes, and map every step name a real run records onto a node?

**Evidence.** The first run (`9c795dcc`, `d9a7782b`, `9316d8e7`, `ace16458`) gave 0 opaque nodes but 1 opaque name, and 11 of 12 recorded names matched: `reviewLoop`'s `${opts.name}` could not be resolved, so the `reviewer` step was unmatched. It also needed a host-side `graphStepName` mapping and a free `parallel()` helper as workarounds.

The re-run (`3f40b075`) on the updated `openworkflow-graph`:

- `build` extracts with **0 opaque nodes and 0 opaque names** (45 nodes, 50 edges, 18 steps). The call-site argument `reviewLoop(ctx, { name: "reviewer" })` binds into the helper's names, giving `reviewer`, `reviewer:fix:*` and `reviewer:recheck:*`.
- `recorded="notify:{name}"` and `recorded="approval:{name}"` on the `@openworkflow-step` tags make the graph carry the names OpenWorkflow actually records. The host-side `graphStepName` mapping is deleted.
- `@openworkflow-parallel items=0 fn=2` on `ctx.parallel` draws the fan-out as fork, `each id` subgraph and join. The free `parallel()` workaround is deleted.
- Both run scenarios match every recorded name, with no ambiguity: the happy path with one fix cycle (12 names, `reviewer` included), and a run parked at `post_architect` and `post_reviewer:1`, then approved.
- The overlays are continuous: every visited node has an edge in from another visited node.
- The extract script now fails on any opaque name as well as any opaque node.
- The probe workflow (`ctx.step`, `ctx.sleep`, `ctx.parallel`, `iterate`) also extracts with 0 opaque nodes and 0 opaque names.
- The throwaway dashboard page renders the JSON with `@xyflow/react`. It now computes the overlay in the browser from `openworkflow-graph/match`, with no ts-morph in the bundle. The JSON has no positions, so the page uses a simple layering layout. (Superseded: `openworkflow-graph/react` now lays it out with ELK; see building block 1.)
- Outputs: [`spike-f/`](spike-f/) holds `build.json`, `build.dot`, `build.mmd`, the overlay renderings and three dashboard screenshots.

One piece of host knowledge remains. `ctx.approval` records two OpenWorkflow steps per gate, `approval:<gate>:request` and the signal wait `approval:<gate>`, and a tag can name only one of them. The graph node carries the wait's name, and the host drops the `:request` half before matching.

**Verdict: pass.**

**Design changes.** Keep `:` in step names, and group them in the dashboard by the prefix before the first `:`. Draw notify and approval steps as decorations on the phase that owns them. Map the legacy `PhaseRef` labels (which use `_`) once, in one place.

## Final run-mapping design

This is the design Spike B proved, with the pieces from C and E that touch the same rows.

**Identity.** `ctx.runId` is the `workflow_runs` id. The OpenWorkflow run id is stored on the row as `durable_run_id` and never used as Last Light's identity.

**Creation and admission.**

1. Dispatch creates the `workflow_runs` row as `queued` with `engine = 'durable'`. No OpenWorkflow run exists yet.
2. Admission promotes the row with its existing compare-and-set. Only that path creates the OpenWorkflow run, with `idempotencyKey: "wr:<runId>"`, so a crash between the compare-and-set and the create cannot produce two runs.
3. The queue is ordered by `admit_priority DESC, started_at`. Queue TTL expiry skips prioritised rows.
4. A quota hit inside a run parks it through `ctx.admit`, which replaces `requeueRunning`.

**Approvals and reply gates.**

1. The gate step calls `pauseForApproval` (unchanged) and parks on `waitForSignal`. The row is `paused` and does not count against the cap.
2. A decision, from GitHub, Slack or the admin API, records itself, flips the row from `paused` to `queued` with raised priority, and stores a pending wake (signal name and payload) in one transaction.
3. When admission admits the row, it delivers the wake and clears it.
4. A reconciler re-sends wakes for rows that are running with a wake still set, which covers a crash between the admission and the signal.
5. If the decision lands before the run parks, the run's own check-before-park honours it only when the row is `running`.
6. Gate timeouts are Last Light's job. Proposed, not yet tested: a sweep rejects gates past their deadline through the same decision path, and OpenWorkflow's own `waitForSignal` timeout is set well beyond Last Light's, as a backstop only.

**Cancel and supersede.** `cancelRun` and `supersedeRun` stay as they are. A terminal-state observer cancels the OpenWorkflow run when a durable row reaches a terminal status, and a decision arriving afterwards is refused.

**The ledger.** Step hooks project each `agent` and `bash` step onto `executions` (skill `<workflow>:<step>`), best-effort, without re-recording on replay. On reclaim, `markStaleAsFailed` closes the dead attempt's row before the new one starts. `finishRun` writes the final status as today. Sandbox usage rows carry the `workflow_runs` id.

**Versions.** At boot, before the worker starts, the retired-version sweep fails every durable row whose `(name, version)` is no longer registered, rejects its pending gate, cancels its OpenWorkflow run and posts a re-run notice.

**Recovery.** Lease reclaim replaces the "running but dead" sweeps. The "queued, never admitted" sweep stays. Boot recovery and `restartRun` need durable branches; neither was tested in the spikes.

## pr-review port shape

| YAML phase | Port | Change |
|---|---|---|
| `triage` | `ctx.agent` with a typed `parse` | rewritten; replaces `scratch.reviewTriage` |
| `prepare`, `facts`, `seed`, `units` | `ctx.bash` | wrapped; command text unchanged |
| `survey-units` | one `ctx.step` around `SurveyUnitsHandler.survey` | wrapped; crash safety comes from its cache (#491) |
| `units-ingest`, `site-plan` | `ctx.bash` | wrapped; command text unchanged |
| `site-review` | a memoized manifest step, then `ctx.parallel` over sites in one `ctx.sandboxSession`: `site:<id>:1`, `site:<id>:retry`, `site:<id>:retry:2`; gates after the join: `:check`, `:regate`, `:check:2` | rewritten |
| `merge` | `ctx.bash` | wrapped |
| `select`, `falsify` | `iterate` | rewritten |
| `site-finalize`, `probe-plan` | `ctx.bash` | wrapped |
| `review` | `ctx.agent`, skipped by the typed triage result | rewritten condition |
| `reconcile` | `ctx.bash` | wrapped |
| `post-review` | plan (no writes) → publish (idempotent) → ledger | split into three steps |

Step-limit headroom: 37 step attempts in the real run and 119 in the worst case, against a limit of 1,000.

The ported workflow must also carry the classification block from `7db4fdb1`, the dispatch half of #455 (`headFetchRef`, `prePopulateBranch`), and the dispatch-time `prState` in its input.

## Required store and call-site changes

**Store operations to add** (`workflow-run-store.ts`):

- `resolveGateAndRequeue`: record an approval decision, flip `paused` → `queued` with priority, and set the pending wake, in one transaction.
- `resolveReplyGateAndRequeue`: the same for reply gates.
- `requeueForAdmit`: replaces `requeueRunning`, for `ctx.admit` quota parks.
- `setDurableRunId`.
- Set and clear the pending wake.

**Store behaviour to change:**

- `KNOWN_RUN_ENGINES = ['durable']` in the cut-over image.
- `listQueued` orders by `admit_priority DESC, started_at`.
- Queue TTL expiry skips prioritised rows.

**Unchanged:** `pauseForApproval`, `cancelRun`, `countRunning`, `admitRun`, `activeForTrigger`, `finishRun`.

**Call sites:**

- `handleApprovalResponse`, the admin `POST /approvals/:id/respond` route, and the router's reply path move to the new resolve-and-requeue operations.
- `admission.ts` takes an optional `durable: { dispatch, reconcile }`.
- Boot recovery and `restartRun` need durable branches. Untested.
- The retired-version sweep runs at boot, before the worker.

**Schema additions** (both dialects, per [`apps/server/src/state/CLAUDE.md`](../../../apps/server/src/state/CLAUDE.md)):

- `workflow_runs.durable_run_id` (text, nullable)
- `workflow_runs.admit_priority` (integer, default 0)
- `workflow_runs.wake_signal` (text, nullable)
- `workflow_runs.wake_data` (JSON, nullable)
- the `ow_*` tables from `createSqliteTables` / `createPgTables({ prefix: "ow_" })`, as an additive migration.

## Design rules

These apply to every port and to the durable layer.

1. **Step names are explicit, unique and stable.** Duplicates are rejected at runtime. Renaming a step needs a version bump, because a rename re-executes the step (Spike E).
2. **Never catch a step failure in workflow code.** OpenWorkflow memoizes only completed attempts, so a caught failure re-runs on every replay. Return failures as values, or let them fail the run (Spike D2).
3. **Bulk-write loops yield to the event loop.** On libsql, an unbroken chain of resolved promises starves OpenWorkflow's heartbeats and can lose a lease (Spike A).
4. **Side effects that leave the process go in their own idempotent step,** separate from the step that decides them. pr-review's plan / publish / ledger split is the pattern (Spike D).
5. **Only admission starts or wakes a run.** Approvals, replies and quota parks go through the queue (Spike B).
6. **Every built-in extracts with zero opaque nodes and zero opaque names** (Spike F, decision 10).
7. **Step names keep `:` as the separator.** The dashboard groups by the prefix before the first `:` (Spike F).

## Building blocks status

| # | Block | State | Where |
|---|---|---|---|
| 1 | `openworkflow-graph` 0.1.1 | Published 2026-12-12. Public repo, CI green on Node 22 and 24 plus the demo site, 192 tests. 0.1.0 went out by hand; 0.1.1 came from the release workflow through npm trusted publishing, with provenance. Since Spike F it gained `/live`, an overlay built from `listStepAttempts()` rows (succeeded, running, retrying, failed, sleeping, waiting, canceled), and `/react`, a `<WorkflowGraph>` component on React Flow laid out with ELK, whose `react`, `@xyflow/react` and `elkjs` are optional peers. Demo: https://openworkflow-graph.infinitesoftwarefactory.com/ | [`cliftonc/openworkflow-graph`](https://github.com/cliftonc/openworkflow-graph), npm `openworkflow-graph` |
| 2 | Upstream proposal for the graph | Not drafted. | — |
| 2b | `openworkflow-drizzle` release workflow | Done 2026-12-12. 0.1.1 published from a GitHub Release through trusted publishing, with provenance; the same workflow as the graph. | [`cliftonc/openworkflow-drizzle`](https://github.com/cliftonc/openworkflow-drizzle) |
| 3 | Scripted model provider in agentic-pi | Built, not merged. `scripted/<key>` model specs and a `registerScript` API. It adds an `exports` map to the published `agentic-pi` (keeping `./dist/*`), which needs a review for external consumers. | `feat/agentic-pi-scripted-provider` (`4d13b216`, `0b4df032`, `67455153`) |
| 4 | End-to-end harness on the YAML engine | Built, not merged. `index.ts` → `server.ts` with `startServer(opts)`; `FakeGitHub` moved to `lastlight-shared/test-support`; issue-triage, build and pr-review green on YAML in 11–17 s with byte-stable histories; own CI job. | `feat/e2e-harness` (`47e663c8`, `b1de638c`, `e1356fde`, `3d11a063`, `01f5c47d`) |
| 5 | Design record | This report and the amendments in `09-decisions.md`. | `docs/durable-prereqs` |

The end-to-end harness has two gaps against decision 8's must-pass list. pr-review runs with `review.analysis` off, while production runs it on, so thread resolution and the ledger are untested. And the scripted agents push with git rather than `github_publish`, because `FakeGitHub` lacks the git-data and GraphQL endpoints.

## Open items for the migration plan

**Run mapping and admission**

- Durable branches for boot recovery and `restartRun`, with tests.
- Last Light-driven gate timeouts, replacing OpenWorkflow's `waitForSignal` timeout as the real deadline.

**Executions projection and dashboard**

- Wire Spike C's hooks into session agent steps and survey-units' `onSessionId`.
- Add `transcriptPath` and `model` to the executions route (YAML runs need them too).
- Port the evals' `bucketSessionsByPhase` off its callbacks.
- Decide how an orphaned row looks before reclaim (it shows as in flight today).
- Show notify, approval, plain steps and skipped phases from the graph and the step history, since they write no `executions` rows.
- Map legacy `PhaseRef` labels to `:` names once.
- Run the `kill -9` recovery test on Postgres as well as SQLite.

**Sandbox sessions**

- Fix the `_sandbox` usage row to carry the `workflow_runs` id, not OpenWorkflow's run id.
- Add a per-turn timeout inside sessions (the YAML fan-out has the same gap).
- Fix the skill bundle key collision (`:` → `_`).
- Test a real `kill -9` inside a session, and a session run on `InProcessSandbox`.

**pr-review port**

- Port the dispatch half of #455 and read `policy.prepopulatePrHeadRef`.
- Copy `7db4fdb1`'s classification block into `defineWorkflow`.
- Pass the dispatch-time `prState` in the run input for `resolveReviewPost`.
- Keep `ctx.agent` on the same executor so #496 still holds, or re-express it.
- A lint rule (or a `ctx.agent` contract) for design rule 2.

**Versions**

- Ship the retired-version sweep with the cut-over.
- A lint rule for non-deterministic step names, and the replay test over recorded histories (decision 5).
- Candidate upstream asks, raised once and never pressed: a hook or log line on a missing definition, and filtering `listWorkflowRuns` by version.

**Graph**

- ~~Show `openworkflow-graph` to the user, then create its public repo and publish 0.1.0.~~ Done 2026-12-12; 0.1.1 is current (building block 1).
- Add `diff` to `openworkflow-graph` 0.2.0 for the quiet compatibility gate (decision 21).
- Draft the upstream proposal (building block 2).
- ~~Decide how the dashboard lays out a graph, since the JSON has no positions.~~ Decided: the dashboard uses `openworkflow-graph/react`, which lays the graph out with ELK in the browser and draws the live overlay. The JSON stays position-free.
- Decide whether `ctx.approval` should record a single step, or the graph should model both, so the host stops dropping `:request` names.

**Building blocks**

- Review and merge the scripted provider, including the new `exports` map on `agentic-pi`.
- Review and merge the end-to-end harness. Extend it to run pr-review with `review.analysis` on, test thread resolution and the ledger, and add git-data and GraphQL endpoints to `FakeGitHub` so agents can push with `github_publish`.

**Outside #435**

- `pg-client.ts` creates pools with no `'error'` listener. A `57P01` on an idle connection can crash the process. This is a production bug on main today and needs its own issue.
- The follow-up issue for `submit_result` and tool injection (draft below).

## Appendix: follow-up issue draft, typed agent outcomes through `submit_result`

Not created. Text for when #435's cut-over has shipped:

> **Title:** Typed agent outcomes through a `submit_result` tool
>
> #435 moved Last Light's workflows to durable TypeScript on OpenWorkflow, but deliberately left agent reporting alone: agents still end with status lines and markers, and each workflow parses that output with `ctx.agent(name, { parse })`. This issue replaces the parsing with a tool the agent calls.
>
> **Proposal.** `ctx.agent(name, { …, result: zodSchema })` injects a `submit_result` tool into the agent session (implemented in agentic-pi), whose parameters are the schema. A call that fails validation goes back to the agent as a tool error. A session that ends without a valid call is nudged once, then the step fails. That also retires the "silent no-op" postcondition marker. Provider-native structured output stays ruled out, because it does not compose with a tool-using final turn across providers. `r.output` stays available, and workspace files remain only for large artifacts that a later bash step or the facts CLI reads.
>
> **Why separately from #435.** Changing how agents report at the same time as the engine would make regressions impossible to attribute. Now the engine has shipped, any change in outcomes after this lands is down to the reporting change.
>
> **Measure before and after.** Run the eval suites for the workflows that switch (pr-review on the human-graded set first, then build and pr-fix) on the parse-based baseline and on `submit_result`, under the eval spend gate: free audits and replays first, paid arms last. Track the rate of missing or invalid results, nudges, and step failures, as well as the usual scores.
>
> **Scope.**
> - agentic-pi: tool injection per session, the nudge, and scripted-provider support for `submit_result` turns.
> - The durable `ctx.agent`: the `result` option alongside `parse`, one workflow at a time.
> - Remove the parse helpers and the postcondition marker once every workflow has moved.
> - End-to-end cases: a scripted session that never calls `submit_result`, and one that calls it with invalid input.
