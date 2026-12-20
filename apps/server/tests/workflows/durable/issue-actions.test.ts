/**
 * The harness's GitHub writes for a read-only turn (`lib/issue-actions.ts`):
 * the `issue-actions` block a turn ends on, applied to the run's own issue
 * only, and an exploration's spec posted once.
 */
import { describe, expect, it } from "vitest";
import type { Json } from "lastlight-workflow-engine/durable";
import {
  agentLabelPolicy,
  ISSUE_ACTIONS_EFFECT,
  PUBLISH_SPEC_EFFECT,
  issueActionEffects,
  issueActionsArgs,
  parseIssueActions,
  specTitle,
} from "#src/workflows/durable/lib/issue-actions.js";

const noopLog = { debug() {}, info() {}, warn() {}, error() {} } as never;

describe("parseIssueActions", () => {
  it("reads the last block, strips it from the text, and drops what is not an action", () => {
    const out = [
      "Thanks for the report.",
      "```issue-actions",
      "add-label: old",
      "```",
      "More text.",
      "```issue-actions",
      "add-label: bug",
      "add-label: bug",
      "add-label: ../../etc",
      "remove-label: needs-triage",
      "comment: not a directive",
      "close: duplicate",
      "```",
    ].join("\n");
    const { text, actions } = parseIssueActions(out);
    expect(actions).toEqual({ addLabels: ["bug"], removeLabels: ["needs-triage"], state: { state: "closed", reason: "not_planned" } });
    expect(text).toContain("Thanks for the report.");
    expect(text).toContain("More text.");
    expect(text).not.toContain("remove-label");
  });

  it("no block: the text as written, nothing to do", () => {
    expect(parseIssueActions("  hello \n")).toEqual({ text: "hello", actions: { addLabels: [], removeLabels: [] } });
  });
});

function fakeGitHub(prior: { comments?: Array<{ user: string; body: string; createdAt: string; id: number }>; issues?: Array<{ number: number; title: string; url: string; createdAt: string }> } = {}) {
  const calls: unknown[][] = [];
  const rec = (name: string) => async (...a: unknown[]) => {
    calls.push([name, ...a]);
    if (name === "postComment") return 77;
    if (name === "createIssue") return { number: 5, url: "https://github.com/acme/ideas/issues/5" };
    if (name === "listIssueComments") return prior.comments ?? [];
    if (name === "listIssuesCreatedSince") return prior.issues ?? [];
    return undefined;
  };
  const github = {
    addLabels: rec("addLabels"),
    removeLabel: rec("removeLabel"),
    ensureLabel: rec("ensureLabel"),
    setIssueState: rec("setIssueState"),
    postComment: rec("postComment"),
    listIssueComments: rec("listIssueComments"),
    createIssue: rec("createIssue"),
    listIssuesCreatedSince: rec("listIssuesCreatedSince"),
  };
  return { calls, github: github as never };
}

const START = "2026-12-19T10:00:00.000Z";
const CONTROL = {
  stageEnter: ["ready-for-agent", "agent-deploy"],
  stageExit: ["ready-for-human", "agent-blocked"],
  other: ["agent-building", "lastlight-ignore", "review-please", "security-scan", "security"],
};
const effects = (
  github: never,
  managed = (r: string) => r === "acme/widgets" || r === "acme/ideas",
  labelPolicy = agentLabelPolicy("issue-comment", CONTROL),
) =>
  issueActionEffects({ github, log: noopLog, botLogin: "last-light[bot]", runStartedAt: async () => START, isManagedRepo: managed, labelPolicy });
const run = (effect: (typeof effects extends (...a: never[]) => infer R ? R : never)[string], vars: Record<string, Json>, args: Json) =>
  effect({ runId: "r1", input: { vars } as never, step: "apply", args, signal: new AbortController().signal });

const VARS = { owner: "acme", repo: "widgets", issueNumber: 7 };

