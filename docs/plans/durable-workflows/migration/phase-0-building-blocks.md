# Phase 0: release the building blocks

**Goal:** everything the ports depend on is published or merged, so porting never waits on tooling.

**Changes prod behaviour?** No, except item 6, which is a production bug fix.

**Entry gate:** none. **Exit gate:** items 1, 3, 4 and 5 done. Items 2 and 6 can run in parallel with Phase 1.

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

## 2. Upstream proposal for the graph

Draft an issue for openworkflowdev/openworkflow. It links the repo and npm package, includes a Mermaid render of an example workflow, and offers a run-view overlay for their dashboard with step attempts highlighted. It can move to `@openworkflow/graph` if they want that. Show the user the text before posting, post once, and never press the maintainer.

## 3. Scripted model provider (`feat/agentic-pi-scripted-provider`)

Built (`4d13b216`, `0b4df032`, `67455153`). Before the PR:
- review the new `exports` map on the published `agentic-pi`, keeping the `./dist/*` passthrough so external deep imports don't break;
- note the `exports` change in agentic-pi's own release notes.

Open the PR, then merge it.

## 4. End-to-end harness (`feat/e2e-harness`)

Built (`47e663c8`, `b1de638c`, `e1356fde`, `3d11a063`, `01f5c47d`): `startServer(opts)`, `FakeGitHub` in `lastlight-shared/test-support`, and issue-triage, build and pr-review green on YAML. Extend it before merging:

- add git-data endpoints (refs, trees, commits) and the GraphQL thread-resolution calls to `FakeGitHub` (`packages/shared/src/test-support/fake-github.ts`), so scripted agents push with `github_publish` instead of git;
- add a pr-review scenario with `review.analysis` on, covering thread resolution on re-review and the ledger.

Then merge it, along with its `e2e` CI job. This is the behavioural baseline that every port is measured against.

## 5. Design record

Branch `docs/durable-prereqs`: `09-decisions.md` amendments, `10-prerequisites.md`, `spike-f/`, and this `migration/` folder. Run docs-sync, then open the PR. The `submit_result` follow-up issue (text in the `10-prerequisites.md` appendix) is filed **after** the cut-over ships.

## 6. Outside #435: the pg pool `'error'` listener

`apps/server/src/state/pg-client.ts` creates pools with no `'error'` listener. A `57P01` on an idle connection can crash the process. File an issue and a small PR adding listeners that log through `logger("pg")`, with a test that emits an error on an idle client.
