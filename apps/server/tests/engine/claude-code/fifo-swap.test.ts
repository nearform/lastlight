/**
 * Host reads of files a claude-code session wrote: the walk's lstat can be
 * stale by the time of the open, so a FIFO renamed over a regular file must be
 * opened non-blocking (and then refused on its fstat), never with a plain
 * blocking open that would freeze the harness.
 *
 * The proof is the open's flags, recorded by a wrapper that refuses a
 * blocking open of a FIFO instead of making it: no timing, nothing can hang.
 */
import { execFileSync } from "node:child_process";
import { constants, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const blockingFifoOpens: string[] = [];

function isFifo(p: unknown): boolean {
  try {
    return typeof p === "string" && lstatSync(p).isFIFO();
  } catch {
    return false;
  }
}

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const openSync = ((path: string, flags: number, mode?: number) => {
    if (isFifo(path) && typeof flags === "number" && (flags & real.constants.O_NONBLOCK) === 0) {
      blockingFifoOpens.push(path);
      throw Object.assign(new Error("blocking open of a FIFO"), { code: "EWOULDBLOCK" });
    }
    return real.openSync(path, flags, mode);
  }) as typeof real.openSync;
  return { ...real, default: { ...real, openSync }, openSync };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open = (async (path: string, flags: number, mode?: number) => {
    if (isFifo(path) && typeof flags === "number" && (flags & constants.O_NONBLOCK) === 0) {
      blockingFifoOpens.push(path);
      throw Object.assign(new Error("blocking open of a FIFO"), { code: "EWOULDBLOCK" });
    }
    return real.open(path, flags, mode);
  }) as typeof real.open;
  // The walk's lstat saw a regular file: the FIFO is swapped in after it.
  const lstat = (async (path: string) => {
    const st = await real.lstat(path);
    if (st.isFIFO()) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { isFIFO: () => false, isFile: () => true, size: 0 });
    return st;
  }) as typeof real.lstat;
  return { ...real, default: { ...real, open, lstat }, open, lstat };
});

const { openNoteUnder } = await import("#src/engine/claude-code/publish-notes.js");
const { scanTreeForToken } = await import("#src/engine/claude-code/leak-scan.js");

let root: string;
beforeEach(() => {
  blockingFifoOpens.length = 0;
  root = realpathSync(mkdtempSync(join(tmpdir(), "ll-fifo-swap-")));
  mkdirSync(join(root, "notes"));
  execFileSync("mkfifo", [join(root, "notes", "plan.md")]);
  writeFileSync(join(root, "notes", "ok.md"), "fine\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a FIFO swapped in after the walk's lstat", () => {
  it("is opened non-blocking and refused when a note is read", () => {
    expect(openNoteUnder(join(root, "notes", "plan.md"), root, 1024)).toBeNull();
    expect(blockingFifoOpens).toEqual([]);
    expect(openNoteUnder(join(root, "notes", "ok.md"), root, 1024)?.toString()).toBe("fine\n");
  });

  it("is opened non-blocking and reported unreadable by the leak scan", async () => {
    const res = await scanTreeForToken(root, "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    expect(blockingFifoOpens).toEqual([]);
    expect(res).toEqual({ hits: [], incomplete: true });
  });
});
