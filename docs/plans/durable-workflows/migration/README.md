# #435 migration plan

This folder is the execution plan for moving Last Light from the YAML workflow engine to durable TypeScript workflows on OpenWorkflow. It follows the prerequisites phase ([`../10-prerequisites.md`](../10-prerequisites.md)), where every spike passed. Each phase has its own file, so we can execute one phase at a time and pause between phases.

This is the largest change to Last Light's core since the monorepo move. It touches dispatch, admission, approvals, the runner, every built-in workflow, the dashboard and the evals. **When it lands matters as much as how it's built.** See [Landing strategy](#landing-strategy) below.

## Inputs

- Decisions: [`../09-decisions.md`](../09-decisions.md), including the 2026-12-11 amendments. Where an amendment and the original disagree, the amendment wins.
- Engine design decisions 16–24 (grilled 2026-12-12): [`00-engine-design.md`](00-engine-design.md). Every PR in this plan follows them.
- Run mapping, pr-review port shape, design rules 1–7, and store changes: [`../10-prerequisites.md`](../10-prerequisites.md).

Fixed constraints:

- One-go cut-over in production: no per-workflow flag and no dual engine.
- Delivered as **dormant PRs to main** (compiled and tested, unreachable from dispatch), then **one cut-over PR**.
- Ports parse agent output with `ctx.agent(name, { parse })`. `submit_result` is a follow-up.
- `openworkflow@0.12.0` and `openworkflow-drizzle@0.1.0` are pinned exactly. `openworkflow-graph` is a separate public module (`cliftonc/openworkflow-graph`, npm), consumed with an exact pin (0.2.0, which added `diffWorkflows` for the compatibility gate).
- `forkRun` and snapshots come in the release after the cut-over. Overlay TypeScript workflows are Phase 6, targeted at the first release after the cut-over (decided 2026-12-13). The plan interpreter and the webhook inbox are out of scope.

## Phases

| Phase | File | Changes prod behaviour? | Entry gate | Exit gate |
|---|---|---|---|---|
| 0. Building blocks | [`phase-0-building-blocks.md`](phase-0-building-blocks.md) | No (except the pg pool fix) | — | openworkflow-graph published (**done**, 0.1.1); scripted provider and e2e harness merged; docs merged |
| 1. Dormant foundation | [`phase-1-foundation.md`](phase-1-foundation.md) | Only additive schema, released normally | Phase 0 exit; schema-touching in-flight PRs landed or rebased (see below) | Durable runtime runs every Spike A–E scenario as real tests on SQLite, PGlite and Postgres |
| 2. Dormant ports | [`phase-2-ports.md`](phase-2-ports.md) | No | Phase 1 exit; #497 merged or parked | All agent workflows ported (17 since #556 added `ticket-comment`), graph gate green, must-pass e2e green on the durable engine |
| 3. Cut-over PR | [`phase-3-cut-over.md`](phase-3-cut-over.md) | **Yes: everything** | Phase 2 exit; landing criteria met | Merged after the rollback rehearsal |
| 4. Rehearse and roll out | [`phase-4-rollout.md`](phase-4-rollout.md) | Yes | Cut-over PR approved | the canary host healthy through the soak, then the other hosts deployed |
| 5. The release after | [`phase-5-after.md`](phase-5-after.md) | Yes, small | Phase 4 exit | YAML schema dropped; follow-ups filed |
| 6. Overlay TS workflows | [`phase-6-overlay-workflows.md`](phase-6-overlay-workflows.md) | Slices 1–2 no; slices 3–6 only for overlays that ship `instance/workflows/*.ts` (and `routes:` is retired) | Phase 3 merged (met) | An overlay can add a workflow and fork a built-in, replacing it by name, with its own triggers |

Phases 0–2 can overlap with normal feature work. Phase 3 is the only point where the two collide.

## Landing strategy

### Principles

1. **Everything before the cut-over is dormant.** Phases 0–2 merge continuously and ship in ordinary releases, with no change in production behaviour. The additive schema (new `workflow_runs` columns, `ow_*` tables) therefore reaches both hosts **before** the cut-over, so the cut-over release changes dispatch, not storage. Any pre-cut-over release is a safe rollback target, because the rollback guard (`workflow_runs.engine`, `KNOWN_RUN_ENGINES`) is already on main.
2. **The parity ledger keeps ports honest while YAML keeps changing.** Once a workflow's port has merged, any PR that changes that workflow's behaviour must either change the port in the same PR or add a line to [`parity-ledger.md`](parity-ledger.md). That covers the YAML file, the prompts it consumes, its handlers, and runner or admission behaviour it relies on. A CI check flags PRs that touch `apps/server/workflows/*.yaml`, `apps/server/src/workflows/handlers/**`, `runner.ts`, `admission.ts` or `resume.ts` without either. The cut-over PR does not merge with open ledger lines.
3. **A short, announced freeze.** From the moment the cut-over PR is ready for review until the canary host is healthy on it, nothing merges that touches the YAML engine, the runner, admission, approvals or a workflow. Target: one week or less.
4. **One host is the canary**, and the others move only once it's healthy.

### When to cut over (all must hold)

- Every open PR that touches the runner, admission, resume, approvals or a YAML workflow is **merged and ported**, or **explicitly parked** until after the cut-over. None is half-way.
- The previous release has been on the canary host for a few days with no incidents, so a rollback lands on known-good code.
- The user is available for the week after the deploy. **Avoid holiday periods.** Late December is a poor window; early January is better.
- Parked approvals on both hosts are few and known. In-flight YAML runs are failed with a re-run link.
- No other risky release is in flight, such as the unreleased Postgres Phase 6 or a sandbox image change.

### In-flight PRs (snapshot 2026-12-12)

| PR | What | Overlap with #435 | Recommendation |
|---|---|---|---|
| #538 | Type-check server tests in CI | Touches YAML workflow tests and `workflow-engine` `test-support/fakes.ts` | **Merged 2026-12-12** (`be0829d4`). |
| #508 | Approve/remove managed repos from the dashboard | Schema (`harness_settings`, pg `0006` / sqlite `0007`) | **Merged 2026-12-12** (`8991d207`), with a reset-confirm guard and a discovery-failure label fix pushed before the merge. |
| #512 | Toggle autonomous builds per repo | **No migration**, and no runner or admission changes. The router, build gate, discovery cron and board read `isAutonomousRepo()` live | **Not a phase blocker.** The author is rebasing (asked 2026-12-12). It must land or be parked before the `build` port, which, like crons-as-data (Phase 1 PR 6), must call `isAutonomousRepo()`. |
| #502 | Signed outgoing webhooks for run start, approval and finish | Start, approval and terminal observers on `workflow-run-store.ts`; the durable runtime must fire the same ones | **Returned to the author 2026-12-12.** Since #519, approval-resume goes through `admitRun`, so `run.started` fires again on every approval (probe test confirmed). Suggested fix: a nullable `admitted_at`, so "started" means first admission, which is also when the durable path creates the OpenWorkflow run. Adds a migration (coordinate with #497). Land before Phase 1 PR 3. Its migration renumbers after Phase 1 PR 1's. |
| #497 | Opt-in Claude Code runtime for phases | The executor pieces (session, leak scan, notes publish) sit below `ctx.agent` and carry over unchanged. Overlap: `promptContextFor(model)`, plus the `usage_limit` requeue with a `not_before` column | **Decided: land before Phase 2.** Returned to the author 2026-12-12 for a rebase (9 conflicts, migration renumbering after #508, reconcile with #519, coordinate with #502) and the open orchestrator point. A full security review follows the rebase. Mapping recorded in `00-engine-design.md` decision 22. **2026-12-13:** Phase 1 PR 1 now defines `not_before` (same column, comment and semantics), so #497's rebase drops its own column and migration. |
| #519 (merged) | Approval-resume through admission, `enqueued_at` queue clock | **Already the Spike B model on YAML:** a decision re-queues the run, and admission resumes it | Phase 1 PR 1 orders the queue by `admit_priority DESC, COALESCE(enqueued_at, started_at)`, and builds the resolve-and-requeue store ops on `markQueued` / `enqueuePausedLocked` instead of new code. |
| #451 → #539 | Keep autonomy stage approval gates, including across resume | Approval-gate logic in `runner.ts` and `resume.ts` | **Merged 2026-12-12** (`67eb024a`). The `build` port needs a parity test that autonomy stage gates hold across resume. Decision 20 (options frozen at dispatch) makes that structural. |
| #528 | Jira webhook registration | None | Independent. |
| #540, #541 | Provider keys out of the sandbox env (per-turn `credentialEnv`, value-based redaction), and the model gateway for built-in providers | Below `ctx.agent` (executor, orchestrator, sandbox adapters), so they carry over. New in the durable engine: step outputs, the run input, prompt snapshots and OpenWorkflow's own logging must never hold a key | **Merged** (v0.43.0, v0.44.0). Carried by decision 22's credential rule, the Phase 1 redaction middleware and credential canary, and the Phase 4 check. |

Re-check this table at every phase gate. New PRs touching the areas above go into it.

## Status

| Phase | Status | Notes |
|---|---|---|
| 0 | Exit gate met (2026-12-13) | Items 1, 3 (#543), 4 (#544), 5 (#542) and 6 (#546) done. Item 2 posted (openworkflowdev/openworkflow#1088), waiting on the maintainer; it may run alongside Phase 1. |
| 1 | Done (2026-12-14) | PR 0 (storage foundation) #547, PR 1 (schema and store) #550, PR 2 (durable API) #549, PR 3 (runtime in core) slice 1 #554 and slices 2a–5 plus every Spike A–E scenario as a real test #555. The runtime is in core and dormant behind `durable.enabled` (default off), with no durable workflows registered. Build log and decisions in `phase-1-foundation.md`. |
| 2 | Done (2026-12-14) | Merged as #558 (`f89aaa37`, 16 ports) and #560 (`a566ce36`, `ticket-comment`, the 17th, and the Jira twins). Exit gate met. Slice log in `phase-2-ports.md`. |
| 3 | Done (2026-12-16) | Slices 1+2 and the trial fixes #565 (`5f212c2b`), slice 3 #566 (`5b9a4c45`), slices 4–5 plus the cut-over gap fixes and two prod bug fixes #578 (`df9feb75`). The YAML dialect is deleted; overlay `workflows/*.yaml` refuses boot. Released as v0.49.0 (breaking minor). |
| 4 | Done (2026-12-17) | Released as v0.45.0 (2026-12-15), deployed to drizby as the canary, then v0.46.0 and v0.47.x. Labs moved to the durable engine on v0.47.1 (2026-12-16). v0.49.0 (the YAML delete) and v0.50.x (Phase 6) went to drizby first; both hosts run v0.50.2 since 2026-12-17. The step 1 rollback rehearsal was not recorded in this plan. |
| 5 | Done (2026-12-17) | No schema dropped (user's call: the two YAML-only columns, `restart_count` and `requested_by`, stay, so rollback stays possible). `retireYamlRuns` became `closeEngineLessRuns`; the YAML-only guards, the explore-reply scratch resume and the dead store methods are gone. Follow-ups filed (#586 `submit_result`, #587 graph-edge coverage, #588 snapshots and `forkRun`, split out of this phase); spike branches deleted. The two upstream asks go as PRs to OpenWorkflow. See `phase-5-after.md`. |
| 6 | Done: shipped in v0.50.0 (#579, 2026-12-17) | All six slices built on `feat/durable-phase-6` (local): the public module, `on:` triggers with named guards (`routes:` retired), the PR lock queueing, the overlay loader with version and asset rules, `workflows.<name>` config, `lastlight fork` / `--upstream-diff` / `lastlight-workflows check` / graphs on deploy, evals through the same loader, the three exit-gate e2e scenarios and the docs (`/docs/workflows/authoring`). Exit gate met. Slices 3–6 ship together as one feature release, on the user's OK. See `phase-6-overlay-workflows.md`. |
