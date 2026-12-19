/**
 * The `GitSandboxAccess` a durable step's agent turn is minted with (#435).
 *
 * Derived from the workflow DEFINITION's `policy`, never a lookup by name: an
 * overlay TS workflow (Phase 6) has only its definition. The per-run facts
 * (branch to pre-populate, PR base, fork head ref) come from the run's frozen
 * input vars, so a resumed run clones exactly what it started with.
 */

import { createHash } from "node:crypto";
import type { GitAccessProfile, GitSandboxAccess } from "lastlight-workflow-engine";
import type { WorkflowPolicy } from "lastlight-workflow-engine/durable";
import type { Json } from "lastlight-workflow-engine/durable";
import { targetKey, type RunTarget } from "../run-target.js";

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
    prePopulateBranch: str(vars.prePopulateBranch),
    // The run's own branch: Claude Code notes publish only to it.
    runBranch: str(vars.branch),
    baseBranch: str(vars.baseBranch),
    headFetchRef: str(vars.headFetchRef),
    runId: req.runId,
    // Clone depth follows the profile actually minted: only a pushing profile
    // needs history.
    shallow: profile !== "repo-write",
    recreateFromBase: policy.workspace === "per-target-recreate",
    ...(boundPull(vars.prNumber) !== undefined ? { boundPullNumber: boundPull(vars.prNumber) } : {}),
  };
}

/** The run's PR number, when its vars carry a positive integer one. */
function boundPull(v: Json | undefined): number | undefined {
  const n = typeof v === "string" && /^[1-9][0-9]{0,9}$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * The repository part of a workspace key: `<owner>-<repo>` lowercased and
 * slugged, plus a short hash of the full `owner/repo` (the shape of
 * `repoCacheVolume` in `sandbox/docker.ts`). The owner is part of it so
 * same-named repositories under different owners never share a checkout, and
 * the hash keeps names the slug folds together (`a-b/c`, `a/b-c`) apart.
 * Lowercased because GitHub names are case-insensitive. One path segment of
 * `[a-z0-9_.-]`, safe in a directory, a container name and a k8s slug.
 */
export function workspaceRepoKey(owner: string, repo: string): string {
  const full = `${owner}/${repo}`.toLowerCase();
  const slug = full.replace(/[^a-z0-9_.-]+/g, "-").slice(0, 60);
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 10);
  return `${slug}-${hash}`;
}

/**
 * A durable run's workspace key (`taskId`), from the definition's `policy`:
 * the fix family shares `<repoKey>-<n>-fix`, a per-target workspace is
 * `<repoKey>-<n>-<workflow>` so a re-run lands on the same directory, and
 * anything else gets its own directory per run. `<repoKey>` is
 * {@link workspaceRepoKey}. A Jira ticket's run keys on the ticket where an
 * issue's keys on its number: `<repoKey>-jira-kan-7-<workflow>` (#501).
 *
 * Workspaces created under the older owner-less `<repo>-…` key are not
 * reused (the next run clones fresh); the sandbox sweep removes them by age.
 */
export function durableTaskId(req: {
  policy: WorkflowPolicy;
  workflow: string;
  owner: string;
  repo: string;
  /** What the run is keyed on (`run-target.ts`), if anything. */
  target?: RunTarget;
  runId: string;
}): string {
  const { policy, workflow, owner, repo, target } = req;
  const repoKey = repo ? workspaceRepoKey(owner, repo) : "";
  if (target?.kind === "github" && policy.prFixShaped) return `${repoKey}-${target.number}-fix`;
  const key = target && targetKey(target);
  if (key !== undefined && policy.workspace !== "per-run") return `${repoKey}-${key}-${workflow}`;
  return `${repoKey || "slack"}-${key ?? "run"}-${workflow}-${req.runId.slice(0, 8)}`;
}
