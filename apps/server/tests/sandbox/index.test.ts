import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, execFileSync: vi.fn() };
});

// index.ts now logs via the pino LoggerPort instead of console — mock the
// logger module so tests can inspect captured info/warn calls (and so the
// suite's stderr stays free of real pino JSON) instead of spying on console.
const { infoSpy, warnSpy } = vi.hoisted(() => ({ infoSpy: vi.fn(), warnSpy: vi.fn() }));
vi.mock("#src/logging/logger.js", () => {
  const noopLogger = {
    debug: vi.fn(),
    info: infoSpy,
    warn: warnSpy,
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => noopLogger,
  };
  return { logger: () => noopLogger };
});

beforeEach(() => {
  infoSpy.mockClear();
  warnSpy.mockClear();
});

import { execFileSync } from "child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import {
  __prePopulateWorkspaceForTest as prePopulateWorkspaceRaw,
  WorkspaceBusyError,
  cleanupOrphanedSandboxes,
} from "#src/sandbox/index.js";
import { markRunLive, __resetLiveRunsForTest } from "#src/workflows/live-runs.js";
import { HOST_GIT_SAFE_ARGS } from "#src/sandbox/host-git.js";

const mockExec = vi.mocked(execFileSync);
const { execFileSync: execFileSyncReal } = await vi.importActual<typeof import("child_process")>("child_process");

/** Harness-only state dirs for the test workspaces, outside every one of them. */
const HARNESS_ROOT = mkdtempSync(join(tmpdir(), "ll-prepop-harness-"));
const harnessOf = (workDir: string): string => join(HARNESS_ROOT, basename(workDir));
const markerOf = (workDir: string): string => join(harnessOf(workDir), "run");
const prePopulateWorkspace = (workDir: string, pre: Parameters<typeof prePopulateWorkspaceRaw>[1]): void =>
  prePopulateWorkspaceRaw(workDir, pre, harnessOf(workDir));

const TOKEN = "ghs_secret123ABC_xyz";

/**
 * Every execFileSync invocation's argv (args[1]), minus the safe prefix
 * `hostGit` puts on every host git call (asserted separately below).
 */
function calledArgs(): string[][] {
  return mockExec.mock.calls.map((c) => {
    const argv = (c[1] as string[]) ?? [];
    const n = HOST_GIT_SAFE_ARGS.length;
    return argv.slice(0, n).join("\0") === HOST_GIT_SAFE_ARGS.join("\0") ? argv.slice(n) : argv;
  });
}

/** The working directory of the call whose (unprefixed) argv matches. */
function cwdOf(match: (argv: string[]) => boolean): string | undefined {
  const i = calledArgs().findIndex(match);
  return i < 0 ? undefined : ((mockExec.mock.calls[i][2] as { cwd?: string }) ?? {}).cwd;
}

/**
 * The git subcommand of an argv, skipping the `-C <dir>` / `-c <cfg>` top-level
 * options the auth wiring prepends (`git -C dir -c http…=… fetch …`).
 */
function gitVerb(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-C" || a === "-c") { i++; continue; }
    if (a.startsWith("-")) continue;
    return a;
  }
  return "";
}

/** Every call's resolved git subcommand, in order. */
function gitVerbs(): string[] {
  return calledArgs().map(gitVerb);
}

/** The single `clone` invocation's argv (throws if not exactly one). */
function findClone(): string[] {
  const clones = calledArgs().filter((a) => gitVerb(a) === "clone");
  if (clones.length !== 1) throw new Error(`expected exactly one clone, got ${clones.length}`);
  return clones[0];
}

/** Base64 of `x-access-token:<token>` — the credential carried on the `-c` arg. */
function authB64(token: string): string {
  return Buffer.from(`x-access-token:${token}`).toString("base64");
}

