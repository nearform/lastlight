import { describe, it, expect, afterEach } from "vitest";
import { configureWorkflowAssets } from "#src/workflows/loader.js";
import {
  getWorkflowTriggers,
  getWorkflowTriggerKinds,
  issueTriggerWorkflows,
  prBuildWorkflow,
  resolveIntentHandler,
} from "#src/workflows/triggers.js";
import { fixtureWorkflow, installCatalog, resetWorkflowCatalogForTest } from "./support/catalog.js";

/**
 * The Slack rows of the trigger table are DERIVED from each workflow's own
 * `chat:` block — the same source the chat agent advertises from. They used to
 * be a hand-kept list of five while the router routed nine, so the dashboard
 * showed no Slack trigger at all for verify / qa-test / demo / answer.
 */
describe("getWorkflowTriggers — Slack rows", () => {
  afterEach(() => configureWorkflowAssets());

  function slackCommands(workflow: string): string[] {
    return getWorkflowTriggers(workflow)
      .filter((t) => t.kind === "slack")
      .map((t) => (t as { command: string }).command);
  }

  it("covers every workflow the Slack switch can dispatch", () => {
    configureWorkflowAssets();
    expect(slackCommands("build")).toEqual(["build"]);
    expect(slackCommands("explore")).toEqual(["explore"]);
    expect(slackCommands("issue-triage")).toEqual(["triage"]);
    expect(slackCommands("pr-review")).toEqual(["review"]);
    expect(slackCommands("security-review")).toEqual(["security"]);
    // The four the hardcoded list omitted.
    expect(slackCommands("verify")).toEqual(["verify"]);
    expect(slackCommands("qa-test")).toEqual(["qa-test"]);
    expect(slackCommands("demo")).toEqual(["demo"]);
    expect(slackCommands("answer")).toEqual(["question"]);
  });

  it("describes a workflow by its chat trigger phrase", () => {
    configureWorkflowAssets();
    const triage = getWorkflowTriggers("issue-triage").find((t) => t.kind === "slack");
    // A guarded matcher says so, like every other row.
    expect(triage).toMatchObject({ description: "Slack: `triage owner/repo#N` (if slackRepoTarget)" });
  });

  it("falls back to the summary for a workflow with no phrase to type", () => {
    // `answer` is reached by asking a research question, not by a command.
    configureWorkflowAssets();
    const answer = getWorkflowTriggers("answer").find((t) => t.kind === "slack");
    expect(answer).toMatchObject({ kind: "slack", command: "question" });
    expect((answer as { description: string }).description).toMatch(/^Slack: Research a question/);
  });

  it("gives no Slack row to a cron-only workflow", () => {
    // repo-health carries a `chat:` block (so the agent can explain it) but no
    // classification intent, so nothing in Slack dispatches it.
    configureWorkflowAssets();
    expect(slackCommands("repo-health")).toEqual([]);
    expect(getWorkflowTriggerKinds("repo-health")).toContain("cron");
  });

  it("gives no Slack row to the GitHub-only dependency workflows", () => {
    configureWorkflowAssets();
    expect(slackCommands("dependabot-ci-fix")).toEqual([]);
    expect(slackCommands("dependabot-pr-merge")).toEqual([]);
  });

  it("surfaces the structured @bot mention commands", () => {
    configureWorkflowAssets();
    for (const [workflow, needle] of [
      ["verify", "verify <claim>"],
      ["qa-test", "qa-test <target>"],
      ["demo", "demo <notes>"],
      ["security-review", "security-review"],
    ] as const) {
      const mentions = getWorkflowTriggers(workflow).filter((t) => t.kind === "mention");
      expect(mentions.some((m) => (m as { description: string }).description.includes(needle))).toBe(true);
    }
  });
});

/**
 * Everything the trigger table, the board's allow-list, the PR retry fallback
 * and the playground graph know about routing is read off each workflow's
 * `on:` (#435 Phase 6: `routes:` is retired).
 */
