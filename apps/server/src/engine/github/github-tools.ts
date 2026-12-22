/**
 * Read-only GitHub tools registered with pi-ai for the in-process Slack
 * chat path. Severely scoped: the chat agent can look up issues / PRs /
 * comments / repo files / commits / search, and nothing else. There are
 * no write operations on this surface — issue creation, labels, branches,
 * commits, merges all live in the workflow path under sandbox isolation.
 *
 * Returned value is a `{ tools, execute }` pair. `tools` plugs into
 * pi-ai's `Context.tools`; `execute(toolCall)` is what the chat-runner
 * loop calls when the model emits a tool_call.
 */
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import type { Octokit } from "octokit";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { githubAppClient, githubTokenClient } from "./github-app-client.js";
import { getInstallationDirectory } from "./installations.js";

/**
 * Auth for the read-only chat GitHub tools. Either a GitHub App config (no
 * installation id — the account is resolved per call, see `kit()` below) or a
 * raw Personal Access Token (the PAT fallback).
 */
export type ChatGitHubAuth =
  | { appId: string; privateKeyPath: string; baseUrl?: string }
  | { token: string; baseUrl?: string };

/**
 * Which repositories the chat tools may read. Both predicates are consulted on
 * every call, never captured, because the managed list changes at runtime
 * (dashboard approval, installation webhooks). `src/server.ts` wires them to
 * `src/managed-repos.ts`, the same list every other entry point enforces.
 */
export interface ChatRepoScope {
  /** `owner/name` is in the effective managed-repo list. */
  isManagedRepo(fullName: string): boolean;
  /**
   * An account-wide read of `account` (a search scoped by `org:`/`user:`)
   * stays inside the managed list — true only when that list is the App
   * installation's own grant, not a narrower list the operator chose.
   */
  isManagedAccount(account: string): boolean;
}

/** The scoping qualifiers a GitHub search can carry. `owner:` is the newer alias of `user:`/`org:`. */
const SCOPE_KEYS = new Set(["repo", "org", "user", "owner"]);

/** What a search query is scoped to, read from its positive scoping qualifiers. */
export interface SearchScope {
  /** `repo:` values, `owner/name`. */
  repos: string[];
  /** `org:` / `user:` / `owner:` values. */
  accounts: string[];
  /** Qualifiers that could not be read safely; any entry refuses the query. */
  problems: string[];
}

