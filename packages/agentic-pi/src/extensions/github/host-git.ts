/**
 * How the GitHub tools run `git` against a working tree.
 *
 * Under the in-process backends the tools run in the harness process while the
 * agent (or the repository code it runs) can write the checkout's `.git/`. So a
 * git child must not execute anything `.git/` names (hooks, fsmonitor, an
 * `ext::` transport, a credential helper) and must not inherit the harness's
 * environment, which holds its credentials.
 *
 * {@link GIT_SAFE_ARGS} is a copy of `HOST_GIT_SAFE_ARGS` in lastlight-core
 * (`apps/server/src/sandbox/host-git.ts`). agentic-pi cannot import core, so
 * the list is duplicated; `apps/server/tests/sandbox/agentic-pi-git-args.test.ts`
 * fails when the two drift apart.
 *
 * The flags cannot reach keys with agent-chosen names (`filter.<x>.clean`,
 * `remote.<x>.uploadpack`, `include.path`, `url.<x>.insteadOf`), so the
 * publish path never runs git with the checkout's git directory as its
 * repository at all: see `host-repo.ts`.
 */

import { execFileSync } from "node:child_process";

/** Prepended to every git invocation. `-c` is command-line scope, which outranks repository config. */
export const GIT_SAFE_ARGS: readonly string[] = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  "-c", "protocol.ext.allow=never",
  "-c", "protocol.file.allow=user",
  "-c", "core.attributesFile=/dev/null",
  // An empty value resets the helper list, so a repository-level helper is never run.
  "-c", "credential.helper=",
  "-c", "core.askPass=",
  "-c", "core.sshCommand=ssh",
  "-c", "fetch.recurseSubmodules=false",
  "-c", "submodule.recurse=false",
  "-c", "commit.gpgSign=false",
  "-c", "tag.gpgSign=false",
  "-c", "safe.bareRepository=explicit",
];

/**
 * Environment keys copied from the process into a git child. Network shape
 * (proxies, CA bundle) and the operator's own git configuration: the global
 * config file and the ambient `GIT_CONFIG_*` entries (a container sandbox sets
 * `safe.directory` and the auth header there). None of these come from a
 * checkout.
 */
const PASSTHROUGH_ENV = [
  "PATH", "HOME", "TMPDIR", "LANG", "LC_ALL",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM",
  // Diagnostics only: where git writes a trace of what it ran.
  "GIT_TRACE",
] as const;

/** The environment a git child runs with: a short allowlist, never the whole process env. */
export function gitChildEnv(extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASSTHROUGH_ENV) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  if (env.PATH === undefined) env.PATH = "/usr/local/bin:/usr/bin:/bin";
  const count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10);
  if (Number.isInteger(count) && count > 0) {
    env.GIT_CONFIG_COUNT = String(count);
    for (let i = 0; i < count; i++) {
      const key = process.env[`GIT_CONFIG_KEY_${i}`];
      const value = process.env[`GIT_CONFIG_VALUE_${i}`];
      if (key !== undefined) env[`GIT_CONFIG_KEY_${i}`] = key;
      if (value !== undefined) env[`GIT_CONFIG_VALUE_${i}`] = value;
    }
  }
  Object.assign(env, extraEnv);
  // Applied last: a caller cannot turn prompts back on.
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
  return env;
}

export interface GitOptions {
  /** Working directory; omitted for `clone`, which takes its destination as an argument. */
  cwd?: string;
  /** Extra environment (`gitAuthEnv(token)`, `GIT_INDEX_FILE`). */
  extraEnv?: Record<string, string>;
  timeout?: number;
  maxBuffer?: number;
  /** Written to the child's stdin. */
  input?: string | Buffer;
}

/** Run `git <args>` with {@link GIT_SAFE_ARGS} and {@link gitChildEnv}. Returns stdout. Throws like `execFileSync`. */
export function safeGit(args: string[], opts: GitOptions = {}): Buffer {
  return execFileSync("git", [...GIT_SAFE_ARGS, ...args], {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    env: gitChildEnv(opts.extraEnv),
    stdio: "pipe",
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024,
  });
}
