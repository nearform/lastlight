# Phase 2: dormant ports

**Goal:** all 15 agent workflows exist as `defineWorkflow` modules on main, tested on the durable engine, and unreachable from dispatch.

**Changes prod behaviour?** No.

**Entry gate:** Phase 1 exit. #497 merged or explicitly parked (#451 merged as #539) ([in-flight PRs](README.md#in-flight-prs-snapshot-2026-12-12)).

**Exit gate:**
- all 15 ports merged;
- graph gate green, with zero opaque nodes and names;
- the decision 8 must-pass e2e scenarios green on the durable engine;
- recorded histories captured for every port;
- the parity ledger empty.

## Starting a session

Phase 1 is merged (#555); everything below runs on `main`.

- **What exists.** `apps/server/src/workflows/durable/`: `engine/` (the OpenWorkflow adapter), `runtime.ts`, `services.ts` (+ `git-access`, `sessions`, `prompts`, `projection`, `middleware`, `checkpoint`, `workspace`, `telemetry`), `bridge.ts` (queue, admission, gates, capacity parks, cancel, sweeps), `retired-versions.ts`, `notify.ts`, `boot.ts` (`bootDurable`, built by `startServer` only when `durable.enabled`). The kernel and the `defineWorkflow` API are in `packages/workflow-engine/src/durable/`. Orientation: `apps/server/src/workflows/CLAUDE.md` (the `durable/` rows) and `phase-1-foundation.md` (decisions and deviations, per slice).
- **How a port is reached.** `startServer({ durableWorkflows: [definition] })` plus `durable.enabled: true`: `dispatchWorkflow` sends that workflow name to `DurableBoot.enqueue` instead of `runSimpleWorkflow`. Production ships neither until Phase 3.
- **Tests.** Unit: the in-memory harness (`workflowTest` from `lastlight-workflow-engine/durable/testing`; see `tests/workflows/durable/kernel.test.ts`). Database legs: `tests/workflows/durable/support/legs.ts` (SQLite, PGlite, and real Postgres with `PG_INTEGRATION=1 PG_TEST_URL=…` against a throwaway `postgres:16` container on its own port). E2E: `pnpm --filter lastlight-core test:e2e`. Gate: `pnpm turbo run lint typecheck test --filter=lastlight-core --filter=lastlight-workflow-engine`.

## Carried over from Phase 1

Left out of Phase 1 on purpose, each to land with the first port that needs it (issue-triage is the first):

- **The PR gate and the repo config layer for durable dispatch.** `dispatchWorkflow`'s durable branch runs after the managed-repo guard and the admin kill switch, but not `resolveRepoRunConfig`, the PR-scoped dispatch gate or a repo's `disabled.workflows`. Feed the repo layer in as an option layer (`optionLayers`), and decide which config keys each port's `options` read (an operator `workflowOptions.<name>` block, the repo layer's bounded subset).
- **Durable Retry.** Refused today (server `retryWorkflow` and the dashboard route, 409) because the row id is the engine's idempotency key. A retry needs a per-attempt key, and a decision on what a retried run replays.
- **A cancelled YAML run still leaves its gate pending** (a durable run's gates are closed when it ends, #555). Leave it unless a port's parity needs it.

## Every port

- Lives at `apps/server/src/workflows/durable/workflows/<name>.ts`, with the step-composing helpers in `workflows/durable/lib/`.
- Declares its `options` schema, covering every setting the YAML version reads from config today. There are no live config reads.
- Parses agent output into typed values with `ctx.agent(name, { parse })`. `scratch.*` harvests become explicit parse steps.
- Follows design rules 1–7 (`10-prerequisites.md`) and decisions 16–24.
- Has unit tests on the in-memory engine covering its branches: BLOCKED, caps, skipped phases and parse failures. The edge-coverage report is reviewed in the PR.
- Has an e2e scenario run on the durable engine, through the real server: the e2e harness already takes `durableWorkflows` (handed to `startServer({ durableWorkflows })`) and an overlay `config.yaml` with `durable.enabled: true`, which routes that workflow name to the durable engine. `tests/e2e/durable.e2e.test.ts` is the template (trigger via `/api/run`, park, restart, approve via the admin API, finish).
- Commits its graph file and records its e2e history.
- From its merge on, it's covered by the parity ledger: any later YAML change to the workflow must change the port too.
- Exports its `definition` and a composable `run(ctx, options)` from its module, so the `lastlight-core/workflows` barrel can re-export it and an overlay can shadow it by composing ([Phase 6](phase-6-overlay-workflows.md)).

The YAML→TS converter on the spike branch is a **reference only**. It shows what each workflow does today, including the hidden `scratch.*` writers. Ports are written by hand, in their final shape.

## Order

1. **The clean eight:** answer, dependabot-pr-merge, issue-comment, issue-triage, pr-comment, repo-health, security-feedback, security-review. Start with issue-triage, the first must-pass scenario.
2. **build, explore, verify, qa-test, demo.**
   - The checklist reporter moves onto `ctx.notify` plus hooks.
   - `requires_sandbox` and `final_message` become options and steps.
   - Must-pass for `build`: the BLOCKED stop; and park → restart → approve via the admin API → reviewer fix cycle → PR.
   - Carry #539's stage approval gates (`_autonomyGates`, add-only) as frozen options, with a test that they hold across resume. Carry #512's autonomy setting.
3. **pr-fix and dependabot-ci-fix.** Fix markers become explicit parse steps. Add the bot-branch routing case (#442).
4. **pr-review last**, in the [port shape from `10-prerequisites.md`](../10-prerequisites.md#pr-review-port-shape):
   - survey wrapped in one step, using the cache in `cache/unit-survey/`;
   - the site fan-out in one `sandboxSession`;
   - post-review split into plan, publish (idempotent) and ledger steps;
   - the classification block from `7db4fdb1`;
   - the dispatch half of #455 (`headFetchRef`, `prePopulateBranch`), plus reading `policy.prepopulatePrHeadRef`;
   - the dispatch-time `prState` in the run input for `resolveReviewPost`;
   - `ctx.agent` keeps the same executor, so #496 still holds, and so does #497's Claude Code runtime if it landed. So do #540's per-turn credentials and #541's model gateway: the site fan-out's lanes each resolve their own turn's credential, and the credential canary from Phase 1 runs on the port.

   Must-pass: inline comments posted, and a re-review on push that resolves threads, with `review.analysis` on.

## Checkpoint before Phase 3

Re-check the [in-flight PR table](README.md#in-flight-prs-snapshot-2026-12-12) and the [cut-over criteria](README.md#when-to-cut-over-all-must-hold). Pick the cut-over window with the user.
