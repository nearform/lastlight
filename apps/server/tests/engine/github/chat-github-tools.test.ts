/**
 * The chat agent's read-only GitHub tools stay inside the managed-repo
 * allowlist: every owner/repo tool asks the scope before it calls GitHub, and a
 * search must be scoped by qualifiers that are themselves inside the list. The
 * scope is the real `managed-repos.ts` state (as `src/server.ts` wires it), so
 * these also pin that a dashboard or webhook change applies to the next call.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const calls: { method: string; args: Record<string, unknown> }[] = [];

/** A stand-in Octokit: records each REST call and answers with a minimal shape. */
function fakeOctokit() {
  const rec = (method: string, data: unknown) => async (args: Record<string, unknown>) => {
    calls.push({ method, args });
    return { data };
  };
  return {
    rest: {
      repos: {
        get: rec("repos.get", { full_name: "x", default_branch: "main", topics: [] }),
        getContent: rec("repos.getContent", { path: "README.md", size: 2, content: Buffer.from("hi").toString("base64") }),
        listCommits: rec("repos.listCommits", []),
      },
      issues: {
        get: rec("issues.get", { number: 1, title: "t", state: "open", labels: [] }),
        listComments: rec("issues.listComments", []),
        listForRepo: rec("issues.listForRepo", []),
      },
      pulls: {
        get: rec("pulls.get", { number: 1, title: "t", state: "open", head: { ref: "h" }, base: { ref: "main" } }),
        list: rec("pulls.list", []),
      },
      search: {
        issuesAndPullRequests: rec("search.issues", { total_count: 0, items: [] }),
        code: rec("search.code", { total_count: 0, items: [] }),
      },
    },
  };
}

vi.mock("#src/engine/github/github-app-client.js", async (importActual) => {
  const actual = await importActual<typeof import("#src/engine/github/github-app-client.js")>();
  return { ...actual, githubTokenClient: () => fakeOctokit(), githubAppClient: () => fakeOctokit() };
});

const { buildChatGitHubTools, parseSearchScope } = await import("#src/engine/github/github-tools.js");
const managed = await import("#src/managed-repos.js");
const { setRuntimeConfig, resetRuntimeConfigForTests } = await import("#src/config/config.js");
type LastLightConfig = import("#src/config/config.js").LastLightConfig;

/** The scope exactly as `src/server.ts` wires it: live reads of managed-repos.ts. */
const liveScope = {
  isManagedRepo: (r: string) => managed.isManagedRepo(r),
  isManagedAccount: (a: string) => managed.isManagedAccount(a),
};

/** The App can see three acme repos; the operator may narrow that. */
function installationGrant(): void {
  managed.setInstallationRepos("1", ["acme/widgets", "acme/secret", "acme/tools"]);
}
function explicitList(repos: string[]): void {
  setRuntimeConfig({ managedRepos: repos } as unknown as LastLightConfig);
}

async function run(name: string, args: Record<string, string | number>) {
  const tools = buildChatGitHubTools({ token: "pat" }, liveScope);
  const out = await tools.execute({ type: "toolCall", id: "c1", name, arguments: args });
  return { ...out, body: JSON.parse(out.content) as Record<string, unknown> };
}

beforeEach(() => {
  calls.length = 0;
  installationGrant();
});

afterEach(() => {
  resetRuntimeConfigForTests();
  managed.resetInstallationReposForTests();
});

