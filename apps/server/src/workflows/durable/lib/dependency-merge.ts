/**
 * The GitHub writes `dependabot-pr-merge` makes, applied by the harness so the
 * assess turn runs with a `read` token and no merge tools.
 *
 * The turn reads text an upstream publisher wrote (release notes, changelog,
 * changed package content), so it is treated as hostile: it decides a verdict
 * and an impact tier, says whether the branch needs regenerating, and drafts
 * its comments. {@link DEPENDENCY_PR_ACTIONS_EFFECT} then acts on the run's own
 * PR (its frozen `owner` / `repo` / `prNumber`) and nothing else:
 *
 * - the verdict labels, derived here from the verdict and impact;
 * - the turn's comment (```pr-comment), and its audit comment
 *   (```pr-audit-comment) only when this effect landed a major bump;
 * - a bare `@dependabot rebase|recreate` comment, or Renovate's `rebase`
 *   label, when the turn asked for it and the PR's author is that bot;
 * - auto-merge (squash, pinned to the dispatched head) only when
 *   {@link dependencyMergeDecision} allows it: the dispatch-time merge gate
 *   (`mayMerge`) is open, the verdict is TRIVIAL and the impact is within
 *   `dependencies.autoMergeMaxImpact`; a direct merge (pinned to the head) only
 *   when GitHub refuses auto-merge because the PR is already clean.
 *
 * Idempotent (an app effect's rule): a closed PR is left alone, labels are set
 * operations, and a comment the bot already posted since the run started is not
 * posted again.
 */
import type { AppEffect, Json } from "lastlight-workflow-engine/durable";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { GitHubClient } from "../../../engine/github/github.js";
import { postOnce, type RunIssue } from "./issue-actions.js";
import {
  DEP_FUNCTIONAL_LABEL,
  DEP_MAJOR_HIGH_COLOR,
  DEP_MAJOR_HIGH_LABEL,
  DEP_MAJOR_LOW_COLOR,
  DEP_MAJOR_LOW_LABEL,
  DEP_MAJOR_MEDIUM_COLOR,
  DEP_MAJOR_MEDIUM_LABEL,
  DEP_TRIVIAL_LABEL,
  HOLD_LABEL,
  HOLD_LABEL_COLOR,
  REQUIRES_HUMAN_LABEL,
} from "../../../cron/dependabot-discovery.js";

/** Label, comment, rebase-request and merge the run's dependency PR. */
export const DEPENDENCY_PR_ACTIONS_EFFECT = "github:dependency-pr-actions";

export type Verdict = "TRIVIAL" | "FUNCTIONAL";
export type Impact = "none" | "low" | "medium" | "high";

const IMPACT_RANK: Record<Impact, number> = { none: 0, low: 1, medium: 2, high: 3 };
const isImpact = (v: unknown): v is Impact => typeof v === "string" && v in IMPACT_RANK;

/**
 * The labels the harness owns on a dependency PR, with their colours (the
 * vocabulary is `cron/dependabot-discovery.ts`'s). The hold label is only
 * created, so a maintainer finds it in the picker: never applied or removed.
 */
export const DEPENDENCY_LABEL_COLORS: Readonly<Record<string, string>> = {
  [DEP_TRIVIAL_LABEL]: "0e8a16",
  [DEP_FUNCTIONAL_LABEL]: "fbca04",
  [REQUIRES_HUMAN_LABEL]: "b60205",
  [DEP_MAJOR_LOW_LABEL]: DEP_MAJOR_LOW_COLOR,
  [DEP_MAJOR_MEDIUM_LABEL]: DEP_MAJOR_MEDIUM_COLOR,
  [DEP_MAJOR_HIGH_LABEL]: DEP_MAJOR_HIGH_COLOR,
  [HOLD_LABEL]: HOLD_LABEL_COLOR,
};
const MAJOR_LABELS = [DEP_MAJOR_LOW_LABEL, DEP_MAJOR_MEDIUM_LABEL, DEP_MAJOR_HIGH_LABEL] as const;
const MAX_COMMENT = 8_000;

