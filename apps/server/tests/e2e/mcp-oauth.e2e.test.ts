/**
 * MCP servers from the operator's `pi:` block, end to end: a header-token
 * server (`${VAR}` from the harness env) and an OAuth server (the harness signs
 * in, stores and refreshes the token), both fakes on loopback
 * (tests/e2e/fake-mcp.ts), scoped per workflow.
 *
 * 1. Before sign-in, the OAuth server is left out of the turn, and the
 *    execution row says why; the header-token server works.
 * 2. Sign in through the admin API, the authorize redirect and the PUBLIC
 *    callback, as a browser would.
 * 3. A turn calls `mcp__tracker__lookup` (exposure `direct`): the fake saw the
 *    bearer token the harness holds, and the model saw the result.
 * 4. The token expires; the next turn's provider refreshes it first, and the
 *    fake saw the NEW token.
 * 5. A workflow whose `pi.workflows.<name>.mcp.servers` leaves the OAuth
 *    server out never gets it.
 *
 * `/api/run` can't inject `piConfig` — pi-config.e2e.test.ts covers that.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearScripts, registerScript, type ScriptedTurnContext } from "agentic-pi/testing";
import { startHarness, type Harness } from "./harness.js";
import { startFakeMcp, type FakeMcp } from "./fake-mcp.js";
import type { WorkflowRun } from "#src/state/db.js";

const DOCS_TOKEN = "e2e-docs-static-token-0123456789";

const finished = (workflow: string, n: number) => (runs: WorkflowRun[]): WorkflowRun | undefined => {
  const done = runs.filter((r) => r.workflowName === workflow && ["succeeded", "failed"].includes(r.status));
  return done.length >= n ? done[n - 1] : undefined;
};

const resultText = (ctx: ScriptedTurnContext): string[] =>
  ctx.toolResults.map((r) => r.content.map((c) => (c.type === "text" ? c.text : "")).join(""));

/** Every file under `dir`, concatenated (the session transcripts). */
function readTree(dir: string): string {
  let out = "";
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    out += statSync(p).isDirectory() ? readTree(p) : readFileSync(p, "utf8");
  }
  return out;
}