describe("chat GitHub tools: owner/repo tools", () => {
  const repoTools: [string, Record<string, string | number>][] = [
    ["github_get_repository", {}],
    ["github_get_issue", { issue_number: 1 }],
    ["github_list_issue_comments", { issue_number: 1 }],
    ["github_list_issues", {}],
    ["github_get_pull_request", { pull_number: 1 }],
    ["github_get_pull_request_diff", { pull_number: 1 }],
    ["github_list_pull_requests", {}],
    ["github_get_file_contents", { path: "README.md" }],
    ["github_list_commits", {}],
  ];

  it.each(repoTools)("%s reads a managed repo", async (name, extra) => {
    explicitList(["acme/widgets"]);
    const out = await run(name, { owner: "acme", repo: "widgets", ...extra });
    expect(out.isError).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it.each(repoTools)("%s refuses an unmanaged repo in the same installation, without calling GitHub", async (name, extra) => {
    explicitList(["acme/widgets"]);
    const out = await run(name, { owner: "acme", repo: "secret", ...extra });
    expect(out.isError).toBe(true);
    expect(String(out.body.error)).toContain("acme/secret is not a managed repository");
    expect(String(out.body.error)).toContain("allowlist");
    expect(calls).toEqual([]);
  });

  it("matches repo names case-insensitively, as GitHub does", async () => {
    explicitList(["acme/widgets"]);
    expect((await run("github_get_repository", { owner: "ACME", repo: "Widgets" })).isError).toBe(false);
  });

  it("follows the live list: an approval change applies to the next call on the same toolset", async () => {
    const tools = buildChatGitHubTools({ token: "pat" }, liveScope);
    const call = { type: "toolCall" as const, id: "c", name: "github_get_repository", arguments: { owner: "acme", repo: "tools" } };
    expect((await tools.execute(call)).isError).toBe(false); // installation scope: every granted repo
    managed.setStoredRepoApproval({ requireApproval: true, approved: ["acme/widgets"] });
    expect((await tools.execute(call)).isError).toBe(true);
  });

  it("refuses everything with an empty managed list (nothing discovered, nothing approved)", async () => {
    managed.resetInstallationReposForTests();
    expect((await run("github_get_repository", { owner: "acme", repo: "widgets" })).isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("chat GitHub tools: search scope", () => {
  const cases: { name: string; list: "installation" | "explicit"; q: string; ok: boolean }[] = [
    { name: "repo: of a managed repo", list: "explicit", q: "repo:acme/widgets is:open bug", ok: true },
    { name: "repo: of an unmanaged repo", list: "explicit", q: "repo:acme/secret token", ok: false },
    { name: "one managed and one unmanaged repo:", list: "explicit", q: "repo:acme/widgets repo:acme/secret", ok: false },
    { name: "a quoted repo: value", list: "explicit", q: 'repo:"acme/widgets" crash', ok: true },
    { name: "a quoted unmanaged repo: value", list: "explicit", q: 'repo:"acme/secret" crash', ok: false },
    { name: "org: under an explicit list", list: "explicit", q: "org:acme password", ok: false },
    { name: "user: under an explicit list", list: "explicit", q: "repo:acme/widgets user:acme", ok: false },
    { name: "org: under installation scope", list: "installation", q: "org:acme is:open", ok: true },
    { name: "owner: under installation scope", list: "installation", q: "owner:acme is:open", ok: true },
    { name: "org: of an account with no managed repo", list: "installation", q: "org:elsewhere", ok: false },
    { name: "no qualifier at all", list: "installation", q: "password in:file", ok: false },
    { name: "only a negated -repo:", list: "explicit", q: "-repo:acme/widgets crash", ok: false },
    { name: "only a NOT repo:", list: "explicit", q: "NOT repo:acme/widgets crash", ok: false },
    { name: "a negated unmanaged repo beside a managed one", list: "explicit", q: "repo:acme/widgets -repo:acme/secret", ok: true },
    { name: "a qualifier only inside a quoted phrase", list: "explicit", q: '"repo:acme/widgets" crash', ok: false },
    { name: "an upper-case qualifier key", list: "explicit", q: "REPO:acme/widgets", ok: false },
    { name: "an upper-case key beside a managed repo:", list: "explicit", q: "repo:acme/widgets Repo:acme/secret", ok: false },
    { name: "a parenthesised repo:", list: "explicit", q: "(repo:acme/widgets OR repo:acme/secret)", ok: false },
    { name: "a malformed repo: value", list: "explicit", q: "repo:acme", ok: false },
  ];

  for (const tool of ["github_search_issues", "github_search_code"]) {
    it.each(cases)(`${tool}: $name → ${"$ok"}`, async ({ list, q, ok }) => {
      if (list === "explicit") explicitList(["acme/widgets"]);
      const out = await run(tool, { q });
      expect(out.isError, out.content).toBe(!ok);
      expect(calls).toHaveLength(ok ? 1 : 0);
    });
  }

  it("refuses org: once requireRepoApproval is on, even with nothing approved", async () => {
    managed.setStoredRepoApproval({ requireApproval: true, approved: [] });
    expect((await run("github_search_issues", { q: "org:acme" })).isError).toBe(true);
  });
});

describe("parseSearchScope", () => {
  it("reads positive repo/account qualifiers and skips negated ones and phrases", () => {
    expect(parseSearchScope('repo:a/b -repo:c/d NOT org:x "user:y" org:"z" is:open')).toEqual({
      repos: ["a/b"],
      accounts: ["z"],
      problems: [],
    });
  });
});

describe("managed-repos: isInstallationScopedRepoList / isManagedAccount", () => {
  it("is installation-scoped only with no explicit list and approval off", () => {
    expect(managed.isInstallationScopedRepoList()).toBe(true);
    expect(managed.isManagedAccount("ACME")).toBe(true);
    explicitList(["acme/widgets"]);
    expect(managed.isInstallationScopedRepoList()).toBe(false);
    expect(managed.isManagedAccount("acme")).toBe(false);
    resetRuntimeConfigForTests();
    managed.setStoredRepoApproval({ requireApproval: true, approved: [] });
    expect(managed.isInstallationScopedRepoList()).toBe(false);
  });
});