describe("prePopulateWorkspace token-leak protection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mockExec.mockReset();
  });

  it("clones from a plain URL (no token embedded) and authenticates via -c extraheader", () => {
    mockExec.mockReturnValue(Buffer.from(""));
    prePopulateWorkspace("/tmp/work", {
      owner: "cliftonc",
      repo: "lastlight",
      branch: "opencode-fork",
      token: TOKEN,
    });
    const clone = findClone();
    // The URL is plain — the token never appears in it.
    const url = clone.find((a) => a.startsWith("https://"))!;
    expect(url).toBe("https://github.com/cliftonc/lastlight.git");
    expect(clone.join(" ")).not.toContain(TOKEN);
    // Auth rides a one-shot `-c http.extraheader=AUTHORIZATION: basic <b64>`.
    const cfg = clone[clone.indexOf("-c") + 1];
    expect(cfg).toBe(`http.https://github.com/.extraheader=AUTHORIZATION: basic ${authB64(TOKEN)}`);
  });

  it("normalizes origin to a credential-free URL after cloning", () => {
    mockExec.mockReturnValue(Buffer.from(""));
    prePopulateWorkspace("/tmp/work", {
      owner: "cliftonc", repo: "lastlight", branch: "opencode-fork", token: TOKEN,
    });
    const setUrl = calledArgs().find((a) => a.includes("set-url"))!;
    expect(setUrl).toEqual(["remote", "set-url", "origin", "https://github.com/cliftonc/lastlight.git"]);
    expect(cwdOf((a) => a.includes("set-url"))).toBe("/tmp/work/lastlight");
  });

  it("runs every host git call through the safe prefix with a minimal environment", () => {
    mockExec.mockReturnValue(Buffer.from(""));
    process.env.LL_TEST_HARNESS_SECRET = "must-not-reach-git";
    try {
      prePopulateWorkspace("/tmp/work", {
        owner: "cliftonc", repo: "lastlight", branch: "opencode-fork", baseBranch: "main", token: TOKEN,
      });
    } finally {
      delete process.env.LL_TEST_HARNESS_SECRET;
    }
    expect(mockExec.mock.calls.length).toBeGreaterThan(0);
    for (const [cmd, argv, opts] of mockExec.mock.calls) {
      expect(cmd).toBe("git");
      expect((argv as string[]).slice(0, HOST_GIT_SAFE_ARGS.length)).toEqual([...HOST_GIT_SAFE_ARGS]);
      const env = (opts as { env: NodeJS.ProcessEnv }).env;
      expect(env.LL_TEST_HARNESS_SECRET).toBeUndefined();
      expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(env.GIT_ASKPASS).toBe("");
    }
    // The clone never runs inside the (agent-writable) workspace.
    expect(cwdOf((a) => a.includes("clone"))).toBe("/tmp");
  });

  it("does not leak the token into the success log line", () => {
    mockExec.mockReturnValue(Buffer.from(""));
    prePopulateWorkspace("/tmp/work", {
      owner: "cliftonc",
      repo: "lastlight",
      branch: "opencode-fork",
      token: TOKEN,
    });
    const joined = infoSpy.mock.calls.flat().map((v) => JSON.stringify(v)).join("\n");
    expect(joined).not.toContain(TOKEN);
  });

  it("redacts the token AND its base64 from the warning when git clone fails", () => {
    // execFileSync surfaces command failures with an Error whose .message
    // echoes the full command — now the `-c http.extraheader=…: basic <b64>`
    // arg rather than an auth URL. Reproduce that shape.
    const b64 = authB64(TOKEN);
    const failure = new Error(
      `Command failed: git -c http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64} ` +
      `clone --branch opencode-fork --depth 50 ` +
      `https://github.com/cliftonc/lastlight.git /tmp/work\n` +
      `fatal: could not create work tree dir '/tmp/work'`,
    );
    mockExec.mockImplementation(() => { throw failure; });

    prePopulateWorkspace("/tmp/work", {
      owner: "cliftonc",
      repo: "lastlight",
      branch: "opencode-fork",
      token: TOKEN,
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [msg, fields] = warnSpy.mock.calls[0];
    const logged = `${msg} ${JSON.stringify(fields)}`;
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain(b64);
    expect(logged).toContain("[REDACTED-AUTH]");
    // Sanity: the non-secret part of the diagnostic is preserved.
    expect(logged).toContain("opencode-fork");
    expect(logged).toContain("Pre-clone");
  });

  it("tolerates a token with URL-unsafe characters (./ /+/=)", () => {
    // The old guard threw on these; GitHub can return them. The token now
    // rides base64 inside a `-c` arg, so any charset is fine.
    mockExec.mockReturnValue(Buffer.from(""));
    const weird = "ghs_weird.tok/en+v=";
    prePopulateWorkspace("/tmp/work", {
      owner: "x", repo: "y", branch: "z", token: weird,
    });
    const clone = findClone();
    const cfg = clone[clone.indexOf("-c") + 1];
    // The extraheader base64 decodes back to the exact token.
    const b64 = cfg.replace(/^.*AUTHORIZATION: basic /, "");
    expect(Buffer.from(b64, "base64").toString("utf8")).toBe(`x-access-token:${weird}`);
    // The raw token never lands in the clone URL.
    expect(clone.join(" ")).not.toContain(weird);
  });
});

