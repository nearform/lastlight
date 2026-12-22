/**
 * The ticket follows its build (#501 plan §8): a build started from a Jira
 * ticket moves the ticket through the operator's statuses and links it to
 * the run and to the PR the build opens.
 *
 * - **Run start** (the bridge's `onStart`, a run's first admission): the ticket
 *   moves to `transitions.started`, and gets a remote link to the run.
 * - **PR opened** (the GitHub connector's `onPullRequestLifecycle`, ahead of the
 *   bot-PR filter, since every PR Last Light opens is bot-authored): a remote
 *   link to the PR, and `transitions.prOpened`.
 * - **PR merged:** `transitions.merged`. No comment: Jira emails watchers about
 *   the status change.
 * - **PR closed without merging:** one comment in the build's thread, so the
 *   ticket isn't left looking "In Review" for a PR that no longer exists. No
 *   transition: which status it goes back to is the team's call.
 *
 * A PR's ticket comes from the `<!-- lastlight:jira KEY -->` marker its body
 * carries (`subject-vars.ts`), else from its `lastlight/jira-<key>` branch. That
 * names the ticket; it proves nothing about who opened the PR, and anyone who
 * can open one on a managed repo (a fork PR on an open-source repo) can write
 * either. So a PR is followed only when it is the bot's own: authored by the
 * App's bot login, from a branch in the repo itself, not a fork. Every PR Last
 * Light opens is. Otherwise a PR would get Jira writes past `allowedAccountIds`,
 * which keeps every other one behind a known account.
 *
 * A status is named, not a transition: transition names differ between
 * workflows, status names are what a board shows. A move is made only when the
 * ticket's workflow offers a transition straight to that status from where the
 * ticket is; otherwise it is logged and skipped, never guessed at. Every step
 * is best effort: a sync failure never fails a build or drops a PR event.
 */
import type { JiraClient } from "./client.js";
import { markdownToAdf } from "./adf.js";
import type { StateDb } from "../../state/db.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";
import { jiraThreadRootOf, parseJiraTrigger } from "../../notify/run-subject.js";
import { runDashboardUrl } from "../../notify/model.js";
import { logger } from "../../logging/logger.js";

const log = logger("jira-sync");

/** The workflow whose runs the ticket follows. */
const BUILD = "build";

export interface JiraTransitionNames {
  started?: string;
  prOpened?: string;
  merged?: string;
}

export interface JiraSyncDeps {
  client: JiraClient;
  /** The site's host, as a Jira trigger id carries it (`jira:{site}:{KEY}`). */
  site: string;
  /** Target status names; an absent one is no move. */
  transitions: JiraTransitionNames;
  db: StateDb;
  /** For the remote link to a run; none without it. */
  publicUrl?: string;
  /** The App's bot login (`<botName>[bot]`): the only author whose PRs a ticket follows. */
  botLogin: string;
}

/** The parts of a `pull_request` webhook payload the sync reads. */
export interface PullRequestEvent {
  action: string;
  pull_request?: {
    number?: number;
    title?: string;
    body?: string | null;
    html_url?: string;
    merged?: boolean;
    user?: { login?: string };
    head?: { ref?: string; repo?: { full_name?: string } | null };
  };
  repository?: { full_name?: string };
}

const MARKER = /<!--\s*lastlight:jira\s+([A-Z][A-Z0-9_]*-\d+)\s*-->/;
const BRANCH = /^lastlight\/jira-([a-z][a-z0-9_]*-\d+)$/i;

/** The ticket a PR belongs to: its body's marker, else its branch. */
export function ticketOfPullRequest(pr: PullRequestEvent["pull_request"]): string | undefined {
  const marked = MARKER.exec(pr?.body ?? "")?.[1];
  if (marked) return marked;
  const branch = BRANCH.exec(pr?.head?.ref ?? "")?.[1];
  return branch ? branch.toUpperCase() : undefined;
}

