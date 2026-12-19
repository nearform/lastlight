import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

/**
 * Host code that reads, writes, copies or deletes under an agent-writable root
 * (a sandbox workspace, a PR checkout, its `.git/`) goes through
 * `src/sandbox/agent-fs.ts`, which never follows a link, never opens a FIFO
 * and caps what it reads. This guard keeps the files already moved onto it
 * from drifting back to raw `fs`.
 *
 * The heuristic, per guarded file:
 * - every call to `readFileSync` / `writeFileSync` / `appendFileSync` /
 *   `cpSync` / `rmSync` / `openSync` (bare or `fs.`-qualified, split across
 *   lines or not) is found and its argument text extracted by paren matching;
 * - in a `strict` file, every such call must be listed in EXCEPTIONS (with
 *   the reason it is safe);
 * - in a `mixed` file (one that also handles harness-owned paths under
 *   `$STATE_DIR`), a call fails only when its arguments name a
 *   workspace-derived identifier (WORKSPACE_TOKENS) and it is not excepted;
 * - importing one of those functions under another name (`as`) fails, since
 *   the scan matches by name.
 *
 * It is a name-and-token heuristic, not data-flow analysis: a workspace path
 * laundered through an unlisted variable in a `mixed` file is not caught.
 *
 * Adding a file. Any host-side module that reads, writes, copies or deletes
 * under a workspace, checkout or other agent-writable root belongs here:
 * 1. Route its workspace IO through `agent-fs` (`readAgentFile`,
 *    `writeAgentFile`, … in `src/sandbox/agent-fs.ts`).
 * 2. Add it to GUARDED as `strict` when every raw call in it must be justified,
 *    or `mixed` when it also handles harness-owned paths (under `$STATE_DIR`,
 *    the harness state dir, its own mkdtemp scratch) that need no guard.
 * 3. For each raw call that is safe anyway (an rm, which never follows a link;
 *    an fd already opened O_NOFOLLOW and checked; the harness's own scratch),
 *    add an EXCEPTIONS entry: the call's leading argument text and why it is safe.
 * 4. If the file names the workspace through an identifier WORKSPACE_TOKENS
 *    does not list, add the identifier there so a `mixed` scan sees it.
 * The last test fails when a guarded file is renamed or deleted, and the
 * stale-exception test when a listed call goes away.
 *
 * Out of scope here: the leaf packages that cannot import core
 * (`packages/code-facts`, `packages/cli`), which do their own local lstat checks
 * with their own tests; and the k8s backend, whose workspace lives on a PVC the
 * harness never mounts.
 */
const SRC = join(__dirname, "..", "..", "src");
/**
 * The workflow ports and their byte-copy snapshots (`lastlight fork` copies a
 * snapshot into an overlay): every file in them is scanned as `mixed`, so a
 * port that reads the agent's workspace (`hostAgentCwd`, …) must use the
 * agent-fs helpers `lastlight-core/workflows` exports.
 */
const PORT_DIRS = [join(__dirname, "..", "..", "workflows"), join(__dirname, "..", "..", "workflow-sources")];

type Mode = "strict" | "mixed";
const GUARDED: Record<string, Mode> = {
  "engine/fix-harvest.ts": "strict",
  "engine/claude-code/publish-notes.ts": "strict",
  "engine/executors/shared.ts": "strict",
  "engine/executors/orchestrator.ts": "mixed",
  "sandbox/host-git.ts": "strict",
  "workflows/handlers/fanout.ts": "strict",
  "workflows/handlers/post-review.ts": "strict",
  "workflows/handlers/survey-units.ts": "strict",
  "workflows/handlers/verdict-reader.ts": "strict",
  "state/build-assets.ts": "strict",
  "workflows/durable/checkpoint.ts": "strict",
  // Harness-owned state beside the sandboxes root; its legacy in-workspace reads go through agent-fs.
  "sandbox/workspace-state.ts": "mixed",
  // Workspace provisioning, reuse and reaping: only recursive removals of a
  // workspace or checkout, excepted below. No raw read or write may appear.
  "sandbox/index.ts": "mixed",
  "sandbox/reap.ts": "mixed",
  "sandbox/sandbox.ts": "mixed",
  "sandbox/docker.ts": "strict",
  "workflows/durable/workspace.ts": "strict",
};

