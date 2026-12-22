import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, resetRuntimeConfigForTests, resolveKubernetesConfig } from "#src/config/config.js";

const K8S_ENV = [
  "LASTLIGHT_K8S_NAMESPACE", "K8S_SANDBOX_IMAGE",
  "LASTLIGHT_K8S_STORAGE_CLASS", "LASTLIGHT_K8S_WORKSPACE_SIZE", "LASTLIGHT_K8S_RUN_AS_USER",
  "LASTLIGHT_K8S_HARNESS_ENDPOINT", "LASTLIGHT_K8S_HARNESS_NAMESPACE", "LASTLIGHT_K8S_HARNESS_POD_LABELS",
  "LASTLIGHT_K8S_CPU_LIMIT", "LASTLIGHT_K8S_MEMORY_LIMIT", "LASTLIGHT_K8S_EPHEMERAL_STORAGE_LIMIT",
];

describe("resolveKubernetesConfig", () => {
  afterEach(() => { for (const k of K8S_ENV) delete process.env[k]; });

  it("defaults to the nearform-published image, sandbox namespace, and cluster-default storage", () => {
    const cfg = resolveKubernetesConfig();
    expect(cfg.image).toBe("ghcr.io/nearform/lastlight-sandbox:latest");
    expect(cfg.namespace).toBe("lastlight-sandboxes");
    expect(cfg.storageClassName).toBe("");
    expect(cfg.workspaceSize).toBe("5Gi");
    expect(cfg.runAsUser).toBe(10001);
  });

  it("lets env override the image, namespace, and runAsUser", () => {
    process.env.K8S_SANDBOX_IMAGE = "alpine/git:latest";
    process.env.LASTLIGHT_K8S_NAMESPACE = "ll-test";
    process.env.LASTLIGHT_K8S_RUN_AS_USER = "1000";
    const cfg = resolveKubernetesConfig();
    expect(cfg.image).toBe("alpine/git:latest");
    expect(cfg.namespace).toBe("ll-test");
    expect(cfg.runAsUser).toBe(1000);
  });

  it("defaults the harness endpoint + toEndpoints selector", () => {
    // (ensure the three env vars are unset for this case)
    const k = resolveKubernetesConfig();
    expect(k.harnessEndpoint).toBe("http://lastlight.lastlight.svc.cluster.local:8644");
    expect(k.harnessNamespace).toBe("lastlight");
    expect(k.harnessPodLabels).toEqual({ "app.kubernetes.io/name": "lastlight" });
  });

  it("env overrides the harness endpoint + parses pod labels", () => {
    process.env.LASTLIGHT_K8S_HARNESS_ENDPOINT = "http://h.ns.svc:9000";
    process.env.LASTLIGHT_K8S_HARNESS_NAMESPACE = "ll-sys";
    process.env.LASTLIGHT_K8S_HARNESS_POD_LABELS = "app=lastlight,tier=control";
    try {
      const k = resolveKubernetesConfig();
      expect(k.harnessEndpoint).toBe("http://h.ns.svc:9000");
      expect(k.harnessNamespace).toBe("ll-sys");
      expect(k.harnessPodLabels).toEqual({ app: "lastlight", tier: "control" });
    } finally {
      delete process.env.LASTLIGHT_K8S_HARNESS_ENDPOINT;
      delete process.env.LASTLIGHT_K8S_HARNESS_NAMESPACE;
      delete process.env.LASTLIGHT_K8S_HARNESS_POD_LABELS;
    }
  });
});

describe("resolveKubernetesConfig resources", () => {
  afterEach(() => { for (const k of K8S_ENV) delete process.env[k]; });

  it("defaults to requests plus memory (docker's 8g) and ephemeral-storage limits, no CPU limit", () => {
    expect(resolveKubernetesConfig().resources).toEqual({
      requests: { cpu: "250m", memory: "512Mi", ephemeralStorage: "1Gi" },
      limits: { memory: "8Gi", ephemeralStorage: "10Gi" },
    });
  });

  it("lets env set the limits", () => {
    process.env.LASTLIGHT_K8S_CPU_LIMIT = "2";
    process.env.LASTLIGHT_K8S_MEMORY_LIMIT = "4Gi";
    process.env.LASTLIGHT_K8S_EPHEMERAL_STORAGE_LIMIT = "20Gi";
    expect(resolveKubernetesConfig().resources.limits).toEqual({ cpu: "2", memory: "4Gi", ephemeralStorage: "20Gi" });
  });

  it("refuses a malformed quantity", () => {
    process.env.LASTLIGHT_K8S_MEMORY_LIMIT = "lots";
    expect(() => resolveKubernetesConfig()).toThrow(/LASTLIGHT_K8S_MEMORY_LIMIT/);
  });

  it("refuses a limit below its request", () => {
    process.env.LASTLIGHT_K8S_MEMORY_LIMIT = "256Mi";
    expect(() => resolveKubernetesConfig()).toThrow(/memory limit .* below its request/);
  });
});

describe("sandbox.kubernetes.resources from the overlay", () => {
  function overlayWith(block: string): string {
    const dir = mkdtempSync(join(tmpdir(), "k8s-res-"));
    writeFileSync(join(dir, "config.yaml"), block);
    return dir;
  }
  afterEach(() => {
    vi.unstubAllEnvs();
    resetRuntimeConfigForTests();
  });

  it("merges configured quantities over the defaults", () => {
    vi.stubEnv(
      "LASTLIGHT_OVERLAY_DIR",
      overlayWith("sandbox:\n  kubernetes:\n    resources:\n      limits: { memory: 16Gi, cpu: 4 }\n"),
    );
    loadConfig();
    expect(resolveKubernetesConfig().resources.limits).toEqual({ cpu: "4", memory: "16Gi", ephemeralStorage: "10Gi" });
  });

  it("refuses a malformed quantity at load", () => {
    vi.stubEnv("LASTLIGHT_OVERLAY_DIR", overlayWith("sandbox:\n  kubernetes:\n    resources:\n      limits: { memory: lots }\n"));
    expect(() => loadConfig()).toThrow(/sandbox\.kubernetes\.resources\.limits\.memory/);
  });
});
