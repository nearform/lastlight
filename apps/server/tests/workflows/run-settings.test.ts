/**
 * A queued or parked run whose repo settings became STRICTER since it was
 * queued is cancelled at admission ("repo settings changed", no GitHub
 * comment); one whose settings only loosened continues under what it stored.
 * And a run's repo-won fix / dependencies / review leaves are re-clamped
 * against the operator's current blocks on every execution.
 */
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultDependenciesConfig,
  defaultFixConfig,
  defaultReviewConfig,
  resetRuntimeConfigForTests,
  setRuntimeConfig,
  type LastLightConfig,
} from "#src/config/config.js";
import { resetInstallationReposForTests, setStoredRepoApproval } from "#src/managed-repos.js";
import {
  SETTING_RULES,
  SETTINGS_CHANGED,
  runSettingsOf,
  tightenedRunSettings,
  tightenedSettings,
  type RunSettings,
} from "#src/workflows/run-settings.js";
import { clampRepoPolicyLeaves, restoreRepoRunConfig, type RepoConfigRunRecord } from "#src/workflows/repo-run-config.js";
import { defaultRepoConfigPolicy, type RepoConfigPolicy } from "lastlight-shared/repo-config-schema";
import { createAdmissionController } from "#src/workflows/admission.js";
import { makeTestDb } from "../helpers/state-db.js";

const REPO = "acme/widgets";

const base = (): RunSettings =>
  runSettingsOf({
    approval: { post_architect: false, post_reviewer: true },
    fix: defaultFixConfig(),
    dependencies: defaultDependenciesConfig(),
    review: defaultReviewConfig(),
  });

/** `base()` with one change applied. */
function changed(edit: (s: RunSettings) => void): RunSettings {
  const s = base();
  edit(s);
  return s;
}

describe("SETTING_RULES: which changes since queuing cancel a run", () => {
  const table: Array<[label: string, edit: (s: RunSettings) => void, cancel: string[]]> = [
    ["nothing changed", () => {}, []],
    ["a gate newly required", (s) => (s.approval.post_architect = true), ["approval"]],
    ["a gate newly added and required", (s) => (s.approval.post_pr = true), ["approval"]],
    ["a gate no longer required", (s) => (s.approval.post_reviewer = false), []],
    ["fix.maxAttempts lowered", (s) => (s.fix.maxAttempts = 1), ["fix.maxAttempts"]],
    ["fix.maxAttempts raised", (s) => (s.fix.maxAttempts = 9), []],
    ["fix.localIterations lowered", (s) => (s.fix.localIterations = 0), ["fix.localIterations"]],
    ["fix.maxFlakyDeferrals lowered", (s) => (s.fix.maxFlakyDeferrals = 0), ["fix.maxFlakyDeferrals"]],
    ["fix.maxCostUsd lowered", (s) => (s.fix.maxCostUsd = 1), ["fix.maxCostUsd"]],
    ["fix.maxCostUsd raised", (s) => (s.fix.maxCostUsd = 50), []],
    ["fix.maxCostUsd removed (no ceiling)", (s) => (s.fix.maxCostUsd = null), []],
    ["fix.retryableClasses narrowed", (s) => (s.fix.retryableClasses = ["reproducible"]), ["fix.retryableClasses"]],
    ["fix.retryableClasses widened", (s) => s.fix.retryableClasses.push("flaky"), []],
    ["dependencies.autoMergeMaxImpact lowered", (s) => (s.dependencies.autoMergeMaxImpact = "low"), ["dependencies.autoMergeMaxImpact"]],
    ["dependencies.autoMergeMaxImpact raised", (s) => (s.dependencies.autoMergeMaxImpact = "high"), []],
    ["dependencies.requireSettledChecks turned off", (s) => (s.dependencies.requireSettledChecks = false), []],
    ["dependencies.minSettledChecks raised", (s) => (s.dependencies.minSettledChecks = 3), ["dependencies.minSettledChecks"]],
    ["dependencies.minSettledChecks lowered", (s) => (s.dependencies.minSettledChecks = 0), []],
    ["review.trigger less automated", (s) => (s.review.trigger = "on-request"), ["review.trigger"]],
    ["review.trigger more automated", (s) => (s.review.trigger = "eager"), []],
    ["review.skipDraft turned on", (s) => (s.review.skipDraft = true), base().review.skipDraft ? [] : ["review.skipDraft"]],
    ["review.generatedPaths widened", (s) => s.review.generatedPaths.push("gen/**"), ["review.generatedPaths"]],
    ["two ceilings lowered", (s) => ((s.fix.maxAttempts = 1), (s.dependencies.minSettledChecks = 5)), ["fix.maxAttempts", "dependencies.minSettledChecks"]],
  ];

  it.each(table)("%s", (_label, edit, cancel) => {
    expect(tightenedSettings(base(), changed(edit))).toEqual(cancel);
  });

  it("requireSettledChecks turned on is stricter", () => {
    const stored = changed((s) => (s.dependencies.requireSettledChecks = false));
    expect(tightenedSettings(stored, changed((s) => (s.dependencies.requireSettledChecks = true)))).toEqual(["dependencies.requireSettledChecks"]);
  });

  it("every rule is exercised above by name", () => {
    const named = new Set(table.flatMap(([, , c]) => c));
    named.add("dependencies.requireSettledChecks");
    named.add("review.skipDraft");
    for (const r of SETTING_RULES) expect(named.has(r.name), r.name).toBe(true);
  });
});

