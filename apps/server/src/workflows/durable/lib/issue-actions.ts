/**
 * GitHub writes the harness makes on an agent turn's behalf, so the turn
 * itself runs with a `read` token.
 *
 * A turn that reads text anyone can write (an issue, its thread, a PR diff)
 * never holds a token that writes: a prompt-injected agent with a write token
 * can call the API directly, whatever tools its profile registers. Instead the
 * turn ends its final message with a fenced `issue-actions` block, and the
 * port hands what it parsed to {@link ISSUE_ACTIONS_EFFECT}, which applies it
 * to the run's OWN issue (its frozen `owner` / `repo` / `issueNumber`) and
 * nothing else: labels, close/reopen, one comment. {@link PUBLISH_SPEC_EFFECT}
 * posts an exploration's spec: a comment on the run's issue, or a new issue in
 * a managed repo for a Slack run.
 *
 * ```issue-actions
 * add-label: bug
 * remove-label: needs-triage
 * close: not_planned
 * ```
 *
 * Both effects are idempotent (an app effect's rule): before a comment or an
 * issue is posted, the bot's own posts since the run started are read, and an
 * identical one is adopted instead of posting twice.
 */
import type { AppEffect, Json } from "lastlight-workflow-engine/durable";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { GitHubClient } from "../../../engine/github/github.js";

/** Apply parsed {@link IssueActions} (and an optional comment) to the run's issue. */
export const ISSUE_ACTIONS_EFFECT = "github:issue-actions";
/** Post an exploration's spec: on the run's issue, or as a new issue in `newIssueRepo`. */
export const PUBLISH_SPEC_EFFECT = "github:publish-spec";

/** What a turn asked the harness to do to its issue. */
export interface IssueActions {
  addLabels: string[];
  removeLabels: string[];
  /** Close (with GitHub's reason) or reopen; absent leaves the state alone. */
  state?: { state: "closed"; reason: "completed" | "not_planned" } | { state: "open" };
}

export type IssueActionsResult = { ok: true; applied: string[] } | { ok: false; error: string; applied: string[] };
export type PublishSpecResult = { ok: true; url: string } | { ok: false; error: string };

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,49}$/;
const MAX_LABELS = 10;
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const FENCE_OPEN = /^```issue-actions[ \t]*$/;

/**
 * The canonical triage labels and their colours (the `issue-triage` skill's
 * table): created with the colour before first use, so a new label does not
 * land with GitHub's arbitrary one.
 */
export const CANONICAL_LABEL_COLORS: Readonly<Record<string, string>> = {
  bug: "d73a4a",
  enhancement: "a2eeef",
  "needs-triage": "ededed",
  "needs-info": "fbca04",
  "ready-for-agent": "0e8a16",
  "ready-for-human": "1d76db",
  wontfix: "ffffff",
  duplicate: "cfd3d7",
  question: "d876e3",
};

const empty = (): IssueActions => ({ addLabels: [], removeLabels: [] });

/**
 * Split a turn's final message into its text and the LAST `issue-actions`
 * block (removed from the text). Unknown directives and malformed labels are
 * dropped; at most {@link MAX_LABELS} of each label list are kept.
 */
export function parseIssueActions(output: string): { text: string; actions: IssueActions } {
  const lines = output.split("\n");
  let open = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (FENCE_OPEN.test(lines[i]!.trim())) {
      open = i;
      break;
    }
  }
  if (open < 0) return { text: output.trim(), actions: empty() };
  let close = -1;
  for (let i = open + 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "```") {
      close = i;
      break;
    }
  }
  const end = close < 0 ? lines.length : close;
  const actions = empty();
  for (const raw of lines.slice(open + 1, end)) {
    const m = raw.trim().match(/^([a-z-]+)\s*(?::\s*(.*))?$/);
    if (!m) continue;
    const [, key, value = ""] = m;
    const v = value.trim();
    if ((key === "add-label" || key === "remove-label") && LABEL_RE.test(v)) {
      const list = key === "add-label" ? actions.addLabels : actions.removeLabels;
      if (list.length < MAX_LABELS && !list.includes(v)) list.push(v);
    } else if (key === "close") {
      actions.state = { state: "closed", reason: v === "not_planned" || v === "duplicate" ? "not_planned" : "completed" };
    } else if (key === "reopen") {
      actions.state = { state: "open" };
    }
  }
  const text = [...lines.slice(0, open), ...lines.slice(end + 1)].join("\n").trim();
  return { text, actions };
}

