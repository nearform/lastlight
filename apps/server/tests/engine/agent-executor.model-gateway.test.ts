/**
 * Seam: what a docker sandbox receives for a `sandboxGateway` provider. The
 * real key must not reach the sandbox in any form — not as the turn's
 * credential, not in the container env, not inside AGENTIC_PI_PROVIDERS.
 */
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installProviderOverrides, resetProviderRegistry, PROVIDER_OVERRIDES_ENV } from "#src/config/provider-registry.js";

const { executeAgent, executeCommand, withAgentSession, resolveModelCredentials } = await import(
  "#src/engine/agent-executor.js"
);
const { grantGatewayAccess, GATEWAY_TOKENS_DIR, WEB_SEARCH_SCOPE } = await import("#src/sandbox/model-gateway.js");

/** A phase's gateway token: what a gated provider's turn gets instead of the key. */
const TOKEN = expect.stringMatching(/^llgw_[0-9a-f]{64}$/);
const { FakeSandbox } = await import("#src/sandbox/sandbox.js");

const REAL_KEY = "sk-test-not-a-real-key";
const savedEnv = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnv };
  resetProviderRegistry();
});

async function runOn(backend: "docker" | "none", model = "acme/some-model", unrestrictedEgress = false, webSearch = false) {
  const stateDir = mkdtempSync(join(tmpdir(), "ll-exec-gw-"));
  const sessionsDir = join(stateDir, "agent-sessions");
  mkdirSync(join(sessionsDir, "projects"), { recursive: true });
  const fake = new FakeSandbox({ returnRunResult: { success: true } as any });
  await executeAgent(
    "noop",
    { sandbox: backend, stateDir, sessionsDir, model, unrestrictedEgress, webSearch },
    { sandboxFactory: fake.asFactory() },
  );
  return Object.assign(fake, { stateDir });
}

function expectNoRealKey(fake: InstanceType<typeof FakeSandbox>) {
  for (const env of [fake.env ?? {}, fake.receivedAgentOpts?.credentialEnv ?? {}]) {
    for (const [k, v] of Object.entries(env)) expect(`${k}=${v}`).not.toContain(REAL_KEY);
  }
}

describe("executor: model gateway (docker)", () => {
  it("hands the docker sandbox the placeholder and the gateway URL, never the real key", async () => {
    process.env.ACME_API_KEY = REAL_KEY;
    installProviderOverrides({
      acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true, headers: { "x-cmd-zdr": "1" } },
    });
    const fake = await runOn("docker");
    const env = fake.env!;
    expect(fake.receivedAgentOpts?.credentialEnv).toEqual({ ACME_API_KEY: TOKEN });
    expect(env.ACME_API_KEY).toBeUndefined();
    const wire = JSON.parse(env[PROVIDER_OVERRIDES_ENV]);
    expect(wire.acme.baseUrl).toBe("http://172.30.1.40/acme");
    expect(wire.acme.apiKeyEnv).toBe("ACME_API_KEY");
    expectNoRealKey(fake);
  });

  it("an unrestricted-egress phase gets the gateway's address on the open network", async () => {
    process.env.ACME_API_KEY = REAL_KEY;
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    const fake = await runOn("docker", "acme/some-model", true);
    expect(JSON.parse(fake.env![PROVIDER_OVERRIDES_ENV]).acme.baseUrl).toBe("http://172.30.2.40/acme");
    expectNoRealKey(fake);
  });

  it("a gated built-in: placeholder under the vendor's env var, gateway URL, pi keeps credential resolution", async () => {
    process.env.ANTHROPIC_API_KEY = REAL_KEY;
    installProviderOverrides({ anthropic: { sandboxGateway: true } });
    const fake = await runOn("docker", "anthropic/claude-sonnet-5-5");
    expect(fake.receivedAgentOpts?.credentialEnv).toEqual({ ANTHROPIC_API_KEY: TOKEN });
    const wire = JSON.parse(fake.env![PROVIDER_OVERRIDES_ENV]);
    expect(wire.anthropic.baseUrl).toBe("http://172.30.1.40/anthropic");
    // No apiKeyEnv: pi reads ANTHROPIC_API_KEY itself, which holds the phase's token.
    expect(wire.anthropic).not.toHaveProperty("apiKeyEnv");
    // The gateway passes the body through, so Anthropic message threads stay on.
    expect(wire.anthropic.messageThreads).toBe(true);
    expectNoRealKey(fake);
  });

  it("a gated built-in never hands the turn a subscription token, even one set explicitly", async () => {
    const OAUTH = "sk-ant-oat-not-a-real-subscription-token";
    process.env.ANTHROPIC_API_KEY = REAL_KEY;
    process.env.ANTHROPIC_OAUTH_TOKEN = OAUTH;
    installProviderOverrides({ anthropic: { sandboxGateway: true } });
    const fake = await runOn("docker", "anthropic/claude-sonnet-5-5");
    expect(fake.receivedAgentOpts?.credentialEnv).toEqual({ ANTHROPIC_API_KEY: TOKEN });
    for (const env of [fake.env ?? {}, fake.receivedAgentOpts?.credentialEnv ?? {}]) {
      for (const [k, v] of Object.entries(env)) expect(`${k}=${v}`).not.toContain(OAUTH);
    }
  });

  it("leaves a provider without sandboxGateway alone", async () => {
    process.env.ACME_API_KEY = REAL_KEY;
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1" } });
    const fake = await runOn("docker");
    expect(fake.receivedAgentOpts?.credentialEnv).toEqual({ ACME_API_KEY: REAL_KEY });
    expect(fake.env!.ACME_API_KEY).toBeUndefined();
  });
});

