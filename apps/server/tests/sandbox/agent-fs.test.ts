import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __setAgentFsRaceHookForTest,
  AgentFsError,
  appendAgentFile,
  assertInsideRoot,
  copyAgentTree,
  ensureAgentDir,
  isSafeRelPath,
  listAgentDir,
  openAgentDir,
  readAgentFile,
  readAgentText,
  removeAgentPath,
  removeAgentTree,
  walkAgentFiles,
  writeAgentFile,
} from "../../src/sandbox/agent-fs.js";

/**
 * Every case builds its fixture in a fresh temp dir: `root` is the
 * agent-writable workspace, `outside` a host directory beside it holding a
 * "secret". Nothing here proves a non-block by timing: a FIFO case asserts the
 * refusal and that the FIFO is still a FIFO no writer ever opened.
 */
let base: string;
let root: string;
let outside: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "agent-fs-")));
  root = join(base, "ws");
  outside = join(base, "host");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, "secret"), "host-secret");
});
afterEach(() => {
  // A case that leaves a directory without owner write/search must not leave the temp dir behind.
  execFileSync("chmod", ["-R", "u+rwx", base]);
  rmSync(base, { recursive: true, force: true });
});

const mkfifo = (p: string) => execFileSync("mkfifo", [p]);

type Expect = { ok: string } | { missing: true } | { code: AgentFsError["code"] };
interface Case {
  name: string;
  setup: () => void;
  rel: string;
  maxBytes?: number;
  expect: Expect;
}

const readCases: Case[] = [
  { name: "regular file", setup: () => writeFileSync(join(root, "a.txt"), "hello"), rel: "a.txt", expect: { ok: "hello" } },
  { name: "missing file", setup: () => {}, rel: "nope.txt", expect: { missing: true } },
  { name: "missing parent", setup: () => {}, rel: "no/such/file", expect: { missing: true } },
  {
    name: "symlink leaf to a file outside the root",
    setup: () => symlinkSync(join(outside, "secret"), join(root, "a.txt")),
    rel: "a.txt",
    expect: { code: "symlink" },
  },
  {
    name: "symlink leaf to a file inside the root",
    setup: () => {
      writeFileSync(join(root, "real.txt"), "x");
      symlinkSync(join(root, "real.txt"), join(root, "a.txt"));
    },
    rel: "a.txt",
    expect: { code: "symlink" },
  },
  {
    name: "symlinked parent directory",
    setup: () => symlinkSync(outside, join(root, "dir")),
    rel: "dir/secret",
    expect: { code: "symlink" },
  },
  {
    name: "FIFO leaf",
    setup: () => mkfifo(join(root, "fifo")),
    rel: "fifo",
    expect: { code: "not_regular" },
  },
  {
    name: "hard link (link count 2)",
    setup: () => linkSync(join(outside, "secret"), join(root, "a.txt")),
    rel: "a.txt",
    expect: { code: "hardlink" },
  },
  {
    name: "oversize file",
    setup: () => writeFileSync(join(root, "big"), "x".repeat(100)),
    rel: "big",
    maxBytes: 10,
    expect: { code: "too_large" },
  },
  { name: ".. in rel", setup: () => {}, rel: "../host/secret", expect: { code: "bad_path" } },
  { name: "absolute rel", setup: () => {}, rel: "/etc/passwd", expect: { code: "bad_path" } },
  { name: "backslash in rel", setup: () => {}, rel: "a\\..\\b", expect: { code: "bad_path" } },
  { name: "directory leaf", setup: () => mkdirSync(join(root, "d")), rel: "d", expect: { code: "not_regular" } },
];

