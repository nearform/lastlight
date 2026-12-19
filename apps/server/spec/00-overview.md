---
title: "Overview"
order: 0
description: "Architecture, glossary, and rebuild checklist for Last Light. A re-implementation in any stack starts here."
---

Last Light is a GitHub repository maintenance agent. External systems
(GitHub App webhooks, Slack, CLI, cron, the admin dashboard) emit events;
a normalization layer turns each into a canonical `EventEnvelope`; a
deterministic router decides which workflow to run; the durable workflow
engine executes its steps, each agent step calling out to an agent runtime
(`agentic-pi` for sandboxed steps, `pi-ai` in-process for chat). Every
step writes to a relational state database — SQLite by default, Postgres
(including Neon) on opt-in — plus a per-session JSONL event log that the admin
dashboard reads.

The rest of this spec breaks the system down one layer at a time. Start
on this page for the picture and the vocabulary; jump to the component
pages for the contracts and schemas needed to reimplement each piece.

> **A note on the runtime.** Sandboxed work runs through `agentic-pi`
> (a Node library that supervises sandboxed agent sessions); the chat
> path runs `pi-ai` in-process (a lighter, sandbox-free library suited
> for low-latency conversations). Both are independent of the LLM
> provider — Anthropic, OpenAI, and OpenRouter all work, selected per
> task via [Configuration](/spec/02-configuration). An earlier version
> of Last Light used OpenCode; references to it in older code comments
> are historical.

## Glossary

The terms used across this spec, in dependency order.

- **EventEnvelope** — the normalized event passed from connector to
  router. Same shape regardless of source (GitHub webhook, Slack message,
  CLI invocation, cron tick, dashboard trigger). Carries `type`, `source`,
  `sender`, `repo`, optional `issueNumber`/`prNumber`, `body`, `title`,
  `labels`, `authorAssociation`, the raw payload, and a `reply()` callback
  the engine uses to post back. Full schema in [Event Model](/spec/04-event-model).
- **Workflow** — a durable TypeScript function, `defineWorkflow({ … })`,
  under `apps/server/workflows/`. Every behaviour (build,
  triage, review, explore, health, answer — a question answered directly
  without a PR — verify, qa-test, demo) is one. It runs on
  [OpenWorkflow](https://github.com/openworkflowdev/openworkflow), embedded
  over Last Light's own database: each step's result is recorded, so a run
  resumes after a crash or a deploy. Full contract in
  [Workflow Engine](/spec/06-workflow-engine).
- **Workflow Run** — one execution of a Workflow against a triggering
  event. Persisted in the `workflow_runs` table with `status` of
  `queued` (held behind the global concurrency cap), `running`, `paused`,
  `succeeded`, `failed`, or `cancelled`. Resumable across process restarts
  and deploys by replaying its recorded steps.
- **Step / phase** — a step is one recorded unit of a workflow: an agent
  turn (`ctx.agent`), a deterministic sandbox command (`ctx.bash`), host-side
  TS (`ctx.step`), a message (`ctx.notify`) or a park point
  (`ctx.approval`, `ctx.admit`). A phase is one stage with its own
  checklist row and messages — a step or a loop of steps such as
  `reviewer_fix_1`, `reviewer_recheck_1`.
- **Execution** — one agent session or command: a single step running, or a single
  chat turn. One row in the `executions` table with tokens, cost, stop
  reason, and a pointer to the JSONL event log for that session.
- **Skill** — a directory under `skills/<name>/` containing a `SKILL.md`
  (with mandatory `name` + `description` frontmatter) plus optional
  `scripts/` / `references/` / `assets/`. An agent step names
  `skills: [a, b, …]`; the executor stages
  each into a per-step bundle at
  `<workspaceRoot>/.lastlight-skills/<step>/<name>/` (a sibling of any
  checked-out repo, never in its git tree) and maps it to the agent via
  pi's `--skill`/`skillPaths`, which surfaces them as an XML catalogue in
  the system prompt. The agent reads each SKILL.md on demand via its
  `read` tool — pi's progressive-disclosure model. `prompt` and
  `skills` can coexist on the same step.
- **Profile** (`GitAccessProfile`) — one of `read`, `issues-write`,
  `review-write`, `repo-write`. Determines which scopes the GitHub App
  installation token receives for a given workflow's sandbox. A triage
  run literally cannot push code.
- **Sandbox** — the isolated environment one agent session runs in. Two
  backends: `docker` container (the default, and the production backend) and
  `gondolin` (QEMU micro-VM, local development only).
  Both apply a default-deny network egress policy and receive only a
  scoped GitHub token, never the App PEM. Last Light puts the agent
  runtime *itself* inside this boundary (the agent-in-sandbox model),
  not just its tools — so the egress, token, and filesystem limits apply
  at the process edge rather than per tool call. See
  [Sandbox](/spec/09-sandbox).
- **Session** — the agent runtime's per-execution conversation,
  identified by an `agentSessionId`. The same id appears in the
  `executions` row and in the JSONL filename of the session's event log,
  making the two views joinable.
- **Agent context** — the persona + rules layer concatenated
  from `agent-context/*.md` (`soul.md`, `rules.md`, `security.md`).
  Handed to the sandbox agent as text at session start (where a workspace-root
  `AGENTS.md` would sit in its context files); also injected into the
  chat path's system prompt.
- **Deployment overlay** — the operator's private `instance/` directory
  (`$LASTLIGHT_OVERLAY_DIR`): a `config.yaml` layered over the packaged
  defaults, plus asset overrides (`workflows/`, `workflows/prompts/`,
  `skills/`, `agent-context/`) that win by logical name. See
  [Configuration](/spec/02-configuration).
- **Per-repository config layer** (`.lastlight/`) — a *managed repo's* own,
  bounded override of config and assets for runs against itself. Same on-disk
  shape as the overlay, always read from the repo's **default branch** (never a
  PR head), bounded by the operator's `repoConfig` block, and applied last:
  `default → overlay → env → repo`. See [Configuration](/spec/02-configuration).
