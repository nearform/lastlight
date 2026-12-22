/**
 * How each backend takes a turn's pi config: the in-process adapter hands
 * agentic-pi's `run()` the `piConfig` / `piEnv` options and the overlay's own
 * extension files (pi loads them in the harness process — never a copy in the
 * checkout); the container backends copy them into `.lastlight-pi/<step>/` and
 * their drivers pass them as `--extension` (path-asserted like `--skill`);
 * kubernetes refuses them. Staging never follows a symlinked bundle root. The
 * docker driver's argv is in `docker.test.ts`.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";

const runCalls: Record<string, unknown>[] = [];
vi.mock("agentic-pi", () => ({
  run: async (opts: Record<string, unknown>) => {
    runCalls.push(opts);
    return { exitCode: 0, ok: true, agentEnded: true, toolErrors: 0, lastToolErrored: false, finalText: "ok", messages: [], records: [], warnings: [] };
  },
}));

import { sandboxFor } from "#src/sandbox/sandbox.js";
import { __setAgentFsRaceHookForTest } from "#src/sandbox/agent-fs.js";
import { stagePiExtensionBundle, stageSkillBundle, UnsafeBundlePathError } from "#src/engine/executors/shared.js";

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  runCalls.length = 0;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function extensions(): { file: string; dir: string } {
  const root = tmp("ll-ext-src-");
  const file = join(root, "one.ts");
  writeFileSync(file, "export default () => {};\n");
  const dir = join(root, "two");
  mkdirSync(dir);
  writeFileSync(join(dir, "index.ts"), "export default () => {};\n");
  writeFileSync(join(dir, "helper.ts"), "export const x = 1;\n");
  return { file, dir };
}

describe("stagePiExtensionBundle", () => {
  it("copies files and directories into .lastlight-pi/<step>/, keeping basenames", () => {
    const ws = tmp("ll-ext-ws-");
    const { file, dir } = extensions();
    const staged = stagePiExtensionBundle(ws, "review", [file, dir], "copy")!;
    expect(staged).toEqual([join(ws, ".lastlight-pi/review/one.ts"), join(ws, ".lastlight-pi/review/two")]);
    expect(readFileSync(join(staged[1]!, "helper.ts"), "utf8")).toContain("x = 1");
    expect(lstatSync(staged[0]!).isSymbolicLink()).toBe(false);
  });

  it("symlinks in symlink mode, and clears the step's bundle each turn", () => {
    const ws = tmp("ll-ext-ws-");
    const { file } = extensions();
    stagePiExtensionBundle(ws, "review", [file], "symlink");
    expect(lstatSync(join(ws, ".lastlight-pi/review/one.ts")).isSymbolicLink()).toBe(true);
    expect(stagePiExtensionBundle(ws, "review", [], "symlink")).toBeUndefined();
    expect(existsSync(join(ws, ".lastlight-pi/review"))).toBe(false);
  });
});

describe("in-process adapter — piConfig / piEnv reach agentic-pi's run()", () => {
  const base = { model: "scripted/x", sandboxEnv: {}, timeoutSeconds: 60, gateTimeoutSeconds: 60 };

  it("passes them as run() options, never through process.env", async () => {
    const sandbox = sandboxFor("none", { taskId: "pi-task", egress: { unrestricted: false, hosts: [] }, env: {}, stateDir: tmp("ll-pi-state-") });
    const prov = await sandbox.provision();
    const piConfig = { toolSearch: true, mcpServers: { docs: { url: "https://docs.example.com", headers: { K: "${DOCS_KEY}" } } } };
    await sandbox.runAgent("pi-task", "go", { ...base, agentCwd: prov.agentCwd, piConfig, piEnv: { DOCS_KEY: "v-secret-123" } }, () => {});
    expect(runCalls[0]!.piConfig).toEqual(piConfig);
    expect(runCalls[0]!.piEnv).toEqual({ DOCS_KEY: "v-secret-123" });
    expect(JSON.stringify(runCalls[0]!.sandboxEnv)).not.toContain("v-secret-123");
    expect(process.env.DOCS_KEY).toBeUndefined();
  });

  // agentic-pi resolves `${VAR}` from process.env when `piEnv` is unset — the
  // harness's env, every provider key in it, shared by every in-process run.
  it("passes an empty piEnv with a pi config that has no secrets, never leaving it unset", async () => {
    const sandbox = sandboxFor("none", { taskId: "pi-task", egress: { unrestricted: false, hosts: [] }, env: {}, stateDir: tmp("ll-pi-state-") });
    const prov = await sandbox.provision();
    await sandbox.runAgent("pi-task", "go", { ...base, agentCwd: prov.agentCwd, piConfig: { toolSearch: true } }, () => {});
    expect(runCalls[0]!.piEnv).toEqual({});
  });

  it("passes neither when the turn has none", async () => {
    const sandbox = sandboxFor("none", { taskId: "pi-task", egress: { unrestricted: false, hosts: [] }, env: {}, stateDir: tmp("ll-pi-state-") });
    const prov = await sandbox.provision();
    await sandbox.runAgent("pi-task", "go", { ...base, agentCwd: prov.agentCwd }, () => {});
    expect(runCalls[0]).not.toHaveProperty("piConfig");
    expect(runCalls[0]).not.toHaveProperty("piEnv");
  });

  it("passes the agent context as a run() option, and none when the turn has none", async () => {
    const sandbox = sandboxFor("none", { taskId: "pi-task", egress: { unrestricted: false, hosts: [] }, env: {}, stateDir: tmp("ll-pi-state-") });
    const prov = await sandbox.provision();
    const agentContext = { path: join(prov.hostWorkspaceDir, "AGENTS.md"), content: "PERSONA" };
    await sandbox.runAgent("pi-task", "go", { ...base, agentCwd: prov.agentCwd, agentContext }, () => {});
    await sandbox.runAgent("pi-task", "go", { ...base, agentCwd: prov.agentCwd }, () => {});
    expect(runCalls[0]!.agentContext).toEqual(agentContext);
    expect(runCalls[1]).not.toHaveProperty("agentContext");
  });

  // pi loads an extension in the HARNESS process on both in-process backends.
  // A copy in the checkout would resolve its bare imports from a node_modules
  // the PR can plant, and import siblings the agent can rewrite.
  it("none and gondolin hand over the overlay's own files, staging nothing into the workspace", async () => {
    const { file, dir } = extensions();
    for (const mode of ["none", "gondolin"] as const) {
      const sandbox = sandboxFor(mode, { taskId: `pi-${mode}`, egress: { unrestricted: false, hosts: [] }, env: {}, stateDir: tmp("ll-pi-state-"), repoSubdir: "repo" });
      const prov = await sandbox.provision();
      mkdirSync(join(prov.agentCwd, ".git"), { recursive: true });
      expect(sandbox.stagePiExtensions("review", [file, dir])).toEqual([file, dir]);
      for (const root of [prov.hostWorkspaceDir, prov.agentCwd]) expect(existsSync(join(root, ".lastlight-pi"))).toBe(false);
      expect(existsSync(join(prov.agentCwd, ".git/info/exclude"))).toBe(false);
      expect(sandbox.stagePiExtensions("review", [])).toBeUndefined();
    }
  });
});

describe("staging replaces a symlink or file at a bundle path, never following it", () => {
  // A checkout (or an earlier turn's agent) can make `.lastlight-skills` /
  // `.lastlight-pi` — or the step's own directory — a symlink to a host path,
  // or commit a file there. Following it would land the harness's rmSync + copy
  // outside the workspace; refusing it failed every turn on that checkout. The
  // harness owns both paths, so it unlinks what is there and stages anyway.
  const stagers = [
    ["skills", ".lastlight-skills", (ws: string, src: string) => stageSkillBundle(ws, "review", [src], "copy")],
    ["pi extensions", ".lastlight-pi", (ws: string, src: string) => stagePiExtensionBundle(ws, "review", [src], "copy")],
  ] as const;

  /** The staged bundle is a real directory under the workspace holding the source. */
  function expectStaged(ws: string, root: string, staged: string[] | undefined, src: string): void {
    expect(staged).toEqual([join(ws, root, "review", basename(src))]);
    expect(lstatSync(join(ws, root)).isDirectory()).toBe(true);
    expect(lstatSync(join(ws, root)).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(ws, root, "review")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(staged![0]!, "index.ts"))).toBe(true);
  }

  for (const [label, root, stage] of stagers) {
    it(`${label}: replaces a symlinked ${root}, leaving its target untouched`, () => {
      const ws = tmp("ll-bundle-ws-");
      const outside = tmp("ll-bundle-outside-");
      mkdirSync(join(outside, "review"));
      writeFileSync(join(outside, "review", "precious.txt"), "keep me");
      symlinkSync(outside, join(ws, root));
      const { dir } = extensions();
      expectStaged(ws, root, stage(ws, dir), dir);
      expect(readFileSync(join(outside, "review", "precious.txt"), "utf8")).toBe("keep me");
      expect(readdirSync(outside)).toEqual(["review"]);
      expect(readdirSync(join(outside, "review"))).toEqual(["precious.txt"]);
    });

    it(`${label}: replaces a symlinked step directory under a real ${root}`, () => {
      const ws = tmp("ll-bundle-ws-");
      const outside = tmp("ll-bundle-outside-");
      writeFileSync(join(outside, "precious.txt"), "keep me");
      mkdirSync(join(ws, root));
      symlinkSync(outside, join(ws, root, "review"));
      const { dir } = extensions();
      expectStaged(ws, root, stage(ws, dir), dir);
      expect(readdirSync(outside)).toEqual(["precious.txt"]);
    });

    it(`${label}: replaces a ${root} (or step directory) that is a file`, () => {
      const ws = tmp("ll-bundle-ws-");
      writeFileSync(join(ws, root), "x");
      const { dir } = extensions();
      expectStaged(ws, root, stage(ws, dir), dir);

      const ws2 = tmp("ll-bundle-ws-");
      mkdirSync(join(ws2, root));
      writeFileSync(join(ws2, root, "review"), "x");
      expectStaged(ws2, root, stage(ws2, dir), dir);
    });

    it(`${label}: a step staging nothing leaves a symlinked or file ${root} alone`, () => {
      const ws = tmp("ll-bundle-ws-");
      const outside = tmp("ll-bundle-outside-");
      mkdirSync(join(outside, "review"));
      symlinkSync(outside, join(ws, root));
      const none = label === "skills" ? stageSkillBundle(ws, "review", [], "copy") : stagePiExtensionBundle(ws, "review", [], "copy");
      expect(none).toBeUndefined();
      expect(lstatSync(join(ws, root)).isSymbolicLink()).toBe(true);
      expect(existsSync(join(outside, "review"))).toBe(true);
    });
  }
});