describe("readAgentFile", () => {
  for (const c of readCases) {
    it(c.name, () => {
      c.setup();
      const run = () => readAgentText(root, c.rel, { maxBytes: c.maxBytes ?? 1024 });
      if ("ok" in c.expect) expect(run()).toBe(c.expect.ok);
      else if ("missing" in c.expect) expect(run()).toBeUndefined();
      else {
        let err: unknown;
        try {
          run();
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(AgentFsError);
        expect((err as AgentFsError).code).toBe(c.expect.code);
      }
    });
  }

  it("leaves a refused FIFO a FIFO (it was never opened for a writer)", () => {
    mkfifo(join(root, "fifo"));
    expect(() => readAgentFile(root, "fifo", { maxBytes: 10 })).toThrow(AgentFsError);
    expect(lstatSync(join(root, "fifo")).isFIFO()).toBe(true);
  });

  it("refuses a root that is itself a symlink", () => {
    symlinkSync(outside, join(base, "link-root"));
    expect(() => readAgentFile(join(base, "link-root"), "secret", { maxBytes: 100 })).toThrow(AgentFsError);
  });

  it("keeps the head or tail of an oversize file when asked", () => {
    writeFileSync(join(root, "big"), "0123456789");
    expect(readAgentText(root, "big", { maxBytes: 4, oversize: "head" })).toBe("0123");
    expect(readAgentText(root, "big", { maxBytes: 4, oversize: "tail" })).toBe("6789");
  });
});

describe("isSafeRelPath", () => {
  it.each([
    ["a/b.md", true],
    [".git/info/exclude", true],
    ["", false],
    ["a//b", false],
    ["a/./b", false],
    ["a/../b", false],
    ["/a", false],
    ["a\\b", false],
    ["a\0b", false],
  ])("%j → %s", (rel, ok) => expect(isSafeRelPath(rel)).toBe(ok));
});

describe("writeAgentFile", () => {
  it("creates missing parents and writes a regular file", () => {
    writeAgentFile(root, "a/b/c.txt", "data");
    expect(readFileSync(join(root, "a/b/c.txt"), "utf8")).toBe("data");
  });

  it("replaces a symlink leaf instead of writing through it", () => {
    symlinkSync(join(outside, "secret"), join(root, "a.txt"));
    writeAgentFile(root, "a.txt", "new");
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
    expect(lstatSync(join(root, "a.txt")).isFile()).toBe(true);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("new");
  });

  it("replaces a hard link instead of writing into the shared inode", () => {
    linkSync(join(outside, "secret"), join(root, "a.txt"));
    writeAgentFile(root, "a.txt", "new");
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });

  it("replaces a FIFO leaf without opening it", () => {
    mkfifo(join(root, "fifo"));
    writeAgentFile(root, "fifo", "x");
    expect(lstatSync(join(root, "fifo")).isFile()).toBe(true);
  });

  it("refuses a symlinked parent directory", () => {
    symlinkSync(outside, join(root, "dir"));
    expect(() => writeAgentFile(root, "dir/secret", "pwn")).toThrow(AgentFsError);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });

  it("refuses .. and absolute paths", () => {
    expect(() => writeAgentFile(root, "../host/secret", "pwn")).toThrow(AgentFsError);
    expect(() => writeAgentFile(root, join(outside, "secret"), "pwn")).toThrow(AgentFsError);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });
});

describe("appendAgentFile", () => {
  it("creates then appends to a regular file", () => {
    appendAgentFile(root, "x/log", "a");
    appendAgentFile(root, "x/log", "b");
    expect(readFileSync(join(root, "x/log"), "utf8")).toBe("ab");
  });

  it.each([
    ["symlink", () => symlinkSync(join(outside, "secret"), join(root, "log")), "symlink"],
    ["FIFO", () => mkfifo(join(root, "log")), "not_regular"],
    ["hard link", () => linkSync(join(outside, "secret"), join(root, "log")), "hardlink"],
  ] as const)("refuses a %s leaf", (_n, setup, code) => {
    setup();
    let err: unknown;
    try {
      appendAgentFile(root, "log", "pwn");
    } catch (e) {
      err = e;
    }
    expect((err as AgentFsError).code).toBe(code);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });

  it("refuses a symlinked parent", () => {
    symlinkSync(outside, join(root, "dir"));
    expect(() => appendAgentFile(root, "dir/secret", "pwn")).toThrow(AgentFsError);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });
});

/** Lock every directory in `paths` (mode applied deepest first, so the walk below can still reach them). */
function lockDirs(paths: [string, number][]): void {
  for (const [p, mode] of [...paths].reverse()) execFileSync("chmod", [mode.toString(8), p]);
}

describe("removeAgentTree", () => {
  it("removes a tree whose directories lack owner write or search permission", () => {
    const ws = join(root, "task");
    mkdirSync(join(ws, "ro/none/deep"), { recursive: true });
    writeFileSync(join(ws, "ro/big"), "x".repeat(1024));
    writeFileSync(join(ws, "ro/none/deep/f"), "x");
    lockDirs([[join(ws, "ro"), 0o500], [join(ws, "ro/none"), 0o000]]);
    // The plain recursive rm the harness used before cannot remove it.
    expect(() => rmSync(ws, { recursive: true, force: true })).toThrow();

    removeAgentTree(ws);

    expect(existsSync(ws)).toBe(false);
  });

  it("never changes the mode of what a symlink in the tree names", () => {
    const ws = join(root, "task");
    mkdirSync(join(ws, "ro"), { recursive: true });
    mkdirSync(join(outside, "locked"));
    symlinkSync(join(outside, "locked"), join(ws, "ro", "link"));
    symlinkSync(join(outside, "locked"), join(ws, "link-top"));
    lockDirs([[join(outside, "locked"), 0o500], [join(ws, "ro"), 0o500]]);

    removeAgentTree(ws);

    expect(existsSync(ws)).toBe(false);
    expect(lstatSync(join(outside, "locked")).mode & 0o777).toBe(0o500);
  });

  it("removes a tree whose parent the operator reaches through a link (a symlinked sandboxes root)", () => {
    mkdirSync(join(root, "real-sandboxes", "task", "d"), { recursive: true });
    writeFileSync(join(root, "real-sandboxes", "task", "d", "f"), "x");
    symlinkSync(join(root, "real-sandboxes"), join(root, "sandboxes"));
    removeAgentTree(join(root, "sandboxes", "task"));
    expect(readdirSync(join(root, "real-sandboxes"))).toEqual([]);
  });

  it("is a no-op for a missing path and unlinks a symlink at the path itself", () => {
    expect(() => removeAgentTree(join(root, "nope"))).not.toThrow();
    symlinkSync(outside, join(root, "link"));
    removeAgentTree(join(root, "link"));
    expect(existsSync(join(root, "link"))).toBe(false);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });
});

/**
 * A sandbox process still running can swap a directory in a tree the harness
 * is removing for a link to a host directory. The removal goes level by level
 * through no-follow fds: it either carries on in the directory it opened (Linux,
 * `/proc/self/fd`) or refuses — nothing outside the tree is ever removed.
 */
describe("removeAgentTree on a tree a live sandbox is changing", () => {
  afterEach(() => __setAgentFsRaceHookForTest(undefined));

  it("unlinks a subdirectory that is a symlink to a host directory, never emptying the target", () => {
    const ws = join(root, "task");
    mkdirSync(join(ws, "d"), { recursive: true });
    mkdirSync(join(outside, "tree"));
    writeFileSync(join(outside, "tree", "keep"), "k");
    symlinkSync(join(outside, "tree"), join(ws, "d", "sub"));
    removeAgentTree(ws);
    expect(existsSync(ws)).toBe(false);
    expect(readFileSync(join(outside, "tree", "keep"), "utf8")).toBe("k");
  });

  it("never removes through a subdirectory swapped for a link after it was checked", () => {
    const ws = join(root, "task");
    mkdirSync(join(ws, "d", "e"), { recursive: true });
    writeFileSync(join(ws, "d", "f"), "agent");
    writeFileSync(join(ws, "d", "e", "g"), "agent");
    mkdirSync(join(outside, "tree", "e"), { recursive: true });
    writeFileSync(join(outside, "tree", "f"), "host");
    writeFileSync(join(outside, "tree", "e", "g"), "host");
    let swapped = false;
    __setAgentFsRaceHookForTest((p) => {
      if (swapped || p !== join(ws, "d")) return;
      swapped = true;
      renameSync(p, `${p}.moved`);
      symlinkSync(join(outside, "tree"), p);
    });
    try {
      removeAgentTree(ws);
    } catch (err) {
      expect(err).toBeInstanceOf(AgentFsError);
    }
    expect(swapped).toBe(true);
    expect(readFileSync(join(outside, "tree", "f"), "utf8")).toBe("host");
    expect(readFileSync(join(outside, "tree", "e", "g"), "utf8")).toBe("host");
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });
});

describe("openAgentDir", () => {
  afterEach(() => __setAgentFsRaceHookForTest(undefined));

  it("scrub keeps real directories and the entries `keep` accepts, and never follows a link", () => {
    mkdirSync(join(root, "logs", "refs", "heads"), { recursive: true });
    writeFileSync(join(root, "logs", "HEAD"), "kept");
    writeFileSync(join(root, "logs", "refs", "heads", "main"), "kept");
    symlinkSync(join(outside, "secret"), join(root, "logs", "refs", "heads", "link"));
    symlinkSync(outside, join(root, "logs", "refs", "dirlink"));
    linkSync(join(outside, "secret"), join(root, "logs", "hard"));
    execFileSync("mkfifo", [join(root, "logs", "fifo")]);
    const dir = openAgentDir(root, "")!;
    try {
      dir.scrub("logs", { maxEntries: 100, keep: (st) => st.isFile() && st.nlink === 1 });
    } finally {
      dir.close();
    }
    expect(readdirSync(join(root, "logs")).sort()).toEqual(["HEAD", "refs"]);
    expect(readdirSync(join(root, "logs", "refs")).sort()).toEqual(["heads"]);
    expect(readdirSync(join(root, "logs", "refs", "heads"))).toEqual(["main"]);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });

  it("scrub removes the whole tree past its entry cap, and a link at the top without following it", () => {
    mkdirSync(join(root, "logs"));
    for (let i = 0; i < 5; i++) writeFileSync(join(root, "logs", `f${i}`), "x");
    symlinkSync(outside, join(root, "other"));
    const dir = openAgentDir(root, "")!;
    try {
      dir.scrub("logs", { maxEntries: 3, keep: () => true });
      dir.scrub("other", { maxEntries: 3, keep: () => true });
    } finally {
      dir.close();
    }
    expect(existsSync(join(root, "logs"))).toBe(false);
    expect(existsSync(join(root, "other"))).toBe(false);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });

  it("writes and removes in the directory it pinned, even once that path names a link", () => {
    mkdirSync(join(root, "g"));
    writeFileSync(join(root, "g", "old"), "agent");
    mkdirSync(join(root, "g", "hooks"));
    writeFileSync(join(outside, "old"), "host");
    mkdirSync(join(outside, "hooks"));
    writeFileSync(join(outside, "hooks", "keep"), "host");
    const dir = openAgentDir(root, "g")!;
    let swapped = false;
    __setAgentFsRaceHookForTest((p) => {
      if (swapped || p !== join(root, "g")) return;
      swapped = true;
      renameSync(p, `${p}.moved`);
      symlinkSync(outside, p);
    });
    try {
      for (const op of [() => dir.writeFile("secret", "harness"), () => dir.remove("old"), () => dir.remove("hooks")]) {
        try {
          op();
        } catch (err) {
          expect(err).toBeInstanceOf(AgentFsError);
        }
      }
    } finally {
      dir.close();
    }
    expect(swapped).toBe(true);
    expect(readdirSync(outside).sort()).toEqual(["hooks", "old", "secret"]);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
    expect(readFileSync(join(outside, "old"), "utf8")).toBe("host");
    expect(readFileSync(join(outside, "hooks", "keep"), "utf8")).toBe("host");
  });

  it("refuses a link at the directory itself", () => {
    symlinkSync(outside, join(root, "g"));
    expect(() => openAgentDir(root, "g")).toThrow(AgentFsError);
    expect(openAgentDir(root, "missing")).toBeUndefined();
  });
});

describe("removeAgentPath", () => {
  it("unlinks a symlink leaf, never its target", () => {
    symlinkSync(outside, join(root, "link"));
    expect(removeAgentPath(root, "link")).toBe(true);
    expect(existsSync(join(outside, "secret"))).toBe(true);
    expect(existsSync(join(root, "link"))).toBe(false);
  });

  it("removes a directory without descending into a symlinked subdirectory", () => {
    mkdirSync(join(root, "d/e"), { recursive: true });
    writeFileSync(join(root, "d/e/f"), "x");
    symlinkSync(outside, join(root, "d/link"));
    symlinkSync(join(outside, "secret"), join(root, "d/e/file-link"));
    expect(removeAgentPath(root, "d")).toBe(true);
    expect(existsSync(join(root, "d"))).toBe(false);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });

  it("removes a directory that lacks owner write permission", () => {
    mkdirSync(join(root, "d/e"), { recursive: true });
    writeFileSync(join(root, "d/e/f"), "x");
    lockDirs([[join(root, "d"), 0o500], [join(root, "d/e"), 0o500]]);
    expect(removeAgentPath(root, "d")).toBe(true);
    expect(existsSync(join(root, "d"))).toBe(false);
  });

  it("refuses a symlinked parent component", () => {
    symlinkSync(outside, join(root, "dir"));
    expect(() => removeAgentPath(root, "dir/secret")).toThrow(AgentFsError);
    expect(existsSync(join(outside, "secret"))).toBe(true);
  });

  it("answers false for a missing path", () => {
    expect(removeAgentPath(root, "nope")).toBe(false);
  });
});

describe("ensureAgentDir", () => {
  it("refuses a symlinked component by default and replaces it on request", () => {
    symlinkSync(outside, join(root, "d"));
    expect(() => ensureAgentDir(root, "d/e")).toThrow(AgentFsError);
    expect(existsSync(join(outside, "e"))).toBe(false);
    ensureAgentDir(root, "d/e", { replace: true });
    expect(lstatSync(join(root, "d")).isDirectory()).toBe(true);
    expect(existsSync(join(outside, "e"))).toBe(false);
  });
});

describe("copyAgentTree", () => {
  it("copies regular files and directories, skipping links, FIFOs and hard links", () => {
    const src = join(root, "src");
    mkdirSync(join(src, "sub"), { recursive: true });
    writeFileSync(join(src, "a.md"), "A");
    writeFileSync(join(src, "sub/b.md"), "B");
    symlinkSync(join(outside, "secret"), join(src, "leak.md"));
    symlinkSync(outside, join(src, "leakdir"));
    mkfifo(join(src, "fifo"));
    linkSync(join(outside, "secret"), join(src, "hard.md"));
    const dst = join(base, "dst");
    const r = copyAgentTree(src, dst, { maxFiles: 10, maxBytes: 1024 });
    expect(r.files).toBe(2);
    expect(r.skipped.sort()).toEqual(["fifo", "hard.md", "leak.md", "leakdir"]);
    expect(readFileSync(join(dst, "a.md"), "utf8")).toBe("A");
    expect(readFileSync(join(dst, "sub/b.md"), "utf8")).toBe("B");
    expect(existsSync(join(dst, "leak.md"))).toBe(false);
    expect(lstatSync(join(src, "fifo")).isFIFO()).toBe(true);
  });

  it("replaces a symlink planted in the destination instead of writing through it", () => {
    const src = join(base, "store");
    mkdirSync(src);
    writeFileSync(join(src, "secret"), "staged");
    symlinkSync(join(outside, "secret"), join(root, "secret"));
    copyAgentTree(src, root, { maxFiles: 10, maxBytes: 1024 });
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
    expect(readFileSync(join(root, "secret"), "utf8")).toBe("staged");
  });

  it("refuses a symlinked source or destination root", () => {
    symlinkSync(outside, join(root, "src"));
    expect(() => copyAgentTree(join(root, "src"), join(base, "dst"), { maxFiles: 10, maxBytes: 1024 })).toThrow(AgentFsError);
    symlinkSync(outside, join(base, "dst2"));
    mkdirSync(join(root, "s2"));
    writeFileSync(join(root, "s2/x"), "x");
    expect(() => copyAgentTree(join(root, "s2"), join(base, "dst2"), { maxFiles: 10, maxBytes: 1024 })).toThrow(AgentFsError);
    expect(existsSync(join(outside, "x"))).toBe(false);
  });

  it("enforces the file and byte caps", () => {
    const src = join(root, "src");
    mkdirSync(src);
    for (let i = 0; i < 3; i++) writeFileSync(join(src, `f${i}`), "12345");
    expect(() => copyAgentTree(src, join(base, "d1"), { maxFiles: 2, maxBytes: 1024 })).toThrow(/more than 2 files/);
    expect(() => copyAgentTree(src, join(base, "d2"), { maxFiles: 10, maxBytes: 12 })).toThrow(/more than 12 bytes/);
  });
});

describe("listAgentDir", () => {
  it("lists a real directory and answers undefined for a missing one", () => {
    mkdirSync(join(root, "a/b"), { recursive: true });
    writeFileSync(join(root, "a/b/y"), "");
    writeFileSync(join(root, "a/b/x"), "");
    expect(listAgentDir(root, "a/b")).toEqual(["x", "y"]);
    expect(listAgentDir(root, "")).toEqual(["a"]);
    expect(listAgentDir(root, "a/nope")).toBeUndefined();
  });

  it("refuses a symlinked directory or parent instead of listing through it", () => {
    mkdirSync(join(root, "a"));
    symlinkSync(outside, join(root, "a/link"));
    symlinkSync(outside, join(root, "top"));
    expect(() => listAgentDir(root, "a/link")).toThrow(AgentFsError);
    expect(() => listAgentDir(root, "top/x")).toThrow(AgentFsError);
    symlinkSync(outside, join(base, "rootlink"));
    expect(() => listAgentDir(join(base, "rootlink"), "")).toThrow(AgentFsError);
  });
});

describe("walkAgentFiles", () => {
  it("lists regular files, never descending a symlinked directory or listing links, FIFOs or hard links", () => {
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "a.md"), "A");
    writeFileSync(join(root, "sub/b.md"), "B");
    symlinkSync(outside, join(root, "leakdir"));
    symlinkSync(join(outside, "secret"), join(root, "leak.md"));
    mkfifo(join(root, "fifo"));
    linkSync(join(outside, "secret"), join(root, "hard.md"));
    expect([...walkAgentFiles(root, { maxFiles: 10 }).keys()]).toEqual(["a.md", "sub/b.md"]);
  });

  it("refuses a symlinked root and enforces the file cap", () => {
    symlinkSync(outside, join(base, "rootlink"));
    expect(() => walkAgentFiles(join(base, "rootlink"), { maxFiles: 10 })).toThrow(AgentFsError);
    for (let i = 0; i < 3; i++) writeFileSync(join(root, `f${i}`), "x");
    expect(() => walkAgentFiles(root, { maxFiles: 2 })).toThrow(/more than 2 files/);
  });
});