/** Whether a parse asked for anything at all. */
export function hasIssueActions(a: IssueActions): boolean {
  return a.addLabels.length > 0 || a.removeLabels.length > 0 || a.state !== undefined;
}

type IssueActionsGitHub = Pick<
  GitHubClient,
  "addLabels" | "removeLabel" | "ensureLabel" | "setIssueState" | "postComment" | "listIssueComments" | "createIssue" | "listIssuesCreatedSince"
>;

export interface IssueActionsDeps {
  github: IssueActionsGitHub | null | undefined;
  log: LoggerPort;
  /** The bot's login (`<name>[bot]`): whose earlier posts count as this run's. */
  botLogin: string;
  /** When the run started (ISO), bounding the idempotency read; undefined = no read. */
  runStartedAt: (runId: string) => Promise<string | undefined>;
  /** Whether the harness may act on `owner/repo` (the managed list). */
  isManagedRepo: (repo: string) => boolean;
}

export interface RunIssue {
  owner: string;
  repo: string;
  issueNumber: number;
}

function runIssue(vars: Record<string, Json>): RunIssue | string {
  const { owner, repo, issueNumber } = vars;
  if (typeof owner !== "string" || typeof repo !== "string" || !owner || !repo) return "no repository";
  if (typeof issueNumber !== "number" || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) return "no issue";
  return { owner, repo, issueNumber };
}

const sameLogin = (a: string, b: string) => a.toLowerCase().replace(/\[bot\]$/, "") === b.toLowerCase().replace(/\[bot\]$/, "");

/** Post `body` on the issue unless the bot already posted the same text since the run started. */
export async function postOnce(
  deps: Pick<IssueActionsDeps, "botLogin" | "runStartedAt">,
  github: Pick<GitHubClient, "postComment" | "listIssueComments">,
  t: RunIssue,
  runId: string,
  body: string,
): Promise<string> {
  const since = await deps.runStartedAt(runId);
  if (since) {
    const prior = await github.listIssueComments(t.owner, t.repo, t.issueNumber, { since });
    const mine = prior.find((c) => sameLogin(c.user, deps.botLogin) && c.body.trim() === body.trim() && c.createdAt >= since);
    if (mine) return `https://github.com/${t.owner}/${t.repo}/issues/${t.issueNumber}#issuecomment-${mine.id}`;
  }
  const id = await github.postComment(t.owner, t.repo, t.issueNumber, body);
  return `https://github.com/${t.owner}/${t.repo}/issues/${t.issueNumber}#issuecomment-${id}`;
}

function readActions(args: Json): { actions: IssueActions; comment: string } {
  const a = (args ?? {}) as { addLabels?: unknown; removeLabels?: unknown; state?: unknown; comment?: unknown };
  const labels = (v: unknown) =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && LABEL_RE.test(x)))].slice(0, MAX_LABELS) : [];
  const s = a.state as { state?: unknown; reason?: unknown } | undefined;
  const state: IssueActions["state"] =
    s?.state === "open"
      ? { state: "open" }
      : s?.state === "closed"
        ? { state: "closed", reason: s.reason === "not_planned" ? "not_planned" : "completed" }
        : undefined;
  return {
    actions: { addLabels: labels(a.addLabels), removeLabels: labels(a.removeLabels), ...(state ? { state } : {}) },
    comment: typeof a.comment === "string" ? a.comment.trim() : "",
  };
}

