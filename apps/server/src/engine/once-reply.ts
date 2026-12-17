import type { GitHubClient } from "./github/github.js";
import { logger } from "../logging/logger.js";

const log = logger("once-reply");

/**
 * How many pages of 100 comments to search for an earlier reply. A thread past
 * that is rare, and the cost of missing the marker there is one repeat reply.
 */
const MAX_PAGES = 3;

/**
 * The hidden marker that makes a reply once-only on a GitHub thread (#534).
 * The key names what the reply is and who it's for, e.g.
 * `maintainer-gate:octocat`; GitHub renders the HTML comment as nothing.
 */
export function onceMarker(key: string): string {
  return `<!-- lastlight:once ${key} -->`;
}

/**
 * Whether the bot already posted the reply keyed `key` on this issue or PR:
 * a comment by `botLogin` carrying {@link onceMarker}. Read from the thread
 * itself, so it needs no state of its own and survives a restart. A failed
 * read answers false: one repeat reply beats a silent bot.
 */
export async function alreadyReplied(
  github: Pick<GitHubClient, "listIssueComments">,
  target: { owner: string; repo: string; issueNumber: number; botLogin: string },
  key: string,
): Promise<boolean> {
  const marker = onceMarker(key);
  try {
    const comments = await github.listIssueComments(target.owner, target.repo, target.issueNumber, {
      maxPages: MAX_PAGES,
    });
    return comments.some((c) => c.user === target.botLogin && c.body.includes(marker));
  } catch (err) {
    log.warn("Couldn't read the thread for an earlier reply; replying anyway", {
      repo: `${target.owner}/${target.repo}`,
      issueNumber: target.issueNumber,
      key,
      err,
    });
    return false;
  }
}
