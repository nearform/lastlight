# 09 — Review decisions (2026-10-10)

> Amended 2026-12-11 after the prerequisite spikes. The original text of each decision is kept; the amendments at the end say what changed and why. The evidence is in [`10-prerequisites.md`](10-prerequisites.md).

The design review of issue #435 settled the open questions and changed the
plan in places. Where this file and an earlier doc disagree, this file wins;
the earlier docs carry a pointer back here. How the wider field does it is in
[`01-options.md`](01-options.md#how-other-sdlc-factories-do-it-2026-10-10).

## Why the rewrite

The three dialect *bugs* (substring verdicts, no AND/NOT, outputs lost on
resume) are fixable inside YAML. The case for TypeScript rests on what isn't:
the 4.3k LOC of handlers that are code pretending to be config (mostly
pr-review's pipeline), DAG semantics nobody can predict, and resume
correctness. Overlay TS authoring is **not** a driver — no overlay has ever
forked a workflow YAML (see 9 below).

## Decisions

1. **All-TS, one dialect.** Every workflow becomes `defineWorkflow`; the YAML
   workflow dialect is deleted in the same change (see 7).

2. **Dynamic workflows go through a plan interpreter, not code.** A built-in
   workflow executes a zod-validated JSON *plan* — a short list of closed step
   kinds (`agent`, `bash`, `approval`, `notify`, bounded retry/loop), step
   names derived from the plan index. A planner agent, a Slack user or a repo's
   `.lastlight/` can supply a plan because it is data; anything that needs real
   control flow graduates to a TS workflow. **Follow-up issue**, not #435. The
   only #435 constraint: `ctx` stays drivable from data (no compile-time-only
   features).

3. **Depend on OpenWorkflow and engage upstream** rather than vendor it. Pin an
   exact version (no `^`) until 1.0. Open an upstream issue first — feedback
   from the spike, a clear statement that we want to adopt and support the
   project and are happy to send PRs — and check the asks fit their roadmap
   before writing them: a `logger` option, a configurable lease/heartbeat,
   buffered signals (or a documented check-before-park pattern), and a table
   prefix/schema option. Last Light becomes a public reference user.

   > **Amended 2026-12-11:** exact pins on the published `openworkflow@0.12.0` and `openworkflow-drizzle@0.1.0`. See [Amendments (2026-12-11)](#amendments-2026-12-11).

4. **One database via a generic Drizzle `Backend`.** OpenWorkflow's own
   backends would still bring a second driver per dialect (`node:sqlite` beside
   libsql — outside our `sqlite-write-lock`; `postgres.js` beside `pg`/neon)
   and a second migration system, even with a table prefix. So: implement its
   `Backend` interface over an injected Drizzle db + schema + optional
   write-serializer hook, `ow_*` tables in both `schema/sqlite.ts` and
   `schema/pg.ts`, generated per `apps/server/src/state/CLAUDE.md`, run under
   the existing dual-dialect parity tests. Build it in-repo; offer it upstream
   (e.g. `@openworkflow/backend-drizzle`) once it passes their backend test
   suite. A separate `workflows.db` exists only behind a dev flag.

   > **Amended 2026-12-11:** the backend is the published `openworkflow-drizzle` package, not in-repo code, and it needs no write-serializer hook. See [Amendments (2026-12-11)](#amendments-2026-12-11).

5. **In-flight runs across a deploy: replay by name; fail loudly on a break.**
   OpenWorkflow memoizes by step *name*, not position, so inserting or
   reordering steps replays safely — the same semantics the YAML engine has
   today (resume by phase name against the deployed file). `version` is bumped
   only when a step name changes meaning; a run pinned to a retired version is
   marked `failed: workflow version retired` on boot and its issue/PR gets a
   re-run link. Old versions are **never** kept registered (this supersedes
   05-migration's "keep N-1 registered"). Guards: a lint rule banning
   non-deterministic step names, and a CI test that replays every workflow
   against recorded histories (captured from the E2E suite, 8).

   > **Refined 2026-12-11** by Spike E (the retired-version sweep and the rename hazard). See [Amendments (2026-12-11)](#amendments-2026-12-11).

6. **Typed agent outcomes through a `submit_result` tool.**
   `ctx.agent(name, { …, result: zodSchema })` injects a `submit_result` tool
   into the session (implemented in agentic-pi) whose parameters are the
   schema. A validation failure goes back to the agent as a tool error; a
   session that ends without a valid call is nudged once, then the step fails —
   which also retires the "silent no-op" postcondition marker. Provider-native
   structured output is ruled out (it doesn't compose with a tool-using final
   turn across providers). `r.output` stays available; workspace files remain
   only for large artifacts a later bash step or the facts CLI reads.
   `readStatusLine` survives only inside the converter's output. In #435.

   > **Revised 2026-12-11:** `submit_result` is out of #435. See [Amendments (2026-12-11)](#amendments-2026-12-11).

7. **One-go cut-over.** All 15 workflows are hand-ported straight to their
   final shape (`result:` schemas, no `y*` compat helpers). No per-workflow
   `durable: true` flag and no dual engine. The YAML→TS converter and the
   parity test stay on the branch as **development aids** that show what each
   workflow did; they are not a ship gate. Evals run after the cut-over, not
   before it.

   > **Revised 2026-12-11:** delivered as dormant PRs to main plus one cut-over PR, and ports parse agent output instead of using `result:` schemas. See [Amendments (2026-12-11)](#amendments-2026-12-11).

8. **Ship gate: end-to-end integration tests with a scripted model.** The
   existing fake `AgentPort` skips agentic-pi, the tool loop, git and GitHub —
   exactly what this change touches. So:
   - a **scripted model provider** in agentic-pi (test-only) that replays
     per-step assistant turns including tool calls (edits, `git commit`,
     `github_*`, `submit_result`);
   - `FakeGitHub` promoted from `apps/evals` into shared test-support so core
     tests can drive it;
   - `--sandbox none` against a temp git repo; each test runs the real path:
     webhook payload → router → dispatch → durable runtime → agentic-pi → git
     + FakeGitHub → assertions on recorded calls and DB rows.

   **Must pass:** `issue-triage`; `build` (BLOCKED stop; happy path parked at
   the approval gate → process restart → approval via the admin API → reviewer
   fix cycle → PR); `pr-review` (pipeline with scripted agents → inline
   comments; re-review on push resolves threads). **If cheap once the harness
   exists:** `pr-fix` (incl. a missing `submit_result`), `dependabot-ci-fix`
   (bot-branch routing, #442), and the `kill -9` mid-step reclaim.

9. **Overlay TS workflows are out of #435.** Prompts, skills, agent-context
   and config keep their per-file layering, unchanged. The loader **rejects**
   `instance/workflows/*.yaml` at boot with an error naming the replacement.
   Built-ins stay internally composable so the design in
   [`04-overlays.md`](04-overlays.md) is not blocked. **Follow-up issue**,
   picked up when a real override need appears — that need decides which typed
   options to expose.

10. **The workflow graph is derived from code, conditions included.** A
    build-time ts-morph script projects each `run()`'s control flow onto its
    `ctx.*` calls and emits `workflow-graphs.json` into the image (no ts-morph
    in the server process):

    | Construct | Rendered as |
    |---|---|
    | `await ctx.agent/bash/approval/notify/step(name, …)` | node: step-name pattern (`fix:${cycle}` → `fix:N`) + kind |
    | `if`/`else`, ternary, `&&` | branch; the condition's source text on the edge |
    | `for`/`while` | back-edge labelled with the loop condition |
    | `ctx.parallel` | fan-out node with the branch body as a subgraph |
    | library calls (`reviewLoop`, `iterate`) | followed into their source, collapsible subgraph |
    | `return`/`throw` | terminal node |
    | anything else | opaque "code" node linking the source span — never dropped |

    The run view overlays the path taken and where a run is parked; the
    definition view adds per-edge frequencies from history. Built-ins must
    extract with **zero opaque nodes** (CI), and CI asserts every step name the
    E2E suite records maps to a graph node — the runtime partner of 5's lint
    rule. Convention: name complex conditions so edge labels stay readable.

    > **Amended 2026-12-11:** the extractor is the `openworkflow-graph` package we maintain, and it blocks the cut-over. See [Amendments (2026-12-11)](#amendments-2026-12-11).

11. **Per-step workspace snapshots and `forkRun`.** *(Superseded by [amendment 11](#11-snapshots-and-forkrun-move-to-the-next-release): they ship after the cut-over. Park-point checkpoints stay in #435, as engine design decision 17.)* After each
    `agent`/`bash` step, `ctx` writes the workspace to a hidden ref
    `refs/lastlight/runs/<runId>/<step>` (a tree via `git write-tree` on a
    temporary index — the branch is untouched). Contents: tracked files
    (deduped against the clone — only changed blobs cost anything), untracked
    non-ignored files, and `.lastlight/` artifacts force-included. Never
    `node_modules` or anything else gitignored. A per-file size cap (≈5 MB)
    skips and records oversize files. Measured scale: one complete pr-review
    artifact dir is ~376 KB. `forkRun(runId, fromStep, overrides)` checks out
    the step's tree, restores the memo up to it and continues with overrides
    (model, prompt, thinking). Config `durable.snapshots`: **evals on**; **prod
    `off` (default) or `failed`** — taken during the run, deleted on success,
    kept for failed/cancelled runs until the workspace is next recreated.
    Follow-up: port the `micro-*` phase-replay scripts onto `forkRun` and add a
    "fork from here" dashboard action.

    > **Revised 2026-12-11:** moved to the release after the cut-over. See [Amendments (2026-12-11)](#amendments-2026-12-11).

12. **Admission stays ours; OpenWorkflow only sees admitted runs.** OpenWorkflow
    owns execution, leases, reclaim and replay. Last Light keeps *whether a run
    may start*: the global cap, the PR run lock, k8s quota probes, queue TTL and
    the queued-ack comments (#172, #244). A run is created in OpenWorkflow only
    when admission promotes it; worker concurrency is set ≥ the cap and is not
    the limiter. Parked runs (approval/sleep) don't count against the cap, and
    an **approved run re-enters admission at the front of the queue** — the
    decision row is written immediately, the signal is sent when a slot frees
    (past out-of-memory incidents argue against a burst of resumes). Cancel and
    supersede stay ours, driving OpenWorkflow's cancel (graceful cancel, #437,
    slots in later). `workflow_runs` stays the projected status for the
    dashboard and evals. Lease reclaim retires the "running but dead" sweeps;
    only the "queued, never admitted" sweep remains.

    > **Refined 2026-12-11** by Spike B (pending wakes, idempotency key, check-before-park). See [Amendments (2026-12-11)](#amendments-2026-12-11).

13. **Crons stay light data.** The nine `cron-*.yaml` move to `crons/` under a
    small standalone schema (`name`, `schedule`, `workflow`, `context`/`discover`,
    `condition`). The `crons:` enable/disable layering and `allowKeys` bound are
    unchanged. Triggers are configuration; control flow is code.
    `classification`/`chat` routing metadata stay typed fields on
    `defineWorkflow`.

14. **The webhook inbox is separate work.** Persist the raw delivery (keyed on
    `X-GitHub-Delivery`) before the 202, route from the inbox, re-process on
    boot. It needs no durable runtime, has a different failure mode (lost
    events, not wrong execution), and gets its own issue and PR. If it lands
    first, the E2E suite can inject deliveries straight into it.

15. **Rollback is designed in, and one host is the canary.**
    - Ship a **v0.40.x patch first** whose resume and sweep code skip any
      `workflow_runs` row with an `engine` it doesn't know; the cut-over marks
      its rows `engine = 'durable'`. That makes the previous image a safe
      rollback target (it won't re-run durable runs on the YAML engine).
    - **No destructive migrations in the cut-over release.** `ow_*` tables are
      additive; YAML-only tables/columns are dropped a release later.
    - **Rehearse** on a copy of the canary host's database: cut over with scripted
      runs parked at gates → roll back to the patch → roll forward; nothing may
      run twice.
    - YAML runs in flight at the cut-over are failed with a "workflow engine
      upgraded, re-run" link (a handful of parked approvals at most — check
      before deploying).
    - Deploy to **the canary host first**, and to the others only once it's healthy.
    - Release as a minor bump with a breaking-change note (forked overlay
      workflow YAML now fails at boot).

## Amendments (2026-12-11)

The prerequisite spikes ([`10-prerequisites.md`](10-prerequisites.md)) tested these decisions against OpenWorkflow 0.12.0 and the published Drizzle backend. Each amendment below names the decision it changes. Where an amendment and the original text disagree, the amendment wins.

### 3. Dependency and pins

Last Light depends on `openworkflow@0.12.0` and `openworkflow-drizzle@0.1.0`, both pinned exactly (no `^`, no `~`). OpenWorkflow 0.12.0 shipped the `openworkflow/backend` and `openworkflow/testing` entry points, an injectable `Logger` and a configurable lease, which covers three of the four original asks. Signals are still unbuffered, so Last Light keeps a check-before-park pattern (see 12). The remaining upstream asks (a hook or log line when a run's definition is missing, and filtering `listWorkflowRuns` by version) are candidates only. We raise them once, with evidence, and never press the maintainer.

### 4. One database, on Last Light's own client

The backend is the published `openworkflow-drizzle` package, not code in this repo. Last Light constructs `BackendDrizzleSqlite` or `BackendDrizzlePg` over `StateDb`'s existing Drizzle client. OpenWorkflow's tables live in the same database with the `ow_` prefix, defined with `createSqliteTables` / `createPgTables({ prefix: "ow_" })` and migrated alongside Last Light's own schema on both dialects.

There is no write-serializer hook. On SQLite the backend's writes go through the write-locked client like every other write, and its immediate transactions use the `tx` handle. Spike A proved this under load: 8 concurrent runs, an 800 ms lease, 4k–28k concurrent store writes per round, zero `SQLITE_BUSY`, no deadlocks, and every step executed exactly once. The lock order is always OpenWorkflow's mutex, then the write lock.

### 5. Versions (refined, not changed)

Spike E confirmed the decision and filled in how it works on 0.12. Without a sweep, a parked run whose version is no longer registered is re-claimed forever and OpenWorkflow logs nothing, so the retired-version sweep is required, runs at boot before the worker starts, and does not use `rerunWorkflowRun` (it keeps the old version and takes no new input). Renaming a step re-executes it, and duplicate names get positional suffixes that can swap outputs, so step names must be explicit and unique and a rename needs a version bump. Registering v1 and v2 together also works, which leaves a drain window available if we ever want one; the decision not to keep old versions registered stands.

### 6. `submit_result` is out of #435

Agents keep reporting through status lines and markers, as they do today. Each port parses that output into a typed value with `ctx.agent(name, { parse })`. The `submit_result` tool, tool injection into agentic-pi, and the retirement of the postcondition marker become a follow-up issue, measured with evals (draft text in [`10-prerequisites.md`](10-prerequisites.md#appendix-follow-up-issue-draft-typed-agent-outcomes-through-submit_result)).

Reason: changing how agents report at the same time as the engine would make any regression impossible to attribute. With the agents' output unchanged, a difference after the cut-over is the engine's.

This also removes `submit_result` from decision 8's scripted turns and from its optional `pr-fix` case.

### 7. Delivery: dormant PRs, then one cut-over

The cut-over is still one-go: no per-workflow flag and no dual engine in production. The delivery changes. The durable layer, the backend wiring, the schema additions and each workflow port land on main as dormant PRs, compiled and tested but not reachable from dispatch. A single cut-over PR then switches dispatch, deletes the YAML dialect, and carries the boot-time rejection of `instance/workflows/*.yaml`. Ports parse agent output (see 6) instead of using `result:` schemas.

### 10. The graph extractor is `openworkflow-graph`

The extractor is a standalone package, `openworkflow-graph`, which we maintain in its own public repo with no Last Light dependencies, and offer upstream. It emits a versioned JSON graph, and renders DOT and Mermaid from that JSON. It has browser-safe entry points (`openworkflow-graph/match`, `/render`, `/schema`), so the dashboard can match a run onto a stored graph without shipping ts-morph. Last Light's wrappers are described with JSDoc tags (`@openworkflow-step`, `@openworkflow-parallel`, `@openworkflow-workflow`) on the `WorkflowContext` interface.

The CI gate is zero opaque nodes **and** zero opaque names for every built-in workflow. An opaque name is a step that is drawn but cannot be matched against a run's recorded names. The graph blocks the cut-over: the cut-over PR does not merge until every ported workflow passes the gate.

### 11. Snapshots and `forkRun` move to the next release

Per-step workspace snapshots and `forkRun` ship in the release after the cut-over, not in #435. The cut-over release should change as little as possible besides the engine, and nothing in the cut-over depends on them. Park-point checkpoints are different: resume depends on them, so they stay in #435 ([engine design decision 17](migration/00-engine-design.md#17-the-workspace-is-a-local-fs-cache-run-state-lives-in-a-blobstore)), and snapshots later reuse their format.

### 9. Overlay TypeScript workflows are in the plan (2026-12-13)

Overlay-authored workflows are no longer an open-ended follow-up issue: they are [Phase 6](migration/phase-6-overlay-workflows.md), targeted at the first release after the cut-over. Adding a workflow from an overlay is a documented feature today (#368, #164), and the cut-over removes the YAML form of it, so the replacement must be scheduled, not left for "when a real need appears". The cut-over itself is unchanged: `instance/workflows/*.yaml` still fails at boot, now with an error naming the replacement. The first version is load, add and shadow-by-composition; typed options still grow only where an overlay actually diverges. Phase 2 ports export a composable `run` so this phase is an addition, not a refactor.

### 12. Admission (refined, not changed)

Spike B proved the model and fixed its details. The `workflow_runs` row is created `queued` with `engine = 'durable'`, and only admission's compare-and-set creates the OpenWorkflow run, with `idempotencyKey: "wr:<runId>"`. An approval decision records itself, flips the row from `paused` to `queued` at the front of the queue, and stores a pending wake (signal and payload) in one transaction; admission delivers the wake when it admits the run, and a reconciler re-sends wakes that were dropped. A decision found before parking is honoured only when the row is `running` (re-admitted). Gate timeouts should be driven by Last Light, not by OpenWorkflow's `waitForSignal` timeout, which would wake a run without admission. The full design is in [`10-prerequisites.md`](10-prerequisites.md#final-run-mapping-design).

## Amendments (2026-12-13): engine design decisions 16–24

The 2026-12-12 design grill added nine decisions, written up in [`migration/00-engine-design.md`](migration/00-engine-design.md). They bind every #435 PR from here on and are recorded here so this file stays the one list of what #435 decided. Each entry below is the decision in brief; the engine design page holds the full text and the reasons, and wins if the two disagree. A change to any of them is recorded here first, the same bar as decisions 1–15.

### 16. An enforced engine boundary

Workflow code reaches the engine only through the `DurableStep` port, and run-level operations through a core-owned `DurableEngine` port. Only `apps/server/src/workflows/durable/engine/` may import `openworkflow` or `openworkflow-drizzle`, with one exception found in Phase 1 PR 1: the state schema files declare OpenWorkflow's `ow_*` tables through `openworkflow-drizzle`, so `src/state/schema/` is the second permitted importer. `scripts/lint-import-boundaries.mjs` enforces both (`openworkflow-contained`). A conformance suite runs against the OpenWorkflow adapter and the in-memory engine.

### 17. The workspace is a local-fs cache; run state lives in a `BlobStore`

Nothing correct depends on a workspace surviving. A manifest is checked before each workspace step and a missing or stale workspace is rebuilt from the run's latest park-point checkpoint (a `git bundle` of a whole-tree snapshot commit, plus `.lastlight/`). Run state lives behind the `BlobStore` port: `runs/<runId>/` must exist, `cache/<kind>/` may be evicted. Shipped in Phase 0 (PR 0, #547).

### 18. Every step output goes into the BlobStore

A codec writes each step's return value to `runs/<runId>/steps/<stepName>/<sha256>` first; OpenWorkflow memoizes only the reference. Hashes are verified on replay, and a miss fails loudly.

### 19. Retention

A sweep removes the `ow_*` history and `runs/<runId>/` of runs terminal for longer than `durable.retentionDays` (default 90). `workflow_runs` and `executions` are kept.

### 20. Options are declared and frozen

`defineWorkflow` declares a zod options schema with a default for every key. Options resolve once at dispatch (defaults ← config ← overlay ← repo, within `allowKeys`) and are frozen into the run input; workflow code never reads live config, and prompts are snapshotted per run.

### 21. The graph is the compatibility contract, with a quiet gate

Each workflow's extracted graph is committed per version. Removing, renaming or re-kinding a step that can run before a park point fails CI unless the step declares `renamedFrom` or the version is bumped; adding a step or changing flow before a park point warns. `renamedFrom` was verified feasible on OpenWorkflow 0.12 in Phase 1 PR 2 (#549).

### 22. A closed kernel, libraries and middleware

The kernel is `step`, `agent`, `bash`, `approval`, `notify`, `sleep`, `admit`, `parallel`, `sandboxSession`, and adding to it needs a decision here. Everything else is a library over the kernel; cross-cutting concerns (executions projection, OTel, the codec, checkpoints, cost, retries, timeouts, redaction) are step middleware. `ctx.agent` turns a provider usage limit into an `admit` park with `not_before` and a `:resume:N` step, and never holds a credential.

### 23. Testing

Workflow unit tests on the in-memory engine are the main layer, with agents and commands stubbed by step name. The e2e harness covers the must-pass list, replay tests run over recorded histories, and graph-edge coverage is reported in CI.

### 24. Abort, cancel, timeouts and engine upgrades

Every kernel step gets an `AbortSignal`; cancel is a database flag a worker notices on its heartbeat, ending the step `cancelled`; timeouts are per step kind and abort the same signal. An `openworkflow` / `openworkflow-drizzle` bump is always its own PR, passing the conformance suite, a replay over recorded `ow_*` fixtures and the `ow_*` migration diff on both dialects. Each durable run records `workflow_runs.engine_version`.

### 3 and 4, refined by Phase 1 PR 1

The pin is now `openworkflow-drizzle@0.1.1` (exact), with `openworkflow@0.12.0`. The `ow_*` tables are in the schema and migrated on both dialects. They keep OpenWorkflow's column types (native `timestamptz` / `jsonb` on Postgres, text on SQLite), so the SQLite → Postgres `data-migrate` translates their values on the way across, derived from the column types, and sets their one cyclic foreign key in a second pass. A deployment can move to Postgres with durable runs in flight, provided the agent is stopped, as for every migration. `openworkflow-drizzle` 0.1.1 gives `ow_workflow_signals.created_at` a default on Postgres only, which the schema-parity test exempts by name until upstream agrees.

### 12, refined by Phase 1 PR 1

The store side of admission is built. `listQueued` orders by `admit_priority DESC`, then the enqueue clock. A gate decision or a durable capacity park re-queues at priority 1, and the queue TTL never expires a prioritised row. `not_before` is defined exactly as #497 defines it; admission skips a row until it arrives, and the TTL counts from the later of `enqueued_at` and `not_before`. Approve and reject both re-queue a durable run with a wake, because the workflow decides what a rejection means. The wake is cleared by a compare-and-set on its signal name.
