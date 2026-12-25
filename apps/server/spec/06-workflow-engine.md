---
title: "Workflow Engine"
order: 6
description: "Durable TypeScript workflows: defineWorkflow, the closed kernel on WorkflowContext, step naming and the durable lint, replay and resume, parking on approvals and capacity, cancel and abort, versioning and retired versions, run state in the BlobStore, the workflow catalog, and the OpenWorkflow adapter over Last Light's own database."
---

## Purpose

The workflow engine decides what a run does, in what order, with what
inputs, and how it carries on after the process dies. Every behaviour in
Last Light — build, triage, review, explore, health, security, answer,
verify, qa-test, demo, the fix family, the dependency merge — is a
**durable TypeScript workflow**: a `defineWorkflow({ … })` definition
whose `run(ctx)` is an ordinary async function.

Durable means each step's result is recorded as it completes. When a run
is re-entered — after a crash, a deploy, an approval, a capacity wait or a
retry — the function runs again from the top, every step that already
completed returns its recorded result without executing, and execution
resumes at the first unfinished step. A run waiting on a human or on
capacity holds no process: it is *parked* in the database.

The execution engine underneath is [OpenWorkflow](https://github.com/openworkflowdev/openworkflow),
an open-source durable workflow engine, embedded in the Last Light process
and run over Last Light's own state database (SQLite or Postgres) through
the `openworkflow-drizzle` backend. Workflow code never sees it: it reaches
the engine only through the `DurableStep` port and the closed kernel on
`WorkflowContext` described below.

This replaced the YAML dialect and its phase-by-phase DAG runner in
issue #435 (Phase 3 cut-over). The design record is
`docs/plans/durable-workflows/` — `README.md`, `09-decisions.md` and
`migration/00-engine-design.md` (decisions 16–24), which this page
implements.

## Inputs and outputs

```
trigger (webhook / Slack / Jira / cron / CLI / dashboard)
  → router → dispatchWorkflow (src/server.ts)          PR / issue dispatch gates, repo layer, vars
    → DurableBridge.enqueue                            workflow_runs row, status queued, options resolved + validated
      → AdmissionController (concurrency cap)          queued → running (CAS)
        → DurableBridge.dispatch                       first admission: start the engine run
          → OpenWorkflow worker → DurableRuntime       one execution = one call of def.run(ctx)
            → ctx.agent / ctx.bash / …                 the sandbox, GitHub, the notifier
        ← after each execution: engine snapshot → row (finish / stay parked / retry)
```

- **In:** a workflow name, the run's template **vars** (owner, repo,
  issue/PR number, branch, taskId, issue title/body/labels, comment body,
  the PR snapshot's projection, …) and **option layers**. Both are frozen at
  dispatch.
- **Out:** a `WorkflowOutcome` — `{ success, summary, prNumber?, terminalPhase? }`
  — which the bridge folds onto the `workflow_runs` row, plus every side
  effect the steps made (comments, reviews, pushes, labels), and one
  `executions` row per agent turn or command a step actually ran.

`dispatchWorkflow` refuses a name with no registered definition. A durable
dispatch returns `queued`: everything after the enqueue happens on
admission's schedule.

## Schema — `defineWorkflow`

`packages/workflow-engine/src/durable/define.ts`, exported from
`lastlight-workflow-engine/durable`:

```ts
defineWorkflow({
  name: string;          // lower-case kebab-case; the lookup key
  version: string;       // bump only for a change parked runs cannot replay (see Versioning)
  description?: string;
  options: z.ZodType;    // every setting the workflow honours, EACH WITH A DEFAULT
  policy: WorkflowPolicy;
  classification?: { intent: string; description: string; examples?: string[] };
  chat?: { trigger?: string; summary: string; deflect?: string[]; reply?: string };
  checklist?: { steps: { key: string; label: string }[] };
  assets?: { prompts: string[]; skills: string[] };  // what it uses (checked at boot)
  forkedFrom?: { workflow: string; version: string }; // an overlay fork's base
  run(ctx: WorkflowContext<Options>): Promise<WorkflowOutcome>;
});

interface WorkflowPolicy {
  gitAccess: "read" | "issues-write" | "review-write" | "repo-write";
  workspace: "per-run" | "per-target-reuse" | "per-target-recreate";
  prScoped?: boolean;
  prepopulateSynthBranch?: boolean;
  prepopulatePrHeadRef?: boolean;
  prFixShaped?: boolean;
  enrichIssueThread?: boolean;
}
```

`defineWorkflow` throws on an invalid name, an empty version, a duplicate
checklist key or asset, or an options schema that rejects `{}` — every
option must have a default, so a workflow always runs with no configuration
at all. The result is frozen. Each built-in is one module under
`apps/server/workflows/` exporting `definition`, a
composable `run`, and `configLayer(cfg)`; `src/workflows/durable/registry.ts` is the registry
(`builtInDurableWorkflows`, `configOptionLayer`).

### The public workflow module

A built-in imports only what an overlay fork can: `lastlight-workflow-engine/durable`,
`lastlight-core/workflows`, `zod`, `node:*` and other ports beside it. The
public module `lastlight-core/workflows` (`src/workflows/public.ts`, a
package `exports` subpath) re-exports the helpers real workflows use: the
config view and `modelFor` / `variantFor`, phase notes and `phase`, the fix
loop, `textBrowserSynth`, the script-var readers, pr-review's effects,
triage and fan-out helpers, the engine's dynamic-branch parsers, and `z`.
So a built-in copied byte-for-byte into an overlay compiles, and a change to
a helper breaks the built-ins in core's CI first
(`tests/workflows/durable/port-imports.test.ts` fails on any other import,
naming the file and specifier). Inside core the self-reference resolves
through the package's own `exports` at run time; `tsconfig.json` `paths` and
the vitest alias point it at the source for typechecking and tests.

Each built-in declares `assets`, the prompts and skills it uses;
`tests/workflows/workflow-assets-manifest.test.ts` pins each declaration
against a scan of the port's source (following the helpers it calls through
the public module) and writes `apps/server/workflow-assets.json` from them,
which `lastlight fork` / `repo fork` read as data from the copy the CLI ships
(`packages/cli/core-assets/`; the CLI may never import core).

### Options are resolved once and frozen

`resolveWorkflowOptions(def, layers)` deep-merges the layers over the
schema's defaults (plain objects merge; arrays and scalars replace;
`undefined` never overrides), validates, round-trips through JSON and
deep-freezes the result. The layers, lowest first: the port's
`configLayer(cfg)` over the run's **effective** config (packaged
`config/default.yaml` → overlay → env → the repo's `.lastlight/` within its
bounds, see [Configuration](/spec/02-configuration)), then an eval arm's
override when there is one.

This happens **once, at enqueue**, and the result is stored in the run's
input. An execution reads `ctx.options` back from the input and never
re-resolves, so a run parked for days resumes under the options it
started with, and a config change applies to new runs only. Ports may not
read live config at all: `scripts/lint-import-boundaries.mjs` rule
`durable-ports-no-live-config` bans it in `apps/server/workflows/*.ts`.
Run-level facts the old runner composed per run — the effective approval
map, the escalated fix model, the `flaky` promotion — are resolved at
dispatch into options the same way.

### Policy

The policy block answers what a workflow's GitHub token may do, how its
workspace is keyed and pre-populated, and whether it runs inside the
PR-scoped dispatch gate.

