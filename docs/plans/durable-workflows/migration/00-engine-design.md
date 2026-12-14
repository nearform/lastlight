# Engine design decisions 16–24 (2026-12-12)

These decisions came out of a design grill focused on the durable engine being scalable, maintainable and, later, configurable and adaptable. They extend [`../09-decisions.md`](../09-decisions.md) (decisions 1–15 and the 2026-12-11 amendments) and bind every PR in this plan. They are recorded in `09-decisions.md` as the 2026-12-13 amendments; this page keeps the full text and wins where the two differ.

## 16. An enforced engine boundary

Workflow code and `ctx` reach the engine only through the `DurableStep` port (`run`, `waitForSignal`, `sleep`). Run-level operations (create with an idempotency key, cancel, signal, list by version) go through a second port owned by core, `DurableEngine`. Only `apps/server/src/workflows/durable/engine/` may import `openworkflow` or `openworkflow-drizzle`, plus the state schema files, which declare the `ow_*` tables through `openworkflow-drizzle` (found in Phase 1 PR 1). `scripts/lint-import-boundaries.mjs` enforces this (`openworkflow-contained`).

A conformance suite runs against both ports, on two implementations: the OpenWorkflow adapter, and an **in-memory engine**. The in-memory engine also powers workflow unit tests (decision 23).

**Why:** OpenWorkflow is pre-1.0 with one main maintainer. Behind two narrow ports, a different engine (DBOS, Temporal, a hosted OpenWorkflow) means writing one adapter, not rewriting fifteen workflows.

## 17. The workspace is a local-fs cache; run state lives in a `BlobStore`

**The workspace.** Sandboxes and agentic-pi always see a plain local directory: a git checkout populated in advance. By design there's no `npm install` or test suite in it, because those are CPU-expensive. What backs it (host disk, a k8s PVC, a network volume) is a deployment choice the code never sees. The workspace is a **cache**: it speeds a run up, but nothing correct depends on it surviving.

Each run's workspace has a manifest: run id, base commit, and the id of the last checkpoint it reflects. Before any step that uses the workspace, `ctx` compares the manifest with the run's latest checkpoint:

- **match:** use the workspace as is. This is the fast path and the normal single-host case.
- **missing or stale:** rebuild it. Fresh clone or pre-populate (the existing `prePopulateBranch` / `headFetchRef` path), apply the checkpoint, restore `.lastlight/`, then write the manifest.

Park-point checkpoints are **in #435**: they're how a parked run survives losing its workspace. What amendment 11 moves to the next release is per-step snapshots and `forkRun`, which reuse this format at more points. A checkpoint is a `git bundle` against the base commit of a **snapshot commit of the whole working tree**: tracked edits, staged or not, plus untracked non-ignored files. It's built with a temporary index (`GIT_INDEX_FILE`, `git add -A`, `write-tree`, `commit-tree`) and kept on a checkpoint ref, so it never touches HEAD, the real index or the branch. `.lastlight/` is stored beside it. A bundle alone records only committed refs, and agent phases leave uncommitted edits in the checkout, so bundling HEAD would restore the base content. Restoring checks the snapshot's tree out into the working tree, then resets the index to the branch tip, so the edits come back uncommitted, as they were. Checkpoints are taken at park points (`approval`, `sleep`, `admit`) and at the end of each `sandboxSession`. A crash between checkpoints re-runs only the unfinished steps from the last checkpoint, which replay forces anyway.

**Run state** sits behind a `BlobStore` port: streaming put/get, list by prefix, delete. It has a local-fs adapter (the default) and an S3-compatible adapter (S3, R2, MinIO, GCS interop). `ArtifactBackend` (`apps/server/src/sandbox/artifact-store.ts`) is rebased onto it. It has two namespaces with opposite failure rules:

| Namespace | Holds | Rule on a miss |
|---|---|---|
| `runs/<runId>/…` | step outputs, checkpoints, prompt snapshots, `.lastlight/` artifacts | must exist; a miss fails the step loudly |
| `cache/<kind>/<hash>` | survey reply cache | may be evicted; a miss is normal and only makes the run slower |

An e2e scenario deletes the workspace while the run is parked and must still produce the right PR.

**Why:** a parked run can resume after a crash, after its workspace is reaped (`sandbox/reap.ts`), after a redeploy, or later on another replica. Single-replica is fine for #435, but scale-out must be a configuration change, not a redesign.

## 18. Every step output goes into the BlobStore

A codec on the `DurableStep` adapter serializes every step's return value and writes it to `runs/<runId>/steps/<stepName>/<sha256>` **first**. OpenWorkflow then memoizes only `{ ref, sha256, bytes }`. A crash between the two leaves an orphan blob, which GC removes, never a dangling reference. Workflow code never sees the difference.

- Step errors stay inline in OpenWorkflow's own field. They're small and useful in SQL.
- On resume, a run's outputs are prefetched in parallel, with a local read-through cache on the worker.
- Hashes are verified on replay. A mismatch or a missing blob is a loud failure.
- The dashboard and CLI read outputs through the store.