/** Justified raw calls: file → argument substrings that identify the call, each with why. */
const EXCEPTIONS: Record<string, { args: string; why: string }[]> = {
  "engine/claude-code/publish-notes.ts": [
    { args: "abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK", why: "no-follow, non-blocking open; the fd is fstat'd (regular, nlink 1, size cap) and its real path checked before the read" },
    { args: "fd", why: "reads the fd opened and checked just above" },
  ],
  "engine/executors/shared.ts": [
    { args: "hostPath, dest, { recursive: true, dereference: true }", why: "copies a trusted host skill/extension into a bundle dir agent-fs just replaced and re-made" },
    { args: "dir, { recursive: true, force: true }", why: "removes the harness's own mkdtemp scratch dir" },
  ],
  "workflows/durable/checkpoint.ts": [
    { args: "file", why: "the bundle file in the harness's own mkdtemp scratch dir" },
    { args: "tmp, { recursive: true, force: true }", why: "removes the harness's own mkdtemp scratch dir" },
  ],
  "sandbox/index.ts": [
    { args: "repoDir, { recursive: true, force: true }", why: "rm -r of a checkout: never follows a link (a symlinked repoDir is unlinked, not descended), and a fresh mkdir follows" },
  ],
  "sandbox/sandbox.ts": [
    { args: "this.hostWorkspaceDir, { recursive: true, force: true }", why: "FakeSandbox disposes its own mkdtemp dir; rm -r never follows a link" },
  ],
  "sandbox/host-git.ts": [
    { args: "tmp, lines.join", why: "O_EXCL ('wx') temp file in a .git checked to be a plain dir, renamed over config" },
    { args: 'join(gitDir, "config.worktree"), { force: true }', why: "rm of a leaf never follows it; .git checked to be a plain dir" },
    { args: 'join(gitDir, "hooks"), { recursive: true, force: true }', why: "rm -r never descends a link; .git checked to be a plain dir" },
    { args: "info, { recursive: true, force: true }", why: "removes a non-directory info; never followed" },
    { args: 'join(info, "attributes"), { force: true }', why: "rm of a leaf never follows it" },
    { args: "exclude, { force: true }", why: "removes a non-regular exclude; never followed" },
    { args: "join(gitDir, name), { force: true }", why: "deletes FETCH_HEAD / ORIG_HEAD; rm of a leaf never follows it" },
    { args: "dir, { recursive: true, force: true }", why: "removes a linked or over-full .git/logs; rm -r never descends a link" },
    { args: "p, { force: true }", why: "removes a link, special file or hard link inside .git/logs; never followed" },
  ],
};

const WORKSPACE_TOKENS = /\b(hostWorkspaceDir|hostRepoDir|repoDir|workspace|agentCwd|hostAgentCwd|gitDir|checkout|bundleDir|art\.dir)\b/;
const BANNED = ["readFileSync", "writeFileSync", "appendFileSync", "cpSync", "rmSync", "openSync"];
const CALL = new RegExp(`(?<![\\w.])(?:fs\\.)?(${BANNED.join("|")})\\s*\\(`, "g");
const ALIAS = new RegExp(`\\b(${BANNED.join("|")})\\s+as\\s+\\w+`);

/** Each banned call in `text`: the function name and its argument text. */
function rawCalls(text: string): { fn: string; args: string }[] {
  const out: { fn: string; args: string }[] = [];
  for (const m of text.matchAll(CALL)) {
    let depth = 1;
    let i = m.index! + m[0].length;
    const start = i;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
    }
    out.push({ fn: m[1], args: text.slice(start, i - 1).replace(/\s+/g, " ").trim() });
  }
  return out;
}

function offenders(file: string, text: string, mode: Mode): string[] {
  const allowed = EXCEPTIONS[file] ?? [];
  const bad = rawCalls(text)
    .filter(({ args }) => !allowed.some((e) => args === e.args || args.startsWith(e.args)))
    .filter(({ args }) => mode === "strict" || WORKSPACE_TOKENS.test(args))
    .map(({ fn, args }) => `${file}: ${fn}(${args.slice(0, 80)})`);
  if (ALIAS.test(text)) bad.push(`${file}: imports a raw fs function under another name`);
  return bad;
}

describe("agent-fs guard", () => {
  it("finds single-line, multi-line and qualified calls, with their arguments", () => {
    expect(rawCalls(`readFileSync(join(repoDir, "x"), "utf8")`)).toEqual([{ fn: "readFileSync", args: `join(repoDir, "x"), "utf8"` }]);
    expect(rawCalls(`fs.rmSync(\n  dir,\n  { force: true },\n)`)[0]).toEqual({ fn: "rmSync", args: "dir, { force: true }," });
    expect(rawCalls(`readAgentFile(root, rel)`)).toEqual([]);
    expect(rawCalls(`x.cpSync(a)`)).toEqual([]);
    expect(offenders("x.ts", `writeFileSync(join(prov.hostWorkspaceDir, "a"), b)`, "mixed")).toHaveLength(1);
    expect(offenders("x.ts", `writeFileSync(join(stateDir, "a"), b)`, "mixed")).toEqual([]);
    expect(offenders("x.ts", `writeFileSync(join(stateDir, "a"), b)`, "strict")).toHaveLength(1);
    expect(offenders("x.ts", `import { readFileSync as rf } from "fs";`, "mixed")).toHaveLength(1);
  });

  it("no guarded file touches a workspace path with raw fs outside agent-fs", () => {
    const bad = Object.entries(GUARDED).flatMap(([file, mode]) => offenders(file, readFileSync(join(SRC, file), "utf8"), mode));
    expect(bad).toEqual([]);
  });

  it("no workflow port or snapshot touches a workspace path with raw fs", () => {
    const bad = PORT_DIRS.flatMap((dir) =>
      readdirSync(dir)
        .filter((f) => f.endsWith(".ts"))
        .flatMap((f) => offenders(f, readFileSync(join(dir, f), "utf8"), "mixed")),
    );
    expect(bad).toEqual([]);
  });

  it("every exception still matches a call (a stale one must be removed)", () => {
    const stale = Object.entries(EXCEPTIONS).flatMap(([file, list]) => {
      const calls = rawCalls(readFileSync(join(SRC, file), "utf8"));
      return list.filter((e) => !calls.some(({ args }) => args === e.args || args.startsWith(e.args))).map((e) => `${file}: ${e.args}`);
    });
    expect(stale).toEqual([]);
  });

  it("the guarded files and agent-fs itself still exist (a rename must update this guard)", () => {
    for (const f of [...Object.keys(GUARDED), "sandbox/agent-fs.ts"]) expect(statSync(join(SRC, f)).isFile()).toBe(true);
  });
});
