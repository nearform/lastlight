/**
 * Per-workflow RUNTIME POLICY — the git-token profile a run is minted, how its
 * sandbox workspace is keyed and refreshed, whether it pre-populates a
 * synthesized branch or pins to a PR's real head ref, and whether it is shaped
 * like `pr-fix`.
 *
 * ## Why this is a workflow's own metadata
 *
 * All five of these used to be literal name tables in compiled core code — a
 * `switch` in the (deleted) YAML runner and four `new Set([...])`s here. A workflow that
 * exists only in a deployment OVERLAY could therefore never register itself
 * into any of them: it silently got `git_access: read` (cannot submit a
 * review, cannot push), a cold per-run clone, and no head-ref pinning (it
 * reviews the BASE branch and says nothing about it). The only way to ship a
 * first-class overlay workflow was a core patch naming an arm core does not
 * ship (issue #368).
 *
 * The failure mode is the one `./pr-scope.ts` documents for `pr_scoped`, and
 * this is the same refactor: everything these tables control is invisible in a
 * run's output until it isn't. So each is declared on the workflow — the
 * `policy` block of its durable definition (`WorkflowPolicy` in
 * `packages/workflow-engine/src/durable/define.ts`) — and read back off the
 * workflow catalog here (`./catalog.ts`), memoised on `catalogVersion()`.
 *
 * A name the catalog has never heard of — every in-process handler
 * (`chat`, `approval-response`, …), and any caller passing a bare skill name —
 * resolves to {@link DEFAULT_POLICY}, which is what the old tables' `default:`
 * arm and `Set.has() === false` gave it.
 */

import type { GitAccessProfile } from "lastlight-workflow-engine";
import { catalogVersion, listWorkflows } from "./catalog.js";

/** How a workflow's sandbox workspace is keyed, and how a re-run treats it. */
export type WorkspacePolicy = "per-run" | "per-target-reuse" | "per-target-recreate";

/** The resolved runtime policy for one workflow. */
export interface WorkflowTargetPolicy {
  /** Permission profile the run's GitHub token is minted against. */
  readonly gitAccess: GitAccessProfile;
  /** Workspace keying + re-run refresh strategy. */
  readonly workspace: WorkspacePolicy;
  /** Pre-populate even though the branch is synthesized and not on the remote. */
  readonly prepopulateSynthBranch: boolean;
  /** Against a real PR, pin the pre-clone to the PR's head ref. */
  readonly prepopulatePrHeadRef: boolean;
  /** Dispatched through `handlePrFix`; member of the per-PR fix family. */
  readonly prFixShaped: boolean;
}

/**
 * What an undeclared — or unknown — workflow gets.
 *
 * Every field is the value the deleted hardcoded tables produced for a name
 * they did not list, so a workflow that declares nothing behaves exactly as one
 * missing from all five did.
 */
export const DEFAULT_POLICY: WorkflowTargetPolicy = {
  gitAccess: "read",
  workspace: "per-run",
  prepopulateSynthBranch: false,
  prepopulatePrHeadRef: false,
  prFixShaped: false,
};

let cached: ReadonlyMap<string, WorkflowTargetPolicy> | null = null;
let cachedAtVersion = "";

function policies(): ReadonlyMap<string, WorkflowTargetPolicy> {
  const version = catalogVersion();
  if (cached && cachedAtVersion === version) return cached;
  const byName = new Map<string, WorkflowTargetPolicy>();
  for (const def of listWorkflows()) {
    const p = def.policy;
    byName.set(def.name, {
      gitAccess: p.gitAccess,
      workspace: p.workspace,
      prepopulateSynthBranch: p.prepopulateSynthBranch === true,
      prepopulatePrHeadRef: p.prepopulatePrHeadRef === true,
      prFixShaped: p.prFixShaped === true,
    });
  }
  cached = byName;
  cachedAtVersion = version;
  return cached;
}

/**
 * The resolved policy for one workflow, by name.
 *
 * Cheap to call — memoised per catalog version, and every caller is on a dispatch
 * path that already resolves config.
 */
export function workflowTargetPolicy(workflowName: string): WorkflowTargetPolicy {
  return policies().get(workflowName) ?? DEFAULT_POLICY;
}

/** What the GitHub token minted for this workflow's sandbox may do. */
export function gitAccessFor(workflowName: string): GitAccessProfile {
  return workflowTargetPolicy(workflowName).gitAccess;
}

/** Is this workflow's workspace keyed by (repo, target) rather than per-run? */
export function isPerTargetWorkspace(workflowName: string): boolean {
  return workflowTargetPolicy(workflowName).workspace !== "per-run";
}

/** Keyed by (repo, target) and REFRESHED across runs (`per-target-reuse`). */
export function isPerTargetReuse(workflowName: string): boolean {
  return workflowTargetPolicy(workflowName).workspace === "per-target-reuse";
}

/**
 * Keyed by (repo, target) and RECREATED from the default branch on a fresh run
 * (`per-target-recreate`) — read as `recreateFromBase` by the sandbox.
 */
export function isPerTargetRecreate(workflowName: string): boolean {
  return workflowTargetPolicy(workflowName).workspace === "per-target-recreate";
}

/** Pre-populate the sandbox even though this workflow's branch is synthesized. */
export function prepopulatesSynthBranch(workflowName: string): boolean {
  return workflowTargetPolicy(workflowName).prepopulateSynthBranch;
}

/** Against a real PR, pin the pre-clone to the PR's actual head ref. */
export function prepopulatesPrHeadRef(workflowName: string): boolean {
  return workflowTargetPolicy(workflowName).prepopulatePrHeadRef;
}

/** Is this workflow dispatched through `handlePrFix`? */
export function isPrFixShaped(workflowName: string): boolean {
  return workflowTargetPolicy(workflowName).prFixShaped;
}

/**
 * Every `pr_fix_shaped` workflow, by name — the fix FAMILY.
 *
 * Kept as a set (not just the predicate) because several callers need to
 * ENUMERATE it rather than test one name: the shared per-PR workspace key, the
 * fix ledger's per-family scan (`engine/pr-state.ts`) and the admin PR-retry
 * route's `latestForTrigger` all ask "which of these last worked this PR".
 */
export function prFixShapedWorkflows(): ReadonlySet<string> {
  const names = new Set<string>();
  for (const [name, policy] of policies()) if (policy.prFixShaped) names.add(name);
  return names;
}

/** Drop the memo. Tests only — production invalidates on `catalogVersion()`. */
export function __resetTargetPolicyCacheForTest(): void {
  cached = null;
  cachedAtVersion = "";
}