describe("prePopulateWorkspace clone depth + per-PR reuse (issue #107)", () => {
  let workDir: string;
  const REPO = "lastlight";

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "ll-prepop-"));
    mockExec.mockReturnValue(Buffer.from(""));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    mockExec.mockReset();
    rmSync(workDir, { recursive: true, force: true });
  });

  /** Pretend the workspace already has a clone, with `marker` as last run. */
  function seedExistingClone(marker?: string): void {
    mkdirSync(join(workDir, REPO, ".git"), { recursive: true });
    if (marker !== undefined) {
      mkdirSync(harnessOf(workDir), { recursive: true });
      writeFileSync(markerOf(workDir), marker);
    }
  }

  it("clones read-only workflows shallow (--depth 1 --single-branch)", () => {
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "main", token: TOKEN,
      runId: "run-1", shallow: true,
    });
    const clone = findClone();
    expect(clone).toContain("--depth");
    expect(clone[clone.indexOf("--depth") + 1]).toBe("1");
    expect(clone).toContain("--single-branch");
    // Marker stamped so a later same-run phase preserves the workspace.
    expect(readFileSync(markerOf(workDir), "utf-8")).toBe("run-1");
  });

  it("clones code-writing workflows deep (--depth 50, no --single-branch)", () => {
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "main", token: TOKEN,
      runId: "run-1", shallow: false,
    });
    const clone = findClone();
    expect(clone[clone.indexOf("--depth") + 1]).toBe("50");
    expect(clone).not.toContain("--single-branch");
  });

  it("preserves the workspace when a later phase of the SAME run revisits it", () => {
    seedExistingClone("run-1");
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "main", token: TOKEN, runId: "run-1",
    });
    // No git ops — the architect's uncommitted scratch must survive.
    expect(mockExec).not.toHaveBeenCalled();
  });

  it("preserves the workspace for callers that don't track a run id", () => {
    seedExistingClone();
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "main", token: TOKEN,
    });
    expect(mockExec).not.toHaveBeenCalled();
  });

  it("refreshes (fetch+reset+clean) when a DIFFERENT run reuses the PR dir", () => {
    seedExistingClone("old-run");
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "pr-head", token: TOKEN,
      runId: "new-run", shallow: true,
    });
    // fetch → checkout → reset → clean, then origin is normalized to plain.
    expect(gitVerbs()).toEqual(["fetch", "checkout", "reset", "clean", "remote"]);
    // node_modules is kept warm so the next install is incremental.
    const clean = calledArgs().find((a) => a.includes("clean"))!;
    expect(clean).toContain("-e");
    expect(clean).toContain("node_modules");
    // Never re-clones from scratch.
    expect(gitVerbs()).not.toContain("clone");
    // origin points at the credential-free URL.
    const setUrl = calledArgs().find((a) => a.includes("set-url"))!;
    expect(setUrl[setUrl.length - 1]).toBe("https://github.com/cliftonc/lastlight.git");
    // Marker advanced to the new run.
    expect(readFileSync(markerOf(workDir), "utf-8")).toBe("new-run");
  });

  it("refuses to reset a workspace whose owning run is still executing", () => {
    // Two concurrent reviews of nearform/skillspro#2008 shared this directory;
    // the second one's `git clean -fdx` deleted the first one's findings and
    // both failed. A live owner now fails the NEWCOMER, untouched workspace.
    seedExistingClone("old-run");
    const release = markRunLive("old-run");
    try {
      expect(() =>
        prePopulateWorkspace(workDir, {
          owner: "cliftonc", repo: REPO, branch: "pr-head", token: TOKEN,
          runId: "new-run", shallow: true,
        }),
      ).toThrow(WorkspaceBusyError);
      expect(mockExec).not.toHaveBeenCalled();
      expect(readFileSync(markerOf(workDir), "utf-8")).toBe("old-run");
    } finally {
      release();
      __resetLiveRunsForTest();
    }
  });

  it("does not advance the marker if the refresh fetch fails", () => {
    seedExistingClone("old-run");
    mockExec.mockImplementation((_cmd, args) => {
      if ((args as string[]).includes("fetch")) throw new Error("network down");
      return Buffer.from("");
    });
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "pr-head", token: TOKEN,
      runId: "new-run", shallow: true,
    });
    // Stale marker retained → the next run retries the refresh.
    expect(readFileSync(markerOf(workDir), "utf-8")).toBe("old-run");
  });
});