/** Split a query on whitespace outside double quotes (a quoted phrase is one token). */
function tokenizeQuery(q: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quoted = false;
  for (const ch of q) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && /\s/.test(ch)) {
      if (cur) tokens.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Read every scoping qualifier (`repo:`, `org:`, `user:`, `owner:`) out of a
 * search query. Values may be quoted. A negated qualifier (`-repo:x`, `NOT
 * repo:x`) only excludes results, so it scopes nothing and is skipped; a
 * quoted phrase is search text, not a qualifier. A qualifier key in any case
 * but lowercase is reported as a problem rather than guessed at: if GitHub
 * read it as plain text, counting it as scope would leave the search unscoped.
 */
export function parseSearchScope(q: string): SearchScope {
  const scope: SearchScope = { repos: [], accounts: [], problems: [] };
  const tokens = tokenizeQuery(q);
  // GitHub reads `OR`/`AND` and parentheses as boolean search: `repo:a/b OR
  // is:issue` is a union that reaches every repository. Such a query is
  // refused rather than parsed: a client-side reading of boolean structure is
  // exactly where it could differ from GitHub's.
  if (tokens.some((t) => t === "OR" || t === "AND")) {
    scope.problems.push("boolean operators (`OR`, `AND`) are not allowed in a chat search");
  }
  if (tokens.some((t) => !t.startsWith('"') && /[()]/.test(t.replace(/"[^"]*"/g, "")))) {
    scope.problems.push("parentheses are not allowed in a chat search");
  }
  for (const [i, raw] of tokens.entries()) {
    let t = raw;
    let negated = tokens[i - 1] === "NOT";
    if (t.startsWith("-")) {
      negated = true;
      t = t.slice(1);
    }
    t = t.replace(/^\(+/, "").replace(/\)+$/, "");
    if (t.startsWith('"')) continue; // a quoted phrase
    const m = /^([A-Za-z]+):(.*)$/s.exec(t);
    if (!m) continue;
    const key = m[1]!;
    if (!SCOPE_KEYS.has(key.toLowerCase())) continue;
    if (negated) continue;
    if (key !== key.toLowerCase()) {
      scope.problems.push(`write the \`${key}:\` qualifier in lowercase`);
      continue;
    }
    const value = m[2]!.replace(/^"(.*)"$/s, "$1").trim();
    if (key === "repo") {
      if (!/^[^/\s"]+\/[^/\s"]+$/.test(value)) {
        scope.problems.push(`\`repo:${value}\` is not of the form \`repo:owner/name\``);
        continue;
      }
      scope.repos.push(value);
    } else {
      if (!value || /[\s/"]/.test(value)) {
        scope.problems.push(`\`${key}:${value}\` is not an account name`);
        continue;
      }
      scope.accounts.push(value);
    }
  }
  // Two scoping qualifiers are an OR to GitHub (`repo:a/b repo:c/d` searches
  // both), so a chat search names exactly one.
  if (scope.repos.length + scope.accounts.length > 1) {
    scope.problems.push("name exactly one `repo:` (or `org:`/`user:`/`owner:`) qualifier");
  }
  return scope;
}

/** `owner/name` from a search item's `repository_url` (`…/repos/<owner>/<name>`). */
function repoFromApiUrl(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  const m = /\/repos\/([^/]+)\/([^/]+)\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/**
 * Keep only the items whose repository is managed. The query's scope is
 * checked before the search, but GitHub's reading of a query is the one that
 * counts, so every result is checked too. `total_count` is GitHub's figure for
 * the query, kept only when nothing was dropped.
 */
function managedResults<T>(
  scope: ChatRepoScope,
  totalCount: number,
  items: T[],
  repoOf: (item: T) => string | undefined,
): { total_count?: number; items: T[]; dropped_outside_allowlist?: number } {
  const kept = items.filter((i) => {
    const repo = repoOf(i);
    return repo !== undefined && scope.isManagedRepo(repo);
  });
  const dropped = items.length - kept.length;
  return dropped === 0 ? { total_count: totalCount, items: kept } : { items: kept, dropped_outside_allowlist: dropped };
}

const NOT_MANAGED_HINT =
  "Last Light's chat tools only read repositories in this deployment's managed-repo allowlist " +
  "(managedRepos / the dashboard's approved repos).";

export interface ChatGitHubToolset {
  tools: Tool[];
  execute(call: ToolCall): Promise<{ content: string; isError: boolean }>;
}

interface ToolEntry {
  name: string;
  description: string;
  parameters: TSchema;
  handler: (params: any) => Promise<unknown>;
}

function tool<P extends TSchema>(
  name: string,
  description: string,
  parameters: P,
  handler: (params: Static<P>) => Promise<unknown>,
): ToolEntry {
  return {
    name,
    description,
    parameters,
    handler: handler as (p: any) => Promise<unknown>,
  };
}

export function buildChatGitHubTools(auth: ChatGitHubAuth, scope: ChatRepoScope): ChatGitHubToolset {
  const staticOctokit = "token" in auth ? githubTokenClient(auth.token, auth.baseUrl) : undefined;
  const byInstallation = new Map<string, Octokit>();

  /**
   * The Octokit authorized for `owner`'s installation.
   *
   * The App may be installed on several accounts, each with its own
   * installation id, so the client is resolved per call rather than bound once
   * at construction — every tool below already takes an `owner`.
   */
  const octokitFor = async (owner: string): Promise<Octokit> => {
    if (staticOctokit) return staticOctokit;
    const app = auth as { appId: string; privateKeyPath: string; baseUrl?: string };
    const installationId = await getInstallationDirectory()?.resolve(owner);
    if (!installationId) {
      throw new Error(`The GitHub App is not installed on "${owner}", so it can't be read.`);
    }
    const cached = byInstallation.get(installationId);
    if (cached) return cached;
    const kit = githubAppClient({ ...app, installationId });
    byInstallation.set(installationId, kit);
    return kit;
  };

  /**
   * The Octokit for one repository, once it is confirmed managed. Every
   * owner/repo tool goes through here, under App and PAT auth alike: the
   * allowlist is the boundary, not what the credential happens to reach.
   */
  const octokitForRepo = async (owner: string, repo: string): Promise<Octokit> => {
    const fullName = `${owner}/${repo}`;
    if (!owner || !repo || !scope.isManagedRepo(fullName)) {
      throw new Error(`${fullName} is not a managed repository. ${NOT_MANAGED_HINT}`);
    }
    return octokitFor(owner);
  };

  /**
   * The Octokit for a search, once every positive scoping qualifier is inside
   * the allowlist: each `repo:` managed, and an `org:`/`user:` only where the
   * managed list is the installation's whole grant. An unscoped query is
   * refused — it would search everything the credential can see.
   */
  const octokitForQuery = async (q: string): Promise<Octokit> => {
    const { repos, accounts, problems } = parseSearchScope(q);
    if (problems.length > 0) {
      throw new Error(`Search refused: ${problems.join("; ")}.`);
    }
    if (repos.length === 0 && accounts.length === 0) {
      throw new Error(
        "Scope the search with a `repo:owner/name` qualifier for a managed repository. " + NOT_MANAGED_HINT,
      );
    }
    const unmanaged = repos.filter((r) => !scope.isManagedRepo(r));
    if (unmanaged.length > 0) {
      throw new Error(`Search refused: ${unmanaged.join(", ")} is not a managed repository. ${NOT_MANAGED_HINT}`);
    }
    const outside = accounts.filter((a) => !scope.isManagedAccount(a));
    if (outside.length > 0) {
      throw new Error(
        `Search refused: an account-wide search of ${outside.join(", ")} would reach beyond the managed ` +
          "repositories; scope it with `repo:owner/name` instead. " + NOT_MANAGED_HINT,
      );
    }
    return octokitFor(repos[0]?.split("/")[0] ?? accounts[0]!);
  };

  const entries: ToolEntry[] = [
    tool(
      "github_get_repository",
      "Get a repository's metadata (default branch, description, topics).",
      Type.Object({
        owner: Type.String(),
        repo: Type.String(),
      }),
      async ({ owner, repo }) => {
        const octokit = await octokitForRepo(owner, repo);
        const { data } = await octokit.rest.repos.get({ owner, repo });
        return {
          full_name: data.full_name,
          default_branch: data.default_branch,
          description: data.description,
          topics: data.topics ?? [],
          private: data.private,
          open_issues_count: data.open_issues_count,
        };
      },
    ),

    tool(
      "github_get_issue",
      "Get a single issue by number.",
      Type.Object({
        owner: Type.String(),
        repo: Type.String(),
        issue_number: Type.Number(),
      }),
      async ({ owner, repo, issue_number }) => {
        const octokit = await octokitForRepo(owner, repo);
        const { data } = await octokit.rest.issues.get({ owner, repo, issue_number });
        return {
          number: data.number,
          title: data.title,
          state: data.state,
          body: data.body,
          labels: (data.labels || []).map((l: any) => (typeof l === "string" ? l : l.name)),
          html_url: data.html_url,
          author: data.user?.login,
          created_at: data.created_at,
          updated_at: data.updated_at,
        };
      },
    ),

    tool(
      "github_list_issue_comments",
      "List comments on an issue or PR.",
      Type.Object({
        owner: Type.String(),
        repo: Type.String(),
        issue_number: Type.Number(),
        per_page: Type.Optional(Type.Number()),
      }),
      async ({ owner, repo, issue_number, per_page }) => {
        const octokit = await octokitForRepo(owner, repo);
        const { data } = await octokit.rest.issues.listComments({
          owner,
          repo,
          issue_number,
          per_page: per_page ?? 30,
        });
        return data.map((c) => ({
          id: c.id,
          author: c.user?.login,
          body: c.body,
          created_at: c.created_at,
        }));
      },
    ),

    tool(
      "github_list_issues",
      "List issues on a repository.",
      Type.Object({
        owner: Type.String(),
        repo: Type.String(),
        state: Type.Optional(
          Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")]),
        ),
        labels: Type.Optional(Type.String({ description: "Comma-separated label names." })),
        per_page: Type.Optional(Type.Number()),
      }),
      async ({ owner, repo, state, labels, per_page }) => {
        const octokit = await octokitForRepo(owner, repo);
        const { data } = await octokit.rest.issues.listForRepo({
          owner,
          repo,
          state: state ?? "open",
          labels,
          per_page: per_page ?? 30,
        });
        return data
          .filter((i) => !i.pull_request)
          .map((i) => ({
            number: i.number,
            title: i.title,
            state: i.state,
            labels: (i.labels || []).map((l: any) => (typeof l === "string" ? l : l.name)),
            author: i.user?.login,
            updated_at: i.updated_at,
          }));
      },
    ),

    tool(
      "github_get_pull_request",
      "Get a single pull request by number.",
      Type.Object({
        owner: Type.String(),
        repo: Type.String(),
        pull_number: Type.Number(),
      }),
      async ({ owner, repo, pull_number }) => {
        const octokit = await octokitForRepo(owner, repo);
        const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number });
        return {
          number: data.number,
          title: data.title,
          state: data.state,
          body: data.body,
          head: data.head.ref,
          base: data.base.ref,
          mergeable: data.mergeable,
          draft: data.draft,
          html_url: data.html_url,
          author: data.user?.login,
        };
      },
    ),

    tool(
      "github_get_pull_request_diff",
      "Get the unified diff of a pull request.",
      Type.Object({
        owner: Type.String(),
        repo: Type.String(),
        pull_number: Type.Number(),
      }),
      async ({ owner, repo, pull_number }) => {
        const octokit = await octokitForRepo(owner, repo);
        const { data } = await octokit.rest.pulls.get({
          owner,
          repo,
          pull_number,
          mediaType: { format: "diff" },
        });
        return { diff: data as unknown as string };
      },
    ),

    tool(
      "github_list_pull_requests",
      "List pull requests on a repository.",
      Type.Object({
        owner: Type.String(),
        repo: Type.String(),
        state: Type.Optional(
          Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")]),
        ),
        per_page: Type.Optional(Type.Number()),
      }),
      async ({ owner, repo, state, per_page }) => {
        const octokit = await octokitForRepo(owner, repo);
        const { data } = await octokit.rest.pulls.list({
          owner,
          repo,
          state: state ?? "open",
          per_page: per_page ?? 30,
        });
        return data.map((p) => ({
          number: p.number,
          title: p.title,
          state: p.state,
          draft: p.draft,
          head: p.head.ref,
          base: p.base.ref,
          author: p.user?.login,
          updated_at: p.updated_at,
        }));
      },
    ),

    tool(
      "github_get_file_contents",
      "Read a file from a repository at the given ref (default: default branch).",
      Type.Object({
        owner: Type.String(),
        repo: Type.String(),
        path: Type.String(),
        ref: Type.Optional(Type.String()),
      }),
      async ({ owner, repo, path, ref }) => {
        const octokit = await octokitForRepo(owner, repo);
        const { data } = await octokit.rest.repos.getContent({ owner, repo, path, ref });
        if (Array.isArray(data)) {
          return data.map((d) => ({ name: d.name, type: d.type, size: d.size, path: d.path }));
        }
        if ("content" in data && data.content) {
          const text = Buffer.from(data.content, "base64").toString("utf-8");
          return { path: data.path, size: data.size, encoding: "utf-8", content: text };
        }
        return data;
      },
    ),

    tool(
      "github_list_commits",
      "List commits on a repository (optionally limited to a branch or path).",
      Type.Object({
        owner: Type.String(),
        repo: Type.String(),
        sha: Type.Optional(Type.String({ description: "Branch / commit SHA to start from." })),
        path: Type.Optional(Type.String()),
        per_page: Type.Optional(Type.Number()),
      }),
      async ({ owner, repo, sha, path, per_page }) => {
        const octokit = await octokitForRepo(owner, repo);
        const { data } = await octokit.rest.repos.listCommits({
          owner,
          repo,
          sha,
          path,
          per_page: per_page ?? 20,
        });
        return data.map((c) => ({
          sha: c.sha,
          message: c.commit.message,
          author: c.commit.author?.name,
          date: c.commit.author?.date,
          html_url: c.html_url,
        }));
      },
    ),

    tool(
      "github_search_issues",
      "Search across issues and pull requests with GitHub's search syntax.",
      Type.Object({
        q: Type.String({ description: "Search query, e.g. 'repo:owner/name is:open label:bug'." }),
        per_page: Type.Optional(Type.Number()),
      }),
      async ({ q, per_page }) => {
        const octokit = await octokitForQuery(q);
        const { data } = await octokit.rest.search.issuesAndPullRequests({
          q,
          per_page: per_page ?? 20,
        });
        return managedResults(
          scope,
          data.total_count,
          data.items.map((i) => ({
            number: i.number,
            title: i.title,
            state: i.state,
            html_url: i.html_url,
            repository_url: i.repository_url,
          })),
          (i) => repoFromApiUrl(i.repository_url),
        );
      },
    ),

    tool(
      "github_search_code",
      "Search code using GitHub's code search.",
      Type.Object({
        q: Type.String({ description: "Code search query, e.g. 'memorystore in:file repo:owner/name'." }),
        per_page: Type.Optional(Type.Number()),
      }),
      async ({ q, per_page }) => {
        const octokit = await octokitForQuery(q);
        const { data } = await octokit.rest.search.code({ q, per_page: per_page ?? 20 });
        return managedResults(
          scope,
          data.total_count,
          data.items.map((i) => ({
            path: i.path,
            repository: i.repository?.full_name,
            html_url: i.html_url,
          })),
          (i) => i.repository,
        );
      },
    ),
  ];

  const byName = new Map(entries.map((e) => [e.name, e]));

  const tools: Tool[] = entries.map((e) => ({
    name: e.name,
    description: e.description,
    parameters: e.parameters,
  }));

  return {
    tools,
    async execute(call) {
      const entry = byName.get(call.name);
      if (!entry) {
        return {
          content: JSON.stringify({ error: `unknown tool: ${call.name}` }),
          isError: true,
        };
      }
      try {
        const result = await entry.handler(call.arguments);
        return { content: JSON.stringify(result, null, 2), isError: false };
      } catch (err) {
        const e = err as { message?: string; status?: number };
        return {
          content: JSON.stringify({
            error: e.message ?? String(err),
            status: e.status,
          }),
          isError: true,
        };
      }
    },
  };
}