| Field | Default | What it decides |
|---|---|---|
| `gitAccess` | — (required) | The permission profile the run's installation token is minted against (`GITHUB_PERMISSION_PROFILES`, `src/engine/github/profiles.ts`) and the agentic github-tool set the sandbox gets. `repo-write` also switches the pre-clone off `--depth 1`. A step may narrow it per call (`access`). |
| `workspace` | — (required) | How the taskId is keyed and how a re-run treats an existing checkout: a fresh reaped workspace per run; one warm dir per (repo, target) refreshed across runs (issue #107); or one dir per (repo, target) **deleted and re-cloned from the default branch** on a different-run marker (issue #153). |
| `prScoped` | `false` | Puts the workflow inside the PR-scoped dispatch gate: the run lock shared with every other PR-scoped workflow, the per-head-SHA dedup, escalation, and the resolved `PrState` snapshot. See [Router → the PR-scoped dispatch gate](/spec/05-router#the-pr-scoped-dispatch-gate). |
| `prepopulateSynthBranch` | `false` | Pre-clone into the sandbox even though the workflow synthesizes a `lastlight/N-slug` branch that is not on the remote, so server-mode artifacts written to `.lastlight/<key>/` land where they are harvested. |
| `prepopulatePrHeadRef` | `false` | Against a real PR, pin the pre-clone to the PR's **actual** head ref. A fork PR's head is fetched by `refs/pull/<N>/head` (`headFetchRef`) with no fallback to the base branch: a failed fetch leaves no checkout rather than the wrong code. |
| `prFixShaped` | `false` | Membership of the fix family: the shared `${repoKey}-${N}-fix` workspace, the `models["pr-fix-retry"]` escalation, the fix-marker harvest, and the admin PR-retry lookup. |
| `enrichIssueThread` | `false` | Dispatch fetches the issue's real body and comment thread, screens them once, and hands them to the run as `combinedContext` (`src/engine/issue-dispatch.ts`). |

`workflowTargetPolicy()` (`src/workflows/target-policy.ts`) and
`prScopedWorkflows()` (`src/workflows/pr-scope.ts`) read these off the
registered definitions through the catalog, memoised on
`catalogVersion()`. `git-access.ts` builds the run's full
`GitSandboxAccess` from the same block. They are fields of the definition
rather than name tables in core because each used to be a hardcoded table,
and a workflow core did not know by name silently got a `read` token and
no head-ref pinning (issues #256, #368).

`validateWorkflowCatalog` (`src/workflows/catalog-validate.ts`) runs at
boot and refuses: `prFixShaped` without `prScoped` (the fix handler reads
the head branch and CI evidence off a snapshot only the PR gate resolves);
`per-target-recreate` with no pre-populate source; duplicate, reserved or
token-colliding classifier intents; a prompt or skill an enabled workflow
declares in `assets` that resolves on no asset layer or is named in
`disabled.prompts` / `disabled.skills` (a workflow in `disabled.workflows`
does not count, and a definition that declares no `assets` is skipped); a
cron whose
`workflow:` is missing or disabled; and a bad `on:` trigger
(`validateTriggers`: a `label` on a non-`*.labeled` event, an autonomy stage
whose workflow is missing or disabled, as a cron's is, or does not react to
its label). It warns when a pull-request trigger names
a workflow that is not PR-scoped, an intent nothing classifies, or one command
declared by several workflows without guards. (`routes:` is retired, #435
Phase 6: an overlay that sets it fails `loadConfig`.)

### Routing and chat metadata

`classification` makes a workflow self-describing to the classifier: its
`description` and `examples` are composed into the classifier prompt, so
registering a workflow can add an intent with no router edit.

`on:` (#435 Phase 6) declares what the workflow reacts to: event matchers
(`{ event, label?, guard? }`), typed commands (`{ command, in?, guard? }`) and
classified intents (`{ intent, in?, tier?, guard? }`), each optionally
narrowed by a guard from `lastlight-core/workflows`. Every workflow whose
matcher fits and whose guard lets it runs; this replaced the operator's
`routes:` map. See [Router → Triggers](/spec/05-router#triggers-each-workflows-on-435-phase-6).

`chat` is its counterpart for the chat agent: what the bot tells a human to
type, composed into the chat system prompt from the enabled workflow set.
It is a separate opt-in rather than a derivation from `classification`,
because "the classifier can tag a message with this intent" and "a human
should be told to type this" diverge in both directions (`demo` is
classifiable but unroutable from Slack; the dependabot workflows are
routable but would arrive with no PR number). An entry may give `reply`
instead of `trigger` for a workflow that must be explained but never typed
(`repo-health` is cron-only). The same block feeds the Slack rows of the
dashboard trigger table (`getWorkflowTriggers`, `src/workflows/triggers.ts`).
See [Chat → Advertised capabilities](/spec/11-chat#advertised-capabilities).

### The checklist

A definition that declares `checklist: { steps }` gets one in-place status
surface per run — one GitHub comment, Slack message or Jira comment, seeded
with the steps when the run first starts and edited in place by
`ctx.notify(…, meta)` (below). The model is persisted on `scratch.checklist`
and the surface handles on `scratch.notifier`, so any execution, in any
process, edits the same message (`src/workflows/durable/checklist.ts`). Its
title is `<workflow> for #<n>` on an issue or PR, `<workflow> for <KEY>` on a
Jira ticket, `<workflow> for <owner>/<repo>` on a run with no number (a
Slack-started `explore`), else the bare workflow name (`progressModelFor`,
`src/notify/model.ts`). Its "Branch" line links the run's branch on GitHub,
so it shows only where that branch exists: a workflow that pushes it
(`policy.gitAccess: repo-write`) or a run on a PR. Without a checklist every
message is a plain post.

On Jira (`src/notify/transports/jira.ts`) the checklist goes in the
triggering comment's thread, or, for a run no comment started (the trigger
label), roots a thread of its own that every later post replies in (the id
saved as `scratch.notifier.jiraThreadRootId`). Jira emails watchers about a
comment edit, so every edit asks it not to (`notifyUsers=false`) except the
last: when the run finishes, `finish` re-renders the checklist with the
completion line as a normal edit (`publishFinal`), which is the one email
watchers get. So Jira sends no completion ping, as GitHub doesn't; Slack,
whose edits can't notify, does.

## The kernel — `WorkflowContext`

`packages/workflow-engine/src/durable/context.ts`. Workflow code reaches the
engine only through these methods. **The kernel is closed**: adding a
method needs a decision recorded in `docs/plans/durable-workflows/09-decisions.md`
(decision 22). Everything else is a library function composing them.

| Method | What it does | Recorded as | Park point |
|---|---|---|---|
| `ctx.step(name, fn)` | Deterministic TS work (a GitHub read, a file read, a computation). | `name` | no |
| `ctx.effect(name, effect, args)` | Run the app effect `services.effects[effect]` — side-effecting app code a port names instead of importing (pr-review's publish). Its return is recorded. | `name` | no |
| `ctx.agent(name, opts)` | One agent turn in the sandbox. | `name` (+ `name:resume:<n>` after a usage limit) | via usage limit |
| `ctx.bash(name, command, opts)` | One deterministic command in the sandbox. | `name` | no |
| `ctx.approval(gate, opts)` | Pause for a human decision. A timeout counts as a rejection. | `approval:<gate>:request`, `approval:<gate>:check`, wait `approval:<gate>` | **yes** |
| `ctx.notify(name, message, vars?, meta?)` | Post a message, or edit the run's checklist. | `notify:<name>` | no |
| `ctx.sleep(name, duration)` | Park for a duration (`"10m"`, `"3d"`). | `name` | **yes** |
| `ctx.admit(key, opts)` | Hand the admission slot back and wait to be re-admitted. | `admit:<key>:park`, `admit:<key>:check`, wait `admit:<key>` | **yes** |
| `ctx.parallel(items, { max }, fn)` | Run `fn` over items, at most `max` in flight. | (its inner steps) | — |
| `ctx.sandboxSession(name, opts, fn)` | One provisioned sandbox shared by every agent/bash step inside `fn`. | (its inner steps) | — |

Plus the read-only members `ctx.runId` (the `workflow_runs` id, never
OpenWorkflow's own run id), `ctx.vars`, `ctx.options`, `ctx.render(template, extra?)`
over the vars, and `ctx.host` — live host facts (sandbox backend, whether
the browser-QA image is built), readable only inside a step so a replay sees
the recorded answer.

### `ctx.agent`

```ts
ctx.agent(name, {
  prompt?: string;            // template path, e.g. "prompts/architect.md" (layered assets, snapshotted per run)
  skills?: string[];          // staged into <workspaceRoot>/.lastlight-skills/<step>/<name>/
  context?: string[];         // skill-only step: the run vars its Context block lists (required without `prompt`)
  vars?: Record<string, Json>;// extra template vars over input.vars
  model?: string; variant?: string; timeoutSeconds?: number;
  access?: GitAccessProfile;
  unrestrictedEgress?: boolean; webSearch?: boolean; sandboxImage?: "default" | "qa";
  commandPolicy?: CommandPolicy;
  mustSucceed?: string[];          // tools whose LAST call must not have errored, else the step fails
  appendPrompt?: (env) => string;  // computed INSIDE the step: a file it reads is read once
  deferPhaseRecord?: boolean;      // the port records the phase-history entry later (a gated phase)
  verdictFallback?: boolean;       // reviewer turn: recover VERDICT from reviewer-verdict.md on a soft outcome
  turnHook?: string;               // app hook run inside the step after the turn (fix-marker harvest)
  parse?: (output, result) => P;   // typed reading of the output
  retry?: StepRetryPolicy; renamedFrom?: string;
}): Promise<AgentResult<P>>
```

- **A failed turn is a value, not a throw.** `AgentResult.success === false`
  carries `error` and `stopReason`; the port decides what it means. A
  *throwing* turn (provisioning failed, the connection dropped) is an infra
  failure and is retried by the step's retry policy.
- **`parse` runs on every execution over the recorded output.** It is pure,
  so a parse fix reaches parked runs without a version bump. A throw becomes
  `parseError`. A marker postcondition (the old `requires_marker`) is a
  `parse` that throws when the marker is missing — `issue-triage` requires
  `TRIAGE_COMPLETE` this way.
- **Usage limits are backpressure.** A turn that ends `stopReason:
  "usage_limit"` parks the run through admission (`admit` keyed
  `<name>:usage-limit:<n>`) with `notBefore` at the reported reset, clamped
  to at least 5 minutes and at most 7 days (1 hour when unknown), then
  resumes under `<name>:resume:<n>`, at most `MAX_USAGE_LIMIT_RESUMES` (10)
  times. Workflow code never sees it.
- **Credentials stay per turn.** `ctx.agent` reaches the sandbox only through
  the executor, which resolves each turn's model credential and hands it to
  that one process ([Sandbox → LLM provider routing](/spec/09-sandbox)).
  No step output, run input, option, prompt snapshot or span ever holds a
  key; the redaction middleware (below) is the backstop.
- **`mustSucceed` holds the step to its own job** (#634). A tool the agent
  calls can fail while the turn still finishes cleanly: the agent reads the
  error, says so in its answer, and the step would pass. Listed tools are
  checked when the turn ends: if a tool's **last** call failed, the step fails
  (`stopReason: "error_required_tool"`, `error` naming the tool and what it
  returned). A retry that succeeds clears an earlier failure, and a tool never
  called is no failure. A failure is a result marked `isError`, or one of
  agentic-pi's GitHub tools returning its `{ error, status, … }` shape, since
  those tools never throw. `build`'s publishing steps and `pr-fix`'s fix
  rounds list `github_publish`; `dependabot-ci-fix` doesn't, because
  `github_publish` refuses a bot-owned branch by design and the agent then
  takes the bot's own update route.
- **Egress, web search and image** are per step: `unrestrictedEgress: true`
  routes the turn through the open egress path, `webSearch: true` turns on
  agentic-pi's `web_search` / `web_fetch`, `sandboxImage: "qa"` runs it on the
  browser-QA image (docker). `explore`'s research steps and `answer` set the
  first two. See [Sandbox](/spec/09-sandbox).

### `ctx.bash`

The command is either a **template string** rendered over the run vars, or
a **`ScriptRef`** — `{ script, env?, files? }` — a shell script file under
`workflows/scripts/<script>`, resolved through the layered assets like a
prompt (an overlay's `workflows/scripts/<path>` wins; a repo `.lastlight/`
layer is never consulted) and snapshotted per run. A script is never
rendered: every parameter is an env var on that one command, and a large
document is an input file written beside the staged script
(`.lastlight-scripts/<step>/inputs/<NAME>`, its path in `$NAME`). Every
built-in bash step is a script file (build's `guardrails-gate.sh`, the fix
family's `push-gate.sh`, pr-review's pipeline scripts and gates), each
headed by its inputs and output contract. The orchestrator stages it and
runs `sh <path>` from the step's cwd; on `kubernetes` the text is the
`sh -c` body and input files are refused. The mirrored transcript shows the
script path and env **names**, never values. Env names are UPPER_SNAKE and
env values single-line: docker passes them as `docker exec -e` argv and
refuses a newline, so the kernel throws `ScriptEnvError` for a value with
`\n`, `\r` or NUL (or a bad name) before the step runs, on every backend and
in `workflowTest`, naming the key. Multi-line data goes in `files:`.

A template string is rendered by `renderShellCommand` (`core/templates.ts`):
every `{{key}}` value becomes one shell word (`shellQuote`: kept as is when
it holds only `[A-Za-z0-9_@%+=:,./-]`, else single-quoted with `'` as
`'\''`), so a run var carrying event text (an issue title, a comment, a
branch name) is never shell syntax. A placeholder is written bare
(`git log {{branch}}`), never inside the author's own quotes (`"{{x}}"`
keeps the added quotes as literal characters); an absent or empty value
renders as nothing; `${phase.output}` is not substituted. This applies to
`ctx.bash`, `session.bash` and a string `untilBash`. Prompts, gate and notify
messages and `ctx.render` are rendered unquoted, as before.

Exit 0 is `success: true`. stdout is the result's `output`. The command runs
in the same workspace as the run's agent turns, with the run's minted
`GITHUB_TOKEN`, and is mirrored to a session jsonl so it appears in the
dashboard and `lastlight session log` like an agent turn with no model cost.
`condition: true` marks a loop's exit check: the result still carries the
verdict, but it is recorded as having *run* (`condition_met` /
`condition_not_met` as the stop reason, no phase-history entry).

### `ctx.notify`

The message is a template rendered over `vars`. **Agent output goes in as a
var, never as the template**, so `{{…}}` in what an agent wrote is posted as
written. `meta` routes it onto the run's checklist:

| `meta` | Effect |
|---|---|
| `{ step, status }` | Transition checklist step `step` to `status`, the message's first line as its detail. |
| `{ footer: true }` | Set the checklist's trailing footer (the final synthesized result). |
| `{ step, insert: { label, before? } }` | Add a checklist row (a re-review or fix cycle gets its own). |
| `{ step, ledger: "phase" }` | Append `step` to the run's phase history (for a turn run with `deferPhaseRecord`). |
| `{ step, ledger: "failed" }` | Mark `step`'s latest execution row failed with the message's first line (a BLOCKED verdict). |

Without a checklist surface the message is a plain post and an empty one is
dropped. Where a message goes — Slack thread, Jira ticket, GitHub issue/PR —
is decided by one resolver from the run's row (`durableRunPoster`,
`src/workflows/durable/notify.ts`, through `runSubject` → `transportFor`).
See [Phases & Prompts → Where output goes](/spec/07-phases-and-prompts).

### `ctx.parallel` and `ctx.sandboxSession`

`ctx.parallel` runs lanes with at most `max` in flight. Each lane names its
steps uniquely (suffix with the item id). If a lane throws, no new item
starts, every lane already running is awaited, then the first error is
re-thrown — no agent turn keeps running (and billing) after the run was
rescheduled or failed.

`ctx.sandboxSession(name, opts, fn)` provisions **one** sandbox — one token
mint, one workspace provision — shared by every `session.agent`,
`session.bash` and `session.step` inside `fn`. The block is not itself a
step: it runs on every execution, and the steps inside are recorded. The
sandbox is provisioned lazily by the first inner step that really executes,
so a block whose steps all replay provisions nothing. It is closed when `fn`
settles and torn down at once on cancel. Session-level options (model,
variant, access, egress, web search, image) are fixed for every turn inside.
`session.step(name, fn)` is a recorded TS step given the session's
`hostAgentCwd`, which is how a fan-out reads a manifest an earlier step
wrote before it knows its branches.

The pair is the durable form of a fan-out: pr-review's `site-review` is one
`sandboxSession` whose lanes are `ctx.parallel` agent steps (see
[pr-review on the kernel](#pr-review-on-the-kernel)).

## Library functions

Not kernel: they have no durability of their own and compose kernel calls,
so the graph extractor sees through them.

**`reviewLoop(ctx, opts)`** (`packages/workflow-engine/src/durable/lib/review-loop.ts`)
— reviewer → fix → re-review, up to `maxCycles`. The loop variable is
ordinary control flow: on replay each completed review and fix returns its
recorded result, so the loop walks back to where it parked. Step names:

```
reviewer                    first review
reviewer_fix_1              fix cycle 1
reviewer_recheck_1          re-review after fix 1
reviewer_fix_2              …
approval:post_reviewer:1    the optional gate before each fix (approvalGate)
```

The verdict is the LAST line that is exactly `VERDICT: APPROVED` or
`VERDICT: REQUEST_CHANGES` (surrounding whitespace and case aside), skipping
fenced code blocks and `>` quotes (`parseReviewerVerdict`,
`packages/workflow-engine/src/core/verdict.ts`), so an echoed or superseded
marker is never the verdict.
Every review sets `verdictFallback`, so a soft turn with no marker recovers
its verdict from `reviewer-verdict.md`, but only a file the turn wrote. The
orchestrator snapshots the run's notes dir (`{{issueDir}}`: server mode's staged
copy, or repo mode's `notesDir`) once the workspace is ready and before the
agent runs, and reports on the turn's result the files whose change time moved
(`ExecutionResult.notesWritten`). A file rewritten with identical text counts
(a re-review that finds the same problems writes the same verdict), and one
left by an earlier attempt or cycle doesn't. Text can't tell those apart; the
change time can. A review or re-review turn that didn't complete (it failed,
even after that fallback, or it ended without a verdict: no `VERDICT:` marker,
`hasReviewerVerdict`, which, unlike the parse's loose fallback, doesn't count
a REQUEST_CHANGES merely mentioned in prose, a quote or a code block) is not
read for a verdict: it is run once more
(`<review step>_retry`, since a provider error or timeout is often transient),
its prompt told why the attempt didn't complete (the error, capped, or the
missing verdict; `retryNote`) but never what it said, so it learns from the
failure and still reviews afresh. If that fails too the loop stops
with `reviewIncomplete` (#655), its row failed with
`messages.reviewIncomplete`, no phase-history entry and no fix. (Before, the
failed turn read as REQUEST_CHANGES: a fix cycle on findings nobody made,
whose next re-review happened to act as the retry.) A review that finished
and found problems is REQUEST_CHANGES, fixed as ever. `build` then fails
the run without opening the PR, since nothing was reviewed (and in an
`on_merge: auto` stage the PR would ask for auto-merge). With `step` the loop drives the
checklist, inserting one row per fix and re-review.

**`iterate(ctx, opts)`** (`…/durable/lib/iterate.ts`) — run an agent up to
`maxIterations` times until `until(output)` holds or the `untilBash` check
exits 0, with an optional human gate (`approve` or `reply`) between rounds.
Names: round `<name>_iter_<i>`, soft retry `<name>_iter_<i>_retry`, check
`<name>_iter_<i>_check`, gate `approval:<name>_iter_<i>`. `until` is asked
first and a match skips the check. `onSoftFailure: { retries, then: "fail" | "complete" }`
re-runs a *soft* round (a clean exit with no usable output: `stopReason`
`unknown` / `error_truncated`, per `isSoftOutcome`) and, if still soft,
either fails or ends the loop as if `until` matched. Each round gets the
typed `exchanges` (every gate answered so far) and `previousOutput` unless
`freshContext`.

**Core's port helpers** (`apps/server/src/workflows/durable/lib/`):
`phase(ctx, key, messages, turn, …)` (start note → turn → success or failure
note), `phaseNote` / `postFinal` (a phase's messages and the final message
as `ctx.notify` with checklist meta), `sandboxAvailable(ctx, name, { requires, image? })`
(see [Gated skips](#gated-skips)), `textBrowserSynth` (the shape `verify` and
`qa-test` share), and `fix-loop.ts` (the fix family). Call them with
**literal** keys, or the graph extractor cannot name their nodes.

## Step naming and determinism

A step's name is its memo key. These rules are what make replay correct,
and a happy-path test does not show a break in any of them:

1. **Names are explicit, unique within a run, and deterministic.** `:` is
   the separator. A loop or lane suffixes its item id or iteration. Every
   name is claimed once per execution across `run`, `waitForSignal` and
   `sleep` (`guardStepNames`); a repeat throws `DuplicateStepNameError`
   rather than letting OpenWorkflow rename it `name:1`, whose index would
   then depend on call order.
2. **Never catch a step failure in workflow code.** OpenWorkflow records
   only *completed* attempts, so a failure caught in workflow code would
   run again on every later replay. Return failures as values, or let them
   fail the run. `try … finally` is fine.
3. **A long-running step honours its abort signal.** A step body doing
   `fetch`, spawning a process, setting a timer, or running an agent or
   command must pass the `signal` it is given on, or a cancel or timeout
   leaves it running.
4. **A side effect that leaves the process gets its own idempotent step.**
   A retried attempt runs the body again, so a post, a push or a label must
   tolerate a second call (pr-review's publish reads the head's reviews
   before every POST).
5. **No live reads outside a step.** Anything that can differ between
   executions — the clock, the host, config, the network — is read inside a
   step so the replay sees the recorded value.

Rules 1–3 are machine-checked by `apps/server/scripts/lint-durable-workflows.mjs`
(`pnpm --filter lastlight-core lint:durable`, part of `typecheck`), which runs
over core and `packages/workflow-engine`: `no-catch-step`,
`deterministic-step-name` (a name built from `Date.now`, `new Date`,
`Math.random`, `performance.now`, `randomUUID` or `process.hrtime`), and
`abort-signal`. A kernel call is a method on a value whose **type** is
`WorkflowContext` or `DurableSandboxSession`. The escape hatch for a
deliberate exception is `// durable-lint-allow <rule>: <why>` on the line
above.

The names the ports use are the labels the YAML engine wrote
(`reviewer_fix_1`, `fix_iter_2_check`, `site-review_branch_site-001`), so the
`executions` rows, the phase history and the dashboard read the same for
runs from before and after the cut-over. The port tests pin every recorded
step name in order (`tests/workflows/durable/support/step-names.ts`).

## Replay and resume

An **execution** is one call of `def.run(ctx)` by the engine worker.
`DurableRuntime` (`src/workflows/durable/runtime.ts`) builds a fresh
`WorkflowContext` for each one over the engine's step port and the services
core supplies for that run (`createWorkflowServices`, `services.ts`).
An agent step's prompt is rendered over the run vars, then
`services.promptContext(model)` for the step's own model (else the base
config's; core's adds the claude-code publish facts, see
[Sandbox](/spec/09-sandbox)), then the step's own `vars`.

- A completed step returns its recorded result: no sandbox is provisioned,
  no comment is posted, no `executions` row is written.
- The first unfinished step executes for real.
- A run whose process died mid-step is reclaimed by any worker once its
  lease lapses (OpenWorkflow's lease, 30 s by default) and replays to the
  step it was in, which runs again from its start. Durable execution
  checkpoints *between* steps: a crash inside a 30-minute agent turn re-runs
  that turn.

What a resumed run needs from the dispatch is all in its input or its
blobs: the frozen vars and options; the prompt and script **snapshots**
(the text the run first used, so a release that edits a prompt never
changes a parked run); the run's repo `.lastlight/` layer, restored on every
execution from the row's `context.repoConfig` record at the dispatch tree
sha (`repo-assets.ts`), never today's tree; and the agent context, composed
once into `runs/<runId>/agent-context.md`.

### Retries and timeouts

A **throwing** step is retried by the engine: it records the failed
attempt, reschedules the run after the backoff, and the function replays
from the top. Per-kind defaults (`packages/workflow-engine/src/durable/middleware.ts`):

| Kind | Attempts | Backoff | Attempt timeout |
|---|---|---|---|
| `agent` | 2 | 5 s × 2, max 60 s | none (the turn's own `timeoutSeconds`) |
| `bash` | 3 | 2 s × 2, max 30 s | none (the command's own `timeoutSeconds`) |
| `step` | 3 | 1 s × 2, max 30 s | 10 min |
| `notify` | 3 | 1 s × 2, max 30 s | 1 min |
| `gate` | 3 | 1 s × 2, max 30 s | 1 min |

A call's own `retry` / `timeoutMs` wins, then service overrides, then these.
The adapter maps an unset policy to **one** attempt, never OpenWorkflow's own
default of ten — for an agent turn that would be ten model bills. A timeout
aborts the step's signal with `StepTimeoutError` and rejects at once even if
the body ignores the signal; the retry policy then applies. A turn that
merely did badly returns `success: false` and is never retried by this.

The per-turn budgets come from config through options: `gate.*TimeoutSeconds`
and `sandbox.*TimeoutSeconds` (every one lives in `config/default.yaml`,
none in code), resolved into the run's vars and options at dispatch, so a
repo that lowered its own `fix` or `gate` budget is honoured.

## Parking

A run *parks* at `ctx.approval`, `ctx.admit`, `ctx.sleep`, and inside
`ctx.agent` on a usage limit. A parked run holds no process and no
admission slot. Last Light owns **admission** (the row, the cap, the queue,
approvals, cancel); the engine owns **execution** (memoization, parking,
replay). `DurableBridge` (`src/workflows/durable/bridge.ts`) is the seam,
and its rules are:

1. **Born queued.** A run is created `queued` with `engine = 'durable'` and
   its options already validated, so a bad option never takes a slot.
   Admission's compare-and-set (`queued → running`) is the only thing that
   starts its engine run, keyed on the row id, so a retried dispatch cannot
   start a second one.
2. **A park hands the slot back.** An approval flips the row `paused`
   (`pauseForApproval`); a capacity park re-queues it (`requeueForAdmit`)
   with a **wake** — the signal admission owes it on re-admission.
3. **A decision never wakes the engine directly.** It is recorded and the
   paused row re-queued, with priority (`admit_priority`) and a wake carrying
   the decision, in one transaction (`resolveGateAndRequeue`). Admission's
   CAS later delivers the wake, so a resumed run waits for a free slot too.
4. **The row follows the engine.** After every execution the engine's
   snapshot decides: terminal → the row finishes; parked or retrying → it
   stays.

Signals are **not buffered**: one sent while nothing waits is lost. So every
park first checks its own source of truth as a recorded step —
`approval:<gate>:check` reads the approval row, `admit:<key>:check` asks
whether admission already re-admitted the run for that key — which covers a
crash between request and wait, and a decision that lands before the run
parks. The bridge's sweep re-sends a wake still owed to a parked run.

A run can owe **several** capacity wakes at once: two `ctx.parallel` lanes
whose turns hit a usage limit or a quota together both park in one execution.
The row holds one `wake_signal`, and `requeueForAdmit` only flips a `running`
row, so the second park finds the run already queued and joins that wait: its
signal is appended to `scratch.owedWakes` (one update at a time per run).
Re-admission delivers the row's wake and then every owed one, a lane's
`admit:<key>:check` takes an owed wake as granted, and the sweep re-sends both
kinds to a parked run. Without this the second lane waited for the engine's
365-day backstop.

Before a park the workspace is checkpointed when a step used it since the
last checkpoint (see [Run state](#run-state-blobstore-checkpoints-retention)),
so a parked run survives losing its workspace.

## Approval gates and reply gates

```ts
const decision = await ctx.approval("post_architect", {
  summary: "architect complete — awaiting post_architect approval.",
  artifact: "architect-plan.md",   // the handoff doc being approved
  message: ARCHITECT_GATE_MESSAGE, // rendered with {{approvalUrl}} once the gate row exists
  step: "architect",               // the checklist step the gate holds
});
if (!decision.approved) return { success: false, summary: `Rejected: ${decision.reason}` };
```

`kind: "reply"` waits for free text instead (explore's Socratic loop, through
`iterate`'s `gate`). The request step persists a `pending` row in
`workflow_approvals` (idempotent: a retried request finds its own pending
row), flips the run `paused`, and posts the message — beside the checklist
when the gate names a step.

**A gate's message must reach someone** (#635). It's the only way the person
the run waits for learns there's something to answer, so unlike a progress
update it isn't best effort. The notifier reports what each transport did
(`ProgressNotifier.deliver`, through `checklist.deliver`), and the message
counts as delivered when **any** of the run's surfaces took it. The first
attempt runs inside the gate's request step, as the post always did. If it
fails, `DurableBridge` carries on in the background, since together the
attempts can outlast the step's one-minute timeout: it retries (three attempts
in all, `GATE_RETRY_DELAYS_MS`: 2 s then 8 s), then posts a short plain note (`gateFallbackNote`: no formatting, since
the failure seen in practice was a formatting rejection) saying a question or
approval request couldn't be posted and linking the run's dashboard page, logs
at `error`, and records the failure on the gate (`message_error`, shown on the
dashboard as "Message not delivered"). Once the gate is no longer pending
(answered, rejected, timed out), it stops: no more attempts, no fallback,
nothing recorded. **A possible duplicate is accepted, by decision:** an
attempt that landed but reported a failure (a timeout after the surface stored
the message) is retried, so the person may see it twice. A duplicate question
beats a missing one, and telling them apart would need a per-transport "did it
land?" check (as Jira's `postOnTicket` has). A message any surface took is
not retried, so a surface that got it never gets it again, and a retried
request step finds its pending gate and posts nothing. The run keeps waiting either way: a
failure note would go out through the channel that just failed, and the gate
is still answerable (an approve gate from the dashboard; a reply gate by a
reply on its surface). A run with nowhere to post records that instead, without
retrying.

**Whether a gate is on is an option, frozen at dispatch.** The port asks
`ctx.approval` only when the gate is enabled for this run: `build` reads
`opts.approvalGates.post_architect`. The map is the run's **effective**
approval map, composed once by `composeRunApproval`
(`src/workflows/run-approval.ts`, reached through `effectiveRunApproval` in
`src/engine/issue-dispatch.ts`): operator `approval:` ⊕ repo `approval:`
(every run), then — for an autonomous dispatch only — the stage's `gates`
⊕ the repo's `autonomy.gates`. Later wins and every leaf may be `true` **or**
`false`, so a `false` clears a gate the operator set for every run. Gates
are positive enable: a gate name absent from the map does not pause.

**Resolution.** A human answers by GitHub comment (`@<bot> approve` /
`reject <reason>`), Slack (a typed `approve` / `reject` in the run's thread or the
Approve / Reject buttons — both gated by `SLACK_ALLOWED_USERS` — or a thread
reply for a reply gate, through the router's reply-gate short-circuit), or the dashboard
— including the **focused approval view** at `/admin/?approval=<id>`, which
`{{approvalUrl}}` deep-links (`GET /admin/api/approvals/:id` enriches the
approval with the artifact; server storage mode embeds the artifact editor,
repo mode links to the file on GitHub). Every path ends in
`DurableResponder.decide` / `.reply` (`boot.ts`) → `DurableBridge.decide` /
`.reply`.

**Timeouts.** `durable.gateTimeoutHours` (null by default) rejects a gate
still pending after that long, through the decision path — the workflow sees
`approved: false`, responder `lastlight`. The engine-side wait carries a
one-year backstop that Last Light's own sweep always beats.

**A finished run answers no more gates.** When a run's row reaches a
terminal state, the bridge rejects any of its gates still pending, so a late
`approve` is "already resolved" rather than a decision nobody reads.

## Gated skips

A step that cannot or need not run is skipped **in code**, and the run still
records `succeeded`. There is no `skip_if` grammar and no trigger-rule
algebra: the port branches on a typed value.

- **Unavailable.** `sandboxAvailable(ctx, name, { requires: "docker", image: "qa" })`
  is one recorded step, `<name>:available`, reading `ctx.host`: the backend
  must match and, on docker, the browser-QA image must be built. A run
  resumed on a host that has since gained or lost the image keeps the answer
  it started with. `verify`, `qa-test` and `demo` gate their browser phases
  this way.
- **Unnecessary.** The fix family skips `fix` when the parsed diagnosis
  class is `flaky`, `infra-dependent` or `upstream-broken`
  (`skipsFix`, `durable/lib/fix-loop.ts`), reading the **parsed** marker,
  never a substring of prose. The `flaky` row is dropped when dispatch
  promoted it (`fix.maxFlakyDeferrals`), as an option. `dependabot-ci-fix`
  skips `diagnose` for a merge-blocked PR (`reason` `dirty` / `behind` /
  `blocked`).

A skip posts the step's skipped note (`phaseNote(ctx, key, "skipped", …)`),
which also writes a skipped ledger row so the dashboard and the CLI show why.

Recording it `succeeded` rather than `failed` matters because `failed` has
four mechanical consequences: a failure message is posted, the dashboard
offers a Retry that cannot succeed, the cost and failure stats are polluted,
and the already-handled-this-SHA dedup ignores failed runs, so the same dead
end is re-diagnosed on every webhook. `failed` is reserved for malfunction.

## Cancel and abort

Every kernel step receives an `AbortSignal` (`StepEnv.signal`): `ctx.agent`
passes it to the agent session, `ctx.bash` kills the process group, a
`sandboxSession` tears its sandbox down (`src/sandbox/abort.ts`,
`SandboxAbortedError`, exit 130).

**Cancel** starts at the row. Any cancel path — the dashboard, the CLI,
a supersede, the queue TTL — finishes the row `cancelled`; the bridge's
terminal observer then cancels the engine run. A step this process is
executing aborts at once with `StepCancelledError`; one executing on another
worker aborts when that worker's cancel watcher sees it (`cancelPollMs`,
5 s by default). A cancelled step is never retried and the run ends
`cancelled`, not `failed`. `finishRun` refuses to move a row that already
finished (`cancelled` included), so a killed step's failure cannot overwrite
it, and a run finishes once: the bridge's post-execution settle and its
reconciler sweep can both see one engine run end, and only the caller whose
compare-and-set flip lands writes the terminal marker and posts the closing
messages.

## Versioning, the graph gate and retired versions

`version` is bumped only when a change is not replay-compatible with runs
that may be parked. Most changes never need one.

**The graph is the compatibility contract** (decision 21). Each port's flow
graph is extracted from its TypeScript by `openworkflow-graph` and committed
as `apps/server/workflow-graphs/<name>@<version>.json`
(`pnpm --filter lastlight-core graphs`; `tests/workflows/durable/graphs.test.ts`
fails on drift, or on any opaque node or step name). Every kernel method
carries an `openworkflow-graph` JSDoc tag (`@openworkflow-step`,
`-parallel`, `-inline`) and `defineWorkflow` an `@openworkflow-workflow`;
a new kernel method needs its tag, or ports using it extract as opaque.

`graphs:check --base <ref>` runs on pull requests and compares each graph
with the committed one for the same version:

- **Fails** when a step is removed, renamed or changes kind and it can run
  **before a park point** — a run survives a deploy only while parked, so a
  step after every park point is simply new to a resumed run.
- **Warns** when a step is added, or edges, conditions or order change,
  before a park point: a parked run resumed under the new flow can run a
  step its history lacks or skip one it expected. That is safe only if the
  step is idempotent and makes sense mid-run.
- **Never triggers** on a change inside a step body (prompt, parse,
  command, handler fixes), on options or defaults, or on a helper change
  that leaves its step names unchanged.

The failure names the fix: add `renamedFrom: "old:name"` to the replacing
step (the adapter returns the result recorded under the old name, and
OpenWorkflow records it under the new one), or bump `version`. Workflows
with no park point (triage, the comment workflows, pr-review) never need a
bump for a rename.

**Retired versions.** OpenWorkflow's workers claim any due run; one whose
`(name, version)` no registered definition matches would otherwise be
retried silently forever. So at boot, **before the worker starts**, and on
every bridge sweep after (`retired-versions.ts`), each non-terminal engine
run of an unregistered version has its pending approvals rejected, its row
failed (`workflow version retired: <name>@<version>`) and its engine run
cancelled — row first, so a crash in between is finished by the next
sweep — and its surface is told the run stopped and must be started again,
with a link.

Rows with no engine (records such as a PR escalation, and runs from before
the durable engine) are closed the same way at boot, before boot recovery,
by `closeEngineLessRuns` (`engine-less-runs.ts`): a non-terminal one has its
gates rejected and its row failed, with no notice (the Phase 3 cut-over
already told the surface of every YAML run it stopped). A row with no engine
admitted anyway is failed by admission.

**Engine upgrades.** An `openworkflow` or `openworkflow-drizzle` bump is its
own PR, never mixed with workflow changes, and must pass the conformance
suite, a replay over recorded `ow_*` history fixtures from the previous
version, and the `ow_*` migration diff on both dialects. Each run records
the engine version it started under (`workflow_runs.engine_version`, e.g.
`openworkflow@0.12.0`).

## Run state: BlobStore, checkpoints, retention

Run state lives behind a **BlobStore** port (`src/storage/`): a local-fs
adapter (the default, `<stateDir>/blobs`) or an S3-compatible one (S3, R2,
MinIO, GCS interop), configured under `durable.blobStore` (see
[Configuration](/spec/02-configuration)). Two namespaces with opposite rules
on a miss:

| Namespace | Holds | On a miss |
|---|---|---|
| `runs/<runId>/…` (`RunBlobs`) | step outputs, prompt and script snapshots, the agent context, checkpoints | throws: a run must never continue on state it cannot vouch for |
| `cache/<kind>/…` (`CacheBlobs`) | the pr-review unit-survey reply cache | `null`: a miss only makes the run slower |

**Step outputs** (decision 18). Core's step middlewares
(`src/workflows/durable/middleware.ts`), outermost first:

1. **redaction** — every step output, and the message of every error it
   throws, passes through `secret-redaction.ts` before anything records it;
2. **blob codec** — the output is written to
   `runs/<runId>/steps/<stepName>/<sha256>` first, and the engine memoizes
   only `{ ref, sha256, bytes }`. A crash between the two leaves an orphan
   blob, never a dangling reference. On replay the decode reads the blob back
   and verifies the hash; a mismatch or a missing blob is a loud failure.

Further middleware handles the `executions` projection (`projection.ts`: one
row per turn or command a step really ran, so a replay writes nothing),
telemetry (`telemetry.ts`: a `lastlight.workflow.run` span recorded on the
row, a `lastlight.workflow.phase` span per executed step parented on it),
cost, and workspace checkpoints.

**Workspace checkpoints** (decision 17, `checkpoint.ts` + `workspace.ts`).
The workspace is a **cache**: a parked run must survive it being reaped, a
redeploy, or another replica. A checkpoint is a snapshot commit of the whole
working tree (tracked edits, staged or not, plus untracked non-ignored
files), built on a temporary index so HEAD, the real index and the branch
are never touched, kept on `refs/lastlight/checkpoint`, and shipped as a
`git bundle` against the run's base commit with the checkout's `.lastlight/`
beside it. One is taken at the end of each `sandboxSession` (after the
session's sandbox is disposed) and before each park when a step used the
workspace since the last. Never under a live sandbox: each provision of the
run holds its checkout until that sandbox is disposed, a checkpoint of a held
checkout is deferred (the run stays dirty) and a restore into one fails the
step. The snapshot's `add -A` runs against a harness-owned git directory with
the sanitizer's config, so no driver the checkout's `.git/config` defines can
run; `checkpoints/LATEST` is
written last, so a crash mid-save leaves the previous one current. Before a
step uses the workspace, the orchestrator's `afterProvision` hook compares
the checkout's manifest with the run's latest checkpoint and, when they
differ, rebuilds: fresh clone, apply the checkpoint (the edits come back
uncommitted, as they were), write the manifest. The manifest is harness
state, not a file in the checkout: it lives in the workspace's harness-only
dir (`<sandboxes>-harness/<taskId>/manifests/`, `ProvisionResult.hostStateDir`,
mounted into no sandbox) and records the checkout's `.git` identity (inode +
birth time), so a checkout re-cloned at the same path never inherits it. A
pre-upgrade `.git/lastlight-manifest.json` is read once through `agent-fs`
and deleted. The restore writes the stored `.lastlight/` artifacts through
`agent-fs` too: a symlink or file the agent left at a parent is replaced by a
real directory and a link at the leaf is replaced, never written through.
A checkout path that is not a real directory (a link the agent swapped in)
counts as no checkout. A failed restore fails the step loudly; a failed checkpoint is
logged and the run goes on. Host-readable backends only — a no-op on
`kubernetes`.

**Retention** (decision 19). Hourly, the bridge's sweep deletes the engine
history (`ow_*` rows) and the `runs/<runId>/` prefix of durable runs that
have been terminal longer than `durable.retentionDays` (default 90). The
`workflow_runs`, `workflow_approvals` and `executions` rows are kept: they
are Last Light's record of the run (dashboard, cost, evals).

## The OpenWorkflow adapter

`apps/server/src/workflows/durable/engine/` is the only directory in core
that may import `openworkflow` or `openworkflow-drizzle`, apart from the state
schema files that declare the `ow_*` tables
(`scripts/lint-import-boundaries.mjs`, rule `openworkflow-contained`).
Everything above it talks to `OpenWorkflowEngine` and the `DurableStep` port
(`packages/workflow-engine/src/durable/step.ts`):

```ts
interface DurableStep {
  run<T>(name: string, fn: (env: { signal: AbortSignal }) => Promise<T>, opts: StepRunOptions): Promise<T>;
  waitForSignal<T>(name: string, signal: string, timeout?: string): Promise<{ data: T } | null>;
  sleep(name: string, duration: string): Promise<void>;
}
```

Run-level operations — start with an idempotency key, signal, cancel,
snapshot, list active runs, purge — are methods on `OpenWorkflowEngine`.
Behind two narrow ports, a different engine means one new adapter, not
rewriting every workflow. A conformance suite
(`lastlight-workflow-engine/durable/testing`, `durableStepConformance`) runs
against the OpenWorkflow adapter on SQLite, PGlite and real Postgres, and
against the in-memory engine (`MemoryDurableEngine`) that also powers the
workflow unit tests.

**Embedded.** A polling worker in the Last Light process claims due runs
from the `ow_*` tables in Last Light's own state database through
`openworkflow-drizzle` over the `StateDb` client: no sidecar, no second
database.

- **SQLite:** the client is wrapped in the single-writer lock, so every
  OpenWorkflow write holds the same lock the stores take. The order is always
  OpenWorkflow's own mutex, then the write lock, and nothing in Last Light
  takes OpenWorkflow's mutex, so the two cannot invert.
- **Postgres:** the same pool; claims use `FOR UPDATE SKIP LOCKED`.

**The `ow_*` tables** — `ow_workflow_runs`, `ow_step_attempts`,
`ow_workflow_signals`, `ow_workflow_schedules` — are declared through
`openworkflow-drizzle` in both schema files and migrated with everything
else. Their DDL is OpenWorkflow's, not Last Light's. See
[State](/spec/10-state).

**What the adapter adds** on top of OpenWorkflow's step API: an abort signal
per step (OpenWorkflow's step functions take no arguments), with a cancel
watcher for runs cancelled by another process; `renamedFrom`, by looking the
old name up in the run's step attempts; retry defaults that match the port;
and a `parked` status (OpenWorkflow reports a waiting run as `running` or
`sleeping` with a future `availableAt` and no lease). OpenWorkflow's
operational logs go through the structured logger (`owLogger`).

**Run identity.** `ctx.runId` is the `workflow_runs` id, carried in the
engine input. A run is started with that id as its idempotency key, so one
row maps to exactly one engine run however many times dispatch is retried;
the engine's own id is stored on the row as `durable_run_id`.

## The workflow catalog

Everything that asks a question **about** the workflows — the router's
intent fallback, the composed classifier and chat prompts, the trigger
table, the PR run lock's span, the target policy, the admin route graph —
reads the registered definitions through `src/workflows/catalog.ts`:
`listWorkflows()`, `findWorkflow(name)`, `workflowByIntent(intent)`, and
`catalogVersion()` to memoise on. `startServer` installs the registered set
once at boot (`setWorkflowCatalog`), before anything routes. An operator's
`disabled.workflows` hides a workflow from all of them: it is not
classified, routed, listed or advertised. A workflow is therefore routed
exactly as it runs.

## Crons

A cron is **data**, not a workflow: a schedule plus what to run, one
`crons/<name>.yaml` per cron (built-in `apps/server/crons/`, overlay
`instance/crons/`; an overlay cron shadows a built-in of the same `name`).

```ts
{
  kind?: "cron";
  name: string;          // unique; the dashboard/CLI handle
  schedule: string;      // croner expression
  workflow?: string;     // dispatch this workflow on each tick
  handler?: string;      // OR run this host-side handler (src/cron/handlers.ts)
  context?: Record<string, unknown>;   // static context merged into each tick
  condition?: { unless: string };      // named predicate; true ⇒ do not register
}
```

`workflow` and `handler` are mutually exclusive and one is required.
A tick dispatches through the same `dispatchWorkflow` as every other
trigger. A cron file left in `workflows/` fails the boot with a pointer to
where it moves (`packages/shared/src/workflow-loader.ts`). Scheduling,
fan-out and the `cron_runs` ledger are in
[Integrations → Cron](/spec/03-integrations).

## Customisation and overlays

An overlay (`$LASTLIGHT_OVERLAY_DIR`) still overrides, by logical name:
prompts (`workflows/prompts/`), shell scripts (`workflows/scripts/`), skills,
`agent-context/`, crons (`crons/`) and `config.yaml`. A target repo's
`.lastlight/` may override prompts, skills and additive agent context within
the operator's bounds — never scripts, crons or workflows.

**Overlay workflows are TypeScript** (#435 Phase 6). An overlay's
`workflows/<name>.ts` (top level only; helpers live in a subdirectory such as
`workflows/lib/` and are reached by relative import) is imported at boot
(`src/workflows/overlay/load.ts`). Each file must export `definition`, built
with `defineWorkflow` and named after the file, and may export
`configLayer(cfg)` as a built-in does. A name a built-in has **replaces** it
whole (its steps, prompts, policy and `on:` triggers); a new name **adds** a
workflow. Either way the definition joins the catalog like a built-in: it
routes through its `on:`, is classifiable, gets its declared git access,
crons may target it and the dashboard lists it. Only the operator overlay is
scanned; a repo's `.lastlight/` never supplies workflow code (a
`workflows/*.ts` there is dropped with `workflow-not-allowed`).

- **Loading.** Node strips the types natively (unflagged since Node 22.18;
  the image runs `node dist/index.js`, dev runs `tsx`). A synchronous module
  hook (`src/workflows/overlay/hooks.ts`, `module.registerHooks`) resolves
  every bare import from an overlay file **as if core imported it** (so
  `lastlight-core/workflows`, `lastlight-workflow-engine/durable`, `zod`, or
  anything else Last Light has installed, from an overlay with no
  `node_modules`, sharing core's module instances), maps a relative `./x.js`
  to `./x.ts`, and loads every overlay `.ts` as an ES module. A file that
  fails to import, exports no `definition`, exports something not built by
  `defineWorkflow`, or is named differently from its workflow fails the boot
  (exit 78) naming the file.
- **Versions.** A replacement must use its own `version` (`lastlight fork`
  writes `<builtin>-fork.1`), so runs parked under the built-in's version get
  the retired-version treatment above rather than replaying the overlay's
  code. Each overlay workflow's source hash (its file plus every file it
  reaches by relative import) and version are recorded in `harness_settings`
  (`overlay-workflow-sources`); a boot that finds a workflow changed while its
  version did not fails, naming the file and asking for a version bump.
- **Assets.** Boot checks every registered workflow's declared `assets`
  (`validateWorkflowCatalog`), overlay ones included. At run time an agent
  step naming a prompt or skill its workflow does not declare fails the run
  before the turn runs (`UndeclaredAssetError`, the engine's
  `createWorkflowContext`; pr-review's survey effect checks its prompt the
  same way). A workflow that declares no `assets` is not checked.
- **Options.** `workflows.<name>:` in the operator's `config.yaml` sets that
  workflow's options over its `configLayer`, frozen at dispatch (see
  [Configuration](/spec/02-configuration)). Boot validates the block as it
  runs: laid over the workflow's `configLayer` (`bootOptionBlockBase`, the
  operator's config; so a required option the configLayer supplies need not
  be in the block). A key the configLayer composes from the run's approval
  or autonomy facts is refused, pointing at `approval:` / `autonomy:`
  (found by probing the configLayer with every gate off then on; for
  `build`: `approvalGates`, `autonomous`, `autonomyMerge`), because the block
  lies over the run's frozen approval map and would silently override every
  operator, repo and stage gate. Keys composed from the repo-settable blocks
  (`models` / `variants`, `fix`, `review`, `gate`) stay settable: the block is
  the operator's and wins over a repo's `.lastlight/` value for that option.

A workflow YAML file at the top of an overlay's `workflows/` is refused at
boot, pointing at `workflows/<name>.ts`, `lastlight fork <workflow>` and the
docs page; it is never silently ignored. The operator's how-to (forking,
adding, `on:` and guards, the check, deploys, evals) is the site's
[Fork or add a workflow](/docs/workflows/authoring) page.

Three end-to-end scenarios pin the whole path (`tests/e2e/overlay-workflows.e2e.test.ts`,
histories `overlay-added-workflow`, `overlay-fork-pr-review`,
`overlay-fork-triggers`): an added workflow on `pr.opened` beside the built-in
pr-review on one PR (both run, never at once), a fork of pr-review made by the
CLI's own `fork` with one step added (the built-in never runs; the run is at
`1-fork.1`), and a fork of issue-triage whose `on:` is one `issue.labeled`
label (an opened issue runs nothing; the label runs it).

**Tooling:**

- **`lastlight fork <workflow>`** (CLI, `packages/cli/src/fork-cli.ts`) writes
  `<overlay>/workflows/<workflow>.ts` from core's source snapshot
  `workflow-sources/<workflow>@<version>.ts` at the version
  `workflow-sources/current.json` names, changing only `version: "<v>"` to
  `"<v>-fork.1"` and adding `forkedFrom: { workflow, version }`. It refuses
  when the file exists (`--force` overwrites); `--with-assets` also copies
  the prompts and skills the workflow declares. The snapshots are byte copies
  of the ports (`scripts/workflow-sources.ts`, `pnpm --filter lastlight-core
  sources`), shipped in core's `files` and pinned by
  `tests/workflows/durable/workflow-sources.test.ts`; a snapshot of an older
  version is never deleted. The CLI ships a copy of the snapshots, the
  manifest, the prompts, skills and persona files (`core-assets/`, staged
  from `apps/server/` at its build, pinned byte-for-byte by
  `packages/cli/tests/core-assets-bundle.test.ts`), so fork needs no core
  checkout and copies the CLI's own version; `--home <core checkout>` reads a
  checkout instead. `lastlight fork <workflow> --upstream-diff`
  prints the unified diff between the snapshot at the fork's
  `forkedFrom.version` and the current one, or "up to date". There is no boot
  warning or dashboard badge for a fork behind upstream.
- **`lastlight-workflows check <overlayDir>`** (core bin,
  `src/workflows/overlay/check.ts`; on PATH in the agent image) typechecks
  every `.ts` under the overlay's `workflows/` with core's own `typescript`
  (a runtime dependency of core for this), resolving bare imports against
  core's `node_modules` and `lastlight-core/workflows` against the public
  module, then, when that is clean, runs the loader's static checks: each
  file exports a `definition` named after it, a replacement does not reuse
  the built-in's version, every declared prompt and skill resolves on the
  overlay + built-in layers (minus `disabled.*`), every prompt or skill the
  source names is declared, and `config.yaml`'s `workflows.<name>:` blocks
  fit. Then, for every overlay (with or without `workflows/*.ts`), it runs
  `runBootChecks` (`src/workflows/overlay/boot-checks.ts`), the very function
  `startServer` runs for every refusal that needs no database: `loadConfig`
  (a retired `routes:`, every config check), the asset layers, the overlay
  registry, the whole catalog (`validateWorkflowCatalog`: classifier-intent
  clashes, policy, cron targets, `on:` triggers, an autonomy stage whose
  workflow lacks the `autonomyStage` matcher) and the `workflows.<name>:`
  blocks; `<overlay>/secrets/.env` is read first, as the entrypoint reads it.
  Given `--previous-hashes <file>` (the running server's
  `overlay-workflow-sources` records, printed by `lastlight-workflows hashes`
  inside the live container), it also applies the version rule
  (`overlayVersionProblems`, `versions.ts`, the same function boot's
  `checkOverlayVersions` applies to the state db). Problems print as
  `file:line:col: message` relative to the overlay; exit 1.
- **Graphs.** `lastlight workflow graph [overlayDir]` (CLI,
  `src/workflow-graph-cli.ts`, `openworkflow-graph`) extracts each overlay
  workflow's graph into `<overlay>/workflow-graphs/<name>@<version>.json`
  (gitignored), stamped with `sourceHash` = the loader's source hash
  (`overlaySourceHash`, `lastlight-shared`). The graph catalog
  (`durable/graph-catalog.ts`, `lookupGraph`) serves an overlay workflow's
  registered version only from there and only while the hash matches the
  loaded file; a missing or stale graph is no graph, and the dashboard shows
  the step list. An older version of an overlay workflow reads its overlay
  graph if present, else the committed one (a fork's runs of the built-in it
  replaced).
- **Deploy.** `lastlight server update` never checks the live overlay in
  place, because `instance/` is bind-mounted into the running agent: it
  `git fetch`es the overlay and extracts the upstream commit (`git archive`)
  into a temp tree, reads `deploy.version` from there, and runs the check on
  that tree inside the agent image it is about to deploy (`docker run --rm
  --entrypoint lastlight-workflows -v <candidate>:/overlay:ro
  [-v instance/secrets:/overlay/secrets:ro] [-v <records>:/previous-hashes.json:ro]
  <image> check /overlay [--previous-hashes /previous-hashes.json]`), with
  the image still under its registry name (pull) or `lastlight-agent:candidate`
  (`--local`, built with `docker build`). The records come from
  `docker compose exec -T --user lastlight agent lastlight-workflows hashes`;
  with no running agent (a first deploy) the version rule is left to boot.
  The graphs are extracted into the candidate tree. Only after a passing
  check does it fast-forward `instance/` to the checked commit, copy the
  graphs into `instance/workflow-graphs/`, re-tag `lastlight-agent` (and,
  with `--local`, build the sandbox images) and restart. A failed check
  stops the deploy with the errors and changes nothing: the running
  version, its overlay checkout and its image tags stay as they were, so a
  later restart boots them unchanged. `--skip-workflow-check` skips the check
  and the graphs. The overlay scaffold writes `.github/workflows/validate.yml`,
  which runs the same check on every pull request at the overlay's pinned
  `deploy.version` with `--no-secrets` (CI has no `secrets/`): `loadConfig`'s
  `requireSecrets: false`, whose one seam (`secretEnv`) stands in a
  placeholder for a secret the config requires (`JIRA_*` once
  `jira.enabled`); every structural refusal still runs. No records there, so
  the version rule is boot's.

## Concurrency cap and admission

A global cap bounds how many runs execute at once, so a burst of triggers
can't swamp the host: `concurrency.maxWorkflows` (default 4, env
`MAX_CONCURRENT_WORKFLOWS`; see [Configuration](/spec/02-configuration)).

**Every run is born `queued`** and enters execution only through
`createAdmissionController` (`src/workflows/admission.ts`), which promotes
queued rows to `running` as slots free — ordered by `admit_priority` (a run
woken by a decision or a usage-limit reset goes ahead of fresh work), then
FIFO by enqueue time, guarded by a compare-and-set (`admitRun`: `WHERE status
= 'queued'`) and with `admitNext` serialized so two callers cannot both fill
one free slot. An admitted row goes to the durable branch
(`DurableBridge.dispatch`): the first admission starts its engine run, a
re-admission delivers the wake it is owed. A paused or parked run holds no
slot.

**One PR-scoped run per PR** (#435 Phase 6 — the PR run lock's
admission half, `spec/05-router.md` → "The PR-scoped dispatch gate"). Among
the queued rows of `policy.prScoped` workflows on one trigger (`owner/repo#N`),
only the first in queue order is a candidate, and only while no PR-scoped row
on that trigger is `running` or `paused`. The holder is any started row this
build owns (`startedForTrigger` filters `ownedRunSql`: a foreign engine's row
never finishes here) that was dispatched PR-scoped (`context.prScoped`), is
PR-scoped in the current catalog, or names a workflow the catalog no longer
knows. A paused run holds no slot but still holds its PR. Other work is
admitted past a held row. The TTL below skips a row held this way (marked
`queuedBehind` at dispatch, or blocked now), so a run waiting for its PR is
never dropped, even behind a holder parked at a gate. A `queuedBehind` row is
re-read when it is next (`staleWaiterReason`): its PR closed or merged, or for
`pr-review` and the fix family a head moved past the one it queued at,
cancels it with the reason (and tells a requester who asked by name) instead
of admitting it.

Two promotion paths:

1. **Event-driven** — `admitNext()` runs whenever a run finishes, parks or is
   re-queued (`DurableBridge.kick`), and in `dispatchWorkflow`'s `finally`.
2. **Periodic sweep** — every 15 s: the bridge's sweep (below), then **TTL
   expiry** of queued runs older than `concurrency.maxQueueWaitMs` (default
   1 hr; env `MAX_QUEUE_WAIT_MS`), measured from `enqueued_at`, which every
   enqueue re-stamps — expired runs go to `cancelled` with a "dropped from
   queue after waiting too long" reason — then an admit pass.

**Settings tightened since queuing cancel the run.** Before admitting a
queued row (a fresh one, or a parked one a gate decision or usage park
requeued, so every resume), admission asks `tightenedRunSettings`
(`src/workflows/run-settings.ts`): the repo is no longer managed (only once an
installation-scoped list has loaded); an autonomous run's repo has Builds off;
or a setting in `SETTING_RULES` is stricter than the run's stored
`context.runSettings` (a gate newly required, a lower fix budget or cost
ceiling, a narrower `retryableClasses`, a lower `autoMergeMaxImpact`, settled
checks newly required or more of them, a less automated `review.trigger`,
drafts newly skipped, more generated paths). Such a run is cancelled with
error `repo settings changed: <which>`, logged, with no GitHub comment (its
queued ack, if any, is deleted). A setting that only loosened changes
nothing: the run continues under its stored values. A check that throws
admits the run.

**The enqueue ack is transient.** A queued dispatch may post "…is queued —
it'll start automatically when a slot frees" and store where it landed (a
GitHub or Jira comment) in `scratch.queuedAck`. Whichever way the run leaves
the queue, admission resolves it: admitted → `retractQueuedAck` deletes it;
TTL-expired → `postExpiryAck` rewrites it in place to the drop notice
(editing adds nothing to the thread and GitHub does not notify watchers on
edits). A Slack-originated run that expires also gets a thread reply.

**The bridge's sweep** (`DurableBridge.sweep`) heals what a crash or a lost
race left behind, for every running durable row: a row with no engine run (a
crash between the CAS and the start) is dispatched again (the start is
idempotent on the row id); a row whose engine run ended unobserved is
finished; a wake still owed to a parked run is re-sent. Before that it runs
the retired-version sweep; after it, the gate timeout and (at most hourly)
retention.

**Boot recovery** (`src/workflows/boot-recovery.ts`) re-stamps the enqueue
clock of every queued row this build owns, so a restart does not expire them
on the first tick. Running and paused rows are left alone: the engine worker
re-claims a running run once its lease lapses, the reconciler heals the row,
and a paused run waits for its decision. Only rows whose `engine` this build
knows are touched (`KNOWN_RUN_ENGINES`), so an older image rolled back over a
newer engine's runs leaves them alone.

**k8s backpressure.** The [Kubernetes sandbox backend](/spec/09-sandbox#kubernetes--kubernetes-backend-in-development)
has no tuned cap of its own — the namespace's `ResourceQuota` is the
authority. Admission runs in a **backpressure mode** there
(`backpressureMode: config.sandbox === "kubernetes"`): it gates on the
sanity fuse `K8S_SANITY_FUSE = 1000` instead of `maxWorkflows` and promotes
one queued run per `admitNext()` call. A turn whose Pod create the quota
rejects ends `stopReason: "error_quota"`, and the kernel parks the run for
capacity rather than failing it: `admit:<step>:quota:<n>` with a `not_before`
backoff (30 s doubling, at most 5 minutes; up to `MAX_QUOTA_RESUMES` = 30
parks per step), then `<step>:resume:<n>` once re-admitted. It is the same
mechanism and numbering as a usage-limit park, so the run's slot goes back to
the queue while it waits (see
[Sandbox → Concurrency](/spec/09-sandbox#concurrency)).

## Terminal transitions — the run store's observers

A run's terminal transition (`succeeded` / `failed` / `cancelled`) is a **persisted** fact, and anything that projects it outward hangs off that fact rather than off an in-memory promise. `WorkflowRunStore` exposes `addTerminalObserver`, notified wherever a run is finished — the bridge's `finish`, the queued-run TTL expiry, the admin cancel, the retired-version and YAML-retirement sweeps — so a projection installed once covers all of them. The contract is strict and stated on the store: an observer is **synchronous, never throws, and never re-enters the store**; any real work is fired and forgotten with a `.catch` attached.

Observers installed at boot: the bridge's own (close pending gates; a `cancelled` row cancels its engine run); the `last-light/review` check (see [Router](/spec/05-router#the-last-lightreview-check-is-a-projection-of-run-state)), bound to the row in `EnqueueRequest.afterCreate`; and **the terminal half of the software-factory stage pipeline** (`src/engine/stage-observer.ts`).

The stage observer is the second and final call site of `advanceStage`. The first is the dispatch gate, which moves the issue onto the stage's `running` label before the run exists. On a terminal transition it maps:

| Run status | Label it advances to |
|---|---|
| `succeeded` | the stage's `on_success` (packaged: `ready-for-human`) |
| `failed` | the stage's `on_failure` (packaged: `agent-blocked`) |
| `cancelled` | the stage's `on_failure` — from the issue's point of view a cancel and a failure are the same fact: the build did not get there and a person needs to look |

**`paused` is structurally unreachable here.** `TerminalRunObserver` is typed to receive only the three statuses above, so a run sitting on an approval gate moves no label: the work is still in flight while a human decides. Every status is named explicitly rather than swept up by an `else`, so a fourth terminal status becomes a compile error instead of a silent mis-labelling.

**It is idempotent with no bookkeeping.** `advanceStage` is naturally idempotent at both ends: re-adding a label the issue already carries is a no-op, and `removeLabel` swallows the 404 that means "already gone".

Three things make it a no-op rather than an error: a run whose stored `context` names no `_stage` (a human-asked build must never acquire stage labels); a `_stage` naming a stage an operator has since removed; and chat-only mode. A degraded advance is logged as a warning but never fails the run.

The bridge's `onFinish` also fails a checklist's still-running step, makes the Jira checklist's final, notifying edit, and sends the completion ping where the surface takes one (Slack), then — for a run started from a chat message (`context.replyOnFinish`) — the `*<workflow>* completed.` / `failed: …` closing line, since a durable dispatch returns `queued` and the dispatcher never posts it. A **failed** run that nothing else reports (no checklist surface, no review check on `scratch.reviewCheck`, not chat-started, and no `failure-note` step of its own recorded) gets the engine's note through the run's poster: "`<workflow>` couldn't finish. The details are on the run's page: <link>." (`failure-note.ts`, #646). The convention is the step name: every built-in that posts its own failure message does it as `ctx.notify("failure-note", …)`, recorded as `notify:failure-note`, and an attempt that failed to post doesn't count. A run with nowhere to post (a scheduled report with no issue) stays silent.

## Retrying a failed run

The dashboard's Retry button and `lastlight workflow retry <id>` start a
**new** run from the failed or cancelled run's frozen input
(`DurableBridge.retry`): same vars, same resolved options, `context.retryOf`
on the new row and `scratch.retriedAs` on the old one, so a double-click
returns the same new run. Steps the old run completed are not carried over;
the new run's workspace policy decides what it finds on disk. A row with no
engine (a pre-cut-over YAML run) is refused.

## taskId scoping

The workspace key is derived from the definition's `policy` at dispatch
(`durableTaskId`, `src/workflows/durable/git-access.ts`) and frozen into the
vars:

```ts
// repoKey = workspaceRepoKey(owner, repo): `<owner>-<repo>` lowercased and
// slugged, plus 10 hex chars of sha256("owner/repo") (the repoCacheVolume shape).
if (number !== undefined && policy.prFixShaped) return `${repoKey}-${number}-fix`;
if (number !== undefined && policy.workspace !== "per-run") return `${repoKey}-${number}-${workflow}`;
return `${repoKey || "slack"}-${number ?? "run"}-${workflow}-${runId.slice(0, 8)}`;
```

The owner is part of the key so same-named repositories under different owners
never share a checkout. Workspaces created under the older owner-less
`<repo>-…` key are not reused; the hourly sandbox sweep removes them by age.

- **One workspace per run.** Every step, loop round and fan-out lane uses the
  same taskId, so files like `.lastlight/issue-42/architect-plan.md` survive
  between steps. Fan-out lanes share the one provisioned workspace; isolation
  between them is by disjoint output paths and a per-step skill bundle.
- **The fix family shares one workspace per PR** (`${repoKey}-${N}-fix`): the
  PR-scoped run lock admits only one of them at a time, and routing between
  `pr-fix` and `dependabot-ci-fix` genuinely varies by how the event arrived.
- **Per-target workspaces** drop the run suffix, so a re-run lands in the same
  directory: `per-target-reuse` refreshes it (`git fetch` + `reset --hard` +
  `git clean -fdx -e node_modules`), `per-target-recreate` deletes it and
  re-clones from the default branch (issue #153). A run marker tells a
  same-run re-provision (preserve) from a different run. It is harness state
  kept OUTSIDE the workspace, at `<sandboxes>-harness/<taskId>/run`
  (`src/sandbox/workspace-state.ts`), beside the sandboxes root and mounted
  into no sandbox; a pre-upgrade `<workDir>/.lastlight-run` is read once
  (no link followed, no FIFO opened, size-capped) and deleted. The fresh-clone
  path clears the workspace's checkpoint manifests, and the reaper removes the
  whole dir with the workspace. A `<workDir>/<repo>` that is not a real
  directory is removed (the link, never its target) and re-cloned before any
  host git runs there.

## pr-review on the kernel

`pr-review` exercises most of the kernel, and two of its parts carry
contracts of their own.

### Posting the review — three app effects

Post-review is three recorded steps, each an app effect over
`handlers/post-review.ts`: `post-review:plan` → `post-review:publish` →
`post-review:ledger`. They run **in process, with no sandbox**.

- **Plan** reads the reviewer's `.lastlight/pr-review/findings.json` for the
  review *content only* (`{ skip?, summary, event, findings[] }`) from the
  host checkout, and supplies every other fact from the run itself: the PR
  number, the base ref, the head SHA and the diff. It anchors each finding to
  a changed line via `src/engine/github/review-poster.ts`, **deriving** the
  line from the finding's verbatim `existingCode` excerpt rather than
  trusting a number the model counted (own hunks → whole head file → a
  *unique* match elsewhere in the diff), demotes off-diff findings to the
  body, and ranks them. A checkout that is not the dispatched head and has no
  commits beyond `origin/<base>` fails the run instead of reviewing the base
  branch (nearform/lastlight#451). The output must be this run's: when the PR
  head tracks anything under `.lastlight/pr-review/` (git `ls-tree` of the
  dispatched head and HEAD, or the PR's own diff without a local checkout),
  plan fails and nothing posts; when neither can answer, it fails too. The
  `units` step also deletes any `findings.json` before the pipeline runs, so
  a failed `site-finalize` leaves no document rather than an older one.
- **Publish** posts one review through `GitHubClient`. It is idempotent: it
  must not re-post the review **this run** posted, which is not the same fact
  as "a review exists on the head SHA" — a maintainer's explicit
  `@bot review` on a head reviewed yesterday is a request for exactly that.
  `resolveReviewPost` (`src/engine/pr-decisions.ts`) tells them apart on the
  review the dispatch snapshot saw: still the same one ⇒ prior, and an
  explicit request overrides it; appeared since ⇒ ours, and nothing overrides
  that. The check runs before **every** POST, including the body-only retry
  after a failed inline POST, so a POST that landed despite an error is not
  followed by a second copy. A genuine failure — missing findings after a
  real review, or a GitHub error surviving the retry — fails the run; a
  legitimate `skip` succeeds without posting.
- **The APPROVE floor** (`approvalHeldBack`): an `APPROVE` becomes a `COMMENT`
  while a human's standing review is `CHANGES_REQUESTED`, or a finding an
  earlier review posted is still open in the ledger. An optional split
  verdict `verdict: { spec, standards }` (honoured only with
  `review.analysis.enabled`) stops an `APPROVE` when either axis is `fail`;
  it never escalates to `REQUEST_CHANGES`. A document marked
  `incomplete: { phase, reason }` is never posted as a clean review.

### The `site-review` fan-out

With `review.analysis.enabled`, the evidence pipeline (`evidencePipeline` in
the port; scripts, gates and policies in `durable/lib/pr-review-analysis.ts`)
runs `survey-units` as the app effect `pr-review:survey-units` (one bounded,
non-agentic model call per unit from the harness, no sandbox; replies cached
under `cache/unit-survey/<owner>/<repo>/`), then `site-review`: **one**
`ctx.sandboxSession` whose branch list is a run-time manifest.

1. `session.step("site-review:manifest")` reads
   `.lastlight/pr-review/sites/branches.json` host-side through
   `hostAgentCwd` and resolves it with the engine's pure
   `resolveDynamicBranches` (`packages/workflow-engine/src/core/dynamic-branches.ts`):
   manifest strings restricted to `[A-Za-z0-9._/-]`, names checked and
   unique, truncated to `max` (16) with a warning. A missing or invalid
   manifest, or a backend whose workspace the harness cannot read
   (`kubernetes`), fails the phase before any branch starts — never the run.
   Zero items is a no-op success.
2. The plan is recorded on `scratch.fanout["site-review"]` through the
   `pr-review:fanout-plan` effect, so the dashboard draws pending branches.
3. Lanes run through `ctx.parallel`, each an agent step
   `site-review_branch_<id>` with the branch's brief appended **last** (its
   `contextFile`, read host-side by `appendPrompt` — so every branch shares a
   byte-identical cacheable prompt head, and the model never resolves a
   path; an unreadable or escaping path appends a loud NOT AVAILABLE notice).
   A branch that died on a provider error (`error_agent`) is re-run once as
   `_retry`.
4. The branches' gate checks run **after the join, sequentially**
   (`_check`), because `InProcessSandbox.runCommand` is a blocking
   `spawnSync` and interleaving would serialise the fan-out on the one backend
   it exists to speed up. A branch whose gate ran and said no is re-run once
   (`_regate`) with the gate's output appended, then gated again.
5. The phase fails only when every branch failed; otherwise failed branches
   are tolerated, because a failed pr-review run leaves the head unassessed
   and the review sweep would re-dispatch a full review.

Concurrency is `min(review.analysis.siteConcurrency, backend ceiling, branches)`
with ceilings `none` 16, `docker` 6, `gondolin` / `smol` / `kubernetes` 1
(`BACKEND_MAX_CONCURRENT`, `handlers/fanout.ts`). A ceiling of 1 runs the
branches as a chain.

## The fix family's push short-circuit

`pr-fix` and `dependabot-ci-fix` share one shape (`durable/lib/fix-loop.ts`):
`diagnose`, then `fix` as an `iterate` loop over the agent with
`until: (output) => output.includes("outcome=pushed tried=")` and
`untilBash: { script: "fix/push-gate.sh" }` (bounded by
`gate.timeoutSeconds`). The harvest of each turn's `DIAGNOSIS_COMPLETE` /
`CI_FIX_COMPLETE` marker and the PR journal is a **turn hook**
(`turnHook: "pr-harvest"`), run inside the agent step with its return
recorded, so a replay never drains the journal twice.

`until` is asked first and a match skips the gate. `outcome=pushed` means
the commit is already on the branch (put there by `github_publish`; see
[Sandbox](/spec/09-sandbox) → "Invariant: the published commit is built by
GitHub, not by git"), and GitHub's checks started against it the moment it
landed — a strictly better authority than a sandbox approximation of CI.
Re-running the local gate then decides only whether to spend another
iteration, and a pushed fix has nothing left to iterate on. Without the
short-circuit a real run (`49c101aa`) pushed at 11:03:31, saw GitHub go fully
green at 11:06:25, and still sat in a fresh container until 11:10:48 running
the same suite a third time.

It fires on `pushed` **only**. `no-change` / `gave-up` pushed nothing, so the
local gate is the only evidence there is, and its red verdict is what earns
the next iteration. The needle carries `tried=` because a rendered
`{{priorAttempts}}` journal line (`… | outcome=pushed gate=green`) also
contains `outcome=pushed`, and `renderAttemptLine` never renders `tried=`.
What this gives up: after a push the harness no longer independently checks
the agent's self-reported `gate=green`; what catches a bad fix is unchanged —
GitHub's checks go red, `pr.checks_failed` re-dispatches the fix family, and
`fix.maxAttempts` / `fix.maxCostUsd` bound the retries.

## Command policy

An agent step (and a fan-out lane) may declare which classes of bash command
its agent may run (issues #403, #404), as `commandPolicy`:

```ts
commandPolicy: { install: "block", "install-scratch": "block", test: "block", host: "block", reason: "…" }
```

- **Classes.** `install` — a package-manager install in the checkout;
  `install-scratch` — an install whose directory is outside it, falling back
  to `install`'s mode when unset; `test` — test runners and the project's
  `test`/`lint`/`typecheck` scripts; `host` — a command reaching outside the
  workspace (a search rooted at `/`, `~` or an outside absolute path, a read
  of a known package location, `PATH=`/`NODE_PATH=` naming an outside
  directory). An absent class is `allow`. The schema is
  `packages/workflow-engine/src/core/command-policy.ts`.
- **Modes.** `allow` runs it. `log` runs it and emits a `command_policy`
  event. `block` refuses it — the model gets `reason` as the tool result —
  and emits the same event, which becomes a log line, a `system` line in the
  transcript and `command_policy.*` span attributes.
- **Enforcement** is agentic-pi's (`packages/agentic-pi/src/command-policy.ts`),
  on every sandbox backend. A pattern guard, not a security boundary.

pr-review's `site-review` lanes and `select` block `install`, `test` and
`host` (`site-review`'s `install-scratch` follows the run's probe mode,
`block` when probes are off); `review` blocks `test` always and `install`
when `review.analysis.enabled` (`reviewCommandPolicy`). For a PR whose head
is not a branch of the base repository (`sameRepoHead`: the dispatch
snapshot's `prState.isFork` is `false` and no `headFetchRef`; a fork or a
missing snapshot is not), `review`'s `install` and the lanes'
`install-scratch` are `block` whatever the config says: installing a fork's
dependencies runs its lifecycle scripts.

## Graphs on the dashboard

The admin Workflows page draws each registered workflow's committed graph,
and a run's view draws the graph of the version it ran under with its
recorded step attempts laid over it (`graph-catalog.ts`; `graph-names.ts`
maps a recorded step name onto its graph node). A registered workflow with no
committed graph is a boot warning and an empty state, never a crash.

## Evals

The eval harness runs the same durable ports in process: `runDurableWorkflow`
(`src/workflows/durable/evals.ts`, exported through `lastlight/evals`) builds
the engine adapter and `DurableRuntime` over a `:memory:` `StateDb`, ticks the
engine until the run is terminal, and returns a report. An eval arm is an
options override. There is no other engine to select.

With `overlayDir` (the evals workspace, an overlay directory) the run's
workflow comes from the same registry the server builds:
`<overlay>/workflows/*.ts` loaded by the boot loader, a same-name file
replacing the built-in, a new name adding one, and the workspace config's
`workflows.<name>:` blocks validated and applied. The boot refusal of an
edited overlay workflow under an unchanged version does not apply (it needs
the hash recorded in a persistent store; an eval run has none). Every result
carries the workflow's stamp instead: `version`, origin, `forkedFrom` and the
loader's source hash, which the scorecard records per case.

## Invariants

- **Workflow code reaches the engine only through the kernel.** No port
  imports OpenWorkflow, reads live config, or touches the database; a new
  capability is a library function, an app effect, or a recorded decision to
  grow the kernel.
- **A step name is a memo key.** Unique per run, deterministic, stable
  across releases unless the graph gate allows the change.
- **Never catch a step failure.** Return failures as values.
- **Options and vars are frozen at dispatch.** A resumed run never re-reads
  config, the repo's `.lastlight/` layer or a prompt from disk; it uses what
  it recorded.
- **The run row is Last Light's; the `ow_*` rows are the engine's.** The row
  follows the engine's snapshot, never the reverse, and only the adapter
  touches `ow_*`.
- **Admission is the only way in.** No run executes without winning the
  `queued → running` CAS, and a decision re-queues a run rather than waking it.
- **Every park checks before it waits.** Signals are not buffered.
- **A side effect that leaves the process is idempotent**, because a retried
  attempt runs its body again.
- **The engine never chains one workflow into another.** A run ends; it does
  not start a successor. The software-factory stage chaining is
  router-mediated: the harness writes a label, GitHub delivers an
  `issues.labeled` webhook, and the router decides from scratch whether that
  label enters a stage, so every hop crosses the router and the dispatch gate
  again.
- **A gated skip keeps the run green.** `failed` is reserved for malfunction.
- **One workspace per run.** Steps, loop rounds and fan-out lanes share one
  taskId; a per-step clone would break every handoff that reads an earlier
  step's output off disk.
- **Approval gates are positive enable**, and a run's map is composed once at
  dispatch.
- **The verdict marker is exact.** A line that is only
  `VERDICT: APPROVED|REQUEST_CHANGES`; the last one outside code fences and
  quotes wins.
- **No credential is ever recorded.** Step outputs and errors pass redaction
  before the codec; options and vars name models, never keys.

## Current implementation

| Piece | File |
|---|---|
| `defineWorkflow`, options resolution | `packages/workflow-engine/src/durable/define.ts` |
| The kernel (`WorkflowContext`) | `packages/workflow-engine/src/durable/context.ts` |
| `DurableStep` port, errors, name guard | `packages/workflow-engine/src/durable/step.ts` |
| Retry defaults, timeouts, middleware chain | `packages/workflow-engine/src/durable/middleware.ts` |
| `reviewLoop`, `iterate` | `packages/workflow-engine/src/durable/lib/` |
| In-memory engine, `workflowTest`, conformance | `packages/workflow-engine/src/durable/testing/` |
| Template engine, verdict, outcome classifiers, dynamic branches | `packages/workflow-engine/src/core/` |
| The built-in workflows | `apps/server/workflows/*.ts` (registry `src/workflows/durable/registry.ts`) |
| Port helpers (phases, notes, fix loop, pr-review pipeline) | `apps/server/src/workflows/durable/lib/` |
| OpenWorkflow adapter | `apps/server/src/workflows/durable/engine/openworkflow-engine.ts` |
| Runtime (register, start, per-execution context) | `apps/server/src/workflows/durable/runtime.ts` |
| Per-run services | `apps/server/src/workflows/durable/services.ts`, `git-access.ts`, `sessions.ts`, `prompts.ts`, `repo-assets.ts` |
| Middlewares, projection, telemetry | `apps/server/src/workflows/durable/{middleware,projection,telemetry}.ts` |
| Checkpoints and workspace rebuild | `apps/server/src/workflows/durable/{checkpoint,workspace}.ts` |
| Run lifecycle (enqueue, admission branch, parks, decisions, sweeps, retry) | `apps/server/src/workflows/durable/bridge.ts` |
| Retired versions; engine-less rows at boot | `apps/server/src/workflows/durable/{retired-versions,engine-less-runs}.ts` |
| Checklist, notifications | `apps/server/src/workflows/durable/{checklist,notify}.ts` |
| Boot wiring | `apps/server/src/workflows/durable/boot.ts` |
| Committed graphs; dashboard graph catalog | `apps/server/workflow-graphs/`, `apps/server/src/workflows/durable/graph-catalog.ts` |
| Built-in source snapshots (fork, `--upstream-diff`) | `apps/server/workflow-sources/`, `apps/server/scripts/workflow-sources.ts` (`sources`) |
| Overlay workflow check (in the image) | `apps/server/src/workflows/overlay/check.ts`, `check-cli.ts` (`lastlight-workflows`) |
| Overlay workflow graphs | `packages/cli/src/workflow-graph-cli.ts` → `<overlay>/workflow-graphs/` |
| Graph generation and the compatibility gate | `apps/server/scripts/workflow-graphs.ts` (`graphs`, `graphs:check`) |
| Durable lint | `apps/server/scripts/lint-durable-workflows.mjs` |
| Workflow catalog + boot validation | `apps/server/src/workflows/catalog.ts`, `catalog-validate.ts` |
| Target policy, PR scope | `apps/server/src/workflows/target-policy.ts`, `pr-scope.ts` |
| Concurrency cap + admission; boot recovery | `apps/server/src/workflows/admission.ts`, `boot-recovery.ts` |
| Approval composition | `apps/server/src/workflows/run-approval.ts` |
| Terminal-transition stage observer | `apps/server/src/engine/stage-observer.ts`, `stage-advance.ts` |
| BlobStore | `apps/server/src/storage/` |
| Cron loading | `packages/shared/src/workflow-loader.ts`, `packages/shared/src/cron-schema.ts`, `apps/server/src/cron/` |
| Evals entry | `apps/server/src/workflows/durable/evals.ts` |

## Rebuild notes

- **Own the step interface, not the engine.** Three methods (`run`,
  `waitForSignal`, `sleep`) plus a handful of run-level operations are all a
  workflow needs from a durable engine. Keep the engine behind them and prove
  each adapter with one conformance suite; then an engine swap is an adapter,
  not a rewrite.
- **Record results, not positions.** Durable replay needs only "what did step
  `X` return"; it never needs a "current phase" pointer. Resume falls out of
  replay, and so do loops: the loop variable is ordinary control flow.
- **Freeze inputs at dispatch.** A run that can park for days must not resume
  under different config, prompts or scripts from the ones its recorded steps
  saw. Snapshot them with the run.
- **Keep admission outside the engine.** The cap, the queue, approvals and
  cancel are product behaviour; the engine's job is memoization and parking.
  The bridge between them should be a small set of rules (born queued, a park
  hands the slot back, a decision re-queues, the row follows the engine).
- **Treat step names as a public contract.** They are memo keys, ledger rows,
  dashboard nodes and test fixtures at once. Lint them, pin them, and gate
  their changes on whether a parked run could see them.
- **A workspace is a cache.** Anything a parked run needs to continue must be
  rebuildable from durable storage; the disk only makes it faster.
- **Verdict and completion markers are an interface.** They are the contract
  between prompts and code; parse them in one place (`parse`), and keep them
  exact.
