# Phase 5: the release after

**Goal:** remove what the cut-over kept for rollback, and start the deferred work.

**Entry gate:** Phase 4 exit, with both hosts healthy on the cut-over release and no rollback expected.

- **Drop the YAML-only schema** (tables and columns only the YAML engine used), on both dialects. From this release on, rolling back past the cut-over is no longer possible. Say so in the release notes.
- **Snapshots and `forkRun`** (decision 11): built on the BlobStore run namespace and the checkpoint format from decision 17, with more checkpoints plus a fork API that overrides options (decision 20).
- **File the follow-up issues:**
  - `submit_result` / typed agent outcomes (text in the [`10-prerequisites.md` appendix](../10-prerequisites.md#appendix-follow-up-issue-draft-typed-agent-outcomes-through-submit_result));
  - overlay TS workflows (decision 9, design in [`../04-overlays.md`](../04-overlays.md));
  - the plan interpreter (decision 2);
  - graph-edge coverage as a gate for new workflows (decision 23).
- **Upstream asks**, raised once with evidence and never pressed: a hook or log line for a missing definition, and a version filter on `listWorkflowRuns`.
- **Clean up:** delete the spike branches and worktrees (`spike/durable-workflows`, `spike/durable-prereqs`, `spike/prereqs-*`).
