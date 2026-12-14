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
 * - {@link enrichIssueThread}: the issue's real body and comment thread,
 *   screened once, as `combinedContext`, for the workflows whose agents need
 *   the whole history (`build`, `pr-fix`, `explore`). Both branches call it:
 *   the YAML one for {@link ISSUE_THREAD_WORKFLOWS}, the durable one for a
 *   definition whose `policy.enrichIssueThread` is set.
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
import { flagPrefix, screenForInjection } from "./screen/screen.js";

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

/**
 * The YAML workflows whose dispatch fetches the issue thread. The YAML has no
 * key for it, so this is a name set; a durable port declares
 * `policy.enrichIssueThread`, pinned to this set by its parity test.
 */
export const ISSUE_THREAD_WORKFLOWS: ReadonlySet<string> = new Set(["build", "pr-fix", "explore"]);

/**
 * For workflows whose agent needs the whole issue history (a build greenlit
 * by "@last-light lets build this!" needs the spec an explore wrote in earlier
 * comments): fetch the issue's real body and its comment thread, join them
 * into one blob, and screen that blob in ONE call.
 *
 * One call, not one per comment: screening per comment fanned out N
 * concurrent model calls and, on a busy issue (16+ comments), exhausted memory
 * and tripped the EventEmitter listener cap.
 *
 * For a comment-triggered run the envelope's `body` is the triggering comment,
 * not the issue body, which is why the real body is fetched here. The caller
 * sets `combinedContext` to the result and clears `issueBody`, so nothing
 * renders the body twice. Undefined when there is nothing to fetch, nothing
 * came back, or the fetch failed (non-fatal: the run keeps the envelope's
 * context).
 */
export async function enrichIssueThread(
  github: Pick<GitHubClient, "getIssueBody" | "listIssueComments"> | null,
  req: { owner: string; repo: string; issueNumber?: number },
  deps: { log?: LoggerPort; screen?: (text: string) => Promise<{ flagged: boolean; reason?: string }> } = {},
): Promise<string | undefined> {
  const log = deps.log ?? dispatchLog;
  const screen = deps.screen ?? ((text: string) => screenForInjection(text));
  const { owner, repo, issueNumber } = req;
  if (!github || !issueNumber || !owner || !repo) return undefined;
  try {
    const [trueIssueBody, comments] = await Promise.all([
      github.getIssueBody(owner, repo, issueNumber),
      github.listIssueComments(owner, repo, issueNumber),
    ]);
    const formattedComments = comments
      .filter((c) => c.body.trim())
      .map((c) => `--- @${c.user} (${c.createdAt}) ---\n${c.body}`)
      .join("\n\n");
    const combinedContext = [
      trueIssueBody ? `# Issue body\n\n${trueIssueBody}` : "",
      formattedComments ? `# Issue thread (oldest → newest)\n\n${formattedComments}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    if (!combinedContext) return undefined;
    const verdict = await screen(combinedContext);
    if (verdict.flagged) {
      log.warn("Screener flagged combined issue context", {
        repo: `${owner}/${repo}`,
        issueNumber,
        reason: verdict.reason || "no reason",
      });
      return `${flagPrefix(verdict.reason)}${combinedContext}`;
    }
    return combinedContext;
  } catch (err: unknown) {
    log.warn("Failed to fetch/screen issue context", { err });
    return undefined;
  }
}
