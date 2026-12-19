import { describe, it, expect, afterEach } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import {
  startArgv,
  stopArgv,
  restartArgv,
  buildArgv,
  buildSandboxArgv,
  buildQaArgv,
  upArgv,
  recreateSidecarsArgv,
  parseLsRemoteSha,
  resolveImageTag,
  tagsToPrune,
  KEEP_IMAGE_VERSIONS,
  IMAGE_REGISTRY,
  PUBLISHED_IMAGES,
  SIDECARS,
  SANDBOX_NETWORK_KEYS,
  LEGACY_SANDBOX_NETWORK_KEY,
  legacySandboxNetworkVerdict,
  sandboxNetworkVerdict,
  sidecarAddressMismatches,
  sidecarConfigArgv,
} from "../src/cli-server.js";

describe("cli-server argv builders", () => {
  it("start: whole stack vs one service", () => {
    expect(startArgv()).toEqual(["up", "-d"]);
    expect(startArgv("caddy")).toEqual(["up", "-d", "caddy"]);
  });

  it("stop: down for the stack, stop for a service", () => {
    expect(stopArgv()).toEqual(["down"]);
    expect(stopArgv("agent")).toEqual(["stop", "agent"]);
  });

  it("restart: defaults to agent", () => {
    expect(restartArgv()).toEqual(["restart", "agent"]);
    expect(restartArgv("caddy")).toEqual(["restart", "caddy"]);
  });

  it("build wave 1: agent + shared sandbox-base, stamps GIT_SHA when present", () => {
    // sandbox-base is built here (wave 1); the leaf sandbox images that are
    // FROM it build in later waves, so a single parallel `compose build` can't
    // race the base.
    expect(buildArgv("abc123")).toEqual([
      "build", "agent", "sandbox-base", "--build-arg", "GIT_SHA=abc123",
    ]);
    expect(buildArgv("")).toEqual(["build", "agent", "sandbox-base"]);
  });

  it("build wave 2: lean sandbox (FROM the shared base)", () => {
    expect(buildSandboxArgv()).toEqual(["build", "sandbox"]);
  });

  it("build wave 3: browser-QA sandbox (FROM the shared base, non-fatal)", () => {
    expect(buildQaArgv()).toEqual(["build", "sandbox-qa"]);
  });

  it("up: recreates with --remove-orphans (matches deploy.sh)", () => {
    expect(upArgv()).toEqual(["up", "-d", "--remove-orphans"]);
  });

  it("recreate sidecars: force-recreates (a restart keeps a drifted address), sidecars only", () => {
    expect(recreateSidecarsArgv()).toEqual(["up", "-d", "--no-deps", "--force-recreate", ...SIDECARS]);
    // A running opt-in sidecar (model-gateway) is recreated with them, never started by default.
    expect(recreateSidecarsArgv(["model-gateway"])).toEqual([
      "up", "-d", "--no-deps", "--force-recreate", ...SIDECARS, "model-gateway",
    ]);
    expect(SIDECARS).not.toContain("model-gateway");
    expect(SIDECARS).toContain("coredns-strict");
    expect(SIDECARS).toContain("otel-collector");
  });
});

describe("resolveImageTag", () => {
  const prevEnv = process.env.LASTLIGHT_CORE_VERSION;
  afterEach(() => {
    if (prevEnv === undefined) delete process.env.LASTLIGHT_CORE_VERSION;
    else process.env.LASTLIGHT_CORE_VERSION = prevEnv;
  });

  it("falls back to `latest` when the overlay declares no pin", () => {
    delete process.env.LASTLIGHT_CORE_VERSION;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ll-noinstance-"));
    // No config.yaml → unpinned → latest.
    expect(resolveImageTag(dir)).toBe("latest");
  });

  it("uses the overlay's deploy.version pin as the image tag", () => {
    delete process.env.LASTLIGHT_CORE_VERSION;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ll-pin-"));
    fs.writeFileSync(path.join(dir, "config.yaml"), "deploy:\n  version: v0.11.0\n");
    expect(resolveImageTag(dir)).toBe("v0.11.0");
  });

  it("LASTLIGHT_CORE_VERSION overrides the file", () => {
    process.env.LASTLIGHT_CORE_VERSION = "v9.9.9";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ll-envpin-"));
    fs.writeFileSync(path.join(dir, "config.yaml"), "deploy:\n  version: v0.11.0\n");
    expect(resolveImageTag(dir)).toBe("v9.9.9");
  });
});

