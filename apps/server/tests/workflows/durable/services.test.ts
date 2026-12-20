/**
 * Core's durable services (#435 Phase 1 PR 3, slice 2b): prompt snapshots,
 * git access from the definition's policy, the sandbox-session port, and the
 * skill-bundle key a `:`-separated step name stages into.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionFinish, NewExecution } from "lastlight-workflow-engine";
import { skillBundleKey } from "#src/engine/executors/shared.js";
import { FakeSandbox } from "#src/sandbox/sandbox.js";
import { MemoryBlobStore } from "#src/storage/memory-blob-store.js";
import { durableGitAccess, durableTaskId, workspaceRepoKey } from "#src/workflows/durable/git-access.js";
import { githubAuthEnvFrom } from "#src/engine/executors/shared.js";
import { promptSnapshotKey, promptSnapshots, scriptSnapshotKey, scriptSnapshots } from "#src/workflows/durable/prompts.js";
import { sandboxSessionPort } from "#src/workflows/durable/sessions.js";
import { createWorkflowServices } from "#src/workflows/durable/services.js";
import { definition as buildDefinition } from "#workflows/build.js";
import { claudeCodePromptContext } from "#src/engine/claude-code/model-ref.js";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";

describe("prompt snapshots (decision 20)", () => {
  it("a run keeps the text it first used; a new run gets the current text", async () => {
    const store = new MemoryBlobStore();
    let text = "v1 prompt";
    const prompts = promptSnapshots(store, () => text);
    expect(await prompts.load("run-a", "prompts/review.md")).toBe("v1 prompt");
    text = "v2 prompt"; // a release edits the prompt while run-a is parked
    expect(await prompts.load("run-a", "prompts/review.md")).toBe("v1 prompt");
    expect(await prompts.load("run-b", "prompts/review.md")).toBe("v2 prompt");
  });

  it("stores the snapshot under the run's own prefix, keyed by the logical path", async () => {
    const store = new MemoryBlobStore();
    await promptSnapshots(store, () => "x").load("run-a", "prompts/a.md");
    expect(await store.list("runs/run-a/")).toEqual([`runs/run-a/${promptSnapshotKey("prompts/a.md")}`]);
  });
});

describe("script snapshots", () => {
  it("a parked run keeps the script it first ran, under runs/<runId>/scripts/", async () => {
    const store = new MemoryBlobStore();
    let text = "echo v1";
    const scripts = scriptSnapshots(store, () => text);
    expect(await scripts.load("run-a", "build/guardrails-gate.sh")).toBe("echo v1");
    text = "echo v2"; // a release edits the script while run-a is parked
    expect(await scripts.load("run-a", "build/guardrails-gate.sh")).toBe("echo v1");
    expect(await scripts.load("run-b", "build/guardrails-gate.sh")).toBe("echo v2");
    expect(scriptSnapshotKey("build/guardrails-gate.sh")).toMatch(/^scripts\/[0-9a-f]{64}$/);
    expect(await store.list("runs/run-a/")).toEqual([`runs/run-a/${scriptSnapshotKey("build/guardrails-gate.sh")}`]);
  });
});

describe("durableGitAccess", () => {
  const vars = {
    owner: "acme",
    repo: "widgets",
    branch: "lastlight/7-x",
    prePopulateBranch: "lastlight/7-x",
    headFetchRef: "",
    baseBranch: "main",
  };

  it("derives the access from the definition's policy and the run's vars", () => {
    expect(
      durableGitAccess({ policy: { gitAccess: "repo-write", workspace: "per-target-recreate" }, runId: "wr-1", vars }),
    ).toEqual({
      owner: "acme",
      repo: "widgets",
      profile: "repo-write",
      prePopulateBranch: "lastlight/7-x",
      runBranch: "lastlight/7-x",
      baseBranch: "main",
      headFetchRef: undefined,
      runId: "wr-1",
      shallow: false,
      recreateFromBase: true,
    });
  });

  it("the step's profile wins, and clone depth follows it", () => {
    const access = durableGitAccess({
      policy: { gitAccess: "repo-write", workspace: "per-run" },
      runId: "wr-1",
      vars,
      profile: "read",
    });
    expect(access.profile).toBe("read");
    expect(access.shallow).toBe(true);
    expect(access.recreateFromBase).toBe(false);
  });
});

describe("durableGitAccess — the bound pull request", () => {
  it("binds the run's PR number, and nothing when the vars carry none or a malformed one", () => {
    const policy = { gitAccess: "repo-write", workspace: "per-target-reuse" } as const;
    const base = { owner: "acme", repo: "widgets" };
    expect(durableGitAccess({ policy, runId: "r", vars: { ...base, prNumber: 42 } }).boundPullNumber).toBe(42);
    expect(durableGitAccess({ policy, runId: "r", vars: { ...base, prNumber: "42" } }).boundPullNumber).toBe(42);
    for (const prNumber of [0, -1, 1.5, "42 ", "x", ""]) {
      expect(durableGitAccess({ policy, runId: "r", vars: { ...base, prNumber } }).boundPullNumber).toBeUndefined();
    }
    expect(durableGitAccess({ policy, runId: "r", vars: base }).boundPullNumber).toBeUndefined();
  });

  it("the merge-target list reaches an in-process agent with its credentials", () => {
    expect(githubAuthEnvFrom({ GITHUB_TOKEN: "t", AGENTIC_PI_MERGE_TARGETS: "acme/widgets#42", OTHER: "x" })).toEqual({
      GITHUB_TOKEN: "t",
      AGENTIC_PI_MERGE_TARGETS: "acme/widgets#42",
    });
  });
});

describe("durableTaskId — a Jira ticket (#501)", () => {
  const RUN = "0123abcd-0000-4000-8000-000000000000";
  const KAN7 = { kind: "jira", site: "acme.atlassian.net", key: "KAN-7" } as const;
  const KEY = workspaceRepoKey("acme", "widgets");

  it("a per-target workspace keys on the ticket, so a re-run lands on the same directory", () => {
    expect(
      durableTaskId({ policy: { gitAccess: "repo-write", workspace: "per-target-recreate" }, workflow: "build", owner: "acme", repo: "widgets", target: KAN7, runId: RUN }),
    ).toBe(`${KEY}-jira-kan-7-build`);
  });

  it("a per-run workspace still gets its own directory, named after the ticket", () => {
    expect(durableTaskId({ policy: { gitAccess: "issues-write", workspace: "per-run" }, workflow: "explore", owner: "acme", repo: "widgets", target: KAN7, runId: RUN })).toBe(
      `${KEY}-jira-kan-7-explore-0123abcd`,
    );
  });

  it("a GitHub number keeps its names: per target, and the fix family's shared workspace", () => {
    const issue = { kind: "github", number: 42 } as const;
    expect(durableTaskId({ policy: { gitAccess: "repo-write", workspace: "per-target-recreate" }, workflow: "build", owner: "acme", repo: "widgets", target: issue, runId: RUN })).toBe(
      `${KEY}-42-build`,
    );
    expect(
      durableTaskId({ policy: { gitAccess: "repo-write", workspace: "per-target-reuse", prFixShaped: true }, workflow: "pr-fix", owner: "acme", repo: "widgets", target: issue, runId: RUN }),
    ).toBe(`${KEY}-42-fix`);
  });
});

describe("durableTaskId — the workspace key names the owner as well as the repo", () => {
  const RUN = "0123abcd-0000-4000-8000-000000000000";
  const issue = { kind: "github", number: 7 } as const;
  const shapes = [
    { gitAccess: "repo-write", workspace: "per-target-reuse", prFixShaped: true },
    { gitAccess: "repo-write", workspace: "per-target-reuse" },
    { gitAccess: "issues-write", workspace: "per-run" },
  ] as const;
  const key = (owner: string, repo: string, policy: (typeof shapes)[number]) =>
    durableTaskId({ policy, workflow: "pr-review", owner, repo, target: issue, runId: RUN });

  it.each(shapes)("same-named repos under different owners never share a checkout (%o)", (policy) => {
    expect(key("acme", "app", policy)).not.toBe(key("other-org", "app", policy));
    // Slugging alone would fold these together (`a-b-c`); the hash keeps them apart.
    expect(key("a-b", "c", policy)).not.toBe(key("a", "b-c", policy));
  });

  it("is stable for one repository, ignoring the case GitHub ignores", () => {
    expect(key("Acme", "App", shapes[0])).toBe(key("acme", "app", shapes[0]));
  });

  it("stays one path segment of safe characters", () => {
    expect(workspaceRepoKey("acme", "my.repo_x")).toMatch(/^[a-z0-9_.-]+$/);
    expect(workspaceRepoKey("acme", "x".repeat(200)).length).toBeLessThanOrEqual(80);
  });
});

describe("sandboxSessionPort", () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ll-durable-session-"));
  });
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

  it("passes each turn's signal and timeout through, and records usage against the run on close", async () => {
    const fake = new FakeSandbox({
      events: [{ type: "agent_end", messages: [] }],
      usage: { cpuSeconds: 2, peakMemoryBytes: 1024 },
    });
    const rows: Array<{ start: NewExecution; finish?: ExecutionFinish }> = [];
    const store = {
      executions: {
        recordStart: async (row: NewExecution) => void rows.push({ start: row }),
        recordFinish: async (id: string, finish: ExecutionFinish) => {
          const row = rows.find((r) => r.start.id === id);
          if (row) row.finish = finish;
        },
      },
    } as never;
    const port = sandboxSessionPort({ workflowName: "pr-review", store, sandboxFactory: fake.asFactory() });
    const config = { sandbox: "none" as const, stateDir, sessionsDir: join(stateDir, "sessions") };
    const handle = await port.open({ runId: "wr-9", name: "sites", config, opts: { taskId: "t-9" } });
    const signal = new AbortController().signal;
    await handle.runAgent("look", config, { signal, timeoutSeconds: 42 });
    expect(fake.receivedAgentOpts?.signal).toBe(signal);
    expect(fake.receivedAgentOpts?.timeoutSeconds).toBe(42);
    await handle.close();
    expect(fake.disposed).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0].start).toMatchObject({ skill: "pr-review:sites:sandbox", workflowRunId: "wr-9", triggerId: "wr-9" });
    expect(rows[0].finish).toMatchObject({ success: true, stopReason: "resource_usage", cpuSeconds: 2 });
  });

  it("a provision failure rejects the open", async () => {
    const fake = new FakeSandbox({ throwOnProvision: "no docker" });
    const port = sandboxSessionPort({ workflowName: "w", sandboxFactory: fake.asFactory() });
    await expect(
      port.open({ runId: "wr-1", name: "s", config: { sandbox: "none", stateDir }, opts: {} }),
    ).rejects.toThrow(/no docker/);
  });
});

describe("a durable sandbox session's closing checkpoint", () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ll-durable-session-cp-"));
  });
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

  it("is taken after the session's sandbox is disposed, never while it is live", async () => {
    const order: string[] = [];
    const seed = join(stateDir, "seed");
    execFileSync("git", ["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, "a.txt"), "a\n");
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    execFileSync("git", ["-C", seed, "add", "-A"], { env: gitEnv });
    execFileSync("git", ["-C", seed, "commit", "-q", "-m", "base"], { env: gitEnv });
    /** A sandbox whose dispose, like docker's, stops it and leaves the host checkout. */
    class CheckoutSandbox extends FakeSandbox {
      override async provision(pre?: Parameters<FakeSandbox["provision"]>[0]) {
        const res = await super.provision(pre);
        execFileSync("git", ["clone", "-q", seed, res.hostAgentCwd]);
        return res;
      }
      override dispose(): void {
        this.disposed = true;
        order.push("dispose");
      }
    }
    const fake = new CheckoutSandbox({ events: [{ type: "agent_end", messages: [] }] });
    fake.repoSubdir = "repo";
    const blobs = new MemoryBlobStore();
    const put = blobs.put.bind(blobs);
    blobs.put = async (key, body) => {
      if (key.includes("checkpoints/")) order.push("checkpoint");
      return put(key, body);
    };
    const config = { sandbox: "none" as const, stateDir, sessionsDir: join(stateDir, "sessions"), repoSubdir: "repo" };
    const services = createWorkflowServices(
      {
        def: buildDefinition as unknown as WorkflowDefinition,
        config,
        assets: { loadPromptTemplate: () => "", resolveSkillPaths: () => [] },
        blobs,
        sandboxFactory: (backend, opts) => {
          const f = fake.asFactory()(backend, opts);
          fake.repoSubdir = "repo";
          return f;
        },
      },
      { runId: "wr-cp", vars: {} },
    );
    const handle = await services.sessions!.open({ runId: "wr-cp", name: "s", config, opts: { taskId: "t-cp" } });
    writeFileSync(join(handle.hostAgentCwd!, "a.txt"), "edited in the session\n");
    await handle.close();
    expect(order[0]).toBe("dispose");
    expect(order).toContain("checkpoint");
  });
});

