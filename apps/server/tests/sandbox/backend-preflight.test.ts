/**
 * The boot-time sandbox backend check (`src/sandbox/backend-preflight.ts`) and
 * the packaged default it guards.
 *
 * docker is the packaged backend: a production host that cannot reach the
 * Docker daemon, or has no sandbox image, must refuse to boot with a message
 * that names the way out (gondolin for local development, none for evals),
 * instead of starting and failing every agent phase later. The in-process
 * backends (gondolin, none) keep working, but say so when they look like a
 * production deployment.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, resetRuntimeConfigForTests } from "#src/config/config.js";
import { SANDBOX_IMAGE } from "#src/sandbox/images.js";
import { sandboxBackendPreflight, type SandboxHostProbes } from "#src/sandbox/backend-preflight.js";

vi.mock("#src/logging/logger.js", () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
  return { logger: () => ({ ...noop, child: () => noop }) };
});

function probes(over: Partial<SandboxHostProbes> = {}): SandboxHostProbes & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    dockerReachable: () => (calls.push("docker"), over.dockerReachable ? over.dockerReachable() : true),
    imageExists: (image) => (calls.push(`image:${image}`), over.imageExists ? over.imageExists(image) : true),
    inContainer: () => (calls.push("container"), over.inContainer ? over.inContainer() : false),
  };
}

describe("packaged default backend", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
  });

  it("is docker when neither the overlay nor LASTLIGHT_SANDBOX picks one", () => {
    for (const k of ["GITHUB_APP_ID", "SLACK_BOT_TOKEN", "LASTLIGHT_MODEL", "LASTLIGHT_MODELS", "LASTLIGHT_SANDBOX"]) {
      vi.stubEnv(k, "");
    }
    // An overlay whose config.yaml says nothing about the sandbox.
    const overlay = mkdtempSync(join(tmpdir(), "preflight-overlay-"));
    writeFileSync(join(overlay, "config.yaml"), "managedRepos: []\n");
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlay);
    expect(loadConfig().sandbox).toBe("docker");
  });
});

describe("sandboxBackendPreflight — docker", () => {
  it("passes when the daemon answers and the sandbox image is present", () => {
    const p = probes();
    expect(sandboxBackendPreflight("docker", {}, p)).toEqual({ ok: true });
    expect(p.calls).toEqual(["docker", `image:${SANDBOX_IMAGE}`]);
  });

  it("refuses when the Docker daemon cannot be reached, naming the dev and eval alternatives", () => {
    const p = probes({ dockerReachable: () => false });
    const r = sandboxBackendPreflight("docker", {}, p);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/Docker daemon/);
    expect(r.error).toContain("LASTLIGHT_SANDBOX=gondolin");
    expect(r.error).toMatch(/\bnone\b/);
    // No image probe against a daemon that is not there.
    expect(p.calls).toEqual(["docker"]);
  });

  it("refuses when the sandbox image is missing, naming the image and the alternatives", () => {
    const r = sandboxBackendPreflight("docker", {}, probes({ imageExists: () => false }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain(SANDBOX_IMAGE);
    expect(r.error).toContain("LASTLIGHT_SANDBOX=gondolin");
    expect(r.error).toMatch(/\bnone\b/);
  });
});

describe("sandboxBackendPreflight — in-process backends", () => {
  it.each(["gondolin", "none"] as const)("%s inside a container warns and still boots", (backend) => {
    const p = probes({ inContainer: () => true });
    const r = sandboxBackendPreflight(backend, {}, p);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warning).toContain(`sandbox backend ${backend} runs agent tooling on the harness host`);
    expect(r.warning).toContain("use docker in production");
    // Never probes docker for a backend that does not use it.
    expect(p.calls).not.toContain("docker");
  });

  it.each(["gondolin", "none"] as const)("%s with NODE_ENV=production warns", (backend) => {
    const r = sandboxBackendPreflight(backend, { NODE_ENV: "production" }, probes());
    expect(r.ok && r.warning).toBeTruthy();
  });

  it.each(["gondolin", "none"] as const)("%s on a developer machine is silent", (backend) => {
    expect(sandboxBackendPreflight(backend, { NODE_ENV: "development" }, probes())).toEqual({ ok: true });
  });

  it.each(["smol", "kubernetes"] as const)("%s is not checked here", (backend) => {
    const p = probes({ dockerReachable: () => false, inContainer: () => true });
    expect(sandboxBackendPreflight(backend, { NODE_ENV: "production" }, p)).toEqual({ ok: true });
    expect(p.calls).toEqual([]);
  });
});

describe("sandboxBackendPreflight — a Docker socket the backend does not use", () => {
  const withSocket = (over: Partial<SandboxHostProbes> = {}) => ({
    ...probes({ inContainer: () => true, ...over }),
    dockerSocketMounted: () => true,
  });

  it.each(["gondolin", "none"] as const)("%s in a container with the socket mounted warns about the socket", (backend) => {
    const r = sandboxBackendPreflight(backend, {}, withSocket());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warning).toContain("/var/run/docker.sock");
    expect(r.warning).toContain(`sandbox backend ${backend} does not use it`);
  });

  it.each(["gondolin", "none"] as const)("%s in a container without the socket says nothing about it", (backend) => {
    const r = sandboxBackendPreflight(backend, {}, { ...probes({ inContainer: () => true }), dockerSocketMounted: () => false });
    expect(r.ok && r.warning).not.toContain("docker.sock");
  });

  it("docker, which uses the socket, does not warn about it", () => {
    expect(sandboxBackendPreflight("docker", {}, withSocket())).toEqual({ ok: true });
  });
});