describe("tightenedRunSettings: a run against the repo's current settings", () => {
  beforeEach(() => {
    setRuntimeConfig({
      managedRepos: [REPO],
      approval: { post_architect: false },
      fix: { ...defaultFixConfig(), maxAttempts: 3 },
      dependencies: defaultDependenciesConfig(),
      review: defaultReviewConfig(),
      autonomy: { repos: [REPO], stages: { build: { enter: "ready-for-agent", workflow: "", gates: { post_architect: false } } }, budget: {} },
    } as unknown as LastLightConfig);
  });
  afterEach(() => {
    resetRuntimeConfigForTests();
    setStoredRepoApproval(null);
    resetInstallationReposForTests();
  });

  const stored = () =>
    runSettingsOf({ approval: { post_architect: false }, fix: { ...defaultFixConfig(), maxAttempts: 3 }, dependencies: defaultDependenciesConfig(), review: defaultReviewConfig() });
  const run = (context: Record<string, unknown> = {}) => ({ owner: "acme", repo: "widgets", context: { runSettings: stored(), ...context } });

  it("continues when nothing changed", () => {
    expect(tightenedRunSettings(run())).toEqual([]);
  });

  it("cancels when the repo is no longer managed", () => {
    setStoredRepoApproval({ requireApproval: true, approved: ["acme/other"] });
    expect(tightenedRunSettings(run())).toEqual([`${REPO} is no longer a managed repository`]);
  });

  it("cancels an autonomous run whose repo's Builds were turned off, and not a manual one", () => {
    setRuntimeConfig({
      managedRepos: [REPO],
      approval: { post_architect: false },
      fix: { ...defaultFixConfig(), maxAttempts: 3 },
      autonomy: { repos: [], stages: {}, budget: {} },
    } as unknown as LastLightConfig);
    expect(tightenedRunSettings(run({ _autonomous: true }))).toEqual([`Builds are off for ${REPO}`]);
    expect(tightenedRunSettings(run())).toEqual([]);
  });

  it("cancels when the operator newly requires an approval, or lowers a fix ceiling", () => {
    setRuntimeConfig({ managedRepos: [REPO], approval: { post_architect: true }, fix: { ...defaultFixConfig(), maxAttempts: 1 } } as unknown as LastLightConfig);
    expect(tightenedRunSettings(run())).toEqual(["approval is stricter", "fix.maxAttempts is stricter"]);
  });

  it("an autonomous run follows its stage's gates as configured now", () => {
    const autonomous = { _autonomous: true, _stage: "build", _autonomyGates: { post_architect: false } };
    expect(tightenedRunSettings(run(autonomous))).toEqual([]);
    setRuntimeConfig({
      managedRepos: [REPO],
      approval: { post_architect: false },
      fix: { ...defaultFixConfig(), maxAttempts: 3 },
      autonomy: { repos: [REPO], stages: { build: { enter: "ready-for-agent", workflow: "", gates: { post_architect: true } } }, budget: {} },
    } as unknown as LastLightConfig);
    expect(tightenedRunSettings(run(autonomous))).toEqual(["approval is stricter"]);
  });

  it("continues under the stored values when settings only loosened", () => {
    setRuntimeConfig({ managedRepos: [REPO], approval: {}, fix: { ...defaultFixConfig(), maxAttempts: 10, maxCostUsd: null } } as unknown as LastLightConfig);
    expect(tightenedRunSettings(run())).toEqual([]);
  });

  it("a repo-won leaf the operator's new ceiling undercuts counts as tightened", () => {
    const record = { repo: REPO, defaultBranch: "main", treeSha: "t", fetchedAt: "", assets: [], warnings: [], applied: { fix: { maxAttempts: 2 } } };
    const twoAttempts = runSettingsOf({ approval: { post_architect: false }, fix: { ...defaultFixConfig(), maxAttempts: 2 }, dependencies: defaultDependenciesConfig(), review: defaultReviewConfig() });
    const r = { owner: "acme", repo: "widgets", context: { runSettings: twoAttempts, repoConfig: record } };
    expect(tightenedRunSettings(r)).toEqual([]);
    setRuntimeConfig({ managedRepos: [REPO], approval: { post_architect: false }, fix: { ...defaultFixConfig(), maxAttempts: 1 } } as unknown as LastLightConfig);
    expect(tightenedRunSettings(r)).toEqual(["fix.maxAttempts is stricter"]);
  });

  it("does not read an installation-scoped list that has not loaded as a revocation", () => {
    setRuntimeConfig({ managedRepos: [], fix: defaultFixConfig() } as unknown as LastLightConfig);
    expect(tightenedRunSettings({ owner: "acme", repo: "widgets", context: {} })).toEqual([]);
  });
});