describe("skillBundleKey", () => {
  const key = (phaseName: string) => skillBundleKey({ telemetry: { phaseName } });

  it("keeps a YAML phase name exactly", () => {
    expect(key("reviewer_fix_1")).toBe("reviewer_fix_1");
    expect(key("site-review_branch_api")).toBe("site-review_branch_api");
  });

  it("gives `:`-separated step names that sanitise alike their own directories", () => {
    expect(key("a:b_c")).not.toBe(key("a_b:c"));
    expect(key("a:b_c")).toMatch(/^a_b_c-[0-9a-f]{8}$/);
  });
});

const DONE = { success: true, output: "", turns: 0, durationMs: 0 };

describe("promptContext (the retired YAML runner's promptContextFor)", () => {
  const services = (externalizeArtifacts: boolean) =>
    createWorkflowServices(
      {
        def: buildDefinition as unknown as WorkflowDefinition,
        config: { sandbox: "none" },
        assets: { loadPromptTemplate: () => "", resolveSkillPaths: () => [] },
        agent: { runAgent: async () => DONE, runCommand: async () => DONE },
      },
      { runId: "wr-1", vars: { externalizeArtifacts } },
    );

  it("a claude-code model gets the publish facts for the run's frozen build-assets mode; any other model nothing", () => {
    const claude = "claude-code/claude-opus-5-5";
    expect(services(false).promptContext?.(claude)).toEqual(claudeCodePromptContext(claude, "repo"));
    expect(services(false).promptContext?.(claude)).toMatchObject({ hostPublishesArtifacts: true });
    expect(services(true).promptContext?.(claude)).toEqual(claudeCodePromptContext(claude, "server"));
    expect(services(true).promptContext?.(claude)).toMatchObject({ hostPublishesArtifacts: false });
    expect(services(false).promptContext?.("anthropic/claude-sonnet-5-5")).toEqual({});
    expect(services(false).promptContext?.(undefined)).toEqual({});
  });
});
