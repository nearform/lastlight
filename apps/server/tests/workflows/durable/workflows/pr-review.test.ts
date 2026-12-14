/**
 * The `pr-review` port with `review.analysis` off (#435 Phase 2, slice 13a):
 * triage (a re-review only) → the fourteen analysis phases skipped → review
 * → post-review as plan → publish → ledger, the three effects stubbed here
 * (core's wiring onto `handlers/post-review.ts` is covered by the e2e twin).
 * Publish idempotency against a crash that landed the POST is driven through
 * the real `publishReviewPost`, over a fake GitHub that remembers its reviews.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import type { AppEffect, Json } from "lastlight-workflow-engine/durable";
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import { getWorkflow } from "#src/workflows/loader.js";
import {
  ANALYSIS_NOT_PORTED,
  configLayer,
  definition,
  dispatchRefusal,
  REVIEW_COMMAND_POLICY,
} from "#src/workflows/durable/workflows/pr-review.js";
import { durableDispatchRefusal } from "#src/workflows/durable/workflows/index.js";
import { REVIEW_LEDGER_EFFECT, REVIEW_PLAN_EFFECT, REVIEW_PUBLISH_EFFECT } from "#src/workflows/durable/lib/review-effects.js";
import { publishReviewPost, type ReviewPostPlan } from "#src/workflows/handlers/post-review.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import { defaultReviewConfig } from "#src/config/config.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";
import { expectYamlParity } from "../support/yaml-parity.js";

const vars = {
  owner: "acme",
  repo: "widget",
  prNumber: 3,
  issueNumber: 3,
  taskId: "widget-3-pr-review",
  headSha: "abc1234def",
  baseBranch: "main",
  reviewIsRereview: "false",
  priorReviewSha: "0ld5ha",
  priorReviewState: "COMMENTED",
  explicitRequest: false,
};
const rereview = { ...vars, reviewIsRereview: "true" };
const prompts = Object.fromEntries(
  ["prompts/review.md", "prompts/review-triage.md"].map((p) => [
    p,
    readFileSync(new URL(`../../../../workflows/${p}`, import.meta.url), "utf8"),
  ]),
);
const triageOn = { triage: { enabled: true, timeoutSeconds: 300 } };

/** The pipeline's phases before `review`; `reconcile` follows it. */
const ANALYSIS = [
  "prepare", "facts", "seed", "units", "survey-units", "units-ingest", "site-plan",
  "site-review", "merge", "select", "site-finalize", "probe-plan", "falsify",
];

const POST_PLAN: ReviewPostPlan = {
  action: "post",
  owner: "acme",
  repo: "widget",
  prNumber: 3,
  headSha: "abc1234def",
  atDispatch: null,
  explicitRequest: false,
  review: { body: "Looks good.", event: "APPROVE", comments: [] },
  bodyOnly: { body: "Looks good.", event: "APPROVE" },
  summary: "Posted APPROVE review on PR #3 (0 inline comments)",
  bodyOnlySummary: "Posted APPROVE review on PR #3 (body only)",
  ledger: null,
  hostRepoDir: "/ws/widget",
};

/** The three effects, recording their args; `publish` posts unless told otherwise. */
function effects(over: Partial<Record<string, AppEffect>> = {}) {
  const seen: Array<{ effect: string; step: string; args: Json }> = [];
  const wrap = (name: string, fn: AppEffect): AppEffect => async (req) => {
    seen.push({ effect: name, step: req.step, args: req.args });
    return fn(req);
  };
  const fx: Record<string, AppEffect> = {
    [REVIEW_PLAN_EFFECT]: wrap(REVIEW_PLAN_EFFECT, over[REVIEW_PLAN_EFFECT] ?? (async () => POST_PLAN as unknown as Json)),
    [REVIEW_PUBLISH_EFFECT]: wrap(
      REVIEW_PUBLISH_EFFECT,
      over[REVIEW_PUBLISH_EFFECT] ?? (async () => ({ success: true, summary: POST_PLAN.summary, posted: "inline" })),
    ),
    [REVIEW_LEDGER_EFFECT]: wrap(REVIEW_LEDGER_EFFECT, over[REVIEW_LEDGER_EFFECT] ?? (async () => null)),
  };
  return { fx, seen };
}