describe("prePopulateWorkspace keeps its run marker outside the workspace", () => {
  let workDir: string;
  let outside: string;
  const REPO = "lastlight";
  const LEGACY = ".lastlight-run";

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "ll-marker-"));
    outside = mkdtempSync(join(tmpdir(), "ll-marker-host-"));
    mockExec.mockReturnValue(Buffer.from(""));
  });
  afterEach(() => {
    mockExec.mockReset();
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    rmSync(harnessOf(workDir), { recursive: true, force: true });
  });
  const gone = (p: string) => expect(() => lstatSync(p)).toThrow(/ENOENT/);

  it("never writes through a link planted at the old marker path", () => {
    mkdirSync(join(workDir, REPO, ".git"), { recursive: true });
    const victim = join(outside, "lastlight.db");
    writeFileSync(victim, "precious");
    symlinkSync(victim, join(workDir, LEGACY));
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "pr-head", token: TOKEN, runId: "new-run", shallow: true,
    });
    expect(readFileSync(victim, "utf-8")).toBe("precious");
    gone(join(workDir, LEGACY));
    expect(readFileSync(markerOf(workDir), "utf-8")).toBe("new-run");
  });

  it("never opens a FIFO planted at the old marker path", () => {
    mkdirSync(join(workDir, REPO, ".git"), { recursive: true });
    execFileSyncReal("mkfifo", [join(workDir, LEGACY)]);
    expect(lstatSync(join(workDir, LEGACY)).isFIFO()).toBe(true);
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "pr-head", token: TOKEN, runId: "new-run", shallow: true,
    });
    gone(join(workDir, LEGACY));
    expect(readFileSync(markerOf(workDir), "utf-8")).toBe("new-run");
  });

  it("carries a pre-upgrade marker over once, so a same-run revisit still preserves the checkout", () => {
    mkdirSync(join(workDir, REPO, ".git"), { recursive: true });
    writeFileSync(join(workDir, LEGACY), "run-1");
    prePopulateWorkspace(workDir, { owner: "cliftonc", repo: REPO, branch: "main", token: TOKEN, runId: "run-1" });
    expect(mockExec).not.toHaveBeenCalled();
    gone(join(workDir, LEGACY));
    expect(readFileSync(markerOf(workDir), "utf-8")).toBe("run-1");
  });

  it("never runs host git through a checkout path the agent swapped for a link to another workspace", () => {
    const victimRepo = join(outside, "other-task", REPO);
    mkdirSync(join(victimRepo, ".git"), { recursive: true });
    writeFileSync(join(victimRepo, "keep.txt"), "victim");
    symlinkSync(victimRepo, join(workDir, REPO));
    mkdirSync(harnessOf(workDir), { recursive: true });
    writeFileSync(markerOf(workDir), "run-1");
    // Same run, no base refresh: the old path preserved the link and returned.
    prePopulateWorkspace(workDir, { owner: "cliftonc", repo: REPO, branch: "main", token: TOKEN, runId: "run-1" });
    // The link (never its target) is gone and the checkout is cloned afresh.
    gone(join(workDir, REPO));
    expect(readFileSync(join(victimRepo, "keep.txt"), "utf-8")).toBe("victim");
    expect(findClone()).toContain(join(workDir, REPO));
  });
});

