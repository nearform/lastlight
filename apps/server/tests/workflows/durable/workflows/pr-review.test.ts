/**
 * The `pr-review` port (#435 Phase 2). With `review.analysis` off (slice
 * 13a): triage (a re-review only) → the fourteen analysis phases skipped →
 * review → post-review as plan → publish → ledger, the effects stubbed here
 * (core's wiring onto `handlers/post-review.ts` is covered by the e2e twin).
 * Publish idempotency against a crash that landed the POST is driven through
 * the real `publishReviewPost`, over a fake GitHub that remembers its reviews.
 *
 * With it on (slice 13b): the evidence pipeline, the survey as one effect
 * (its real wiring: `survey-effect.test.ts`), the `site-review` fan-out in
 * one session over a manifest in a temp workspace, `select`, `reconcile`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchSteps, type GraphDocument } from "openworkflow-graph";
import type { AppEffect, Json } from "lastlight-workflow-engine/durable";
import { workflowTest, type WorkflowTestOptions } from "../support/step-names.js";
import {
  configLayer,
  definition,
  REVIEW_COMMAND_POLICY,
  reviewCommandPolicy,
  sameRepoHead,
  SELECT_COMMAND_POLICY,
  siteCommandPolicy,
} from "#workflows/pr-review.js";
import {
  REVIEW_FANOUT_PLAN_EFFECT,
  REVIEW_GUARD_BASELINE_EFFECT,
  REVIEW_GUARD_EFFECT,
  REVIEW_LEDGER_EFFECT,
  REVIEW_PLAN_EFFECT,
  REVIEW_PUBLISH_EFFECT,
  REVIEW_SURVEY_EFFECT,
} from "#src/workflows/durable/lib/review-effects.js";
import { BRANCH_CONTEXT_HEADING } from "#src/workflows/handlers/fanout.js";
import { publishReviewPost, type ReviewPostPlan } from "#src/workflows/handlers/post-review.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import { defaultReviewConfig } from "#src/config/config.js";
import { graphStepName } from "#src/workflows/durable/graph-names.js";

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
  // A same-repo PR: its head is a branch only a writer could push.
  prState: { isFork: false },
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
    [REVIEW_SURVEY_EFFECT]: wrap(
      REVIEW_SURVEY_EFFECT,
      over[REVIEW_SURVEY_EFFECT] ?? (async () => ({ success: true, output: "survey: 3 unit(s), 3 ok", costUsd: 0.02 })),
    ),
    [REVIEW_FANOUT_PLAN_EFFECT]: wrap(REVIEW_FANOUT_PLAN_EFFECT, over[REVIEW_FANOUT_PLAN_EFFECT] ?? (async () => null)),
    // The review guard: not in `seen` (its own tests below read it).
    [REVIEW_GUARD_BASELINE_EFFECT]: over[REVIEW_GUARD_BASELINE_EFFECT] ?? (async () => ({ ids: [1], since: "2026-12-19T00:00:00.000Z" })),
    [REVIEW_GUARD_EFFECT]: over[REVIEW_GUARD_EFFECT] ?? (async () => ({ rogue: [], dismissed: [] })),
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
    // Read-only: no step posts to GitHub; post-review does, with the harness's own client.
    expect(access).toEqual({ owner: "acme", repo: "widget", profile: "read" });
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

  it("no step runs with GitHub write access", async () => {
    const profiles: unknown[] = [];
    const t = make({
      vars: rereview,
      options: triageOn,
      agents: {
        triage: (call) => (profiles.push(call.opts.githubAccess), "REVIEW_DEPTH: full"),
        review: (call) => (profiles.push(call.opts.githubAccess), "ok"),
      },
    });
    await t.run();
    expect(profiles.map((p) => (p as { profile: string }).profile)).toEqual(["read", "read"]);
    expect(definition.policy.gitAccess).toBe("review-write"); // the harness's own token scope
  });

  it("a fork PR's review may install nothing; a same-repo PR's may", async () => {
    expect(reviewCommandPolicy(false, sameRepoHead(vars)).install).toBe("allow");
    for (const fork of [
      { ...vars, prState: { isFork: true } },
      { ...vars, headFetchRef: "refs/pull/3/head" },
      { ...vars, prState: undefined },
    ] as Array<Record<string, Json>>) {
      expect(sameRepoHead(fork)).toBe(false);
      expect(reviewCommandPolicy(false, sameRepoHead(fork)).install).toBe("block");
      const t = make({ vars: fork });
      await t.run();
      expect(t.calls.find((c) => c.step === "review")!.config.commandPolicy).toMatchObject({ install: "block" });
    }
    // The pipeline's site lanes: a scratch install follows the configured mode only for a same-repo head.
    expect(siteCommandPolicy({ vars: { ...vars, probeScratchInstallPolicy: "log" } })["install-scratch"]).toBe("log");
    expect(siteCommandPolicy({ vars: { ...vars, prState: { isFork: true }, probeScratchInstallPolicy: "log" } })["install-scratch"]).toBe("block");
  });

  it("the review guard: a bot review post-review did not post fails the run before it plans or posts", async () => {
    const guardArgs: Json[] = [];
    const { fx, seen } = effects({
      [REVIEW_GUARD_EFFECT]: async (req) => (guardArgs.push(req.args), { rogue: [{ id: 7, state: "APPROVED" }], dismissed: [7] }),
    });
    const t = make({ fx });
    const r = await t.run();
    expect(r.outcome?.success).toBe(false);
    expect(r.outcome?.summary).toMatch(/not posted by the review harness .*dismissed 1/);
    expect(seen.map((s) => s.effect)).toEqual([]);
    expect(guardArgs).toEqual([{ baseline: { ids: [1], since: "2026-12-19T00:00:00.000Z" }, after: "review" }]);
  });

  it("the review guard also runs when the review phase failed", async () => {
    let guarded = 0;
    const { fx } = effects({ [REVIEW_GUARD_EFFECT]: async () => (guarded++, { rogue: [{ id: 7, state: "APPROVED" }], dismissed: [7] }) });
    const t = make({ fx, agents: { review: { success: false, output: "", error: "x" } } });
    const r = await t.run();
    expect(guarded).toBe(1);
    expect(r.outcome?.summary).toMatch(/not posted by the review harness/);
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

// ── review.analysis on (slice 13b) ─────────────────────────────────────────

const analysisVars = {
  ...vars,
  analysisEnabled: "true",
  reviewInstallPolicy: "block",
  siteTop: "4",
  obligationContract: "minimal",
  maxObligations: "48",
  mint: "",
  priorReviewJson: "",
  riskRulesJson: "",
  specObligationsJson: "",
  priorLedger: "",
  priorDiscussion: "",
  prIntent: "Adds divide().",
  timeouts: { agentSeconds: 900, commandSeconds: 600, untilBashSeconds: 45 },
};
const analysisOn = {
  analysisEnabled: true,
  surveyModel: "m/survey",
  siteModel: "m/site",
  sitePairModel: "m/pair",
  selectModel: "m/select",
  analysis: {
    factsTimeoutSeconds: 300,
    seedTimeoutSeconds: 120,
    reconcileTimeoutSeconds: 180,
    surveyUnitsTimeoutSeconds: 600,
    surveyUnitConcurrency: 8,
    siteConcurrency: 6,
  },
};

/** The pipeline's bash phases, all green; merge reports findings so `select` runs. */
const PIPELINE_BASH = {
  facts: "facts: 900 bytes",
  seed: "seed: contract minimal",
  units: "units: exit 0, 3 unit(s)",
  "units-ingest": "discharge contract: ok",
  "site-plan": "sites: 2 planned",
  merge: "F1 F2 merged",
  "site-finalize": "findings.json written",
  reconcile: "reconcile: ok",
  "site-review_branch_*_check*": "site ok",
  "select_iter_*_check": "select ok",
};

