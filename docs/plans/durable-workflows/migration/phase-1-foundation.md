# Phase 1: dormant foundation

**Goal:** the whole durable layer is on main and fully tested, while dispatch still runs YAML.

**Changes prod behaviour?** Additive schema only, which ships in ordinary releases. Nothing in dispatch reaches the new code.

**Entry gate:** Phase 0 exit. #508 merged (done 2026-12-12). See the [in-flight PR table](README.md#in-flight-prs-snapshot-2026-12-12).

**#497 and #502 do not gate this phase (decided 2026-12-13).** Both are outside contributions that claim the next migration slot (pg `0007` / sqlite `0008`) and change `admitRun`. Phase 1 no longer waits for them:

- **Migrations:** whichever of PR 1, #497 and #502 merges later renumbers and regenerates with drizzle-kit, the rule #497 and #502 already agreed between themselves.
- **`not_before`:** PR 1 needs it for `requeueForAdmit` and admission. If #497 has not landed, PR 1 adds it itself, defined exactly as #497 does (nullable timestamp on `workflow_runs`, admission skips the run until it passes, queue TTL counts from `max(enqueued_at, not_before)`). #497 then drops its own column on rebase and keeps only the usage-limit requeue that sets it. Tell the author on #497 when PR 1 takes it.
- **`admitRun`:** the later PR rebases onto the earlier one's change. #502's single-statement `admitted_at` stamp and PR 1's ordering change touch different parts of the function.
- **Run events:** PR 1 does not depend on #502. Emitting its events from the durable runtime is a Phase 2/3 item if it has landed by then.

**Exit gate:** every Spike A–E scenario runs as a real test on SQLite, PGlite and `PG_INTEGRATION=1` Postgres, against the merged code. `pnpm turbo run typecheck test build` and the `e2e` job are green.

The PRs are listed in merge order. PR 2 can be developed in parallel with PRs 0 and 1.

## PR 0: storage foundation (decisions [17](00-engine-design.md#17-the-workspace-is-a-local-fs-cache-run-state-lives-in-a-blobstore)–[19](00-engine-design.md#19-retention))

- The `BlobStore` port: streaming put/get, list by prefix, delete. Local-fs and S3-compatible adapters, with a shared conformance suite.
- `ArtifactBackend` (`apps/server/src/sandbox/artifact-store.ts`) rebased onto it, behaviour unchanged.
- The `runs/` and `cache/` namespaces with their failure rules.
- Config: `durable.blobStore` (adapter plus settings; default local-fs under the state dir) and `durable.retentionDays` (default 90). Documented through docs-sync.
- The S3 adapter's credentials are env-only (never `config.yaml`) and registered with `secret-redaction.ts` at config load, like every other secret.
- The survey reply cache (`survey-units.ts:512`) moves behind `cache/unit-survey/…`. With the local-fs adapter at the same location this is a no-op in production. Verify that on a copy of a production database before release.