/**
 * A process an earlier turn left running in the container can swap the step's
 * bundle directory for a link to a host directory between the harness making
 * it and copying into it. The copy goes through agent-fs's pinned writers: it
 * lands in the directory that was made (Linux) or is refused, never written
 * through the link.
 */
describe("staging into a bundle directory a live sandbox swaps for a link", () => {
  afterEach(() => __setAgentFsRaceHookForTest(undefined));
  const stagers = [
    ["skills", ".lastlight-skills", (ws: string, src: string) => stageSkillBundle(ws, "review", [src], "copy")],
    ["pi extensions", ".lastlight-pi", (ws: string, src: string) => stagePiExtensionBundle(ws, "review", [src], "copy")],
  ] as const;
  for (const [label, root, stage] of stagers) {
    it(`${label}: never writes into the link's target`, () => {
      const ws = realpathSync(tmp("ll-bundle-ws-"));
      const outside = realpathSync(tmp("ll-bundle-outside-"));
      writeFileSync(join(outside, "precious.txt"), "keep me");
      const stepDir = join(ws, root, "review");
      let swapped = false;
      __setAgentFsRaceHookForTest((p) => {
        if (swapped || p !== stepDir) return;
        swapped = true;
        renameSync(p, `${p}.moved`);
        symlinkSync(outside, p);
      });
      const { dir } = extensions();
      try {
        stage(ws, dir);
      } catch (err) {
        expect(err).toBeInstanceOf(UnsafeBundlePathError);
      }
      expect(swapped).toBe(true);
      expect(readdirSync(outside)).toEqual(["precious.txt"]);
      expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("keep me");
    });
  }
});