async function applyActions(deps: IssueActionsDeps, runId: string, vars: Record<string, Json>, args: Json): Promise<IssueActionsResult> {
  const applied: string[] = [];
  const t = runIssue(vars);
  if (typeof t === "string") return { ok: false, error: t, applied };
  if (!deps.isManagedRepo(`${t.owner}/${t.repo}`)) return { ok: false, error: "repository is not managed", applied };
  const github = deps.github;
  if (!github) return { ok: false, error: "no GitHub client", applied };
  const { actions, comment } = readActions(args);
  try {
    for (const label of actions.addLabels) {
      const color = CANONICAL_LABEL_COLORS[label];
      if (color) await github.ensureLabel(t.owner, t.repo, label, color).catch(() => undefined);
    }
    if (actions.addLabels.length) {
      await github.addLabels(t.owner, t.repo, t.issueNumber, actions.addLabels);
      applied.push(...actions.addLabels.map((l) => `+${l}`));
    }
    for (const label of actions.removeLabels) {
      if (actions.addLabels.includes(label)) continue;
      await github.removeLabel(t.owner, t.repo, t.issueNumber, label);
      applied.push(`-${label}`);
    }
    // The comment before a close, so it reads as the reason.
    if (comment) {
      await postOnce(deps, github, t, runId, comment);
      applied.push("comment");
    }
    if (actions.state) {
      await github.setIssueState(t.owner, t.repo, t.issueNumber, actions.state.state, actions.state.state === "closed" ? actions.state.reason : undefined);
      applied.push(actions.state.state === "closed" ? `close:${actions.state.reason}` : "reopen");
    }
    return { ok: true, applied };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), applied };
  }
}

/** The new issue's title: the spec's first heading, else a fixed one. */
export function specTitle(markdown: string): string {
  const heading = markdown.split("\n").find((l) => /^#{1,3}\s+\S/.test(l));
  const title = (heading ?? "").replace(/^#{1,3}\s+/, "").trim().slice(0, 200);
  return title || "Spec";
}

async function publishSpec(deps: IssueActionsDeps, runId: string, vars: Record<string, Json>, args: Json): Promise<PublishSpecResult> {
  const a = (args ?? {}) as { markdown?: unknown; newIssueRepo?: unknown };
  const markdown = typeof a.markdown === "string" ? a.markdown.trim() : "";
  if (!markdown) return { ok: false, error: "nothing to post" };
  const github = deps.github;
  if (!github) return { ok: false, error: "no GitHub client" };
  try {
    if (typeof a.newIssueRepo === "string" && a.newIssueRepo) {
      const full = a.newIssueRepo;
      if (!REPO_RE.test(full)) return { ok: false, error: `invalid repository ${full}` };
      if (!deps.isManagedRepo(full)) return { ok: false, error: `${full} is not a managed repository` };
      const [owner, repo] = full.split("/") as [string, string];
      const title = specTitle(markdown);
      const since = await deps.runStartedAt(runId);
      if (since) {
        const prior = await github.listIssuesCreatedSince(owner, repo, deps.botLogin, since);
        const mine = prior.find((i) => i.title === title);
        if (mine) return { ok: true, url: mine.url };
      }
      const created = await github.createIssue(owner, repo, title, markdown);
      return { ok: true, url: created.url };
    }
    const t = runIssue(vars);
    if (typeof t === "string") return { ok: false, error: t };
    if (!deps.isManagedRepo(`${t.owner}/${t.repo}`)) return { ok: false, error: "repository is not managed" };
    return { ok: true, url: await postOnce(deps, github, t, runId, markdown) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function issueActionEffects(deps: IssueActionsDeps): Record<string, AppEffect> {
  return {
    [ISSUE_ACTIONS_EFFECT]: async ({ runId, input, args }) => {
      const result = await applyActions(deps, runId, input.vars, args);
      if (!result.ok) deps.log.warn("Could not apply the turn's issue actions", { runId, error: result.error, applied: result.applied });
      return result as unknown as Json;
    },
    [PUBLISH_SPEC_EFFECT]: async ({ runId, input, args }) => {
      const result = await publishSpec(deps, runId, input.vars, args);
      if (!result.ok) deps.log.warn("Could not publish the spec", { runId, error: result.error });
      return result as unknown as Json;
    },
  };
}

/** The effect args for {@link ISSUE_ACTIONS_EFFECT}. */
export function issueActionsArgs(actions: IssueActions, comment = ""): Json {
  return { addLabels: actions.addLabels, removeLabels: actions.removeLabels, ...(actions.state ? { state: actions.state } : {}), comment } as unknown as Json;
}
