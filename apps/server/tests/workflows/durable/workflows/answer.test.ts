/**
 * The `answer` port (#435 Phase 2) on the in-memory engine: a start note, one
 * research turn on `prompts/answer.md`, and the answer posted by the harness
 * (to the issue, or the Slack thread the run came from, both through
 * `transportFor`); a failed or empty answer posts one short note.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import { definition, FAILURE_NOTE, START_NOTE } from "#workflows/answer.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { ISSUE_LABEL_EFFECT } from "#src/workflows/durable/lib/issue-label.js";

/** The harness label effect, recording each label it was asked for. */
function labelEffect() {
  const labels: unknown[] = [];
  return { labels, services: { effects: { [ISSUE_LABEL_EFFECT]: async ({ args }: { args: unknown }) => (labels.push((args as { label: unknown }).label), { ok: true }) } } };
}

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
    const t = workflowTest(definition, { services: labelEffect().services, vars: issueVars, options: { model: "m/a", variant: "high" }, agents: { answer: ANSWER }, prompts });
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

  it("the harness, not the agent, labels a GitHub issue `question`; a Slack or Jira run gets no label", async () => {
    for (const [vars, want] of [
      [issueVars, ["question"]],
      [slackVars, []],
      [{ ...issueVars, triggerId: "jira:acme.atlassian.net:KAN-4", jira: { key: "KAN-4", url: "https://acme.atlassian.net/browse/KAN-4" } }, []],
    ] as const) {
      const fx = labelEffect();
      const t = workflowTest(definition, { services: fx.services, vars, agents: { answer: ANSWER }, prompts });
      await t.run();
      expect(fx.labels).toEqual(want);
    }
    const failed = labelEffect();
    const t = workflowTest(definition, { services: failed.services, vars: issueVars, agents: { answer: "  " }, prompts });
    await t.run();
    expect(failed.labels).toEqual([]);
  });

  it("asks for a read-only token on every run: the harness posts the answer and the label (#501)", async () => {
    const accessOf = async (vars: WorkflowTestOptions["vars"]) => {
      let access: unknown;
      const t = workflowTest(definition, { services: labelEffect().services,
        vars,
        agents: {
          answer: (call) => {
            access = call.opts.githubAccess;
            return ANSWER;
          },
        },
        prompts,
      });
      await t.run();
      return (access as { profile?: string } | undefined)?.profile;
    };
    expect(await accessOf(issueVars)).toBe("read");
    expect(await accessOf(slackVars)).toBe("read");
    expect(await accessOf({ ...slackVars, triggerId: "jira:acme.atlassian.net:KAN-4", jira: { key: "KAN-4", url: "https://acme.atlassian.net/browse/KAN-4" } })).toBe("read");
  });

  it("names this deployment's handle in the prompt, for the skill's suggested commands", async () => {
    const t = workflowTest(definition, { services: labelEffect().services, vars: { ...issueVars, botMention: "@nearform-lastlight" }, agents: { answer: ANSWER }, prompts });
    await t.run();
    expect(t.calls[0].text).toContain("botMention (this deployment's handle): `@nearform-lastlight`");
  });

  it("a Slack question (no issue) renders the thread delivery and no label step", async () => {
    const t = workflowTest(definition, { services: labelEffect().services, vars: slackVars, agents: { answer: ANSWER }, prompts });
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
      const t = workflowTest(definition, { services: labelEffect().services, vars: issueVars, agents: { answer: agent }, prompts });
      expect((await t.run()).outcome).toEqual({ success: false, summary });
      expect(t.notifications).toEqual([START_NOTE, FAILURE_NOTE]);
    }
  });

  it("parks on a usage limit and does not repeat the start note on resume or replay", async () => {
    const t = workflowTest(definition, { services: labelEffect().services,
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
      const t = workflowTest(definition, { services: labelEffect().services, vars: issueVars, agents, prompts });
      await t.run();
      if (t.state().status === "parked") await t.admit("answer:usage-limit:1");
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });
});
