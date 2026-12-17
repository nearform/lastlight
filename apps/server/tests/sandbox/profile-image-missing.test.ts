/**
 * A host-built sandbox profile image (issue #179) that isn't on the host fails
 * the phase saying so, instead of a docker pull error followed by the generic
 * "no docker sandbox was available".
 */
import { describe, expect, it, vi } from "vitest";

const created: string[] = [];
vi.mock("#src/sandbox/images.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#src/sandbox/images.js")>();
  return { ...actual, localImageExists: vi.fn(() => false) };
});
vi.mock("#src/sandbox/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#src/sandbox/index.js")>();
  return {
    ...actual,
    createTaskSandbox: vi.fn(async (opts: { imageName?: string }) => {
      created.push(opts.imageName ?? "");
      return null;
    }),
  };
});

import { profileLocalImage } from "lastlight-shared/sandbox-profiles";
import { sandboxFor, type SandboxFactoryOpts } from "#src/sandbox/sandbox.js";

const opts = (imageName?: string): SandboxFactoryOpts => ({
  taskId: "t",
  egress: { unrestricted: false, hosts: [] },
  env: {},
  stateDir: "/tmp/ll-profile-missing",
  ...(imageName ? { imageName } : {}),
});

describe("docker sandbox with a profile image", () => {
  it("names the unbuilt profile image and the command that builds it", async () => {
    created.length = 0;
    await expect(sandboxFor("docker", opts(profileLocalImage("rust"))).provision()).rejects.toThrow(
      /lastlight-sandbox-profile-rust:latest is not built on this host.*lastlight server update/,
    );
    expect(created).toEqual([]);
  });

  it("leaves a registry image to docker, which pulls it", async () => {
    created.length = 0;
    await expect(sandboxFor("docker", opts("ghcr.io/acme/lastlight-sandbox-dotnet:v3")).provision()).rejects.toThrow(
      "no docker sandbox was available",
    );
    expect(created).toEqual(["ghcr.io/acme/lastlight-sandbox-dotnet:v3"]);
  });
});