describe("e2e: MCP servers with OAuth, scoped per workflow", () => {
  let h: Harness;
  let docs: FakeMcp;
  let tracker: FakeMcp;

  beforeAll(async () => {
    docs = await startFakeMcp({ name: "docs", staticToken: DOCS_TOKEN });
    tracker = await startFakeMcp({ name: "tracker", oauth: true });
    h = await startHarness({
      scenario: "mcp-oauth",
      models: { health: "mcp-health", security: "mcp-security" },
      env: { E2E_MCP_DOCS_TOKEN: DOCS_TOKEN },
      config: {
        pi: {
          mcp: {
            servers: {
              docs: { url: docs.url, headers: { Authorization: "Bearer ${E2E_MCP_DOCS_TOKEN}" }, exposure: "direct" },
              tracker: { url: tracker.url, oauth: {}, exposure: "direct" },
            },
          },
          workflows: {
            "repo-health": { mcp: { servers: ["docs", "tracker"] } },
            "security-review": { mcp: { servers: ["docs"] } },
          },
        },
      },
    });
  });

  afterAll(async () => {
    clearScripts();
    await h?.stop();
    await docs?.close();
    await tracker?.close();
  });

  const executionsOf = async (runId: string) => {
    const run = (await h.runs()).find((r) => r.id === runId)!;
    return h.db.executions.getExecutionsForWorkflowRun(run.id, run.triggerId, run.workflowName);
  };
  const mcpServersOf = async (runId: string) =>
    (await executionsOf(runId)).flatMap((e) => e.extensionStatus?.mcp?.servers ?? []).map((s) => ({
      name: s.name,
      state: s.state,
      ...(s.error ? { error: s.error } : {}),
    }));

  it("lists both servers, the OAuth one not signed in", async () => {
    const { servers } = (await h.admin.get("/mcp")) as { servers: Array<Record<string, unknown>> };
    expect(servers.map((s) => [s.name, s.auth, s.signedIn ?? null])).toEqual([
      ["docs", "env", null],
      ["tracker", "oauth", false],
    ]);
    expect(JSON.stringify(servers)).not.toContain(DOCS_TOKEN);
  });

  it("before sign-in, leaves the OAuth server out of the turn and says why; the header server works", async () => {
    let seen: string[] = [];
    const handle = registerScript("mcp-health", [
      { toolCalls: [{ name: "mcp__docs__lookup", args: { query: "runbook" } }] },
      { text: "Healthy.", expect: (ctx) => void (seen = resultText(ctx)) },
    ]);
    await h.admin.run("repo-health", { repo: h.fullName });
    const run = await h.waitForRun(finished("repo-health", 1), { label: "repo-health #1" });
    expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
    handle.assertConsumed();
    expect(seen).toEqual(["docs found: runbook"]);
    expect(docs.calls.map((c) => c.authorization)).toEqual([`Bearer ${DOCS_TOKEN}`]);
    expect(tracker.calls).toEqual([]);
    expect(await mcpServersOf(run.id)).toEqual([
      { name: "docs", state: "connected" },
      { name: "tracker", state: "skipped", error: "oauth: not signed in" },
    ]);
  });

  it("signs in through the admin API, the authorize redirect and the public callback", async () => {
    const start = (await h.admin.send("POST", "/mcp/tracker/login", {})) as {
      signedIn: boolean;
      authorizationUrl: string;
      redirectUrl: string;
    };
    expect(start.signedIn).toBe(false);
    expect(start.redirectUrl).toBe("http://127.0.0.1/oauth/mcp/callback"); // PUBLIC_URL

    // The browser: the authorization server redirects to the instance's callback.
    const authorize = await fetch(start.authorizationUrl, { redirect: "manual" });
    expect(authorize.status).toBe(302);
    const back = new URL(authorize.headers.get("location")!);
    const callback = await fetch(`${h.baseUrl()}${back.pathname}${back.search}`);
    expect(callback.status).toBe(200);
    expect(await callback.text()).toMatch(/Signed in/);

    expect(tracker.registrations.map((r) => r.clientName)).toEqual(["Last Light"]);
    const { servers } = (await h.admin.get("/mcp")) as { servers: Array<Record<string, unknown>> };
    expect(servers.find((s) => s.name === "tracker")).toMatchObject({ signedIn: true, refreshable: true });
    const actions = (await h.db.activity.list()).activity.map((a) => a.action).reverse();
    expect(actions.filter((a) => a.startsWith("mcp."))).toEqual(["mcp.login", "mcp.login.complete"]);
  });

  it("a turn's call reaches the OAuth server with the harness's bearer token", async () => {
    let seen: string[] = [];
    const handle = registerScript("mcp-health", [
      { toolCalls: [{ name: "mcp__tracker__lookup", args: { query: "open incidents" } }] },
      { text: "Healthy.", expect: (ctx) => void (seen = resultText(ctx)) },
    ]);
    await h.admin.run("repo-health", { repo: h.fullName });
    const run = await h.waitForRun(finished("repo-health", 2), { label: "repo-health #2" });
    expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
    handle.assertConsumed();
    expect(seen).toEqual(["tracker found: open incidents"]);
    expect(tracker.calls).toHaveLength(1);
    expect(tracker.calls[0]!.authorization).toBe(`Bearer ${tracker.accessTokens[0]}`);
    expect(tracker.tokenGrants).toEqual(["authorization_code"]);
    expect(await mcpServersOf(run.id)).toEqual([
      { name: "docs", state: "connected" },
      { name: "tracker", state: "connected" },
    ]);
    // The result is in the transcript; the token is in no transcript.
    const transcripts = readTree(join(h.root, "state", "agent-sessions"));
    expect(transcripts).toContain("tracker found: open incidents");
    for (const t of [...tracker.accessTokens, DOCS_TOKEN]) expect(transcripts).not.toContain(t);
  });

  it("refreshes an expired token before the next turn, which then uses the new one", async () => {
    // Time passes: the server stops honouring the token, and the harness's
    // record says it has expired.
    tracker.expireAccessTokens();
    const storePath = join(h.root, "state", "mcp-auth.json");
    const store = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, { tokensExpireAt?: number }>;
    store[`tracker|${tracker.url}`]!.tokensExpireAt = Date.now() - 1000;
    writeFileSync(storePath, JSON.stringify(store));

    const handle = registerScript("mcp-health", [
      { toolCalls: [{ name: "mcp__tracker__lookup", args: { query: "after refresh" } }] },
      { text: "Healthy." },
    ]);
    await h.admin.run("repo-health", { repo: h.fullName });
    const run = await h.waitForRun(finished("repo-health", 3), { label: "repo-health #3" });
    expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
    handle.assertConsumed();
    expect(tracker.tokenGrants).toEqual(["authorization_code", "refresh_token"]);
    expect(tracker.accessTokens).toHaveLength(2);
    expect(tracker.calls.at(-1)).toMatchObject({ args: { query: "after refresh" }, authorization: `Bearer ${tracker.accessTokens[1]}` });
    expect(tracker.refused).toBe(0);
  });

  it("a workflow whose pi.workflows block leaves the OAuth server out never gets it", async () => {
    const before = tracker.calls.length;
    let seen: string[] = [];
    const handle = registerScript("mcp-security", [
      { toolCalls: [{ name: "mcp__docs__lookup", args: { query: "policy" } }] },
      {
        toolCalls: [
          {
            name: "github_create_issue",
            args: { owner: h.owner, repo: h.repo, title: "Security scan — 0 findings", body: "No findings.", labels: ["security-scan"] },
          },
        ],
        expect: (ctx) => void (seen = resultText(ctx)),
      },
      { text: "Filed the scan summary." },
    ]);
    await h.admin.run("security-review", { repo: h.fullName });
    const run = await h.waitForRun(finished("security-review", 1), { label: "security-review" });
    expect(run.status, JSON.stringify(run.context)).toBe("succeeded");
    handle.assertConsumed();
    expect(seen).toEqual(["docs found: policy"]);
    expect(await mcpServersOf(run.id)).toEqual([{ name: "docs", state: "connected" }]);
    expect(tracker.calls).toHaveLength(before);
    expect(tracker.tokenGrants).toHaveLength(2); // no token was even asked for

    await h.recordHistory();
  });
});
