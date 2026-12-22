/**
 * The `explore` port (#435 Phase 2) on the in-memory engine: read the
 * context, a reply-gated socratic loop whose Q&A renders exactly as the YAML
 * engine's `{{scratch.socratic.qa}}`, then synthesize and publish, every
 * message an edit of the one status checklist.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import { renderTemplate, type TemplateContext } from "lastlight-workflow-engine";
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { JIRA_POST_EFFECT } from "#src/workflows/durable/lib/jira.js";
import { PUBLISH_SPEC_EFFECT } from "#src/workflows/durable/lib/issue-actions.js";
import {
  configLayer,
  definition,
  GATE_MESSAGE,
  JIRA_SPEC_NOT_POSTED,
  JIRA_SPEC_POSTED,
  MAX_ROUNDS,
  options,
  PUBLISH_MESSAGES,
  READ_MESSAGES,
  SPEC_NOT_POSTED,
  SYNTH_MESSAGES,
} from "#workflows/explore.js";

const vars = {
  owner: "acme",
  repo: "widget",
  issueNumber: 12,
  issueTitle: "Add webhooks",
  issueBody: "",
  commentBody: "explore this",
  branch: "lastlight/12-add-webhooks",
  baseBranch: "main",
  issueDir: ".lastlight/issue-12",
  externalizeArtifacts: false,
  taskId: "widget-12-explore-x",
};
const PROMPTS = ["prompts/explore-read.md", "prompts/explore-ask.md", "prompts/explore-synthesize.md", "prompts/explore-publish.md"];
const prompts = Object.fromEntries(PROMPTS.map((p) => [p, readFileSync(new URL(`../../../../workflows/${p}`, import.meta.url), "utf8")]));

const note = (step: string, status: string, message = "") => ({ message, meta: { step, status } });

const BASELINE = "What we know: webhooks are new. {{b}}";
const Q1 = "  I'd extend `EventBus` rather than add a service. Sound right? {{q}}\n";
const Q2 = "Should deliveries retry? I'd say 3 times.";
const READY = "I have enough.\nREADY";
const SPEC = "Spec covers delivery and retries.";
/** The publish turn's output: the spec itself, which the harness posts. */
const SPEC_OUT = "# Webhooks\n\nDeliveries retry 3 times. {{p}}";
const SPEC_URL = "https://github.com/acme/widget/issues/12#issuecomment-5";
/** The publish step's notes: the phase's own, then the harness's link to the posted spec. */
const PUBLISHED_NOTES = [note("publish", "done", "Spec written."), note("publish", "done", `**Spec published:** ${SPEC_URL}`)];
const AT = "2026-12-14T10:00:00.000Z";
const render = (template: string, extra: Record<string, unknown> = {}) =>
  renderTemplate(template, { ...vars, ...extra } as unknown as TemplateContext);
const readStart = note("read_context", "running", render(READ_MESSAGES.onStart!));
const readDone = note("read_context", "done", render(READ_MESSAGES.onSuccess!));
const gateText = (question: string) => `${question.trim()}\n\n---\n\n${render(GATE_MESSAGE).trim()}`;

/** The harness's spec post, recording what it was asked to post. */
const publishCalls: unknown[] = [];
const publishEffect = async ({ args }: { args: unknown }) => (publishCalls.push(args), { ok: true, url: SPEC_URL });
const make = (agents: NonNullable<WorkflowTestOptions["agents"]>, opts: Partial<WorkflowTestOptions> = {}) => {
  publishCalls.length = 0;
  return workflowTest(definition, {
    vars,
    prompts,
    agents: { read_context: BASELINE, synthesize: SPEC, publish: SPEC_OUT, ...agents },
    ...opts,
    services: { ...opts.services, effects: { [PUBLISH_SPEC_EFFECT]: publishEffect as never, ...opts.services?.effects } },
  });
};
const promptOf = (t: ReturnType<typeof make>, step: string) => t.calls.find((c) => c.step === step)!.text;
/** What the YAML engine renders for `{{scratch.socratic.qa}}` (`renderTemplate` → JSON.stringify). */
const qaJson = (qa: Array<{ question: string; answer: string; sender: string; at: string }>) => JSON.stringify(qa);

