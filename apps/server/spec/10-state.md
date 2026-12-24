---
title: "State"
order: 10
description: "The relational tables for resume substrate — SQLite by default, Postgres (including Neon) on opt-in — and the per-session JSONL event log for agent transcripts. The split rule: what goes where, why, and how the dashboard reads both."
---

## Purpose

State is split deliberately between two stores:

- **A relational database** — the resume substrate. Indexed, mutable,
  small. Tracks what's running, what's paused, what to do next.
  **SQLite** (`$STATE_DIR/lastlight.db`) is the default and needs
  nothing running; a `postgres://` URL in `DATABASE_URL` selects
  **Postgres** instead — self-hosted, managed (RDS / Cloud SQL /
  Supabase) or serverless (**Neon**). Both are supported production
  stores; see "Dialect posture" below.
- **JSONL** (per-session files under
  `$STATE_DIR/agent-sessions/projects/`) — the event log. Append-only,
  large, streamable. Captures every event the agent emitted, in order.

The split rule is load-bearing: unbounded text never lands in
`workflow_runs` blobs. Large LLM outputs live in JSONL or in
`executions.output_text` (a row the run links to), never inlined
into the resume state read by every dashboard query.

## State tables

The schema is **declared in Drizzle**, not in DDL: `src/state/schema/sqlite.ts`
is the source of truth for twenty-two tables, with `src/state/schema/pg.ts` as its
name-parity Postgres mirror (see "Dialect posture" below). Eighteen are Last
Light's; the other four (`ow_workflow_runs`, `ow_step_attempts`,
`ow_workflow_signals`, `ow_workflow_schedules`) belong to OpenWorkflow, the
durable-workflow engine (#435) — see "The `ow_*` tables" below. The per-table stores
in `src/state/*-store.ts` operate on them; `src/state/db.ts` wires the stores
together. All rows are append-only unless marked mutable. Migrations are
additive and **journaled** — see "Migrations".

The DDL blocks below are illustration, kept because they read better than the
TypeScript, and are written in the **SQLite** dialect because that is the
default deployment. The authoritative rendering is the generated baseline,
`apps/server/drizzle/sqlite/0000_baseline.sql` (and its `drizzle/pg/` mirror);
when the two disagree, the generated file is right. Table and column names are
identical on both dialects — only the column *types* differ (jsonb-vs-text,
boolean-vs-integer), which is the point of the parity test.

### `executions`

One row per phase execution (sandbox) or chat turn. The bridge between
the resume state and the JSONL.

```sql
CREATE TABLE IF NOT EXISTS executions (
  id TEXT PRIMARY KEY,
  trigger_type TEXT NOT NULL,           -- "webhook" | "cron" | "chat" | "api"
  trigger_id TEXT NOT NULL,             -- issue URL, Slack thread id, etc.
  skill TEXT NOT NULL,                  -- "workflow-name:phase-name" or "chat"
  owner TEXT,                           -- GitHub org/user; composes owner/repo
  repo TEXT,                            -- BARE repo name (path-safe segment)
  issue_number INTEGER,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  success INTEGER,                      -- 1 | 0 | NULL (still running)
  error TEXT,
  turns INTEGER,
  duration_ms INTEGER,
  session_id TEXT,                      -- agentic-pi session id; key into JSONL filename
  cost_usd REAL,
  input_tokens INTEGER,
  cache_creation_input_tokens INTEGER,
  cache_read_input_tokens INTEGER,
  output_tokens INTEGER,
  api_duration_ms INTEGER,
  stop_reason TEXT,
  workflow_run_id TEXT,                 -- → workflow_runs.id
  output_text TEXT,                     -- large final assistant text for loop iterations
  triggered_by TEXT,                    -- actor login/handle (joins users.login)
  trigger_actor_type TEXT,              -- github | slack | cli | cron | admin | system
  cpu_seconds REAL,                     -- sandbox cgroup CPU time; NULL = not measured
  peak_memory_bytes INTEGER,            -- sandbox cgroup memory.peak (bigint on Postgres)
  memory_limit_bytes INTEGER,           -- sandbox cgroup memory.max; NULL = unlimited
  transcript_path TEXT,                 -- <projectSlug>/<sessionId>.jsonl, relative to projects/
  model TEXT                            -- provider/model the phase resolved; NULL = unknown/legacy
);

CREATE INDEX idx_executions_trigger      ON executions(trigger_type, trigger_id);
CREATE INDEX idx_executions_skill        ON executions(skill, started_at);
CREATE INDEX idx_executions_workflow_run ON executions(workflow_run_id, skill);
CREATE INDEX idx_executions_session      ON executions(session_id);
CREATE INDEX idx_executions_started_at   ON executions(started_at DESC);
```

**The dashboard's session list is a query, not a directory walk.** The
Sessions tab lists from `executions` (`listSessions`: one row per
`session_id`, newest first, chat excluded, only rows with a recorded
transcript — a NULL one would 404 when opened) and opens a transcript through the
row's `transcript_path`, so no request path ever lists `projects/`. It used to:
every 3 s per open tab it `readdir`+`stat`-ed every transcript and parsed
hundreds of them, which at ~39k transcripts in ~700 project dirs pinned the
event loop (11 s `/health`). The path is recorded with the session id
(`recordSessionId(id, sessionId, transcriptPath)`) by every transcript writer;
rows that predate the column are filled by a background boot pass
(`admin/transcript-index.ts` — one async names-only listing, then batched
UPDATEs), and a row it still cannot match stays NULL and is re-checked next
boot — which is also how restoring archived transcripts works. A NULL row
opened directly falls back to one `findSession` scan and writes the path back.
`model` is recorded at `recordStart` so the list needs no transcript parse.

**Writes are announced, not polled for.** `StateDb.changes` (`state/change-signal.ts`)
is an in-process emitter: `ExecutionStore` emits `executions` and
`WorkflowRunStore` emits `runs` after each mutating method (one list per store,
via `emitAfter`). The dashboard's SSE streams (`admin/change-stream.ts`)
re-read only when a topic they care about fires, debounced 250 ms, with a 25 s
heartbeat and a 60 s safety refresh for what no write announces (a container
dying). The signal has no payload, so it can't leak around per-caller
visibility. Single-process only — several replicas on one Postgres would need
LISTEN/NOTIFY; until then the safety refresh keeps them correct, just slower.

**Token and resource totals.** Every roll-up — `dailyStats` / `hourlyStats`
(the dashboard's Stats panel) and the per-run `totalTokens` on the run list —
counts tokens as `input + output + cache_read + cache_creation`. Cache writes
are counted because providers disagree on where the uncached prompt prefix
lands: Anthropic reports it as `cache_creation_input_tokens`, OpenAI-compatible
providers (OpenCode Zen's GLM / Kimi / DeepSeek) as `input_tokens`. Leaving the
write bucket out made an Anthropic run look almost input-free and an
open-model run input-heavy for the same work. `cpu_seconds` rolls up as a SUM
(per bucket and per run, `totalCpuSeconds`); `peak_memory_bytes` as a **MAX**
per bucket — the useful sizing number is the biggest single sandbox, never a
sum. Both are NULL for backends that can't measure (see
[Sandbox → Resource usage](/spec/09-sandbox#resource-usage)); a NULL
contributes nothing, never a zero.

`output_text` is *only* populated when a loop iteration's
`scratch.<key>.lastOutputExecutionId` points at this row. The full
event stream lives in the JSONL; `output_text` is the cached final
assistant message the next iteration needs to read without rehydrating
the full conversation.

### `workflow_runs`

One row per workflow dispatch. The resume substrate.

```sql
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  workflow_name TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  owner TEXT,                                  -- GitHub org/user; composes owner/repo
  repo TEXT,                                   -- BARE repo name (path-safe segment)
  issue_number INTEGER,
  current_phase TEXT NOT NULL,
  phase_history TEXT NOT NULL DEFAULT '[]',   -- JSON array of completed phases
  status TEXT NOT NULL DEFAULT 'running',     -- queued | running | paused | succeeded | failed | cancelled
  context TEXT,                                -- immutable trigger context (JSON)
  scratch TEXT,                                -- mutable phase-to-phase state (JSON)
  node_statuses TEXT,                          -- DAG node status map (JSON)
  restart_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,                     -- the run's REAL start (durations, feedback attribution)
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  triggered_by TEXT,                           -- ORIGINAL trigger's actor (joins users.login)
  trigger_actor_type TEXT,                      -- github | slack | cli | cron | admin | system
  engine TEXT,                                 -- owning workflow engine: 'durable'; NULL = a pre-cut-over YAML run
  enqueued_at TEXT,                            -- admission queue clock; re-stamped on every enqueue, read by the TTL sweep (NULL = never queued / pre-#519)
  not_before TEXT,                             -- a queued run is not admitted before this (usage-limit reset, #497); NULL = now
  admit_priority INTEGER NOT NULL DEFAULT 0,   -- queue order, higher first; >0 = resuming started work, never TTL-expired (#435)
  durable_run_id TEXT,                         -- the OpenWorkflow run backing a durable row (#435); write-once
  wake_signal TEXT,                            -- a signal owed to a durable run, delivered after admission (#435)
  wake_data TEXT,                              -- its payload (JSON)
  engine_version TEXT,                         -- <engine>@<version> that created the durable run (#435)
  admitted_at TEXT                             -- first admission (or creation as running); set once, never re-stamped; gates the start observers
);

CREATE INDEX idx_workflow_runs_trigger      ON workflow_runs(trigger_id, status);
CREATE INDEX idx_workflow_runs_status       ON workflow_runs(status);
CREATE INDEX idx_workflow_runs_started_at   ON workflow_runs(started_at DESC);
CREATE INDEX idx_workflow_runs_name_started ON workflow_runs(workflow_name, started_at DESC);
```

`scratch` is the only mutable JSON. `context` is set on creation and
never changed. `phase_history` is a JSON array the run's projection appends
to as steps complete. `restart_count` was the YAML runner's crash-loop circuit
breaker; the durable path does not read it (a crashed durable run is
re-claimed by the engine worker once its lease lapses — see
[Workflow Engine](/spec/06-workflow-engine#replay-and-resume)). `not_before` is
set by a capacity park (`ctx.admit`, through `requeueForAdmit`) — in practice an
agent step that hit a model provider's usage limit (`stopReason:
usage_limit`): admission skips the run until then, its queue-wait TTL counts
from `max(enqueued_at, not_before)`, and admitting it clears the column. The
requeue re-stamps `enqueued_at` and keeps `started_at` (#519); a run paused at
a gate has none, because only a running run is requeued with one. It is never earlier than five
minutes after the requeue nor later than seven days (the reset is parsed from
the session transcript), and an hour out when the reset time is unknown.

**Per-repository config on the row.** `context.models` / `context.variants` are
the run's **effective** maps — the target repo's `.lastlight/lastlight.yml`
already folded in (see [Configuration](/spec/02-configuration)). When a repo
layer applied, `context.repoConfig` additionally carries a `RepoConfigRunRecord`:
`repo`, `defaultBranch`, `treeSha`, `fetchedAt`, `applied` (only the leaves whose
provenance is `repo` — models / variants / approval / disabled, plus the clamped
leaves it won in the `fix` / `dependencies` / `review` policy blocks), `assets`,
and `warnings`. A resume re-clamps the recorded policy leaves against the
operator's blocks *today* (`clampRepoPolicyLeaves`, the dispatch sanitizers):
a leaf still within bounds is kept, so a budget the operator has since
loosened doesn't retroactively widen the run, and a leaf the operator's new
ceiling undercuts is dropped, so the tighter operator value binds the resumed
run. Every execution also re-checks the recorded leaves against the operator's
`repoConfig` policy *today* (`appliedUnderCurrentPolicy`): with `enabled: false`
every applied leaf, the services and the asset tree are dropped; otherwise the
model / variant / approval / autonomy-gate / disabled / notification / sandbox
leaves go back through the dispatch sanitizer (`allowKeys`, `allowedModels`), a
block whose key is no longer allowed is dropped, and `allowAssets: false` drops
the asset tree and the run's composed agent-context snapshot. `context.runSettings` (`run-settings.ts`) records the ceilings the run was
dispatched under (effective approval map, fix budgets, dependency merge
bounds, review trigger / drafts / generated paths); admission compares them
with the repo's current settings (see [Workflow engine](/spec/06-workflow-engine)). It is *persisted* rather than re-derived on read because the layer is
TTL-cached and mutable: by the time anyone asks why a run picked a model, the
repo's default branch may have moved on. **Resume reads this record instead of
re-resolving**, so an edit made while a run was paused/queued/dead can't
retarget it mid-flight. Asset-level drops discovered while running (a repo
`agent-context/*.md` ignored because a higher-trust layer owns that basename)
land on the mutable side, at `scratch.repoConfig.assetWarnings`; a resume that
could not restore the repo's unpacked asset tree records
`scratch.repoConfig.restoreWarnings`.

**The PR snapshot on the row.** For a PR-scoped workflow (`pr-fix`,
`dependabot-ci-fix`, `dependabot-pr-merge`, `pr-review`), `context.prState`
carries the whole `PrState` resolved at dispatch (see the
[dispatch gate](/spec/05-router#the-pr-scoped-dispatch-gate)) — verbatim, not
scattered leaves. Two reasons. **Forensics:** the run detail panel can show the
decision that was actually taken *and* the inputs that produced it, long after
the live state has moved on; a re-derivation at read time would answer a
different question. **The state machine reads it back:** the next dispatch for
that PR loads the previous run's snapshot to compute `attempt` (unchanged head,
or a head *we* authored, means the same problem and the counter advances;
anyone else's push resets it to 1), to carry `escalatedAtSha` and
`intervention` forward — which is what makes `requires-human` a notification
rather than a state, since a maintainer's push or a recorded retry clears the
guard with no label edit — and to answer "have we already assessed this exact
head SHA?". So the escalation record costs no new table, no extra API call and no
label mutation. Rows written before the snapshot existed are tolerated: a bare
`context.headSha` is honoured as a one-field snapshot, so the per-SHA dedup keeps
working across the upgrade instead of re-assessing every open PR once.

`intervention` is the newest of those folded fields and the only one recording
**human intent** rather than a fact about the pull request:
`{ at, atSha, via: "comment" | "label" | "api", by?, note? }` — the last time
somebody told us to try again (see
[Router](/spec/05-router#un-sticking-an-escalated-pr--the-three-retry-surfaces)).
It is re-sanitized on read as well as on write, exactly as `notes` is, so a row
written by an older build cannot carry a `note` past today's rejection rules; and
`by` / `note` are for display and for the journal only — no decision function
reads either. A retry that is folded forward and found to be *new* re-arms the
attempt counter and the cost baseline and clears `escalatedAtSha`; the record is
what makes that re-arm once-only, since the next dispatch reads the same
intervention back and does not re-arm again.

**The marker harvest on the row.** The snapshot is written at *dispatch*, before
any phase runs, so what the run then *concluded* cannot live there. For the fix
family, the `pr-harvest` turn hook (run inside each agent step, its return
recorded, so a replay never harvests twice) parses each turn's
`DIAGNOSIS_COMPLETE` / `CI_FIX_COMPLETE` marker and merges it into
`scratch.fixMarkers` — the run's
mutable side — where the next dispatch reads it back off the same
`latestForTrigger` row to derive `attempt`, `flakyDeferrals` and
`priorAttempts` (see the
[dispatch gate](/spec/05-router#the-pr-scoped-dispatch-gate)). It rides the
existing row and the existing query: no new column, no second write path.
Because the hook runs inside the step, a fix run that parked or was picked back
up after a restart harvests exactly once per turn, whichever execution ran it.
Presence of the
`fixMarkers` key, not of a marker inside it, is what distinguishes "the harvest
ran and the agent emitted nothing" from a row written before the harvest
existed; the latter falls back to the `diagnose` ledger row, which cannot exist
without the marker having been emitted.

**The journal rides the same hook.** The markers are the only thing an agent
can leave behind *in its output*; the **PR journal** is the only thing it can
leave behind by choosing to. It travels the workspace instead: the agent
appends one line per note to `.git/lastlight-notes` in the checkout, and the same
`pr-harvest` hook drains the file — reading it and deleting it, so it is a
per-phase outbox rather than an accumulator — into `scratch.fixMarkers.notes`,
where the next dispatch folds it onto `PrState.notes`. One hook and one scratch
namespace on purpose: a second hook is a second thing to wire and to forget. Unlike the markers the
journal is open to *every* PR-scoped workflow, gated on the run carrying a
`context.prState` (which is precisely what makes a run PR-scoped), so
`pr-review` reads what `dependabot-ci-fix` learned. The file lives inside the
**checkout's own `.git/`** on every backend, which git never walks, so it cannot
be committed into the target repo whatever the agent's `git add -A` does — see
[Sandbox](/spec/09-sandbox). Bounds, kinds, staleness and the trust rules are
in the [dispatch gate](/spec/05-router#the-pr-scoped-dispatch-gate).

**The push gate rides it too.** The fix loop's gate — `.git/lastlight-verify.sh`,
written by the agent for itself — is *read* by the same harvest onto
`scratch.fixMarkers.verifyScript` (bounded at 8 KiB, head kept), for the fix
family only. A read, not a drain: unlike the journal this file is the live gate
the next loop iteration runs, and removing it would disarm the loop the harvest
is reporting on. The last non-null reading stands, since the gate is reset once
per *attempt* rather than per phase. 09-state-machine.md §S1 calls this "the most
useful debugging artifact in the fix loop": the gate is the one input to a fix
run that nothing else records, the workspace is reset before the next attempt,
and the script's contents are deliberately never validated — recording it is
what lets a human see the problem instead of guessing at it. The admin run
detail panel renders it beside the snapshot. Inert on the kubernetes backend,
where the harness has no filesystem access to the PVC — the same narrowing the
journal carries there.

**The escalation row.** Almost every row here is created by
`runSimpleWorkflow` and describes a run that executed. One is not: when the
[dispatch gate](/spec/05-router#escalation--the-skips-that-are-not-silent)
refuses a PR *terminally* — attempts exhausted, cost budget exhausted, or a
last diagnosis outside `fix.retryableClasses` — it writes a row for the
refusal itself, under the workflow it declined to run, with no phases and
`context.escalation = { case, reason, at }` beside the snapshot. This is not
bookkeeping: `escalatedAtSha` is read back off the *prior run's*
`context.prState`, and a dispatch-time skip writes no row at all, so an
escalation that recorded nothing would never persist it — the `escalated:`
guard would never bind, and every subsequent event on the same dead PR would
escalate again, re-applying the label and posting the comment once per event.
The row is written **before** the label for the same reason (row-then-crash
leaves a record with no label, which is quiet; label-then-crash leaves a
`requires-human` nothing in the code can see), and is recorded **`succeeded`**:
`failed` is reserved for malfunction, and a correct-but-stopped outcome recorded
`failed` would post `messages.on_failure`, offer a Retry that cannot succeed, and
pollute the cost/failure stats.

**The retry row** (`current_phase = "retry-requested"`) is the second row of
that kind, and the mirror image of the first: it records a human's ask that
produced **no** run, so the ask is not lost when the gate then skips for an
unrelated reason (`upstream-broken` — the base is red at the moment somebody
asks). Same shape and same ordering as the escalation row, `succeeded`, with
`context.intervention` beside the snapshot, `trigger_actor_type = "system"`
(the harness recording a fact, not a person's run) and `triggered_by` set to
whoever asked. It is idempotent: `recordIntervention` refuses when the prior
PR-scoped row already carries the same intervention, which is what makes it safe
on a route that fires per cron tick. A retry that *does* dispatch needs no row —
the dispatched run's own `context.prState` carries the intervention.

This row is the one `succeeded` row that must **not** count toward the per-head
`already-assessed` dedup (`assessedHeadShaByWorkflow` skips it): it records a
dispatch that did not happen, and it carries the intervention forward, so
counting it would make the row written to *defer* an ask read as having served
it.

**The autonomy budget reads are three queries over this table and the ledger, resolved together.** `countRunsForRepoSince(workflowName, repo, sinceIso)` is the one method added for them: a `COUNT(*)` over `(workflow_name, started_at >= since)` with the repo pair as a residual filter, answering "how many builds has this repo started today?". It deliberately counts **every status** — a build that failed still spent the repo's allowance, and a repo whose builds keep crashing is exactly where an unbounded retry loop is most expensive. It matches the repo through the same `repoMatchClause` the rest of the store uses (the column pair *and* the legacy `owner/repo`-in-`repo` shape), because dropping a row from a filter is the failure mode that hides things silently. Beside it the gate reads `listActive()` (filtered to the stage's workflow and `context._autonomous === true`, for the concurrency ceiling) and `executions`' `dailyStats(1)` / `repoCostSince(...)` for spend. All of them take the same resolved midnight-UTC instant, so two reads cannot straddle the boundary and answer about different days. No schema change was needed for any of it. See [Router](/spec/05-router#the-build-dispatch-gate).

**Why a FAILED run's reason comes from `executions`, not from `workflow_runs`.** The board puts a short explanation under a FAILED card, and `workflow_runs` has no `error` column — but the two obvious substitutes are both traps, so `failureReasonsForRuns(runIds)` reads the ledger instead (one batched query over `idx_executions_workflow_run`, newest failed row per run, and only for the runs that actually failed). `workflow_runs.context.error` is the run's outcome summary, but the YAML engine overwrote it with the bare literal `"BLOCKED"` on the guardrails path, so it cannot be trusted across the run history. And `phase_history` records only the phases that completed (a BLOCKED verdict *returns* a failed outcome rather than throwing, and the blocked step defers its phase entry), so it would confidently name the last phase that SUCCEEDED. The ledger is the one place that keeps both the failing phase and its sentence, because the port's `ctx.notify(…, { step, ledger: "failed" })` has `markLatestAsFailed` stamp the rule's message on the exact row that blocked. The distinction it buys is the whole point: on the bootstrap path, "blocked by guardrails" and "crashed" are otherwise the same red band. Note the query compares `success` as a **bound** false, for the dialect reason `markLatestAsFailed` documents.

**`latestForTriggers` is the pipeline board's join, and it is one query.** The plural of `latestForTrigger`: given the `owner/repo#N` trigger ids of every card on screen it returns a `Map<triggerId, WorkflowRun>` of each subject's most recent run — one `inArray(trigger_id, …)` ordered `started_at DESC`, first row per trigger wins, chunked at 200 ids so a wide scope cannot build a statement with thousands of bound parameters. It selects the **light column set** and never `context` / `scratch` / `node_statuses`, which is the same projection rule the list queries follow and matters more here than anywhere else: a build run's `context` is routinely multi-MB, and reading it for fifty cards to render a title and a status would dominate a poll that fires every twenty seconds. The optional `statuses` filter is there for callers that want only live runs; the board passes none, because a finished run is exactly what a terminal column is showing. See [Integrations](/spec/03-integrations#the-pipeline-board).

### One repo-identifier rule

`owner` + `repo` together identify the target, on **both** `workflow_runs` and
`executions` (and on `feedback_anchors` / `feedback_signals`, which always did).
`repo` is stored **bare** — a single path-safe segment, because taskIds and
workspace/session dirs derive from it — with the org/user in its own `owner`
column. That pair is also exactly what Octokit takes, so a row read back needs
no splitting before it reaches GitHub.

Everything a *user* sees speaks the qualified `owner/repo` instead:
`getManagedRepos()`, `EventEnvelope.repo`, `PrState.repo`, the artifact-store
slugs, `/me/repos`, the dashboard. **`src/state/repo-ref.ts` is the only place
that join is expressed** — `qualifyRepo` for JS, `qualifiedRepoSql` for SQL, and
`normalizeRepoRef` for the inverse. `createRun` and `recordStart` run every
write through it, and `deserialize` runs every read back through it.

That convergence is issue #279. Before it, the same column meant two things
depending on who wrote it: rows predating the `owner` column held the qualified
string in `repo` itself, and `executions` had no `owner` at all — the dispatcher
wrote qualified there while the phase executor wrote bare, which is every
workflow phase row. Six read sites each re-derived "may be bare or qualified"
and disagreed about which source wins; #278 shipped a filter built on one
reading, compared `lastlight` against `{nearform/lastlight}`, and a non-null
non-match **hides** rows rather than showing them.

A one-shot backfill (`drizzle/sqlite/0001_backfill_repo_refs.sql`) converges both
tables — `workflow_runs`
first, since the `executions` owner is recovered by joining it. Two arms of
compatibility survive, both documented as legacy rather than as the rule: the
`OR repo = ?` branch of `repoMatchClause`, and `normalizeRepoRef` on read-back.
Rows where the account was never captured anywhere cannot be backfilled and
keep a null `owner`; a filter treats those as "no repo, always visible" rather
than hiding them.

The `queued` status is the persisted form of the global concurrency cap
(see [Workflow Engine](/spec/06-workflow-engine)): when a fresh trigger
arrives while `countRunning() >= concurrency.maxWorkflows`, the run is
created `queued` instead of `running` (the column is untyped `TEXT`, so no
migration is needed). The admission controller promotes queued rows FIFO
via a compare-and-set (`admitRun`: `UPDATE … WHERE id = ? AND status =
'queued'`), so the event-driven and periodic-sweep admission paths can race
safely — only the first writer wins a row. Queued rows whose **enqueue clock**
(`enqueued_at`, falling back to `started_at` for rows predating that column) is
older than `concurrency.maxQueueWaitMs` are transitioned to `cancelled` by the
sweep.

**Queue order, the admission floor and the TTL exemptions (#435, #497).**
`listQueued` orders by `admit_priority DESC`, then the enqueue clock, so FIFO
holds within a priority; fresh work is priority 0. `admitNext` promotes the first row whose `not_before` is
NULL or past; a run waiting out a usage-limit reset stays queued without
blocking the runs behind it. The TTL sweep never expires a row with
`admit_priority > 0` (it is resuming work it already started, and dropping it
would throw that work away), and counts a row's wait from the later of
`enqueued_at` and `not_before`. `admitRun` resets both fields, since they
describe the wait just ended — a later requeue must not inherit them.

**The durable decision path (#435).** A durable workflow parks on a gate as
`paused`,
but a decision does not flip it to `running`: `resolveGateAndRequeue` (approve
*or* reject — the workflow decides what a rejection means) and
`resolveReplyGateAndRequeue` record the decision, move the row `paused →
queued` at `admit_priority` 1, and set `wake_signal` / `wake_data`, all in one
transaction. Admission promotes it like any queued row; the admitter then
delivers the wake and clears it with `clearWake`, a CAS on the signal name so a
stale delivery cannot clear a newer wake. A `running` row still carrying a wake
is a delivery a crash interrupted, and `listRunningWithWake` is what the
reconciler re-sends from. A decision that lands while the run is still
`running` (it has not parked yet) is recorded and leaves the row alone; the
run's own check-before-park step reads it. `requeueForAdmit` parks a running
row: `running → queued` with priority, an optional
`not_before` and the admit wake (set in the same statement, so a crash cannot
leave the row queued with nothing owed to it), for a `ctx.admit` capacity park. When it finds the row not `running` (a parallel lane of
the same execution already parked it), the bridge records the second lane's
wake in `scratch.owedWakes` instead, and delivers it on re-admission beside
`wake_signal` (no column: a run owes extra wakes only for that one wait). `setDurableRunId` records the
backing OpenWorkflow run once. Retention (`durable.retentionDays`) reads
`listPurgeable` — terminal durable rows that finished before the cutoff and
still carry a `durable_run_id` — deletes the engine's `ow_*` history and the
run's `runs/<runId>/` blobs, then `markDurablePurged` clears `durable_run_id`
(refused on a live row). So a terminal durable row with no `durable_run_id`
has no engine history: it never started, or it was purged. The row, its
approvals and its `executions` rows are kept.

**The enqueue clock is `enqueued_at`, not `started_at` (#519).** The TTL sweep
needs a clock that restarts every time a run (re-)enters the queue, but
`started_at` is the run's *real* start — read for dashboard durations and the
feedback-attribution boundary (`discoverRunAnchors`). Re-stamping `started_at`
on enqueue corrupted both: a human-gated build approved at the cap showed a
duration counted from the approval, and its pre-gate comments fell outside the
attribution window. So the queue clock lives in its own `enqueued_at` column; a
requeue re-stamps only that, and `started_at` is never rewritten after creation.
Readers that want the real start (durations, attribution, the run-list orderings)
read `started_at`; the two that want the queue clock — the TTL sweep and the
`listQueued` FIFO that `admitNext` consumes — read `enqueued_at` (COALESCE to
`started_at` for pre-column rows).

**First admission is `admitted_at`.** Every re-entry to the queue (approval
resume, a quota requeue) comes back through `admitRun`, so "the run started" is
stored rather than inferred: `admitRun` stamps `admitted_at`
in the same statement as its status flip (`… AND admitted_at IS NULL`), and
only that write fires the start observers (the `run.started` webhook). When it
changes nothing, the plain status CAS runs and fires nothing. One write means a
failed stamp can't leave a run `running` with nothing dispatching it. A run created `running` gets it at creation. A
separate data migration backfills it from `started_at` for every row not `queued`, so runs
that already ran are not reported again after an upgrade.

**Boot recovery of queued runs.** A run left `queued` when the harness died
carries a stale enqueue clock that the sweep would instantly TTL-reap. On boot,
`refreshQueuedRuns` (`boot-recovery.ts`) re-stamps each queued orphan's
`enqueued_at` (`requeue`, a CAS on `status = 'queued'`) so the admission
controller promotes it normally instead of dropping it. (`running` durable runs
are re-claimed by the engine worker; `paused` are left for the approval flow.)

Every path that puts a run into the admission queue — `requeue` (re-queue an
orphan) and the durable `requeueForAdmit` / resolve-and-requeue ops — goes
through one private
`markQueued(id, fromStatus, dbc, opts)` that always re-stamps `enqueued_at`
(and never `started_at`), and sets `not_before` / `admit_priority` / the wake
only when asked (an omitted field keeps the row's value). Keeping the enqueue-clock re-stamp in a
single primitive is what stops a new queue path from forgetting it and having
its run TTL-reaped.

**Retrying a stopped run.** A `failed` or `cancelled` durable run is retried as
a NEW run from the stopped run's frozen input (`DurableBridge.retry`), linked
both ways (`context.retryOf`, `scratch.retriedAs`); the stopped row is never
reopened. `cancelled` is retryable because it covers a queue-drop after a server
death and a manual cancel — both recoverable, neither a permanent verdict.
Reached from `lastlight workflow retry <id>` and the dashboard Retry button. A
row with no engine has no stored input and is refused. `restart_count` is a
YAML-era column (the old runner's crash-loop budget) that nothing writes any
more; it is kept, like every column, because the schema is additive-only.

### `workflow_approvals`

```sql
CREATE TABLE IF NOT EXISTS workflow_approvals (
  id TEXT PRIMARY KEY,
  workflow_run_id TEXT NOT NULL,        -- → workflow_runs.id
  gate TEXT NOT NULL,                   -- "post_architect", "post_reviewer", etc.
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  kind TEXT NOT NULL DEFAULT 'approve',   -- "approve" or "reply" (Socratic loop)
  artifact TEXT,                          -- handoff doc the gate is approving (e.g. architect-plan.md)
  message_error TEXT,                     -- why the gate's message reached nobody (#635); NULL once posted
  requested_by TEXT,
  responded_by TEXT,
  response TEXT,
  responded_at TEXT,
  created_at TEXT NOT NULL
);
```

`kind: "reply"` is the Socratic loop's reply gate — any free-form
message resolves it; no explicit approve / reject needed.

`artifact` (nullable) names the handoff doc a gate is asking a human to
approve, set from the `artifact` option of `ctx.approval`. It powers the
**focused approval view** (`/admin/?approval=<id>`): `GET
/admin/api/approvals/:id` enriches the row with an `artifactRef` (owner /
repo / issueKey / doc, plus a GitHub blob URL in repo mode) so the view can
open the doc — editable in server mode, link-out in repo mode — beside the
approve / reject buttons. See `06-workflow-engine.md`.

`message_error` (nullable) records that the gate's message never reached
anyone, even after retries, and why (the transports' errors, capped at 500
characters, plus whether the fallback note got through), or that the run had
nowhere to post it. The dashboard shows it on the pending gate ("Message not
delivered"). Written by `DurableBridge` when it requests the gate, and only
onto a gate still pending (in the same `UPDATE`): one answered while its
message was failing was reached after all. See
`06-workflow-engine.md` → "A gate's message must reach someone".

`ApprovalStore.listForWorkflow(runId)` returns every approval for a run (all
statuses, oldest first), exposed as `GET /admin/api/workflow-runs/:id/approvals`.
It powers the run-detail pipeline's approval-gate nodes (status-colored, labeled
by gate) and their read-only history (who approved / rejected, when, and any
comment) — distinct from `GET /admin/api/approvals`, which lists only pending
gates across all runs.

Approving resolves the gate atomically (`resolveGateAndRequeue`, through
`DurableBridge.decide`): it wins the compare-and-set over any racing responder
(a second approve, or a reject), then — **only while the run is still
`paused`** — moves it into the admission queue at priority with the decision as
its wake, **re-stamping the enqueue clock** (`enqueued_at`, as `requeue` does —
never `started_at`, so the gated build's displayed duration is unaffected) so a
gate open past `maxQueueWaitMs` isn't expired by the TTL sweep. The **admission
controller owns the cap and the resume**: its serialized `admitNext` promotes the
run and delivers the wake when a slot is free, so an approval can't overrun
`maxWorkflows` (issue #519 review). A run cancelled while its approval sat pending
is **not** revived: a finished row has its pending gates rejected by `lastlight`,
so a late approve reads "already resolved" (issue #518). Every surface (GitHub,
Slack, the dashboard) goes through the same op. `requested_by` is YAML-era:
nothing writes it now (the run's `triggered_by` carries who started it), and it
stays only on old approvals.

### `cron_overrides`

```sql
CREATE TABLE IF NOT EXISTS cron_overrides (
  name TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  schedule TEXT,                        -- override the YAML schedule
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
```

Mutable. Deletion reverts to YAML defaults.

### `cron_runs`

One row per cron **fire** — scheduled or manual, `workflow:` and `handler:`
crons alike (issues #341/#327).

```sql
CREATE TABLE IF NOT EXISTS cron_runs (
  id TEXT PRIMARY KEY,
  cron_name TEXT NOT NULL,              -- THE key; never the workflow's name
  workflow TEXT,                        -- null for a handler: cron
  handler TEXT,                         -- null for a workflow: cron
  source TEXT NOT NULL,                 -- schedule | manual
  actor TEXT,                           -- who pressed "Run now"; null if scheduled
  started_at TEXT NOT NULL,
  finished_at TEXT,                     -- null while running
  status TEXT NOT NULL DEFAULT 'running', -- running -> ok | partial | failed
  repos_eligible INTEGER,               -- managed repos considered
  repos_scanned INTEGER,                -- repos that participated (issue #180)
  discovered INTEGER,                   -- PRs found; null for a non-discovery cron
  dispatched INTEGER,
  failures INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_cron_runs_name_started ON cron_runs(cron_name, started_at DESC);
```

**Why it exists.** A cron whose only work is discovery + fan-out can complete
having dispatched **zero** runs — the normal steady state for a backstop sitting
behind a webhook. It then writes no `workflow_runs` row and no `executions` row,
so the dashboard showed nothing, indistinguishable from a cron that failed or
never ran. This ledger is the only record such a fire leaves.

**Why it is keyed on `cron_name`.** The same workflow is reachable from
`/api/run`, a GitHub comment and Slack. Keyed on the workflow, a hand-triggered
failure moved the cron's health and vice versa. Keyed on the cron, only its own
fires count — which is what makes `CronRunStore.recentFailures` a sound input to
the scheduler's consecutive-failure alert (issue #327).

**Why not overload `executions`.** It carries no column for a fan-out's counts,
its `success` flag is binary so a `partial` fire has nowhere to live, and its
`success = 0` population is dominated by DAG-cascade skips and `ResourceQuota`
deferrals — 251 in one day against zero real failures on a live instance — which
are deliberately `success = 0` and must stay so. A cron-fire row is written by
exactly one writer and cannot contain either.

Both reads (`latestByCron`, `recentFailures`) tie-break on `id`, so ordering does
not depend on `started_at` being distinct. The tiebreak used to be `rowid`
(insertion order), which Postgres has no equivalent for; `id` is a UUID, so the
order within a same-timestamp tie is arbitrary but **stable**, which is all
either read needs — and a tiebreak that is merely deterministic is not enough
here, because dropping it entirely makes `recentFailures` report 0 for an
always-failing cron.

### `harness_settings`

```sql
CREATE TABLE harness_settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,          -- JSON (jsonb on Postgres)
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
```

Live operator settings the dashboard writes, one JSON value per key. Mutable
(upsert per key). Absence of a row means "use the YAML config value", and
deleting the row is how a key goes back to YAML (`resetHarnessSetting`,
`src/harness-settings.ts`; recorded as `harness-settings.reset`). Every key
needs that way back, because a row otherwise silently outranks an overlay that
is managed in git. Keys:

- `managed-repos` — `{ requireApproval: boolean, approved: string[] }`, written
  by Config → Managed repos. Once present it wins over the overlay's
  `managedRepos` / `requireRepoApproval`; `src/managed-repos.ts` holds an
  in-memory copy (loaded at boot, refreshed every 60 s and on every write) so
  `isManagedRepo` stays synchronous. Boot logs a `warn` when the row overrides
  a non-empty YAML `managedRepos` or `requireRepoApproval: true`;
  `POST /admin/api/managed-repos/reset` deletes it.

### `usage_gate_overrides`

```sql
CREATE TABLE IF NOT EXISTS usage_gate_overrides (
  name TEXT PRIMARY KEY,        -- always 'default'
  enabled INTEGER,              -- null = config's autonomy.budget.usage.enabled
  max_percent INTEGER,          -- null = config's autonomy.budget.usage.maxPercent
  updated_by TEXT,
  updated_at TEXT NOT NULL
);
```

The dashboard's runtime override of the usage gate (`POST /admin/api/usage/settings`,
`DELETE /admin/api/usage/override`). At most one row. Absence = the config
values apply. Read by the build gate on every autonomous dispatch. Mutable and
deletable, like `cron_overrides`.

### `workflow_overrides`

```sql
CREATE TABLE IF NOT EXISTS workflow_overrides (
  name TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
```

Workflow-level kill switch. Absence of a row = enabled by default.

Read at **three** points, and the earliest of them is the one that matters.
`dispatch` reads it the moment the router names a workflow — before the 👀 ack,
before the PR state machine, before the `last-light/review` placeholder;
`dispatchWorkflow` reads it before the snapshot spends its GitHub reads, which
covers the cron and `/api/run` routes that never cross the dispatcher; and
`runSimpleWorkflow` reads it last, stating the invariant at the only place that
creates a `workflow_runs` row. Reading it *only* in the last of those is a
defect, not an optimisation: a disabled `pr-review` still reacted 👀 and still
posted a `queued` `last-light/review` check that nothing could ever conclude,
because the run that concludes it is precisely the run the switch drops.

### `users`

First-class user identity, populated on every dashboard login (GitHub +
Slack OAuth). An **additive enrichment** table: every actor column elsewhere
(`workflow_runs.triggered_by`, `executions.triggered_by`,
`workflow_approvals.responded_by`, `cron_overrides.updated_by`) stays free-text
`login`, and this row is resolved by LEFT-JOIN on `login` — for a GitHub actor
only (`trigger_actor_type` / `actor_type` `github`, or null on a legacy row):
the run detail and the activity feed never describe a Slack, Jira, CLI, cron,
admin or system handle with a GitHub row, since a Slack name can equal some
GitHub login, and the dashboard's `ActorChip` drops a `users` identity for
those types too. `github_id` /
`slack_user_id` are the stable upsert keys; `email` is captured as the future
outbound-email hook (nothing sends yet) and is **indexed but NOT unique**
(shared corporate mailboxes + many null Slack-only rows would collide a UNIQUE
constraint).

```sql
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,                    -- randomUUID
  github_id INTEGER UNIQUE,               -- stable numeric id (upsert key); null for Slack-only rows
  login TEXT UNIQUE,                      -- GitHub login = the soft join key used everywhere
  name TEXT,
  email TEXT,                             -- future email hook; indexed, NOT unique
  avatar_url TEXT,
  slack_user_id TEXT UNIQUE,              -- U… id; set on Slack-only rows
  is_blocked INTEGER NOT NULL DEFAULT 0,
  email_is_placeholder INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE INDEX idx_users_login ON users(login);
CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_users_slack ON users(slack_user_id);
```

The GitHub OAuth callback upserts on `github_id` (falling back to
`GET /user/emails` for the primary+verified address when the profile hides it);
the Slack OAuth callback upserts a Slack-only row on `slack_user_id` (no
`login`, no `github_id`). A Slack identity is **never linked to a GitHub row by
email** — a Slack profile email is not proof of owning the address (workspace
admins can set it) — and a GitHub row that an older version linked is detached
on the user's next Slack login. GitHub frees a renamed account's old login, so a login is the soft join key only while no other GitHub id holds it: a GitHub sign-in, and every signed webhook's `sender` (login + numeric id, the connector's `onSender` hook), clear that login (case-insensitively) from any row of another `github_id` (`UserStore.detachLogin`); the stale row keeps its id, name and history and no longer lends them to the login. The verified GitHub `login` rides a GitHub
session's HMAC token so actor-hardcoded routes attribute an action to a real
person; a Slack session carries no `login`, and the Slack connector attributes
a Slack-initiated run or approval to the Slack username. **Actor semantics:** a run's
`triggered_by` is the ORIGINAL trigger; retry / cancel / approve actors land on
the append-only `executions` ledger (and `workflow_approvals.responded_by`),
never overwriting the run's origin value. See `src/state/user-store.ts`.

### `activity_log`

One row per **user-initiated action**, across the dashboard, CLI, Slack, GitHub
and cron (issue #206). Append-only: never updated, never deleted.

```sql
CREATE TABLE activity_log (
  id TEXT PRIMARY KEY,                  -- creation-ordered; see the tiebreak note
  created_at TEXT NOT NULL,
  actor_login TEXT,                     -- soft join to users.login; null without a verified login
  actor_type TEXT,                      -- reuses TriggerActorType (#205)
  action TEXT NOT NULL,                 -- the verb: login, cron.toggle, workflow.cancel, …
  target_type TEXT,                     -- workflow_run | cron | workflow | repo | approval | pr | container
  target_id TEXT,                       -- the bare id: a run id, a cron name, owner/repo
  outcome TEXT NOT NULL,                -- ok | denied | error
  detail TEXT                           -- small flat JSON summary; jsonb on Postgres
);
CREATE INDEX idx_activity_created ON activity_log(created_at DESC);
CREATE INDEX idx_activity_actor_created ON activity_log(actor_login, created_at DESC);
CREATE INDEX idx_activity_target ON activity_log(target_type, target_id);
```

**Why it exists.** #205 put a real actor on every run and execution, but the
answer to "what has this person done?" was spread across five ledgers —
`workflow_runs.triggered_by`, `executions`, `workflow_approvals.responded_by`,
`cron_overrides.updated_by`, `workflow_overrides.updated_by` — and several
actions (login, config edits, container kills, artifact edits) wrote to none of
them. This is the chronological stream that answers it without a five-way join.

**It complements #205's columns; it does not replace them.** `triggered_by`
stays the hot-path per-run attribution the run detail view reads. This is the
audit stream layered on top, joined to `users` on `login`.

**Why not overload `executions`.** The same three reasons `cron_runs` did not
(above): `executions` carries no column for an action that is not an agent
invocation, its `success` flag is binary so `denied` has nowhere to live, and
its `success = 0` population is dominated by DAG-cascade skips and quota
deferrals that must stay `success = 0`.

**Why only user-initiated actions.** A cron fan-out dispatches once per repo, so
recording each as an action would make the dominant row source a thing no human
did — the same confusion `cron_runs` avoids by keying on `cron_name` rather than
the workflow. `workflow.trigger` is therefore written only for a human actor
type (`github` / `slack` / `cli` / `admin`), and a cron fire is recorded once, at
its cause, as `cron.fire`. The result grows more slowly than `workflow_runs`
itself, which is what makes deferring a retention policy safe.

**`actor_login` is nullable and has no foreign key.** Nullable because a
password login and an auth-disabled instance carry no verified login — a null
actor is a truer statement than the literal `"admin"` the `updated_by` columns
fall back to. No FK because the join to `users` is the same additive enrichment
#205 chose, so a row survives an actor who never logged into the dashboard.

**One action is not user-initiated, and it is the exception that proves the rule.** `autonomy.skip` records a gated autonomous build the harness **refused on a budget ceiling** — `repo-quota-exhausted` or `budget-exhausted`, written with `actorType: "system"`, `outcome: "denied"`, `targetType: "issue"`, `targetId: owner/repo#N` and the case name in `detail.case`. It is here rather than only in the log for the `pr-escalation.ts` reason: a refusal nobody can find afterwards is indistinguishable from the feature quietly not working, and these two cases are ceilings somebody configured and may want to raise. It is deliberately **not** written for `concurrency-exhausted`, which frees itself within minutes and fires on every sweep tick while it holds — a row per tick would be noise in the one stream whose value is that a human can read it. `ACTIVITY_ACTIONS` is a closed union in TypeScript over a plain string column, so adding a member is a code change and not a migration.

**A second harness-written pair: `review.intent` / `review.post`.** The record of the formal pull-request reviews the harness posts (`src/workflows/handlers/review-record.ts`), written by the publish step with `actorType: "system"`, `targetType: "pr"`, `targetId: owner/repo#N`. `review.intent` (`detail.runId`, `detail.headSha`, `detail.nonce` — the marker the posted body ends with) is written before the POST, `review.post` after it (`outcome: "ok"` with `detail.reviewId`, or `"error"` when GitHub rejected it). The review guard of every run reads them, so a run does not dismiss a review another run posted on the same PR. It lives here rather than in a table of its own because it is the same kind of thing — an append-only, restart-safe record of an action, keyed on a target, that every process reads — and adds no migration; it is one or two rows per posted review, not per dispatch.

**Read surface.** `GET /admin/api/activity` (paginated, filterable by
`actor` / `action` / `target` / `since`, envelope `{ activity, total, users }`)
plus `GET /admin/api/activity/actions` for the filter dropdown. The dashboard's
Activity tab and its per-run strip are both that one endpoint — the strip is
`?target=workflow_run:<id>`. Deliberately NOT repo-scoped: `?repos=` on
`/workflow-runs` is UI declutter rather than authorization, and an audit stream
silently narrowed by team membership would mislead in a way a run list does not.

Reads tie-break on `id`, which is minted in creation order
(`activity-store.ts` → `creationOrderedId`, the same helper shape as
`cron-run-store.ts`). Postgres has no `rowid`, and a merely arbitrary tiebreak
is not enough for a **paged** read: a page boundary falling inside a
same-millisecond run of rows would skip or repeat them between pages.

### `messaging_sessions` + `messaging_messages`

```sql
CREATE TABLE IF NOT EXISTS messaging_sessions (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,                -- "slack"
  channel_id TEXT NOT NULL,
  thread_id TEXT,
  user_id TEXT NOT NULL,
  agent_session_id TEXT,                 -- pi-ai session id → JSONL filename
  created_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  message_count INTEGER DEFAULT 0,
  active INTEGER DEFAULT 1
);

CREATE INDEX idx_msg_sessions_lookup ON messaging_sessions(platform, channel_id, thread_id, user_id);
CREATE UNIQUE INDEX idx_msg_sessions_unique_active
  ON messaging_sessions(platform, channel_id, thread_id, user_id) WHERE active = 1;

CREATE TABLE IF NOT EXISTS messaging_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES messaging_sessions(id),
  role TEXT NOT NULL,                    -- "user" | "assistant"
  content TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  platform_message_id TEXT
);

CREATE INDEX idx_msg_messages_session ON messaging_messages(session_id, timestamp);
```

The partial unique index enforces "one active session per
(platform, channel, thread, user)" while allowing old inactive rows
to stack. See [Chat](/spec/11-chat) for the session lifecycle.

### `feedback_anchors` + `feedback_signals`

The eval-signal ledger (issue #255): a 👍/👎 somebody left on something the bot
wrote, scored against the workflow run that wrote it. Two tables, because a
reaction names a **message** and the signal needs a **run**.

```sql
CREATE TABLE IF NOT EXISTS feedback_anchors (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,                  -- "slack" | "github"
  kind TEXT NOT NULL,                    -- slack_message | issue_comment | review_comment | issue
  external_id TEXT NOT NULL,             -- Slack ts, or the GitHub comment id as TEXT
  node_id TEXT,                          -- GraphQL global id (github; the batch key)
  channel TEXT NOT NULL DEFAULT '',      -- Slack channel; '' for github (see below)
  owner TEXT, repo TEXT, issue_number INTEGER,
  workflow_run_id TEXT,                  -- the attribution; NULL is legal
  workflow_name TEXT,
  messaging_session_id TEXT,             -- chat turns, which have no run
  created_at TEXT NOT NULL,              -- when the bot posted it
  last_polled_at TEXT,                   -- github only
  UNIQUE(source, channel, external_id)
);

CREATE TABLE IF NOT EXISTS feedback_signals (
  id TEXT PRIMARY KEY,
  anchor_id TEXT NOT NULL,
  source TEXT NOT NULL,
  workflow_run_id TEXT, workflow_name TEXT, messaging_session_id TEXT,
  owner TEXT, repo TEXT, issue_number INTEGER,
  emoji TEXT NOT NULL,                   -- canonical name (engine/feedback/reactions.ts)
  score INTEGER NOT NULL,                -- -2..+2; 0 = recorded, not scored (👀)
  sentiment TEXT NOT NULL,
  reactor TEXT, reacted_at TEXT, observed_at TEXT NOT NULL,
  removed_at TEXT,                       -- retraction, not deletion
  exported_at TEXT,                      -- OTel watermark
  UNIQUE(anchor_id, reactor, emoji)
);
```

An **anchor** is written when the bot posts (Slack, where the message ts is only
knowable in the `chat.postMessage` response) or when a run finishes (GitHub
discovery). Attribution is fixed at that moment and never recomputed — later
there is nothing left to attribute *from* but timestamps. The run columns are
denormalized onto `feedback_signals` for the same reason the rest of this page
avoids joins on hot paths: every analytics query then reads one table.

Two invariants the schema encodes:

- **`UNIQUE(anchor_id, reactor, emoji)` makes ingest idempotent.** Slack
  redelivers, and the GitHub poller re-reads the same reactions every tick;
  both must be replayable without inflating the count.
- **`channel` is `''`, never NULL, for a surface that has none.** SQLite treats
  NULLs as DISTINCT in a UNIQUE constraint, so a nullable channel makes
  `UNIQUE(source, channel, external_id)` — and the `ON CONFLICT` targeting it —
  silently inoperative for every GitHub anchor. The sentinel keeps one
  uniqueness rule and one upsert path for both surfaces; `FeedbackStore` maps
  it back to null at its boundary.
- **A retraction is a fact, not a delete.** `removed_at` is stamped and the row
  stays. Every scoring query filters `removed_at IS NULL`.
- **The export backlog excludes retracted signals.** A reaction added and then
  withdrawn while telemetry was off has no `exported_at` and a `removed_at`;
  `pendingExport` filters on both, so the drain can't put a score onto a trace
  that its author took back.
- **`exported_at` is only stamped when a span was actually emitted.** Marking a
  signal exported while telemetry was off would silently discard it — enabling
  OTel later would find an empty backlog and the whole pre-OTel history would be
  absent from the backend forever. `drainFeedbackExport` (called at boot) is
  what catches up, so the watermark has to mean what it says.

`workflow_runs` also carries `trace_id` / `span_id` for this feature — see the
next section.

### `github_teams` + `github_team_repos` + `github_team_members` + `github_visibility_sync`

The dashboard's per-repo visibility cache (issue #169): which managed repos a
GitHub-authenticated admin sees by default, derived from their org team grants.

```sql
CREATE TABLE IF NOT EXISTS github_teams (
  org TEXT NOT NULL, slug TEXT NOT NULL, name TEXT,
  repos_synced_at TEXT NOT NULL,
  truncated INTEGER NOT NULL DEFAULT 0,   -- grant too large to enumerate
  PRIMARY KEY (org, slug)
);
CREATE TABLE IF NOT EXISTS github_team_repos (
  org TEXT NOT NULL, team_slug TEXT NOT NULL, repo TEXT NOT NULL,
  PRIMARY KEY (org, team_slug, repo)      -- repo = owner/repo, ∩ managed
);
CREATE TABLE IF NOT EXISTS github_team_members (
  org TEXT NOT NULL, team_slug TEXT NOT NULL, login TEXT NOT NULL,
  PRIMARY KEY (org, team_slug, login)
);
CREATE INDEX IF NOT EXISTS idx_github_team_members_login
  ON github_team_members(login);
CREATE TABLE IF NOT EXISTS github_visibility_sync (
  login TEXT PRIMARY KEY,
  synced_at TEXT NOT NULL,
  status TEXT NOT NULL,                   -- ok | empty | truncated | error | disabled
  detail TEXT
);
```

**This is a cache, not a mirror of the org.** Nothing is enumerated up front:
rows appear only for the teams of a person who actually logged in, resolved on
their first dashboard request and refreshed per `teamVisibility.ttlMinutes`. The
alternative — walk every managed repo, list the teams with a grant, pull each
team's members — is thousands of API requests in an org with thousands of repos,
almost all of it describing teams nobody using the dashboard belongs to. Safe to
delete wholesale; it refills.

Three invariants the schema encodes:

- **Absence means "unknown", never "no access".** `github_team_members` records
  membership we *learned* while resolving one login, not the team's roster. So
  every read path fails OPEN — a miss shows everything.
- **`truncated` forces its members open too.** When a team's grant exceeds
  `maxPagesPerTeam`, `github_team_repos` holds a *prefix*. A partial list is the
  one genuinely harmful answer: it hides repos the person is responsible for and
  looks exactly like the repo having no activity. So a truncated team makes the
  answer "no filter" rather than "these ones".
- **`github_visibility_sync` remembers failures, not just successes.** An
  over-budget or errored resolution is stored with its status and reused for the
  TTL, so a permission GitHub will keep refusing isn't re-attempted on every
  dashboard poll.

Kept current by `team` / `membership` / `organization` webhooks, which
**invalidate** (delete the affected rows) rather than re-derive — re-deriving on
a webhook would put an unbounded org walk on the delivery path. `POST
/admin/api/me/repos/resync` is the manual fallback where those events aren't
wired up.

### `workflow_runs.engine`

Which workflow engine owns the run: `durable` for every run since the
durable-workflow engine (#435); NULL for a row no engine owns: a record written
to note an event (a PR escalation, fork notice or retry intervention,
`engine/pr-escalation.ts`; an eval's bookkeeping row) or a run from before the
durable engine. Nothing can drive one, so boot fails any NULL row a crash left
non-terminal (`engine-less-runs.ts`), admission fails one that is queued, and
the retry route refuses one. The column exists so a
release can be **rolled back** safely: a build drives only the rows whose
engine it knows (`KNOWN_RUN_ENGINES` in `workflow-run-store.ts`). An engine
becomes known through `registerRunEngine(name)`, which `bootDurable` calls
together with admission's durable dispatch branch.

For a run another engine owns, every **lifecycle** statement is a no-op — the
ownership predicate is part of the statement's `WHERE`, so no caller can skip
it: it is not counted against the concurrency cap, never admitted, re-queued,
expired, restarted, resumed, paused, finished or cancelled, and the atomic gate
ops throw `ForeignEngineRunError` before recording a decision. Boot recovery,
run reuse in `runSimpleWorkflow`, the approval and reply routes (GitHub, Slack,
dashboard) and the admin cancel/retry routes check `isOwnedRun` first and say
why they refused. **Display and lock reads are deliberately unguarded**: the
dashboard still lists the run, and the PR run lock still sees it, because a run
this build cannot drive still owns its workspace.

### The `ow_*` tables

`ow_workflow_runs`, `ow_step_attempts`, `ow_workflow_signals` and
`ow_workflow_schedules` are OpenWorkflow's own state for durable runs (#435),
declared in both schema files through `openworkflow-drizzle`'s
`createSqliteTables` / `createPgTables({ prefix: "ow_" })` so drizzle-kit
migrates them with everything else. Last Light never reads or writes them;
OpenWorkflow's backend does. A `workflow_runs` row names its OpenWorkflow run in
`durable_run_id`, never by joining.

Two consequences of not owning their DDL. They use OpenWorkflow's column types —
native `timestamptz` and `jsonb` on Postgres, `text` on SQLite — so they break
this page's ISO-text convention, and `data-migrate` translates their values
rather than copying them verbatim (see "Moving an existing database to
Postgres"). And the parity test carries one named
exemption, `ow_workflow_signals.created_at`, which has a default on Postgres and
none on SQLite in `openworkflow-drizzle` 0.1.1.

The schema files are the one place outside `src/workflows/durable/engine/`
allowed to import OpenWorkflow (`openworkflow-contained` in
`scripts/lint-import-boundaries.mjs`).

### `workflow_runs.trace_id` / `span_id`

Written by the durable runtime's telemetry (`src/workflows/durable/telemetry.ts`)
when the `lastlight.workflow.run` span opens. A feedback signal can arrive days after
that span closed, and these two columns are the only way to export it *onto the
trace it grades* rather than as a disconnected trace of its own. NULL whenever
telemetry was disabled during the run, in which case the signal exports as its
own root span.

`messaging_messages` is the **thread's** conversation, not chat's — a message
answered by a workflow is recorded here too, by `thread-transcript.ts` rather
than by `ChatRunner`, so the next chat turn in that thread can see it. Reads are
newest-N (`getHistory`), and the sessions table is addressable by thread alone
(`findActiveThreadSession`) for the writer that knows only the channel + thread.

## JSONL event log

Per-session, append-only, one file per agent session.

### Paths

```
$STATE_DIR/agent-sessions/projects/
├── -<sanitized-cwd>/<sessionId>.jsonl    ← sandboxed workflow phases
│   (e.g. -home-agent-workspace/<id>.jsonl)
└── -app/<sessionId>.jsonl                ← chat turns (cwd = /app)
```

Sanitization: slashes in the agent's cwd become dashes via
`projectSlugForCwd()` (`src/engine/event-shim.ts`). The leading dash is
the convention agentic-pi expects. The dashboard never scans these
directories: `SessionReader` resolves a file through
`executions.transcript_path`, and `ChatSessionReader` through the chat slug
(`-app`) and `messaging_sessions.agent_session_id`.

### Line format

Each line is a JSON object in Claude-SDK envelope shape:

```jsonl
{"type":"user","message":{"role":"user","content":"..."},"timestamp":"...","sessionId":"..."}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"..."}],"model":"..."},"timestamp":"...","sessionId":"..."}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"...","content":"..."}]},"timestamp":"...","sessionId":"..."}
{"type":"result","subtype":"success","num_turns":7,"total_cost_usd":0.13,"total_input_tokens":...,"stop_reason":"end_turn","timestamp":"..."}
```

The format predates the agentic-pi migration — it's the Claude SDK
shape because that's what the dashboard already knew how to render.
The translation lives in `AgenticShim`.

### Translation rules (`AgenticShim`)

`src/engine/event-shim.ts`:

| agentic-pi event | JSONL envelope |
|---|---|
| `session` | (opens the file; emits the initial `user` envelope with the prompt) |
| `message_end` (assistant) | `assistant` envelope with text, thinking and tool_use blocks, per-message `usage`, plus — when the response reported them — `stop_reason`, `raw_stop_reason` (the provider's own reason), `response_model` (what served the turn; differs from `model` behind a gateway), `provider_thinking_level` and `diagnostics`. The reader maps `stop_reason` → `finish_reason`, and the dashboard flags an abnormal stop or a differing `response_model` on the assistant card |
| `message_end` (system, pi 0.86+) | role-based `system` line, `subtype: "system_prompt"`: a summary first line (size, section names, tool names), then the prompt text as sent. Tool schemas are reduced to names. Renders as a collapsed meta card |
| `tool_execution_end` | `user` envelope with `tool_result` block |
| `usage_snapshot` | `result` envelope with cost, tokens, turns, `stop_reason` |
| `fatal_error` | `assistant` envelope with `isApiErrorMessage: true` |

Tool results > 64 KB are truncated with a `…[truncated N chars]`
marker. The raw output remains in workspace files / stdout — only the
JSONL is capped, for dashboard render efficiency.

### Append-only

Lines are never edited or deleted. A resumed workflow that re-enters
the same session id appends to the existing file. No file rotation.

## The split rule

| Store | What goes here | Why |
|---|---|---|
| **Relational DB** (SQLite or Postgres) | Execution lifecycles, costs, phase history, approvals, scratch keys + pointers, schedule overrides, messaging session metadata | Indexed, fast list queries, small rows. The dashboard's list-view query is `ORDER BY <active-first>, started_at DESC LIMIT 20` polled every 5 s — it must return cheaply. The leading key is a `CASE` over `status` (running < paused < queued < terminal) so in-flight runs cannot be paginated off page 1 by a cron fan-out that enqueues a batch newer than the work actually executing — the Live filter hides queued rows, so a date-only sort rendered an empty tab mid-run. |
| **JSONL** | Every agent event in order — assistant messages, tool calls, tool results, usage snapshots, errors | Append-only event stream, unbounded length, one file per session. Lets the dashboard render the full conversation without paging through SQLite blobs. |
| **Build-assets files** (server mode only) | The per-phase handoff docs (`architect-plan.md`, `status.md`, `executor-summary.md`, …) — plus binary screenshot evidence (`*.png`) from the browser-QA phase — when `buildAssets.location = server` | Files under `$STATE_DIR/build-assets/<owner>/<repo>/<issueKey>/` so they're git-free (never committed into the target repo), editable, and servable by the admin Artifacts endpoints. Markdown is served `text/plain`; images via `readBuffer` + a MIME-typed response and rendered in the dashboard's image viewer. Image artifacts are **also** served by an unauthenticated, image-only route (`GET /admin/api/public/artifacts/<owner>/<repo>/<key>/<doc>`, registered on the parent app before the auth-gated `/admin/api` sub-app in `mountAdmin`) so browser-QA screenshots embed inline in a GitHub comment via `{{artifactBaseUrl}}`; non-image docs 404 there, keeping the text handoff docs behind auth. Each URL needs `?sig=`, an HMAC over owner/repo/key/doc that the harness adds when it posts a run's message (`src/admin/artifact-url.ts`); without a valid one the route answers 404, except that a URL with no `sig` at all is served for a managed repo GitHub reports public whose numeric id equals the one recorded in `<owner>/<repo>/.repo-id` with its artifacts (`src/admin/artifact-visibility.ts`, so comments posted before signing keep rendering; a private repo or a failed visibility read fails closed). In the default `repo` mode they live on the target repo's branch instead, not here. Store: `src/state/build-assets.ts`. |

The dashboard's workflow-runs list endpoint excludes `context`,
`scratch`, and `node_statuses` from the `SELECT` so the list query
stays small even when individual runs accumulate megabytes of state.
The detail endpoint uses `SELECT *`.

**`output_text` is the bridge.** When a loop iteration needs to read
its prior output, it doesn't rehydrate the JSONL — it looks up
`scratch.<key>.lastOutputExecutionId`, joins on `executions`, and reads
`output_text` directly. One row, one column, bounded size.

## Migrations

The schema is declared once in `src/state/schema/sqlite.ts` (Drizzle) and
applied by a **journaled migrator**. `StateDb.open()` runs three steps, in
order:

1. **`applyLegacySqliteCompat()`** (`src/state/legacy-sqlite.ts`) — a
   sqlite-only, idempotent pre-step for deployments older than the current
   column set. `CREATE TABLE IF NOT EXISTS` no-ops on a table that exists but
   is missing columns a later release added by `ALTER`, so the baseline alone
   cannot bring an old database up to date. Guarded by `PRAGMA table_info`
   rather than try/catch, so a real failure is not swallowed. It also carries
   the one-shot `messaging_sessions` rebuild that strips an overly strict
   table-level UNIQUE — it blocked legitimate session recreation after a
   timeout, and a partial unique index (`WHERE active = 1`) replaced it.
2. **`0000_baseline.sql`** — the full current schema, hand-edited so every
   statement carries `IF NOT EXISTS`. On the existing production database
   every statement no-ops; the migrator then records it and all later
   migrations proceed normally. Hand-editing a migration is an anti-pattern
   except exactly here: a baseline over a journal-less legacy database.
3. **`0001_backfill_repo_refs.sql`** and onward — ordinary generated
   migrations, never hand-edited. `0001` is a DATA migration (the issue-#279
   `(owner, BARE repo)` normalization and the `feedback_anchors.channel`
   sentinel). Its statement ORDER is load-bearing: `workflow_runs` must be
   normalized before `executions`, which reads `workflow_runs.owner` back out.

Applied migrations are recorded in `__drizzle_migrations`, so each runs
**once**. They previously re-executed on every boot and were idempotent only
by hand-maintained convention (issue #345).

Strategy is unchanged: never drop, never narrow. Long-running deployments
accumulate schema; both dialects handle it.

**Adding a migration** means editing **both** schema files and regenerating
**both** dialects:

```bash
# edit src/state/schema/sqlite.ts AND src/state/schema/pg.ts
pnpm --filter lastlight-core run db:generate:sqlite
pnpm --filter lastlight-core run db:generate:pg
```

`tests/state/schema-parity.test.ts` fails if the two drift. Generated
migrations only — **never** point `drizzle-kit push` at a real database: it
diffs against the declared schema and emits DROPs for anything it doesn't know
about, and production carries two orphan tables from an older migrator
(`rate_limits`, `system_status`) that nothing in the tree declares or reads.

## Dialect posture

The state layer is written once and runs on two dialects. **Both are supported
production stores**; SQLite remains the default and the one that needs nothing
running.

- **SQLite via libsql** (`@libsql/client` + `drizzle-orm/libsql`) — the default.
  `StateDb.open()` builds it for `:memory:`, a `file:` URL or a bare path.
- **Postgres** — an external or managed server, selected by a `postgres://`
  URL in `DATABASE_URL` / `database.url`. `StateDb.open()` builds a real pooled
  client and runs the `drizzle/pg` migrator against it.

**The choice is made at deploy time and is one line of config.**
`lastlight server setup` asks it directly ("Where should Last Light keep its
state?"), defaulting to SQLite; picking Postgres prompts for the URL, TCP-probes
the host, reports the driver it detected, and writes the value to
`instance/secrets/.env`. Nothing else in the deployment changes: the compose
stack, the overlay, the sandbox backends and every workflow are identical either
way. Choosing SQLite writes **nothing at all** — no `DATABASE_URL` line and no
`database:` block — because that absence is what lets the slot resolve to
`file:` + `$STATE_DIR`, which `STATE_DIR` is supposed to be free to move.

Pick SQLite unless you have a reason not to: it needs no server, and the whole
database is one file inside the volume you already back up. Pick Postgres when
the state has to outlive the host (a managed server or Neon survives the VM
being rebuilt), when something else needs to read it, or when your operational
tooling already assumes Postgres. It is not a performance decision at Last
Light's write volume, and it is **not** a step towards running more than one
instance — see the note below.

**The driver is a second, narrow choice** (`database.driver`, env
`DATABASE_DRIVER`), because the same `postgres://` dialect can be carried two
ways:

| driver | package | for |
|---|---|---|
| `pg` (default) | `pg` — a TCP pool | self-hosted, RDS, Cloud SQL, Supabase's pooler |
| `neon` | `@neondatabase/serverless` — a WebSocket pool | Neon serverless Postgres |

Unset, it is auto-detected from the host (`*.neon.tech` → `neon`, else `pg`);
an explicit value always wins, which is the only way to express Neon behind a
custom domain. `drizzle-orm/neon-http` is deliberately **not** an option: it
cannot run interactive transactions, so the nine transaction sites would
type-check, pass a smoke test, and silently stop being atomic.

**Postgres here is a storage choice, not multi-instance HA.** Last Light runs
one instance and the named atomic ops rely on a connection-scoped in-process
mutex (`makeOpSerializer`), which no second process would share.

Both drivers are runtime dependencies, but each is loaded through a **dynamic
import inside its own builder** in `src/state/pg-client.ts` — which is itself
only reached from `open()`'s postgres branch. So a SQLite deployment loads
neither, and a node-postgres deployment never loads the Neon driver.
`tests/state/driver-isolation.test.ts` fails if a static import appears.

Every pool gets an **`'error'` listener** at construction (`watchPoolErrors`).
A client sitting idle in the pool has no query to reject when its connection
dies — a server restart or failover (`57P01 admin_shutdown`), a managed
service's idle timeout, a dropped network — so the pool re-emits the error on
itself, and an EventEmitter `'error'` with no listener is thrown: an uncaught
exception between queries. The listener logs it (`logger("pg")`, with the
driver and SQLSTATE) and the pool reconnects on the next checkout.
`tests/state/pg-client.test.ts` emits one on each driver's pool.

Three drift guards keep the two dialects honest:

1. The **parity test** pins names, nullability, PKs and index structure across
   the two schemas (deliberately **not** column types — jsonb-vs-text and
   boolean-vs-integer divergence is the point).
2. The **PGlite leg** runs the entire state suite and the `SessionManager`
   suite a second time against real Postgres compiled to WASM
   (`tests/state/db.pg.test.ts`,
   `tests/connectors/messaging/session-manager.pg.test.ts`), hermetically, in
   the default test command.
3. The **real-server leg** (`tests/state/db.pg-server.test.ts`, opt-in via
   `PG_INTEGRATION=1`, its own CI job) runs it a third time over node-postgres
   and a connection pool. This exists because PGlite proves the *dialect* but
   not the *driver*: it parses int8 to a number itself, so it cannot catch a
   missing `setTypeParser(20, …)` — without which every `COUNT(*)`/`SUM()`
   arrives as a **string** and the stats rollups concatenate instead of adding.
   It is also single-connection, so the pool and the real `.rowCount` /
   SQLSTATE-`23505` error shapes are only exercised there.

`schema/pg.ts` is imported by exactly one module under `src/` —
`state/pg-client.ts`, which needs it to build the client (`tablesOf()` reads
the schema back off the Drizzle instance, and one built with the *sqlite*
schema would send `1` into a `boolean` and `JSON.parse` an already-parsed jsonb
value). Nothing else may name it; the isolation test pins that too.

What actually differs is funnelled through **`src/state/dialect.ts`** — raw-SQL
execution (`rows`), rows-affected (`changes`), unique-violation detection
(`isUniqueViolation`), `LIKE` escaping, the `substr`-based day/hour buckets, and
the boolean rollup helpers. A store that reaches around that seam is a
portability bug. Timestamps stay ISO-8601 `text` in both dialects (lexicographic
ordering, dialect-neutral bucketing, zero data migration); JSON columns are
`text({mode:'json'})` on sqlite and real `jsonb` on Postgres, with the same
`$type<T>` on both so the store-facing type is identical.

## Async API

Every store method returns a `Promise`. `StateDb` is built by an **async
factory** — there is no public constructor:

```ts
const db = await StateDb.open(urlOrPath);          // production
const db = StateDb.fromClient(client, "postgres"); // tests, DI
```

`open()` normalizes what it is given (locked plan decision 9): `:memory:` passes
through, a `file:` URL passes through, `postgres(ql)://` takes the Postgres
branch, and anything else is treated as a filesystem path (resolved, then
`file:`-prefixed). Callers never build `file:` URLs themselves. On the sqlite
path it opens the client with `openSqliteClient()` (which sets `busy_timeout`
to 5000 ms on every connection the libsql pool opens), sets
`journal_mode=WAL`, wraps the client in the in-process write lock
(`withSqliteWriteLock`), runs the legacy pre-step, and applies
`drizzle/sqlite`; on the Postgres path it
resolves the driver, builds a pool and applies `drizzle/pg`. `close()` is async
too, and on Postgres it is load-bearing — it drains the pool.

**Where the URL comes from**, first hit wins: the `DATABASE_URL` env var → the
overlay's `database.url` → `config/default.yaml`'s `database.url` (ships
`null`) → `file:` + `config.dbPath`, i.e. `DB_PATH` or
`$STATE_DIR/lastlight.db`. The last case is the pre-Drizzle behaviour, so an
existing deployment that sets none of them changes nothing.

**A `postgres://` URL belongs in `DATABASE_URL` (the gitignored
`instance/secrets/.env`), never in the overlay `config.yaml`.** `database.url`
is a real YAML slot, so putting it there is the obvious move and it is wrong:
the overlay is a git repo with a GitHub remote, and the dashboard's masking
happens at render time, which cannot un-commit anything. `lastlight server
setup` therefore writes this one slot through `buildEnvContent()` — the only
config value it treats as a secret.

**Credential redaction.** `redactPublic()` masks the userinfo of any string
that is a `postgres://` URL, wherever it appears in the public config bundle,
and the boot log passes `dbTarget` through the same `redactDbUrl()`. The rule
is by VALUE rather than by key because `SENSITIVE_KEY_RE` must not match `url`
(that would blank `publicUrl`, `avatarUrl` and friends) — and because a `file:`
URL should stay legible in the provenance view, which is the whole point of it.

## Moving an existing database to Postgres

`src/state/data-migrate.ts` + the `lastlight-state` entry point copy a live
SQLite database into a Postgres one, one way:

```bash
lastlight server db check                  # can the agent reach the server?
lastlight server db migrate --dry-run      # per-table row counts, writes nothing
lastlight server db migrate                # copy, then verify counts
```

The CLI runs these **inside the agent image** (`docker compose run --rm
--no-deps --entrypoint node agent /app/dist/state/state-cli.js …`), because
`packages/cli` may never gain an edge to `lastlight-core`, where the drivers
and schemas live. With no `--to`, the container's own `DATABASE_URL` is the
target, so the credential never reaches the host's process list.

It is a read-and-insert loop through the two Drizzle schemas, not a
dump/restore, and that is the design: both schemas carry the same `$type<T>` on
every column, so the JS value in the middle is dialect-neutral. A text
transport would have to know that `success` is `0/1` here and `false` there,
and that `context` is a string here and a document there.

Four properties, each of which is a data-loss bug if dropped:

- **Both ends are migrated first** — each side is opened through
  `StateDb.open()`, so a source that is behind on migrations is brought current
  before anything is read. Opening it is a WRITE, so the agent must be stopped
  (the CLI checks, and offers to stop it).
- **FK order** — `messaging_sessions` before `messaging_messages`, the only
  declared foreign key in the schema. `TABLE_ORDER` encodes it.
- **The target must be empty** unless `--truncate` — copying into a populated
  database half-succeeds on PK collisions and leaves an interleaved mess.
- **Coverage is checked against the schema's own exports** on every run, so a
  new table added later fails loudly instead of being silently skipped.
- **Values are translated where the two schemas differ** — only OpenWorkflow's
  `ow_*` tables, whose DDL is its own: JSON text becomes `jsonb` and ISO-8601
  text becomes `timestamptz`. The pairs are derived from the columns' types,
  not listed, so a column upstream adds is covered. Tested by writing state
  through OpenWorkflow's SQLite backend and reading it back, equal, through its
  Postgres backend.
- **One foreign key closes a cycle** — `ow_workflow_runs.parent_step_attempt_*`
  points at `ow_step_attempts`, which point back at their run — so those
  columns are inserted NULL and set by a second pass once every table is in.

`messaging_messages.id` is the one value that does not survive: it is
`AUTOINCREMENT` on SQLite and `GENERATED ALWAYS AS IDENTITY` on Postgres, which
rejects an explicit value. Nothing references it, and rows are read in id
order, so the message sequence is preserved. Two other differences are inherent
and immaterial: Postgres normalizes **jsonb key order**, and `SUM()` over
floats accumulates in a different order (a last-ULP difference in
`dailyStats().costUsd`; the per-row `cost_usd` values are identical).

Verified against a 43 MB copy of drizby production (4,666 rows across all
fifteen tables): 0.7 s, every row of `executions` and `workflow_runs`
field-for-field identical modulo jsonb key order, and the harness boots and
writes against the result.

Two consequences worth stating, because they are not local to this page:

- **`lastlight-workflow-engine`'s ports are async.** `RunStore`,
  `ExecutionLedger` and `PhaseReporter` declare `Promise<T>`; `StateDb`
  satisfies them structurally, fenced by
  `tests/workflows/state-store-contract.test.ts`.
- **`:memory:` is unsafe for anything that transacts.** The libsql local client
  is a connection pool, but an in-memory database exists only on the connection
  that opened it, so its pool is capped at one — and an open transaction holds
  that one, so a read issued meanwhile fails at once with `TRANSACTION_ACTIVE`.
  Tests use `makeTestDb()` (`tests/helpers/state-db.ts`), a per-test temp file.
  On a file database the pool has several connections, so a plain write racing
  an open transaction runs on a second one, fails `SQLITE_BUSY: database is
  locked`, and leaves an un-reset statement that fails the next commit on that
  connection (`cannot commit transaction - SQL statements in progress`). So every SQLite write —
  one statement, or a whole transaction — holds one in-process lock
  (`withSqliteWriteLock`, `src/state/sqlite-write-lock.ts`); reads skip it. The
  op serializer in `src/state/client.ts` still orders the nine transaction
  sites (on both dialects), but on SQLite the write lock is the defense. Inside
  a transaction callback, write through `tx`, never the root client — that
  write would wait on its own transaction's lock.

## Wire contract

`/admin/api/executions` (and the other execution list routes) serve
**camelCase**, matching `dashboard/src/api.ts` exactly: `triggerType`,
`triggerId`, `startedAt`, `durationMs`, and `success?: boolean` — a real
boolean, `null`/absent while the row is still running. Drizzle's mapped rows
already have that shape; nothing re-serializes them. `ExecutionStore` holds one
aliased column list and one row mapper (issue #285) and every record-returning
read goes through both. `tests/admin/executions-wire.test.ts` pins it, including
that no `trigger_id`-style key leaks.

The one place the boolean change bites: a `success === 0` comparison silently
becomes `false` under boolean column mode. `consecutiveFailures()` reads
`=== false`; an inversion there turns every cron-failure alert off, which is why
it carries its own test.

The one declared foreign key (`messaging_messages.session_id`) **is enforced**.
Nothing sets `PRAGMA foreign_keys` explicitly — this document used to claim the
harness did — but both drivers default it on and reject an orphan insert, so it
has always bitten. The rebuild in step 1 toggles it off around its table swap
precisely because of that.

## Invariants

- **No unbounded text in `workflow_runs.scratch`.** Loop iterations
  store an `executions.id` reference; the text lives in `output_text`
  or in JSONL. The fix-marker harvest clamps every field it keeps and
  bounds the rendered attempt journal on both axes, for the same
  reason twice over: it is *also* replayed into every later prompt.
- **`session_id` is the join key between the two stores.** Every
  `executions` row that ran an agent has one; matching the JSONL
  filename joins them, and `transcript_path` records where that file is so
  the join never needs a directory walk.
- **Append-only by default.** Only `cron_overrides`,
  `workflow_overrides` and `usage_gate_overrides` permit deletion; everything else accumulates.
  Audit trail trumps disk usage.
- **JSONL truncation is for display, not retention.** The raw output
  is still on disk somewhere (workspace, stdout). A re-implementation
  that *deletes* the original content based on JSONL truncation is
  losing data.
- **Partial unique index** on `messaging_sessions` allows
  multiple inactive rows but exactly one active per key.
- **A feedback anchor's attribution is write-once.** It is set when the
  artefact is posted (Slack) or when its run finishes (GitHub) — the only
  moments the run is in hand. Nothing recomputes it later, because by then the
  only evidence would be timestamps.
- **List queries exclude blob columns.** The dashboard polls every
  5 s; reading `context` + `scratch` + `node_statuses` for every row
  would dominate the query cost. The list endpoint's projection is
  deliberate.
- **A read that returns an `ExecutionRecord` aliases every column.** The
  table is snake_case and the record is camelCase, so `SELECT *` cast to
  `ExecutionRecord[]` type-checks and silently yields `undefined` for every
  multi-word field — `issueNumber`, `startedAt`, `workflowRunId` (issue #285).
  It is not detectable by the compiler and it was not detectable by a test that
  never read those fields, so three reads had drifted: the Slack status report
  rendered `(started undefined)` and the admin cancel loop filtered
  `runningExecutions()` on a `workflowRunId` that matched no row. `ExecutionStore`
  now holds ONE aliased column list and ONE row mapper, shared by all four
  record-returning reads, so a new column is added to both or to neither.

## Current implementation

| Piece | File |
|---|---|
| `StateDb` — async `open()` / `fromClient()` factory, store wiring, shared import surface | `src/state/db.ts` |
| The Drizzle client, `tablesOf()`, and the connection-scoped op serializer | `src/state/client.ts` |
| The in-process SQLite write lock | `src/state/sqlite-write-lock.ts` |
| The portability seam (`rows` / `changes` / `isUniqueViolation` / buckets) | `src/state/dialect.ts` |
| Schema declaration — sqlite source of truth + Postgres name-parity mirror | `src/state/schema/sqlite.ts`, `src/state/schema/pg.ts` |
| OpenWorkflow's `ow_*` tables (#435), declared through `openworkflow-drizzle` | the end of both schema files |
| SQLite → Postgres row copy (`TABLE_ORDER`, value translation, the deferred FK pass) | `src/state/data-migrate.ts` |
| Generated migrations (journaled; shipped in the npm tarball and the image) | `drizzle/sqlite/`, `drizzle/pg/` |
| Pre-migrator compat step for pre-baseline deployments | `src/state/legacy-sqlite.ts` |
| `WorkflowRunStore` — `workflow_runs` + atomic lifecycle ops | `src/state/workflow-run-store.ts` |
| `ExecutionStore` — `executions` table + ops | `src/state/execution-store.ts` |
| `ApprovalStore` — `workflow_approvals` | `src/state/approval-store.ts` |
| `CronRunStore` — `cron_runs`, one row per cron fire (issues #341/#327) | `src/state/cron-run-store.ts` |
| `UserStore` — `users` identity (GitHub rows, Slack-only rows) | `src/state/user-store.ts` |
| `ActivityStore` — `activity_log`, one row per user action (issue #206) | `src/state/activity-store.ts` |
| `FeedbackStore` — `feedback_anchors` + `feedback_signals` (issue #255) | `src/state/feedback-store.ts` |
| `TeamStore` — the four `github_team*` / `github_visibility_sync` tables (issue #169) | `src/state/team-store.ts` |
| Lazy per-user team→repo resolver (budgets, fail-open, stale-while-revalidate) | `src/engine/github/team-visibility.ts` |
| Emoji → score vocabulary (both surfaces) | `src/engine/feedback/reactions.ts` |
| Reaction → signal ingest + OTel export | `src/engine/feedback/ingest.ts` |
| Slack anchors + live reaction handling | `src/engine/feedback/slack.ts` |
| GitHub anchor discovery + batched reaction poll | `src/cron/feedback-poll.ts` |
| JSONL writer + envelope translation | `src/engine/event-shim.ts` |
| Sandbox session reader (dashboard, DB-backed) | `src/admin/sessions.ts` |
| Chat session reader (dashboard, DB-backed) | `src/admin/chat-session-reader.ts` |
| Transcript-path boot backfill | `src/admin/transcript-index.ts` |
| Write → stream change signal | `src/state/change-signal.ts`, `src/admin/change-stream.ts` |
| Session manager (messaging) | `src/connectors/messaging/session-manager.ts` |

## Rebuild notes

- **Pick the split.** Resume state goes to a small, indexed store
  (SQLite, Postgres, any KV). Event stream goes to append-only files
  (JSONL, NDJSON, anything line-oriented). Don't put the event stream
  in the relational store.
- **Don't grow the resume state by accident.** Every blob column you
  add will end up read by the list query. If you find yourself adding
  `large_output TEXT` to a frequently-listed table, you have the
  wrong shape — write it to JSONL or to a separate small table the
  list endpoint doesn't read.
- **Index the list query, not everything.** The hot path is "recent
  rows, status filter, name filter". One descending index by
  `started_at` is doing most of the work.
- **Make `session_id` the join.** It's the only stable id the agent
  runtime hands you; everything else (taskId, workflow_run_id) is
  harness state.
- **Migrate additively, and journal it.** Drops, narrowings, renames are all
  high-risk on a running system. Adding a column with a NULL default
  is safe. Record each migration as applied so it runs once — boot-time DDL
  that re-executes forever is idempotent only by hand-maintained convention,
  and that convention cannot express a data backfill.
- **Plan for `restart_count` from day one.** Crash loops are a
  certainty. Cap them at the schema level so a stuck workflow can't
  consume the database.
- **Split the store per table.** The intended pattern (issue #97) is one
  store class per table — `WorkflowRunStore`, `ExecutionStore`,
  `ApprovalStore` — over **one shared query client with a dialect seam**, with
  the schema declared in its own module and `db.ts` kept as the single import
  surface that wires them together. The accessor sprawl that grows on a
  monolithic db file is the thing this avoids.
- **If a second database might ever matter, make the store API async on day
  one.** Sync-over-a-sync-driver is the decision that is expensive to undo: the
  flip rippled through every store, every consumer, the workflow engine's
  published ports and ten test files. The dialect seam was the cheap part.