**Why:** one path with no size threshold, a database that stays small whatever agents return, and one prefix per run that holds everything about that run. That suits `forkRun` and the evals later.

## 19. Retention

A sweep deletes the `ow_*` history and the `runs/<runId>/` prefix of runs that have been terminal for longer than `durable.retentionDays`. That setting is **configurable, with a default of 90 days**. `workflow_runs` and `executions` (dashboard, cost, evals) are kept, as today.

## 20. Options are declared and frozen

`defineWorkflow({ name, version, options: zodSchema, run })`. The schema holds every setting the workflow honours: models per step role, caps, gates on or off, prompt ids, feature flags such as `analysis`. Each has a default.

- **Resolved once, at dispatch:** schema defaults ← `config/default.yaml` ← the overlay ← repo `.lastlight/` (within the `repo-config-schema` `allowKeys` bounds). The result is validated, stored in the run input, and read as `ctx.options`.
- **No live config reads in workflow code.** A boundary rule bans `getRuntimeConfig` under `workflows/durable/workflows/`. Config changes apply to new runs only.
- **Prompts:** each prompt's content is snapshotted into `runs/<runId>/prompts/<sha256>` the first time a run uses it. A resumed run uses the text it started with, so a release that edits prompts never breaks parked runs. Snapshots are run state, not cache: replay depends on them, so a missing one fails loudly instead of falling back to the current prompt. The retention sweep (decision 19) removes them with the run.
- The dashboard shows each run's resolved options. An eval arm is an options override.

**Why:** a run parked for days must not resume under different config from the steps it already recorded. This is also the hook for later adaptability. Overlay TS workflows (decision 9) get a typed surface to expose, the plan interpreter (decision 2) is a workflow whose options include a plan, and `forkRun(…, overrides)` becomes "the same run, with options overridden from step N".

## 21. The graph is the compatibility contract, with a quiet gate

Each workflow's extracted graph is committed as `workflow-graphs/<name>@<version>.json`. It's generated, and CI checks it for drift. CI compares the new graph with the committed one for the same version.

**Never triggers the gate:** changes inside a step body (prompt fixes, parse fixes, command changes, handler bug fixes); adding a step, or changing edges, conditions or order, after every park point; changing options or defaults; helper changes that leave the step names they produce unchanged.

**Can trigger it:** removing, renaming or changing the kind of a step, or changing a step-name pattern. Even then:

- it **fails** only if the step can run before a park point. A run survives a deploy only while parked, so a renamed step after every park point is simply new to the resumed run. Workflows with no park point (triage, the comment workflows, pr-review today) never need a version bump for a rename.
- **adding** a step, or changing edges, conditions or order, before a park point **warns**. The same goes for control flow: a parked run resumed under a changed condition can take a new path, running steps its history lacks or skipping ones it expected. OpenWorkflow replays from the top and memoizes by step name, so the new step has no recorded result and runs when a parked run resumes: a build parked at `post_architect` would run it after approval. That is safe only if the step is idempotent (design rule 4) and makes sense mid-run; the warning names the step and the park points it precedes, and a `version` bump keeps parked runs on the old flow.
- a run caught mid-flight by a deploy is reclaimed, and re-running one renamed step is safe under design rule 4 (idempotent side-effect steps). That case only **warns**.
- **Escape hatch:** a `renamedFrom: "old:name"` step option makes `ctx` look up recorded history under the old name, so a rename needs no version bump. This depends on reading OpenWorkflow 0.12's step history from the adapter without executing a step. **Verified 2026-12-13 (Phase 1 PR 2): it can.** The workflow function receives `run.id` (`WorkflowFunctionParams.run`), and the backend the adapter already holds exposes `listStepAttempts({ workflowRunId })`, so the adapter looks up a completed attempt under the old name and returns its output without recording anything under the new one. `renamedFrom` is on the `DurableStep` port, implemented by the in-memory engine and covered by the conformance suite; the OpenWorkflow adapter implements it in PR 3 (load the run's attempts once per execution).
- **The failure names the fix**, for example: "`build`: step `architect` removed but reachable before gate `post_architect`. Add `renamedFrom` or bump `version`."

A before/after Mermaid diagram is posted as a PR comment **only on a warn or a fail**. Otherwise the check summary carries one "flow changed" line, and there's no comment.

A bump writes a new graph file. The old one records which runs the retired-version sweep will fail, and release notes state how many parked runs that is on each host.

This needs a `diff` function in `openworkflow-graph` (0.2.0). **Built 2026-12-14** (`diffWorkflows`, plus `renamedFrom` and `@openworkflow-inline` tags); the gate is `graphs:check` in core. The report goes to the CI job summary rather than a PR comment. See [phase-2-ports.md](phase-2-ports.md), slice 2.

## 22. A closed kernel, libraries and middleware

