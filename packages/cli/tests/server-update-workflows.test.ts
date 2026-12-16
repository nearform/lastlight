/**
 * `lastlight server update` and an overlay's TypeScript workflows (#435
 * Phase 6, slice 4): the in-image check runs against the release's agent image
 * BEFORE it takes the local `lastlight-agent` name and before any restart; a
 * failed check stops the deploy there. docker, git and compose are mocked:
 * every spawned command is recorded, in order.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Every command run, as `cmd arg arg …`. */
const calls: string[] = [];
/** Exit code for a spawned command whose line matches. */
let exitFor: (line: string) => number = () => 0;

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (cmd: string, args: string[]) => {
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", exitFor(line)));
      return child;
    },
    execFile: (cmd: string, args: string[], opts: unknown, cb?: (err: Error | null, out: { stdout: string; stderr: string }) => void) => {
      const callback = typeof opts === "function" ? (opts as typeof cb) : cb;
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      // `command -v lastlight-workflows` inside the image: present.
      const stdout = line.includes("command -v lastlight-workflows") ? "/usr/local/bin/lastlight-workflows\n" : "";
      queueMicrotask(() => callback?.(null, { stdout, stderr: "" }));
      return new EventEmitter();
    },
    execFileSync: () => "",
  };
});

const { serverUpdate } = await import("../src/cli-server.js");

const WORKFLOW = `export const definition = {};\n`;
let home: string;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  calls.length = 0;
  exitFor = () => 0;
  home = mkdtempSync(join(tmpdir(), "lastlight-update-"));
  mkdirSync(join(home, ".git"));
  mkdirSync(join(home, "instance", "workflows"), { recursive: true });
  writeFileSync(join(home, "instance", "config.yaml"), "deploy:\n  version: v9.9.9\n");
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

const update = (extra: Record<string, unknown> = {}) =>
  serverUpdate({ home, core: false, overlay: false, prune: false, ...extra });
const indexOf = (pattern: RegExp): number => calls.findIndex((c) => pattern.test(c));
const IMAGE = "ghcr.io/nearform/lastlight-agent:v9.9.9";

describe("server update: overlay workflows", () => {
  it("checks the workflows in the pinned agent image after the pull, before re-tagging and before any restart", async () => {
    writeFileSync(join(home, "instance", "workflows", "pr-review.ts"), WORKFLOW);
    await update();
    const pull = indexOf(new RegExp(`^docker pull ${IMAGE}$`));
    const check = indexOf(
      new RegExp(`^docker run --rm --entrypoint lastlight-workflows -v ${join(home, "instance")}:/overlay:ro ${IMAGE} check /overlay$`),
    );
    const tag = indexOf(new RegExp(`^docker tag ${IMAGE} lastlight-agent$`));
    const up = indexOf(/ up -d /);
    expect(pull).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(pull);
    expect(tag).toBeGreaterThan(check);
    expect(up).toBeGreaterThan(tag);
  });

  it("a failed check stops the deploy before the re-tag and before anything restarts", async () => {
    writeFileSync(join(home, "instance", "workflows", "pr-review.ts"), WORKFLOW);
    exitFor = (line) => (line.includes("lastlight-workflows -v") ? 1 : 0);
    await expect(update()).rejects.toThrow("process.exit(1)");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(indexOf(/lastlight-workflows -v .* check \/overlay$/)).toBeGreaterThanOrEqual(0);
    expect(indexOf(/^docker tag /)).toBe(-1);
    expect(indexOf(/ up -d /)).toBe(-1);
    expect(indexOf(/--force-recreate/)).toBe(-1);
  });

  it("checks the locally built image with --local, before the restart", async () => {
    writeFileSync(join(home, "instance", "workflows", "added.ts"), WORKFLOW);
    await update({ local: true });
    const build = indexOf(/ build agent /);
    const check = indexOf(/^docker run --rm --entrypoint lastlight-workflows -v .* lastlight-agent check \/overlay$/);
    expect(build).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(build);
    expect(indexOf(/ up -d /)).toBeGreaterThan(check);
  });

  it("skips the check entirely when the overlay has no workflows/*.ts", async () => {
    writeFileSync(join(home, "instance", "workflows", "notes.md"), "not a workflow");
    await update();
    expect(indexOf(/lastlight-workflows/)).toBe(-1);
    expect(indexOf(/^docker tag /)).toBeGreaterThanOrEqual(0);
    expect(indexOf(/ up -d /)).toBeGreaterThanOrEqual(0);
  });

  it("--skip-workflow-check deploys without running it", async () => {
    writeFileSync(join(home, "instance", "workflows", "pr-review.ts"), WORKFLOW);
    exitFor = (line) => (line.includes("lastlight-workflows -v") ? 1 : 0);
    await update({ workflowCheck: false });
    expect(indexOf(/lastlight-workflows/)).toBe(-1);
    expect(indexOf(/ up -d /)).toBeGreaterThanOrEqual(0);
  });
});