describe("executor: per-phase gateway grants (docker)", () => {
  const grantFiles = (stateDir: string) => {
    const dir = join(stateDir, "proxy", "gateway", GATEWAY_TOKENS_DIR);
    return existsSync(dir) ? readdirSync(dir) : [];
  };

  it("each phase gets its own token, and the grant is gone when the phase ends", async () => {
    process.env.ACME_API_KEY = REAL_KEY;
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    const a = await runOn("docker");
    const b = await runOn("docker");
    const tokenA = a.receivedAgentOpts!.credentialEnv!.ACME_API_KEY;
    const tokenB = b.receivedAgentOpts!.credentialEnv!.ACME_API_KEY;
    expect(tokenA).toEqual(TOKEN);
    expect(tokenA).not.toBe(tokenB);
    expect(grantFiles(a.stateDir)).toEqual([]);
  });

  it("a turn's provider is added to the phase's grant, and only that provider", async () => {
    process.env.ACME_API_KEY = REAL_KEY;
    process.env.OTHER_API_KEY = REAL_KEY;
    installProviderOverrides({
      acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true },
      other: { baseUrl: "https://other.example/v1", sandboxGateway: true },
    });
    const stateDir = mkdtempSync(join(tmpdir(), "ll-exec-gw-grant-"));
    const grant = grantGatewayAccess(stateDir);
    const env = await resolveModelCredentials("acme/some-model", "docker", stateDir, grant);
    expect(env).toEqual({ ACME_API_KEY: grant.token });
    const file = join(stateDir, "proxy", "gateway", GATEWAY_TOKENS_DIR, createHash("sha256").update(grant.token).digest("hex"));
    expect(readFileSync(file, "utf8").split("\n")[1]).toBe("acme");
    grant.revoke();
  });

  it("a strict web-search phase gets no search route at all through the gateway", async () => {
    Object.assign(process.env, { TAVILY_API_KEY: "tvly-real-not-a-key", ACME_API_KEY: REAL_KEY });
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    const fake = await runOn("docker", "acme/some-model", false, true);
    expect(fake.env!.TAVILY_API_KEY).toBeUndefined();
    expect(fake.env!.TAVILY_API_BASE_URL).toBeUndefined();
  });
});

// executeCommand and withAgentSession build the sandbox env through the same
// prepareRun; these pin that, so a future path that skips it shows up here.
describe("executor: model gateway on the command and session paths (docker)", () => {
  function setup() {
    process.env.ACME_API_KEY = REAL_KEY;
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    const stateDir = mkdtempSync(join(tmpdir(), "ll-exec-gw-"));
    const sessionsDir = join(stateDir, "agent-sessions");
    mkdirSync(join(sessionsDir, "projects"), { recursive: true });
    return { stateDir, sessionsDir };
  }
  function expectGated(env: Record<string, string>) {
    expect(env.ACME_API_KEY).toBeUndefined();
    expect(JSON.parse(env[PROVIDER_OVERRIDES_ENV]).acme.baseUrl).toBe("http://172.30.1.40/acme");
    for (const [k, v] of Object.entries(env)) expect(`${k}=${v}`).not.toContain(REAL_KEY);
  }

  it("executeCommand: the sandbox gets the gateway URL and no credential at all", async () => {
    const { stateDir, sessionsDir } = setup();
    const fake = new FakeSandbox();
    await executeCommand(
      { kind: "bash", command: "true" },
      { sandbox: "docker", stateDir, sessionsDir },
      { sandboxFactory: fake.asFactory(), writeSession: false },
    );
    expectGated(fake.env!);
    for (const v of Object.values(fake.receivedCommandOpts?.sandboxEnv ?? {})) expect(v).not.toContain(REAL_KEY);
  });

  it("withAgentSession: the session's sandbox gets the gateway URL and no credential at all", async () => {
    const { stateDir, sessionsDir } = setup();
    const fake = new FakeSandbox({ returnRunResult: { success: true } as any });
    await withAgentSession(
      { sandbox: "docker", stateDir, sessionsDir, model: "acme/some-model" },
      { sandboxFactory: fake.asFactory() },
      async () => undefined,
    );
    expectGated(fake.env!);
  });
});

