/**
 * The `answer` port (#435 Phase 2) on the in-memory engine: a start note, one
 * research turn on `prompts/answer.md`, and the answer posted by the harness
 * (to the issue, or the Slack thread the run came from, both through
 * `transportFor`); a failed or empty answer posts one short note.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { workflowTest, type WorkflowTestOptions } from "lastlight-workflow-engine/durable/testing";
import { getWorkflow } from "#src/workflows/loader.js";
import { configLayer, definition, FAILURE_NOTE, START_NOTE } from "#src/workflows/durable/workflows/answer.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";

const ANSWER = "Last Light routes by code, Eve by an LLM. Sources: [docs](https://example.com).";
const issueVars = {
  owner: "acme",
  repo: "widget",
  issueNumber: 9,
  issueTitle: "Question: how does this compare to Eve?",
  issueBody: "Curious how routing differs.",
  taskId: "widget-9-answer-x",
};
const slackVars = {
  owner: "acme",
  repo: "widget",
  issueTitle: "",
  issueBody: "",
  commentBody: "how does acme/widget compare to Eve?",
  channelId: "C1",
  threadId: "T1",
  taskId: "widget-run-answer-x",
};
const prompts = { "prompts/answer.md": readFileSync(new URL("../../../../workflows/prompts/answer.md", import.meta.url), "utf8") };

describe("answer port: run", () => {
  it("posts the start note, researches with web search and open egress, and posts the answer", async () => {
    const t = workflowTest(definition, { vars: issueVars, options: { model: "m/a", variant: "high" }, agents: { answer: ANSWER }, prompts });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: "Answered" });
    expect(t.notifications).toEqual([START_NOTE, ANSWER]);
    const [call] = t.calls;
    expect(call.config).toMatchObject({
      model: "m/a",
      variant: "high",
      skillPaths: ["/skills/issue-answer"],
      webSearch: true,
      unrestrictedEgress: true,
    });
    // The YAML prompt, rendered with the YAML's template names.
    expect(call.text).toContain("**Issue title:** Question: how does this compare to Eve?");
    expect(call.text).toContain("Curious how routing differs.");
    expect(call.text).toContain("as a comment on issue #9");
  });

  it("a Slack question (no issue) renders the thread delivery and no label step", async () => {
    const t = workflowTest(definition, { vars: slackVars, agents: { answer: ANSWER }, prompts });
    await t.run();
    expect(t.calls[0].text).toContain("back into the Slack thread this question came from");
    expect(t.calls[0].text).toContain("how does acme/widget compare to Eve?");
    expect(t.calls[0].text).not.toContain("github_add_labels");
  });

  it("posts the failure note when the turn fails, or answers with nothing", async () => {
    for (const [agent, summary] of [
      [{ success: false, output: "", error: "provider 500" }, "provider 500"],
      ["  ", "empty answer"],
    ] as const) {
      const t = workflowTest(definition, { vars: issueVars, agents: { answer: agent }, prompts });
      expect((await t.run()).outcome).toEqual({ success: false, summary });
      expect(t.notifications).toEqual([START_NOTE, FAILURE_NOTE]);
    }
  });

  it("parks on a usage limit and does not repeat the start note on resume or replay", async () => {
    const t = workflowTest(definition, {
      vars: issueVars,
      agents: { answer: { success: false, output: "", stopReason: "usage_limit" }, "answer:resume:1": ANSWER },
      prompts,
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.notifications).toEqual([START_NOTE]);
    await t.admit("answer:usage-limit:1");
    await t.restart();
    expect(t.notifications).toEqual([START_NOTE, ANSWER]);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(readFileSync(new URL("../../../../workflow-graphs/answer@1.json", import.meta.url), "utf8")) as GraphDocument;
    const scenarios: NonNullable<WorkflowTestOptions["agents"]>[] = [
      { answer: ANSWER },
      { answer: { success: false, output: "", error: "x" } },
      { answer: { success: false, output: "", stopReason: "usage_limit" as const }, "answer:resume:1": ANSWER },
    ];
    for (const agents of scenarios) {
      const t = workflowTest(definition, { vars: issueVars, agents, prompts });
      await t.run();
      if (t.state().status === "parked") await t.admit("answer:usage-limit:1");
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });
});

describe("answer port: config and parity", () => {
  it("reads models.answer and variants.answer, falling back to the defaults", () => {
    expect(configLayer({ models: { default: "m/d", answer: "m/a" }, variants: { answer: "high" } })).toEqual({ model: "m/a", variant: "high" });
    expect(configLayer({ models: { default: "m/d" }, variants: {} })).toEqual({ model: "m/d", variant: "" });
  });

  it("matches workflows/answer.yaml: a context marker, then the answer phase and its messages", () => {
    const yaml = getWorkflow("answer");
    expect(yaml.phases.map((p) => [p.name, p.type ?? "agent"])).toEqual([
      ["phase_0", "context"],
      ["answer", "agent"],
    ]);
    const phase = yaml.phases[1];
    expect(phase.prompt).toBe("prompts/answer.md");
    expect(phase.skills ?? [phase.skill]).toEqual(["issue-answer"]);
    expect(phase.model).toBe("{{models.answer}}");
    expect(phase.variant).toBeUndefined();
    expect(phase.web_search).toBe(true);
    expect(phase.unrestricted_egress).toBe(true);
    expect(phase.output_var).toBe("answerResult");
    expect(phase.messages).toEqual({ on_start: START_NOTE, on_success: "{{answerResult}}", on_failure: FAILURE_NOTE });
    expect(definition.policy.gitAccess).toBe(yaml.git_access);
    expect(definition.classification).toEqual(yaml.classification);
    expect(definition.chat).toEqual(yaml.chat);
  });
});
