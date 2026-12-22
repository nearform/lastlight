/**
 * The pull requests a run's merge tools may act on (`github_merge_pull_request`,
 * `github_enable_auto_merge`). Dependency-free so lastlight-core can import the
 * env name without loading the tool set.
 */

/**
 * The env var a container run reads its merge targets from (the in-process
 * caller passes the same list as `githubAuthEnv`). Comma-separated
 * `owner/repo#number` entries.
 */
export const MERGE_TARGETS_ENV = "AGENTIC_PI_MERGE_TARGETS";

const MERGE_TARGET_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,9})$/;

/**
 * Parse a merge-target list (`owner/repo#12,owner/repo#13`). Throws on a
 * malformed entry rather than dropping it: a dropped entry would only narrow
 * the list, but a typo in it is the caller's bug and should be loud.
 */
export function parseMergeTargets(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  return raw.split(",").map((part) => {
    const entry = part.trim();
    if (!MERGE_TARGET_RE.test(entry)) {
      throw new Error(`${MERGE_TARGETS_ENV}: malformed entry (expected owner/repo#number)`);
    }
    return entry.toLowerCase();
  });
}

