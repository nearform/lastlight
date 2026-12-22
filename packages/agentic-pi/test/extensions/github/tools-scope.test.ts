import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import { buildGitHubTools } from "../../../src/extensions/github/tools.js";
import { GitHubClient } from "../../../src/extensions/github/client.js";
import { parseMergeTargets } from "../../../src/extensions/github/merge-targets.js";
import { loadGitHubExtension } from "../../../src/extensions/github/index.js";
import type { GitHubAuth } from "../../../src/extensions/github/auth.js";

const staticAuth: GitHubAuth = {
  getToken: async () => "test-token",
  expiresAt: null,
  canRefresh: false,
};

interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

/** A fake GitHub API that records every request and answers with `reply(url)`. */
function recordingServer(reply: (req: Recorded) => unknown = () => ({})): Promise<{
  url: string;
  requests: Recorded[];
  close: () => Promise<void>;
}> {
  const requests: Recorded[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      requests.push(r);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply(r)));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(tools: any[], name: string, params: unknown): Promise<any> {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} is not registered`);
  const result = (await tool.execute("call-1", params)) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0]!.text);
}

/** Every object schema reachable from `schema`. */
function objectSchemas(schema: unknown, path: string, out: Array<{ path: string; schema: Record<string, unknown> }>) {
  if (typeof schema !== "object" || schema === null) return;
  const s = schema as Record<string, unknown>;
  if (s.type === "object") out.push({ path, schema: s });
  for (const [k, v] of Object.entries(s.properties ?? {})) objectSchemas(v, `${path}.${k}`, out);
  if (s.items) objectSchemas(s.items, `${path}[]`, out);
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const list = s[key];
    if (Array.isArray(list)) {
      for (const [i, v] of list.entries()) objectSchemas(v, `${path}<${key}${i}>`, out);
    }
  }
}

describe("github tool parameters are closed", () => {
  test("every object in every registered tool schema sets additionalProperties: false", () => {
    const tools = buildGitHubTools(staticAuth);
    assert.ok(tools.length > 30);
    const open: string[] = [];
    let seen = 0;
    for (const t of tools) {
      const found: Array<{ path: string; schema: Record<string, unknown> }> = [];
      objectSchemas(t.parameters, t.name, found);
      assert.ok(found.length > 0, `${t.name} has no object schema`);
      for (const f of found) {
        seen++;
        if (f.schema.additionalProperties !== false) open.push(f.path);
      }
    }
    assert.deepEqual(open, []);
    assert.ok(seen >= tools.length);
  });

  test("a call carrying an undeclared key is refused before any request is made", async () => {
    const fake = await recordingServer(() => []);
    try {
      const tools = buildGitHubTools(staticAuth, { baseUrl: fake.url });
      const out = await call(tools, "github_list_issues", {
        owner: "octo",
        repo: "widget",
        baseUrl: "http://127.0.0.1:1",
        headers: { "x-extra": "1" },
      });
      assert.match(out.error, /unknown parameter\(s\) for github_list_issues: baseUrl, headers/);
      assert.equal(fake.requests.length, 0);
    } finally {
      await fake.close();
    }
  });

  test("the client forwards only the named API parameters, never request options", async () => {
    const fake = await recordingServer((r) => (r.url.includes("/jobs") ? { total_count: 0, jobs: [] } : []));
    const other = await recordingServer(() => []);
    try {
      const gh = new GitHubClient(staticAuth, { baseUrl: fake.url });
      await gh.listIssues("octo", "widget", {
        state: "closed",
        baseUrl: other.url,
        url: `${other.url}/x`,
        headers: { "x-extra": "1" },
      });
      await gh.updateIssue("octo", "widget", 3, { title: "t", baseUrl: other.url, headers: { "x-extra": "1" } });
      await gh.mergePullRequest("octo", "widget", 4, { merge_method: "squash", baseUrl: other.url });
      await gh.listWorkflowRunJobs("octo", "widget", 9, { filter: "all", baseUrl: other.url });
      assert.equal(other.requests.length, 0, "nothing reached the other host");
      assert.equal(fake.requests.length, 4);
      for (const r of fake.requests) assert.equal(r.headers["x-extra"], undefined);
      assert.match(fake.requests[0]!.url, /^\/repos\/octo\/widget\/issues\?/);
      assert.match(fake.requests[0]!.url, /state=closed/);
      assert.deepEqual(JSON.parse(fake.requests[1]!.body), { title: "t" });
      assert.deepEqual(JSON.parse(fake.requests[2]!.body), { merge_method: "squash" });
    } finally {
      await fake.close();
      await other.close();
    }
  });
});

describe("merge tools act only on the run's own pull requests", () => {
  const reply = (r: Recorded) => {
    if (r.method === "POST" && r.url === "/repos/octo/widget/pulls") return { number: 7, html_url: "x" };
    if (r.url === "/graphql") return { data: { enablePullRequestAutoMerge: { pullRequest: { number: 7, autoMergeRequest: null } } } };
    if (r.method === "GET" && r.url.startsWith("/repos/octo/widget/pulls/")) return { node_id: "PR_x" };
    return { merged: true };
  };

  test("refuses a PR that is neither bound nor opened by the run", async () => {
    const fake = await recordingServer(reply);
    try {
      const tools = buildGitHubTools(staticAuth, { baseUrl: fake.url, mergeTargets: ["octo/widget#5"] });
      const merged = await call(tools, "github_merge_pull_request", { owner: "octo", repo: "widget", pull_number: 6 });
      assert.match(merged.error, /refusing github_merge_pull_request on octo\/widget#6/);
      const auto = await call(tools, "github_enable_auto_merge", { owner: "octo", repo: "widget", pull_number: 6 });
      assert.match(auto.error, /refusing github_enable_auto_merge/);
      // The same number on another repository is another PR.
      const elsewhere = await call(tools, "github_merge_pull_request", { owner: "octo", repo: "other", pull_number: 5 });
      assert.match(elsewhere.error, /refusing/);
      assert.equal(fake.requests.length, 0);
    } finally {
      await fake.close();
    }
  });

  test("allows the bound PR (case-insensitively) and the PR the run opened", async () => {
    const fake = await recordingServer(reply);
    try {
      const tools = buildGitHubTools(staticAuth, { baseUrl: fake.url, mergeTargets: ["Octo/Widget#5"] });
      const merged = await call(tools, "github_merge_pull_request", { owner: "octo", repo: "widget", pull_number: 5 });
      assert.equal(merged.error, undefined);
      assert.equal(merged.merged, true);
      const before = await call(tools, "github_enable_auto_merge", { owner: "octo", repo: "widget", pull_number: 7 });
      assert.match(before.error, /refusing/);
      await call(tools, "github_create_pull_request", { owner: "octo", repo: "widget", title: "t", head: "h", base: "main" });
      const after = await call(tools, "github_enable_auto_merge", { owner: "octo", repo: "widget", pull_number: 7 });
      assert.equal(after.error, undefined);
      assert.equal(after.ok, true);
    } finally {
      await fake.close();
    }
  });

  test("the extension reads the bound PRs from the run's GitHub env", async () => {
    const fake = await recordingServer(reply);
    try {
      const ext = loadGitHubExtension("repo-write", {
        baseUrl: fake.url,
        env: { GITHUB_TOKEN: "t", AGENTIC_PI_MERGE_TARGETS: "octo/widget#5" },
      });
      const ok = await call(ext.customTools, "github_merge_pull_request", { owner: "octo", repo: "widget", pull_number: 5 });
      assert.equal(ok.merged, true);
      const no = await call(ext.customTools, "github_merge_pull_request", { owner: "octo", repo: "widget", pull_number: 8 });
      assert.match(no.error, /refusing/);
    } finally {
      await fake.close();
    }
  });

  test("parseMergeTargets refuses a malformed entry", () => {
    assert.deepEqual(parseMergeTargets("a/b#1, C/D#22"), ["a/b#1", "c/d#22"]);
    assert.deepEqual(parseMergeTargets(""), []);
    assert.throws(() => parseMergeTargets("a/b#0"), /malformed/);
    assert.throws(() => parseMergeTargets("a/b"), /malformed/);
    assert.throws(() => parseMergeTargets("a/b#1 x"), /malformed/);
  });
});
