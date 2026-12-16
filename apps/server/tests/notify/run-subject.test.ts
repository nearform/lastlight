import { describe, it, expect } from "vitest";
import { jiraThreadRootOf, runSubject, type SubjectFields } from "#src/notify/run-subject.js";
import { durableRunSubject } from "#src/workflows/durable/notify.js";
import type { WorkflowRun } from "#src/state/workflow-run-store.js";

const NONE: SubjectFields = {
  owner: "acme",
  repo: "widgets",
  issueNumber: undefined,
  triggerId: undefined,
  channelId: undefined,
  threadId: undefined,
  jira: undefined,
};
const THREAD = { channelId: "C1", threadId: "111.222" };

describe("runSubject — what the context identifies", () => {
  it("nothing", () => {
    expect(runSubject(NONE)).toEqual({});
  });

  it("a GitHub issue or PR, by its number", () => {
    expect(runSubject({ ...NONE, issueNumber: 42, triggerId: "acme/widgets#42" })).toEqual({
      github: { owner: "acme", repo: "widgets", number: 42 },
    });
  });

  it("a PR dispatched by its PR number alone (a PR is its own issue number)", () => {
    expect(runSubject({ ...NONE, prNumber: 8 }).github).toEqual({ owner: "acme", repo: "widgets", number: 8 });
    expect(runSubject({ ...NONE, issueNumber: 42, prNumber: 8 }).github?.number).toBe(42);
    expect(runSubject({ ...NONE, prNumber: "8" }).github).toBeUndefined();
  });

  it("keeps a number of 0 as given (the resolver decides what it's good for)", () => {
    expect(runSubject({ ...NONE, issueNumber: 0 }).github?.number).toBe(0);
  });

  it("no GitHub subject for a non-number (e.g. a string from an untyped context)", () => {
    expect(runSubject({ ...NONE, issueNumber: "42" }).github).toBeUndefined();
  });

  it("a Slack thread that came with a slack: trigger", () => {
    expect(runSubject({ ...NONE, ...THREAD, triggerId: "slack:T1:C1:111.222" })).toEqual({
      slackThread: { channel: "C1", thread: "111.222", viaSlackTrigger: true },
    });
  });

  it("a Slack thread without one", () => {
    expect(runSubject({ ...NONE, ...THREAD, triggerId: "acme/widgets#42" }).slackThread?.viaSlackTrigger).toBe(false);
    expect(runSubject({ ...NONE, ...THREAD }).slackThread?.viaSlackTrigger).toBe(false);
  });

  it("no Slack thread without both a channel and a thread", () => {
    expect(runSubject({ ...NONE, channelId: "C1", triggerId: "slack:T1:C1:111.222" }).slackThread).toBeUndefined();
    expect(runSubject({ ...NONE, threadId: "111.222" }).slackThread).toBeUndefined();
  });

  it("both at once", () => {
    expect(runSubject({ ...NONE, ...THREAD, issueNumber: 42, triggerId: "slack:T1:C1:111.222" })).toEqual({
      github: { owner: "acme", repo: "widgets", number: 42 },
      slackThread: { channel: "C1", thread: "111.222", viaSlackTrigger: true },
    });
  });

  it("a Jira ticket, from a jira:{site}:{KEY} trigger id", () => {
    expect(runSubject({ ...NONE, triggerId: "jira:acme.atlassian.net:KAN-12" })).toEqual({
      jira: { site: "acme.atlassian.net", key: "KAN-12" },
    });
  });

  it("a Jira ticket's comment thread, from the run's jira handle", () => {
    const jira = { key: "KAN-12", url: "https://acme.atlassian.net/browse/KAN-12", commentId: "105", threadRootId: "100" };
    expect(runSubject({ ...NONE, triggerId: "jira:acme.atlassian.net:KAN-12", jira }).jira).toEqual({
      site: "acme.atlassian.net",
      key: "KAN-12",
      threadRootId: "100",
    });
    // No thread without a jira: trigger id, and none from a handle without one.
    expect(runSubject({ ...NONE, jira }).jira).toBeUndefined();
    expect(runSubject({ ...NONE, triggerId: "jira:acme.atlassian.net:KAN-12", jira: { key: "KAN-12" } }).jira).toEqual({
      site: "acme.atlassian.net",
      key: "KAN-12",
    });
  });

  it("a Jira ticket on a site with a port", () => {
    expect(runSubject({ ...NONE, triggerId: "jira:127.0.0.1:8080:KAN-12" }).jira).toEqual({
      site: "127.0.0.1:8080",
      key: "KAN-12",
    });
  });

  it("no Jira ticket for a malformed jira: trigger id", () => {
    expect(runSubject({ ...NONE, triggerId: "jira:acme.atlassian.net" }).jira).toBeUndefined();
    expect(runSubject({ ...NONE, triggerId: "jira:acme.atlassian.net:kan-12" }).jira).toBeUndefined();
    expect(runSubject({ ...NONE, triggerId: "jira:a:b:KAN-12" }).jira).toBeUndefined();
  });

  it("an empty owner/repo when the context has none (a Slack run with no repo)", () => {
    expect(runSubject({ ...NONE, owner: undefined, repo: undefined, issueNumber: 7 }).github).toEqual({
      owner: "",
      repo: "",
      number: 7,
    });
  });
});

describe("a Jira run's thread (#501, 2b)", () => {
  it("is its triggering comment's thread, else the first post a label-started run made", () => {
    expect(jiraThreadRootOf({ context: { jira: { threadRootId: "100" } }, scratch: { notifier: { jiraThreadRootId: "900" } } })).toBe("100");
    expect(jiraThreadRootOf({ context: { jira: {} }, scratch: { notifier: { jiraThreadRootId: "900" } } })).toBe("900");
    expect(jiraThreadRootOf({ context: {}, scratch: {} })).toBeUndefined();
  });

  it("is where a durable run's later posts go, once a label-started run has adopted one", () => {
    const run = {
      id: "r1",
      triggerId: "jira:acme.atlassian.net:KAN-7",
      context: { jira: { key: "KAN-7", url: "https://acme.atlassian.net/browse/KAN-7" } },
      scratch: { notifier: { jiraKey: "KAN-7", jiraCommentId: "900", jiraThreadRootId: "900" } },
    } as unknown as WorkflowRun;
    expect(durableRunSubject(run).jira).toEqual({ site: "acme.atlassian.net", key: "KAN-7", threadRootId: "900" });
  });
});
