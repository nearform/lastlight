/**
 * `engine/issue-dispatch.ts`: the issue side of a dispatch's checkout, for the
 * durable branch of `dispatchWorkflow` (the YAML branch shares
 * `resolveDefaultBaseBranch`), and the docs placement a durable run's
 * executor config carries (`runAssetsConfig`, read back from the frozen vars).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import type { LoggerPort } from "lastlight-workflow-engine";
import {
  buildContextSnapshot,
  effectiveRunApproval,
  enrichIssueThread,
  gateIssueDispatch,
  hydrateIssueFacts,
  resolveDefaultBaseBranch,
  resolveIssueCheckout,
  type IssueCheckoutRequest,
} from "#src/engine/issue-dispatch.js";
import { loadConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import { DurableBridge } from "#src/workflows/durable/bridge.js";
import type { DurableRuntime } from "#src/workflows/durable/runtime.js";
import type { GitHubClient } from "#src/engine/github/github.js";
import type { StateDb } from "#src/state/db.js";
import { makeTestDb } from "../helpers/state-db.js";
import { runAssetsConfig } from "#src/workflows/durable/services.js";

const RUN_ID = "0123abcd-0000-4000-8000-000000000000";

const github = (impl: () => Promise<string> = async () => "trunk") => ({ getDefaultBranch: vi.fn(impl) });

const request = (over: Partial<IssueCheckoutRequest> = {}): IssueCheckoutRequest => ({
  workflowName: "demo",
  runId: RUN_ID,
  owner: "acme",
  repo: "widget",
  target: { kind: "github", number: 12 },
  issueTitle: "Add dark mode",
  prepopulateSynthBranch: true,
  config: { buildAssets: "repo", sandbox: "docker" },
  ...over,
});

describe("resolveDefaultBaseBranch", () => {
  it("reads the repo's default branch", async () => {
    const gh = github();
    expect(await resolveDefaultBaseBranch(gh, "acme", "widget")).toBe("trunk");
    expect(gh.getDefaultBranch).toHaveBeenCalledWith("acme", "widget");
  });

  it("falls back to main when the read fails", async () => {
    const gh = github(async () => {
      throw new Error("502");
    });
    expect(await resolveDefaultBaseBranch(gh, "acme", "widget")).toBe("main");
  });

  it("asks nothing without a client or a repo", async () => {
    const gh = github();
    expect(await resolveDefaultBaseBranch(null, "acme", "widget")).toBeUndefined();
    expect(await resolveDefaultBaseBranch(gh, "", "")).toBeUndefined();
    expect(gh.getDefaultBranch).not.toHaveBeenCalled();
  });
});

describe("resolveIssueCheckout", () => {
  it("synthesizes lastlight/N-<slug>, pre-clones it under the policy, and reads the default base", async () => {
    const gh = github();
    expect(await resolveIssueCheckout(request(), { github: gh })).toEqual({
      branch: "lastlight/12-add-dark-mode",
      prePopulateBranch: "lastlight/12-add-dark-mode",
      baseBranch: "trunk",
      issueDir: ".lastlight/issue-12",
      issueKey: "issue-12",
    });
  });

  it("does not pre-clone a synthesized branch without the policy", async () => {
    const out = await resolveIssueCheckout(request({ prepopulateSynthBranch: false }), { github: github() });
    expect(out.branch).toBe("lastlight/12-add-dark-mode");
    expect(out.prePopulateBranch).toBeUndefined();
  });

  it("lets the PR checkout's branch and base win, and reads no default branch", async () => {
    const gh = github();
    const out = await resolveIssueCheckout(request({ prePopulateBranch: "feature/x", baseBranch: "develop" }), { github: gh });
    expect(out).toMatchObject({ branch: "feature/x", prePopulateBranch: "feature/x", baseBranch: "develop" });
    expect(gh.getDefaultBranch).not.toHaveBeenCalled();
  });

  it("falls back to main when the default-branch read fails, and has no base without a client", async () => {
    const failing = github(async () => {
      throw new Error("boom");
    });
    expect((await resolveIssueCheckout(request(), { github: failing })).baseBranch).toBe("main");
    expect((await resolveIssueCheckout(request(), { github: null })).baseBranch).toBeUndefined();
  });

  it("keys a run with no issue number on the run id", async () => {
    const out = await resolveIssueCheckout(request({ target: undefined }), { github: null });
    expect(out.branch).toBe("lastlight/demo-0123abcd");
    expect(out.issueKey).toBe("demo-0123abcd");
    expect(out.issueDir).toBe(".lastlight/demo-0123abcd");
  });

  it("keys a Jira ticket's run on the ticket, so its re-runs share a branch and docs (#501)", async () => {
    const out = await resolveIssueCheckout(request({ target: { kind: "jira", site: "acme.atlassian.net", key: "KAN-7" } }), { github: null });
    expect(out.branch).toBe("lastlight/jira-kan-7");
    expect(out.issueKey).toBe("jira-kan-7");
    expect(out.issueDir).toBe(".lastlight/jira-kan-7");
  });

  it("relocates server-mode docs to the workspace root for a pre-cloned run on a whole-workspace backend", async () => {
    const server = { buildAssets: "server" as const, sandbox: "docker" as const };
    expect((await resolveIssueCheckout(request({ config: server }), { github: null })).issueDir).toBe("../.lastlight/issue-12");
    // gondolin mounts only cwd; no pre-clone means cwd is the workspace root.
    expect((await resolveIssueCheckout(request({ config: { ...server, sandbox: "gondolin" } }), { github: null })).issueDir).toBe(
      ".lastlight/issue-12",
    );
    expect(
      (await resolveIssueCheckout(request({ config: server, prepopulateSynthBranch: false }), { github: null })).issueDir,
    ).toBe(".lastlight/issue-12");
  });
});

describe("runAssetsConfig (a durable run's docs placement, from its frozen vars)", () => {
  const vars = { owner: "acme", repo: "widget", issueNumber: 12, issueDir: "../.lastlight/issue-12" };

  it("server mode: the store key and the relocation, read off issueDir", () => {
    expect(runAssetsConfig({ buildAssets: "server" }, "demo", RUN_ID, vars)).toEqual({
      buildAssetsKey: { owner: "acme", repo: "widget", issueKey: "issue-12" },
      buildAssetsRelocated: true,
    });
    expect(
      runAssetsConfig({ buildAssets: "server" }, "demo", RUN_ID, { owner: "acme", repo: "widget", prNumber: 7, issueDir: ".lastlight/issue-7" }),
    ).toEqual({ buildAssetsKey: { owner: "acme", repo: "widget", issueKey: "issue-7" }, buildAssetsRelocated: false });
  });

  it("repo mode: the run's own notes dir", () => {
    expect(runAssetsConfig({ buildAssets: "repo" }, "demo", RUN_ID, { ...vars, issueDir: ".lastlight/issue-12" })).toEqual({
      notesDir: ".lastlight/issue-12",
    });
  });

  it("server mode: a Jira ticket's run keys the store on the ticket", () => {
    expect(
      runAssetsConfig({ buildAssets: "server" }, "build", RUN_ID, {
        owner: "acme",
        repo: "widget",
        issueNumber: 0,
        triggerId: "jira:acme.atlassian.net:KAN-7",
        issueDir: "../.lastlight/jira-kan-7",
      }),
    ).toEqual({ buildAssetsKey: { owner: "acme", repo: "widget", issueKey: "jira-kan-7" }, buildAssetsRelocated: true });
  });

  it("nothing for a run dispatch gave no issueDir", () => {
    expect(runAssetsConfig({ buildAssets: "server" }, "demo", RUN_ID, { owner: "acme" })).toEqual({});
  });
});

describe("enrichIssueThread", () => {
  const thread = (body = "The body.", comments = [{ user: "carol", body: "Retries matter.", createdAt: "2026-01-01T00:00:00Z" }, { user: "dan", body: "  ", createdAt: "x" }]) => ({
    getIssueBody: vi.fn(async () => body),
    listIssueComments: vi.fn(async () => comments),
  });
  const clean = vi.fn(async () => ({ flagged: false }));

  it("joins the real body and the non-empty comments, screened in ONE call", async () => {
    const gh = thread();
    const screen = vi.fn(async () => ({ flagged: false }));
    const out = await enrichIssueThread(gh as never, { owner: "acme", repo: "widget", issueNumber: 12 }, { screen });
    expect(out).toBe("# Issue body\n\nThe body.\n\n# Issue thread (oldest → newest)\n\n--- @carol (2026-01-01T00:00:00Z) ---\nRetries matter.");
    expect(screen).toHaveBeenCalledTimes(1);
    expect(screen).toHaveBeenCalledWith(out);
    expect(gh.getIssueBody).toHaveBeenCalledWith("acme", "widget", 12);
  });

  it("prefixes a flagged blob with the screener's warning", async () => {
    const out = await enrichIssueThread(thread() as never, { owner: "acme", repo: "widget", issueNumber: 12 }, { screen: async () => ({ flagged: true, reason: "ignore previous" }) });
    expect(out).toMatch(/^\[lastlight-flag: potential prompt injection — ignore previous\]\n\n# Issue body/);
  });

  it("nothing to fetch, nothing fetched, or a failed read: undefined (the run keeps the envelope's context)", async () => {
    const gh = thread();
    expect(await enrichIssueThread(gh as never, { owner: "acme", repo: "widget" }, { screen: clean })).toBeUndefined();
    expect(await enrichIssueThread(null, { owner: "acme", repo: "widget", issueNumber: 12 }, { screen: clean })).toBeUndefined();
    expect(gh.getIssueBody).not.toHaveBeenCalled();
    expect(await enrichIssueThread(thread("", []) as never, { owner: "acme", repo: "widget", issueNumber: 12 }, { screen: clean })).toBeUndefined();
    const broken = { getIssueBody: vi.fn(async () => { throw new Error("502"); }), listIssueComments: vi.fn(async () => []) };
    expect(await enrichIssueThread(broken as never, { owner: "acme", repo: "widget", issueNumber: 12 }, { screen: clean })).toBeUndefined();
    expect(clean).not.toHaveBeenCalled();
  });
});

describe("buildContextSnapshot for a Jira ticket", () => {
  const base = { owner: "acme", repo: "widget", sender: "Alice", branch: "lastlight/jira-kan-7", issueTitle: "Add dark mode" };

  it("names the ticket, not an issue, and labels its text (the router's read, as issueBody) as the ticket's", () => {
    const out = buildContextSnapshot({ ...base, target: { kind: "jira", site: "acme.atlassian.net", key: "KAN-7" }, issueBody: "Jira ticket KAN-7: Add dark mode", commentBody: "@bot build" });
    expect(out).toContain("Ticket and its latest comments:");
    expect(out).toContain("Repo: acme/widget\nJira ticket: KAN-7");
    expect(out).toMatch(/Ticket title:\n<<<USER_CONTENT_UNTRUSTED source="jira-ticket-title">>>\nAdd dark mode\n/);
    expect(out).toContain('source="jira-ticket"');
    expect(out).toContain('source="jira-comment"');
    expect(out).not.toMatch(/Issue (title|body)|github-/);
  });

  it("a GitHub issue's snapshot names the issue and wraps its title", () => {
    const out = buildContextSnapshot({ ...base, target: { kind: "github", number: 42 }, combinedContext: "thread" });
    expect(out).toContain("Repo: acme/widget#42");
    expect(out).toMatch(/Issue title:\n<<<USER_CONTENT_UNTRUSTED source="github-issue-title">>>\nAdd dark mode\n/);
    expect(out).toContain('source="github-issue-thread"');
  });
});

describe("gateIssueDispatch (the build/stage gate, both branches)", () => {
  const REPO = "acme/widget";
  let db: StateDb;
  let overlayDir: string;
  const github = () =>
    ({ addLabels: vi.fn(async () => {}), removeLabel: vi.fn(async () => {}), postComment: vi.fn(async () => 1) }) as unknown as GitHubClient;
  const stageContext = (issueNumber = 12, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    repo: REPO,
    issueNumber,
    labels: ["ready-for-agent"],
    _addedLabel: "ready-for-agent",
    _routeKey: "github.issue_labeled",
    _stage: "build",
    ...over,
  });
  const useConfig = (yaml: string) => {
    writeFileSync(join(overlayDir, "config.yaml"), yaml);
    loadConfig();
  };

  beforeEach(async () => {
    db = await makeTestDb();
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS"]) vi.stubEnv(k, "");
    overlayDir = mkdtempSync(join(tmpdir(), "issue-gate-"));
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayDir);
    useConfig(`autonomy:\n  repos:\n    - "${REPO}"\n  stages:\n    build:\n      gates:\n        post_architect: true\n        post_reviewer: false\n`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
  });

  it("passes a non-stage dispatch through untouched, without consulting the gate", async () => {
    const gate = vi.fn();
    const context: Record<string, unknown> = { repo: REPO, issueNumber: 12 };
    expect(await gateIssueDispatch({ context, repo: REPO }, { db, github: github(), gate })).toEqual({ decision: "dispatch", gated: false });
    expect(gate).not.toHaveBeenCalled();
    expect(context).toEqual({ repo: REPO, issueNumber: 12 });
  });

  it("dispatches a stage dispatch: stamps `_autonomous` and the stage's gates (true AND false leaves, as the gate returns them)", async () => {
    const context = stageContext();
    expect(await gateIssueDispatch({ context, repo: REPO }, { db, github: github() })).toEqual({ decision: "dispatch", gated: true });
    expect(context._autonomous).toBe(true);
    expect(context._autonomyGates).toEqual({ post_architect: true, post_reviewer: false });
  });

  it("hands the gate the dispatch's facts (route by trigger type, the added label, bot sender)", async () => {
    const gate = vi.fn(async () => ({ decision: "dispatch" as const, reason: "ready: x" }));
    const context = stageContext(7, { _triggerType: "cron", _senderIsBot: true });
    await gateIssueDispatch({ context, repo: REPO }, { db, github: github(), gate });
    expect(gate).toHaveBeenCalledWith(
      { repo: REPO, issueNumber: 7, labels: ["ready-for-agent"], addedLabel: "ready-for-agent", route: "sweep", senderIsBot: true, stage: "build" },
      expect.anything(),
    );
    // No gates returned: only the autonomy mark.
    expect(context._autonomous).toBe(true);
    expect(context._autonomyGates).toBeUndefined();
  });

  it("skips (and stamps nothing) when the gate refuses: a repo not opted into autonomy", async () => {
    useConfig("autonomy:\n  repos: []\n");
    const context = stageContext();
    const r = await gateIssueDispatch({ context, repo: REPO }, { db, github: github() });
    expect(r).toMatchObject({ decision: "skip", reason: expect.stringMatching(/^not-autonomous:/) });
    expect(context._autonomous).toBeUndefined();
  });

  it("fails CLOSED on an unknown stage, and on a labeled-route dispatch that carries no stage name", async () => {
    const unknown = await gateIssueDispatch({ context: stageContext(12, { _stage: "deploy" }), repo: REPO }, { db, github: github() });
    expect(unknown).toMatchObject({ decision: "skip", reason: expect.stringMatching(/^unknown-stage:/) });
    const nameless = stageContext(12);
    delete nameless._stage;
    const r = await gateIssueDispatch({ context: nameless, repo: REPO }, { db, github: github() });
    expect(r).toMatchObject({ decision: "skip", reason: expect.stringMatching(/^unknown-stage:/) });
  });

  it("a LIVE DURABLE build row (as the bridge enqueues it) holds the in-flight lock and the concurrency ceiling for the next dispatch", async () => {
    useConfig(`autonomy:\n  repos:\n    - "${REPO}"\n  budget:\n    maxConcurrentBuilds: 1\n`);
    // The first dispatch crosses the gate, then the durable branch enqueues its
    // row: `queued`, engine `durable`, keyed `owner/repo#N`, the build gate's
    // marks on its context (server.ts's durable branch).
    const first = stageContext(12);
    expect((await gateIssueDispatch({ context: first, repo: REPO }, { db, github: github() })).decision).toBe("dispatch");
    const def = defineWorkflow({ name: "build", version: "1", options: z.object({}), policy: { gitAccess: "repo-write", workspace: "per-target-recreate" }, run: async () => ({ success: true, summary: "ok" }) });
    const bridge = new DurableBridge(db, { definition: () => def } as unknown as DurableRuntime);
    await bridge.enqueue({
      id: "durable-build-1",
      workflow: "build",
      triggerId: `${REPO}#12`,
      owner: "acme",
      repo: "widget",
      issueNumber: 12,
      vars: {},
      context: { _stage: "build", _autonomous: first._autonomous, _autonomyGates: first._autonomyGates as Record<string, boolean> },
    });
    const row = await db.runs.getRun("durable-build-1");
    expect(row).toMatchObject({ engine: "durable", status: "queued", workflowName: "build" });

    // The same issue again: the live durable row is the in-flight lock.
    const again = await gateIssueDispatch({ context: stageContext(12), repo: REPO }, { db, github: github() });
    expect(again).toMatchObject({ decision: "skip", reason: expect.stringMatching(/^run-in-flight:/) });
    // Another issue: the durable row counts as an autonomous build in flight.
    const other = await gateIssueDispatch({ context: stageContext(13), repo: REPO }, { db, github: github() });
    expect(other).toMatchObject({ decision: "skip", reason: expect.stringMatching(/^concurrency-exhausted:/) });

  });
});

describe("effectiveRunApproval", () => {
  it("lays the stage's gates over the base, true AND false; no stage gates: the base by identity", () => {
    const base = { post_architect: false, post_reviewer: true };
    const auto = { _stage: "build", _autonomous: true };
    expect(effectiveRunApproval(base, {})).toBe(base);
    expect(effectiveRunApproval(base, auto)).toBe(base);
    expect(effectiveRunApproval(base, { ...auto, _autonomyGates: { post_reviewer: false } })).toEqual({
      post_architect: false,
      post_reviewer: false,
    });
    expect(effectiveRunApproval(base, { ...auto, _autonomyGates: { post_architect: true } })).toEqual({
      post_architect: true,
      post_reviewer: true,
    });
    expect(effectiveRunApproval(undefined, { ...auto, _autonomyGates: { post_architect: true } })).toEqual({
      post_architect: true,
    });
  });

  it("operator approval true + stage false: the autonomous run is off, a human's build stays on", () => {
    // The mirevue-www case: plan approval on `@bot build`, none for the pipeline.
    const operator = { post_architect: true };
    const stage = { _stage: "build", _autonomous: true, _autonomyGates: { post_architect: false } };
    expect(effectiveRunApproval(operator, stage)?.post_architect).toBe(false);
    expect(effectiveRunApproval(operator, {})?.post_architect).toBe(true);
  });

  it("the repo's autonomy.gates go last, over the operator's stage gates", () => {
    const stage = { _stage: "build", _autonomous: true, _autonomyGates: { post_architect: false } };
    expect(effectiveRunApproval({ post_architect: true }, stage, { post_architect: true })).toEqual({
      post_architect: true,
    });
    // …and clear a stage gate just as well.
    expect(
      effectiveRunApproval({}, { _autonomous: true, _autonomyGates: { post_reviewer: true } }, { post_reviewer: false }),
    ).toEqual({ post_reviewer: false });
  });

  it("ignores the repo's autonomy.gates for a non-autonomous run", () => {
    const base = { post_architect: true };
    expect(effectiveRunApproval(base, {}, { post_architect: false })).toBe(base);
    expect(effectiveRunApproval(base, undefined, { post_architect: false })).toBe(base);
  });

  it("applies the repo's autonomy.gates to an autonomous run whose stage sets no gates", () => {
    expect(effectiveRunApproval({ post_architect: true }, { _autonomous: true }, { post_architect: false })).toEqual({
      post_architect: false,
    });
  });

  it("drops non-boolean leaves from both autonomy layers", () => {
    const base = { post_architect: true };
    expect(
      effectiveRunApproval(base, { _autonomous: true, _autonomyGates: { post_architect: "no" } }, {
        post_architect: 1 as unknown as boolean,
      }),
    ).toBe(base);
  });
});

describe("hydrateIssueFacts (every trigger gives a run the same issue vars)", () => {
  const issue = { title: "Login loops", body: "Redirects forever.", labels: [{ name: "bug" }, "needs-triage", { name: "" }] };
  const client = (impl: () => Promise<unknown> = async () => issue) => ({ getIssue: vi.fn(impl) });
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => log } as unknown as LoggerPort & { warn: ReturnType<typeof vi.fn> };
  const hydrate = (context: Record<string, unknown>, gh: ReturnType<typeof client> | null = client()) =>
    hydrateIssueFacts(gh as unknown as Pick<GitHubClient, "getIssue">, { owner: "acme", repo: "widget", context, workflowName: "issue-triage" }, { log });

  it("a CLI/cron dispatch (repo + number only) reads the title, body and labels", async () => {
    const gh = client();
    const context: Record<string, unknown> = { repo: "acme/widget", issueNumber: 9 };
    await hydrate(context, gh);
    expect(gh.getIssue).toHaveBeenCalledWith("acme", "widget", 9);
    expect(context).toMatchObject({ title: "Login loops", body: "Redirects forever.", labels: ["bug", "needs-triage"] });
  });

  it("a webhook dispatch that carries all three reads nothing", async () => {
    const gh = client();
    await hydrate({ issueNumber: 9, title: "t", body: "", labels: [] }, gh);
    await hydrate({ issueNumber: 9, issueTitle: "t", issueBody: "b", issueLabels: ["x"] }, gh);
    expect(gh.getIssue).not.toHaveBeenCalled();
  });

  it("fills only what is missing: a comment route's body (its comment) is kept", async () => {
    const context: Record<string, unknown> = { issueNumber: 9, title: "from webhook", body: "the comment" };
    await hydrate(context);
    expect(context).toMatchObject({ title: "from webhook", body: "the comment", labels: ["bug", "needs-triage"] });
  });

  it("leaves a PR dispatch, a run with no issue, and a client-less host alone", async () => {
    const gh = client();
    await hydrate({ issueNumber: 9, prNumber: 9 }, gh);
    await hydrate({ repo: "acme/widget" }, gh);
    expect(gh.getIssue).not.toHaveBeenCalled();
    const context: Record<string, unknown> = { issueNumber: 9 };
    await hydrate(context, null);
    expect(context).toEqual({ issueNumber: 9 });
  });

  it("a failed read warns and leaves the context as it was, never throwing", async () => {
    const context: Record<string, unknown> = { issueNumber: 9 };
    await expect(hydrate(context, client(async () => Promise.reject(new Error("404"))))).resolves.toBeUndefined();
    expect(context).toEqual({ issueNumber: 9 });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("Could not read the issue"), expect.objectContaining({ issueNumber: 9 }));
  });
});
