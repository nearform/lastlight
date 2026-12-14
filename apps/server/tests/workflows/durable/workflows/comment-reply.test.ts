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
import { workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";
import { getWorkflow } from "#src/workflows/loader.js";
import * as issueComment from "#src/workflows/durable/workflows/issue-comment.js";
import * as prComment from "#src/workflows/durable/workflows/pr-comment.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { expectYamlParity } from "../support/yaml-parity.js";

const vars = { owner: "acme", repo: "widget", issueNumber: 42, commentBody: "@last-light why is login slow?", taskId: "widget-42-x" };
const REPLY = "It's the session lookup — `src/auth.ts:42` queries without an index.";
const NOTE = "I couldn't put together a reply — see the logs for details.";

describe.each([
  ["issue-comment", issueComment],
  ["pr-comment", prComment],
] as const)("%s port", (name, port) => {
  const { definition, configLayer } = port;

  it("runs one respond turn on its skill with an issues-write token, and posts the reply as exactly one message", async () => {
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
    expect(access).toEqual({ owner: "acme", repo: "widget", profile: "issues-write" });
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

  it("matches workflows/" + name + ".yaml: one respond phase, its skill; routing, policy, messages and the model chain", () => {
    const yaml = getWorkflow(name);
    expect(yaml.phases.map((p) => p.name)).toEqual(["respond"]);
    expect(yaml.phases[0].skills ?? [yaml.phases[0].skill]).toEqual([name]);
    expect(yaml.phases[0].output_var).toBe("commentReply");
    expectYamlParity(name, {
      definition,
      configLayer,
      models: [{ phase: "respond", model: "model", variant: "variant" }],
      messages: { respond: { onSuccess: "{{commentReply}}", onFailure: port.FAILURE_NOTE } },
    });
  });
});