**Status: DONE** (#547, merged 2026-12-13). What shipped, and where it differs from the bullets above:

- `apps/server/src/storage/`: the port (`blob-store.ts`; `put` also takes a Buffer or string, and there is `stat` and `deletePrefix`), the local, S3 and in-memory adapters, `namespaces.ts` (`RunBlobs` / `CacheBlobs`), and `blob-config.ts` (the `durable:` block plus the one process-wide store, which `startServer` installs).
- The conformance suite (`tests/storage/blob-store-conformance.ts`) runs for local and memory on every test run, and for S3 in the `pg-integration` CI job against **SeaweedFS**. MinIO no longer publishes pullable images. AWS Emulator (Nov 2026) is the more faithful option, but there is no published image, so CI would have to build one on every run.
- **The SDK's types are kept out of the program.** With `@aws-sdk/client-s3` typed normally, `@aws-sdk/types` / `@smithy/types` declare empty global `ReadableStream` / `Blob` / `RequestInit` stubs, and under TS 7 that turned callback parameters in eight unrelated core files implicitly `any`. The adapter imports through a non-literal specifier and types the calls it makes structurally. `tests/storage/s3-sdk-isolation.test.ts` pins that.
- `ArtifactBackend` is now `BlobArtifactBackend` over a per-run store, and `LocalArtifactBackend` is that over a `LocalBlobStore`. Its existing tests pass unchanged.
- **The survey cache moves location:** `<stateDir>/unit-survey-cache/` becomes `<stateDir>/blobs/cache/unit-survey/`, with the same layout below. That breaks the "no-op" bullet. Instead, a one-time boot rename (`storage/legacy-cache-migration.ts`) carries a deployment's warm cache across. It is skipped, with a log line, when the store isn't local or already has a cache. **Still owed before release:** run that rename on a copy of drizby's state dir.
- Review fix: the local adapter's temp file now has a fixed-length name, so a file name at the 255-byte limit still writes (the old artifact backend accepted those). The conformance suite covers it on every adapter.
- The retention sweep itself (decision 19) is not in this PR. It needs the history tables from PR 1, so only the config key lands here.

## PR 1: schema and store

**Status: merged as #550 (2026-12-13), ahead of #497 and #502.** Waiting on either would have blocked the phase, so PR 1 defined `not_before` exactly as #497 does (same column, position, comment, and the same `admitRun` / `markQueued` / admission / TTL behaviour). Both then rebased onto it and merged the same day: #497 dropped its own copy, and #502 renumbered its `admitted_at` column to pg 0008 / sqlite 0009 with the backfill as a separate data migration. As built, beyond the list below: approve *and* reject both re-queue a durable run (the workflow decides what a rejection means); a decision that finds the run still `running` is recorded and leaves the row alone; `admitRun` resets `not_before` and `admit_priority`; `restartRun` clears them and any owed wake; `clearWake` is a compare-and-set on the signal name; `listRunningWithWake` feeds the reconciler; `setDurableRunId` is write-once. `data-migrate` copies the `ow_*` tables, translating JSON text to `jsonb` and ISO text to `timestamptz` and setting the run → parent step attempt cycle in a second pass, proven by a round trip through OpenWorkflow's own SQLite and Postgres backends; the schema files are the second permitted `openworkflow-drizzle` importer under the decision 16 lint rule.

Both dialects, following [`apps/server/src/state/CLAUDE.md`](../../../../apps/server/src/state/CLAUDE.md). Never `drizzle-kit push`.

- Columns on `workflow_runs`:
  - `durable_run_id` (text, nullable);
  - `admit_priority` (integer, default 0);
  - `wake_signal` (text, nullable);
  - `wake_data` (JSON, nullable);
  - `engine_version` (text, nullable);
  - `not_before` (text, nullable), as #497 defines it.
- The `ow_*` tables from `createSqliteTables` / `createPgTables({ prefix: "ow_" })`, imported into `schema/sqlite.ts` / `schema/pg.ts`. This is an additive migration.
- Store operations in `workflow-run-store.ts`:
  - `resolveGateAndRequeue`;
  - `resolveReplyGateAndRequeue`;
  - `requeueForAdmit(id, { notBefore })`, built on `markQueued` (#519) and `not_before` (added here unless #497 landed first);
  - `setDurableRunId`;
  - set and clear the wake.
- `listQueued` orders by `admit_priority DESC, COALESCE(enqueued_at, started_at)`. Admission skips runs whose `not_before` hasn't arrived (#497). Queue TTL skips prioritised rows and counts from `max(enqueued_at, not_before)`. All are no-ops while every priority is 0.
- Dual-dialect parity tests.
- Copy decisions 16–24 into `09-decisions.md` as amendments.

## PR 2: the durable API in `lastlight-workflow-engine`

From `spike/durable-prereqs` plus the D2 changes, behind the `./durable` export. Pino-free, logging through `LoggerPort`.

- `defineWorkflow({ name, version, options, run })`, with options as a zod schema (decision 20).
- The closed kernel (decision 22): `step`, `agent` (with `parse`), `bash`, `approval`, `notify`, `sleep`, `admit`, `parallel` (settles every lane before re-throwing), and `sandboxSession`. The JSDoc graph tags sit on `WorkflowContext`.
- The step middleware chain: retries (agent 2 attempts; bash, step and notify 3) and timeouts per kind. Projection, codec, checkpoint and telemetry middlewares are registered by core.
- An `AbortSignal` on every kernel step (decision 24).
- `DuplicateStepNameError`, `reviewLoop`, `iterate`.
- The in-memory engine, the `DurableStep` conformance suite, and the unit-test helpers `t.restart()` and `t.approve()` (decisions 16 and 23).
- Lint rules:
  - no catching step failures in workflow code (design rule 2);
  - no non-deterministic step names;
  - long-running steps must honour the abort signal.
- `renamedFrom`: verify first whether OpenWorkflow 0.12's step history is readable from the adapter without executing a step. Implement it if so, and record the outcome in decision 21.

**Status: merged as #549 (2026-12-14).** What it ships, and where it differs from the bullets above:

- `packages/workflow-engine/src/durable/` behind `./durable`, plus `./durable/testing` for the in-memory engine, the `workflowTest` harness and the conformance suite (kept out of the production import graph, like `./test-support`).
- **The port.** `DurableStep.run(name, fn, { kind, retry, timeoutMs, renamedFrom })`, where `fn` receives `{ signal }`. A step's `kind` (`step`, `agent`, `bash`, `notify`, `gate`) is what middleware keys per-kind policy on. `StepCancelledError` is the cancel reason (never retried); `StepTimeoutError` the timeout one (retried as a failure).
- **The middleware chain** is a chain of port decorators. Wrapping `fn` runs on first execution only; wrapping `next.run` runs on every replay (the codec's decode). Order: name guard → retry defaults → core's middlewares → timeouts → engine. `DEFAULT_TIMEOUT_MS` covers `step` (10 min), `notify` and `gate` (1 min); agent and bash turns get their own `timeoutSeconds` plus 30 s grace, so the executor's own timeout result normally wins.
- **Options:** `resolveWorkflowOptions(def, layers)` deep-merges layers over the schema defaults, validates, deep-freezes and JSON round-trips, ready for the run input. `defineWorkflow` refuses a schema that rejects `{}`, so every option has a default. Never re-resolved on resume.
- **The kernel** dropped the spike's `scratch`, `get`, `num`, `model()` and `gateEnabled()`: those read from `ctx.options` now. `compat.ts` (the YAML-quirk helpers for machine-converted ports) was not ported, since ports are hand-written (Phase 2).
- **`ctx.agent(name, { parse })`** parses the RECORDED output on every execution, so a parse fix reaches parked runs. A parse throw becomes `parseError`, not a failed step. A `usage_limit` stop parks through `ctx.admit` (`<name>:usage-limit:<n>`, `notBefore` clamped 5 min – 7 days, 1 h unknown) and resumes as `<name>:resume:<n>`, at most 10 times. The resume re-runs the same prompt; session resume is runtime-specific and lands with #497's runtime. The reset time travels on a new optional `ExecutionResult.usageLimitResetAt`.
- **Gate checks are recorded steps.** The spike read `approvals.decision()` live on every execution, so a gate that had timed out (recorded `null`) could replay as approved once a late decision row appeared. Now `ctx.approval` records `approval:<gate>:request`, `approval:<gate>:check` and the wait `approval:<gate>`; `ctx.admit` records `admit:<key>:park`, `admit:<key>:check` and `admit:<key>`. PR 4's open question on how the graph records `ctx.approval` now covers three names, not two.
- **Abort:** `AgentRunOpts.signal` (new, optional) carries the step's signal to the agent port. Core does not honour it yet; PR 3 wires it to the session and the process group. `sandboxSession` closes its sandbox at once when a step inside sees a cancellation.
- **The in-memory engine** is stricter than OpenWorkflow in one place: a step failure that workflow code catches still fails or retries the run, so a unit test surfaces a design-rule-2 violation instead of passing.
- **Lint rules** are `apps/server/scripts/lint-durable-workflows.mjs`, run from core's `typecheck` over core and the engine. They match the kernel by the receiver's TYPE, not its variable name. `abort-signal` flags a `ctx.step` body that calls `fetch`, a child process, a timer or `runAgent`/`runCommand` without using its signal. Escape hatch: `// durable-lint-allow <rule>: <why>` on the line above.
- **`renamedFrom`:** verified possible on OpenWorkflow 0.12, recorded in [decision 21](00-engine-design.md#21-the-graph-is-the-compatibility-contract-with-a-quiet-gate). Port, in-memory engine and conformance case done; the adapter half is PR 3.
- Tests in `apps/server/tests/workflows/durable/`: the conformance suite (9 cases), the kernel, the library functions, the harness, options, and the lint rules against fixtures.

## PR 3: the runtime in `lastlight-core`

In `apps/server/src/workflows/durable/`. It's constructed only when a test enables it explicitly.

**Status (2026-12-14): landing in slices.** The list below is too large for one reviewable PR, so it lands as several, each dormant. Slice 1 is the engine adapter (`engine/`), which everything else stands on:

- `OpenWorkflowEngine` runs OpenWorkflow on `openworkflow-drizzle` over `StateDb`'s client, using the `ow_*` tables PR 1 migrated (read through `tablesOf`, so `schema/pg.ts` stays out of the runtime graph). It passes `durableStepConformance` on SQLite, PGlite and real Postgres 16; CI's `pg-integration` job runs the Postgres leg.
- **No logger wrapping is needed.** OpenWorkflow 0.12.0 takes a `logger` option on both the client and the worker; `owLogger` adapts it to the structured logger, and nothing reaches `console.*`.
- **Step abort signal.** OpenWorkflow's step functions take no arguments, so the adapter gives each execution an `AbortController`. `cancel()` aborts it at once in the cancelling process; a cancel watcher (default every 5 s) aborts it on the worker that is executing the run. The body is raced against the abort, so a step that ignores its signal still settles. `stop()` keeps the watcher running until in-flight runs drain; clearing it first left a cancelled run holding shutdown open forever (found by the tests).
- **`renamedFrom`** reads the old name's completed attempt from `listStepAttempts` and returns its output, which OpenWorkflow then records under the new name.
- **Retries.** An unset policy is one attempt (the port's contract), never OpenWorkflow's default of 10; `maximumAttempts: 0` (unlimited to OpenWorkflow) is floored at 1. A throw outside any step fails the run (workflow retry policy of one attempt).
- **Parked status is clock-independent.** OpenWorkflow has no parked status. A signal wakes a run by setting `available_at` to the *database's* now, and on real Postgres that was tens of milliseconds ahead of Node's clock, so "`available_at` in the future" called a just-woken run parked (three conformance cases failed on Postgres only, PGlite passed). A run is parked only while `available_at` equals its earliest running wait's deadline and that deadline is still ahead.
- **Signal wait timeout.** Left unset, OpenWorkflow waits one year (not 30 days, as Spike B found on 0.10), which is already far beyond any Last Light gate timeout.

**Slices.** Each is its own PR into main, dormant, with the plan updated in the same PR. Tests land with the slice they cover; slice 5 holds the cross-cutting ones.

| Slice | Scope (bullets from the list below) | Status |
|---|---|---|
| 1. Engine adapter | `engine/`: the OpenWorkflow adapter, logger, conformance on three legs | Merged (#554) |
| 2a. Abort signal | `AgentRunOpts.signal` honoured through `agent-executor.ts` → orchestrator → every sandbox adapter, plus agentic-pi's `run({ signal })` for the in-process backends | Built, local branch `feat/durable-abort-signal` |
| 2b. Runtime and services | A `DurableRuntime` over `OpenWorkflowEngine` that registers `defineWorkflow` definitions through `createWorkflowContext`; the `WorkflowServices` core supplies (agent, bash, sessions, assets, prompts); `git-access.ts`; `sessions.ts` (the `_sandbox` row's `workflow_runs` id, a per-turn timeout, the `:` → `_` skill-key collision); dispatch-time option resolution and prompt snapshots (decision 20). Approvals, admission and notify services move to slice 4, beside the bridge they need | Built, local branch `feat/durable-runtime-services` (stacked on 2a) |
| 3. Middleware | `projection.ts` (plus session agent steps and survey-units' `onSessionId`), redaction ahead of the blob codec, the codec (decision 18), checkpointing and the workspace manifest and rebuild (decision 17), OTel spans, cost | Built, local branch `feat/durable-middleware` (stacked on 2b), in five commits 3a–3e |
| 4. Run lifecycle | `retired-versions.ts`, the terminal-state observer, the wake reconciler, the gate-timeout sweep, the retention sweep (decision 19), durable branches in boot recovery and `restartRun`, `admission.ts`'s optional `durable: { dispatch, reconcile }`, #502's run events (it has landed), event-loop yields in bulk-write loops | Built, local branch `feat/durable-run-lifecycle` (stacked on 3): 4a (the bridge), 4b (sweeps and recovery), 4c (events, notify, park checkpoints) |
| 5. Proof | Spike A/B/C/E suites promoted on all three legs, `kill -9` reclaim on SQLite and Postgres, workspace deleted while parked, two-worker PGlite park/wake, the credential canary | Built, local branch `feat/durable-run-lifecycle`: boot wiring behind `durable.enabled`, the workspace-deleted-while-parked e2e, `kill -9` reclaim (SQLite, Postgres), lease and two-worker park/wake (three legs), the credential canary, and the remaining spike scenarios (load, crash mid-session, reorder replay, early decision, reply loop, boot ordering) |

The phase exit gate (every Spike A–E scenario as a real test on SQLite, PGlite and Postgres) is met by #555.

**Slice 2a: the abort signal (2026-12-14).** Slice 2 was split in two: the signal plumbing touches every sandbox adapter and is reviewable on its own. A step's `AbortSignal` now reaches the work:

- `executeAgent` / `executeCommand` take `signal`, and so does each turn of a `withAgentSession` session (per turn, so aborting one turn leaves the shared session usable). Already aborted means nothing runs: no token mint, no provision, `stopReason: "aborted"`.
- Each adapter wires it into its own timeout's kill path (`src/sandbox/abort.ts`): docker and smol kill the `exec` client, kubernetes deletes the turn's pod, the in-process backends abort the agentic-pi session (new `run({ signal })`) and kill a host command's process group. An aborted agent turn returns `stopReason: "aborted"` with no error telemetry; an aborted command exits 130.
- **Known gaps, accepted:** on docker and smol a process the `exec` client started inside the container survives until the container is disposed, as it already does on a timeout. A cancelled run's `sandboxSession` closes, so that is soon; a timed-out turn in a still-open session keeps running in the container until the block ends. A `claude-code` turn does not observe the signal yet. Contract: `spec/09-sandbox.md` → "Stopping a turn early".
- agentic-pi gains `RunOptions.signal` (a feature; it needs a minor release for npm consumers, but the sandbox images vendor it from the workspace).

**Slice 2b: design (2026-12-14), so a new session can resume mid-slice.** Files under `apps/server/src/workflows/durable/`:

- `runtime.ts` — `DurableRuntime` wraps `OpenWorkflowEngine`. `register(def)` registers `def.name@def.version`; each execution builds `createWorkflowContext({ step, services, runId, input })` with a fresh context, where `runId` is the **`workflow_runs` id carried in the engine input** (`{ runId, input: WorkflowInput }`), never OpenWorkflow's own id. `start(name, { runId, vars, optionLayers })` resolves the options once (`resolveWorkflowOptions`, decision 20) and starts with `idempotencyKey = runId`, so one `workflow_runs` row maps to exactly one engine run. Services are built per definition by a factory the caller passes (`(def) => WorkflowServices`).
- `services.ts` — `createWorkflowServices({ def, baseConfig, … })`: the agent port is `executeAgent` / `executeCommand` with `signal` forwarded (2a) and `githubAccess` replaced by `git-access.ts`'s full access; `baseConfig(input)` adds `telemetry.workflowName`. Approvals, admission and notify are slice 4.
- `git-access.ts` — `durableGitAccess(def.policy, runId, vars, profile)`. Derived from the DEFINITION's `policy`, not `gitSandboxAccessForWorkflow` (that one looks the profile up in YAML, which is gone after the cut-over). Same fields: `prePopulateBranch`, `baseBranch`, `headFetchRef` from vars; `shallow` unless `repo-write`; `recreateFromBase` for `per-target-recreate`.
- `sessions.ts` — the `SandboxSessionPort` over `withAgentSession` (the spike-d2 latch: `open` starts the bracket and parks its callback until `close`). Fixes the spike's gaps: per-turn `timeoutSeconds` and `signal` reach the session turn (the orchestrator's `SandboxSession.runAgent` gains `timeoutSeconds`), and the usage row is `<workflow>:<session>:sandbox` with `workflowRunId` set.
- `prompts.ts` — prompt snapshots (decision 20) under `runs/<runId>/prompts/<sha256(logical path)>`: the first read snapshots the current text, later reads (a retried step after a release) get the snapshot. `WorkflowServices` gains an optional async `prompts.load(runId, path)` that `context.ts` prefers over the synchronous `AssetLoader`. **Deviation:** the plan said `<sha256>` of the content; a content key needs a path index to find it again, so the key is the path's hash. Losing the store therefore re-snapshots the current prompt rather than failing; acceptable while runs/ is the store a parked run already cannot live without.
- Skill-bundle keys: `skillBundleKey` maps every non-`[A-Za-z0-9_-]` to `_`, so step names `a:b_c` and `a_b:c` shared a directory. A key whose sanitising changed it now gets a short hash of the raw name; YAML phase names are unchanged.
- Option layers: `start` takes the layers (lowest first). Which config keys feed them (an operator `workflowOptions.<name>` block, the repo layer's bounded subset) is decided with the first Phase 2 port, which is the first thing that declares options.

**Slice 2b: as built.** Everything in the design above landed, with tests in `tests/workflows/durable/runtime.test.ts` (SQLite leg: run identity, frozen options, git access, idempotent start, option refusal, prompt snapshot through `ctx.agent`) and `services.test.ts` (snapshots, git access, the session port's per-turn signal/timeout and usage row, skill-bundle keys). `WorkflowServices.prompts` was added to `lastlight-workflow-engine/durable` (`context.ts` awaits it). Nothing outside tests constructs a runtime.

**Next: slice 3 (middleware).** Start a branch stacked on `feat/durable-runtime-services`. Middlewares register through `WorkflowServices.middleware` (outermost first; `context.ts` puts retry defaults outside them and timeouts inside), so `createWorkflowServices` is where core's chain is assembled. Order the plan calls for: redaction ahead of the blob codec (decision 22); the codec (decision 18) writes `runs/<runId>/steps/<step>/<sha256>` first and memoizes `{ ref, sha256, bytes }`; projection writes `executions` rows (the spike is `spike/prereqs-c:apps/server/src/workflows/durable/projection.ts`); checkpointing and the workspace manifest (decision 17); OTel spans; cost.

**Slice 3a: built (2026-12-14).** `apps/server/src/workflows/durable/middleware.ts`: `redaction()` (output via `redactSecretsDeep`; a thrown error's message and stack copied redacted; cancellations and timeouts pass through as themselves) and `blobCodec(store, runId)` (output written to `runs/<runId>/steps/<encodeURIComponent(step)>/<sha256>` first, `{ $blob: { ref, sha256, bytes } }` memoized; decode on every execution verifies the hash and throws `StepOutputIntegrityError` on a missing or altered blob; values stored as `{ value }` so `undefined` round-trips; a non-ref recorded value passes through). `createWorkflowServices` registers `[redaction(), blobCodec(blobs, runId)]`, or `[redaction()]` with no BlobStore. Tests: `tests/workflows/durable/middleware.test.ts`, plus the runtime test checking a step output lands under `steps/`.

**Slice 3b: built (2026-12-14).** `apps/server/src/workflows/durable/projection.ts`. **Deviation from the plan:** it wraps the AGENT PORT (and each sandbox-session handle), not the step port. The merged durable API has no `StepHooks` (the spike's seam), and the port is the only place that sees the resolved model, the session id as it is assigned (`onSessionId`, so the dashboard opens a running transcript) and the full `ExecutionResult`; it is called only inside a step body, so a replay writes nothing, which is what a step middleware inside the codec would have bought. Per call: mark any unfinished row for the same run + step failed (worker lost mid-step), `recordStart` (`<workflow>:<step>`, model, trigger/owner/repo from the `workflow_runs` row), `recordSessionId`, `recordFinish` (error redacted), `appendPhase`. A retried attempt is a second row. Best-effort; a run without a `workflow_runs` row is not projected. `createWorkflowServices` takes `store: Pick<StateDb, "executions" | "runs">`. Tests: `tests/workflows/durable/projection.test.ts`. Not done here: survey-units' `onSessionId` (it is a Phase 2 port concern, where survey-units becomes a step).

**Slice 3c: the checkpoint format, built (2026-12-14).** Decision 17 split in two: the format is self-contained and provable on real git; the wiring needs the executor's provisioning hook and slice 4's park points. `apps/server/src/workflows/durable/checkpoint.ts`:

- `takeCheckpoint(dir, { id, baseCommit })`: a snapshot commit of the whole working tree (temporary `GIT_INDEX_FILE`: `read-tree HEAD`, `add -A`, `write-tree`, `commit-tree -p HEAD`, fixed plumbing identity) on `refs/lastlight/checkpoint`, bundled as `<ref> ^<base>`; `.lastlight/` read beside it (symlinks skipped, 64 MiB cap). HEAD, index, branch and working tree untouched (tested).
- `restoreCheckpoint(dir, runId, cp)`: fetches the base by sha if a shallow clone does not reach it, fetches the bundle and checks the ref is the recorded snapshot, `checkout -f -B <branch> <head>`, `read-tree -u --reset <snapshot>`, `reset` (edits back uncommitted, deletions kept; staged-ness is not), writes `.lastlight/`, then the manifest.
- Manifest at `.git/lastlight-manifest.json` (`{ runId, baseCommit, checkpoint }`), `workspaceIsCurrent(dir, runId, latest)`.
- Storage: `runs/<runId>/checkpoints/<id>/{bundle, artifacts.json, meta.json}`, meta written last with the bundle's sha256; `loadCheckpoint` fails loudly on a miss or a hash mismatch.
- Tests: `tests/workflows/durable/checkpoint.test.ts` (round trip through a reaped workspace, the manifest, a tampered bundle, a base the branch has moved past).

**Slice 3d: checkpoint wiring, built (2026-12-14).**

- `AgentRunOpts.afterProvision` (engine port, optional, YAML never sets it): the orchestrator's `withSandbox` calls it once the workspace is provisioned and before anything runs; a rejection fails the call as a provision failure does (it rejects; the durable step fails and its retry policy applies), and the sandbox is still disposed. Threaded through `executeAgent`, `executeCommand` and `withAgentSession`.
- `apps/server/src/workflows/durable/workspace.ts` (`runWorkspace`, per run, serialised): `afterProvision` is a no-op on kubernetes or with no `.git`; if `workspaceIsCurrent` it does nothing; with a latest checkpoint it restores (the executor's pre-clone already made the fresh checkout); otherwise it stamps the manifest with HEAD as the base (also how another run's leftover checkout is taken over). `checkpoint(dir?)` snapshots, saves, then writes `runs/<runId>/checkpoints/LATEST` last; a failure is logged, never fatal. **Deviation:** "the run's latest checkpoint" is that blob pointer, not a recorded step output, so a checkpoint needs no step name and the session-end hook needs no kernel change; the cost is that a crash between the save and the step's record leaves a checkpoint newer than the recorded steps, which only matters if the workspace is ALSO lost, and then re-running the unrecorded steps from it is what decision 17 accepts.
- `createWorkflowServices` (with a BlobStore) passes `afterProvision` on every executor call and session open, and checkpoints at the end of each `sandboxSession` (before the handle closes). `restoreCheckpoint` now `git clean -fd -e node_modules` first, for a preserved (not fresh) checkout.
- Tests: `tests/workflows/durable/workspace.test.ts` (hook order and failure through `executeAgent`; a reaped workspace rebuilt with its edits; another run's checkout taken over; kubernetes / no-checkout no-ops). Not covered by a test: the session-end checkpoint through `createWorkflowServices` (FakeSandbox provisions no git checkout); the e2e "delete the workspace while parked" scenario lands with slice 5.
- Park-point checkpoints (`approval`, `sleep`, `admit`) are slice 4: they call `runWorkspace(...).checkpoint()` before parking.

**Slice 3e: spans and cost, built (2026-12-14).** `apps/server/src/workflows/durable/telemetry.ts`. A durable run executes in many passes, possibly in other processes, so it cannot be one in-memory span: `DurableRuntime.start` (given `{ store }`) opens and ends a `lastlight.workflow.run` span and records its ids on the `workflow_runs` row (`setTraceContext`, idempotent across retried dispatches), the same place the YAML engine and the feedback signals use. `stepSpans` (registered outermost by `createWorkflowServices` when it has a store) opens a `lastlight.workflow.phase` span inside each executed step body, parented on that recorded span as a remote context (`telemetry/feedback.ts`'s `parentContext`, now exported), and runs the body in its context, so the executor's `lastlight.agent.execute` tree nests under the step. Cost: the projection emits the YAML engine's per-phase metric (`recordExecutionMetrics("phase", …)`, same attribute keys plus `workflow.engine: durable`); the run's total stays the SUM over its `executions` rows; the run-end metric belongs to slice 4's run lifecycle. Test: `tests/workflows/durable/telemetry.test.ts` (real in-memory exporter and async-hooks context manager).

**Slice 4 is sub-sliced:** 4a the bridge core; 4b the sweeps and recovery (reconciler, gate-timeout, retention, boot recovery and `restartRun` branches, retired versions); 4c run events, notify, park-point checkpoints.

**Slice 4a: the bridge, built (2026-12-14).** `apps/server/src/workflows/durable/bridge.ts` (`DurableBridge`), over the store ops PR 1 already shipped (`requeueForAdmit`, `setDurableRunId`, `resolveGateAndRequeue`, `resolveReplyGateAndRequeue`, `clearWake`, `listRunningWithWake`):

- `enqueue`: `createRun` `queued`, `engine: "durable"`, options resolved and validated (a bad option never takes a slot), `context.durable = { vars, options }`.
- `dispatch(run)` (admission's new `durable: { engine, dispatch }` dep in `admission.ts`; an engine row with no matching branch is logged and left, never YAML-resumed): no `durableRunId` → `runtime.start` (idempotency key = row id) + `setDurableRunId(id, engineRunId, engineVersion())`; otherwise deliver the owed wake (signal idempotency key `wr:<id>:<signal>`; cleared only once a waiter took it).
- `services()` → `approvals` (`request`: idempotent per pending gate, `pauseForApproval` with the `waiting_approval` marker, then `post` the message; `decision`: the latest resolved row for the gate, clearing its wake) and `admission` (`park` = `requeueForAdmit` with the admit wake in the same statement, a new store option; `granted` = the row is running and still owes that wake, which it clears).
- `decide(approvalId, approved, responder, reason?)` / `reply(approvalId, text, responder)`: `resolveGateAndRequeue` / `resolveReplyGateAndRequeue` with the decision as the wake payload; then `kick` (admission's `admitNext`).
- The row follows the engine: `DurableRuntime`'s new `onExecutionEnd` fires (deferred a turn) after every execution; the bridge re-reads the engine snapshot a few times (0–1.5 s) and finishes the row on `completed` (succeeded, or failed with the outcome's summary when `success: false`) / `failed` / `cancelled`, emitting the run-end metric. Parked or retrying → nothing. **Deviation:** no classification of OpenWorkflow's internal errors (`SleepSignalError` is a park, `StepError` may be a retry); the snapshot is the authority, and 4b's reconciler is the backstop for a missed settle.
- Cancel: a terminal observer cancels the engine run when a durable row goes `cancelled`.
- Ownership: `KNOWN_RUN_ENGINES` is now a view over `registerRunEngine(engine)` (+ `resetRunEnginesForTest`). **Only the cut-over calls `registerRunEngine("durable")`, together with admission's durable branch and 4b's boot-recovery branch** — a build that owns durable rows without them would YAML-resume them. `engineVersion()` (`engine/version.ts`) reads openworkflow's version off disk (its exports map hides `package.json`).
- Tests: `tests/workflows/durable/bridge.test.ts` (real admission controller + store + engine: queue → admit → gate park → approve → capacity park → succeed; rejection → failed with the workflow's summary; invalid options refused before a row exists; cancel reaches the engine) and a store-suite case for the admit wake (both dialects).

**Slice 4b: sweeps and recovery, built (2026-12-14).** On the same branch:

- `DurableBridge.sweep({ gateTimeoutHours, retentionDays })`, for admission's new optional `durable.sweep` (run before each sweep's admit pass): first the retired-version sweep, then for every RUNNING durable row the reconciler (no `durableRunId` → `dispatch` again, idempotent on the row id; engine run terminal → finish the row; a wake owed and the engine run parked → re-send), then the gate timeout, then retention at most hourly. Bulk loops yield to the event loop per row.
- Gate timeout: new `durable.gateTimeoutHours` (default `null` = never, like YAML gates; `blob-config.ts`, `config/default.yaml`, spec 02). An overdue pending gate of a paused durable run is rejected through `decide` (responder `lastlight`, reason "approval timed out after Nh"), so the workflow sees `approved: false`. OpenWorkflow's own wait stays at the kernel's one-year backstop.
- Check-before-park fix (amended into 4a): `approvals.decision` returns a decision only once the row is `running`, so a decided run that is still queued parks and waits for its slot.
- Retention (decision 19): `bridge.retention(days)` over the new store ops `listPurgeable(engine, before, limit)` / `markDurablePurged(id)` (both dialects); per run: `engine.purge(engineRunId)` (new adapter method: deletes the run's `ow_workflow_signals`, `ow_step_attempts` and `ow_workflow_runs` rows; refuses a non-terminal run), `RunBlobs.deleteAll()`, then clear `durable_run_id` last so a failure retries next pass. The `workflow_runs` row, approvals and `executions` stay. `purge` is tested on SQLite, PGlite and real Postgres.
- `retired-versions.ts` `sweepRetiredVersions(db, runtime)`: every non-terminal engine run (new adapter `activeRuns()`) whose `(name, version)` is not registered (new `runtime.definitions()`) → reject its pending gates, fail the row ("workflow version retired: name@v"), cancel the engine run. **The cut-over must also call it at boot before `startWorker()`**; the sweep repeats it. The notice to the run's surface is 4c.
- Boot recovery (`resume.ts`): a running durable row is left to the reconciler (the engine re-claims it once the lease lapses), never YAML-resumed; queued durable rows get the normal clock refresh; `resumeSimpleRun` and the gate-stranded repair refuse any `engine != null` row even when owned. **Decision: no durable Retry in Phase 1** — `retryWorkflow` (`server.ts`) refuses an engine row, since the row id is the engine idempotency key and a restart would re-find the ended run. Revisit with a fresh-run-per-attempt key when the first built-in moves.
- Tests: `bridge.test.ts` (12: + reconciler ×3, gate timeout, retention, purge refusal, retired version, decision-on-queued), `resume-orphans.test.ts` (owned durable rows), `engine.test.ts` (purge on every leg), store suite (`listPurgeable`/`markDurablePurged`, both dialects), `blob-config.test.ts`.

**Slice 4c: run events, notify, park-point checkpoints, built (2026-12-14).** On the same branch:

- Run events (#502): **no durable code needed.** `installWebhookObservers` hangs off the store's start / approval / terminal observers, and the durable bridge moves the row with `admitRun` (first admission only reports `run.started`), `pauseForApproval` (`run.approval_requested` on an approve gate) and `finishRun` (`run.finished`). Pinned by a bridge test (a gate plus a capacity park still emits exactly started → approval_requested → finished).
- Notify: `durable/notify.ts` `durableRunPoster(transportDeps)` resolves a run's plain poster from its ROW (`transportFor` on the resume rules: the issue/PR thread, or `context.channelId`/`threadId` for Slack); no surface → logged and dropped. `DurableBridge.post` is now a `RunPoster`: the gate's "review & decide" message (posted only when the request created the gate, so a replayed request never re-posts) and the retired-version notice (with a dashboard link when `publicUrl` is set; `bridge` takes `publicUrl`).
- Park-point checkpoints: `workspace.ts` `parkCheckpoints(ws)` middleware checkpoints before `waitForSignal` / `sleep` when `ws.dirty()` (set by `afterProvision`, cleared by a successful checkpoint). A replay never provisions, so a re-executed park never checkpoints again; registered in `services.ts` after the step spans, only when a BlobStore is configured. **Deviation:** a park is a checkpoint *only if the workspace was used since the last one*, rather than unconditionally.

**Slice 5: the proof, built (2026-12-14).** Local branch `feat/durable-run-lifecycle` (same branch as slice 4). **Decision (user, 2026-12-14): option A** — the boot wiring lands in PR 3, dormant behind a flag.

- `durable.enabled` (default `false`; `blob-config.ts`, `config/default.yaml`, spec 02). `durable/boot.ts` `bootDurable(...)` builds the engine, runtime (definitions from `startServer({ durableWorkflows })`; Phase 1 ships none), bridge (`durableRunPoster`, `publicUrl`) and returns admission's `durable` dep (`dispatch` + `sweep` over `gateTimeoutHours`/`retentionDays`), a `DurableResponder`, `handles(name)`/`enqueue`, `start()` (retired-version sweep, then `startWorker()`) and `stop()` (engine stop, settle, `unregisterRunEngine`, new store export).
- `server.ts`: boots it before the admission controller; `dispatchWorkflow` queues a registered durable workflow (after the managed-repo guard and the admin kill switch; vars carry `owner`, bare `repo` and a per-run `taskId`, also stored on the row) and returns `{ queued: true }`; `durable.start()` after boot recovery and before `admission.start()`; `durable.stop()` on close. The PR gate and the repo config layer are **not** applied to durable dispatches yet (Phase 2, with the first built-in).
- Approval responders route a gate on a durable run to `DurableResponder.decide`/`reply`: the GitHub/Slack dispatcher (`approval-response` for approve AND reject, `explore-reply` for a reply gate) and the dashboard's `POST /approvals/:id/respond` (`resume: "queued"`). The dashboard's retry route refuses an engine row (409), as `retryWorkflow` already did. Cancel needed nothing: `cancelRun` fires the bridge's observer.
- Park checkpoints, fix found by the e2e: the row flips `paused` in the gate's REQUEST step, before the park, so `parkCheckpoints` now also checkpoints at the start of any `kind: "gate"` step body (first execution only). A run is never seen parked ahead of its checkpoint.
- **The e2e** (`tests/e2e/durable.e2e.test.ts`, history `histories/durable.json`): `POST /api/run` → queued → admitted → a scripted `plan` turn writes `plan.md` (uncommitted) in a real pre-cloned checkout → gate (comment on the issue carrying the approval id; a checkpoint in the BlobStore) → **server restart + the workspace deleted** → approve via the admin API (`resume: "queued"`) → re-admitted, decision delivered → the `build` turn's fresh clone is rebuilt from the checkpoint and its script asserts `plan.md` is there as an uncommitted edit (`?? plan.md`) → `succeeded`. Stable across repeated runs; all five e2e scenarios pass.
- Every durable test now runs on SQLite, PGlite and real Postgres: `bridge.test.ts` is parameterised over `LEGS` (201 durable tests green on all three with `PG_INTEGRATION=1`).

- **`kill -9` reclaim** (`tests/workflows/durable/crash.test.ts`, fixtures `crash-workflow.ts` + `crash-child.ts`, ported from Spike C): a child process under tsx runs a three-step workflow and hangs in step `b`; the parent SIGKILLs it, starts its own worker on the same database, and the run is reclaimed after the lease: `a` not re-run, `b` re-run, the dead worker's `b` row closed as failed, one successful row per step, no open rows. SQLite (a file) and a fresh database on real Postgres (`PG_INTEGRATION=1`).
- **Lease and two workers** (`engine.test.ts`, all three legs): a live worker's step running 2.5× the lease is not reclaimed by a second worker polling throughout (one execution); a run parked by worker A is woken and finished by worker B, with A's step replayed from its record.
- **The credential canary** (`canary.test.ts`): an ungated and a `sandboxGateway` agent step through the real executor (docker backend, FakeSandbox), each model echoing the credential it was handed. The gated turn's `credentialEnv` is the placeholder; neither key is in any sandbox env, a blob, an `ow_*` row, the engine snapshot, the `workflow_runs`/`executions` rows or a span; the ungated echo arrives `[REDACTED]`.
- A parked durable run holds its trigger's PR run lock (`activeForTrigger`) and releases it on finish (`bridge.test.ts`).

**Spike coverage, completed in #555 (2026-12-14, the user asked for it in the same PR).** An audit mapped every Spike A–E scenario onto the merged code; the ones not yet covered were added, so every scenario that maps onto merged code is now a real test:
- Spike A **load** (`load.test.ts`, three legs): eight runs on one worker (concurrency 4, 800 ms lease) beside a flood of Last Light writes; no write fails, no engine error, every step once.
- D2 **crash mid-session** (`crash.test.ts`, SQLite + Postgres): a child killed while one of two parallel turns in a `sandboxSession` is running; the reclaiming worker provisions one sandbox and runs only the unfinished turn.
- E **steps inserted or reordered without a version bump** replay by name (a `durableStepConformance` case: memory, SQLite, PGlite, Postgres).
- B **a decision landing before the run parks** is honoured, with and without a free slot; the **reply-gate loop** through the gate the dispatcher looks up; **a late approve after cancel** is refused (`bridge.test.ts`).
- E **boot ordering** (`bridge.test.ts`): `bootDurable.start()` fails a retired-version run before the worker starts, a late approve is refused, a new run lands on v2.
- C `projection.test.ts` on all three legs, plus the admin `/workflow-runs/:id/executions` route for a durable run.
- D2 the per-deployment `services.retry` cap (`kernel.test.ts`).

**Behaviour fix found by the late-approve test:** cancelling a parked durable run left its gate `pending`, so an approve recorded a decision nothing would read. The bridge's terminal observer now closes a finished durable run's pending gates (rejected by `lastlight`, response `run <status>`); a late approve gets `ApprovalNotPendingError`, which every responder already reports as "already resolved". (A YAML cancel still leaves the gate pending; not changed here.)

**PR 3 is open as #555** (slices 2a–5 plus the spike coverage, one PR, branch `feat/durable-run-lifecycle`). It meets the phase exit gate. Next: review and merge it. Owed alongside: agentic-pi release notes for the `signal` option. Phase 2 then brings the first built-in on the durable engine: the PR gate and repo layer for durable dispatch, durable Retry with a per-attempt key.

**Picking up the next slice (handoff).**

- The slices are stacked local branches in `.claude/worktrees/durable-runtime-2`: `feat/durable-abort-signal` (2a) ← `feat/durable-runtime-services` (2b) ← `feat/durable-middleware` (3a onward). Not pushed; continue on the top branch, and fold fixes into the slice they belong to with a `fixup!` commit plus `GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash --update-refs main`. Background for 2b (now built): Read `engine/openworkflow-engine.ts` first: `OpenWorkflowEngine.register(name, version, fn)` takes `(step: DurableStep, run: { id, input }) => Promise<Json>`, so slice 2's runtime wraps it, building the `WorkflowContext` from `step` with `createWorkflowContext` (`packages/workflow-engine/src/durable/context.ts`) and the `WorkflowServices` core supplies.
- Reference code from the spikes (throwaway, read only, never merge): `spike/prereqs-d2` has the most complete `runtime.ts` and `sessions.ts`; `spike/prereqs-be` has `bridge.ts` (admission and approvals) and `retired-versions.ts`; `spike/prereqs-c` has `projection.ts`, `git-access.ts` and the `kill -9` fixtures. `git show <branch>:apps/server/src/workflows/durable/<file>`. Their API predates #549, so port the behaviour, not the code.
- Tests: `tests/workflows/durable/support/legs.ts` hands out a migrated `StateDb` per leg (`LEGS`); `support/ow-driver.ts` drives an engine by `tick()` until a run settles. Real time, so a case that sleeps 1 s costs 1 s.
- The Postgres leg runs with `PG_INTEGRATION=1 PG_TEST_URL=…`. Locally, start a throwaway server rather than reusing one: `docker run -d --rm --name ll-durable-pg-test -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55439:5432 postgres:16`, then `PG_TEST_URL=postgres://postgres:postgres@127.0.0.1:55439/postgres`. Always run it: PGlite shares the process clock and hid the parked-status bug.
- OpenWorkflow facts that shaped slice 1 (0.12.0): step functions take no arguments; a throw outside a step uses the workflow retry policy (set to one attempt); `worker.tick()` claims and runs in the background, so poll the run row; `Worker.stop()` waits for in-flight runs with no timeout, so a long agent step holds a shutdown until it ends or is cancelled (graceful drain on redeploy is slice 4's concern).



- `engine/`: the only place that imports `openworkflow*` (decision 16), enforced in `scripts/lint-import-boundaries.mjs`. It contains the OpenWorkflow adapter for `DurableStep` and `DurableEngine`, on `openworkflow-drizzle` over `StateDb`'s client.
- Middleware:
  - `projection.ts`, also wired into session agent steps and survey-units' `onSessionId`;
  - the blob codec (decision 18);
  - checkpointing plus the workspace manifest and rebuild (decision 17);
  - OTel spans;
  - cost;
  - redaction, ahead of the codec (decision 22): step outputs and errors pass through `secret-redaction.ts` before they're written.
- OpenWorkflow's `console.error` worker-loop logging is wrapped (or replaced by an upstream logger option), so it goes through the redacting logger.
- `git-access.ts` goes through `gitSandboxAccessForWorkflow`.
- `sessions.ts`: the `_sandbox` usage row carries the `workflow_runs` id, a per-turn timeout is added, and the skill-key collision (`:` → `_`) is fixed.
- Run lifecycle:
  - `retired-versions.ts` (workflow versions and incompatible engine versions);
  - the terminal-state observer (cancels the OpenWorkflow run and sets the cancel flag);
  - the heartbeat cancel watcher;
  - the wake reconciler;
  - the Last Light gate-timeout sweep through the decision path, with OpenWorkflow's `waitForSignal` timeout set far beyond it;
  - the retention sweep (decision 19);
  - durable branches for boot recovery and `restartRun`.
- `admission.ts` takes an optional `durable: { dispatch, reconcile }`.
- Run events: emit #502's start, approval and finish events if it has landed.
- Dispatch-time option resolution and prompt snapshots (decision 20).
- Every bulk-write loop yields to the event loop (design rule 3).
- Tests:
  - the Spike A/B/C/E suites promoted to real tests on all three dialects;
  - `kill -9` reclaim on SQLite **and** Postgres;
  - the workspace-deleted-while-parked scenario;
  - a two-worker PGlite scenario where park and wake land on different workers;
  - a credential canary: with a known fake key configured, an ungated and a `sandboxGateway` agent step each run, and the key's value appears nowhere in the BlobStore, the `ow_*` rows, the run input, spans or logs. The gated turn receives only the placeholder.

## PR 4: graph integration

- `openworkflow-graph` 0.2.0 as an exact-pinned devDependency.
- `apps/server/scripts/extract-workflow-graphs.ts` writes `workflow-graphs.json` into the build output, with no ts-morph in the server process. The committed `workflow-graphs/<name>@<version>.json` files are checked for drift.
- CI gates:
  - zero opaque nodes and zero opaque names;
  - every step name recorded in the e2e histories matches a node;
  - the quiet compatibility gate (decision 21), with a Mermaid PR comment only on warn or fail;
  - the edge-coverage report (decision 23).
- Decide the `ctx.approval` recording: one recorded step, so the host stops dropping `:request`.

## PR 5: dashboard and evals

- The executions route adds `transcriptPath` and `model`, for YAML runs too.
- Legacy `PhaseRef` `_` labels map to `:` names in one module.
- The evals' `bucketSessionsByPhase` is ported off its callbacks.
- A run-graph view on `openworkflow-graph/react` (`<WorkflowGraph>`: ELK layout plus the `/live` overlay from the run's step attempts), already built and published in 0.1.x.
- Notify, approval, plain and skipped steps come from the graph and the step history.
- The run's resolved options are shown.
- An agreed look for an orphaned row before reclaim.
- Step outputs are read through the BlobStore.

## PR 6: crons as data (decision 13)

The nine `cron-*.yaml` move to `crons/` under the small standalone schema (`name`, `schedule`, `workflow`, `context`/`discover`, `condition`). The loader is ready but unused until the cut-over. It honours #512's live autonomy setting.

## PR 7: the parity-ledger check

The CI check described in the [landing strategy](README.md#principles), plus an empty [`parity-ledger.md`](parity-ledger.md). It's active from the first merged port.