export class JiraSync {
  /**
   * Each ticket's sync steps, in order. The run-start step and the PR hook are
   * both fired and not awaited, so without this a slow start step could read
   * the ticket's status, then move it after a PR event had moved it on (the
   * `notFrom` guard's read and the transition are separate calls). Per ticket
   * only, so tickets don't wait on each other; an entry lives while its ticket
   * has steps in flight. In-process, which a single-instance server is.
   */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly deps: JiraSyncDeps) {}

  /** Run `fn` after every earlier step for this ticket has settled. */
  private serial(key: string, fn: () => Promise<void>): Promise<void> {
    const next = (this.queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const settled = next.catch(() => {});
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return next;
  }

  /** A run's first admission: a build on this site's ticket moves it and links the run. */
  async onRunStart(run: WorkflowRun): Promise<void> {
    if (run.workflowName !== BUILD) return;
    const ticket = parseJiraTrigger(run.triggerId);
    if (!ticket || ticket.site !== this.deps.site) return;
    await this.serial(ticket.key, () => this.runStarted(run, ticket.key));
  }

  private async runStarted(run: WorkflowRun, key: string): Promise<void> {
    await this.step("link the run", key, async () => {
      const url = runDashboardUrl(this.deps.publicUrl, run.id, run.workflowName);
      if (!url) return;
      await this.deps.client.addRemoteLink(key, {
        globalId: `lastlight-run:${run.id}`,
        url,
        title: `Last Light build run`,
      });
    });
    // One way: the start step isn't awaited at a run's start, so with a slow
    // Jira its move could land after the PR's; it never takes a ticket back
    // from a PR status. (A person still can.)
    const { prOpened, merged } = this.deps.transitions;
    await this.moveTo(key, this.deps.transitions.started, { notFrom: [prOpened, merged] });
  }

  /** A PR opened or closed in a managed repo: follow it on its ticket, if it has one. */
  async onPullRequest(event: PullRequestEvent): Promise<void> {
    const pr = event.pull_request;
    const key = ticketOfPullRequest(pr);
    if (!pr || !key) return;
    const repo = event.repository?.full_name ?? "";
    // Only the bot's own PR, from this repo: the marker and branch name the
    // ticket but anyone can write them (see the module comment).
    const own = pr.user?.login === this.deps.botLogin && !!repo && pr.head?.repo?.full_name === repo;
    if (!own) {
      log.info("Not following a PR on its Jira ticket: not the bot's own", {
        key,
        repo,
        pr: pr.number,
        author: pr.user?.login,
        head: pr.head?.repo?.full_name ?? null,
      });
      return;
    }
    await this.serial(key, () => this.pullRequestMoved(event.action, pr, key, repo));
  }

  private async pullRequestMoved(
    action: string,
    pr: NonNullable<PullRequestEvent["pull_request"]>,
    key: string,
    repo: string,
  ): Promise<void> {
    if (action === "opened") {
      await this.step("link the PR", key, async () => {
        if (!pr.html_url) return;
        await this.deps.client.addRemoteLink(key, {
          globalId: `lastlight-pr:${repo}#${pr.number}`,
          url: pr.html_url,
          title: `PR #${pr.number}: ${pr.title ?? ""}`.trim(),
        });
      });
      await this.moveTo(key, this.deps.transitions.prOpened);
    } else if (action === "closed" && pr.merged) {
      await this.moveTo(key, this.deps.transitions.merged);
    } else if (action === "closed") {
      await this.step("note the closed PR", key, async () => {
        const build = await this.deps.db.runs.latestForTrigger([BUILD], `jira:${this.deps.site}:${key}`);
        const parentId = build ? jiraThreadRootOf(build) : undefined;
        const link = pr.html_url ? `[PR #${pr.number}](${pr.html_url})` : `PR #${pr.number}`;
        await this.deps.client.addComment(key, markdownToAdf(`${link} was closed without merging.`), { parentId });
      });
    }
  }

  /**
   * Move the ticket to the status named `status`: nothing when none is
   * configured, it's already there, or it's in one of `notFrom`; the first
   * transition the ticket's workflow offers straight to it (names compared
   * without case); otherwise logged and skipped.
   */
  async moveTo(key: string, status: string | undefined, opts: { notFrom?: Array<string | undefined> } = {}): Promise<void> {
    if (!status) return;
    await this.step(`move to "${status}"`, key, async () => {
      const want = status.toLowerCase();
      const current = (await this.deps.client.getIssue(key)).status;
      if (current?.toLowerCase() === want) return;
      if (opts.notFrom?.some((s) => s && s.toLowerCase() === current?.toLowerCase())) {
        log.info("Ticket is already past that status; leaving it", { key, from: current, to: status });
        return;
      }
      const transition = (await this.deps.client.getTransitions(key)).find((t) => t.toStatus?.toLowerCase() === want);
      if (!transition) {
        log.warn("No transition to that status from where the ticket is; leaving it", { key, from: current, to: status });
        return;
      }
      await this.deps.client.transition(key, transition.id);
    });
  }

  /** One best-effort step: a failure is logged, never thrown. */
  private async step(what: string, key: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      log.warn(`Jira sync couldn't ${what}`, { key, err });
    }
  }
}
