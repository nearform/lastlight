/**
 * Dispatching a run against an issue (or a run with no PR at all): the
 * issue-side twin of `./pr-dispatch.ts`, for both engines' branches of
 * `dispatchWorkflow`.
 *
 * - {@link resolveDefaultBaseBranch}: the `{{baseBranch}}` a run gets when
 *   no PR named one (the repo's real default branch, `main` when that read
 *   fails). Both branches call it.
 * - {@link resolveIssueCheckout}: the durable branch's checkout: the
 *   `{{branch}}` the run works on, the branch the sandbox pre-clones, the
 *   base, and where its handoff docs live (`{{issueDir}}` plus the
 *   build-asset key). The YAML engine resolves the same facts inside
 *   `runSimpleWorkflow` (`resolveRunBranch`, `artifactIssueDir`), so this
 *   composes those two functions rather than copying them.
 *
 * Still to join it: the build/stage gate (`./build-gate.ts`,
 * `applyBuildDispatchGate`), which moves in with the `build` port, as the PR
 * gate moved into `pr-dispatch.ts` with `dependabot-pr-merge`.
 */

import type { ExecutorConfig, LoggerPort } from "lastlight-workflow-engine";
import { logger } from "../logging/logger.js";
import { buildAssetIssueKey } from "../state/build-assets.js";
import { artifactIssueDir, resolveRunBranch } from "../workflows/simple.js";
import type { GitHubClient } from "./github/github.js";

const dispatchLog = logger("dispatch");

/**
 * The repo's default branch, for a run whose dispatch named no base (no PR,
 * or a PR read that did not learn it). Without it, everything that diffs
 * against the base (the reviewer prompt's `git … {{baseBranch}}..HEAD`)
 * assumes `main` and breaks on a `master`-default repo. Best-effort: a failed
 * read falls back to `main`, so the template still renders a valid ref.
 * Undefined when there is nothing to ask (no client, or no repo).
 */
export async function resolveDefaultBaseBranch(
  github: Pick<GitHubClient, "getDefaultBranch"> | null,
  owner: string,
  repo: string,
  meta: { workflowName: string; log?: LoggerPort } = { workflowName: "" },
): Promise<string | undefined> {
  if (!github || !owner || !repo) return undefined;
  try {
    return await github.getDefaultBranch(owner, repo);
  } catch (err: unknown) {
    (meta.log ?? dispatchLog).warn("Could not resolve default branch; assuming main", {
      workflowName: meta.workflowName,
      repo: `${owner}/${repo}`,
      err,
    });
    return "main";
  }
}

export interface IssueCheckoutRequest {
  workflowName: string;
  /** The new `workflow_runs` id: it keys a no-issue run's branch and asset dir. */
  runId: string;
  owner: string;
  repo: string;
  /** The issue or PR number (`issueNumber ?? prNumber`), if the run has one. */
  number?: number;
  issueTitle?: string;
  /** The PR checkout's pre-clone branch (`preparePrDispatch`): it wins, as on the YAML path. */
  prePopulateBranch?: string;
  /** The PR checkout's base, when it learned one. Else the repo default is read. */
  baseBranch?: string;
  /** The definition's `policy.prepopulateSynthBranch`. */
  prepopulateSynthBranch: boolean;
  config: Pick<ExecutorConfig, "buildAssets" | "sandbox">;
}

export interface IssueCheckout {
  /** `{{branch}}`: the PR head, else the synthesized `lastlight/N-<slug>`. */
  branch: string;
  /** What the sandbox pre-clones (cwd = the checkout). Undefined: no pre-clone. */
  prePopulateBranch?: string;
  baseBranch?: string;
  /** `{{issueDir}}`: the agent-facing path of the run's handoff docs (may start `../`). */
  issueDir: string;
  /** The build-asset store key (`issue-N`, or the no-issue stem). */
  issueKey: string;
}

/**
 * The checkout of a durable run, resolved once at dispatch and frozen into
 * its input (decision 20), so every execution works on the same branch and
 * docs directory. A durable dispatch always creates a fresh row, so there is
 * no stored branch to pin to (the YAML path's reuse case).
 */
export async function resolveIssueCheckout(
  req: IssueCheckoutRequest,
  deps: { github: Pick<GitHubClient, "getDefaultBranch"> | null; log?: LoggerPort },
): Promise<IssueCheckout> {
  const { branch, prePopulateBranch } = resolveRunBranch({
    requestPrePopulateBranch: req.prePopulateBranch,
    issueNumber: req.number,
    issueTitle: req.issueTitle,
    workflowName: req.workflowName,
    workflowId: req.runId,
    prepopulateSynthBranch: req.prepopulateSynthBranch,
  });
  const issueKey = buildAssetIssueKey(req.workflowName, req.number, req.runId);
  const baseBranch =
    req.baseBranch ??
    (await resolveDefaultBaseBranch(deps.github, req.owner, req.repo, { workflowName: req.workflowName, log: deps.log }));
  return {
    branch,
    ...(prePopulateBranch ? { prePopulateBranch } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    issueDir: artifactIssueDir(req.config, issueKey, !!prePopulateBranch),
    issueKey,
  };
}