let workspaces: string[] = [];
afterEach(() => {
  for (const w of workspaces) rmSync(w, { recursive: true, force: true });
  workspaces = [];
});

/** A session workspace holding `sites/branches.json` (and each site's seed file). */
function workspace(items: Array<Record<string, string | number | boolean>> | string): string {
  const cwd = mkdtempSync(join(tmpdir(), "pr-review-sites-"));
  workspaces.push(cwd);
  const sites = join(cwd, ".lastlight", "pr-review", "sites");
  mkdirSync(sites, { recursive: true });
  if (typeof items === "string") {
    if (items) writeFileSync(join(sites, "branches.json"), items);
    return cwd;
  }
  writeFileSync(join(sites, "branches.json"), JSON.stringify({ items }));
  for (const it of items) writeFileSync(join(sites, `${it.id}.md`), `# Site ${it.id}\nObligation for ${it.id}.`);
  return cwd;
}

const TWO_SITES: Array<Record<string, string | boolean>> = [{ id: "site-001", pair: true }, { id: "site-002" }];

function makeAnalysis(opts: WorkflowTestOptions & { fx?: Record<string, AppEffect>; items?: Parameters<typeof workspace>[0] } = {}) {
  const { items, ...rest } = opts;
  return make({
    vars: analysisVars,
    options: analysisOn,
    sessionCwd: workspace(items ?? TWO_SITES),
    agents: {
      "site-review_branch_*": "Wrote the site's findings.",
      "select_iter_*": "Selected.",
    },
    ...rest,
    bash: { ...PIPELINE_BASH, ...rest.bash },
  });
}

