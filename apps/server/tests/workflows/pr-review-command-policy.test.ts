import { describe, it, expect } from "vitest";
import { getWorkflow } from "#src/workflows/loader.js";
import {
  AgentWorkflowSchema,
  phaseConfigFor,
  resolveCommandPolicy,
  type PhaseDefinition,
  type TemplateContext,
} from "lastlight-workflow-engine";
import { StubAssetLoader } from "lastlight-workflow-engine/test-support";
import type { PrState } from "#src/engine/pr-state.js";
import { renderContext } from "#src/engine/pr-decisions.js";
import { defaultDependenciesConfig, defaultFixConfig } from "lastlight-shared/config-types";
import { defaultReviewConfig } from "#src/config/config.js";

/**
 * Issue #403 — which bash command classes each pr-review agent phase may run.
 * The enforcement (pattern table, block/log) is agentic-pi's and is tested
 * there; this layer owns the YAML → config → resolved-policy chain, and the
 * one derivation that depends on config: falsify's modes follow
 * `review.analysis.probes`, review's install mode follows
 * `review.analysis.enabled`.
 */

const def = getWorkflow("pr-review");
const phase = (name: string): PhaseDefinition => {
  const p = def.phases.find((x) => x.name === name);
  if (!p) throw new Error(`pr-review.yaml has no \`${name}\` phase`);
  return p;
};

function prState(): PrState {
  return {
    repo: "acme/widgets",
    prNumber: 190,
    headSha: "abcdef1234567890",
    headAuthor: "octocat",
    headIsOurs: false,
    authorIsOurs: false,
    authorLogin: "octocat",
    headRef: "feature/expiry",
    baseRef: "main",
    isDraft: false,
    isFork: false,
    headRepoFullName: "acme/widgets",
    labels: [],
    title: "Enforce token expiry",
    body: "Fixes #1587.",
    checksState: "passing",
    settledCheckCount: 3,
    checksPendingSince: null,
    baseChecksState: "passing",
    botReviewAtHead: null,
    lastBotReview: null,
    pathsSinceLastBotReview: null,
    prDiffUnchangedSinceLastReview: null,
    ciReport: null,
    closes: [],
    discussion: null,
    changedFiles: ["src/server/auth.ts"],
    attempt: 1,
    flakyDeferrals: 0,
    escalatedAtSha: null,
    intervention: null,
    forkNoticedAtSha: null,
    priorAttempts: [],
    notes: [],
    reviewLedger: null,
    priorDiagnosisClass: null,
    cumulativeCostUsd: 0,
    costBaselineUsd: 0,
    assessedHeadShaByWorkflow: {},
    runInFlight: null,
    readErrors: [],
  };
}

type AnalysisOverrides = Partial<ReturnType<typeof defaultReviewConfig>["analysis"]>;

function contextFor(over: AnalysisOverrides): TemplateContext {
  const base = defaultReviewConfig();
  return renderContext(prState(), defaultFixConfig(), defaultDependenciesConfig(), {
    ...base,
    analysis: { ...base.analysis, ...over },
  }) as unknown as TemplateContext;
}

/** The policy agentic-pi would receive for `name`, resolved as the engine resolves it. */
function effective(name: string, over: AnalysisOverrides) {
  return phaseConfigFor({}, phase(name), new StubAssetLoader(), contextFor(over)).commandPolicy;
}

const modes = (p: ReturnType<typeof effective>) => ({
  install: p?.install,
  "install-scratch": p?.["install-scratch"],
  test: p?.test,
  host: p?.host,
});