function make(opts: WorkflowTestOptions & { fx?: Record<string, AppEffect> } = {}) {
  const { fx, ...rest } = opts;
  return workflowTest(definition, {
    vars,
    prompts,
    agents: { review: "Wrote findings.json" },
    ...rest,
    services: { effects: fx ?? effects().fx, ...rest.services },
  });
}

/** The phase-history notes (status + ledger) in order, skips included. */
const ledger = (t: ReturnType<typeof make>) =>
  t.notifyCalls.map((c) => `${c.meta?.step}:${c.meta?.status}${c.meta?.ledger ? `:${c.meta.ledger}` : ""}`);

describe("pr-review port: run (analysis off)", () => {
  it("a first review: triage and the pipeline skipped, review, then plan → publish → ledger", async () => {
    const { fx, seen } = effects();
    let access: unknown;
    const t = make({
      fx,
      options: { reviewModel: "m/review", reviewVariant: "high", trigger: "after-checks", generatedPaths: ["dist/**"] },
      agents: {
        review: (call) => {
          access = call.opts.githubAccess;
          return "Wrote findings.json";
        },
      },
    });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: POST_PLAN.summary });
    expect(access).toEqual({ owner: "acme", repo: "widget", profile: "review-write" });
    expect(t.calls.map((c) => c.step)).toEqual(["review"]);
    const [call] = t.calls;
    expect(call.config).toMatchObject({
      model: "m/review",
      variant: "high",
      skillPaths: ["/skills/pr-review", "/skills/code-review"],
      commandPolicy: REVIEW_COMMAND_POLICY,
    });
    // The dispatch-time seed (`baseline`) renders, the light arm does not.
    expect(call.text).toContain("Use the **pr-review** skill");
    expect(call.text).not.toContain("A triage pass has judged");
    expect(ledger(t)).toEqual([
      "triage:skipped",
      ...ANALYSIS.map((k) => `${k}:skipped`),
      "review:done:phase",
      "reconcile:skipped",
      "post-review:done:phase",
    ]);
    expect(seen.map((s) => [s.effect, s.step])).toEqual([
      [REVIEW_PLAN_EFFECT, "post-review:plan"],
      [REVIEW_PUBLISH_EFFECT, "post-review:publish"],
      [REVIEW_LEDGER_EFFECT, "post-review:ledger"],
    ]);
    // The policy the plan reads is the frozen one, not live config.
    expect(seen[0].args).toEqual({
      policy: { analysisEnabled: false, trigger: "after-checks", generatedPaths: ["dist/**"] },
      summaryModel: "",
    });
    expect(seen[1].args).toEqual(POST_PLAN);
    expect(seen[2].args).toEqual({ ledger: null, hostRepoDir: "/ws/widget" });
  });

  it("a re-review: triage runs on its model and timeout, and `light` renders the single-pass arm", async () => {
    let timeout: unknown;
    const t = make({
      vars: rereview,
      options: { ...triageOn, triageModel: "m/triage" },
      agents: {
        triage: (call) => {
          timeout = call.opts.timeoutSeconds;
          return "Small push.\nREVIEW_DEPTH: light";
        },
        review: "ok",
      },
    });
    expect((await t.run()).outcome?.success).toBe(true);
    expect(t.calls.map((c) => c.step)).toEqual(["triage", "review"]);
    expect(t.calls[0].config).toMatchObject({ model: "m/triage" });
    expect(timeout).toBe(300);
    expect(t.calls[1].text).toContain("A triage pass has judged");
    expect(t.calls[1].text).toContain("`0ld5ha`");
    expect(t.calls[1].text).not.toContain("Use the **pr-review** skill");
    expect(ledger(t).slice(0, 2)).toEqual(["triage:done:phase", "prepare:skipped"]);
  });

  it("`full` or no marker leaves the full review", async () => {
    for (const out of ["REVIEW_DEPTH: full", "I could not decide."]) {
      const t = make({ vars: rereview, options: triageOn, agents: { triage: out, review: "ok" } });
      expect((await t.run()).outcome?.success).toBe(true);
      expect(t.calls[1].text).toContain("Use the **pr-review** skill");
    }
  });

  it("triage off, or a first review, skips it", async () => {
    for (const [v, o] of [[rereview, {}], [vars, triageOn]] as const) {
      const t = make({ vars: v, options: o });
      await t.run();
      expect(t.calls.map((c) => c.step)).toEqual(["review"]);
      expect(ledger(t)[0]).toBe("triage:skipped");
    }
  });

  it("a failed triage still reviews and posts, then fails the run (the YAML all_done chain, then anyFailed)", async () => {
    const { fx, seen } = effects();
    const t = make({ fx, vars: rereview, options: triageOn, agents: { triage: { success: false, output: "", error: "provider 500" }, review: "ok" } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "provider 500" });
    expect(seen.map((s) => s.effect)).toEqual([REVIEW_PLAN_EFFECT, REVIEW_PUBLISH_EFFECT, REVIEW_LEDGER_EFFECT]);
    // No phase entry for the failed triage (the YAML writes none either).
    expect(ledger(t)[0]).toBe("prepare:skipped");
    expect(t.calls[1].text).toContain("Use the **pr-review** skill");
  });

  it("a failed review posts nothing (post-review's none_failed)", async () => {
    const { fx, seen } = effects();
    const t = make({ fx, agents: { review: { success: false, output: "", error: "turn died" } } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: "turn died" });
    expect(seen).toEqual([]);
    expect(ledger(t).slice(-2)).toEqual(["reconcile:skipped", "post-review:skipped"]);
  });

  it("a plan that decides not to post (skip, repeat) records the ledger without publishing", async () => {
    const { fx, seen } = effects({
      [REVIEW_PLAN_EFFECT]: async () => ({ action: "done", summary: "skipped: nothing to review" }),
    });
    const t = make({ fx });
    expect((await t.run()).outcome).toEqual({ success: true, summary: "skipped: nothing to review" });
    expect(seen.map((s) => s.effect)).toEqual([REVIEW_PLAN_EFFECT, REVIEW_LEDGER_EFFECT]);
    expect(ledger(t).slice(-1)).toEqual(["post-review:done:phase"]);
  });

  it("a failed plan or a rejected publish fails post-review and the run", async () => {
    for (const over of [
      { [REVIEW_PLAN_EFFECT]: async () => ({ action: "fail", error: "post-review: could not read findings" }) },
      { [REVIEW_PUBLISH_EFFECT]: async () => ({ success: false, error: "post-review: GitHub rejected the review" }) },
    ] as Array<Partial<Record<string, AppEffect>>>) {
      const { fx, seen } = effects(over);
      const t = make({ fx });
      const r = await t.run();
      expect(r.outcome?.success).toBe(false);
      expect(r.outcome?.summary).toMatch(/^post-review: /);
      expect(seen.map((s) => s.effect)).not.toContain(REVIEW_LEDGER_EFFECT);
      expect(ledger(t).slice(-1)).toEqual(["post-review:failed:phase"]);
    }
  });

  it("publish is idempotent: a crash after GitHub accepted the review, before the step recorded, posts once", async () => {
    // A fake GitHub that remembers what it accepted.
    const posted: Array<{ event: string; commitId?: string }> = [];
    const github = {
      getBotReviewHistory: async () => ({
        atHead: posted.length ? { state: "APPROVED", submittedAt: "2026-12-14T00:00:00Z", id: 1 } : null,
      }),
      createPullRequestReview: async (_o: string, _r: string, _n: number, review: { event: string; commitId?: string }) => {
        posted.push({ event: review.event, commitId: review.commitId });
      },
    } as unknown as GitHubClient;
    let attempt = 0;
    const { fx } = effects({
      [REVIEW_PUBLISH_EFFECT]: async ({ args }) => {
        const result = await publishReviewPost(args as unknown as ReviewPostPlan, github);
        // The process dies after GitHub accepted the review, before the step's
        // result is recorded: the engine retries the step.
        if (++attempt === 1) throw new Error("process died");
        return result as unknown as Json;
      },
    });
    const t = make({ fx });
    const r = await t.run();
    expect(posted).toEqual([{ event: "APPROVE", commitId: "abc1234def" }]);
    expect(r.outcome?.success).toBe(true);
    expect(r.outcome?.summary).toMatch(/^already-posted: .* — abc1234$/);
    // And a replay of the finished run re-executes nothing.
    await t.restart();
    expect(posted).toHaveLength(1);
  });

  it("a crash after the publish step recorded replays it, never re-posting", async () => {
    let posts = 0;
    const { fx } = effects({
      [REVIEW_PUBLISH_EFFECT]: async () => {
        posts++;
        return { success: true, summary: POST_PLAN.summary, posted: "inline" };
      },
    });
    const t = make({ fx, crashAfter: "post-review:publish" });
    await t.run();
    const r = await t.restart();
    expect(r.outcome).toEqual({ success: true, summary: POST_PLAN.summary });
    expect(posts).toBe(1);
  });

  it("parks on a usage limit, resumes, and replays without re-running", async () => {
    const t = make({
      agents: { review: { success: false, output: "", stopReason: "usage_limit" }, "review:resume:1": "ok" },
    });
    expect((await t.run()).status).toBe("parked");
    expect(ledger(t).filter((l) => l.startsWith("review") || l.startsWith("post-review"))).toEqual([]);
    expect((await t.admit("review:usage-limit:1")).outcome?.success).toBe(true);
    await t.restart();
    expect(t.calls).toHaveLength(2);
  });

  it("refuses review.analysis on: at dispatch, and in the run as a backstop", async () => {
    const review = defaultReviewConfig();
    const on = { ...review, analysis: { ...review.analysis, enabled: true } };
    expect(dispatchRefusal({ models: { default: "m" }, variants: {}, review: on })).toBe(ANALYSIS_NOT_PORTED);
    expect(durableDispatchRefusal("pr-review", { models: { default: "m" }, variants: {}, review: on })).toBe(ANALYSIS_NOT_PORTED);
    expect(durableDispatchRefusal("pr-review", { models: { default: "m" }, variants: {}, review })).toBeUndefined();
    expect(durableDispatchRefusal("pr-fix", { models: { default: "m" }, variants: {}, review: on })).toBeUndefined();
    const { fx, seen } = effects();
    const t = make({ fx, options: { analysisEnabled: true } });
    expect((await t.run()).outcome).toEqual({ success: false, summary: ANALYSIS_NOT_PORTED });
    expect(t.calls).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(
      readFileSync(new URL("../../../../workflow-graphs/pr-review@1.json", import.meta.url), "utf8"),
    ) as GraphDocument;
    const scenarios: Array<WorkflowTestOptions & { fx?: Record<string, AppEffect> }> = [
      {},
      { vars: rereview, options: triageOn, agents: { triage: "REVIEW_DEPTH: light", review: "ok" } },
      { agents: { review: { success: false, output: "", error: "x" } } },
      { fx: effects({ [REVIEW_PLAN_EFFECT]: async () => ({ action: "done", summary: "skipped" }) }).fx },
    ];
    for (const s of scenarios) {
      const t = make(s);
      await t.run();
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });
});

