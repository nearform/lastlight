/**
 * What a run is keyed on, for naming its branch, workspace and build assets
 * (#501 §6): a GitHub issue or PR by its number, or a Jira ticket by its key.
 * Worked out once from what every caller already has (the dispatch context,
 * a durable run's frozen vars, a run row), so the naming functions switch on
 * one value rather than each carrying a field per surface.
 *
 * A run with neither (a Slack-thread build, a cron) has no target and gets
 * run-scoped names. `issueNumber` stays the GitHub number everywhere it really
 * is one (API calls, trigger ids, prompts); this is only about names.
 */
import { parseJiraTrigger } from "../notify/run-subject.js";

export type RunTarget =
  | { kind: "github"; number: number }
  | { kind: "jira"; site: string; key: string };

/**
 * The run's target: its GitHub number (`issueNumber`, else `prNumber`; 0 is
 * none, as a durable run's vars write it), else the ticket of a `jira:`
 * trigger id.
 */
export function runTarget(f: { issueNumber?: unknown; prNumber?: unknown; triggerId?: unknown }): RunTarget | undefined {
  const number = positive(f.issueNumber) ?? positive(f.prNumber);
  if (number !== undefined) return { kind: "github", number };
  const ticket = typeof f.triggerId === "string" ? parseJiraTrigger(f.triggerId) : undefined;
  return ticket ? { kind: "jira", ...ticket } : undefined;
}

/** A GitHub number as a target, for a caller that has only the number. */
export function githubTarget(number: number | undefined): RunTarget | undefined {
  return number ? { kind: "github", number } : undefined;
}

/**
 * The target as it appears in a name: `42`, or `jira-kan-7`. The `jira-`
 * prefix is also how a branch names its ticket (plan §8).
 */
export function targetKey(target: RunTarget): string {
  return target.kind === "github" ? String(target.number) : `jira-${target.key.toLowerCase()}`;
}

function positive(v: unknown): number | undefined {
  return typeof v === "number" && v > 0 ? v : undefined;
}
