# lastlight-workflow-engine

The published **`lastlight-workflow-engine`** package — the runtime-agnostic core
of Last Light's workflow execution: the durable workflow kernel (`./durable`)
plus the template engine and a few pure helpers. It knows *nothing* about GitHub, sandboxes, Docker, or the database.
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
core/                The pieces of the retired YAML engine that outlive it (its
                     scheduler, DAG, phase executor, schema, phase-ref and
                     loop-eval went in #435 Phase 3, slice 4c).
  command-policy.ts  The per-turn bash command policy schema + templated-mode
                     resolver (issue #403).
  dynamic-branches.ts  A fan-out whose branch list is a run-time manifest.
                     Pure: `parseBranchManifest` validates the JSON (`{ items }`,
                     scalar values, strings restricted to `[A-Za-z0-9._/-]`),
                     and `resolveDynamicBranches` renders the branch template
                     once per item, re-checks each name against
                     `branchNameError`, and truncates to `max`. pr-review's
                     `site-review` reads it host-side; evals call it directly.
  fanout-branch.ts   The fan-out branch vocabulary (`FanoutBranch`,
                     `branchNameError`), used by dynamic-branches.ts.
  intents.ts         `RESERVED_CONTROL_INTENTS` + `intentToken()` — the intent
                     vocabulary the classifier, chat prompt and catalog check use.
  outcome.ts         `isTerminated` / `isSoftOutcome` — the outcome classifiers the
                     durable context and `iterate` share.
  templates.ts       The `{{…}}` template engine used for prompts/models/variants.
                     An optional value hook (`TemplateValueRenderer`) maps each
                     `{{key}}` value; agent steps pass `services.promptValue`
                     (core's untrusted-content wrapping) through it.
                     `lookupContextKey` is the one dotted-path walk over a run
                     context; both `{{a.b}}` and the budget resolver below use it.
                     `renderShellCommand` renders a bash command TEMPLATE
                     (`ctx.bash` / `session.bash` / string `untilBash`) with
                     every value as one shell word (`shellQuote`).
  templated-number.ts  `resolveTemplatedNumber`: a budget that may be read from
                     the run context (`{ from: <ctx path> }` or a plain integer).
  verdict.ts         Reviewer verdict parsing (APPROVE / REQUEST_CHANGES).
  types.ts           Shared engine types (`ExecutorConfig`, `TemplateContext`, …).
ports/
  ports.ts           The app-side seams the durable kernel and core's services
                     share: `AgentPort` / `AgentRunOpts` (agent + command
                     execution; `durable/context.ts` and the testing harness
                     call it), `AssetLoader` (prompts, skills, scripts),
                     `LoggerPort` + `noopLogger` (the pino-free logger every
                     package here and in shared takes), `VerdictArtifactReader`,
                     the checklist vocabulary (`StepStatus`, `ProgressStep`),
                     and `PhaseResult` (the evals report row). Its
                     `WorkflowStateStore` (`RunStore` + `ExecutionLedger`) is
                     the retired YAML scheduler's persistence port: core's
                     durable `sessions.ts` and `handlers/post-review.ts` still
                     take a slice of it (`executions`), but most of its
                     members (`shouldRunPhase`, `pauseForApproval`,
                     `appendPhase`, …) no longer have an engine-side caller.
test-support/
  fakes.ts           The `./test-support` export: in-memory fakes of those
                     ports (`FakeAgentPort`, `InMemoryStateStore`,
                     `StubAssetLoader`). Vestigial since the YAML engine went:
                     only core's `survey-units.test.ts` imports
                     `InMemoryStateStore`. Durable workflow tests use
                     `./durable/testing` instead.
durable/             The `./durable` export: code-defined workflows over a durable
                     engine (#435; plan in docs/plans/durable-workflows/migration/,
                     decisions 16–24 in its 00-engine-design.md). The only
                     workflow engine (the YAML dialect was deleted in #435
                     Phase 3, slice 4c).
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
                     — every option needs a default; optional `assets`
                     (`{ prompts, skills }` it uses, decision 9 of #435
                     Phase 6; `createWorkflowContext({ declared })` makes an
                     agent step naming an undeclared prompt or skill throw
                     `UndeclaredAssetError` before it runs, and the
                     `workflowTest` harness passes the definition's) and
                     `forkedFrom` (an overlay fork's base) —
                     and `resolveWorkflowOptions`
                     (layers deep-merged, validated, deep-frozen, JSON-safe),
                     resolved ONCE at dispatch and never on resume.
  triggers.ts        `on:` matcher types (#435 Phase 6, slice 2): event /
                     typed command / classified intent matchers, each with an
                     optional `TriggerGuard` (core's `defineGuard` builds them;
                     here `evaluate` takes `never`), `TRIGGER_EVENT_TYPES`
                     (core type-tests it is a subset of its `EventType`), and
                     `validateTriggerMatchers`, which `defineWorkflow` runs.
  context.ts         `WorkflowContext` and its CLOSED kernel: step, effect (an
                     app effect `services.effects[name]` run as one recorded
                     step: pr-review's publish, #435 slice 13a), agent (with
                     `parse`, usage-limit and quota (`error_quota`)
                     park/resume — bash parks on quota too — and, for a
                     skill-only step, required — `context: [...]`, the
                     only run vars its prompt lists), bash (a `{{…}}`
                     template string, or a `ScriptRef` — `{ script, env?,
                     files? }`: a shell script FILE by logical name, loaded
                     through `services.scripts` (core's per-run snapshot) or
                     `assets.loadScript`, never rendered, its parameters env
                     vars and input files; the executor gets a `ShellFileSpec`
                     (`CommandSpec` kind `file`); an env name that is not
                     UPPER_SNAKE or a value with `\n`/`\r`/NUL throws
                     `ScriptEnvError` before the step runs, on every backend
                     and in `workflowTest`, since docker alone refuses them
                     (multi-line data goes in `files`); `iterate`'s `untilBash`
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
                     (review → fix → re-review, steps `<name>_fix_<n>` /
                     `<name>_recheck_<n>`, the labels the YAML reviewer loop
                     used; with `step`, checklist rows via
                     `NotifyMeta.insert`; reviews set `verdictFallback`,
                     recovered through `services.verdictReader`; a review
                     turn that still failed is retried once, then stops
                     it with `reviewIncomplete`, never read for a
                     verdict, #655), `iterate`
                     (bounded rounds with an optional reply gate and
                     `untilBash` exit check, steps `<name>_iter_<i>` as the
                     YAML `generic_loop` named them; typed reply
                     `exchanges`). Not kernel — no durability of their own.
                     `deferPhaseRecord` on an agent/bash step +
                     `NotifyMeta.ledger` let a port choose where its
                     phase-history entry is written.
                     `mustSucceed` on an agent step is only carried to
                     the executor (`ExecutorConfig.mustSucceed`): core
                     fails the turn when a listed tool's last call failed
                     (#634). `workflowTest` doesn't enforce it; assert the
                     step's config.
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

`lastlight-core` (`apps/server/src/workflows/durable/`) runs these definitions
on OpenWorkflow through its engine adapter, and supplies `WorkflowServices` per
run (sandbox execution, the `executions` projection, prompt snapshots, the
checklist, approvals and admission). For the runtime story — dispatch, parking,
cancel, retry, versioning, workspaces and taskId scoping — see
[`apps/server/src/workflows/CLAUDE.md`](../../apps/server/src/workflows/CLAUDE.md).

## Commands

```bash
pnpm --filter lastlight-workflow-engine build
pnpm --filter lastlight-workflow-engine typecheck   # tsc + the import-boundary gate
```