describe("restore re-clamps the repo's leaves against the operator's current blocks", () => {
  const record: RepoConfigRunRecord = {
    repo: REPO,
    defaultBranch: "main",
    treeSha: "abc",
    fetchedAt: "",
    assets: [],
    warnings: [],
    applied: { fix: { maxAttempts: 2, localIterations: 1 }, dependencies: { autoMergeMaxImpact: "low" } },
  };

  it("keeps a repo leaf still inside the operator's ceiling", async () => {
    const { repoConfig } = await restoreRepoRunConfig(record, { fix: { ...defaultFixConfig(), maxAttempts: 5 } });
    expect(repoConfig.fix.maxAttempts).toBe(2);
    expect(repoConfig.fix.localIterations).toBe(1);
    expect(repoConfig.dependencies.autoMergeMaxImpact).toBe("low");
  });

  it("applies the operator's tighter value once the ceiling drops below the repo's leaf", async () => {
    const { repoConfig } = await restoreRepoRunConfig(record, {
      fix: { ...defaultFixConfig(), maxAttempts: 1, localIterations: 0 },
      dependencies: { ...defaultDependenciesConfig(), autoMergeMaxImpact: "none" },
    });
    expect(repoConfig.fix.maxAttempts).toBe(1);
    expect(repoConfig.fix.localIterations).toBe(0);
    expect(repoConfig.dependencies.autoMergeMaxImpact).toBe("none");
    expect(repoConfig.sources.fix.maxAttempts).toBe("default");
  });

  it("clampRepoPolicyLeaves answers nothing for nothing", () => {
    expect(clampRepoPolicyLeaves({}, { fix: defaultFixConfig(), dependencies: defaultDependenciesConfig(), review: defaultReviewConfig() })).toEqual({
      fix: {},
      dependencies: {},
      review: {},
    });
  });
});

