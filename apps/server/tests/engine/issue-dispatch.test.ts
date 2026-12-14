/**
 * `engine/issue-dispatch.ts`: the issue side of a dispatch's checkout, for the
 * durable branch of `dispatchWorkflow` (the YAML branch shares
 * `resolveDefaultBaseBranch`), and the docs placement a durable run's
 * executor config carries (`runAssetsConfig`, read back from the frozen vars).
 */
import { describe, expect, it, vi } from "vitest";
import { enrichIssueThread, resolveDefaultBaseBranch, resolveIssueCheckout, type IssueCheckoutRequest } from "#src/engine/issue-dispatch.js";
import { runAssetsConfig } from "#src/workflows/durable/services.js";

const RUN_ID = "0123abcd-0000-4000-8000-000000000000";

const github = (impl: () => Promise<string> = async () => "trunk") => ({ getDefaultBranch: vi.fn(impl) });

const request = (over: Partial<IssueCheckoutRequest> = {}): IssueCheckoutRequest => ({
  workflowName: "demo",
  runId: RUN_ID,
  owner: "acme",
  repo: "widget",
  number: 12,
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
    const out = await resolveIssueCheckout(request({ number: undefined }), { github: null });
    expect(out.branch).toBe("lastlight/demo-0123abcd");
    expect(out.issueKey).toBe("demo-0123abcd");
    expect(out.issueDir).toBe(".lastlight/demo-0123abcd");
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