describe("explore port: run", () => {
  it("READY on round 1: no gate, synthesize and publish, the publish output as the step's note and the ledger's terminal marker", async () => {
    const t = make({ socratic_iter_1: READY }, { options: { model: "m/r", askModel: "m/a", synthModel: "m/s", publishModel: "m/p", askVariant: "high" } });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: "Spec published", terminalPhase: "complete" });
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1", "synthesize", "publish"]);
    expect(t.approvalRequests).toEqual([]);
    const [read, ask, synth, publish] = t.calls;
    for (const c of [read!, ask!, synth!]) expect(c.config).toMatchObject({ unrestrictedEgress: true, webSearch: true });
    expect(publish!.config.unrestrictedEgress).toBeFalsy();
    expect(publish!.config.webSearch).toBeFalsy();
    expect([read, ask, synth, publish].map((c) => c!.config.model)).toEqual(["m/r", "m/a", "m/s", "m/p"]);
    expect(ask!.config.variant).toBe("high");
    expect(read!.text).toContain("explore this");
    // Round 1: the baseline as written, the "first round" placeholder, the round counter.
    expect(ask!.text).toContain(BASELINE);
    expect(ask!.text).toContain("_(no questions answered yet — this is the first round)_");
    expect(ask!.text).toContain(`This is iteration 1 of\n${MAX_ROUNDS}.`);
    // No reply yet: `{{scratch.socratic.qa}}` renders empty, as on the YAML path.
    expect(synth!.text).toContain("## Full Q&A transcript\n\n```\n\n```");
    expect(synth!.text).toContain(BASELINE);
    expect(t.notifyCalls).toEqual([
      readStart,
      readDone,
      note("socratic", "running"),
      note("socratic", "done"),
      note("synthesize", "running", SYNTH_MESSAGES.onStart),
      note("synthesize", "done"),
      note("publish", "running", PUBLISH_MESSAGES.onStart),
      ...PUBLISHED_NOTES,
    ]);
  });

  it("two rounds with a reply between, across a restart: the reply reaches round 2 and synthesize as the YAML's Q&A JSON", async () => {
    const t = make({ socratic_iter_1: Q1, socratic_iter_2: READY });
    expect((await t.run()).status).toBe("parked");
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1"]);
    expect(t.approvalRequests).toHaveLength(1);
    const [gate] = t.approvalRequests;
    expect(gate).toMatchObject({ gate: "socratic_iter_1", kind: "reply", step: "socratic", summary: `Loop socratic iteration 1/${MAX_ROUNDS} complete.` });
    // The round's question (literal `{{q}}`), then the gate message.
    expect(gate!.message!("approval-1")).toBe(gateText(Q1));
    await t.restart();
    expect(t.state().status).toBe("parked");
    expect(t.calls).toHaveLength(2);

    await t.reply("socratic_iter_1", "Yes, extend it. {{a}}", { by: "alice", at: AT });
    const r = t.state();
    expect(r.outcome).toEqual({ success: true, summary: "Spec published", terminalPhase: "complete" });
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1", "socratic_iter_2", "synthesize", "publish"]);
    const qa = qaJson([{ question: Q1, answer: "Yes, extend it. {{a}}", sender: "alice", at: AT }]);
    const round2 = promptOf(t, "socratic_iter_2");
    expect(round2).toContain(`## Q&A accumulated so far in this thread\n\n\n\`\`\`\n${qa}\n\`\`\`\n`);
    expect(round2).not.toContain("no questions answered yet");
    expect(round2).toContain("This is iteration 2 of");
    expect(round2).toContain(BASELINE);
    expect(promptOf(t, "synthesize")).toContain(`## Full Q&A transcript\n\n\`\`\`\n${qa}\n\`\`\``);
    expect(t.notifyCalls).toEqual([
      readStart,
      readDone,
      note("socratic", "running"),
      // The gate held the step `awaiting` (the app's job); answered, it runs again.
      note("socratic", "running"),
      note("socratic", "done"),
      note("synthesize", "running", SYNTH_MESSAGES.onStart),
      note("synthesize", "done"),
      note("publish", "running", PUBLISH_MESSAGES.onStart),
      ...PUBLISHED_NOTES,
    ]);
  });

  it("runs out of rounds: gates after the last round too, marks socratic failed, then synthesizes from all eight answers", async () => {
    const t = make({ "socratic_iter_*": Q2 });
    await t.run();
    for (let i = 1; i <= MAX_ROUNDS; i++) {
      expect(t.state().status).toBe("parked");
      await t.reply(`socratic_iter_${i}`, `answer ${i}`, { by: "bob", at: AT });
    }
    expect(t.state().outcome).toEqual({ success: true, summary: "Spec published", terminalPhase: "complete" });
    expect(t.approvalRequests.map((a) => a.gate)).toEqual(Array.from({ length: MAX_ROUNDS }, (_, i) => `socratic_iter_${i + 1}`));
    expect(t.calls.filter((c) => c.step.startsWith("socratic_iter_"))).toHaveLength(MAX_ROUNDS);
    const qa = qaJson(Array.from({ length: MAX_ROUNDS }, (_, i) => ({ question: Q2, answer: `answer ${i + 1}`, sender: "bob", at: AT })));
    expect(promptOf(t, "synthesize")).toContain(qa);
    expect(t.notifyCalls).toContainEqual(note("socratic", "failed"));
    expect(t.notifyCalls.slice(-2)).toEqual(PUBLISHED_NOTES);
  });

  it("a soft round is retried once; still soft, the loop completes and the run goes on", async () => {
    const soft = { success: false, output: "", stopReason: "unknown" as const };
    const t = make({ socratic_iter_1: soft, socratic_iter_1_retry: soft });
    expect((await t.run()).outcome).toMatchObject({ success: true });
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1", "socratic_iter_1_retry", "synthesize", "publish"]);
    expect(t.notifyCalls).toContainEqual(note("socratic", "done"));
  });

  it("a soft round whose retry answers READY continues normally", async () => {
    const t = make({ socratic_iter_1: { success: false, output: "", stopReason: "error_truncated" }, socratic_iter_1_retry: READY });
    expect((await t.run()).outcome).toMatchObject({ success: true });
    expect(t.calls.map((c) => c.step)).toContain("socratic_iter_1_retry");
  });

  it("a hard round failure fails socratic, skips synthesize and publish, and fails the run", async () => {
    const t = make({ socratic_iter_1: { success: false, output: "", error: "sandbox died", stopReason: "error_fatal" } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "sandbox died" });
    expect(t.calls.map((c) => c.step)).toEqual(["read_context", "socratic_iter_1"]);
    expect(t.notifyCalls.slice(2)).toEqual([
      note("socratic", "running"),
      note("socratic", "failed"),
      note("synthesize", "skipped"),
      note("publish", "skipped"),
    ]);
  });

  it("a rejected (timed-out) reply gate fails the run", async () => {
    const t = make({ socratic_iter_1: Q1 });
    await t.run();
    await t.reject("socratic_iter_1", "approval timed out after 72h");
    expect(t.state().outcome).toEqual({ success: false, summary: "approval timed out after 72h" });
    expect(t.notifyCalls.slice(-3)).toEqual([note("socratic", "failed"), note("synthesize", "skipped"), note("publish", "skipped")]);
  });

  it("a failed read_context: a bare failed mark, every later step skipped", async () => {
    const t = make({ read_context: { success: false, output: "", error: "clone failed" } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "clone failed" });
    expect(t.notifyCalls).toEqual([
      readStart,
      note("read_context", "failed"),
      note("socratic", "skipped"),
      note("synthesize", "skipped"),
      note("publish", "skipped"),
    ]);
  });

  it("a failed synthesize skips publish; a failed publish posts its on_failure", async () => {
    const s = make({ socratic_iter_1: READY, synthesize: { success: false, output: "", error: "x" } });
    expect((await s.run()).outcome).toEqual({ success: false, summary: "x" });
    expect(s.notifyCalls.slice(-2)).toEqual([note("synthesize", "failed"), note("publish", "skipped")]);

    const p = make({ socratic_iter_1: READY, publish: { success: false, output: "", error: "403" } });
    expect((await p.run()).outcome).toEqual({ success: false, summary: "403" });
    expect(p.notifyCalls.slice(-2)).toEqual([note("publish", "running", PUBLISH_MESSAGES.onStart), note("publish", "failed", PUBLISH_MESSAGES.onFailure)]);
  });

  it("every turn runs with a read-only token, and the harness posts the spec on the run's issue", async () => {
    const access: Record<string, unknown> = {};
    const rec = (step: string, out: string) => (call: { opts: { githubAccess?: { profile?: string } } }) => ((access[step] = call.opts.githubAccess?.profile), out);
    const t = make({
      read_context: rec("read_context", BASELINE),
      socratic_iter_1: rec("socratic_iter_1", Q1),
      socratic_iter_2: rec("socratic_iter_2", READY),
      synthesize: rec("synthesize", SPEC),
      publish: rec("publish", "Opened https://github.com/acme/widget/pull/31 for #31"),
    });
    await t.run();
    await t.reply("socratic_iter_1", "yes");
    expect(access).toEqual({ read_context: "read", socratic_iter_1: "read", socratic_iter_2: "read", synthesize: "read", publish: "read" });
    // The agent's output is posted as the spec, never read as a PR link.
    expect(t.state().outcome).toEqual({ success: true, summary: "Spec published", terminalPhase: "complete" });
    expect(publishCalls).toEqual([{ markdown: "Opened https://github.com/acme/widget/pull/31 for #31" }]);
  });

  it("fails at publish, saying so, when the harness can't post the spec", async () => {
    const t = make({ socratic_iter_1: READY }, { services: { effects: { [PUBLISH_SPEC_EFFECT]: (async () => ({ ok: false, error: "403" })) as never } } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "Couldn't post the spec: 403" });
    expect(t.notifyCalls.at(-1)).toEqual(note("publish", "failed", SPEC_NOT_POSTED));
  });

  it("parks on a usage limit with no failure note, resumes, and a replay re-posts nothing", async () => {
    const t = make({
      socratic_iter_1: READY,
      read_context: { success: false, output: "", stopReason: "usage_limit" },
      "read_context:resume:1": BASELINE,
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.notifyCalls).toEqual([readStart]);
    await t.admit("read_context:usage-limit:1");
    await t.restart();
    expect(t.state().status).toBe("completed");
    const posted = t.notifyCalls.length;
    const calls = t.calls.length;
    await t.restart();
    expect(t.notifyCalls).toHaveLength(posted);
    expect(t.calls).toHaveLength(calls);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(readFileSync(new URL("../../../../workflow-graphs/explore@1.json", import.meta.url), "utf8")) as GraphDocument;
    const soft = { success: false, output: "", stopReason: "unknown" as const };
    const fail = { success: false, output: "", error: "x" };
    const scenarios: Array<{ agents: NonNullable<WorkflowTestOptions["agents"]>; replies?: number; reject?: boolean }> = [
      { agents: { socratic_iter_1: READY } },
      { agents: { socratic_iter_1: Q1, socratic_iter_2: READY }, replies: 1 },
      { agents: { socratic_iter_1: soft, socratic_iter_1_retry: soft } },
      { agents: { socratic_iter_1: Q1 }, reject: true },
      { agents: { read_context: fail } },
      { agents: { socratic_iter_1: fail } },
      { agents: { socratic_iter_1: READY, synthesize: fail } },
      { agents: { socratic_iter_1: READY, publish: fail } },
      { agents: { socratic_iter_1: READY, publish: "PR #4" } },
    ];
    for (const s of scenarios) {
      const t = make(s.agents);
      await t.run();
      for (let i = 1; i <= (s.replies ?? 0); i++) await t.reply(`socratic_iter_${i}`, "ok");
      if (s.reject) await t.reject("socratic_iter_1");
      expect(t.state().status).not.toBe("parked");
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });
});