describe("ISSUE_ACTIONS_EFFECT", () => {
  it("applies labels, the comment and the close to the run's own issue, in that order", async () => {
    const fx = fakeGitHub();
    const actions = parseIssueActions("```issue-actions\nadd-label: duplicate\nremove-label: needs-triage\nclose: not_planned\n```").actions;
    const result = await run(effects(fx.github)[ISSUE_ACTIONS_EFFECT]!, VARS, issueActionsArgs(actions, "Duplicate of #3."));
    expect(result).toMatchObject({ ok: true });
    expect(fx.calls.map((c) => c[0])).toEqual(["ensureLabel", "addLabels", "removeLabel", "listIssueComments", "postComment", "setIssueState"]);
    for (const c of fx.calls.filter((c) => c[0] !== "ensureLabel")) expect(c.slice(1, 4)).toEqual(["acme", "widgets", 7]);
    expect(fx.calls.at(-1)).toEqual(["setIssueState", "acme", "widgets", 7, "closed", "not_planned"]);
  });

  it("acts on nothing but the run's issue: arguments naming another target are not read", async () => {
    const fx = fakeGitHub();
    await run(effects(fx.github)[ISSUE_ACTIONS_EFFECT]!, VARS, { addLabels: ["bug"], owner: "evil", repo: "x", issueNumber: 1 } as Json);
    expect(fx.calls.find((c) => c[0] === "addLabels")).toEqual(["addLabels", "acme", "widgets", 7, ["bug"]]);
  });

  it("refuses an unmanaged repo or a run with no issue, writing nothing", async () => {
    for (const vars of [{ ...VARS, owner: "other" }, { ...VARS, issueNumber: 0 }]) {
      const fx = fakeGitHub();
      expect(await run(effects(fx.github)[ISSUE_ACTIONS_EFFECT]!, vars, { addLabels: ["bug"] })).toMatchObject({ ok: false });
      expect(fx.calls).toEqual([]);
    }
  });

  it("never adds or removes a label the harness reads (stage entry, running, hold, review request) for a turn", async () => {
    const fx = fakeGitHub();
    const args = { addLabels: ["bug", "ready-for-agent", "agent-deploy", "Lastlight-Ignore"], removeLabels: ["needs-triage", "lastlight-ignore", "agent-building", "review-please"] } as Json;
    const result = await run(effects(fx.github)[ISSUE_ACTIONS_EFFECT]!, VARS, args);
    expect(result).toMatchObject({ ok: true, refused: ["+ready-for-agent", "+agent-deploy", "+Lastlight-Ignore", "-lastlight-ignore", "-agent-building", "-review-please"] });
    expect(fx.calls.filter((c) => c[0] === "addLabels")).toEqual([["addLabels", "acme", "widgets", 7, ["bug"]]]);
    expect(fx.calls.filter((c) => c[0] === "removeLabel")).toEqual([["removeLabel", "acme", "widgets", 7, "needs-triage"]]);
  });

  it("never adds or removes a stage's outcome label or a security-scan marker for a turn", async () => {
    const fx = fakeGitHub();
    const args = { addLabels: ["bug", "agent-blocked", "Security-Scan", "ready-for-human"], removeLabels: ["security", "agent-blocked"] } as Json;
    const result = await run(effects(fx.github)[ISSUE_ACTIONS_EFFECT]!, VARS, args);
    expect(result).toMatchObject({ ok: true, refused: ["+agent-blocked", "+Security-Scan", "+ready-for-human", "-security", "-agent-blocked"] });
    expect(fx.calls.filter((c) => c[0] === "addLabels")).toEqual([["addLabels", "acme", "widgets", 7, ["bug"]]]);
    expect(fx.calls.filter((c) => c[0] === "removeLabel")).toEqual([]);
  });

  it("lets issue-triage move an issue into or out of a stage only through a canonical triage label", async () => {
    const fx = fakeGitHub();
    const triage = effects(fx.github, undefined, agentLabelPolicy("issue-triage", CONTROL));
    const result = await run(
      triage[ISSUE_ACTIONS_EFFECT]!,
      VARS,
      { addLabels: ["ready-for-agent", "agent-deploy", "ready-for-human", "agent-blocked", "security-scan"], removeLabels: ["lastlight-ignore"] } as Json,
    );
    expect(result).toMatchObject({ ok: true, refused: ["+agent-deploy", "+agent-blocked", "+security-scan", "-lastlight-ignore"] });
    expect(fx.calls.filter((c) => c[0] === "addLabels")).toEqual([["addLabels", "acme", "widgets", 7, ["ready-for-agent", "ready-for-human"]]]);
  });

  it("does not post a comment the bot already posted since the run started (a retried effect)", async () => {
    const fx = fakeGitHub({ comments: [{ user: "last-light[bot]", body: "Same text", createdAt: START, id: 3 }] });
    await run(effects(fx.github)[ISSUE_ACTIONS_EFFECT]!, VARS, issueActionsArgs({ addLabels: [], removeLabels: [] }, "Same text"));
    expect(fx.calls.map((c) => c[0])).toEqual(["listIssueComments"]);
  });
});