**The kernel is closed:** `step`, `agent`, `bash`, `approval`, `notify`, `sleep`, `admit`, `parallel`, `sandboxSession`. Only these touch durability, hooks, the codec or checkpoints. Adding a kernel method needs a decision recorded in `09-decisions.md`, the same bar as a schema change.

**Everything else is a library function** composing kernel calls: `reviewLoop`, `iterate`, `postReview(plan, publish, ledger)`, a GitHub comment helper, and so on. They live in `workflows/durable/lib/` and are unit-tested against the in-memory engine. The graph sees through them, because it follows helpers.

**Cross-cutting concerns are a step middleware chain** on the kernel: executions projection, OTel spans, the blob codec, checkpointing, cost accounting, retries and timeouts. Each is registered once and tested once. A new concern (budget limits, a redaction filter) is one new middleware, and no kernel method changes.

**Usage limits inside `ctx.agent`** (from #497's Claude Code runtime). A model provider's usage limit is backpressure, not failure. `ctx.agent` treats `stopReason: "usage_limit"` as a returned value, never a thrown error (design rule 2). It then parks through `ctx.admit` with `not_before` set to the reset time (at least 5 minutes, at most 7 days, or 1 hour when unknown), and on re-admission runs a resume attempt under a new step name, `<name>:resume:N`. All of this lives inside `ctx.agent`, so workflow code never sees it. The graph records the `:resume:N` pattern, and per-runtime prompt facts (`promptContextFor(model)`) are applied when `ctx.agent` renders the prompt.

**Model credentials stay per turn, inside `ctx.agent`** (from #540 and #541). `ctx.agent` reaches the sandbox only through the existing executor, which resolves each agent turn's credential (`resolveModelCredentials`) and hands it to that one process as `credentialEnv`, or a placeholder for a `sandboxGateway` provider. The durable layer never resolves, holds or passes a provider key. The engine adds places a key could leak that the YAML engine doesn't have, and none of them may ever hold a credential value:

- step outputs and the step errors OpenWorkflow keeps inline (decision 18);
- the run input and frozen options (decision 20), which name models and providers, never keys;
- prompt snapshots in `runs/<runId>/prompts/`;
- spans and log lines from the middleware chain.

So the redaction filter isn't optional. It's a middleware registered ahead of the codec, passing every step output and error through `secret-redaction.ts` before anything is written. OpenWorkflow's own `console.error` worker-loop logging bypasses the redacting log stream (`03-runtime-port.md`), so it must be wrapped, or replaced through an upstream logger option, before the cut-over. Fan-out lanes inside `sandboxSession` resolve their credential per turn, as `fanout.ts` does today.

There are no plugin step kinds in #435. Decision 2's plan interpreter later maps plan step kinds onto the same kernel, which is why the kernel has to stay small.

Observability falls out of the chain: every run and step gets an OTel span, and every log line carries `runId` and the step name.

## 23. Testing

1. **Workflow unit tests are the main layer.** They run on the in-memory engine, with `ctx.agent` / `ctx.bash` stubbed at the kernel level by step name, for example `agent("architect") → "STATUS: BLOCKED …"`. There's no sandbox, git or database, so each test takes milliseconds. Helpers: `t.restart()`, `t.approve(gate)`. They cover branching logic and parse functions.
2. **The e2e harness covers the must-pass list only:** the real path from webhook to FakeGitHub.
3. **A replay test runs over recorded histories** for every workflow (decision 5).
4. **Graph-edge coverage is reported in CI.** Visited steps are mapped onto graph edges with `openworkflow-graph/match`, and each workflow lists its uncovered edges. It starts as a report and becomes a gate for new ports later, once we've seen the numbers.

## 24. Abort, cancel, timeouts and engine upgrades

**Abort.** Every kernel step receives an `AbortSignal`: `ctx.agent` passes it to the agent session, `ctx.bash` kills the process group, and `sandboxSession` tears the sandbox down. A lint rule flags long-running step functions that ignore the signal.

**Cancel** is a database flag. The terminal observer sets it, and the worker running that run notices it on its heartbeat and aborts the step. The step ends `cancelled`, not `failed`, so it isn't retried, and the run ends `cancelled`. Graceful cancel (#437) plugs in here later: wrap up, then abort after a grace period.

**Timeouts** are set per step kind. The defaults come from the YAML engine's current phase timeouts. They can be overridden through options or per call, and a timeout aborts the same signal before the normal retry policy applies. The per-turn timeout inside `sandboxSession` (the D2 gap) uses the same mechanism.

**Engine upgrades.** An `openworkflow` or `openworkflow-drizzle` bump is always its own PR, never mixed with workflow changes. That PR must pass:

- the decision 16 conformance suite;
- a replay over **recorded `ow_*` history fixtures captured on the previous version** (parked build and pr-review runs, refreshed with each upgrade);
- the `ow_*` migration diff on both dialects.

Each run records `workflow_runs.engine_version` (for example `openworkflow@0.12.0`). If an upgrade is incompatible, the retired-version sweep also fails runs parked under that engine version, with a re-run link. Dependabot and Renovate are off for these two packages.