describe("explore port: config and parity", () => {
  it("defaults every option", () => {
    expect(options.parse({})).toEqual({
      model: "",
      variant: "",
      askModel: "",
      askVariant: "",
      synthModel: "",
      synthVariant: "",
      publishModel: "",
      publishVariant: "",
      defaultRepo: "",
    });
  });

  it("explore.defaultRepo is frozen into the options and is where the harness opens a Slack run's spec issue", async () => {
    const cfg = { models: { default: "" }, variants: {} };
    expect(configLayer({ ...cfg, exploreDefaultRepo: "acme/ideas" }).defaultRepo).toBe("acme/ideas");
    expect(configLayer(cfg).defaultRepo).toBe("");
    const slack = { ...vars, issueNumber: 0, issueTitle: "", triggerId: "slack:T:C:1" };
    const t = make({ socratic_iter_1: READY }, { vars: slack, options: { defaultRepo: "acme/ideas" } });
    await t.run();
    expect(publishCalls).toEqual([{ markdown: SPEC_OUT, newIssueRepo: "acme/ideas" }]);
    const template = prompts["prompts/explore-publish.md"]!;
    expect(promptOf(t, "publish")).toBe(renderTemplate(template, { ...slack, baseline: BASELINE, spec: SPEC } as unknown as TemplateContext));
    // Unset, the run's own repo is the destination.
    const unset = make({ socratic_iter_1: READY }, { vars: slack });
    await unset.run();
    expect(publishCalls).toEqual([{ markdown: SPEC_OUT, newIssueRepo: "acme/widget" }]);
  });

});

