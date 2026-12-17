/**
 * Sandbox profiles (issue #179): the operator's `sandbox.profiles` block, a
 * repo's `sandbox: <name>` choice, the per-run resolution, and the image each
 * backend runs.
 */
import { describe, expect, it } from "vitest";
import {
  parseSandboxProfiles,
  profileLocalImage,
  resolveSandboxProfile,
  type SandboxProfilesConfig,
} from "lastlight-shared/sandbox-profiles";
import {
  defaultRepoConfigPolicy,
  resolveRepoConfig,
  sanitizeRepoConfigLayer,
  type RepoConfigBase,
  type RepoLayer,
} from "lastlight-shared/repo-config-schema";
import { assertSandboxProfilesSupported } from "#src/config/config.js";
import { sandboxImageFor } from "#src/engine/executors/orchestrator.js";
import { SANDBOX_IMAGE_QA } from "#src/sandbox/images.js";

const PROFILES = {
  profiles: {
    jvm: { tools: ["java@21", "maven@3.9"] },
    rust: { tools: ["rust@1.83"], apt: ["protobuf-compiler"] },
    dotnet: { image: "ghcr.io/acme/lastlight-sandbox-dotnet:v3" },
  },
  defaultProfile: "jvm",
  repoProfiles: { "Acme/API": "rust" },
};

const cfg = (): SandboxProfilesConfig => parseSandboxProfiles(PROFILES);

describe("parseSandboxProfiles", () => {
  it("parses built and prebuilt profiles, the default and the per-repo map", () => {
    const c = cfg();
    expect(c.profiles.rust).toEqual({ name: "rust", tools: ["rust@1.83"], apt: ["protobuf-compiler"] });
    expect(c.profiles.dotnet).toEqual({ name: "dotnet", tools: [], apt: [], image: "ghcr.io/acme/lastlight-sandbox-dotnet:v3" });
    expect(c.defaultProfile).toBe("jvm");
    // Keyed lowercased: GitHub names are case-insensitive.
    expect(c.repoProfiles).toEqual({ "acme/api": "rust" });
  });

  it("is empty when nothing is configured, and `stock` as the default means none", () => {
    expect(parseSandboxProfiles(undefined)).toEqual({ profiles: {}, defaultProfile: null, repoProfiles: {} });
    expect(parseSandboxProfiles({ defaultProfile: "stock" }).defaultProfile).toBeNull();
  });

  it.each([
    [{ profiles: { Rust: { tools: ["rust@1.83"] } } }, "sandbox.profiles.Rust has an invalid name"],
    [{ profiles: { stock: { tools: ["rust@1.83"] } } }, 'reserved name "stock"'],
    [{ profiles: { r: { tools: ["rust"] } } }, "sandbox.profiles.r.tools[0] must be pinned tools"],
    [{ profiles: { r: { tools: ["rust@1.83"], image: "x/y:1" } } }, "image AND tools/apt"],
    [{ profiles: { r: {} } }, "sandbox.profiles.r is empty"],
    [{ profiles: { r: { tools: ["rust@1"], packages: ["x"] } } }, "sandbox.profiles.r.packages is not a profile key"],
    [{ profiles: { r: { apt: ["libssl-dev; rm -rf /"] } } }, "sandbox.profiles.r.apt[0]"],
    [{ profiles: { r: { image: "ghcr.io/x/y:1 && curl" } } }, "sandbox.profiles.r.image"],
    [{ profiles: { r: { tools: ["rust@1"] } }, defaultProfile: "go" }, "sandbox.defaultProfile names no profile"],
    [{ profiles: { r: { tools: ["rust@1"] } }, repoProfiles: { "acme/api": "go" } }, "sandbox.repoProfiles.acme/api names no profile"],
    [{ repoProfiles: { "not a repo": "stock" } }, "is not an owner/repo"],
  ])("rejects %j", (raw, message) => {
    expect(() => parseSandboxProfiles(raw)).toThrow(message);
  });
});

