/** What a run is keyed on, for its names (#501 §6). */
import { describe, expect, it } from "vitest";
import { githubTarget, runTarget, targetKey } from "#src/workflows/run-target.js";

describe("runTarget", () => {
  it("a GitHub number: the issue's, else the PR's", () => {
    expect(runTarget({ issueNumber: 42 })).toEqual({ kind: "github", number: 42 });
    expect(runTarget({ prNumber: 7 })).toEqual({ kind: "github", number: 7 });
  });

  it("a Jira ticket from a jira: trigger id", () => {
    expect(runTarget({ triggerId: "jira:acme.atlassian.net:KAN-7" })).toEqual({ kind: "jira", site: "acme.atlassian.net", key: "KAN-7" });
  });

  it("a GitHub number wins over a ticket", () => {
    expect(runTarget({ issueNumber: 42, triggerId: "jira:acme.atlassian.net:KAN-7" })).toEqual({ kind: "github", number: 42 });
  });

  it("none for 0 (a durable run's vars with no number), a Slack trigger, or nothing", () => {
    expect(runTarget({ issueNumber: 0, prNumber: 0 })).toBeUndefined();
    expect(runTarget({ triggerId: "slack:T1:C1:1700000000.000100" })).toBeUndefined();
    expect(runTarget({})).toBeUndefined();
  });
});

describe("targetKey and githubTarget", () => {
  it("names a target as it appears in a branch or workspace", () => {
    expect(targetKey({ kind: "github", number: 42 })).toBe("42");
    expect(targetKey({ kind: "jira", site: "acme.atlassian.net", key: "KAN-7" })).toBe("jira-kan-7");
  });

  it("wraps a bare number, and none for none", () => {
    expect(githubTarget(42)).toEqual({ kind: "github", number: 42 });
    expect(githubTarget(undefined)).toBeUndefined();
  });
});
