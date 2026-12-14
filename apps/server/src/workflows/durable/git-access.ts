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
    baseBranch: str(vars.baseBranch),
    headFetchRef: str(vars.headFetchRef),
    runId: req.runId,
    // Clone depth follows the profile actually minted: only a pushing profile
    // needs history.
    shallow: profile !== "repo-write",
    recreateFromBase: policy.workspace === "per-target-recreate",
  };
}