describe("explore port: a run started from a Jira ticket (#501, 2b)", () => {
  const jiraVars = { ...vars, issueNumber: 0, triggerId: "jira:acme.atlassian.net:KAN-7", issueDir: ".lastlight/jira-kan-7" };
  const FULL_SPEC = "# Webhooks spec\n\nDeliveries retry 3 times; see #123 for the old design.";
  const URL = "https://acme.atlassian.net/browse/KAN-7?focusedCommentId=10200";
  const jiraRun = (post: unknown) => {
    const effect = vi.fn(async () => post);
    const t = make(
      { socratic_iter_1: READY, publish: FULL_SPEC },
      { vars: jiraVars, services: { effects: { [JIRA_POST_EFFECT]: effect as never } } },
    );
    return { t, effect };
  };

  it("posts the spec top-level on the ticket, then a closing note in the thread linking to it; never a fake PR link", async () => {
    const { t, effect } = jiraRun({ ok: true, commentId: "10200", url: URL });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: "Spec published", terminalPhase: "complete" });
    expect(publishCalls).toEqual([]);
    expect(effect).toHaveBeenCalledTimes(1);
    expect((effect.mock.calls[0] as unknown as [{ args: unknown }])[0].args).toEqual({ markdown: FULL_SPEC });
    expect(t.notifyCalls.slice(-2)).toEqual([
      note("publish", "done", `Spec posted on the ticket: [the spec](${URL})`),
      { message: render(JIRA_SPEC_POSTED, { url: URL }), meta: undefined },
    ]);
  });

  it("fails at publish, saying so in the thread, when the spec can't be posted", async () => {
    const { t } = jiraRun({ ok: false, error: "Jira 500" });
    const r = await t.run();
    expect(r.outcome).toMatchObject({ success: false });
    expect(t.notifyCalls.at(-1)).toEqual(note("publish", "failed", JIRA_SPEC_NOT_POSTED));
  });
});
