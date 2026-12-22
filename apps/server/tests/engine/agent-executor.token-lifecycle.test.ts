/**
 * A phase's GitHub token lives only as long as the phase: it is minted for
 * the run's one repository, and revoked (`DELETE /installation/token`) when
 * the phase ends, however it ends. A phase that names no repository gets no
 * token at all, never one over the whole installation.
 */
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const turns: Array<{ githubAuthEnv?: Record<string, string> }> = [];
let turnOutcome: "throw" | "ok" = "throw";

vi.mock("agentic-pi", () => ({
  run: async (opts: { githubAuthEnv?: Record<string, string> }) => {
    turns.push({ githubAuthEnv: opts.githubAuthEnv });
    if (turnOutcome === "throw") throw new Error("token-lifecycle-test: the turn failed");
    return { success: true };
  },
}));

const minted: Array<{ repositories?: string[] }> = [];
const revoked: string[] = [];
vi.mock("#src/engine/github/git-auth.js", async (importActual) => {
  const actual = await importActual<typeof import("#src/engine/github/git-auth.js")>();
  return {
    ...actual,
    refreshGitAuth: vi.fn(async (opts: { repositories?: string[] }) => {
      minted.push({ repositories: opts.repositories });
      return { token: `ghs_phase_${minted.length}`, expiresAt: "" };
    }),
    revokeInstallationToken: vi.fn(async (token: string) => {
      revoked.push(token);
      return true;
    }),
  };
});

const { executeAgent, withAgentSession } = await import("#src/engine/agent-executor.js");
const { revokeInstallationToken: realRevoke } = await vi.importActual<typeof import("#src/engine/github/git-auth.js")>(
  "#src/engine/github/git-auth.js",
);
const { initInstallationDirectory, resetInstallationDirectoryForTests } = await import("#src/engine/github/installations.js");

function dirs() {
  const stateDir = mkdtempSync(join(tmpdir(), "ll-token-life-"));
  const sessionsDir = join(stateDir, "agent-sessions");
  mkdirSync(join(sessionsDir, "projects"), { recursive: true });
  return { sandbox: "none" as const, stateDir, sessionsDir };
}

const saved = { appId: process.env.GITHUB_APP_ID, pem: process.env.GITHUB_APP_PRIVATE_KEY_PATH, token: process.env.GITHUB_TOKEN };

beforeEach(() => {
  turns.length = 0;
  minted.length = 0;
  revoked.length = 0;
  turnOutcome = "throw";
  process.env.GITHUB_APP_ID = "12345";
  process.env.GITHUB_APP_PRIVATE_KEY_PATH = "/app/app.pem";
  delete process.env.GITHUB_TOKEN;
  const dir = initInstallationDirectory({ appId: "12345", privateKeyPath: "/app/app.pem" });
  dir.note("acme", "67890");
});
afterEach(() => {
  resetInstallationDirectoryForTests();
  for (const [k, v] of [["GITHUB_APP_ID", saved.appId], ["GITHUB_APP_PRIVATE_KEY_PATH", saved.pem], ["GITHUB_TOKEN", saved.token]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("phase token lifecycle", () => {
  it("revokes the phase's token once the turn has ended, even when the turn failed", async () => {
    await executeAgent("p", dirs(), { githubAccess: { owner: "acme", repo: "widgets", profile: "issues-write" } });
    expect(minted).toEqual([{ repositories: ["widgets"] }]);
    expect(turns[0]?.githubAuthEnv?.GITHUB_TOKEN).toBe("ghs_phase_1");
    expect(revoked).toEqual(["ghs_phase_1"]);
  });

  it("revokes a session's token when the session's work throws", async () => {
    await expect(
      withAgentSession(dirs(), { githubAccess: { owner: "acme", repo: "widgets", profile: "read" } }, async () => {
        throw new Error("lane failed");
      }),
    ).rejects.toThrow("lane failed");
    expect(revoked).toEqual(["ghs_phase_1"]);
  });

  it("mints nothing for a phase with no repository, so no token covers the whole installation", async () => {
    for (const githubAccess of [
      { owner: "", repo: "", profile: "issues-write" as const },
      { owner: "acme", repo: "", profile: "issues-write" as const },
    ]) {
      await executeAgent("p", dirs(), { githubAccess });
    }
    expect(minted).toEqual([]);
    expect(turns.map((t) => t.githubAuthEnv?.GITHUB_TOKEN)).toEqual([undefined, undefined]);
    expect(revoked).toEqual([]);
  });

  it("never revokes an operator's static token", async () => {
    delete process.env.GITHUB_APP_ID;
    process.env.GITHUB_TOKEN = "ghp_operator";
    await executeAgent("p", dirs(), { githubAccess: { owner: "acme", repo: "widgets", profile: "read" } });
    expect(turns[0]?.githubAuthEnv?.GITHUB_TOKEN).toBe("ghp_operator");
    expect(revoked).toEqual([]);
  });
});

describe("revokeInstallationToken", () => {
  it("DELETEs /installation/token authenticated by the token itself, and treats 401 as already revoked", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: calls.length === 1 ? 204 : 401 });
    }) as unknown as typeof fetch;
    expect(await realRevoke("ghs_x", { baseUrl: "https://gh.test/", fetchImpl })).toBe(true);
    expect(await realRevoke("ghs_x", { fetchImpl })).toBe(true);
    expect(calls[0]).toMatchObject({ url: "https://gh.test/installation/token", init: { method: "DELETE" } });
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer ghs_x");
    expect(calls[1]!.url).toBe("https://api.github.com/installation/token");
  });

  it("answers false, without throwing, when GitHub refuses or the network fails", async () => {
    expect(await realRevoke("ghs_x", { fetchImpl: (async () => new Response(null, { status: 500 })) as unknown as typeof fetch })).toBe(false);
    expect(await realRevoke("ghs_x", { fetchImpl: (async () => { throw new Error("offline"); }) as unknown as typeof fetch })).toBe(false);
  });
});
