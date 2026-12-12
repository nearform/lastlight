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
  triggerId: unknown;
  channelId: unknown;
  threadId: unknown;
}

export function runSubject(f: SubjectFields): RunSubject {
  const subject: RunSubject = {};
  if (typeof f.issueNumber === "number") {
    subject.github = { owner: f.owner ?? "", repo: f.repo ?? "", number: f.issueNumber };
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