describe("triggers read off on:", () => {
  afterEach(() => {
    configureWorkflowAssets();
    resetWorkflowCatalogForTest();
  });

  it("lists a workflow's event rows, naming the guard that narrows one", () => {
    configureWorkflowAssets();
    installCatalog([], { builtIns: true });
    const github = getWorkflowTriggers("pr-review").filter((t) => t.kind === "github").map((t) => (t as { event: string }).event);
    expect(github).toEqual(["pr.opened", "pr.synchronize", "pr.reopened", "pr.checks_settled", "pr.labeled", "pr.review_requested"]);
    expect(getWorkflowTriggers("answer")).toContainEqual({
      kind: "github",
      event: "issue.opened",
      description: "An issue is opened (if issueIsQuestion)",
    });
  });

  it("gives an added workflow its rows with no table to edit", () => {
    configureWorkflowAssets();
    installCatalog([fixtureWorkflow({ name: "lint", policy: { prScoped: true }, on: [{ event: "pr.opened" }, { command: "lint", in: ["pr"] }] })], {
      builtIns: true,
    });
    expect(getWorkflowTriggers("lint")).toEqual([
      { kind: "github", event: "pr.opened", description: "A PR is opened" },
      { kind: "mention", description: "`@last-light lint` on a PR comment (maintainers only)" },
    ]);
  });

  it("a multi-intent Slack matcher labels only its own intent with the chat phrase", () => {
    configureWorkflowAssets();
    installCatalog(
      [
        fixtureWorkflow({
          name: "checker",
          classification: { intent: "check", description: "CHECK: verify a claim" },
          chat: { trigger: "check owner/repo#N", summary: "Check a claim" },
          on: [{ intent: ["check", "qa-test"], in: ["slack"] }],
        }),
      ],
      { builtIns: true },
    );
    expect(getWorkflowTriggers("checker")).toEqual([
      { kind: "slack", command: "check", description: "Slack: `check owner/repo#N`" },
      { kind: "slack", command: "qa-test", description: 'Slack: a "qa-test" request' },
    ]);
  });

  it("gives a Slack wildcard matcher a row, labelled by its tier", () => {
    configureWorkflowAssets();
    installCatalog(
      [
        fixtureWorkflow({ name: "catch-all", on: [{ intent: "*", in: ["slack"] }] }),
        fixtureWorkflow({ name: "last-resort", on: [{ intent: "*", in: ["slack"], tier: "fallback" }] }),
        fixtureWorkflow({ name: "first-dibs", on: [{ intent: "*", in: ["slack"], tier: "claim" }] }),
      ],
      { builtIns: true },
    );
    expect(getWorkflowTriggers("catch-all")).toEqual([{ kind: "slack", command: "*", description: "Slack: any request" }]);
    expect(getWorkflowTriggers("last-resort")).toEqual([
      { kind: "slack", command: "*", description: "Slack: any request no other workflow takes" },
    ]);
    expect(getWorkflowTriggers("first-dibs")).toEqual([
      { kind: "slack", command: "*", description: "Slack: any request, before every other workflow" },
    ]);
  });

  it("knows which workflows an issue trigger reaches (the board's allow-list)", () => {
    configureWorkflowAssets();
    installCatalog([], { builtIns: true });
    expect([...issueTriggerWorkflows()].sort()).toEqual(["answer", "build", "issue-triage"]);
    installCatalog([fixtureWorkflow({ name: "design", on: [{ event: "issue.labeled", label: "design" }] })], { builtIns: true });
    expect(issueTriggerWorkflows().has("design")).toBe(true);
  });

  it("falls back to the workflow a PR's build request reaches", () => {
    configureWorkflowAssets();
    installCatalog([], { builtIns: true });
    expect(prBuildWorkflow()).toBe("pr-fix");
    installCatalog([fixtureWorkflow({ name: "my-fix", policy: { prScoped: true }, on: [{ intent: "build", in: ["pr"] }] })]);
    expect(prBuildWorkflow()).toBe("my-fix");
  });

  it("resolves an intent to the workflow whose on: names it, then the control handlers", () => {
    configureWorkflowAssets();
    installCatalog([], { builtIns: true });
    expect(resolveIntentHandler("question")).toBe("answer");
    expect(resolveIntentHandler("review")).toBe("pr-review");
    expect(resolveIntentHandler("reset")).toBe("chat-reset");
    expect(resolveIntentHandler("approve")).toBe("approval-response");
  });
});
