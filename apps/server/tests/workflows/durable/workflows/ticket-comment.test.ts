/**
 * The `ticket-comment` port (#435 Phase 2, #501 plan §10a) on the in-memory
 * engine: `issue-comment`'s reply process with a Jira ticket as its subject.
 * Its final message is posted as exactly one message (core's `transportFor`
 * puts it on the ticket), a failed or empty reply posts one short note, and its
 * GitHub token is read-only. The e2e twin is `tests/e2e/jira.e2e.test.ts`.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import { getWorkflow } from "#src/workflows/loader.js";
import * as ticketComment from "#src/workflows/durable/workflows/ticket-comment.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { expectYamlParity } from "../support/yaml-parity.js";

const { definition, configLayer } = ticketComment;

// As the router hands a Jira mention over: the ticket as `body`, the mention as
// `commentBody`, no issue number, the ticket's handle under `jira`.
const vars = {
  owner: "acme",
  repo: "widget",
  issueNumber: 0,
  issueTitle: "Login is slow",
  issueBody: "Jira ticket KAN-1: Login is slow\nhttps://acme.atlassian.net/browse/KAN-1\nRepo: acme/widget",
  commentBody: "why is login slow?",
  triggerId: "jira:acme.atlassian.net:KAN-1",
  jira: { key: "KAN-1", url: "https://acme.atlassian.net/browse/KAN-1", commentId: "10001" },
  taskId: "widget-run-ticket-comment-x",
};
const REPLY = "It's the session lookup — `src/auth.ts:42` queries without an index.";
const NOTE = "I couldn't put together a reply — see the logs for details.";

describe("ticket-comment port", () => {
  it("runs one respond turn on the issue-comment skill with a read-only token, and posts the reply as exactly one message", async () => {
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
    expect(t.calls[0].config).toMatchObject({ model: "m/comment", variant: "low", skillPaths: ["/skills/issue-comment"] });
    expect(t.calls[0].text).toContain("**issue-comment** skill");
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

  it("an empty reply gets the failure note, not silence", async () => {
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
      readFileSync(new URL("../../../../workflow-graphs/ticket-comment@1.json", import.meta.url), "utf8"),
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

  it("matches workflows/ticket-comment.yaml: one respond phase on issue-comment; routing, policy, messages and the model chain", () => {
    const yaml = getWorkflow("ticket-comment");
    expect(yaml.phases.map((p) => p.name)).toEqual(["respond"]);
    expect(yaml.phases[0].skills ?? [yaml.phases[0].skill]).toEqual(["issue-comment"]);
    expect(yaml.phases[0].output_var).toBe("commentReply");
    expectYamlParity("ticket-comment", {
      definition,
      configLayer,
      models: [{ phase: "respond", model: "model", variant: "variant" }],
      messages: { respond: { onSuccess: "{{commentReply}}", onFailure: ticketComment.FAILURE_NOTE } },
    });
  });
});
