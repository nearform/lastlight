/**
 * Each built-in's `on:` triggers, pinned (#435 Phase 6, slice 2d). Together
 * with the router golden test this is the routing contract the router rewrite
 * (2e) reads: a change here is a change to what a workflow reacts to, so make
 * it on purpose. Guards appear by name; their policy is pinned in
 * `tests/workflows/triggers/guards.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  isCommandMatcher,
  isEventMatcher,
  matcherEvents,
  matcherIntents,
  type TriggerMatcher,
} from "lastlight-workflow-engine/durable";
import { builtInDurableWorkflows } from "#src/workflows/durable/registry.js";
import { validateTriggers } from "#src/workflows/catalog-validate.js";

function describeMatcher(m: TriggerMatcher): string {
  const guard = m.guard ? ` guard=${m.guard.guardName}` : "";
  if (isEventMatcher(m)) return `event ${matcherEvents(m).join("|")}${m.label ? ` label=${m.label}` : ""}${guard}`;
  if (isCommandMatcher(m)) return `command ${m.command} in=${(m.in ?? ["*"]).join("|")}${guard}`;
  const tier = m.tier ? ` tier=${m.tier}` : "";
  return `intent ${matcherIntents(m).join("|")} in=${(m.in ?? ["*"]).join("|")}${tier}${guard}`;
}

const EXPECTED: Record<string, string[]> = {
  answer: [
    "event issue.opened guard=issueIsQuestion",
    "intent question in=slack guard=slackRepoTarget",
  ],
  build: [
    "event issue.labeled guard=autonomyStage",
    "intent build in=issue guard=oneBuildPerIssue",
    "intent build in=slack guard=slackBuildTarget",
    "intent build in=jira guard=oneBuildPerTicket",
  ],
  demo: ["command demo in=issue|pr", "intent demo in=issue|pr", "intent demo in=slack guard=slackRepoTarget"],
  "dependabot-ci-fix": [
    "event pr.checks_failed guard=dependencyPr",
    "command retry in=pr guard=retryDependency",
    "intent dependabot-ci-fix in=pr|issue",
  ],
  "dependabot-pr-merge": ["event pr.checks_passed", "intent dependabot-pr-merge in=pr|issue"],
  explore: [
    "intent explore in=issue",
    "intent explore in=jira guard=oneExplorationPerTicket",
    "intent explore in=slack guard=slackRepoTarget",
  ],
  "issue-comment": ["intent * in=issue tier=fallback", "intent chat|question|status in=jira"],
  "issue-triage": [
    "event issue.opened guard=issueIsWork",
    "event issue.reopened guard=issueRunLimited",
    "event comment.created guard=reporterRetriage",
    "event ticket.labeled guard=oneTriagePerTicket",
    "intent triage in=jira guard=oneTriagePerTicket",
    "intent triage in=slack guard=slackRepoTarget",
  ],
  "pr-comment": ["intent * in=pr tier=fallback"],
  "pr-fix": [
    "event pr.checks_failed guard=notDependencyPr",
    "command retry in=pr guard=retryNonDependency",
    "intent build in=pr",
  ],
  "pr-review": [
    "event pr.opened|pr.synchronize|pr.reopened",
    "event pr.checks_settled",
    "event pr.labeled guard=reviewRequestLabel",
    "event pr.review_requested guard=requestedFromBot",
    "intent review in=pr",
    "intent review in=slack guard=slackRepoTarget",
  ],
  "qa-test": ["command qa-test in=issue|pr", "intent qa-test in=issue|pr", "intent qa-test in=slack guard=slackRepoTarget"],
  "repo-health": [],
  "security-feedback": ["intent * in=issue tier=claim guard=securityScanSummary"],
  "security-review": ["command security-review in=issue|pr", "intent security in=slack guard=slackRepoTarget"],
  verify: ["command verify in=issue|pr", "intent verify in=issue|pr", "intent verify in=slack guard=slackRepoTarget"],
};

describe("built-in workflow triggers", () => {
  it("pins every built-in's matchers", () => {
    const actual = Object.fromEntries(
      [...builtInDurableWorkflows]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((d) => [d.name, (d.on ?? []).map(describeMatcher)]),
    );
    expect(actual).toEqual(EXPECTED);
  });

  it("the built-ins pass validateTriggers with no warning", () => {
    const warnings: unknown[] = [];
    const log = { debug() {}, info() {}, warn: (...a: unknown[]) => warnings.push(a), error() {} };
    expect(() => validateTriggers(builtInDurableWorkflows, log as never)).not.toThrow();
    expect(warnings).toEqual([]);
  });
});
