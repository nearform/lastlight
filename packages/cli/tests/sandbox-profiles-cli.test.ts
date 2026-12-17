/**
 * `server update`'s sandbox-profile step (issue #179) against a scripted docker:
 * what it builds, skips, pulls and refuses, in order.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROFILE_HASH_LABEL, profileBuildHash, parseSandboxProfiles } from "lastlight-shared/sandbox-profiles";
import { CONTRACT_STATUS, ensureSandboxProfiles, type ProfileDocker } from "../src/sandbox-profiles-cli.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function overlay(config: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ll-profiles-overlay-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "config.yaml"), config);
  return dir;
}

interface Call {
  kind: "run" | "capture";
  args: string[];
  dockerfile?: string;
}

/** A docker whose `capture` replies come from `reply`; records every call, and the Dockerfile each build read. */
function scriptedDocker(reply: (args: string[]) => string | null): { docker: ProfileDocker; calls: Call[] } {
  const calls: Call[] = [];
  const docker: ProfileDocker = {
    run: async (_label, _cmd, args) => {
      const f = args.indexOf("-f");
      calls.push({ kind: "run", args, ...(f >= 0 ? { dockerfile: fs.readFileSync(args[f + 1]!, "utf8") } : {}) });
    },
    capture: async (_cmd, args) => {
      calls.push({ kind: "capture", args });
      return reply(args);
    },
    log: () => {},
  };
  return { docker, calls };
}

const BASE_ID = "sha256:base1";
const RUST = "sandbox:\n  profiles:\n    rust:\n      tools: [rust@1.83]\n      apt: [protobuf-compiler]\n";
const rustHash = profileBuildHash(parseSandboxProfiles({ profiles: { rust: { tools: ["rust@1.83"], apt: ["protobuf-compiler"] } } }).profiles.rust!, BASE_ID);

/** The default healthy docker: the base exists, no profile is built yet, mise reports an env, the contract holds. */
function healthy(overrides: { label?: string; contract?: string } = {}) {
  return (args: string[]): string | null => {
    if (args.includes("{{.Id}}")) return BASE_ID;
    if (args.some((a) => a.includes(PROFILE_HASH_LABEL))) return overrides.label ?? "";
    if (args.includes("mise")) return JSON.stringify({ PATH: "/opt/mise/data/installs/rust/bin:/usr/bin", RUSTUP_TOOLCHAIN: "1.83", MISE_SHELL: "bash" });
    if (args.includes("sh")) return overrides.contract ?? `${CONTRACT_STATUS}0`;
    return "";
  };
}

describe("ensureSandboxProfiles", () => {
  it("does nothing for an overlay without profiles", async () => {
    const { docker, calls } = scriptedDocker(healthy());
    await ensureSandboxProfiles(docker, overlay("managedRepos: []\n"));
    expect(calls).toEqual([]);
  });

  it("builds a tools/apt profile in two stages on the stock sandbox, then checks the contract", async () => {
    const { docker, calls } = scriptedDocker(healthy());
    await ensureSandboxProfiles(docker, overlay(RUST));

    const builds = calls.filter((c) => c.kind === "run");
    expect(builds.map((c) => c.args.slice(0, 3))).toEqual([
      ["build", "-t", "lastlight-sandbox-profile-rust:stage1"],
      ["build", "-t", "lastlight-sandbox-profile-rust:latest"],
    ]);
    const [install, env] = builds.map((c) => c.dockerfile!);
    expect(install).toContain("FROM lastlight-sandbox:latest");
    expect(install).toContain("apt-get install -y --no-install-recommends protobuf-compiler");
    expect(install).toMatch(/MISE_VERSION=v\d/);
    expect(install).toContain("mise use -g rust@1.83");
    // The tools' env, baked: never mise's own variables, so nothing at run time invokes mise.
    expect(env).toContain('ENV RUSTUP_TOOLCHAIN="1.83"');
    expect(env).not.toContain("MISE_SHELL");
    expect(env).toContain(`LABEL ${PROFILE_HASH_LABEL}="${rustHash}"`);

    const order = calls.map((c) => c.args.slice(0, 2).join(" "));
    expect(order.indexOf("rmi lastlight-sandbox-profile-rust:stage1")).toBeGreaterThan(-1);
    expect(calls.at(-1)!.args).toEqual(expect.arrayContaining(["run", "--rm", "--entrypoint", "sh", "lastlight-sandbox-profile-rust:latest"]));
  });

  it("skips the build when the image's label carries the same hash", async () => {
    const { docker, calls } = scriptedDocker(healthy({ label: rustHash }));
    await ensureSandboxProfiles(docker, overlay(RUST));
    expect(calls.filter((c) => c.kind === "run")).toEqual([]);
    // Still contract-checked: the stock base under it may have changed shape.
    expect(calls.some((c) => c.args.includes("lastlight-sandbox-profile-rust:latest") && c.args.includes("sh"))).toBe(true);
  });

  it("pulls an image profile and checks it", async () => {
    const { docker, calls } = scriptedDocker(healthy());
    await ensureSandboxProfiles(docker, overlay("sandbox:\n  profiles:\n    dotnet:\n      image: ghcr.io/acme/sb-dotnet:v3\n"));
    expect(calls.filter((c) => c.kind === "run").map((c) => c.args)).toEqual([["pull", "ghcr.io/acme/sb-dotnet:v3"]]);
    // No base needed: nothing is built.
    expect(calls.some((c) => c.args.includes("{{.Id}}"))).toBe(false);
  });

  it("refuses an image that can't run a phase, naming the profile and what's missing", async () => {
    const { docker } = scriptedDocker(healthy({ contract: `no agentic-pi on PATH\n${CONTRACT_STATUS}1` }));
    await expect(
      ensureSandboxProfiles(docker, overlay("sandbox:\n  profiles:\n    dotnet:\n      image: mcr.microsoft.com/dotnet/sdk:9.0\n")),
    ).rejects.toThrow(/sandbox profile dotnet: .* cannot run a Last Light phase \(no agentic-pi on PATH\)/);
  });

  it("says so when the image can't even be started", async () => {
    const { docker } = scriptedDocker((args) => (args.includes("sh") ? null : ""));
    await expect(
      ensureSandboxProfiles(docker, overlay("sandbox:\n  profiles:\n    dotnet:\n      image: ghcr.io/acme/missing:v1\n")),
    ).rejects.toThrow("(the image could not be started)");
  });

  it("refuses to build without the stock sandbox to build on", async () => {
    const { docker } = scriptedDocker((args) => (args.includes("{{.Id}}") ? null : ""));
    await expect(ensureSandboxProfiles(docker, overlay(RUST))).rejects.toThrow("lastlight-sandbox:latest");
  });

  it("refuses a malformed profile block with the server's own message", async () => {
    const { docker, calls } = scriptedDocker(healthy());
    await expect(
      ensureSandboxProfiles(docker, overlay("sandbox:\n  profiles:\n    rust:\n      tools: [rust]\n")),
    ).rejects.toThrow("sandbox.profiles.rust.tools[0]");
    expect(calls).toEqual([]);
  });
});