describe("prePopulateWorkspace base merge-base availability (pr-review diff)", () => {
  let workDir: string;
  const REPO = "lastlight";
  const BASE_DEST = "+refs/heads/main:refs/remotes/origin/main";

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "ll-basemb-"));
    mockExec.mockReturnValue(Buffer.from(""));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    mockExec.mockReset();
    rmSync(workDir, { recursive: true, force: true });
  });

  /** Every fetch invocation's argv. */
  function fetches(): string[][] {
    return calledArgs().filter((a) => gitVerb(a) === "fetch");
  }

  it("fetches the base + head and checks the merge-base after a shallow head clone", () => {
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "pr-head", baseBranch: "main", token: TOKEN,
      runId: "run-1", shallow: true,
    });
    // Head clone, origin normalized, the base added to the fetch refspec (read
    // first so `--add` can't duplicate it), then base+head fetched and
    // merge-base checked.
    expect(gitVerbs()).toEqual(["clone", "remote", "config", "remote", "fetch", "fetch", "merge-base"]);
    // The base is materialized as a real remote-tracking ref at depth 50.
    const baseFetch = fetches().find((a) => a.includes(BASE_DEST))!;
    expect(baseFetch).toBeDefined();
    expect(baseFetch[baseFetch.indexOf("--depth") + 1]).toBe("50");
    // The depth-1 head branch is deepened too (otherwise it has no ancestor to
    // share a merge-base with base).
    expect(fetches().some((a) => a.includes("pr-head") && a.includes("50"))).toBe(true);
    // Merge-base is computed against origin/<base> ↔ HEAD.
    const mb = calledArgs().find((a) => gitVerb(a) === "merge-base")!;
    expect(mb).toContain("origin/main");
    expect(mb).toContain("HEAD");
  });

  it("escalates the fetch depth when the first merge-base check fails", () => {
    let mergeBaseCalls = 0;
    mockExec.mockImplementation((_cmd, args) => {
      const verb = gitVerb((args as string[]) ?? []);
      if (verb === "merge-base") {
        mergeBaseCalls++;
        if (mergeBaseCalls === 1) throw new Error("fatal: no merge base");
      }
      return Buffer.from("");
    });
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "pr-head", baseBranch: "main", token: TOKEN,
      runId: "run-1", shallow: true,
    });
    // Two deepen rounds: --depth 50 then --depth 500, each fetching base + head.
    expect(fetches().some((a) => a.includes(BASE_DEST) && a.includes("500"))).toBe(true);
    expect(fetches().some((a) => a.includes("pr-head") && a.includes("500"))).toBe(true);
    // Stopped once the merge-base resolved — never reached --unshallow.
    expect(fetches().some((a) => a.includes("--unshallow"))).toBe(false);
    expect(mergeBaseCalls).toBe(2);
  });

  it("skips base handling when baseBranch equals the head branch", () => {
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "main", baseBranch: "main", token: TOKEN,
      runId: "run-1", shallow: true,
    });
    // No base fetch / merge-base — just the plain shallow clone + origin normalize.
    expect(gitVerbs()).toEqual(["clone", "remote"]);
  });

  it("never fails provisioning when the base fetch + merge-base all fail", () => {
    mockExec.mockImplementation((_cmd, args) => {
      const argv = (args as string[]) ?? [];
      const verb = gitVerb(argv);
      // Clone/remote succeed; every base-availability op fails.
      if (verb === "fetch" || verb === "merge-base") throw new Error("network down");
      return Buffer.from("");
    });
    expect(() =>
      prePopulateWorkspace(workDir, {
        owner: "cliftonc", repo: REPO, branch: "pr-head", baseBranch: "main", token: TOKEN,
        runId: "run-1", shallow: true,
      }),
    ).not.toThrow();
    // The clone still succeeded → marker stamped so the run proceeds.
    expect(readFileSync(markerOf(workDir), "utf-8")).toBe("run-1");
  });
});

