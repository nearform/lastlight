# lastlight-workflow-engine

The published **`lastlight-workflow-engine`** package — the runtime-agnostic core
of Last Light's workflow execution. It knows how to schedule and run a DAG of
phases; it knows *nothing* about GitHub, sandboxes, Docker, or the database.
Those live behind **ports** the server implements.

**Dependency invariant:** this is the base of the workspace graph. It depends only
on `zod` — **no edge back to `lastlight-shared` or `lastlight-core`** (enforced by
`scripts/lint-import-boundaries.mjs`, run from this package's `typecheck`).
That script replaced dependency-cruiser when the workspace moved to TypeScript 7
— dep-cruiser refuses to parse TS ≥ 7 and *exits 0 anyway*, so the old gate went
green while seeing nothing. Everything else
depends on it.

## Seams (`src/`)

```
core/
  scheduler.ts       The one scheduler — every workflow is a DAG. Drives phase
                     order, readiness, and loop iteration. Runs ONE ready node
                     at a time, in declaration order; concurrency across nodes
                     is parked (see the deterministic-pr-levers plan, §WP5).
  dag.ts             DAG construction + topological readiness. `getReadyNodes`
                     and `topoSort` are concurrency-correct and return every
                     ready node — the scheduler is what takes `ready[0]`.
  phase-executor.ts  Executes a single phase against the injected ports. Owns
                     the generic kinds (context / agent / bash / script / the
                     two loop shapes) and dispatches anything else through
                     `EnginePorts.handlers` — the seam an app registers
                     `post-review`, `fanout` and `survey-units` on (the schema
                     validates their shape only), so the engine core needs no
                     knowledge of GitHub or sandboxes to support them.
  phase-ref.ts       THE authority for generated ledger labels — loop iterations
                     (`_fix_`/`_recheck_`/`_iter_`) and fan-out branches
                     (`_branch_<name>`, `_retry`, `_check`) — and for parsing
                     them back. Anything that formats such a label by hand will
                     drift from `parse()`.
  loop-eval.ts       Loop condition evaluation (max_cycles, on_request_changes, …).
  dynamic-branches.ts  A `type: fanout` whose branch list is a run-time manifest
                     (`branches_from: { file, max }` + a `branch:` template).
                     Pure: `parseBranchManifest` validates the JSON (`{ items }`,
                     scalar values, strings restricted to `[A-Za-z0-9._/-]`
                     because they render into `until_bash`), and
                     `resolveDynamicBranches` renders `branch:` once per item
                     with `{{item.*}}` in scope, re-checks each name against
                     `branchNameError`, and truncates to `max`. The app
                     handler does the file read; evals and tests call it directly.
  fanout-branch.ts   The fan-out branch vocabulary (`FanoutBranch`, the
                     `branch:` template, `branches_from:`, `branchNameError`),
                     shared by schema.ts and dynamic-branches.ts.
  intents.ts         `RESERVED_CONTROL_INTENTS` + `intentToken()` — the intent
                     vocabulary the classifier, chat prompt and catalog check use.
  outcome.ts         `isTerminated` / `isSoftOutcome` — the outcome classifiers the
                     durable context, `iterate` and phase-executor.ts share.
  templates.ts       The `{{…}}` template engine used for prompts/models/variants.
                     `lookupContextKey` is the one dotted-path walk over a run
                     context; both `{{a.b}}` and the budget resolver below use it.
  templated-number.ts  A phase budget that may be READ FROM THE RUN CONTEXT:
                     `timeout_seconds` / `generic_loop.max_iterations` accept
                     `{ from: <ctx path>, default: N }` as well as a plain
                     integer. `default` is the workflow's packaged value and is
                     used (with a warning) whenever `from` resolves to nothing
                     usable — see the module header for why that beats a bare
                     `"{{…}}"` string.
  schema.ts          Zod schema for a workflow YAML definition — the parse contract.
                     (Still re-exports the intents and fan-out-branch names above,
                     which moved out so they outlive the YAML dialect.)
  verdict.ts         Reviewer verdict parsing (APPROVE / REQUEST_CHANGES).
  types.ts           Shared engine types.
ports/
  ports.ts           The port interfaces the engine depends on (agent execution,
                     persistence, clock, …). lastlight-core supplies concrete
                     implementations; test-support supplies fakes.
test-support/
  fakes.ts           In-memory fakes for the ports — used by both this package's
                     tests and consumers testing workflow behaviour.
durable/             The `./durable` export: code-defined workflows over a durable
                     engine (#435; plan in docs/plans/durable-workflows/migration/,
                     decisions 16–24 in its 00-engine-design.md). DORMANT until the
                     cut-over — nothing in the YAML engine imports it.
  step.ts            The `DurableStep` port (run / waitForSignal / sleep) — the
                     only way workflow code reaches an engine. Step kinds, retry
                     policy, `renamedFrom`, the `StepEnv` abort signal, signal
                     names, `DuplicateStepNameError`, `StepCancelledError` /
                     `StepTimeoutError`, the per-execution name guard.
  middleware.ts      The step middleware chain: a middleware decorates the port
                     (inside the step body = first execution only; around it =
                     every replay). Ships `retryDefaults` (agent 2 attempts,
                     everything else 3) and `timeouts`; core registers the rest.
  define.ts          `defineWorkflow({ name, version, options: zod, policy, run })`
                     — every option needs a default — and `resolveWorkflowOptions`
                     (layers deep-merged, validated, deep-frozen, JSON-safe),
                     resolved ONCE at dispatch and never on resume.
  context.ts         `WorkflowContext` and its CLOSED kernel: step, effect (an
                     app effect `services.effects[name]` run as one recorded
                     step: pr-review's publish, #435 slice 13a), agent (with
                     `parse`, usage-limit park/resume, and — for a
                     skill-only step, required — `context: [...]`, the
                     only run vars its prompt lists), bash (a `{{…}}`
                     template string, or a `ScriptRef` — `{ script, env?,
                     files? }`: a shell script FILE by logical name, loaded
                     through `services.scripts` (core's per-run snapshot) or
                     `assets.loadScript`, never rendered, its parameters env
                     vars and input files; the executor gets a `ShellFileSpec`
                     (`CommandSpec` kind `file`); `iterate`'s `untilBash`
                     takes either), approval,
                     notify, sleep, admit, parallel (settles every lane),
                     sandboxSession (its handle: agent, bash, and `step`:
                     a recorded TS step given the session's `hostAgentCwd`,
                     how pr-review reads its fan-out manifest). Adding a kernel method needs a recorded
                     decision. `notify` takes optional `NotifyMeta`
                     (`step`/`status`/`footer`), passed to
                     `services.notify(runId, message, meta)`: the app routes
                     it onto the run's checklist (a definition's
                     `checklist: { steps }`). `ctx.host` (from
                     `services.host`) is live host facts for
                     `requires_sandbox`-style gates, read only in a step.
                     Gate checks before a park are recorded steps
                     (`approval:<gate>:check`, `admit:<key>:check`). Every
                     kernel method carries an `openworkflow-graph` JSDoc tag
                     (`@openworkflow-step` / `-parallel` / `-inline`), and
                     `defineWorkflow` an `@openworkflow-workflow`: that is how
                     core extracts each port's graph. A new kernel method
                     needs its tag, or ports using it extract as opaque.
  markers.ts         `readStatusLine` — typed status-line reading for `parse`.
  lib/               Library functions composing the kernel: `reviewLoop`
                     (the YAML reviewer loop: `<name>_fix_<n>` /
                     `<name>_recheck_<n>`; with `step`, the YAML loop's
                     checklist rows via `NotifyMeta.insert`; reviews set
                     `verdictFallback`, recovered through
                     `services.verdictReader`), `iterate` (the YAML
                     `generic_loop`: steps named with the YAML ledger labels,
                     `<name>_iter_<i>`; typed reply `exchanges`). Not kernel
                     — no durability of their own. `deferPhaseRecord` on an
                     agent/bash step + `NotifyMeta.ledger` let a port write
                     its phase-history entry where the YAML engine does.
  testing/           The `./durable/testing` export (never in a prod graph):
                     `MemoryDurableEngine` (fake clock, unbuffered signals,
                     retries, cancel, crash + replay, determinism check), the
                     `workflowTest` harness (agents/bash stubbed BY STEP NAME,
                     `t.restart()` / `t.approve()` / `t.admit()` / `t.elapse()`;
                     `sessionCwd` + `t.sessions` fake a session's workspace),
                     and `durableStepConformance` — the suite every engine
                     adapter must pass (framework-agnostic, node:assert).
```

The durable lint rules (no catching step failures, deterministic step names,
long-running steps honour their abort signal) live in core's
`apps/server/scripts/lint-durable-workflows.mjs`, which runs over this package
too, because the engine package carries no compiler-API tooling of its own. The
durable tests live in `apps/server/tests/workflows/durable/`.

## How it's used

`lastlight-core`'s server-side runner (`apps/server/src/workflows/`) wires the real
ports (sandbox execution, SQLite persistence, GitHub tokens) into this engine and
drives it phase-by-phase. For the runner-side story — phase types, linear vs DAG,
loop iteration naming, approval gates, resume, taskId scoping — see
[`apps/server/src/workflows/CLAUDE.md`](../../apps/server/src/workflows/CLAUDE.md).

## Commands

```bash
pnpm --filter lastlight-workflow-engine build
pnpm --filter lastlight-workflow-engine typecheck   # tsc + the import-boundary gate
```
