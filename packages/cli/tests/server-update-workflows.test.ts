/**
 * `lastlight server update` and the overlay check (#435 Phase 6, slice 4;
 * review fix: deploy safety). The overlay's NEW commit is staged in a temp
 * tree and checked inside the release's agent image (under its registry name,
 * or the `--local` candidate tag) BEFORE the live `instance/` moves, before the
 * image takes the local `lastlight-agent` name and before any restart; a
 * failed check leaves all three untouched. The check runs for every overlay,
 * with the running server's workflow records when it can read them.
 *
 * docker, git, tar and compose are mocked: every command is recorded, in
 * order. `tar -xf` writes the "new commit" ({@link candidate}) into the staged
 * directory, as `git archive` + `tar` would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Every command run, as `cmd arg arg …`. */
const calls: string[] = [];
/** Exit code for a spawned command whose line matches. */
let exitFor: (line: string) => number = () => 0;
/** The overlay's upstream commit, as files (what `git archive` + `tar` extract). */
let candidate: Record<string, string> = {};
/** What `lastlight-workflows hashes` prints in the running container; null = no running agent. */
let runningHashes: string | null = null;
/** The `--previous-hashes` file's content, read when the check ran (the file is gone after). */
let hashesSeen: string | null = null;

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (cmd: string, args: string[]) => {
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      const at = args.indexOf("--previous-hashes");
      if (at >= 0) {
        const mount = args.find((a) => a.endsWith(":/previous-hashes.json:ro"));
        hashesSeen = mount ? readFileSync(mount.split(":")[0]!, "utf8") : null;
      }
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", exitFor(line)));
      return child;
    },
    execFile: (cmd: string, args: string[], opts: unknown, cb?: (err: Error | null, out?: { stdout: string; stderr: string }) => void) => {
      const callback = typeof opts === "function" ? (opts as typeof cb) : cb;
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      let stdout = "";
      let err: Error | null = null;
      if (line.includes("command -v lastlight-workflows")) stdout = "/usr/local/bin/lastlight-workflows\n";
      else if (line.includes("rev-parse @{u}")) stdout = "c0ffee1234567890\n";
      else if (cmd === "tar" && args[0] === "-xf") writeTree(args[args.indexOf("-C") + 1]!, candidate);
      else if (line.includes("lastlight-workflows hashes")) {
        if (runningHashes === null) err = new Error("service \"agent\" is not running");
        else stdout = `${runningHashes}\n`;
      }
      queueMicrotask(() => callback?.(err, { stdout, stderr: "" }));
      return new EventEmitter();
    },
    execFileSync: () => "",
  };
});

const { serverUpdate } = await import("../src/cli-server.js");

const WORKFLOW = `export const definition = {};\n`;
let home: string;
let instance: string;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  calls.length = 0;
  exitFor = () => 0;
  runningHashes = null;
  hashesSeen = null;
  home = mkdtempSync(join(tmpdir(), "lastlight-update-"));
  instance = join(home, "instance");
  mkdirSync(join(home, ".git"));
  mkdirSync(join(instance, "workflows"), { recursive: true });
  mkdirSync(join(instance, ".git"));
  mkdirSync(join(instance, "secrets"));
  writeFileSync(join(instance, "config.yaml"), "deploy:\n  version: v9.9.8\n");
  candidate = { "config.yaml": "deploy:\n  version: v9.9.9\n" };
  vi.stubGlobal("fetch", async () => ({ ok: true }));
  vi.spyOn(console, "log").mockImplementation(() => {});
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const update = (extra: Record<string, unknown> = {}) => serverUpdate({ home, core: false, prune: false, ...extra });
const indexOf = (pattern: RegExp): number => calls.findIndex((c) => pattern.test(c));
const IMAGE = "ghcr.io/nearform/lastlight-agent:v9.9.9";
const CHECK = /^docker run --rm --entrypoint lastlight-workflows -v (\S+):\/overlay:ro /;
/** The tree the check mounted at /overlay. */
const checkedDir = (): string => CHECK.exec(calls[indexOf(CHECK)]!)![1]!;
const MERGE = /^git -C \S+\/instance merge --ff-only c0ffee1234567890$/;