describe("prePopulateWorkspace same-run base refresh (stuck-PR recovery)", () => {
  let workDir: string;
  const REPO = "lastlight";
  const BASE_DEST = "+refs/heads/main:refs/remotes/origin/main";

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "ll-samerun-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockExec.mockReturnValue(Buffer.from(""));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    mockExec.mockReset();
    rmSync(workDir, { recursive: true, force: true });
  });

  function seedExistingClone(marker?: string): void {
    mkdirSync(join(workDir, REPO, ".git"), { recursive: true });
    if (marker !== undefined) {
      mkdirSync(harnessOf(workDir), { recursive: true });
      writeFileSync(markerOf(workDir), marker);
    }
  }

  /** Every fetch invocation's argv. */
  function fetches(): string[][] {
    return calledArgs().filter((a) => gitVerb(a) === "fetch");
  }

  it("refreshes origin/<base> when a later phase of the SAME run revisits it", () => {
    seedExistingClone("run-1");
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "pr-head", baseBranch: "main", token: TOKEN,
      runId: "run-1", shallow: false,
    });
    // The base is re-fetched as a real remote-tracking ref — `origin/main` was
    // otherwise frozen at whatever the run's FIRST phase saw, and the fix phase
    // merges it tens of minutes later.
    expect(fetches().some((a) => a.includes(BASE_DEST))).toBe(true);
    // …and NOTHING that touches HEAD or the working tree. That is the whole
    // safety argument for doing this on the preserve path. The one index write
    // is `read-tree HEAD`, rebuilding the index the sanitizer deleted (the
    // agent's own is never read by host git).
    expect(gitVerbs()).toEqual(["read-tree", "config", "remote", "fetch", "fetch", "merge-base"]);
    expect(calledArgs().find((a) => gitVerb(a) === "read-tree")).toEqual(["read-tree", "HEAD"]);
    const setBranches = calledArgs().find((a) => a.includes("set-branches"))!;
    expect(setBranches).toEqual(["remote", "set-branches", "--add", "--", "origin", "main"]);
    expect(cwdOf((a) => a.includes("set-branches"))).toBe(join(workDir, REPO));
  });

  it("stays a pure no-op on a same-run revisit when base equals the head branch", () => {
    seedExistingClone("run-1");
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "main", baseBranch: "main", token: TOKEN,
      runId: "run-1",
    });
    expect(mockExec).not.toHaveBeenCalled();
  });

  it("stays a pure no-op on a same-run revisit with recreateFromBase", () => {
    seedExistingClone("run-1");
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: "lastlight/1-foo", baseBranch: "main", token: TOKEN,
      runId: "run-1", recreateFromBase: true,
    });
    expect(mockExec).not.toHaveBeenCalled();
    expect(existsSync(join(workDir, REPO, ".git"))).toBe(true);
  });
});

