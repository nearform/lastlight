# Phase 0: release the building blocks

**Goal:** everything the ports depend on is published or merged, so porting never waits on tooling.

**Changes prod behaviour?** No, except item 6, which is a production bug fix.

**Entry gate:** none. **Exit gate:** items 1, 3, 4 and 5 done. Items 2 and 6 can run in parallel with Phase 1.

**Exit gate met 2026-12-13:** items 1, 3, 4 and 5 are done. Item 2 is posted and waiting on the maintainer. Item 6 is in review.

Every push, publish or post below is confirmed with the user at the time it happens. No commit or PR carries Claude attribution.

## 1. openworkflow-graph → `cliftonc/openworkflow-graph` — DONE (2026-12-12)

- Public repo [`cliftonc/openworkflow-graph`](https://github.com/cliftonc/openworkflow-graph), CI green on Node 22 and 24 plus a demo-site job.
- npm: 0.1.0 published by hand, then **0.1.1 from the release workflow** (`publish.yaml`: a GitHub Release publishes through npm trusted publishing, with provenance). The tarball is `dist/`, `schema/`, README and LICENSE only (48 files, 73 kB), enforced by a test.
- Beyond the plan, 0.1.x also ships:
  - `/live`: `overlayFromAttempts()` turns `listStepAttempts()` rows and the run into per-node status (succeeded, running, retrying, failed, sleeping, waiting, canceled); DOT and Mermaid draw it with badges.
  - `/react`: `<WorkflowGraph>`, React Flow laid out with ELK, with the live overlay, click and hover handlers, and follow-the-active-node. `react`, `@xyflow/react` and `elkjs` are optional peers loaded only by this entry.
- Demo site (public Fling): https://openworkflow-graph.infinitesoftwarefactory.com/ — five example workflows, click-to-source, three renderers, scripted live runs.
- openworkflow-drizzle got the same release workflow; its 0.1.1 published the same way.

A 0.2.0 follows in Phase 1. It adds `diff(oldGraph, newGraph)`, which classifies each change as allowed, warn or fail relative to park points ([decision 21](00-engine-design.md#21-the-graph-is-the-compatibility-contract-with-a-quiet-gate)), and the edge-coverage helper ([decision 23](00-engine-design.md#23-testing)).

## 2. Upstream proposal for the graph — POSTED (2026-12-12, openworkflowdev/openworkflow#1088)

Posted as a short note: what it is, the repo link, and a request for a link from the official docs. That is the one post. The rest of the original pitch (the npm link, a Mermaid render, the dashboard run-view overlay, a move to `@openworkflow/graph`) is held back for that thread, and only if the maintainer replies with interest. Show the user the text first. Don't comment again unprompted.

The original brief: draft an issue for openworkflowdev/openworkflow. It links the repo and npm package, includes a Mermaid render of an example workflow, and offers a run-view overlay for their dashboard with step attempts highlighted. It can move to `@openworkflow/graph` if they want that. Show the user the text before posting, post once, and never press the maintainer.

## 3. Scripted model provider — DONE (2026-12-13, #543)

Merged as #543. It adds `agentic-pi/testing` (`registerScript`, `expect`, `assertConsumed`, `failures`) and a `scripted/<key>` provider. Script sessions bind by prompt match.

- The `exports` map uses the `default` condition, so `require()` keeps working. It keeps the `./dist/*` passthrough, so external deep imports don't break. `test/package-exports.test.ts` pins both.
- **Release notes, still owed:** the next agentic-pi release must note the `exports` map, and the item 4 cwd fix below.

## 4. End-to-end harness — DONE (2026-12-13, #544)

Merged as #544, with its `e2e` CI job (which also builds `lastlight-code-facts`). This is the behavioural baseline that every port is measured against: `pnpm --filter lastlight-core test:e2e`, and each scenario rewrites `apps/server/tests/e2e/histories/<scenario>.json`.

- `startServer(opts)` is extracted to `src/server.ts`. `FakeGitHub` lives in `lastlight-shared/test-support`.
- `fake-git-data.ts` serves branch refs and GraphQL `createCommitOnBranch` (STALE_DATA included) against a real bare remote, so scripted agents publish with `github_publish`. FakeGitHub also serves review thread ids, resolve/unresolve and cursor paging.
- Four scenarios:
  - issue-triage;
  - build, which publishes six commits;
  - pr-review with analysis off;
  - pr-review with `review.analysis` on. That one runs the whole sites pipeline, then a maintainer resolves the bot's thread, and the re-review folds the ledger to `resolved` and approves.
- **Production fix found on the way:** agentic-pi's `github_publish` / `github_clone` defaulted to the host process's cwd instead of the run's, when agentic-pi runs in-process. Docker was never affected. It goes in the agentic-pi release notes (item 3).
- **Follow-up, not filed yet:** on the analysis-on re-review, the ledger also gains a second `withheld` entry on the same line. The conservation floor re-files the cached hypothesis under a different title with no line, so its fingerprint differs.

## 5. Design record — DONE (#542)

Merged as #542. Branch `docs/durable-prereqs`: `09-decisions.md` amendments, `10-prerequisites.md`, `spike-f/`, and this `migration/` folder. Run docs-sync, then open the PR. The `submit_result` follow-up issue (text in the `10-prerequisites.md` appendix) is filed **after** the cut-over ships.

## 6. Outside #435: the pg pool `'error'` listener — DONE (#546, closes #545)

`apps/server/src/state/pg-client.ts` creates pools with no `'error'` listener. A `57P01` on an idle connection can crash the process. File an issue and a small PR adding listeners that log through `logger("pg")`, with a test that emits an error on an idle client.

Filed as #545, and reproduced against real Postgres 16: `pg_terminate_backend()` on an idle backend crashes the process. The fix PR (`fix/pg-pool-error-listener`) adds `watchPoolErrors()` on both drivers' pools. It has two tests, and both fail without the listener:
- a no-server unit test that emits the error on each pool;
- a real-server test in the `pg-integration` leg that terminates an idle backend.
