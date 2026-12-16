/**
 * What a run's context identifies as its surfaces: the GitHub issue/PR, the
 * Slack thread and the Jira ticket it names, worked out once from loose context fields
 * (#501 plan §10). It only DESCRIBES — which surface gets plain messages and
 * which gets the checklist is the delivery resolver's decision.
 */

export interface RunSubject {
  /**
   * The GitHub issue/PR the context numbers. `number` is kept as given: the
   * plain poster has needed a truthy number and the checklist only a number.
   */
  github?: { owner: string; repo: string; number: number };
  /**
   * The Slack thread the context names. `viaSlackTrigger`: whether it came with
   * a `slack:` trigger id — today only then does it receive plain messages.
   */
  slackThread?: { channel: string; thread: string; viaSlackTrigger: boolean };
  /**
   * The Jira ticket a `jira:{site}:{KEY}` trigger id names (#501), and the
   * comment thread the run replies in when a comment started it.
   */
  jira?: { site: string; key: string; threadRootId?: string };
}

/** The context fields a subject is read from — a dispatch context or a stored run's. */
export interface SubjectFields {
  owner?: string;
  repo?: string;
  issueNumber: unknown;
  /**
   * The PR number, for a dispatch that names the PR alone (the failed-checks
   * route, the cron fan-outs). A PR is its own GitHub issue number, so it is
   * the GitHub subject when `issueNumber` is absent. A run row needs none: its
   * `issueNumber` was already stored as `issueNumber ?? prNumber`.
   */
  prNumber?: unknown;
  triggerId: unknown;
  channelId: unknown;
  threadId: unknown;
  /** The run context's `jira` handle (`{ key, url, commentId?, threadRootId? }`). */
  jira: unknown;
}

/**
 * The thread a Jira-started run talks in: the root of its triggering
 * comment's thread (`context.jira.threadRootId`), else, for a run started by
 * the trigger label, the first post it made, adopted as the root
 * (`scratch.notifier.jiraThreadRootId`). Undefined until a label-started run
 * has posted.
 */
export function jiraThreadRootOf(run: {
  context?: Record<string, unknown> | null;
  scratch?: Record<string, unknown> | null;
}): string | undefined {
  const fromContext = (run.context?.jira as { threadRootId?: unknown } | undefined)?.threadRootId;
  if (typeof fromContext === "string" && fromContext) return fromContext;
  const adopted = (run.scratch?.notifier as { jiraThreadRootId?: unknown } | undefined)?.jiraThreadRootId;
  return typeof adopted === "string" && adopted ? adopted : undefined;
}

export function runSubject(f: SubjectFields): RunSubject {
  const subject: RunSubject = {};
  const number =
    typeof f.issueNumber === "number" ? f.issueNumber : typeof f.prNumber === "number" ? f.prNumber : undefined;
  if (number !== undefined) {
    subject.github = { owner: f.owner ?? "", repo: f.repo ?? "", number };
  }
  if (typeof f.channelId === "string" && typeof f.threadId === "string") {
    subject.slackThread = {
      channel: f.channelId,
      thread: f.threadId,
      viaSlackTrigger: typeof f.triggerId === "string" && f.triggerId.startsWith("slack:"),
    };
  }
  const jira = typeof f.triggerId === "string" ? parseJiraTrigger(f.triggerId) : undefined;
  if (jira) {
    const thread = (f.jira as { threadRootId?: unknown } | undefined)?.threadRootId;
    subject.jira = typeof thread === "string" && thread ? { ...jira, threadRootId: thread } : jira;
  }
  return subject;
}

/**
 * `jira:{site}:{KEY}` → its site and ticket key; undefined for any other trigger
 * id. The site is the URL's host, so it may carry a port (`127.0.0.1:8080`) —
 * never on Cloud, but a port must not quietly cost a run its ticket.
 */
export function parseJiraTrigger(triggerId: string): { site: string; key: string } | undefined {
  const m = /^jira:([^:]+(?::\d+)?):([A-Z][A-Z0-9_]*-\d+)$/.exec(triggerId);
  return m ? { site: m[1]!, key: m[2]! } : undefined;
}
