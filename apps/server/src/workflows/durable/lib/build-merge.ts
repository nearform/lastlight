/**
 * Auto-merge for a build's PR, decided by the harness after the `pr` step
 * (#659), as a dependency PR's is (`dependency-merge.ts`).
 *
 * An autonomous build in a stage with `on_merge: auto` hands its PR to GitHub's
 * auto-merge. That used to be the `pr` turn's job, from its prompt, whatever the
 * review said: a PR whose reviewer still asked for changes after the last fix
 * cycle got auto-merge too, and merged as soon as CI allowed. Now the turn only
 * opens the PR, and {@link BUILD_AUTO_MERGE_EFFECT} arms auto-merge in code, and
 * only when the review approved. Withheld or refused, it says why on the PR,
 * once, and leaves it for a human.
 *
 * Squash, as the agent's tool defaulted to, pinned to the PR's head as read
 * here (GitHub refuses when it has moved). CI and branch protection still gate
 * the merge itself: auto-merge only hands GitHub the decision.
 */
import type { AppEffect, Json } from "lastlight-workflow-engine/durable";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { GitHubClient } from "../../../engine/github/github.js";
import { postOnce, type RunIssue } from "./issue-actions.js";

export const BUILD_AUTO_MERGE_EFFECT = "github:build-auto-merge";

/** What the effect is told: the PR, and what decides whether it may auto-merge. */
export interface BuildAutoMergeArgs {
  prNumber: number;
  /** The run's frozen `autonomyMerge.auto` (an `on_merge: auto` stage). */
  auto: boolean;
  /** The review's verdict was APPROVED. */
  approved: boolean;
  /** Fix cycles the review loop ran. */
  cycles: number;
}

export type BuildAutoMergeOutcome = "armed" | "withheld" | "refused" | "closed" | "not-autonomous";

export type BuildAutoMergeResult =
  | { ok: true; merge: BuildAutoMergeOutcome; reason: string }
  | { ok: false; error: string };

/** Whether the build's PR may auto-merge, and why. Pure: every input is in the args. */
export function buildAutoMergeDecision(a: Pick<BuildAutoMergeArgs, "auto" | "approved" | "cycles">): {
  arm: boolean;
  outcome: "armed" | "withheld" | "not-autonomous";
  reason: string;
} {
  if (!a.auto) return { arm: false, outcome: "not-autonomous", reason: "not an `on_merge: auto` stage" };
  if (!a.approved) {
    const after = a.cycles === 1 ? "after 1 fix cycle" : `after ${a.cycles} fix cycles`;
    return { arm: false, outcome: "withheld", reason: `the review still requested changes ${after}` };
  }
  return { arm: true, outcome: "armed", reason: "the review approved" };
}

export const withheldComment = (reason: string) =>
  `Auto-merge wasn't enabled: ${reason}. A human needs to review and land this PR.`;
export const refusedComment = (reason: string) =>
  `Auto-merge couldn't be enabled (GitHub said: ${reason}). A human needs to land this PR.`;

type BuildMergeGitHub = Pick<GitHubClient, "getPullRequest" | "enablePullRequestAutoMerge" | "postComment" | "listIssueComments">;

export interface BuildAutoMergeDeps {
  github: BuildMergeGitHub | null | undefined;
  log: LoggerPort;
  botLogin: string;
  runStartedAt: (runId: string) => Promise<string | undefined>;
  isManagedRepo: (repo: string) => boolean;
}

function readArgs(raw: Json): BuildAutoMergeArgs | undefined {
  const a = (raw ?? {}) as Partial<Record<keyof BuildAutoMergeArgs, unknown>>;
  if (typeof a.prNumber !== "number" || !Number.isSafeInteger(a.prNumber) || a.prNumber <= 0) return undefined;
  return {
    prNumber: a.prNumber,
    auto: a.auto === true,
    approved: a.approved === true,
    cycles: typeof a.cycles === "number" && a.cycles >= 0 ? a.cycles : 0,
  };
}

async function apply(deps: BuildAutoMergeDeps, runId: string, vars: Record<string, Json>, raw: Json): Promise<BuildAutoMergeResult> {
  const args = readArgs(raw);
  if (!args) return { ok: false, error: "no pull request" };
  const decision = buildAutoMergeDecision(args);
  // A human's build (or a stage without `on_merge: auto`): nothing to do, nothing to say.
  if (decision.outcome === "not-autonomous") return { ok: true, merge: "not-autonomous", reason: decision.reason };
  const { owner, repo } = vars;
  if (typeof owner !== "string" || typeof repo !== "string" || !owner || !repo) return { ok: false, error: "no repository" };
  if (!deps.isManagedRepo(`${owner}/${repo}`)) return { ok: false, error: "repository is not managed" };
  const github = deps.github;
  if (!github) return { ok: false, error: "no GitHub client" };
  const t: RunIssue = { owner, repo, issueNumber: args.prNumber };
  try {
    const pr = await github.getPullRequest(owner, repo, args.prNumber);
    if (pr.state !== "open" || (pr as { merged?: boolean }).merged) {
      return { ok: true, merge: "closed", reason: "the pull request is not open" };
    }
    if (!decision.arm) {
      await postOnce(deps, github, t, runId, withheldComment(decision.reason));
      return { ok: true, merge: "withheld", reason: decision.reason };
    }
    const head = pr.head?.sha ?? "";
    if (!head) return { ok: false, error: "the pull request has no head commit" };
    const am = await github.enablePullRequestAutoMerge(owner, repo, args.prNumber, { mergeMethod: "squash", expectedHeadOid: head });
    if (am.ok) return { ok: true, merge: "armed", reason: decision.reason };
    await postOnce(deps, github, t, runId, refusedComment(am.reason));
    return { ok: true, merge: "refused", reason: am.reason };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function buildAutoMergeEffects(deps: BuildAutoMergeDeps): Record<string, AppEffect> {
  return {
    [BUILD_AUTO_MERGE_EFFECT]: async ({ runId, input, args }) => {
      const result = await apply(deps, runId, input.vars, args);
      if (!result.ok) deps.log.warn("Could not decide the build PR's auto-merge", { runId, error: result.error });
      else deps.log.info("Build PR auto-merge", { runId, merge: result.merge, reason: result.reason });
      return result as unknown as Json;
    },
  };
}

/** The effect args for {@link BUILD_AUTO_MERGE_EFFECT}. */
export function buildAutoMergeArgs(a: BuildAutoMergeArgs): Json {
  return { ...a } as unknown as Json;
}
