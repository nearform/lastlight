/**
 * The template names that refer to a run's subject (#501 §6), so a prompt says
 * the right thing whether the run is about a GitHub issue, a PR, a Jira ticket
 * or nothing at all (a Slack-thread build):
 *
 *  - `subjectRef`: how to refer to it in prose and commit messages, `#42` or
 *    `KAN-7`; empty with no subject.
 *  - `subjectLink`: the line in a PR body that ties the PR to it. `Closes #42`
 *    for an issue (GitHub closes the issue on merge). For a Jira ticket a link
 *    plus a hidden marker, which Last Light reads to find the ticket when the
 *    PR opens or merges (plan §8): GitHub can't close a Jira ticket. Empty for
 *    a PR or with no subject.
 *  - `forSubject`: ` for #42` / ` for KAN-7`, empty with no subject. For a
 *    commit message inside a `{{#if}}` block, where a second `{{#if}}` can't
 *    go (the template engine doesn't nest them):
 *    `docs: architect plan{{forSubject}}` reads right either way.
 *
 * Every run gets them through {@link deriveSubjectVars}.
 */
import { runTarget } from "./run-target.js";

export interface SubjectVars {
  subjectRef: string;
  subjectLink: string;
  forSubject: string;
}

export function subjectVars(s: {
  issueNumber?: number;
  prNumber?: number;
  ticket?: { site: string; key: string };
}): SubjectVars {
  const ref = (subjectRef: string, subjectLink: string): SubjectVars => ({
    subjectRef,
    subjectLink,
    forSubject: subjectRef ? ` for ${subjectRef}` : "",
  });
  if (s.issueNumber) return ref(`#${s.issueNumber}`, `Closes #${s.issueNumber}`);
  if (s.ticket) {
    const { site, key } = s.ticket;
    return ref(key, `Jira: [${key}](https://${site}/browse/${key})\n\n${jiraPrMarker(key)}`);
  }
  if (s.prNumber) return ref(`#${s.prNumber}`, "");
  return ref("", "");
}

/**
 * The subject vars for a run, worked out from the vars every run already has:
 * `issueNumber`, `prNumber` and `triggerId`. Applied whenever a run's template
 * context is built (`DurableRuntime`, the YAML `runWorkflow`), never stored,
 * so a run that started before these vars existed, a retried run (which
 * reuses its stored vars) and an eval context all get them, and a prompt
 * loaded late (prompts are snapshotted on first use) still finds them.
 *
 * `issueNumber` is the run's GitHub number, issue or PR, by convention (the
 * YAML ctx's `issueNumber ?? prNumber`, kept by the durable ports): prompts
 * such as `verify.md` say "Target issue/PR: #{{issueNumber}}". So a run whose
 * `issueNumber` is its `prNumber` is a PR (GitHub numbers issues and PRs in
 * one sequence): referred to, nothing to close. A ticket comes from a `jira:`
 * trigger id, and only for a run with no GitHub number.
 */
export function deriveSubjectVars(vars: Record<string, unknown>): SubjectVars {
  const pr = positive(vars.prNumber);
  const number = positive(vars.issueNumber);
  const issue = number !== undefined && number !== pr ? number : undefined;
  if (issue !== undefined || pr !== undefined) return subjectVars({ issueNumber: issue, prNumber: pr });
  const target = runTarget({ triggerId: vars.triggerId });
  return subjectVars(target?.kind === "jira" ? { ticket: target } : {});
}

function positive(v: unknown): number | undefined {
  return typeof v === "number" && v > 0 ? v : undefined;
}

/** The hidden marker in a PR body that names its Jira ticket (plan §8). */
export function jiraPrMarker(key: string): string {
  return `<!-- lastlight:jira ${key} -->`;
}