describe("executor: web-search keys and the model gateway (docker)", () => {
  const SEARCH_KEYS = {
    TAVILY_API_KEY: "tvly-real-not-a-key",
    BRAVE_SEARCH_API_KEY: "brave-real-not-a-key",
    EXA_API_KEY: "exa-real-not-a-key",
  };

  function expectNoSearchKey(fake: InstanceType<typeof FakeSandbox>) {
    for (const env of [fake.env ?? {}, fake.receivedAgentOpts?.credentialEnv ?? {}]) {
      for (const [k, v] of Object.entries(env)) {
        for (const real of Object.values(SEARCH_KEYS)) expect(`${k}=${v}`).not.toContain(real);
      }
    }
  }

  it("with the gateway on, an open web-search step gets its phase token and the open listener's base URLs", async () => {
    Object.assign(process.env, SEARCH_KEYS, { ACME_API_KEY: REAL_KEY });
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    const fake = await runOn("docker", "acme/some-model", true, true);
    const env = fake.env!;
    expect(env.TAVILY_API_KEY).toEqual(TOKEN);
    // The container env's token is not the turn's model credential: every
    // process in the container can read the env, so it gets a grant of its own.
    expect(env.TAVILY_API_KEY).not.toBe(fake.receivedAgentOpts!.credentialEnv!.ACME_API_KEY);
    expect(env.BRAVE_SEARCH_API_KEY).toBe(env.TAVILY_API_KEY);
    expect(env.EXA_API_KEY).toBe(env.TAVILY_API_KEY);
    // An unrestricted-egress phase joins the open network: the gateway's .40 there.
    expect(env.TAVILY_API_BASE_URL).toBe("http://172.30.2.40/web-search/tavily");
    expect(env.BRAVE_SEARCH_API_BASE_URL).toBe("http://172.30.2.40/web-search/brave");
    expect(env.EXA_API_BASE_URL).toBe("http://172.30.2.40/web-search/exa");
    expectNoSearchKey(fake);
  });

  it("the container env's search token is granted web search only, the turn's token only its provider, and both end with the phase", async () => {
    Object.assign(process.env, SEARCH_KEYS, { ACME_API_KEY: REAL_KEY });
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    const stateDir = mkdtempSync(join(tmpdir(), "ll-exec-gw-"));
    const sessionsDir = join(stateDir, "agent-sessions");
    mkdirSync(join(sessionsDir, "projects"), { recursive: true });
    const scopesOf = (token: string) => {
      const file = join(stateDir, "proxy", "gateway", GATEWAY_TOKENS_DIR, createHash("sha256").update(token).digest("hex"));
      return readFileSync(file, "utf8").split("\n")[1]!.split(" ").filter(Boolean).sort();
    };
    let seen: { search: string[]; turn: string[] } | undefined;
    class ScopeSnapshot extends FakeSandbox {
      override async runAgent(...args: Parameters<InstanceType<typeof FakeSandbox>["runAgent"]>) {
        seen = {
          search: scopesOf(this.env!.TAVILY_API_KEY!),
          turn: scopesOf(args[2].credentialEnv!.ACME_API_KEY!),
        };
        return super.runAgent(...args);
      }
    }
    const fake = new ScopeSnapshot({ returnRunResult: { success: true } as any });
    await executeAgent(
      "noop",
      { sandbox: "docker", stateDir, sessionsDir, model: "acme/some-model", unrestrictedEgress: true, webSearch: true },
      { sandboxFactory: fake.asFactory() },
    );
    expect(seen).toEqual({ search: [WEB_SEARCH_SCOPE], turn: ["acme"] });
    const dir = join(stateDir, "proxy", "gateway", GATEWAY_TOKENS_DIR);
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  it("hands only the keys the deployment has", async () => {
    Object.assign(process.env, { TAVILY_API_KEY: SEARCH_KEYS.TAVILY_API_KEY, ACME_API_KEY: REAL_KEY });
    delete process.env.BRAVE_SEARCH_API_KEY;
    delete process.env.EXA_API_KEY;
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    const fake = await runOn("docker", "acme/some-model", true, true);
    expect(fake.env!.TAVILY_API_KEY).toEqual(TOKEN);
    expect(fake.env!.TAVILY_API_BASE_URL).toBe("http://172.30.2.40/web-search/tavily");
    expect(fake.env!.BRAVE_SEARCH_API_KEY).toBeUndefined();
    expect(fake.env!.EXA_API_BASE_URL).toBeUndefined();
  });

  it("without the gateway, keeps handing the keys to the sandbox env (and warns)", async () => {
    Object.assign(process.env, SEARCH_KEYS, { ACME_API_KEY: REAL_KEY });
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1" } });
    const fake = await runOn("docker", "acme/some-model", true, true);
    expect(fake.env!.TAVILY_API_KEY).toBe(SEARCH_KEYS.TAVILY_API_KEY);
    expect(fake.env!.TAVILY_API_BASE_URL).toBeUndefined();
  });

  it("a step without webSearch gets neither keys nor placeholders", async () => {
    Object.assign(process.env, SEARCH_KEYS, { ACME_API_KEY: REAL_KEY });
    installProviderOverrides({ acme: { baseUrl: "https://gw.example/v1", sandboxGateway: true } });
    const fake = await runOn("docker", "acme/some-model", false, false);
    expect(fake.env!.TAVILY_API_KEY).toBeUndefined();
    expect(fake.env!.TAVILY_API_BASE_URL).toBeUndefined();
  });
});
