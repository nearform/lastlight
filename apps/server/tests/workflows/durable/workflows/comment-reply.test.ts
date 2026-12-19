/**
 * The `issue-comment` and `pr-comment` ports (#435 Phase 2) on the in-memory
 * engine. Both reply through the harness since #501's 1c-0a: the agent's final
 * message is posted as exactly one message, and a failed or empty reply posts
 * one short note. The YAML twin of these assertions is
 * `tests/workflows/comment-reply.test.ts`.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import * as issueComment from "#workflows/issue-comment.js";
import * as prComment from "#workflows/pr-comment.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { ISSUE_ACTIONS_EFFECT } from "#src/workflows/durable/lib/issue-actions.js";

const vars = { owner: "acme", repo: "widget", issueNumber: 42, commentBody: "@last-light why is login slow?", taskId: "widget-42-x" };
const REPLY = "It's the session lookup — `src/auth.ts:42` queries without an index.";
const NOTE = "I couldn't put together a reply — see the logs for details.";

describe.each([
  ["issue-comment", issueComment],
  ["pr-comment", prComment],
] as const)("%s port", (name, port) => {
  const { definition } = port;

  it("runs one respond turn on its skill with a read-only token, and posts the reply as exactly one message", async () => {
    let access: unknown;
    const t = workflowTest(definition, {
      vars,
      options: { model: "m/comment", variant: "low" },
      agents: {
        respond: (call) => {
          access = call.opts.githubAccess;
          return REPLY;
        },
      },
    });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: "Replied" });
    expect(t.notifications).toEqual([REPLY]);
    expect(t.calls[0].config).toMatchObject({ model: "m/comment", variant: "low", skillPaths: [`/skills/${name}`] });
    expect(t.calls[0].text).toContain(`**${name}** skill`);
    expect(access).toEqual({ owner: "acme", repo: "widget", profile: "read" });
  });

  it("posts the reply as written, even when it contains template syntax", async () => {
    const text = "Set `{{owner}}` in the config, and see {{#if x}}this{{/if}}.";
    const t = workflowTest(definition, { vars, agents: { respond: text } });
    await t.run();
    expect(t.notifications).toEqual([text]);
  });

  it("posts one short note when the turn fails", async () => {
    const t = workflowTest(definition, { vars, agents: { respond: { success: false, output: "", error: "boom" } } });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: "boom" });
    expect(t.notifications).toEqual([NOTE]);
  });

  it("an empty reply gets the failure note, not silence (#501 1c-0a)", async () => {
    const t = workflowTest(definition, { vars, agents: { respond: "   \n" } });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: "empty reply" });
    expect(t.notifications).toEqual([NOTE]);
  });

  it("parks on a usage limit without posting the failure note, and replies once after the resume", async () => {
    const t = workflowTest(definition, {
      vars,
      agents: {
        respond: { success: false, output: "", stopReason: "usage_limit", usageLimitResetAt: "2099-01-01T00:00:00Z" },
        "respond:resume:1": REPLY,
      },
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.notifications).toEqual([]);
    const r = await t.admit("respond:usage-limit:1");
    expect(r.outcome?.success).toBe(true);
    expect(t.notifications).toEqual([REPLY]);
  });

  it("replays a finished run without re-running the turn or re-posting", async () => {
    const t = workflowTest(definition, { vars, agents: { respond: REPLY } });
    await t.run();
    await t.restart();
    expect(t.calls).toHaveLength(1);
    expect(t.notifications).toEqual([REPLY]);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(
      readFileSync(new URL(`../../../../workflow-graphs/${name}@1.json`, import.meta.url), "utf8"),
    ) as GraphDocument;
    const scenarios: NonNullable<WorkflowTestOptions["agents"]>[] = [
      { respond: REPLY },
      { respond: { success: false, output: "", error: "boom" } },
      { respond: { success: false, output: "", stopReason: "usage_limit" as const }, "respond:resume:1": REPLY },
    ];
    for (const agents of scenarios) {
      const t = workflowTest(definition, { vars, agents });
      await t.run();
      if (t.state().status === "parked") await t.admit("respond:usage-limit:1");
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });

});

describe("issue-comment port: the harness applies the actions the reply asks for", () => {
  const { definition } = issueComment;
  const ACTIONS = "Closing as a duplicate of #3.\n\n```issue-actions\nadd-label: duplicate\nclose: not_planned\n```";
  const effect = () => {
    const calls: unknown[] = [];
    return { calls, services: { effects: { [ISSUE_ACTIONS_EFFECT]: (async ({ args }: { args: unknown }) => (calls.push(args), { ok: true, applied: [] })) as never } } };
  };

  it("strips the block from the reply and applies it to the run's issue", async () => {
    const fx = effect();
    const t = workflowTest(definition, { vars, services: fx.services, agents: { respond: ACTIONS } });
    expect((await t.run()).outcome).toEqual({ success: true, summary: "Replied" });
    expect(t.notifications).toEqual(["Closing as a duplicate of #3."]);
    expect(fx.calls).toEqual([{ addLabels: ["duplicate"], removeLabels: [], state: { state: "closed", reason: "not_planned" }, comment: "" }]);
  });

  it("a reply with no block applies nothing; a Jira run never applies one", async () => {
    const plain = effect();
    await workflowTest(definition, { vars, services: plain.services, agents: { respond: REPLY } }).run();
    expect(plain.calls).toEqual([]);
    const jira = effect();
    const t = workflowTest(definition, {
      vars: { ...vars, issueNumber: 0, triggerId: "jira:acme.atlassian.net:KAN-1", jira: { key: "KAN-1", url: "https://acme.atlassian.net/browse/KAN-1" } },
      services: jira.services,
      agents: { respond: ACTIONS },
    });
    await t.run();
    expect(jira.calls).toEqual([]);
    expect(t.notifications).toEqual(["Closing as a duplicate of #3."]);
  });
});

describe("issue-comment port on a Jira ticket (#501; was `ticket-comment`)", () => {
  const { definition } = issueComment;
  // As the router hands a Jira mention over: the ticket as `body`, the mention as
  // `commentBody`, no issue number, the ticket's handle under `jira`.
  const jiraVars = {
    owner: "acme",
    repo: "widget",
    issueNumber: 0,
    issueTitle: "Login is slow",
    issueBody: "Jira ticket KAN-1: Login is slow\nhttps://acme.atlassian.net/browse/KAN-1\nRepo: acme/widget",
    commentBody: "why is login slow?",
    triggerId: "jira:acme.atlassian.net:KAN-1",
    jira: { key: "KAN-1", url: "https://acme.atlassian.net/browse/KAN-1", commentId: "10001" },
    taskId: "widget-run-issue-comment-x",
  };

  it("gives the agent the ticket's handle in place of the issue's, and a read-only token", async () => {
    let access: unknown;
    const t = workflowTest(definition, {
      vars: jiraVars,
      agents: {
        respond: (call) => {
          access = call.opts.githubAccess;
          return REPLY;
        },
      },
    });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: "Replied" });
    expect(t.notifications).toEqual([REPLY]);
    expect(access).toEqual({ owner: "acme", repo: "widget", profile: "read" });
    expect(t.calls[0].text).toContain("KAN-1");
    expect(t.calls[0].text).not.toMatch(/issueNumber|issueLabels/);
  });
});

describe("issue-comment port: the bot's handle", () => {
  it.each([
    ["an issue", { owner: "acme", repo: "widget", issueNumber: 42, taskId: "widget-42-x" }],
    ["a Jira ticket", { owner: "acme", repo: "widget", issueNumber: 0, triggerId: "jira:acme.atlassian.net:KAN-1", jira: { key: "KAN-1", url: "https://acme.atlassian.net/browse/KAN-1" }, taskId: "widget-run-x" }],
  ])("gives the agent this deployment's handle on %s", async (_name, base) => {
    const t = workflowTest(issueComment.definition, { vars: { ...base, botMention: "@nearform-lastlight" }, agents: { respond: REPLY } });
    await t.run();
    expect(t.calls[0].text).toContain("botMention: @nearform-lastlight");
  });
});