const SRC = (rel: string) => readFileSync(join(import.meta.dirname, "../../src/sandbox", rel), "utf8");

describe("container backends — extensions as --extension, path-asserted", () => {
  it("smol passes each staged path as --extension, only under its workspace", () => {
    const smol = SRC("smol.ts");
    expect(smol).toContain('piArgs.push("--extension", path)');
    expect(smol).toMatch(/!path\.startsWith\(`\$\{SMOL_WORKSPACE_DIR\}\/`\) \|\| path\.includes\("\.\."\) \|\| !PATH_RE\.test\(path\)/);
  });

  it("both container adapters hand the driver the staged paths and stage under the workspace by copy", () => {
    const sandbox = SRC("sandbox.ts");
    expect(sandbox.match(/extensionPaths: opts\.piExtensionPaths,/g)).toHaveLength(2);
    expect(sandbox.match(/stagePiExtensionBundle\([^)]*"copy"\)/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("kubernetes refuses extensions (the boot already does) rather than running without them", () => {
    const k8s = SRC("k8s/kubernetes-sandbox.ts");
    expect(k8s).toMatch(/stagePiExtensions\([^)]*\)[^{]*\{\s*if \(hostPaths\?\.length\) \{\s*throw new Error/);
    expect(k8s).toMatch(/if \(opts\.piExtensionPaths\?\.length\) \{\s*throw new Error/);
    // Its (secret-free) pi config rides the creds Secret with the rest of the env;
    // the pi secrets lead the prompt instead (kubernetes-sandbox.test.ts).
    expect(k8s).toContain("env: { ...this.opts.env, ...opts.sandboxEnv, ...(opts.credentialEnv ?? {}) },");
  });
});

describe("container adapters hand the driver the pi secrets for the stdin frame", () => {
  const base = { model: "m", sandboxEnv: {}, agentCwd: "/w", timeoutSeconds: 60, gateTimeoutSeconds: 60 };
  const secrets = { DOCS_KEY: "v-secret-123" };

  for (const backend of ["docker", "smol"] as const) {
    it(`${backend}: piSecrets → the driver's stdinSecrets, nothing added to credentialEnv`, async () => {
      const sandbox = sandboxFor(backend, { taskId: "t", egress: { unrestricted: false, hosts: [] }, env: {}, stateDir: tmp("ll-pi-state-") });
      const runAgent = vi.fn(async () => {});
      if (backend === "docker") (sandbox as unknown as { sbx: unknown }).sbx = { sandbox: { runAgent }, workDir: "/w", cleanup: async () => {} };
      else (sandbox as unknown as { driver: unknown }).driver = { runAgent };
      const agentContext = { path: "/w/AGENTS.md", content: "PERSONA" };
      await sandbox.runAgent("t", "go", { ...base, piSecrets: secrets, agentContext }, () => {});
      const driverOpts = (runAgent.mock.calls[0] as unknown as [string, string, Record<string, unknown>])[2];
      expect(driverOpts.stdinSecrets).toEqual(secrets);
      expect(driverOpts.agentContext).toEqual(agentContext);
      expect(driverOpts.credentialEnv).toBeUndefined();
    });
  }
});