/**
 * Whether a bot-written PR title shows a major version bump
 * (`… from 1.4.0 to 2.0.0`, or a minor step on a 0.x line). False when the
 * title carries no `from X to Y` (Renovate's `… to v2`): the turn's own tier
 * stands then.
 */
export function titleShowsMajorBump(title: string): boolean {
  const m = title.match(/\bfrom\s+v?(\d+)\.(\d+)\S*\s+to\s+v?(\d+)\.(\d+)/i);
  if (!m) return false;
  const [fromMajor, fromMinor, toMajor, toMinor] = m.slice(1).map(Number) as [number, number, number, number];
  if (fromMajor !== toMajor) return true;
  return fromMajor === 0 && fromMinor !== toMinor;
}

export interface DependencyMergeInputs {
  /** The dispatch snapshot's `mayMerge` (09 → D10), decided in code before the run. */
  mayMerge: boolean;
  verdict: Verdict | undefined;
  impact: Impact | undefined;
  /** `dependencies.autoMergeMaxImpact`. */
  ceiling: unknown;
  /** The PR title (bot-written). */
  title: string;
}

/**
 * Whether the harness may land the PR. Closed unless every condition holds; a
 * missing impact counts as `high`, a major bump the title shows can never be
 * impact `none`, and an unreadable ceiling counts as `none`.
 */
export function dependencyMergeDecision(i: DependencyMergeInputs): { allow: boolean; reason: string } {
  if (!i.mayMerge) return { allow: false, reason: "merge gate closed at dispatch" };
  if (i.verdict !== "TRIVIAL") return { allow: false, reason: `verdict ${i.verdict ?? "missing"}` };
  let impact: Impact = i.impact ?? "high";
  if (impact === "none" && titleShowsMajorBump(i.title)) impact = "high";
  const ceiling: Impact = isImpact(i.ceiling) ? i.ceiling : "none";
  if (IMPACT_RANK[impact] > IMPACT_RANK[ceiling]) return { allow: false, reason: `impact ${impact} above ceiling ${ceiling}` };
  return { allow: true, reason: `TRIVIAL, impact ${impact} within ${ceiling}, gate open` };
}

function lastBlock(lines: string[], tag: string): string {
  const open = new RegExp(`^\`\`\`${tag}[ \\t]*$`);
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (open.test(lines[i]!.trim())) {
      start = i;
      break;
    }
  }
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "```") {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n").trim().slice(0, MAX_COMMENT);
}

/** The turn's drafted comments: the last ```pr-comment and ```pr-audit-comment blocks. */
export function parseDependencyComments(output: string): { comment: string; auditComment: string } {
  const lines = output.split("\n");
  return { comment: lastBlock(lines, "pr-comment"), auditComment: lastBlock(lines, "pr-audit-comment") };
}

type DependencyGitHub = Pick<
  GitHubClient,
  | "getPullRequest"
  | "addLabels"
  | "removeLabel"
  | "ensureLabel"
  | "postComment"
  | "listIssueComments"
  | "enablePullRequestAutoMerge"
  | "mergePullRequest"
>;

export interface DependencyPrDeps {
  github: DependencyGitHub | null | undefined;
  log: LoggerPort;
  botLogin: string;
  runStartedAt: (runId: string) => Promise<string | undefined>;
  isManagedRepo: (repo: string) => boolean;
}

export type MergeOutcome = "automerge" | "merged" | "withheld" | "head-moved" | "not-allowed" | "refused" | "closed";

export type DependencyPrResult =
  | { ok: true; merge: MergeOutcome; reason: string; applied: string[] }
  | { ok: false; error: string; applied: string[] };

/** The effect args the port builds from the parsed turn. */
export interface DependencyPrArgs {
  verdict?: Verdict;
  impact?: Impact;
  branch?: "rebase" | "recreate";
  /** Labels the turn asked for beyond the verdict ones (only `requires-human` is honoured). */
  addLabels?: string[];
  comment?: string;
  auditComment?: string;
}