describe("pr-review port: config and parity", () => {
  it("matches workflows/pr-review.yaml", () => {
    const yaml = getWorkflow("pr-review");
    expect(yaml.phases.map((p) => p.name)).toEqual(["triage", ...ANALYSIS, "review", "reconcile", "post-review"]);
    const phase = (n: string) => yaml.phases.find((p) => p.name === n)!;
    expect(phase("triage").prompt).toBe("prompts/review-triage.md");
    expect(phase("triage").timeout_seconds).toEqual({ from: "triageTimeoutSeconds" });
    expect(phase("review").prompt).toBe("prompts/review.md");
    expect(phase("review").skills).toEqual(["pr-review", "code-review"]);
    const policy = phase("review").command_policy as Record<string, unknown>;
    expect(policy).toEqual({
      install: { from: "reviewInstallPolicy", default: "allow" },
      test: "block",
      host: "block",
      reason: REVIEW_COMMAND_POLICY.reason,
    });
    expect(phase("post-review").type).toBe("post-review");
    expectYamlParity("pr-review", {
      definition,
      configLayer,
      models: [
        { phase: "triage", model: "triageModel", variant: "triageVariant" },
        { phase: "review", model: "reviewModel", variant: "reviewVariant" },
      ],
    });
  });

  it("freezes the run's effective review block and the summary model", () => {
    const review = defaultReviewConfig();
    const repo = { ...review, trigger: "on-request" as const, generatedPaths: ["gen/**"], triage: { enabled: false, timeoutSeconds: 120 } };
    expect(configLayer({ models: { default: "m/d", "review-summary": "m/s" }, variants: {}, review: repo })).toMatchObject({
      summaryModel: "m/s",
      triage: { enabled: false, timeoutSeconds: 120 },
      analysisEnabled: false,
      trigger: "on-request",
      generatedPaths: ["gen/**"],
    });
    expect(configLayer({ models: { default: "m/d" }, variants: {} }).summaryModel).toBe("m/d");
  });
});