- **Approval gate** — a pause point (`ctx.approval`) a workflow reaches
  when the gate is enabled for the run. The run parks with `status: paused`
  and a row in `workflow_approvals`, holding no process. The user resolves
  it via GitHub comment, Slack (a typed `approve` / `reject` in the thread, or
  the Approve / Reject buttons), or the dashboard; the run
  re-queues and replays to the gate with the decision.
- **Reply gate** — a softer pause used by the explore workflow's Socratic
  loop. The agent posts a question, the run pauses, the next maintainer
  comment is fed back as the next loop iteration's input.

## Rebuild checklist

A re-implementation in any stack must provide all of the following. Each
item links to the page where its full contract lives.

- [ ] An HTTP receiver for GitHub webhook payloads with HMAC signature
      verification — see [Integrations §3.1](/spec/03-integrations)
- [ ] A Slack socket-mode client (or alternative chat surface) for
      messaging — [Integrations §3.2](/spec/03-integrations)
- [ ] A CLI entrypoint that dispatches workflows for ad-hoc runs —
      [Integrations §3.3](/spec/03-integrations)
- [ ] A cron tick that fans out one dispatch per managed repository —
      [Integrations §3.4](/spec/03-integrations)
- [ ] An `EventEnvelope` normalizer per integration that produces the
      canonical shape — [Event Model](/spec/04-event-model)
- [ ] A deterministic router with a single LLM call for build-intent
      classification on `@`-mention comments — [Router](/spec/05-router)
- [ ] A durable workflow engine: recorded steps with explicit names,
      replay on re-entry, parking on approvals and capacity, cancel, and
      versioning — behind a small step port so the engine can be swapped —
      [Workflow Engine](/spec/06-workflow-engine)
- [ ] Workflow definitions as code over a closed kernel, with loops
      (max-count + until-condition), approval + reply gates, and fan-out
      as library functions — [Workflow Engine](/spec/06-workflow-engine)
- [ ] A template engine for step prompts with run-variable and scratch
      resolution — [Phases & Prompts](/spec/07-phases-and-prompts)
- [ ] A skill staging mechanism — declared skills materialised into a
      per-step bundle at `<workspaceRoot>/.lastlight-skills/<step>/<name>/`
      (a sibling of any checked-out repo) and mapped to the agent via
      `--skill`/`skillPaths` so the runtime surfaces them via progressive
      disclosure — and an agent-context layer (injected as a context file) —
      [Skills](/spec/08-skills)
- [ ] An isolated agent runtime per session with default-deny network
      egress and SSRF protection against cloud-metadata endpoints —
      [Sandbox §9.1–§9.3](/spec/09-sandbox)
- [ ] GitHub App installation token minting with per-run profile
      downscoping. The App PEM never reaches the sandbox —
      [Sandbox §9.4](/spec/09-sandbox)
- [ ] Provider-agnostic LLM routing inside the sandbox (Anthropic /
      OpenAI / OpenRouter) — [Sandbox §9.5](/spec/09-sandbox)
- [ ] A persistent store with tables for executions, workflow runs,
      approvals, messaging sessions/messages, plus a per-session JSONL
      event log. The split between resume-state and event-log is
      load-bearing — [State](/spec/10-state)
- [ ] An in-process chat runtime distinct from the sandboxed path, for
      low-latency replies with read-only GitHub tools — [Chat](/spec/11-chat)
- [ ] An admin dashboard that reads the persisted state and exposes
      resume controls
- [ ] Crash recovery: a `running` run is re-claimed when its lease lapses,
      a `paused` one waits for its decision, and queued ones keep their place — [Harness](/spec/01-harness)
