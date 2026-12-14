/**
 * What a run's context identifies as its surfaces: the GitHub issue/PR it names
 * and the Slack thread it names, worked out once from loose context fields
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
  return subject;
}