describe("PUBLISH_SPEC_EFFECT", () => {
  it("opens a Slack run's spec issue only in a managed repo, once", async () => {
    const fx = fakeGitHub();
    const spec = "# Webhooks\n\nbody";
    expect(await run(effects(fx.github)[PUBLISH_SPEC_EFFECT]!, VARS, { markdown: spec, newIssueRepo: "acme/ideas" })).toEqual({
      ok: true,
      url: "https://github.com/acme/ideas/issues/5",
    });
    expect(fx.calls.find((c) => c[0] === "createIssue")).toEqual(["createIssue", "acme", "ideas", "Webhooks", spec]);

    const refused = fakeGitHub();
    expect(await run(effects(refused.github)[PUBLISH_SPEC_EFFECT]!, VARS, { markdown: spec, newIssueRepo: "someone/else" })).toMatchObject({ ok: false });
    expect(refused.calls).toEqual([]);

    const again = fakeGitHub({ issues: [{ number: 5, title: "Webhooks", url: "https://github.com/acme/ideas/issues/5", createdAt: START }] });
    await run(effects(again.github)[PUBLISH_SPEC_EFFECT]!, VARS, { markdown: spec, newIssueRepo: "acme/ideas" });
    expect(again.calls.map((c) => c[0])).toEqual(["listIssuesCreatedSince"]);
  });

  it("comments on the run's issue otherwise", async () => {
    const fx = fakeGitHub();
    expect(await run(effects(fx.github)[PUBLISH_SPEC_EFFECT]!, VARS, { markdown: "spec" })).toEqual({
      ok: true,
      url: "https://github.com/acme/widgets/issues/7#issuecomment-77",
    });
  });

  it("titles a spec from its first heading", () => {
    expect(specTitle("intro\n## The Plan\n# Later")).toBe("The Plan");
    expect(specTitle("no heading")).toBe("Spec");
  });
});

describe("harnessControlLabels", () => {
  it("names every stage's entry, running and outcome labels, the hold label, the review-request label and the security-scan markers", async () => {
    const { setRuntimeConfig, resetRuntimeConfigForTests } = await import("#src/config/config.js");
    const { harnessControlLabels } = await import("#src/workflows/durable/lib/control-labels.js");
    try {
      setRuntimeConfig({
        autonomy: {
          repos: [],
          stages: {
            build: { enter: "ready-for-agent", running: "agent-building", on_success: "ready-for-human", on_failure: "agent-blocked" },
            deploy: { enter: "agent-deploy", running: "agent-deploying", on_success: "deployed", on_failure: "deploy-failed" },
          },
        },
        holdLabel: "hands-off",
        review: { requestLabel: "review-please" },
      } as never);
      expect(harnessControlLabels()).toEqual({
        stageEnter: ["ready-for-agent", "agent-deploy"],
        stageExit: ["ready-for-human", "agent-blocked", "deployed", "deploy-failed"],
        other: ["agent-building", "agent-deploying", "hands-off", "review-please", "security-scan", "security"],
      });
    } finally {
      resetRuntimeConfigForTests();
    }
  });
});