describe("PUBLISHED_IMAGES", () => {
  it("re-tags each GHCR repo to the LOCAL name compose + the harness expect", () => {
    const byRepo = Object.fromEntries(PUBLISHED_IMAGES.map((i) => [i.repo, i.localTag]));
    // The harness spawns sandboxes by these fixed names (src/sandbox/images.ts);
    // compose references `lastlight-agent`. A pull must land under exactly these.
    expect(byRepo["lastlight-agent"]).toBe("lastlight-agent");
    expect(byRepo["lastlight-sandbox"]).toBe("lastlight-sandbox:latest");
    expect(byRepo["lastlight-sandbox-qa"]).toBe("lastlight-sandbox-qa:latest");
    // Only sandbox-qa is optional (browser tier).
    expect(PUBLISHED_IMAGES.find((i) => i.repo === "lastlight-sandbox-qa")?.optional).toBe(true);
    expect(PUBLISHED_IMAGES.find((i) => i.repo === "lastlight-agent")?.optional).toBeUndefined();
    expect(IMAGE_REGISTRY).toBe("ghcr.io/nearform");
  });
});

describe("tagsToPrune", () => {
  it("keeps the newest KEEP_IMAGE_VERSIONS versions, drops older ones (numeric sort)", () => {
    // v0.12.8 must outrank v0.12.5 but rank below v0.13.0 — numeric, not lexical.
    const tags = ["v0.13.0", "v0.12.5", "v0.16.0", "v0.12.8", "v0.15.0", "v0.14.0"];
    expect(KEEP_IMAGE_VERSIONS).toBe(2);
    expect(tagsToPrune(tags, "v0.16.0")).toEqual(
      expect.arrayContaining(["v0.14.0", "v0.13.0", "v0.12.8", "v0.12.5"]),
    );
    // Newest two survive.
    expect(tagsToPrune(tags, "v0.16.0")).not.toContain("v0.16.0");
    expect(tagsToPrune(tags, "v0.16.0")).not.toContain("v0.15.0");
  });

  it("never prunes the deployed tag even when it isn't in the newest window", () => {
    const tags = ["v0.16.0", "v0.15.0", "v0.14.0", "v0.13.0"];
    // Pinned rollback to an older version → keep newest two AND the deployed one.
    const removed = tagsToPrune(tags, "v0.13.0");
    expect(removed).not.toContain("v0.13.0");
    expect(removed).toContain("v0.14.0");
  });

  it("drops a stale `latest` once the deploy is pinned to a version", () => {
    // A pinned update never pulls `latest` again, so it is never superseded.
    expect(tagsToPrune(["latest", "v0.16.0", "v0.15.0"], "v0.16.0")).toEqual(["latest"]);
  });

  it("keeps `latest` on an unpinned deploy, and never touches other floating tags", () => {
    expect(tagsToPrune(["latest", "main", "edge"], "latest")).toEqual([]);
    expect(tagsToPrune(["main", "edge", "v0.16.0"], "v0.16.0")).toEqual([]);
  });

  it("keep = 1 leaves only the deployed version", () => {
    expect(tagsToPrune(["v0.16.0", "v0.15.0", "latest"], "v0.16.0", 1)).toEqual(["v0.15.0", "latest"]);
  });

  it("removes nothing when at or below the retention window", () => {
    expect(tagsToPrune(["v0.16.0"], "v0.16.0")).toEqual([]);
    expect(tagsToPrune(["v0.16.0", "v0.15.0"], "v0.16.0")).toEqual([]);
  });
});

describe("parseLsRemoteSha", () => {
  it("extracts the leading SHA", () => {
    expect(parseLsRemoteSha("9c2eabcde1234567890\tHEAD")).toBe("9c2eabcde1234567890");
  });
  it("returns null for junk / empty", () => {
    expect(parseLsRemoteSha("")).toBeNull();
    expect(parseLsRemoteSha("not-a-sha\tHEAD")).toBeNull();
  });
});

