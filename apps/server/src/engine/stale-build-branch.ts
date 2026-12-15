/**
 * A build's branch left on GitHub by an earlier run of the same issue.
 *
 * A `per-target-recreate` workflow (build) cuts its branch fresh from the
 * default branch on every new run (#153) — but only LOCALLY. The branch name
 * is derived from the issue, so an earlier run that published and then failed
 * left `lastlight/<n>-<slug>` on GitHub with its own commits, and the new run's
 * `github_publish` refuses: the remote tip is not in this checkout's history.
 * The agent then does what the refusal suggests (fetch and reset onto the
 * remote branch), which resurrects exactly the stale work #153 exists to drop
 * — on hola-world#12 it restored a stubbed `package.json` from a failed run.
 *
 * So before a new run starts, the leftover branch is deleted when, and only
 * when, nothing of anyone else's is on it: no open pull request uses it, and
 * every commit it has beyond the base was written by our bot. Anything else is
 * left alone with a warning — a human's commit is never ours to delete, and
 * deleting the head of an open PR closes that PR.
 *
 * Not a reset: force-moving the ref to the base would read as "merged" to an
 * open PR, and a merge `-s ours` would put the old commits in the new diff.
 */

import type { LoggerPort } from "lastlight-workflow-engine";
import type { GitHubClient } from "./github/github.js";

export type StaleBranchDecision =
  | { action: "none"; reason: "absent" }
  | { action: "delete"; reason: "bot-only"; aheadBy: number }
  | { action: "keep"; reason: "open-pr"; prs: number[] }
  | { action: "keep"; reason: "foreign-commits"; authors: string[] }
  | { action: "keep"; reason: "unread-commits"; aheadBy: number; read: number };

/**
 * The pure half. `compare` is `null` when the branch does not exist. A compare
 * that returned fewer commits than `aheadBy` (GitHub pages them) keeps the
 * branch: an unread commit could be anybody's.
 */
export function resolveStaleBranch(input: {
  compare: { aheadBy: number; authors: readonly string[] } | null;
  openPrs: readonly number[];
  botLogin: string;
}): StaleBranchDecision {
  const { compare, openPrs, botLogin } = input;
  if (!compare) return { action: "none", reason: "absent" };
  if (openPrs.length > 0) return { action: "keep", reason: "open-pr", prs: [...openPrs] };
  if (compare.authors.length < compare.aheadBy) {
    return { action: "keep", reason: "unread-commits", aheadBy: compare.aheadBy, read: compare.authors.length };
  }
  const bot = botLogin.toLowerCase();
  const foreign = [...new Set(compare.authors.filter((a) => a.toLowerCase() !== bot))];
  if (foreign.length > 0) return { action: "keep", reason: "foreign-commits", authors: foreign };
  return { action: "delete", reason: "bot-only", aheadBy: compare.aheadBy };
}

/**
 * Read, decide, and delete when the decision says so. Best-effort: a failed
 * read or delete is logged and the run starts anyway (it is then exactly as
 * well off as before this existed). Returns the decision, or null on a failure.
 */
export async function clearStaleBuildBranch(
  req: { owner: string; repo: string; branch: string; base: string; runId: string },
  deps: {
    github: Pick<GitHubClient, "compareBranch" | "listOpenPullRequestsForHead" | "deleteBranch">;
    botLogin: string;
    log: LoggerPort;
  },
): Promise<StaleBranchDecision | null> {
  const { owner, repo, branch, base, runId } = req;
  const fields = { runId, repo: `${owner}/${repo}`, branch, base };
  try {
    const compare = await deps.github.compareBranch(owner, repo, base, branch);
    const openPrs = compare ? await deps.github.listOpenPullRequestsForHead(owner, repo, branch) : [];
    const decision = resolveStaleBranch({ compare, openPrs, botLogin: deps.botLogin });
    if (decision.action === "delete") {
      await deps.github.deleteBranch(owner, repo, branch);
      deps.log.info("Deleted a leftover build branch before a new run", { ...fields, aheadBy: decision.aheadBy });
    } else if (decision.action === "keep") {
      deps.log.warn("A leftover build branch is in the way; leaving it (publishing may refuse)", { ...fields, decision });
    }
    return decision;
  } catch (err) {
    deps.log.warn("Could not check for a leftover build branch; starting the run anyway", { ...fields, err });
    return null;
  }
}