function readArgs(args: Json): DependencyPrArgs {
  const a = (args ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, MAX_COMMENT) : "");
  return {
    ...(a.verdict === "TRIVIAL" || a.verdict === "FUNCTIONAL" ? { verdict: a.verdict } : {}),
    ...(isImpact(a.impact) ? { impact: a.impact } : {}),
    ...(a.branch === "rebase" || a.branch === "recreate" ? { branch: a.branch } : {}),
    addLabels: Array.isArray(a.addLabels) ? a.addLabels.filter((l): l is string => l === REQUIRES_HUMAN_LABEL) : [],
    comment: str(a.comment),
    auditComment: str(a.auditComment),
  };
}

function runPr(vars: Record<string, Json>): RunIssue | string {
  const { owner, repo } = vars;
  const n = typeof vars.prNumber === "number" ? vars.prNumber : vars.issueNumber;
  if (typeof owner !== "string" || typeof repo !== "string" || !owner || !repo) return "no repository";
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) return "no pull request";
  return { owner, repo, issueNumber: n };
}

/** The verdict labels to add and remove, from the verdict and impact. */
function verdictLabels(verdict: Verdict | undefined, impact: Impact | undefined): { add: string[]; remove: string[] } {
  const add: string[] = [];
  const remove: string[] = [];
  if (verdict === "TRIVIAL") {
    add.push(DEP_TRIVIAL_LABEL);
    remove.push(DEP_FUNCTIONAL_LABEL, REQUIRES_HUMAN_LABEL);
  } else if (verdict === "FUNCTIONAL") {
    add.push(DEP_FUNCTIONAL_LABEL, REQUIRES_HUMAN_LABEL);
    remove.push(DEP_TRIVIAL_LABEL);
  }
  if (impact && impact !== "none") {
    const tier = { low: DEP_MAJOR_LOW_LABEL, medium: DEP_MAJOR_MEDIUM_LABEL, high: DEP_MAJOR_HIGH_LABEL }[impact];
    add.push(tier);
    remove.push(...MAJOR_LABELS.filter((l) => l !== tier));
  } else if (impact === "none") {
    remove.push(...MAJOR_LABELS);
  }
  return { add, remove };
}

const NOT_ALLOWED_COMMENT =
  "This dependency update looks safe to merge, but auto-merge is turned off for this repository, so a maintainer needs to merge it.";