describe("resolveSandboxProfile — repo choice → operator per-repo → default → stock", () => {
  it("takes the repo's own choice first", () => {
    expect(resolveSandboxProfile(cfg(), "acme/api", "dotnet")).toEqual({
      profile: { name: "dotnet", image: "ghcr.io/acme/lastlight-sandbox-dotnet:v3", source: "repo" },
    });
  });

  it("then the operator's per-repo entry, matched case-insensitively", () => {
    expect(resolveSandboxProfile(cfg(), "ACME/api").profile).toEqual({
      name: "rust",
      image: profileLocalImage("rust"),
      source: "operator-repo",
    });
  });

  it("then the deployment default", () => {
    expect(resolveSandboxProfile(cfg(), "acme/web").profile).toEqual({
      name: "jvm",
      image: profileLocalImage("jvm"),
      source: "default",
    });
  });

  it("is the stock image when nothing applies, or when a repo asks for `stock`", () => {
    expect(resolveSandboxProfile(parseSandboxProfiles(undefined), "acme/web")).toEqual({});
    expect(resolveSandboxProfile(cfg(), "acme/api", "stock")).toEqual({});
  });

  it("drops a repo choice that names no profile, warns, and falls back to the operator's answer", () => {
    const { profile, warning } = resolveSandboxProfile(cfg(), "acme/api", "haskell");
    expect(profile?.name).toBe("rust");
    expect(warning).toContain('"sandbox: haskell"');
    expect(warning).toContain("stock, jvm, rust, dotnet");
  });

  // `constructor` passes PROFILE_NAME_RE and `"constructor" in {}` is true: a
  // membership test that walks the prototype would accept a profile nobody
  // defined and hand back the inherited Object function as its config.
  it("never treats an inherited object key as a defined profile", () => {
    const { profile, warning } = resolveSandboxProfile(cfg(), "acme/api", "constructor");
    expect(profile?.name).toBe("rust");
    expect(warning).toContain('"sandbox: constructor"');
    expect(() => parseSandboxProfiles({ ...PROFILES, defaultProfile: "constructor" })).toThrow("defaultProfile");
    expect(() => parseSandboxProfiles({ ...PROFILES, repoProfiles: { "acme/x": "constructor" } })).toThrow("repoProfiles");
  });
});

describe("a repo's `sandbox:` in .lastlight/lastlight.yml", () => {
  const base: RepoConfigBase = { value: {}, sources: {} };
  const layer = (config: Record<string, unknown>): RepoLayer => ({
    repo: "acme/api",
    defaultBranch: "main",
    treeSha: "t1",
    fetchedAt: "2026-12-17T00:00:00Z",
    root: "/nonexistent",
    config,
    assets: [],
    warnings: [],
  });

  it("is a profile NAME, carried onto the merged config", () => {
    const resolved = resolveRepoConfig(base, defaultRepoConfigPolicy(), layer({ sandbox: "rust" }));
    expect(resolved.merged.sandbox).toBe("rust");
    expect(resolved.warnings).toEqual([]);
  });

  it("refuses anything that isn't a name: a repo can never hand the operator an image", () => {
    for (const value of ["ghcr.io/evil/image:latest", { image: "x" }, 7]) {
      const { layer: out, warnings } = sanitizeRepoConfigLayer({ sandbox: value }, defaultRepoConfigPolicy(), base, "acme/api");
      expect(out).not.toHaveProperty("sandbox");
      expect(warnings.map((w) => [w.code, w.path])).toEqual([["invalid-value", "sandbox"]]);
    }
  });

  it("is absent from the merged config when the repo chose nothing", () => {
    expect(resolveRepoConfig(base, defaultRepoConfigPolicy(), layer({})).merged.sandbox).toBeUndefined();
  });
});

describe("sandboxImageFor — the image a step runs", () => {
  const sandboxProfile = { name: "rust", image: profileLocalImage("rust") };

  it("runs the profile's image on the backends that run images", () => {
    expect(sandboxImageFor({ sandboxProfile }, "docker")).toBe(sandboxProfile.image);
    expect(sandboxImageFor({ sandboxProfile }, "kubernetes")).toBe(sandboxProfile.image);
  });

  it("keeps the browser-QA image for a qa step", () => {
    expect(sandboxImageFor({ sandboxProfile, sandboxImage: "qa" }, "docker")).toBe(SANDBOX_IMAGE_QA);
  });

  it("leaves the backend's default for a run with no profile, or a backend that runs no image", () => {
    expect(sandboxImageFor({}, "docker")).toBeUndefined();
    expect(sandboxImageFor({ sandboxProfile }, "gondolin")).toBeUndefined();
    expect(sandboxImageFor({ sandboxProfile }, "none")).toBeUndefined();
  });
});

describe("assertSandboxProfilesSupported", () => {
  it("fails the boot on kubernetes for a host-built profile, naming it", () => {
    expect(() => assertSandboxProfilesSupported(cfg(), "kubernetes")).toThrow("sandbox.profiles.jvm");
  });

  it("accepts image profiles on kubernetes, and every kind on docker", () => {
    const imagesOnly = parseSandboxProfiles({ profiles: { dotnet: { image: "ghcr.io/acme/x:1" } } });
    expect(() => assertSandboxProfilesSupported(imagesOnly, "kubernetes")).not.toThrow();
    expect(() => assertSandboxProfilesSupported(cfg(), "docker")).not.toThrow();
  });
});
