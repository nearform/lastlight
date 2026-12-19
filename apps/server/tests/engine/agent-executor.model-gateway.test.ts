/**
 * Seam: what a docker sandbox receives for a `sandboxGateway` provider. The
 * real key must not reach the sandbox in any form — not as the turn's
 * credential, not in the container env, not inside AGENTIC_PI_PROVIDERS.
 */
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installProviderOverrides, resetProviderRegistry, PROVIDER_OVERRIDES_ENV } from "#src/config/provider-registry.js";

const { executeAgent, executeCommand, withAgentSession } = await import("#src/engine/agent-executor.js");
const { FakeSandbox } = await import("#src/sandbox/sandbox.js");

const REAL_KEY = "sk-test-not-a-real-key";
const savedEnv = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnv };
  resetProviderRegistry();
});

async function runOn(backend: "docker" | "none", model = "acme/some-model", unrestrictedEgress = false) {
  const stateDir = mkdtempSync(join(tmpdir(), "ll-exec-gw-"));
  const sessionsDir = join(stateDir, "agent-sessions");
  mkdirSync(join(sessionsDir, "projects"), { recursive: true });
  const fake = new FakeSandbox({ returnRunResult: { success: true } as any });
  await executeAgent(
    "noop",
    { sandbox: backend, stateDir, sessionsDir, model, unrestrictedEgress },
    { sandboxFactory: fake.asFactory() },
  );
  return fake;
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
    expect(fake.receivedAgentOpts?.credentialEnv).toEqual({ ACME_API_KEY: "lastlight-model-gateway" });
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
    expect(fake.receivedAgentOpts?.credentialEnv).toEqual({ ANTHROPIC_API_KEY: "lastlight-model-gateway" });
    const wire = JSON.parse(fake.env![PROVIDER_OVERRIDES_ENV]);
    expect(wire.anthropic.baseUrl).toBe("http://172.30.1.40/anthropic");
    // No apiKeyEnv: pi reads ANTHROPIC_API_KEY itself, which holds the placeholder.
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
    expect(fake.receivedAgentOpts?.credentialEnv).toEqual({ ANTHROPIC_API_KEY: "lastlight-model-gateway" });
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