describe("server update: the overlay is checked as a candidate before anything live changes", () => {
  it("stages the new commit, checks it in the pinned image, then moves instance/, re-tags and restarts", async () => {
    candidate["workflows/pr-review.ts"] = WORKFLOW;
    await update();
    const fetch = indexOf(/^git -C \S+\/instance fetch$/);
    const archive = indexOf(/^git -C \S+\/instance archive --format=tar -o \S+ c0ffee1234567890$/);
    const pull = indexOf(new RegExp(`^docker pull ${IMAGE}$`));
    const check = indexOf(CHECK);
    const merge = indexOf(MERGE);
    const tag = indexOf(new RegExp(`^docker tag ${IMAGE} lastlight-agent$`));
    const up = indexOf(/ up -d /);
    expect(fetch).toBeGreaterThanOrEqual(0);
    expect(archive).toBeGreaterThan(fetch);
    // The image tag comes from the CANDIDATE's deploy.version (v9.9.9), not the live one.
    expect(pull).toBeGreaterThan(archive);
    expect(check).toBeGreaterThan(pull);
    expect(calls[check]).toContain(` ${IMAGE} check /overlay`);
    expect(checkedDir()).not.toBe(instance);
    expect(calls[check]).toContain(`-v ${join(instance, "secrets")}:/overlay/secrets:ro`);
    expect(merge).toBeGreaterThan(check);
    expect(tag).toBeGreaterThan(merge);
    expect(up).toBeGreaterThan(tag);
    expect(indexOf(/ pull --ff-only/)).toBe(-1); // never a blind pull into the live checkout
  });

  it("a failed check leaves the live overlay, its graphs and the image tags untouched, and restarts nothing", async () => {
    candidate["workflows/pr-review.ts"] = WORKFLOW;
    candidate["workflow-graphs/pr-review@1-fork.2.json"] = "{}";
    exitFor = (line) => (CHECK.test(line) ? 1 : 0);
    await expect(update()).rejects.toThrow("process.exit(1)");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(indexOf(CHECK)).toBeGreaterThanOrEqual(0);
    expect(indexOf(MERGE)).toBe(-1);
    expect(readFileSync(join(instance, "config.yaml"), "utf8")).toContain("v9.9.8");
    expect(existsSync(join(instance, "workflow-graphs"))).toBe(false);
    expect(indexOf(/^docker tag /)).toBe(-1);
    expect(indexOf(/ up -d /)).toBe(-1);
    expect(indexOf(/--force-recreate/)).toBe(-1);
    expect(existsSync(checkedDir())).toBe(false); // the staged tree is cleaned up
  });

  it("lands the candidate's extracted graphs in the live instance/ only after the check passed", async () => {
    candidate["workflow-graphs/pr-review@1-fork.2.json"] = '{"sourceHash":"x"}';
    await update();
    expect(readFileSync(join(instance, "workflow-graphs", "pr-review@1-fork.2.json"), "utf8")).toBe('{"sourceHash":"x"}');
  });

  it("checks an overlay with no workflows/*.ts too (config, routes:, the catalog against the new release)", async () => {
    candidate["workflows/notes.md"] = "not a workflow";
    await update();
    expect(indexOf(CHECK)).toBeGreaterThanOrEqual(0);
    expect(indexOf(MERGE)).toBeGreaterThan(indexOf(CHECK));
  });

  it("passes the running server's workflow records to the check, read inside the live agent container", async () => {
    candidate["workflows/greeter.ts"] = WORKFLOW;
    runningHashes = JSON.stringify({ greeter: { version: "1", hash: "abc" } });
    await update();
    const read = indexOf(/ exec -T --user lastlight agent lastlight-workflows hashes$/);
    const check = indexOf(CHECK);
    expect(read).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(read);
    expect(calls[check]).toMatch(/ check \/overlay --previous-hashes \/previous-hashes\.json$/);
    expect(JSON.parse(hashesSeen!)).toEqual({ greeter: { version: "1", hash: "abc" } });
  });

  it("checks without records when no agent is running (first deploy): boot enforces the version rule", async () => {
    candidate["workflows/greeter.ts"] = WORKFLOW;
    await update();
    expect(calls[indexOf(CHECK)]).not.toContain("--previous-hashes");
  });

  it("--no-overlay checks the live instance/ in place", async () => {
    writeFileSync(join(instance, "workflows", "added.ts"), WORKFLOW);
    await update({ overlay: false });
    expect(indexOf(/ fetch$/)).toBe(-1);
    expect(checkedDir()).toBe(instance);
    expect(calls[indexOf(CHECK)]).not.toContain("/overlay/secrets");
  });

  it("--skip-workflow-check deploys without running it, still moving instance/ forward", async () => {
    candidate["workflows/pr-review.ts"] = WORKFLOW;
    exitFor = (line) => (CHECK.test(line) ? 1 : 0);
    await update({ workflowCheck: false });
    expect(indexOf(/lastlight-workflows/)).toBe(-1);
    expect(indexOf(MERGE)).toBeGreaterThanOrEqual(0);
    expect(indexOf(/ up -d /)).toBeGreaterThan(indexOf(MERGE));
  });
});

describe("server update --local: the agent image is built under a candidate tag", () => {
  const CANDIDATE = "lastlight-agent:candidate";

  it("builds the candidate, checks it, then re-tags lastlight-agent, builds the sandboxes and restarts", async () => {
    candidate["workflows/added.ts"] = WORKFLOW;
    await update({ local: true });
    const build = indexOf(new RegExp(`^docker build -f apps/server/Dockerfile -t ${CANDIDATE} .*\\.$`));
    const check = indexOf(CHECK);
    const merge = indexOf(MERGE);
    const tag = indexOf(new RegExp(`^docker tag ${CANDIDATE} lastlight-agent$`));
    const sandbox = indexOf(/ build sandbox-base$/);
    const up = indexOf(/ up -d /);
    expect(build).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(build);
    expect(calls[check]).toContain(` ${CANDIDATE} check /overlay`);
    expect(merge).toBeGreaterThan(check);
    expect(tag).toBeGreaterThan(merge);
    expect(sandbox).toBeGreaterThan(tag);
    expect(up).toBeGreaterThan(sandbox);
    expect(indexOf(/ build agent /)).toBe(-1); // compose never re-tags lastlight-agent before the check
  });

  it("a failed check leaves lastlight-agent and the sandbox images as they were", async () => {
    candidate["workflows/added.ts"] = WORKFLOW;
    exitFor = (line) => (CHECK.test(line) ? 1 : 0);
    await expect(update({ local: true })).rejects.toThrow("process.exit(1)");
    expect(indexOf(/^docker tag /)).toBe(-1);
    expect(indexOf(/ build sandbox/)).toBe(-1);
    expect(indexOf(MERGE)).toBe(-1);
    expect(indexOf(/ up -d /)).toBe(-1);
  });
});
