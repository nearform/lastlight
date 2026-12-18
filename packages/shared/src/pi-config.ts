/**
 * The operator's `pi:` block: configuration of the pi coding agent that runs
 * every agent turn.
 *
 * ```yaml
 * pi:
 *   trustProject: false            # default
 *   # trustProject: true           # every managed repo's own .pi/ config loads
 *   # trustProject: [acme/api, acme/*]
 * ```
 *
 * `trustProject` decides whether a run loads the CHECKOUT's own pi config —
 * `.pi/settings.json`, `.pi/extensions/*.ts`, `.pi/mcp.json`, `.pi/SYSTEM.md`,
 * project skills. That config is code and prompt: an extension runs in the
 * agent process beside the turn's model key and GitHub token, and `SYSTEM.md`
 * replaces the system prompt. And the checkout is whatever branch the run is
 * on — a PR head under review included — so trusting it means trusting
 * everyone who can push a branch. Off by default; an organisation whose repos
 * are all private and whose contributors are all its own may turn it on, for
 * every repo or for a list.
 *
 * **A fork PR is never trusted**, whatever this says: its head is written by
 * someone outside the repo. That is the one case where "every contributor is
 * ours" can't hold even for a private repo with outside forks allowed.
 *
 * Operator-only: a repo's `.lastlight/` can never set it (it would be a repo
 * vouching for itself).
 *
 * PURE: no fs, no runtime config. Here rather than in core because the CLI
 * validates the overlay offline and may never gain an edge to core.
 */

/** `false`, `true`, or the repos (`owner/repo`, or `owner/*`) whose checkouts are trusted. */
export type PiTrustProject = boolean | string[];

export interface PiConfig {
  trustProject: PiTrustProject;
}

const REPO_PATTERN_RE = /^[A-Za-z0-9_.-]+\/(?:\*|[A-Za-z0-9_.-]+)$/;
const PI_KEYS = new Set(["trustProject"]);

export function defaultPiConfig(): PiConfig {
  return { trustProject: false };
}

/**
 * Parse the `pi:` block. Throws `Invalid config: …` naming the offending path,
 * so a typo fails the boot (exit 78) instead of silently leaving trust off —
 * or, worse, on.
 */
export function parsePiConfig(raw: unknown): PiConfig {
  if (raw === undefined || raw === null) return defaultPiConfig();
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid config: pi must be a mapping (got ${JSON.stringify(raw)}).`);
  }
  const block = raw as Record<string, unknown>;
  for (const key of Object.keys(block)) {
    if (!PI_KEYS.has(key)) {
      throw new Error(`Invalid config: pi.${key} is not a known key (known: ${[...PI_KEYS].join(", ")}).`);
    }
  }
  return { trustProject: parseTrustProject(block.trustProject) };
}

function parseTrustProject(raw: unknown): PiTrustProject {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "boolean") return raw;
  if (!Array.isArray(raw)) {
    throw new Error(
      `Invalid config: pi.trustProject must be true, false or a list of repos (got ${JSON.stringify(raw)}).`,
    );
  }
  return raw.map((entry, i) => {
    if (typeof entry !== "string" || !REPO_PATTERN_RE.test(entry)) {
      throw new Error(
        `Invalid config: pi.trustProject[${i}] must be "owner/repo" or "owner/*" (got ${JSON.stringify(entry)}).`,
      );
    }
    return entry.toLowerCase();
  });
}

/**
 * Whether this run's checkout may supply pi config. `repo` is the checked-out
 * repo (none = no checkout, nothing to trust); `fork` is true when the checkout
 * is a fork PR's head.
 */
export function isProjectTrusted(
  trust: PiTrustProject,
  repo: { owner: string; repo: string } | undefined,
  fork: boolean,
): boolean {
  if (!repo || fork || trust === false) return false;
  if (trust === true) return true;
  const owner = repo.owner.toLowerCase();
  const full = `${owner}/${repo.repo.toLowerCase()}`;
  return trust.some((p) => p === full || p === `${owner}/*`);
}
