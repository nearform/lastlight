/**
 * The in-process workflow handlers read files an agent (or a PR's author)
 * controls: a fan-out branch's `context_file` and the reviewer's
 * `reviewer-verdict.md`. Each fixture builds real symlinks and FIFOs in a
 * fresh temp dir. A FIFO case proves the harness never opened it by asserting
 * the refusal and that the FIFO is still there, untouched — never by timing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorConfig } from "lastlight-workflow-engine";
import { branchContextAppendix } from "#src/workflows/handlers/fanout.js";
import { fileVerdictReader } from "#src/workflows/handlers/verdict-reader.js";

let base: string;
let outside: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "handlers-agent-fs-")));
  outside = join(base, "host");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.md"), "HOST-SECRET\nVERDICT: APPROVED\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const mkfifo = (p: string) => execFileSync("mkfifo", [p]);
const where = { phase: "site-review", branch: "b1" };

describe("fan-out context_file", () => {
  const SITE = ".lastlight/pr-review/sites/s1.md";
  let cwd: string;
  beforeEach(() => {
    cwd = join(base, "ws");
    mkdirSync(join(cwd, ".lastlight/pr-review/sites"), { recursive: true });
  });

  it("attaches a regular file verbatim", () => {
    writeFileSync(join(cwd, SITE), "site plan body");
    expect(branchContextAppendix(cwd, SITE, where)).toContain("site plan body");
  });

  it("refuses a symlinked site file — the host file never reaches the prompt", () => {
    symlinkSync(join(outside, "secret.md"), join(cwd, SITE));
    const text = branchContextAppendix(cwd, SITE, where);
    expect(text).toContain("NOT AVAILABLE");
    expect(text).not.toContain("HOST-SECRET");
  });

  it("refuses a symlinked parent directory", () => {
    rmSync(join(cwd, ".lastlight/pr-review/sites"), { recursive: true });
    mkdirSync(join(outside, "sites"));
    writeFileSync(join(outside, "sites", "s1.md"), "HOST-SECRET");
    symlinkSync(join(outside, "sites"), join(cwd, ".lastlight/pr-review/sites"));
    expect(branchContextAppendix(cwd, SITE, where)).not.toContain("HOST-SECRET");
  });

  it("refuses a FIFO without opening it", () => {
    mkfifo(join(cwd, SITE));
    expect(branchContextAppendix(cwd, SITE, where)).toContain("NOT AVAILABLE");
    expect(lstatSync(join(cwd, SITE)).isFIFO()).toBe(true);
  });
});

describe("reviewer-verdict.md fallback (repo mode)", () => {
  const config = () => ({ sandboxDir: join(base, "sandboxes") }) as unknown as ExecutorConfig;
  let issueDir: string;
  beforeEach(() => {
    issueDir = join(base, "sandboxes", "task-1", "widget", ".lastlight", "issue-7");
    mkdirSync(issueDir, { recursive: true });
  });
  const read = () => fileVerdictReader.read({ config: config(), repo: "widget", issueDir: ".lastlight/issue-7", taskId: "task-1" });

  it("reads a regular verdict file", () => {
    writeFileSync(join(issueDir, "reviewer-verdict.md"), "VERDICT: REQUEST_CHANGES\n");
    // With the file's text, so the step can tell a file the turn wrote from one it found (#655).
    expect(read()).toEqual({ verdict: "REQUEST_CHANGES", viaFallback: false, text: "VERDICT: REQUEST_CHANGES\n" });
  });

  it("refuses a symlinked verdict file", () => {
    symlinkSync(join(outside, "secret.md"), join(issueDir, "reviewer-verdict.md"));
    expect(read()).toBeUndefined();
  });

  it("refuses a FIFO without opening it", () => {
    mkfifo(join(issueDir, "reviewer-verdict.md"));
    expect(read()).toBeUndefined();
    expect(lstatSync(join(issueDir, "reviewer-verdict.md")).isFIFO()).toBe(true);
  });

  it("reads only the head of an oversize file", () => {
    writeFileSync(join(issueDir, "reviewer-verdict.md"), `VERDICT: APPROVED\n${"x".repeat(1024 * 1024)}`);
    expect(read()).toMatchObject({ verdict: "APPROVED" });
  });
});