describe("assertInsideRoot", () => {
  it("accepts a path under the root and refuses one that resolves outside", () => {
    mkdirSync(join(root, "d"));
    expect(assertInsideRoot(root, join(root, "d"))).toBe(join(root, "d"));
    symlinkSync(outside, join(root, "out"));
    expect(() => assertInsideRoot(root, join(root, "out"))).toThrow(AgentFsError);
    expect(readlinkSync(join(root, "out"))).toBe(outside);
  });
});

/**
 * A live sandbox process can swap a directory the harness already checked for
 * a symlink before the write / remove runs. The seam fires at exactly that
 * point (after the parent is checked and pinned, before the operation), and
 * the swap moves the real directory aside and links its name to `outside`.
 * Whatever the platform does — operate on the pinned directory (Linux, via
 * /proc/self/fd) or refuse — nothing may land in, or vanish from, `outside`.
 */
describe("a parent swapped for a link after the check", () => {
  const swapOnce = (dir: string) => {
    let done = false;
    __setAgentFsRaceHookForTest((p) => {
      if (done || p !== dir) return;
      done = true;
      renameSync(dir, `${dir}.moved`);
      symlinkSync(outside, dir);
    });
  };
  afterEach(() => __setAgentFsRaceHookForTest(undefined));
  const outsideNames = () => readdirSync(outside).sort();

  it("writeAgentFile never creates or replaces a file through it", () => {
    mkdirSync(join(root, "stage"));
    swapOnce(join(root, "stage"));
    try {
      writeAgentFile(root, "stage/secret", "harness bytes");
    } catch (err) {
      expect(err).toBeInstanceOf(AgentFsError);
    }
    expect(outsideNames()).toEqual(["secret"]);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });

  it("appendAgentFile never appends through it", () => {
    mkdirSync(join(root, "stage"));
    swapOnce(join(root, "stage"));
    try {
      appendAgentFile(root, "stage/secret", "more");
    } catch (err) {
      expect(err).toBeInstanceOf(AgentFsError);
    }
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
  });

  it("removeAgentPath never removes through it", () => {
    mkdirSync(join(root, "stage"));
    writeFileSync(join(root, "stage", "secret"), "agent copy");
    mkdirSync(join(outside, "tree"));
    writeFileSync(join(outside, "tree", "keep"), "k");
    mkdirSync(join(root, "stage", "tree"));
    swapOnce(join(root, "stage"));
    for (const rel of ["stage/secret", "stage/tree"]) {
      try {
        removeAgentPath(root, rel);
      } catch (err) {
        expect(err).toBeInstanceOf(AgentFsError);
      }
    }
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host-secret");
    expect(readFileSync(join(outside, "tree", "keep"), "utf8")).toBe("k");
  });

  it("ensureAgentDir never creates a directory through it", () => {
    mkdirSync(join(root, "stage"));
    swapOnce(join(root, "stage"));
    try {
      ensureAgentDir(root, "stage/inputs/x");
    } catch (err) {
      expect(err).toBeInstanceOf(AgentFsError);
    }
    expect(outsideNames()).toEqual(["secret"]);
  });
});

describe("directory caps on agent-made trees", () => {
  it("copyAgentTree and walkAgentFiles refuse too many directories or too deep a tree", () => {
    const src = join(root, "src");
    for (let i = 0; i < 5; i++) mkdirSync(join(src, `d${i}`), { recursive: true });
    expect(() => copyAgentTree(src, join(base, "c1"), { maxFiles: 10, maxBytes: 1024, maxDirs: 3 })).toThrow(/more than 3 directories/);
    expect(() => walkAgentFiles(src, { maxFiles: 10, maxDirs: 3 })).toThrow(/more than 3 directories/);
    mkdirSync(join(root, "deep", "a", "b", "c", "d"), { recursive: true });
    expect(() => copyAgentTree(join(root, "deep"), join(base, "c2"), { maxFiles: 10, maxBytes: 1024, maxDepth: 2 })).toThrow(/deeper than 2/);
    expect(() => walkAgentFiles(join(root, "deep"), { maxFiles: 10, maxDepth: 2 })).toThrow(/deeper than 2/);
  });
});
