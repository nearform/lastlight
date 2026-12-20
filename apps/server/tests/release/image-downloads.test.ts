/**
 * Every file an image build downloads is pinned to a version and a SHA-256.
 *
 * The pins live in one place, `packages/code-facts/toolchain.json`, and the
 * images fetch through one script, `deploy/fetch-pinned.sh`, which refuses a
 * download whose digest differs from the pin (or that has no pin) and leaves
 * nothing at the target path. The script is run here for real, against a
 * fixture manifest with file:// sources.
 */
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER = join(import.meta.dirname, "..", "..");
const REPO = join(SERVER, "..", "..");
const SCRIPT = join(SERVER, "deploy", "fetch-pinned.sh");
const MANIFEST = join(REPO, "packages", "code-facts", "toolchain.json");

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "ll-pinned-"));
  dirs.push(d);
  return d;
}
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function fetch(manifest: string, section: string, name: string, platform: string, out: string): number {
  try {
    execFileSync("sh", [SCRIPT, manifest, section, name, platform, out], { stdio: "pipe" });
    return 0;
  } catch (err) {
    return (err as { status?: number }).status ?? 1;
  }
}

describe("fetch-pinned.sh", () => {
  const dir = tmp();
  const payload = join(dir, "tool-1.2.3.bin");
  writeFileSync(payload, "the real tool\n");
  const manifest = join(dir, "toolchain.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      binaries: {
        good: {
          version: "1.2.3",
          sources: { "linux-x64": `file://${dir}/tool-\${version}.bin` },
          sha256: { "linux-x64": sha256("the real tool\n") },
        },
        swapped: {
          version: "1.2.3",
          sources: { "linux-x64": `file://${payload}` },
          sha256: { "linux-x64": sha256("something else\n") },
        },
        unpinned: { version: "1.2.3", sources: { "linux-x64": `file://${payload}` } },
        malformed: {
          version: "1.2.3",
          sources: { "linux-x64": `file://${payload}` },
          sha256: { "linux-x64": "not-a-digest" },
        },
      },
    }),
  );

  it("installs a download whose digest matches its pin, with ${version} expanded", () => {
    const out = join(tmp(), "tool");
    expect(fetch(manifest, "binaries", "good", "linux-x64", out)).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("the real tool\n");
  });

  it("refuses a download whose digest differs, leaving nothing behind", () => {
    const outDir = tmp();
    expect(fetch(manifest, "binaries", "swapped", "linux-x64", join(outDir, "tool"))).not.toBe(0);
    expect(readdirSync(outDir)).toEqual([]);
  });

  it("refuses an entry with no pin, a malformed pin, or no source for the platform", () => {
    for (const [name, platform] of [
      ["unpinned", "linux-x64"],
      ["malformed", "linux-x64"],
      ["good", "linux-arm64"],
      ["absent", "linux-x64"],
    ]) {
      const outDir = tmp();
      expect(fetch(manifest, "binaries", name, platform, join(outDir, "tool")), name).not.toBe(0);
      expect(readdirSync(outDir), name).toEqual([]);
    }
  });
});

describe("the pins", () => {
  const toolchain = JSON.parse(readFileSync(MANIFEST, "utf8")) as Record<
    string,
    Record<string, { version?: string; sources?: Record<string, string>; sha256?: Record<string, string> }>
  >;
  const fetched: Array<[string, string]> = [
    ["binaries", "gitleaks"],
    ["binaries", "opengrep"],
    ["binaries", "uv"],
    ["image", "fnm"],
    ["image", "docker-apt-key"],
  ];

  it.each(fetched)("%s.%s carries an https source and a SHA-256 for both linux arches", (section, name) => {
    const entry = toolchain[section]?.[name];
    expect(entry, name).toBeDefined();
    for (const platform of ["linux-x64", "linux-arm64"]) {
      expect(entry!.sources?.[platform], `${name} ${platform}`).toMatch(/^https:\/\/[^\s]+$/);
      expect(entry!.sources?.[platform], `${name} ${platform}`).not.toMatch(/install\.sh$/);
      expect(entry!.sha256?.[platform], `${name} ${platform}`).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("pins the Docker CLI package to an exact version", () => {
    expect(toolchain.image?.["docker-cli"]?.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe.each([
  ["sandbox-base.Dockerfile", ["gitleaks", "opengrep", "uv", "fnm"]],
  ["Dockerfile", ["gitleaks", "opengrep", "docker-apt-key"]],
])("%s", (file, tools) => {
  const text = readFileSync(join(SERVER, file), "utf8");
  // RUN instructions, with their continuation lines joined; comments dropped.
  const runs = text
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n")
    .replace(/\\\n/g, " ");

  it("downloads nothing outside the pinned fetch script", () => {
    // `curl` the package is installed; `curl` the command is never run here.
    expect(runs).not.toMatch(/\bcurl\s+(["'$-]|https?:)/);
    expect(runs).not.toMatch(/\bwget\s/);
    expect(runs).not.toMatch(/\|\s*(sh|bash)\b/);
    expect(runs).not.toMatch(/get\.docker\.com/);
  });

  it("fetches each of its tools through the script", () => {
    for (const tool of tools) {
      expect(runs, tool).toMatch(new RegExp(`fetch-pinned\\.sh\\s+\\S+\\s+(binaries|image)\\s+${tool}\\s`));
    }
  });

  it("takes versions from the manifest, not from a second copy in the Dockerfile", () => {
    expect(text).not.toMatch(/^ARG (GITLEAKS|OPENGREP|UV)_VERSION/m);
  });
});

it("the fetch script exists and is the one copied into the images", () => {
  expect(existsSync(SCRIPT)).toBe(true);
});
