# Phase 3: the cut-over PR

**Goal:** one PR switches Last Light to the durable engine and deletes the YAML dialect.

**Changes prod behaviour?** Yes. Everything about how workflows run.

**Entry gate:** Phase 2 exit, the parity ledger empty, and the [cut-over criteria](README.md#when-to-cut-over-all-must-hold) met. Announce the freeze when the PR is ready for review ([principle 3](README.md#principles)).

**Exit gate:** merged after the rollback rehearsal in Phase 4 step 1 passes against this PR's build.

## Contents

**Switch over**

- Dispatch, the router, approvals (`handleApprovalResponse`, `POST /approvals/:id/respond`, the reply path) and the crons switch to the durable runtime and the new store operations.
- Boot order: migrations, then the retired-version sweep, then the durable worker, then admission.
- `KNOWN_RUN_ENGINES = ['durable']`. At boot, YAML runs still in flight are failed with an "engine upgraded, re-run" link on their issue or PR.

**Delete the YAML dialect**

- `schema.ts`, the YAML parts of `templates.ts` (prompt rendering stays), `loop-eval.ts`, `dag.ts`, `scheduler.ts`, `phase-executor.ts`, and the YAML path in `resume.ts`.
- `apps/server/workflows/*.yaml`, the `scratch.*` harvests, `seedReviewTriage` and `promoteFlakyDiagnosis`.
- `lastlight fork` for workflow YAML is retired (prompt and skill forking stays).
- The loader rejects `instance/workflows/*.yaml` at boot, with an error naming the replacement (decision 9).

**No destructive migrations.** YAML-only tables and columns stay until Phase 5.

## Gates

- The decision 8 must-pass e2e scenarios on the durable engine.
- The replay test over recorded histories.
- The graph gate: zero opaque nodes and names for every built-in, and every recorded step name matched.
- The root `pnpm turbo run typecheck test build`.

## Docs

- Run docs-sync.
- Update `apps/server/spec/` (workflows, approvals, dashboard) and the www pages that describe workflows and overlays.
- Rewrite `apps/server/src/workflows/CLAUDE.md` and `packages/workflow-engine/CLAUDE.md` for the durable layer. Update the root `CLAUDE.md` workspace map.
- Breaking-change note: overlay workflow YAML now fails at boot. Say that overlay TypeScript workflows replace it in [Phase 6](phase-6-overlay-workflows.md), with the target release, and make the boot error say the same.