const steps = (t: ReturnType<typeof make>, kind?: "agent" | "bash") =>
  t.calls.filter((c) => !kind || c.kind === kind).map((c) => c.step);

describe("pr-review port: run (analysis on)", () => {
  it("runs the pipeline in YAML order, skips triage and review, and posts", async () => {
    const { fx, seen } = effects();
    const t = makeAnalysis({ fx });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: true, summary: POST_PLAN.summary });
    expect(steps(t)).toEqual([
      "facts", "seed", "units", "units-ingest", "site-plan",
      "site-review_branch_site-001", "site-review_branch_site-002",
      "site-review_branch_site-001_check", "site-review_branch_site-002_check",
      "merge", "select_iter_1", "select_iter_1_check", "site-finalize", "reconcile",
    ]);
    expect(ledger(t)).toEqual([
      "triage:skipped",
      "prepare:skipped",
      "site-review:done:phase",
      "select_iter_1:undefined:phase",
      "probe-plan:skipped",
      "falsify:skipped",
      "review:skipped",
      "post-review:done:phase",
    ]);
    expect(seen.map((x) => [x.effect, x.step])).toEqual([
      [REVIEW_SURVEY_EFFECT, "survey-units"],
      [REVIEW_FANOUT_PLAN_EFFECT, "site-review:plan"],
      [REVIEW_PLAN_EFFECT, "post-review:plan"],
      [REVIEW_PUBLISH_EFFECT, "post-review:publish"],
      [REVIEW_LEDGER_EFFECT, "post-review:ledger"],
    ]);
    // The survey on its frozen model, budget and ceiling; the plan before any branch.
    expect(seen[0]!.args).toEqual({
      phase: "survey-units", model: "m/survey", variant: "", prompt: "prompts/survey-unit.md", deadlineSeconds: 600, concurrency: 8,
    });
    expect(seen[1]!.args).toEqual({
      phase: "site-review",
      planned: [{ name: "site-001", model: "m/pair" }, { name: "site-002", model: "m/site" }],
      truncated: 0,
    });
    expect((seen[2]!.args as { policy: { analysisEnabled: boolean } }).policy.analysisEnabled).toBe(true);
    // One session for the fan-out; every other phase provisions its own.
    expect(t.sessions).toEqual(["site-review"]);
  });

  it("renders each phase's YAML command over the frozen vars, on its budget", async () => {
    // Since slice 14 each phase runs its script FILE, its parameters as env.
    const t = makeAnalysis();
    await t.run();
    const call = (step: string) => t.calls.find((c) => c.step === step)!;
    expect(call("facts").text).toBe("script pr-review/facts.sh\nBASE_BRANCH=main\nREPO_SLUG=acme/widget");
    // `mint: ""` is a set-but-empty var, as the YAML rendered it.
    expect(call("seed").text).toBe("script pr-review/seed.sh\nMAX_OBLIGATIONS=48\nMINT=\nOBLIGATION_CONTRACT=minimal");
    // Empty documents write no input file (the YAML's `{{#if …}}`).
    expect(call("units").text).toBe("script pr-review/units.sh");
    // `SITE_PAIR` is the frozen pair model (the YAML's `{{#if models.review-site-pair}}`).
    expect(call("site-plan").text).toBe("script pr-review/site-plan.sh\nSITE_PAIR=1\nSITE_TOP=4");
    expect(call("units-ingest").text).toBe("script pr-review/units-ingest.sh");
    expect(call("site-review_branch_site-001_check").text).toBe("script pr-review/site-gate.sh\nSITE_ID=site-001");
    expect(call("select_iter_1_check").text).toBe("script pr-review/select-gate.sh");
  });

  it("each lane runs on its branch's model and policy, seeded with its own context file, LAST in the prompt", async () => {
    const t = makeAnalysis({ vars: { ...analysisVars, probeScratchInstallPolicy: "allow" } });
    await t.run();
    const [a, b] = t.calls.filter((c) => c.step.startsWith("site-review_branch_") && !c.step.endsWith("_check"));
    expect(a!.config.model).toBe("m/pair");
    expect(b!.config.model).toBe("m/site");
    // Each branch its own skill-bundle key (`telemetry.phaseName`).
    expect([a!.config.telemetry?.phaseName, b!.config.telemetry?.phaseName]).toEqual(["site-review_branch_site-001", "site-review_branch_site-002"]);
    expect(a!.config.commandPolicy).toMatchObject({ install: "block", "install-scratch": "allow", test: "block", host: "block" });
    expect(a!.text).toContain(BRANCH_CONTEXT_HEADING);
    expect(a!.text.indexOf("Obligation for site-001.")).toBeGreaterThan(a!.text.indexOf(BRANCH_CONTEXT_HEADING));
    expect(a!.text).not.toContain("Obligation for site-002.");
    expect(a!.text.indexOf("prompts/review-site.md")).toBe(0);
    // `select`'s own policy and model.
    const select = t.calls.find((c) => c.step === "select_iter_1")!;
    expect(select.config).toMatchObject({ model: "m/select", commandPolicy: SELECT_COMMAND_POLICY });
  });

  it("zero items: the session opens, no branch runs, the phase succeeds", async () => {
    const { fx, seen } = effects();
    const t = makeAnalysis({ fx, items: [], bash: { merge: "SITE_MERGE_EMPTY — no finding" } });
    expect((await t.run()).outcome?.success).toBe(true);
    expect(steps(t, "agent")).toEqual([]);
    expect(t.sessions).toEqual(["site-review"]);
    expect(ledger(t)).toContain("site-review:done:phase");
    // `select` skips on SITE_MERGE_EMPTY.
    expect(ledger(t)).toContain("select:skipped");
    expect(seen.find((x) => x.effect === REVIEW_FANOUT_PLAN_EFFECT)!.args).toEqual({ phase: "site-review", planned: [], truncated: 0 });
  });

  it("truncates past branches_from.max (16) and clamps lanes to the backend ceiling", async () => {
    const { fx, seen } = effects();
    const items = Array.from({ length: 18 }, (_, i) => ({ id: `site-${String(i + 1).padStart(3, "0")}` }));
    let inFlight = 0;
    let peak = 0;
    const t = makeAnalysis({
      fx,
      items,
      services: { host: { sandbox: "docker", qaImageAvailable: () => false } },
      agents: {
        "site-review_branch_*": async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
          return "ok";
        },
        "select_iter_*": "ok",
      },
    });
    expect((await t.run()).outcome?.success).toBe(true);
    const plan = seen.find((x) => x.effect === REVIEW_FANOUT_PLAN_EFFECT)!.args as { planned: unknown[]; truncated: number };
    expect(plan.planned).toHaveLength(16);
    expect(plan.truncated).toBe(2);
    expect(steps(t, "agent").filter((s) => s.startsWith("site-review_branch_"))).toHaveLength(16);
    // docker's ceiling is 6, siteConcurrency 6.
    expect(peak).toBe(6);
  });

  it("gondolin runs the lanes one at a time", async () => {
    let inFlight = 0;
    let peak = 0;
    const t = makeAnalysis({
      services: { host: { sandbox: "gondolin", qaImageAvailable: () => false } },
      agents: {
        "site-review_branch_*": async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
          return "ok";
        },
        "select_iter_*": "ok",
      },
    });
    await t.run();
    expect(peak).toBe(1);
  });

  it("a bad or missing manifest fails the phase with no branch started; the run goes on, posts, then fails", async () => {
    for (const bad of ["", "{not json", JSON.stringify({ items: [{ id: "has_underscore" }] })]) {
      const { fx, seen } = effects();
      const t = makeAnalysis({ fx, items: bad });
      const r = await t.run();
      expect(r.outcome?.success).toBe(false);
      expect(r.outcome?.summary).toMatch(/^site-review: /);
      expect(steps(t, "agent").filter((s) => s.startsWith("site-review"))).toEqual([]);
      expect(seen.map((x) => x.effect)).not.toContain(REVIEW_FANOUT_PLAN_EFFECT);
      expect(ledger(t)).toContain("site-review:failed:phase");
      // merge, select, site-finalize, reconcile and the post still ran.
      expect(steps(t)).toEqual(expect.arrayContaining(["merge", "site-finalize", "reconcile"]));
      expect(seen.map((x) => x.effect)).toContain(REVIEW_PUBLISH_EFFECT);
    }
  });

  it("never reads the manifest through a link in the agent's checkout", async () => {
    // A valid manifest, but reached through a symlinked `.lastlight/pr-review`.
    const outside = workspace(TWO_SITES);
    const cwd = mkdtempSync(join(tmpdir(), "pr-review-linked-"));
    workspaces.push(cwd);
    mkdirSync(join(cwd, ".lastlight"));
    symlinkSync(join(outside, ".lastlight", "pr-review"), join(cwd, ".lastlight", "pr-review"));
    const { fx } = effects();
    const t = makeAnalysis({ fx, sessionCwd: cwd });
    const r = await t.run();
    expect(r.outcome?.summary).toMatch(/^site-review: branches_from .*symlink/);
    expect(steps(t, "agent").filter((s) => s.startsWith("site-review"))).toEqual([]);
  });

  it("one branch failed is tolerated; every branch failed fails the node", async () => {
    const one = makeAnalysis({
      agents: {
        "site-review_branch_site-001": { success: false, output: "", error: "turn died", stopReason: "error_fatal" },
        "site-review_branch_*": "ok",
        "select_iter_*": "ok",
      },
    });
    expect((await one.run()).outcome?.success).toBe(true);
    expect(ledger(one)).toContain("site-review:done:phase");
    // A hard failure is never retried, and the failed branch's gate still runs.
    expect(steps(one).filter((s) => s.includes("_retry"))).toEqual([]);

    const all = makeAnalysis({
      agents: { "site-review_branch_*": { success: false, output: "", error: "turn died", stopReason: "error_fatal" }, "select_iter_*": "ok" },
    });
    const r = await all.run();
    expect(r.outcome).toEqual({ success: false, summary: "every fan-out branch failed: turn died; turn died" });
    expect(ledger(all)).toContain("site-review:failed:phase");
    expect(ledger(all)).toContain("post-review:done:phase");
  });

  it("a gate that ran and said no re-runs its branch once with the gate's output, then gates again", async () => {
    const t = makeAnalysis({
      items: [{ id: "site-001" }],
      bash: { "site-review_branch_site-001_check": { success: false, output: "site-001: no checked suspicion" } },
      agents: { "site-review_branch_site-001*": "ok", "select_iter_*": "ok" },
    });
    await t.run();
    expect(steps(t).filter((s) => s.startsWith("site-review"))).toEqual([
      "site-review_branch_site-001",
      "site-review_branch_site-001_check",
      "site-review_branch_site-001_regate",
      "site-review_branch_site-001_check_2",
    ]);
    const regate = t.calls.find((c) => c.step === "site-review_branch_site-001_regate")!;
    expect(regate.text).toContain("site-001: no checked suspicion");
    // The context file stays ahead of the gate's feedback.
    expect(regate.text.indexOf("Obligation for site-001.")).toBeLessThan(regate.text.indexOf("site-001: no checked suspicion"));
  });

  it("a timed-out gate buys no regate", async () => {
    const t = makeAnalysis({
      items: [{ id: "site-001" }],
      bash: { "site-review_branch_site-001_check": { success: false, output: "", stopReason: "error_timeout" } },
    });
    await t.run();
    expect(steps(t)).not.toContain("site-review_branch_site-001_regate");
  });

  it("skipSatisfiedBranches: a branch whose gate already closes starts no turn", async () => {
    const t = makeAnalysis({
      options: { ...analysisOn, skipSatisfiedBranches: true },
      bash: {
        "site-review_branch_site-001_check": "already done",
        "site-review_branch_site-002_check": [{ success: false, output: "not yet" }, "done"],
      },
    });
    expect((await t.run()).outcome?.success).toBe(true);
    expect(steps(t).filter((s) => s.startsWith("site-review"))).toEqual([
      "site-review_branch_site-001_check",
      "site-review_branch_site-002_check",
      "site-review_branch_site-002",
      "site-review_branch_site-002_check_2",
    ]);
  });

  it("a provider error (error_agent) is re-run once; a soft outcome once; never both", async () => {
    const provider = makeAnalysis({
      items: [{ id: "site-001" }],
      agents: {
        "site-review_branch_site-001": { success: false, output: "", error: "404 status code (no body)", stopReason: "error_agent" },
        "site-review_branch_site-001_retry": "ok",
        "select_iter_*": "ok",
      },
    });
    expect((await provider.run()).outcome?.success).toBe(true);
    expect(steps(provider, "agent").filter((s) => s.startsWith("site-review"))).toEqual(["site-review_branch_site-001", "site-review_branch_site-001_retry"]);

    const soft = makeAnalysis({
      items: [{ id: "site-001" }],
      agents: {
        "site-review_branch_site-001": { success: false, output: "", stopReason: "unknown" },
        "site-review_branch_site-001_retry": { success: false, output: "", stopReason: "unknown" },
        "select_iter_*": "ok",
      },
    });
    // Still soft after its retry: `then: complete`, the phase succeeds.
    expect((await soft.run()).outcome?.success).toBe(true);
    expect(steps(soft, "agent").filter((s) => s.startsWith("site-review"))).toEqual(["site-review_branch_site-001", "site-review_branch_site-001_retry"]);
    expect(ledger(soft)).toContain("site-review:done:phase");
  });

  it("a crash mid-fan-out resumes without re-running a finished lane, and the session re-provisions", async () => {
    const t = makeAnalysis({ crashAfter: "site-review_branch_site-001" });
    await t.run();
    const before = steps(t, "agent").filter((s) => s.startsWith("site-review"));
    expect(before).toContain("site-review_branch_site-001");
    const r = await t.restart();
    expect(r.outcome?.success).toBe(true);
    const agents = steps(t, "agent").filter((s) => s.startsWith("site-review"));
    expect(agents.filter((s) => s === "site-review_branch_site-001")).toHaveLength(1);
    expect(agents).toContain("site-review_branch_site-002");
    expect(t.sessions).toEqual(["site-review", "site-review"]);
  });

  it("a usage limit inside a lane parks the run; admitted, the lane resumes and the run finishes", async () => {
    const t = makeAnalysis({
      agents: {
        "site-review_branch_site-002": { success: false, output: "", stopReason: "usage_limit" },
        "site-review_branch_site-002:resume:1": "ok",
        "site-review_branch_*": "ok",
        "select_iter_*": "ok",
      },
    });
    expect((await t.run()).status).toBe("parked");
    expect(t.parks.map((p) => p.key)).toEqual(["site-review_branch_site-002:usage-limit:1"]);
    const r = await t.admit("site-review_branch_site-002:usage-limit:1");
    expect(r.outcome?.success).toBe(true);
    expect(steps(t, "agent").filter((s) => s === "site-review_branch_site-001")).toHaveLength(1);
    expect(steps(t, "agent")).toContain("site-review_branch_site-002:resume:1");
  });

  it("a finished run replays without re-running a step or re-posting", async () => {
    let posts = 0;
    const { fx } = effects({
      [REVIEW_PUBLISH_EFFECT]: async () => {
        posts++;
        return { success: true, summary: POST_PLAN.summary, posted: "inline" };
      },
    });
    const t = makeAnalysis({ fx });
    await t.run();
    const calls = t.calls.length;
    const sessions = t.sessions.length;
    await t.restart();
    expect(t.calls).toHaveLength(calls);
    expect(t.sessions).toHaveLength(sessions);
    expect(posts).toBe(1);
  });

  it("a failed pipeline phase does not stop the run: it posts, then fails with the first", async () => {
    const { seen, fx } = effects();
    const t = makeAnalysis({ fx, bash: { facts: { success: false, output: "", error: "timed out", stopReason: "error_timeout" } } });
    const r = await t.run();
    expect(r.outcome).toEqual({ success: false, summary: "facts failed: timed out" });
    expect(steps(t)).toContain("reconcile");
    expect(seen.map((x) => x.effect)).toContain(REVIEW_PUBLISH_EFFECT);
  });

  it("records only step names its committed graph has a node for (decision 10)", async () => {
    const graph = JSON.parse(
      readFileSync(new URL("../../../../workflow-graphs/pr-review@1.json", import.meta.url), "utf8"),
    ) as GraphDocument;
    const scenarios = [
      makeAnalysis(),
      makeAnalysis({ items: [], bash: { merge: "SITE_MERGE_EMPTY" } }),
      makeAnalysis({
        items: [{ id: "site-001" }],
        options: { ...analysisOn, skipSatisfiedBranches: true },
        bash: { "site-review_branch_site-001_check": { success: false, output: "no" } },
        agents: {
          "site-review_branch_site-001": { success: false, output: "", stopReason: "error_agent", error: "x" },
          "site-review_branch_site-001_*": "ok",
          "select_iter_*": "ok",
        },
      }),
    ];
    for (const t of scenarios) {
      await t.run();
      expect(matchSteps(graph.workflows[0]!, t.executed().map(graphStepName)).unmatched).toEqual([]);
    }
  });
});

