/**
 * Seam: what OTEL env a container sandbox receives. Only the in-process
 * backends (gondolin / none) may see the operator's OTLP endpoint and its auth
 * headers; docker gets its in-network collector, and kubernetes / smol get
 * labels only (or an operator-named collector without credentials).
 */
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const { executeAgent } = await import("#src/engine/agent-executor.js");
const { FakeSandbox } = await import("#src/sandbox/sandbox.js");

const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
});

async function envOn(backend: "kubernetes" | "smol" | "none") {
  const stateDir = mkdtempSync(join(tmpdir(), "ll-exec-otel-"));
  const sessionsDir = join(stateDir, "agent-sessions");
  mkdirSync(join(sessionsDir, "projects"), { recursive: true });
  const fake = new FakeSandbox({ returnRunResult: { success: true } as any });
  await executeAgent(
    "noop",
    {
      sandbox: backend,
      stateDir,
      sessionsDir,
      model: "anthropic/claude-x",
      otel: { enabled: true, forwardToSandbox: true, collectorHosts: [] },
    } as never,
    { sandboxFactory: fake.asFactory() },
  );
  return fake.env ?? {};
}

describe("executor: OTEL env for container sandboxes", () => {
  it.each(["kubernetes", "smol"] as const)("%s: never the backend endpoint or its auth headers", async (backend) => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://backend.example.com";
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "authorization=Basic c2VjcmV0";
    process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS = "x-key=secret-2";
    process.env.OTEL_SERVICE_NAME = "lastlight";
    const env = await envOn(backend);
    for (const [k, v] of Object.entries(env)) {
      expect(k).not.toMatch(/HEADERS$/);
      expect(v).not.toContain("c2VjcmV0");
      expect(v).not.toContain("backend.example.com");
    }
    expect(env.OTEL_SERVICE_NAME).toBe("lastlight");
  });

  it("kubernetes: an operator-named in-network collector is the only endpoint it gets", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://backend.example.com";
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "authorization=Basic c2VjcmV0";
    process.env.LASTLIGHT_SANDBOX_OTEL_ENDPOINT = "http://otel-collector.observability.svc:4318";
    const env = await envOn("kubernetes");
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://otel-collector.observability.svc:4318");
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
  });

  it("none (in process): the harness's own OTEL config passes through", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://backend.example.com";
    const env = await envOn("none");
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("https://backend.example.com");
  });
});