describe("restore re-checks the repo's leaves against the operator's CURRENT repoConfig policy", () => {
  const record: RepoConfigRunRecord = {
    repo: REPO,
    defaultBranch: "main",
    treeSha: "abc",
    fetchedAt: "",
    assets: ["workflows/prompts/triage.md"],
    warnings: [],
    applied: {
      models: { architect: "anthropic/claude-pricey", default: "openai/gpt-cheap" },
      variants: { architect: "high" },
      approval: { post_architect: false },
      autonomyGates: { post_pr: false },
      disabled: { workflows: ["pr-review"] },
      fix: { maxAttempts: 2 },
      notifications: { "slack.channel": "#repo" },
      sandbox: "heavy",
    },
  };
  const operator = {
    models: { default: "op/model", architect: "op/model" },
    variants: {},
    approval: { post_architect: true },
    fix: { ...defaultFixConfig(), maxAttempts: 5 },
    resolveLayer: async () => ({ repo: REPO, defaultBranch: "main", treeSha: "abc", fetchedAt: "", root: tmpdir(), assets: [], warnings: [] }),
  };
  const withPolicy = (policy: Partial<RepoConfigPolicy>) =>
    setRuntimeConfig({ repoConfig: { ...defaultRepoConfigPolicy(), ...policy } } as unknown as LastLightConfig);
  afterEach(() => resetRuntimeConfigForTests());

  it("keeps every leaf, and the asset tree, while the policy still allows them", async () => {
    withPolicy({});
    const { repoConfig } = await restoreRepoRunConfig(record, operator);
    expect(repoConfig.models.architect).toBe("anthropic/claude-pricey");
    expect(repoConfig.variants.architect).toBe("high");
    expect(repoConfig.approval.post_architect).toBe(false);
    expect(repoConfig.autonomyGates).toEqual({ post_pr: false });
    expect(repoConfig.disabled.workflows).toEqual(["pr-review"]);
    expect(repoConfig.fix.maxAttempts).toBe(2);
    expect(repoConfig.notifications.slack.channel).toBe("#repo");
    expect(repoConfig.sandbox).toBe("heavy");
    expect(repoConfig.assetRoot).toBe(tmpdir());
  });

  it("drops every applied leaf and the asset tree once repoConfig is disabled", async () => {
    withPolicy({ enabled: false });
    const { repoConfig } = await restoreRepoRunConfig(record, operator);
    expect(repoConfig.models.architect).toBe("op/model");
    expect(repoConfig.variants.architect).toBeUndefined();
    expect(repoConfig.approval.post_architect).toBe(true);
    expect(repoConfig.autonomyGates).toEqual({});
    expect(repoConfig.disabled.workflows).toEqual([]);
    expect(repoConfig.fix.maxAttempts).toBe(5);
    expect(repoConfig.notifications.slack.channel).toBeNull();
    expect(repoConfig.sandbox).toBeUndefined();
    expect(repoConfig.assetRoot).toBeUndefined();
  });

  it("drops the leaves a narrowed allowKeys / allowedModels no longer admit, and the tree when allowAssets is off", async () => {
    withPolicy({ allowKeys: ["models", "fix"], allowedModels: ["openai/gpt-cheap"], allowAssets: false });
    const { repoConfig } = await restoreRepoRunConfig(record, operator);
    // allowedModels: the pricey model is out, the cheap one still in.
    expect(repoConfig.models.architect).toBe("op/model");
    expect(repoConfig.models.default).toBe("openai/gpt-cheap");
    // Keys no longer allowed follow the operator.
    expect(repoConfig.variants.architect).toBeUndefined();
    expect(repoConfig.approval.post_architect).toBe(true);
    expect(repoConfig.autonomyGates).toEqual({});
    expect(repoConfig.disabled.workflows).toEqual([]);
    expect(repoConfig.notifications.slack.channel).toBeNull();
    expect(repoConfig.sandbox).toBeUndefined();
    // Still allowed and within the ceiling.
    expect(repoConfig.fix.maxAttempts).toBe(2);
    expect(repoConfig.assetRoot).toBeUndefined();
  });
});

describe("admission cancels a run whose settings tightened", () => {
  it("cancels it with the reason on the row, dispatches nothing, and admits the next", async () => {
    const db = await makeTestDb();
    const dispatch = vi.fn(async (_run: { id: string }) => {});
    for (const id of ["run-a", "run-b"]) {
      await db.runs.createRun({
        id,
        workflowName: "issue-triage",
        triggerId: `acme/widgets#${id}`,
        owner: "acme",
        repo: "widgets",
        currentPhase: "triage",
        status: "queued",
        startedAt: new Date().toISOString(),
        engine: "durable",
      });
    }
    const admission = createAdmissionController({
      db,
      transports: { github: null as never, slackConnector: null },
      maxWorkflows: 4,
      maxQueueWaitMs: 3_600_000,
      durable: { engine: "durable", dispatch },
      settingsCheck: (run) => (run.id === "run-a" ? ["fix.maxAttempts is stricter"] : []),
    });
    await admission.admitNext();
    const a = await db.runs.getRun("run-a");
    expect(a?.status).toBe("cancelled");
    expect((a?.context as { error?: string }).error).toBe(`${SETTINGS_CHANGED}: fix.maxAttempts is stricter`);
    expect((await db.runs.getRun("run-b"))?.status).toBe("running");
    expect(dispatch.mock.calls.map(([r]) => r.id)).toEqual(["run-b"]);
  });

  it("admits a run whose settings check throws", async () => {
    const db = await makeTestDb();
    const dispatch = vi.fn(async (_run: { id: string }) => {});
    await db.runs.createRun({
      id: "run-c",
      workflowName: "issue-triage",
      triggerId: "acme/widgets#c",
      owner: "acme",
      repo: "widgets",
      currentPhase: "triage",
      status: "queued",
      startedAt: new Date().toISOString(),
      engine: "durable",
    });
    const admission = createAdmissionController({
      db,
      transports: { github: null as never, slackConnector: null },
      maxWorkflows: 4,
      maxQueueWaitMs: 3_600_000,
      durable: { engine: "durable", dispatch },
      settingsCheck: () => {
        throw new Error("boom");
      },
    });
    await admission.admitNext();
    expect((await db.runs.getRun("run-c"))?.status).toBe("running");
  });
});