async function apply(deps: DependencyPrDeps, runId: string, vars: Record<string, Json>, raw: Json): Promise<DependencyPrResult> {
  const applied: string[] = [];
  const t = runPr(vars);
  if (typeof t === "string") return { ok: false, error: t, applied };
  if (!deps.isManagedRepo(`${t.owner}/${t.repo}`)) return { ok: false, error: "repository is not managed", applied };
  const github = deps.github;
  if (!github) return { ok: false, error: "no GitHub client", applied };
  const args = readArgs(raw);
  try {
    const pr = await github.getPullRequest(t.owner, t.repo, t.issueNumber);
    if (pr.state !== "open" || (pr as { merged?: boolean }).merged) {
      return { ok: true, merge: "closed", reason: "the pull request is not open", applied };
    }
    const author = (pr.user?.login ?? "").toLowerCase();
    const present = new Set(
      ((pr as { labels?: Array<{ name?: string } | string> }).labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))),
    );
    const dispatchLabels = new Set(Array.isArray(vars.prLabels) ? vars.prLabels.filter((l): l is string => typeof l === "string") : []);

    // 0. The hold label exists in the repo's picker (created, never applied).
    await github.ensureLabel(t.owner, t.repo, HOLD_LABEL, HOLD_LABEL_COLOR).catch(() => undefined);

    // 1. Verdict labels (plus `requires-human` when the turn asked for it).
    const { add, remove } = verdictLabels(args.verdict, args.impact);
    for (const l of args.addLabels ?? []) if (!add.includes(l)) add.push(l);
    for (const l of add) await github.ensureLabel(t.owner, t.repo, l, DEPENDENCY_LABEL_COLORS[l] ?? "ededed").catch(() => undefined);
    if (add.length) {
      await github.addLabels(t.owner, t.repo, t.issueNumber, add);
      applied.push(...add.map((l) => `+${l}`));
    }
    for (const l of remove) {
      if (add.includes(l) || !present.has(l)) continue;
      await github.removeLabel(t.owner, t.repo, t.issueNumber, l);
      applied.push(`-${l}`);
    }

    // 2. The turn's comment.
    if (args.comment) {
      await postOnce(deps, github, t, runId, args.comment);
      applied.push("comment");
    }

    // 3. Branch regeneration, by the bot that opened the PR.
    if (args.branch) {
      if (author === "dependabot[bot]") {
        await postOnce(deps, github, t, runId, `@dependabot ${args.branch}`);
        applied.push(`dependabot-${args.branch}`);
      } else if (author === "renovate[bot]") {
        await github.addLabels(t.owner, t.repo, t.issueNumber, ["rebase"]);
        applied.push("+rebase");
      }
    }

    // 4. The merge, decided here and nowhere else.
    const decision = dependencyMergeDecision({
      mayMerge: vars.mayMerge === true,
      verdict: args.verdict,
      impact: args.impact,
      ceiling: (vars.dependencies as Record<string, unknown> | null | undefined)?.autoMergeMaxImpact,
      title: pr.title ?? "",
    });
    if (!decision.allow) return { ok: true, merge: "withheld", reason: decision.reason, applied };
    const headSha = typeof vars.headSha === "string" ? vars.headSha : "";
    if (!headSha || pr.head?.sha !== headSha) {
      return { ok: true, merge: "head-moved", reason: "the head moved since dispatch; its own checks decide", applied };
    }
    let merge: MergeOutcome;
    let reason = decision.reason;
    const am = await github.enablePullRequestAutoMerge(t.owner, t.repo, t.issueNumber, { mergeMethod: "squash", expectedHeadOid: headSha });
    if (am.ok) {
      merge = "automerge";
      applied.push("automerge");
    } else if (/clean status/i.test(am.reason) && pr.mergeable_state === "clean") {
      await github.mergePullRequest(t.owner, t.repo, t.issueNumber, { mergeMethod: "squash", sha: headSha });
      merge = "merged";
      applied.push("merged");
    } else if (/not allowed/i.test(am.reason)) {
      merge = "not-allowed";
      reason = am.reason;
      await github.addLabels(t.owner, t.repo, t.issueNumber, [REQUIRES_HUMAN_LABEL]);
      applied.push("+requires-human");
      if (!dispatchLabels.has(REQUIRES_HUMAN_LABEL)) {
        await postOnce(deps, github, t, runId, NOT_ALLOWED_COMMENT);
        applied.push("comment");
      }
    } else {
      merge = "refused";
      reason = am.reason;
    }

    // 5. The audit comment, only for a major this effect landed.
    const auditOn = (vars.dependencies as Record<string, unknown> | null | undefined)?.auditComment !== false;
    const major = (args.impact !== undefined && args.impact !== "none") || titleShowsMajorBump(pr.title ?? "");
    if (auditOn && major && args.auditComment && (merge === "automerge" || merge === "merged")) {
      await postOnce(deps, github, t, runId, args.auditComment);
      applied.push("audit-comment");
    }
    return { ok: true, merge, reason, applied };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), applied };
  }
}

export function dependencyPrEffects(deps: DependencyPrDeps): Record<string, AppEffect> {
  return {
    [DEPENDENCY_PR_ACTIONS_EFFECT]: async ({ runId, input, args }) => {
      const result = await apply(deps, runId, input.vars, args);
      if (!result.ok) deps.log.warn("Could not apply the dependency PR actions", { runId, error: result.error, applied: result.applied });
      else deps.log.info("Dependency PR actions applied", { runId, merge: result.merge, reason: result.reason, applied: result.applied });
      return result as unknown as Json;
    },
  };
}

/** The effect args for {@link DEPENDENCY_PR_ACTIONS_EFFECT}. */
export function dependencyPrArgs(a: DependencyPrArgs): Json {
  return { ...a } as unknown as Json;
}