describe("pr-review command policy (#403)", () => {
  it("select never installs and never runs the suite", () => {
    const p = effective("select", { enabled: true, probes: "full" });
    expect(modes(p)).toEqual({ install: "block", "install-scratch": undefined, test: "block", host: "block" });
    expect(p?.reason).toBeTruthy();
  });

  it("every site-review branch inherits the phase policy — none replaces it", () => {
    // Dynamic: every branch is rendered from the one `branch:` template, so the
    // template carrying no policy is what "no branch replaces it" means.
    const sites = phase("site-review");
    expect(sites.branch).toBeDefined();
    expect(sites.branch?.command_policy).toBeUndefined();
  });

  it("falsify: repo installs blocked in every mode; tests and scratch installs follow the probe mode", () => {
    // static: nothing is installed, so a test run cannot work.
    expect(modes(effective("falsify", { enabled: true, probes: "static" }))).toEqual({
      install: "block",
      "install-scratch": "block",
      test: "block",
      host: "log",
    });
    // full: `prepare` installed the tree; a targeted test is the point of the phase.
    expect(modes(effective("falsify", { enabled: true, probes: "full" }))).toEqual({
      install: "block",
      "install-scratch": "log",
      test: "log",
      host: "log",
    });
  });

  it("falsify's templated modes have no fallback — a context without them is a wiring bug", () => {
    expect(() => phaseConfigFor({}, phase("falsify"), new StubAssetLoader(), {} as TemplateContext)).toThrow(
      /falsify\.command_policy\.install-scratch: `from: probeScratchInstallPolicy` did not resolve/,
    );
  });

  it("review: the suite is blocked in both modes; an install only when the pipeline owns execution", () => {
    expect(modes(effective("review", { enabled: true, probes: "off" }))).toMatchObject({ install: "block", test: "block" });
    // Pipeline off: the one review pass keeps the pr-review skill's install-to-probe affordance.
    expect(modes(effective("review", { enabled: false }))).toMatchObject({ install: "allow", test: "block" });
  });

  it("host (#404): blocked in every phase that reads, logged in falsify, in every mode", () => {
    for (const over of [{ enabled: true, probes: "full" }, { enabled: true, probes: "static" }] as const) {
      for (const name of ["site-review", "select", "review"]) expect(effective(name, over)?.host, name).toBe("block");
      expect(effective("falsify", over)?.host).toBe("log");
    }
    expect(effective("review", { enabled: false })?.host).toBe("block");
  });

  it("site-review and select: no installs, no suite, nothing outside the checkout — probes on or off", () => {
    // The sites engine needs no probes, so its scratch-install mode must
    // resolve with the probe keys absent (probes: off) as well as present.
    expect(modes(effective("site-review", { enabled: true, probes: "off" }))).toEqual({
      install: "block",
      "install-scratch": "block",
      test: "block",
      host: "block",
    });
    expect(modes(effective("site-review", { enabled: true, probes: "full" }))["install-scratch"]).toBe("log");
    expect(modes(effective("select", { enabled: true, probes: "off" }))).toEqual({
      install: "block",
      "install-scratch": undefined,
      test: "block",
      host: "block",
    });
    for (const b of phase("site-review").branches ?? []) expect(b.command_policy, b.name).toBeUndefined();
  });

  it("the probe-mode keys are seeded only when probes are on", () => {
    const off = contextFor({ enabled: true, probes: "off" }) as Record<string, unknown>;
    expect(off.probeTestPolicy).toBeUndefined();
    expect(off.reviewInstallPolicy).toBe("block");
    expect(contextFor({ enabled: false }) as Record<string, unknown>).not.toHaveProperty("reviewInstallPolicy");
  });
});

describe("command_policy schema", () => {
  const wf = (policy: unknown, branchPolicy?: unknown) => ({
    kind: "review",
    name: "p",
    phases: [
      {
        name: "survey",
        type: "fanout",
        prompt: "x.md",
        command_policy: policy,
        branches: [{ name: "a", ...(branchPolicy ? { command_policy: branchPolicy } : {}) }],
      },
    ],
  });

  it("refuses an unknown class or mode, naming the field", () => {
    expect(AgentWorkflowSchema.safeParse(wf({ tests: "block" })).success).toBe(false);
    expect(AgentWorkflowSchema.safeParse(wf({ test: "deny" })).success).toBe(false);
    expect(AgentWorkflowSchema.safeParse(wf({ test: { form: "x" } })).success).toBe(false);
    expect(AgentWorkflowSchema.safeParse(wf({ install: "block", test: { from: "k", default: "log" } })).success).toBe(
      true,
    );
    expect(AgentWorkflowSchema.safeParse(wf({ host: "block" })).success).toBe(true);
    expect(AgentWorkflowSchema.safeParse(wf({ host: "deny" })).success).toBe(false);
  });

  it("a fan-out branch may carry its own policy", () => {
    const parsed = AgentWorkflowSchema.parse(wf({ test: "block" }, { test: "log" }));
    expect(parsed.phases[0].branches?.[0].command_policy).toEqual({ test: "log" });
  });

  it("a templated mode: present-but-invalid throws even with a default; absent uses it", () => {
    const spec = { test: { from: "k", default: "block" as const } };
    expect(resolveCommandPolicy(spec, {} as TemplateContext, "p")).toEqual({ test: "block" });
    expect(resolveCommandPolicy(spec, { k: "log" } as unknown as TemplateContext, "p")).toEqual({ test: "log" });
    expect(resolveCommandPolicy({ host: { from: "h" } }, { h: "block" } as unknown as TemplateContext, "p")).toEqual({
      host: "block",
    });
    expect(() => resolveCommandPolicy(spec, { k: "blok" } as unknown as TemplateContext, "p")).toThrow(/p\.test: .*got "blok"/);
  });
});