describe("prePopulateWorkspace recreate-from-base (build, issue #153)", () => {
  let workDir: string;
  const REPO = "lastlight";
  const FEATURE = "lastlight/149-foo";

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "ll-recreate-"));
    mockExec.mockReturnValue(Buffer.from(""));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    mockExec.mockReset();
    rmSync(workDir, { recursive: true, force: true });
  });

  function seedExistingClone(marker?: string): void {
    mkdirSync(join(workDir, REPO, ".git"), { recursive: true });
    if (marker !== undefined) {
      mkdirSync(harnessOf(workDir), { recursive: true });
      writeFileSync(markerOf(workDir), marker);
    }
  }

  it("deletes a stale checkout from a DIFFERENT run and re-clones from the default branch", () => {
    seedExistingClone("old-run");
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: FEATURE, token: TOKEN,
      runId: "new-run", shallow: false, recreateFromBase: true,
    });
    // The stale checkout was removed (clone is mocked, so it isn't recreated).
    expect(existsSync(join(workDir, REPO, ".git"))).toBe(false);
    // Never refreshes the stale feature branch (no fetch/reset/clean).
    expect(calledArgs().some((a) => a.includes("fetch"))).toBe(false);
    // Clones the DEFAULT branch (no `--branch <feature>`), then cuts the
    // feature branch locally off it.
    const clone = findClone();
    expect(clone).not.toContain("--branch");
    const checkout = calledArgs().find((a) => a.includes("checkout"))!;
    expect(checkout).toEqual(["checkout", "-B", FEATURE]);
    expect(cwdOf((a) => a.includes("checkout"))).toBe(join(workDir, REPO));
    // Marker advanced to the new run.
    expect(readFileSync(markerOf(workDir), "utf-8")).toBe("new-run");
  });

  it("cuts the branch from the default branch on a fresh clone (never clone --branch)", () => {
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: FEATURE, token: TOKEN,
      runId: "run-1", shallow: false, recreateFromBase: true,
    });
    // A stale *pushed* feature branch must never be resurrected via clone --branch.
    const clones = calledArgs().filter((a) => gitVerb(a) === "clone");
    expect(clones).toHaveLength(1);
    expect(clones[0]).not.toContain("--branch");
    const checkout = calledArgs().find((a) => a.includes("checkout"))!;
    expect(checkout[checkout.indexOf("checkout") + 1]).toBe("-B");
    expect(readFileSync(markerOf(workDir), "utf-8")).toBe("run-1");
  });

  it("preserves the workspace on a SAME-run revisit even with recreateFromBase", () => {
    seedExistingClone("run-1");
    prePopulateWorkspace(workDir, {
      owner: "cliftonc", repo: REPO, branch: FEATURE, token: TOKEN,
      runId: "run-1", recreateFromBase: true,
    });
    // Same run → no git ops, no delete (the architect's plan.md must survive).
    expect(mockExec).not.toHaveBeenCalled();
    expect(existsSync(join(workDir, REPO, ".git"))).toBe(true);
  });
});

describe("cleanupOrphanedSandboxes (issue #396)", () => {
  beforeEach(() => mockExec.mockReset());

  it("lists the sandboxes with stderr discarded and removes them", () => {
    mockExec.mockReturnValueOnce("abc\ndef\n" as never).mockReturnValueOnce("" as never);
    cleanupOrphanedSandboxes();
    const [cmd, args, opts] = mockExec.mock.calls[0]!;
    expect(cmd).toBe("docker");
    expect(args).toEqual(["ps", "-q", "--filter", "name=lastlight-sandbox"]);
    expect((opts as { stdio?: unknown }).stdio).toEqual(["ignore", "pipe", "ignore"]);
    expect(mockExec.mock.calls[1]![1]).toEqual(["rm", "-f", "abc", "def"]);
  });

  it("no docker (missing CLI or socket) is not an error", () => {
    mockExec.mockImplementationOnce(() => {
      throw new Error("failed to connect to the docker API");
    });
    expect(() => cleanupOrphanedSandboxes()).not.toThrow();
  });
});
