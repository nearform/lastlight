/**
 * The `GitSandboxAccess` a durable step's agent turn is minted with (#435).
 *
 * The same fields the YAML runner's `gitSandboxAccessForWorkflow` builds, but
 * derived from the workflow DEFINITION's `policy` rather than a lookup of the
 * workflow's YAML by name: after the cut-over there is no YAML to look up, and
 * an overlay TS workflow (Phase 6) has only its definition. The per-run facts
 * (branch to pre-populate, PR base, fork head ref) come from the run's frozen
 * input vars, so a resumed run clones exactly what it started with.
 */

import type { GitAccessProfile, GitSandboxAccess } from "lastlight-workflow-engine";
import type { WorkflowPolicy } from "lastlight-workflow-engine/durable";
import type { Json } from "lastlight-workflow-engine/durable";

const str = (v: Json | undefined): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export function durableGitAccess(req: {
  policy: WorkflowPolicy;
  /** The `workflow_runs` id: the workspace's owning-run marker. */
  runId: string;
  vars: Record<string, Json>;
  /** The step's own profile; the workflow's `policy.gitAccess` when the step sets none. */
  profile?: GitAccessProfile;
}): GitSandboxAccess {
  const { policy, vars } = req;
  const profile = req.profile ?? policy.gitAccess;
  return {
    owner: String(vars.owner ?? ""),
    repo: String(vars.repo ?? ""),
    profile,
    // Never the App PEM: the harness mints a profile-scoped token instead (see
    // gitSandboxAccessForWorkflow).
    allowMcpAppAuth: false,
    prePopulateBranch: str(vars.prePopulateBranch),
    // The run's own branch, as the YAML runner's `runBranch`: Claude Code
    // notes publish only to it.
    runBranch: str(vars.branch),
    baseBranch: str(vars.baseBranch),
    headFetchRef: str(vars.headFetchRef),
    runId: req.runId,
    // Clone depth follows the profile actually minted: only a pushing profile
    // needs history.
    shallow: profile !== "repo-write",
    recreateFromBase: policy.workspace === "per-target-recreate",
  };
}

/**
 * A durable run's workspace key (`taskId`), from the definition's `policy`
 * rather than a lookup of the YAML by name, in the YAML engine's shapes
 * (`workflowScopedTaskId`): the fix family shares `<repo>-<n>-fix`, a
 * per-target workspace is `<repo>-<n>-<workflow>` so a re-run lands on the same
 * directory, and anything else gets its own directory per run.
 */
export function durableTaskId(req: {
  policy: WorkflowPolicy;
  workflow: string;
  repo: string;
  /** The issue or PR number, if the run has one. */
  number?: number;
  runId: string;
}): string {
  const { policy, workflow, repo, number } = req;
  if (number !== undefined && policy.prFixShaped) return `${repo}-${number}-fix`;
  if (number !== undefined && policy.workspace !== "per-run") return `${repo}-${number}-${workflow}`;
  return `${repo || "slack"}-${number ?? "run"}-${workflow}-${req.runId.slice(0, 8)}`;
}