describe("sandboxNetworkVerdict", () => {
  const project = "lastlight";
  const desired = [{ subnet: "172.30.0.0/24", ipRange: "172.30.0.128/25" }];
  const old = [{ subnet: "172.30.0.0/24", ipRange: "" }];
  const sidecar = { name: "lastlight-coredns-1", project };
  const sandbox = { name: "lastlight-sandbox-abc123", project: "" };

  it("ok when the network doesn't exist yet", () => {
    expect(sandboxNetworkVerdict(desired, null, [sandbox], project)).toEqual({ kind: "ok" });
  });

  it("ok when the IPAM settings already match, even with sandboxes attached", () => {
    expect(sandboxNetworkVerdict(desired, [...desired], [sidecar, sandbox], project)).toEqual({ kind: "ok" });
  });

  it("recreate when only compose's own services are attached", () => {
    expect(sandboxNetworkVerdict(desired, old, [sidecar], project)).toEqual({ kind: "recreate" });
  });

  it("blocked when a container compose doesn't manage is attached", () => {
    const other = { name: "z-other-project", project: "something-else" };
    expect(sandboxNetworkVerdict(desired, old, [sidecar, other, sandbox], project)).toEqual({
      kind: "blocked",
      blockers: ["lastlight-sandbox-abc123", "z-other-project"],
    });
  });

  it("ignores pool order", () => {
    const two = [desired[0], { subnet: "10.0.0.0/24", ipRange: "" }];
    expect(sandboxNetworkVerdict(two, [...two].reverse(), [sandbox], project)).toEqual({ kind: "ok" });
  });
});

describe("sidecarAddressMismatches", () => {
  const desired = { "coredns-strict": "172.30.0.10", "nginx-egress-strict": "172.30.0.20" };

  it("none when every pinned sidecar holds its address", () => {
    expect(sidecarAddressMismatches(desired, { ...desired })).toEqual([]);
  });

  it("reports a sidecar docker re-addressed after the network was recreated", () => {
    expect(
      sidecarAddressMismatches(desired, { "coredns-strict": "172.30.0.129", "nginx-egress-strict": "172.30.0.20" }),
    ).toEqual([{ service: "coredns-strict", want: "172.30.0.10", got: "172.30.0.129" }]);
  });

  it("reports a pinned sidecar that isn't attached at all", () => {
    expect(sidecarAddressMismatches(desired, { "coredns-strict": "172.30.0.10" })).toEqual([
      { service: "nginx-egress-strict", want: "172.30.0.20", got: "" },
    ]);
  });

  it("ignores containers with no pin", () => {
    expect(sidecarAddressMismatches({}, { "coredns-strict": "172.30.0.129" })).toEqual([]);
  });
});

describe("sidecarConfigArgv", () => {
  it("plain config for the always-on sidecars", () => {
    expect(sidecarConfigArgv(SIDECARS)).toEqual(["config", "--format", "json"]);
  });

  it("activates the profile of an opt-in sidecar so its pin is in the config", () => {
    expect(sidecarConfigArgv([...SIDECARS, "model-gateway"])).toEqual([
      "--profile", "model-gateway", "config", "--format", "json",
    ]);
    expect(sidecarConfigArgv(["model-gateway"])).toEqual(["--profile", "model-gateway", "config", "--format", "json"]);
  });
});

describe("legacySandboxNetworkVerdict", () => {
  it("does nothing when the pre-split network is gone", () => {
    expect(legacySandboxNetworkVerdict(false, [], "lastlight")).toEqual({ kind: "absent" });
  });

  it("removes it when only the stack's own sidecars are attached", () => {
    expect(
      legacySandboxNetworkVerdict(true, [{ name: "lastlight-coredns-strict-1", project: "lastlight" }], "lastlight"),
    ).toEqual({ kind: "remove" });
  });

  it("refuses while a sandbox still runs on it, since its sidecars are about to move", () => {
    expect(
      legacySandboxNetworkVerdict(
        true,
        [
          { name: "lastlight-sandbox-task-1-abcd", project: "" },
          { name: "lastlight-nginx-egress-open-1", project: "lastlight" },
        ],
        "lastlight",
      ),
    ).toEqual({ kind: "blocked", blockers: ["lastlight-sandbox-task-1-abcd"] });
  });

  it("names the two networks and the legacy one", () => {
    expect(SANDBOX_NETWORK_KEYS).toEqual(["sandbox-strict", "sandbox-open"]);
    expect(LEGACY_SANDBOX_NETWORK_KEY).toBe("sandbox-egress");
  });
});