describe("pr-review port: the pipeline's YAML parity", () => {

  it("resolves the pipeline's models as the YAML templates do", () => {
    const review = defaultReviewConfig();
    const on = { ...review, analysis: { ...review.analysis, enabled: true } };
    const full = configLayer({
      models: { default: "m/d", review: "m/r", "review-survey": "m/sv", "review-site": "m/st", "review-site-pair": "m/p", "review-select": "m/sel" },
      variants: { "review-survey": "low", review: "high" },
      review: on,
    });
    expect(full).toMatchObject({
      analysisEnabled: true,
      surveyModel: "m/sv",
      surveyVariant: "low",
      siteModel: "m/st",
      sitePairModel: "m/p",
      selectModel: "m/sel",
      selectVariant: "high",
      analysis: {
        factsTimeoutSeconds: on.analysis.factsTimeoutSeconds,
        seedTimeoutSeconds: on.analysis.seedTimeoutSeconds,
        reconcileTimeoutSeconds: on.analysis.reconcileTimeoutSeconds,
        surveyUnitsTimeoutSeconds: on.analysis.surveyUnitsTimeoutSeconds,
        surveyUnitConcurrency: on.analysis.surveyUnitConcurrency,
        siteConcurrency: on.analysis.siteConcurrency,
      },
    });
    // `{{#if !models.review-site}}{{models.review-survey}}`, `{{#if !models.review-select}}{{models.review}}`.
    const fallback = configLayer({ models: { default: "m/d", review: "m/r", "review-survey": "m/sv" }, variants: {}, review: on });
    expect(fallback).toMatchObject({ siteModel: "m/sv", sitePairModel: "", selectModel: "m/r" });
    expect(configLayer({ models: { default: "m/d" }, variants: {}, review: on })).toMatchObject({ surveyModel: "m/d", siteModel: "m/d", selectModel: "m/d" });
  });
});
