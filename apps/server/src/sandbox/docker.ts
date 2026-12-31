import { execFileSync, execFile as execFileCb, spawn } from "child_process";
import { promisify } from "util";
import { join, resolve } from "path";
import { createHash, randomUUID } from "crypto";
import { availableParallelism } from "os";
import { AGENTIC_PROFILES, type GitAccessProfile } from "../engine/github/profiles.js";
import { logger } from "../logging/logger.js";
import { CGROUP_USAGE_SCRIPT, parseUsageLine, type ResourceUsage } from "./resource-usage.js";
import type { ServiceSet } from "lastlight-shared/sandbox-services";
import type { ClaudeCodeExecPort } from "./sandbox.js";
import {
  buildServiceRunArgs,
  serviceContainerName,
  SERVICE_LABEL_SELECTOR,
} from "./service-containers-docker.js";
import { ABORTED_EXIT_CODE, SandboxAbortedError, whenAborted } from "./abort.js";
import { STDIN_SECRETS_FLAG, agentStdin, hasStdinFrame, type StdinAgentContext } from "./stdin-secrets.js";
import { SANDBOX_NETWORKS, defaultSandboxNetworkName, type SandboxEgressMode } from "./sandbox-networks.js";
import { createLineSplitter } from "./line-splitter.js";

const execFileAsync = promisify(execFileCb);
const log = logger("sandbox");

/**
 * Docker sandbox manager — runs agent tasks in isolated sibling containers.
 *
 * The sandbox image bakes immutable assets at /app/ (skills, agent-context,
 * MCP server, MCP config template). Its entrypoint wires them into the
 * workspace after volumes are mounted — no post-run docker exec needed.
 *
 * Volumes mounted at runtime:
 * - Task worktree (/home/agent/workspace): per-task git repo
 * - The owner's package-manager download cache (/cache), when the phase is for
 *   a trusted repo (see {@link pkgCacheVolume})
 * - Per-repo toolchain download cache (/repo-cache), when the phase is for one
 *   trusted repo (see {@link repoCacheVolume})
 *
 * Never the harness's data volume. It holds the state DB, the OAuth credential
 * store, other runs' transcripts and workspaces, and the generated firewall and
 * model-gateway configs, and the sandbox agent runs as the harness's own UID,
 * so file modes would not keep any of it out. The workspace arrives as a
 * subpath of that volume and nothing else does.
 */

export interface SandboxConfig {
  /** Docker image for sandbox containers (default: lastlight-sandbox:latest) */
  imageName: string;
  /** Env vars to inject into the sandbox */
  env: Record<string, string>;
  /**
   * Per-sandbox memory cap, in Docker's `--memory` format (e.g. "8g", "512m").
   * Default: 8g. Override via the `SANDBOX_MEMORY_LIMIT` env var.
   *
   * It was 2g, sized for `npm install` + a vite build + an agent loop. That
   * is no longer the peak: a type-aware `lastlight facts` pass allocates
   * against the whole `ts.Program`, and the measurements are not close to the
   * old cap. On a BARE tree (no `node_modules`) two of the fifty corpus PRs
   * peak at **2449 MB (`grafana-106778`) and 2988 MB (`sentry-greptile-5`)** —
   * and the 2449 MB case changes fourteen files, so the driver is REPO size
   * through the `--max-files` budget, not diff size. (`sentry-greptile-5`
   * re-measured at 3024 MB on an 8-case re-run the next day; quote the 2988
   * figure, which belongs to the fifty-case population the sentence is about.) On an INSTALLED tree — which is what WP4's `prepare` leaves
   * behind, since its coverage report means running a suite — `--resolution
   * full` measured 3481–4430 MB with an OOM at 4347.
   *
   * The failure mode is why the headroom is generous rather than tight: the
   * process dies at exit 134 having written NO envelope, so `--never-fail`
   * cannot catch it, the phase fails, `assessedHeadShaByWorkflow` is written
   * from succeeded runs only, and `crons/check-prs-awaiting-review.yaml` re-dispatches every
   * thirty minutes forever. An OOM here costs money on a loop, not one run.
   *
   * The trade is host RAM against concurrent sandboxes — n × this value.
   * Lower it per-deployment on a small host.
   */
  memoryLimit?: string;
  /**
   * The phase's egress mode. Picks the docker network the container joins
   * (`sandbox-strict` or `sandbox-open`, see `sandbox-networks.ts`) and the
   * coredns sidecar on it that answers the container's DNS (`--dns`). A strict
   * sandbox is not on the open network at all, so it cannot reach the open
   * firewall whatever it dials. Default: strict.
   *
   * No proxy env vars are injected — the sandbox has no idea a firewall is
   * in front of it. Works for every SDK regardless of whether it honours
   * HTTP_PROXY / HTTPS_PROXY.
   */
  egressMode?: SandboxEgressMode;
  /**
   * Docker network override. Defaults to {@link sandboxNetworkFor} for
   * `egressMode`.
   */
  network?: string;
  /**
   * Override of the coredns IP passed as `--dns`. Defaults to
   * `LASTLIGHT_DNS_STRICT` / `LASTLIGHT_DNS_OPEN`, else the mode's coredns
   * sidecar address.
   */
  dnsIp?: string;
  /**
   * Per-sandbox process cap (`--pids-limit`). Default 4096; override with the
   * `SANDBOX_PIDS_LIMIT` env var.
   */
  pidsLimit?: number;
}

/** Default `--pids-limit` for a sandbox container (a fork bomb stops here). */
export const DEFAULT_SANDBOX_PIDS_LIMIT = 4096;
/**
 * The capabilities the sandbox entrypoint needs while it is still root: chown
 * the workspace and caches to `agent` (CHOWN), create and remove entries in
 * agent-owned directories (DAC_OVERRIDE, FOWNER), and drop to `agent` with gosu
 * (SETUID, SETGID). Every other capability is dropped. Processes run as
 * `agent` (the agent, `docker exec --user agent`) hold none of them.
 */
export const SANDBOX_CAP_ADD = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"] as const;

/** `docker run` flags every sandbox container gets: no capabilities beyond the entrypoint's, no privilege gain, a process cap. */
export function sandboxHardeningArgs(pidsLimit: number): string[] {
  return [
    "--cap-drop", "ALL",
    ...SANDBOX_CAP_ADD.flatMap((cap) => ["--cap-add", cap]),
    "--security-opt", "no-new-privileges",
    "--pids-limit", String(pidsLimit),
  ];
}

/** The `--pids-limit` for a sandbox: `SANDBOX_PIDS_LIMIT` when it is a positive integer, else the default. */
export function resolveSandboxPidsLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SANDBOX_PIDS_LIMIT?.trim();
  if (raw) {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
    log.warn("Ignoring SANDBOX_PIDS_LIMIT: not a positive integer", { value: raw, default: DEFAULT_SANDBOX_PIDS_LIMIT });
  }
  return DEFAULT_SANDBOX_PIDS_LIMIT;
}

/**
 * Default `--cpus` for a sandbox: half the host's cores (at least one), so one
 * run can never take every core from the harness and the other runs.
 */
export function defaultSandboxCpus(): number {
  return Math.max(1, Math.floor(availableParallelism() / 2));
}

/** The `--cpus` for a sandbox: `SANDBOX_CPUS` when it is a positive number, else {@link defaultSandboxCpus}. */
export function resolveSandboxCpus(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.SANDBOX_CPUS?.trim();
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return raw;
    log.warn("Ignoring SANDBOX_CPUS: not a positive number", { value: raw, default: defaultSandboxCpus() });
  }
  return String(defaultSandboxCpus());
}

/** Default cap on a sandbox's writable layer (`--storage-opt size=`), where the storage driver supports it. */
export const DEFAULT_SANDBOX_DISK_SIZE = "20g";
/** Default size of the tmpfs `/tmp` a sandbox gets when the writable layer can't be capped. */
export const DEFAULT_SANDBOX_TMP_SIZE = "2g";
const SIZE_RE = /^[1-9][0-9]*[kmg]?$/i;

function sizeFromEnv(name: string, fallback: string, env: NodeJS.ProcessEnv): string {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (SIZE_RE.test(raw)) return raw;
  log.warn(`Ignoring ${name}: not a size like 20g or 512m`, { value: raw, default: fallback });
  return fallback;
}

/**
 * Storage drivers that enforce `--storage-opt size=` (overlay2 only on xfs
 * with `pquota`, where anything else refuses the option at create time). The
 * containerd image store's `overlayfs` snapshotter accepts the option and
 * ignores it, so it never counts.
 */
const QUOTA_DRIVERS = new Set(["overlay2", "btrfs", "zfs", "devicemapper", "windowsfilter"]);

/**
 * Whether the daemon caps a container's writable layer. Probed once per
 * process: the storage driver must be one that enforces the option, and a
 * throwaway `docker create` carrying it must succeed.
 */
let storageQuotaSupported: boolean | undefined;
let storageQuotaWarned = false;

/** Forget the probe result (tests). */
export function resetStorageQuotaProbe(): void {
  storageQuotaSupported = undefined;
  storageQuotaWarned = false;
}

function probeStorageQuota(image: string, size: string): boolean {
  if (storageQuotaSupported !== undefined) return storageQuotaSupported;
  const opts = { encoding: "utf-8" as const, stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"], timeout: 30_000 };
  let driver = "";
  try {
    driver = execFileSync("docker", ["info", "--format", "{{.Driver}}"], opts).trim();
  } catch {
    /* unknown: treat as unsupported */
  }
  if (!QUOTA_DRIVERS.has(driver)) return (storageQuotaSupported = false);
  const name = `lastlight-quota-probe-${randomUUID().slice(0, 8)}`;
  try {
    execFileSync("docker", ["create", "--name", name, "--storage-opt", `size=${size}`, image, "true"], opts);
    storageQuotaSupported = true;
  } catch {
    storageQuotaSupported = false;
  } finally {
    try { execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" }); } catch { /* not created */ }
  }
  return storageQuotaSupported;
}

/**
 * Disk bounds for one sandbox. With a quota-capable storage driver the
 * writable layer is capped (`SANDBOX_DISK_SIZE`, default 20g). Without one,
 * `/tmp` becomes a sized tmpfs (`SANDBOX_TMP_SIZE`, default 2g; its pages
 * count against the memory cap), and the rest of the writable layer and the
 * workspace (a subpath of the data volume) stay bounded only by the host disk.
 * The tmpfs names `exec`: docker mounts a --tmpfs noexec by default, and the
 * writable layer it stands in for runs programs, as test suites expect of
 * os.tmpdir().
 */
export function sandboxDiskArgs(image: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const disk = sizeFromEnv("SANDBOX_DISK_SIZE", DEFAULT_SANDBOX_DISK_SIZE, env);
  if (probeStorageQuota(image, disk)) return ["--storage-opt", `size=${disk}`];
  if (!storageQuotaWarned) {
    storageQuotaWarned = true;
    log.warn("The docker storage driver can't cap a container's disk: sandboxes get a sized tmpfs /tmp only", {
      fix: "run the docker data root on xfs with pquota (overlay2) to cap each sandbox's writable layer",
    });
  }
  return ["--tmpfs", `/tmp:rw,exec,nosuid,nodev,size=${sizeFromEnv("SANDBOX_TMP_SIZE", DEFAULT_SANDBOX_TMP_SIZE, env)}`];
}

let legacyNetworkWarned = false;

/**
 * The docker network a sandbox of `mode` joins.
 *
 * `LASTLIGHT_SANDBOX_NETWORK_STRICT` / `LASTLIGHT_SANDBOX_NETWORK_OPEN` name
 * them; unset, the compose defaults (`lastlight_sandbox-strict`,
 * `lastlight_sandbox-open`). The value `default` keeps the container on
 * docker's default bridge, for a harness run outside docker-compose.
 *
 * The old single `LASTLIGHT_SANDBOX_NETWORK` still sets the STRICT network
 * (with a deprecation warning). Its `default` value applies to both modes,
 * since it means "no compose networks here".
 */
export function sandboxNetworkFor(mode: SandboxEgressMode, env: NodeJS.ProcessEnv = process.env): string {
  const own = mode === "strict" ? env.LASTLIGHT_SANDBOX_NETWORK_STRICT : env.LASTLIGHT_SANDBOX_NETWORK_OPEN;
  if (own) return own;
  const legacy = env.LASTLIGHT_SANDBOX_NETWORK;
  if (legacy) {
    if (!legacyNetworkWarned) {
      legacyNetworkWarned = true;
      log.warn("LASTLIGHT_SANDBOX_NETWORK is deprecated; it now sets only the strict sandbox network", {
        replacement: "LASTLIGHT_SANDBOX_NETWORK_STRICT / LASTLIGHT_SANDBOX_NETWORK_OPEN",
        value: legacy,
      });
    }
    if (mode === "strict" || legacy === "default") return legacy;
  }
  return defaultSandboxNetworkName(mode);
}

/** The coredns IP a sandbox of `mode` resolves through (`LASTLIGHT_DNS_*` override, else the sidecar). */
export function sandboxDnsFor(mode: SandboxEgressMode, env: NodeJS.ProcessEnv = process.env): string {
  const override = mode === "open" ? env.LASTLIGHT_DNS_OPEN : env.LASTLIGHT_DNS_STRICT;
  return override || SANDBOX_NETWORKS[mode].corednsIp;
}

export interface SandboxInfo {
  containerId: string;
  containerName: string;
  worktreePath: string;
}

/**
 * How `/home/agent/workspace` is materialized inside the sandbox container.
 *
 * - `bind`: classic host-path bind mount. Only safe when the host filesystem
 *   path is identical from the harness's view and the docker daemon's view —
 *   i.e. local dev where the harness runs directly on the host, or any
 *   deployment where `SANDBOX_DATA_VOLUME` is a real host path.
 * - `volume-subpath`: mount a subpath of a named docker volume. Required
 *   when the harness runs inside a container that holds the data dir via a
 *   named volume (the standard docker-compose setup). A bare bind would
 *   resolve `/app/data/sandboxes/<id>` against the host's empty bare-FS
 *   `/app/data/...` rather than the named volume's `_data/sandboxes/<id>`,
 *   producing two divergent trees and breaking skill staging.
 */
export type WorkspaceMount =
  | { type: "bind"; hostPath: string }
  | { type: "volume-subpath"; volume: string; subpath: string };

const WORKSPACE_DIR = "/home/agent/workspace";
/** The owner's package-manager download cache mount (issue #107). */
const PKG_CACHE_DIR = "/cache";
/** Per-repo toolchain download cache mount (Cargo, Go modules, Gradle, Maven). */
const REPO_CACHE_DIR = "/repo-cache";

/**
 * The docker named volume holding one repo's toolchain download caches.
 *
 * These caches are not shared even across one owner's repos the way `/cache`
 * is ({@link pkgCacheVolume}), because they hold content that runs: a Gradle user home executes every
 * script in `init.d/`, a `CARGO_HOME/config.toml` can set `build.rustc-wrapper`,
 * and Maven's local repository is trusted without verification. On a shared
 * volume one repo's agent could plant code that runs in another repo's sandbox
 * with that repo's token. One volume per repo keeps that boundary: a phase can
 * only ever poison its own repo's later phases, which its per-target workspace
 * reuse (`node_modules` survives across runs) already allows.
 *
 * Keyed on the lowercased `owner/repo` (GitHub names are case-insensitive), with
 * a short hash so two names that slug the same can never share a volume. Docker
 * creates the volume on first use.
 */
export function repoCacheVolume(owner: string, repo: string): string {
  const full = `${owner}/${repo}`.toLowerCase();
  const slug = full.replace(/[^a-z0-9_.-]+/g, "-").slice(0, 80);
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 10);
  return `${repoCacheVolumePrefix()}-${slug}-${hash}`;
}

/** Default name prefix of the per-owner package cache volumes. */
export const DEFAULT_PKG_CACHE_VOLUME_PREFIX = "lastlight_pkg-cache";
/** Default name prefix of the per-repo toolchain cache volumes. */
export const DEFAULT_REPO_CACHE_VOLUME_PREFIX = "lastlight_repo-cache";

/** The per-owner package cache volume prefix (`LASTLIGHT_PKG_CACHE_VOLUME_PREFIX` override). */
export function pkgCacheVolumePrefix(env: NodeJS.ProcessEnv = process.env): string {
  return env.LASTLIGHT_PKG_CACHE_VOLUME_PREFIX || DEFAULT_PKG_CACHE_VOLUME_PREFIX;
}

/** The per-repo toolchain cache volume prefix (`LASTLIGHT_REPO_CACHE_VOLUME_PREFIX` override). */
export function repoCacheVolumePrefix(env: NodeJS.ProcessEnv = process.env): string {
  return env.LASTLIGHT_REPO_CACHE_VOLUME_PREFIX || DEFAULT_REPO_CACHE_VOLUME_PREFIX;
}

/**
 * The docker named volume holding one GitHub owner's package-manager download
 * caches (npm, pnpm, yarn, uv), mounted at `/cache`.
 *
 * One volume per OWNER, not one for the whole host. A sandbox runs repository
 * code with write access to this cache, and the pnpm store and the yarn classic
 * cache are trusted on read, so a volume shared across owners would let one
 * owner's repository plant package content that another owner's sandbox
 * installs and runs with that owner's token. Repos under one owner share it:
 * they already share an App installation, and per-repo volumes would re-download
 * every dependency once per repo.
 *
 * Same shape as {@link repoCacheVolume}: the lowercased owner slugged, plus a
 * short hash so two owners that slug the same never share a volume.
 */
export function pkgCacheVolume(owner: string): string {
  const key = owner.toLowerCase();
  const slug = key.replace(/[^a-z0-9_.-]+/g, "-").slice(0, 80);
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 10);
  return `${pkgCacheVolumePrefix()}-${slug}-${hash}`;
}

let legacyPkgCacheWarned = false;

export class DockerSandbox {
  private config: SandboxConfig;
  private activeContainers: Map<string, SandboxInfo> = new Map();

  constructor(config: SandboxConfig) {
    this.config = config;
  }

  /**
   * Create and start a sandbox container for a task.
   */
  async create(opts: {
    taskId: string;
    worktreePath: string;
    workspaceMount: WorkspaceMount;
    /**
     * The repo whose toolchain download cache this sandbox may use. Omitted for
     * a phase with no single repo, and for a fork PR, whose head is untrusted
     * code that would otherwise seed the base repo's cache. See
     * {@link repoCacheVolume}.
     */
    repoCache?: { owner: string; repo: string };
    /**
     * The owner whose package-manager download cache this sandbox may use.
     * Omitted under the same rule as `repoCache` (no repo, or a fork PR): the
     * sandbox then keeps each package manager's default, per-container cache.
     * See {@link pkgCacheVolume}.
     */
    pkgCache?: { owner: string };
  }): Promise<SandboxInfo> {
    const containerName = `lastlight-sandbox-${opts.taskId}-${randomUUID().slice(0, 8)}`;
    const worktreePath = resolve(opts.worktreePath);

    // Only the task's own workspace is mounted, never the rest of the data
    // volume it is carved out of (see the header). In volume mode the workspace
    // needs the `--mount … volume-subpath=…` form so the sandbox sees the
    // harness's sandboxes/<taskId>/ dir rather than an empty
    // docker-auto-created bind target on the host filesystem (the bug that made
    // staged skills invisible — the two paths look identical but live in
    // different physical locations).
    const dockerArgs: string[] = [];
    if (opts.workspaceMount.type === "bind") {
      dockerArgs.push("-v", `${opts.workspaceMount.hostPath}:${WORKSPACE_DIR}`);
    } else {
      const { volume, subpath } = opts.workspaceMount;
      dockerArgs.push(
        "--mount",
        `type=volume,source=${volume},target=${WORKSPACE_DIR},volume-subpath=${subpath}`,
      );
    }

    // The owner's package-manager download cache, mounted at /cache (issue
    // #107). One volume per GitHub owner (see pkgCacheVolume for why it is not
    // shared across owners), never for a fork PR. We point npm / pnpm / yarn / uv
    // at subdirs of it via env below; the entrypoint chowns them to the agent
    // user. This is the *download* cache only — per-workspace `node_modules`
    // stays per-workspace (a shared store can't hardlink across separate
    // container mounts anyway). A Docker named volume, auto-created on first
    // use; the sandbox sweep removes one unused for 30 days
    // (cache-volume-prune.ts).
    //
    // The env is set only alongside the mount: without it the package managers
    // keep their defaults in the agent's home, which the agent can write.
    if (process.env.LASTLIGHT_PKG_CACHE_VOLUME && !legacyPkgCacheWarned) {
      legacyPkgCacheWarned = true;
      log.warn("LASTLIGHT_PKG_CACHE_VOLUME is no longer used; package caches are per owner", {
        replacement: "LASTLIGHT_PKG_CACHE_VOLUME_PREFIX",
        value: process.env.LASTLIGHT_PKG_CACHE_VOLUME,
      });
    }
    if (opts.pkgCache) {
      dockerArgs.push("-v", `${pkgCacheVolume(opts.pkgCache.owner)}:${PKG_CACHE_DIR}`);
      // npm reads npm_config_cache; pnpm reads npm-style env config
      // (npm_config_store_dir → store-dir); yarn (classic + berry) reads
      // YARN_CACHE_FOLDER; uv (python `type: script` phases) reads UV_CACHE_DIR.
      // The agent picks the PM from the repo's lockfile (see
      // skills/pr-review/SKILL.md), so all are wired regardless of which one a
      // given repo uses.
      dockerArgs.push(
        "-e", `npm_config_cache=${PKG_CACHE_DIR}/npm`,
        "-e", `npm_config_store_dir=${PKG_CACHE_DIR}/pnpm`,
        "-e", `YARN_CACHE_FOLDER=${PKG_CACHE_DIR}/yarn`,
        "-e", `UV_CACHE_DIR=${PKG_CACHE_DIR}/uv`,
      );
    }
    // uv resolves PEP 723 deps from PyPI (pypi.org / pythonhosted.org are in
    // the strict egress allowlist). Pin it to the baked-in system python3 so
    // it never tries to fetch a managed interpreter from astral.sh / GitHub
    // (not guaranteed reachable under strict egress).
    dockerArgs.push("-e", "UV_PYTHON_DOWNLOADS=never");

    // Toolchain download caches for the JVM, Rust and Go, on a volume of this
    // repo's own (see repoCacheVolume for why they can't join /cache). Without
    // them every phase re-downloads the whole dependency tree (#506). The env
    // is set only alongside the mount, so a phase without one keeps each
    // tool's default (an empty per-container home).
    if (opts.repoCache) {
      dockerArgs.push(
        "-v", `${repoCacheVolume(opts.repoCache.owner, opts.repoCache.repo)}:${REPO_CACHE_DIR}`,
        "-e", `CARGO_HOME=${REPO_CACHE_DIR}/cargo`,
        "-e", `GOMODCACHE=${REPO_CACHE_DIR}/go-mod`,
        "-e", `GRADLE_USER_HOME=${REPO_CACHE_DIR}/gradle`,
        // Maven has no env var for its local repository; MAVEN_OPTS reaches
        // the JVM of every Maven version (MAVEN_ARGS is 3.9+ only).
        "-e", `MAVEN_OPTS=-Dmaven.repo.local=${REPO_CACHE_DIR}/m2/repository`,
      );
    }

    // The workspace (and the caches above) are the ONLY mounts. Nothing inside
    // the workspace — a `.git` file's `gitdir:` pointer included — may add one:
    // the agent writes that tree, so a mount derived from it would let one run
    // reach paths outside its own workspace.

    // Env flags — passed to entrypoint for MCP config template expansion.
    // No proxy env (HTTPS_PROXY etc.) is injected: the sandbox networks
    // have no route to the public internet, and the coredns
    // sidecar referenced by --dns below sinkholes allowlisted hosts to
    // the nginx-egress firewall IP. Clients dial real hostnames; the
    // network routes them transparently. See egress-firewall-config.ts.
    const envFlags = Object.entries(this.config.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);

    // Per-sandbox memory cap. Without this, a runaway agent (or a hot
    // `npm install` / vite build inside the workspace) can OOM the host
    // and take every other container with it. We set --memory-swap to the
    // same value so swap can't be used to silently exceed the cap.
    const memoryLimit = this.config.memoryLimit || "8g";

    // Network attachment: one of the two `internal: true` networks declared
    // in docker-compose.yml, picked by the phase's egress mode. Neither has a
    // host route; the only outbound path is the firewall on that network,
    // reached via its DNS sinkhole. A strict sandbox is not on the open
    // network, so it cannot reach the open firewall by IP either.
    const mode: SandboxEgressMode = this.config.egressMode ?? "strict";
    const network = this.config.network || sandboxNetworkFor(mode);
    const networkArgs = network === "default" ? [] : ["--network", network];

    // DNS resolver: the coredns sidecar on that network. Every name lookup
    // happens against our sinkhole, and permitted hosts get answered with
    // the firewall's IP rather than the real one.
    const dnsArgs = ["--dns", this.config.dnsIp || sandboxDnsFor(mode)];

    // The entrypoint runs as root to fix permissions, then drops to agent via
    // gosu. No --user flag needed. It keeps only the capabilities that needs.
    const args = [
      "run", "-d",
      "--name", containerName,
      "--memory", memoryLimit,
      "--memory-swap", memoryLimit,
      "--cpus", resolveSandboxCpus(),
      ...sandboxDiskArgs(this.config.imageName),
      ...sandboxHardeningArgs(this.config.pidsLimit ?? resolveSandboxPidsLimit()),
      ...networkArgs,
      ...dnsArgs,
      ...envFlags,
      ...dockerArgs,
      "-w", WORKSPACE_DIR,
      this.config.imageName,
    ];

    try {
      // The entrypoint handles all setup (workspace ownership, the AGENTS.md
      // fallback, the readiness marker). No docker exec calls needed.
      const containerId = execCmd("docker", args).trim();

      const info: SandboxInfo = { containerId, containerName, worktreePath };
      this.activeContainers.set(opts.taskId, info);
      log.info("Created", { containerName });

      // Wait for entrypoint to finish setting up auth, skills, MCP config.
      // The entrypoint drops to `gosu agent sleep infinity` when done —
      // we detect readiness by checking for the .credentials.json symlink.
      await this.waitForReady(containerName);

      return info;
    } catch (err: any) {
      throw new Error(`Failed to create sandbox: ${err.message}`);
    }
  }

  /**
   * Wait for the sandbox entrypoint to finish setup. The entrypoint touches
   * `$WORKSPACE/.ready` as its last step before exec'ing the agent shell.
   */
  private async waitForReady(containerName: string, timeoutMs = 15000): Promise<void> {
    const start = Date.now();
    const interval = 500;

    while (Date.now() - start < timeoutMs) {
      try {
        await execFileAsync("docker", [
          "exec", "--user", "agent", containerName,
          "test", "-f", `${WORKSPACE_DIR}/.ready`,
        ], { timeout: 5000 });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, interval));
      }
    }

    log.warn("Timed out waiting for container to be ready — proceeding anyway", { containerName });
  }

  /**
   * Run the agentic-pi CLI inside the sandbox with a prompt.
   *
   * Streams stdout line-by-line so the caller can react to JSON events
   * (e.g. capture the top-level `session` record's id) before the agent
   * has finished. The full stdout is also buffered and returned for
   * post-run parsing of the usage_snapshot rollup.
   */
  async runAgent(
    taskId: string,
    prompt: string,
    opts: {
      /**
       * Wall-clock budget for the run, in seconds — resolved from config by the
       * orchestrator (the phase's `timeout_seconds`, else
       * `sandbox.agentTimeoutSeconds`). No default here (issue #385).
       */
      timeoutSeconds: number;
      /** The run's effective `gate.timeoutSeconds`, passed as `--gate-timeout`. */
      gateTimeoutSeconds: number;
      model?: string;
      /**
       * Pi thinking level: `off | minimal | low | medium | high | xhigh`.
       * Validated against the closed set before being shell-interpolated.
       */
      thinking?: string;
      /** agentic-pi GitHub profile: `read | issues-write | review-write | repo-write`. */
      profile?: GitAccessProfile;
      /**
       * Env forwarded INTO the sandboxed run via repeated `--sandbox-env`
       * flags. Used to inject git identity. Keys / values are charset-asserted
       * before shell interpolation.
       */
      sandboxEnv?: Record<string, string>;
      /**
       * This turn's model credential (see `RunAgentOpts.credentialEnv`). Passed
       * as a bare `-e NAME` with the value in the docker CLI's own env, so it
       * never appears in an argv (`ps`), and it reaches only this exec — not the
       * container's env, which every command and later turn would inherit.
       */
      credentialEnv?: Record<string, string>;
      /**
       * Working directory for the agent process inside the container.
       * Defaults to WORKSPACE_DIR (the workspace root). When the harness
       * pre-cloned the target repo, the executor passes
       * `<WORKSPACE_DIR>/<repo>` so the agent starts inside the checked-out
       * tree. The path is asserted against an allowlist before being passed
       * to `docker exec -w` to keep it shell-safe.
       */
      agentCwd?: string;
      /**
       * Enable agentic-pi's web-search extension. When false (or omitted),
       * `--no-web-search` is appended to suppress auto-enable. When true,
       * the flag is omitted and agentic-pi auto-detects the provider from
       * whichever `*_API_KEY` env var the container received.
       */
      webSearch?: boolean;
      /** Force a specific web-search provider. Validated against a closed set. */
      webSearchProvider?: "tavily" | "brave" | "exa";
      /**
       * Per-phase skill directories to load, as absolute in-container paths
       * under WORKSPACE_DIR (e.g. `/home/agent/workspace/.lastlight-skills/
       * <phase>/<skill>`). Each becomes a repeated `--skill <dir>` flag.
       * Charset/prefix-asserted before shell interpolation.
       */
      skillDirs?: string[];
      /** Pass `--trust-project` (the orchestrator's decision; see `RunAgentOpts.trustProject`). */
      trustProject?: boolean;
      /**
       * Staged pi extensions (`RunAgentOpts.piExtensionPaths`), absolute
       * in-container paths under WORKSPACE_DIR. Each becomes `--extension
       * <path>`; charset/prefix-asserted like `skillDirs`.
       */
      extensionPaths?: string[];
      /**
       * The turn's pi secrets (`RunAgentOpts.piSecrets`). When set, agentic-pi
       * gets `--stdin-secrets` and its stdin opens with the one-line frame
       * (`sandbox/stdin-secrets.ts`) before the prompt — never env or argv.
       */
      stdinSecrets?: Record<string, string>;
      /**
       * The run's agent context (`RunAgentOpts.agentContext`): rides the same
       * stdin frame, so nothing is written into the workspace for it.
       */
      agentContext?: StdinAgentContext;
      /** Called for each newline-terminated stdout line as it arrives. */
      onLine?: (line: string) => void;
      /** Kills the run like its timeout does, rejecting with `SandboxAbortedError` (`sandbox/abort.ts`). */
      signal?: AbortSignal;
    },
  ): Promise<void> {
    const info = this.activeContainers.get(taskId);
    if (!info) throw new Error(`No sandbox for task ${taskId}`);
    if (opts.signal?.aborted) throw new SandboxAbortedError("sandbox agent", opts.signal.reason);

    const model = opts?.model || "anthropic/claude-sonnet-5-5";
    const timeout = requirePositiveSeconds(opts.timeoutSeconds, "timeoutSeconds");
    const gateTimeout = Math.ceil(requirePositiveSeconds(opts.gateTimeoutSeconds, "gateTimeoutSeconds"));

    // `cmd` is interpolated into `sh -c <cmd>` below, so any value we
    // append here is shell-parsed. Assert each opt-supplied flag against
    // a tight allowlist before embedding — defense in depth in case any
    // of these ever gets sourced from user input.
    const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
    const WEB_SEARCH_PROVIDERS = new Set(["tavily", "brave", "exa"]);

    // Always passed (issue #385): the numeric value is range-checked above and
    // stringified here, so nothing shell-significant can reach `sh -c`.
    const extraArgs: string[] = ["--gate-timeout", String(gateTimeout)];
    if (opts?.thinking) {
      if (!THINKING.has(opts.thinking)) {
        throw new Error(`Refusing to pass thinking "${opts.thinking}" — must be one of ${[...THINKING].join("|")}`);
      }
      extraArgs.push("--thinking", opts.thinking);
    }
    if (opts?.profile) {
      if (!AGENTIC_PROFILES.has(opts.profile)) {
        throw new Error(
          `Refusing to pass profile "${opts.profile}" — must be one of ${[...AGENTIC_PROFILES].join("|")}`,
        );
      }
      extraArgs.push("--profile", opts.profile);
    }
    // Web search defaults off — agentic-pi's auto-enable triggers on any
    // provider key env var, so silence it explicitly when the caller didn't
    // opt in. When opted in, omit the flag and let agentic-pi pick up the
    // forwarded TAVILY_API_KEY / BRAVE_SEARCH_API_KEY / EXA_API_KEY.
    if (opts?.webSearch === true) {
      if (opts.webSearchProvider) {
        if (!WEB_SEARCH_PROVIDERS.has(opts.webSearchProvider)) {
          throw new Error(
            `Refusing to pass web-search-provider "${opts.webSearchProvider}" — must be one of ${[...WEB_SEARCH_PROVIDERS].join("|")}`,
          );
        }
        extraArgs.push("--web-search-provider", opts.webSearchProvider);
      }
    } else {
      extraArgs.push("--no-web-search");
    }
    // Per-phase skill bundles. Each must be an in-container path under the
    // workspace root; assert the charset + prefix before it's embedded into
    // the `sh -c` command, mirroring the agentCwd guard below.
    for (const dir of opts?.skillDirs ?? []) {
      if (!dir.startsWith(WORKSPACE_DIR) || !/^[A-Za-z0-9/_.-]+$/.test(dir)) {
        throw new Error(`Refusing to pass skill dir "${dir}" — must live under ${WORKSPACE_DIR}`);
      }
      extraArgs.push("--skill", dir);
    }
    // The declared `skills:` list is the WHOLE list. Without this, Pi's own
    // discovery adds whatever is on the host — same ambient-capability shape
    // as `--no-web-search` above. Explicit `--skill` dirs still load.
    // (Measured: 69/69 agent sessions of one eval arm carried the operator's
    // personal `~/.agents/skills` catalogue into a declared-`[survey-pass]` pass.)
    extraArgs.push("--no-skills");
    // pi's agent dir (~/.pi/agent) is the container's own, and a previous
    // phase's bash in a reused container could have written extensions or a
    // SYSTEM.md there. A fresh one per turn holds nothing anyone planted.
    // (The checkout's own `.pi/` is already refused: agentic-pi leaves the
    // project untrusted unless told to trust it, and nothing here does.)
    extraArgs.push("--fresh-agent-dir");
    if (opts?.trustProject === true) extraArgs.push("--trust-project");
    // The operator's pi extensions, staged under the workspace like the skill
    // bundles and asserted the same way before they reach `sh -c`.
    for (const path of opts?.extensionPaths ?? []) {
      if (!path.startsWith(`${WORKSPACE_DIR}/`) || path.includes("..") || !/^[A-Za-z0-9/_.-]+$/.test(path)) {
        throw new Error(`Refusing to pass extension "${path}" — must live under ${WORKSPACE_DIR}`);
      }
      extraArgs.push("--extension", path);
    }
    const frame = { secrets: opts.stdinSecrets, agentContext: opts.agentContext };
    if (hasStdinFrame(frame)) extraArgs.push(STDIN_SECRETS_FLAG);
    // Built before the spawn so a bad name fails the turn with nothing started.
    const stdin = agentStdin(prompt, frame);
    if (!/^[A-Za-z0-9/_.-]+$/.test(model)) {
      throw new Error(`Refusing to pass model "${model}" — bad charset`);
    }
    // Git identity + auth env (and anything else the orchestrator passes) reaches
    // the agent via real `docker exec -e KEY=VALUE` argv flags — NOT `agentic-pi
    // --sandbox-env`, which is a no-op here: agentic-pi runs `--sandbox none`, and
    // its buildSandbox only honours env on the gondolin backend. Mirror runCommand
    // (values travel as argv, so no shell re-parse — reject only newlines).
    const envFlags: string[] = [];
    for (const [k, v] of Object.entries(opts?.sandboxEnv ?? {})) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) {
        throw new Error(`Refusing sandbox-env key "${k}" — must be UPPER_SNAKE`);
      }
      if (/[\n\r]/.test(v)) {
        throw new Error(`Refusing sandbox-env value for "${k}" — contains newline`);
      }
      envFlags.push("-e", `${k}=${v}`);
    }
    const credential = credentialSpawnEnv(opts?.credentialEnv);
    envFlags.push(...credential.flags);

    const cmd = [
      "agentic-pi", "run",
      "--model", model,
      "--sandbox", "none",
      ...extraArgs,
    ].join(" ");

    // Resolve the agent's cwd. Defaults to the workspace root; callers may
    // pass a `<WORKSPACE_DIR>/<repo>` subdir when the harness pre-cloned the
    // target repo. Asserted against an allowlist before going into
    // `docker exec -w` (which is a separate argv slot, but defensive
    // narrowing keeps surprise paths out).
    const workdir = opts?.agentCwd ?? WORKSPACE_DIR;
    if (!workdir.startsWith(WORKSPACE_DIR) || !/^[A-Za-z0-9/_.-]+$/.test(workdir)) {
      throw new Error(`Refusing to pass agent cwd "${workdir}" — must live under ${WORKSPACE_DIR}`);
    }
    // -i connects stdin so the prompt can be written to the container process.
    // Run as agent user so workspace writes land with the right ownership.
    const args = ["exec", "-i", "--user", "agent", "-w", workdir, ...envFlags, info.containerName, "sh", "-c", cmd];

    // The structured event stream is consumed line-by-line via `onLine` and
    // mirrored to the AgenticShim, which writes envelope jsonl to
    // `<sessionsDir>/projects/.../` (read by the admin SessionReader).
    // That is the on-disk log. We deliberately do NOT buffer the full stdout
    // here — for a "read a large repo" run the stream is hundreds of MB and
    // accumulating it in a single string is what OOM'd the harness.
    //
    // We keep only a small bounded tail of stderr so the error-path message
    // is still useful.
    const STDERR_TAIL_BYTES = 8 * 1024;
    return await new Promise<void>((resolvePromise, reject) => {
      const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], env: credential.env });
      child.stdin.write(stdin);
      child.stdin.end();
      let stderrTail = "";
      const lines = opts?.onLine ? createLineSplitter(opts.onLine) : undefined;
      // Set once a timeout or abort starts stopping the run: the agent may exit
      // on the TERM below first, and that exit must not settle the promise.
      let stopping = false;

      // Killing the local `docker exec` client sends nothing into the
      // container, so agentic-pi and its stdio MCP children would run on until
      // the container is removed. TERM it in-container first (best-effort,
      // bounded) so it can shut its MCP children down, then kill the client.
      const stop = (err: Error) => {
        if (stopping) return;
        stopping = true;
        clearTimeout(timer);
        detachAbort();
        void terminateAgentInContainer(info.containerName).then(() => {
          child.kill("SIGKILL");
          reject(err);
        });
      };
      const timer = setTimeout(() => {
        stop(new Error(`Sandbox agent timed out after ${timeout}s`));
      }, timeout * 1000);
      const detachAbort = whenAborted(opts.signal, () => {
        stop(new SandboxAbortedError("sandbox agent", opts.signal?.reason));
      });

      child.stdout.setEncoding("utf-8");
      child.stdout.on("data", (chunk: string) => {
        // Emit complete (capped) lines to the caller as they arrive.
        lines?.push(chunk);
      });

      child.stderr.setEncoding("utf-8");
      child.stderr.on("data", (chunk: string) => {
        stderrTail += chunk;
        if (stderrTail.length > STDERR_TAIL_BYTES) {
          stderrTail = stderrTail.slice(-STDERR_TAIL_BYTES);
        }
      });

      child.on("error", (err) => {
        if (stopping) return;
        clearTimeout(timer);
        detachAbort();
        reject(new Error(`Sandbox agent spawn failed: ${err.message}`));
      });

      child.on("close", (code) => {
        if (stopping) return;
        clearTimeout(timer);
        detachAbort();
        // Flush any trailing partial line
        lines?.flush();
        if (code === 0) {
          resolvePromise();
        } else {
          reject(new Error(`Sandbox agent failed (exit ${code}): ${stderrTail || "no output"}`));
        }
      });
    });
  }

  /**
   * Run a deterministic shell command inside an already-provisioned sandbox
   * container and return its exit code + captured output. This is the
   * non-agent sibling of {@link runAgent}: same `docker exec --user agent -w
   * <workdir> … sh -c <cmd>` machinery, but it captures a bounded stdout tail
   * (runAgent discards stdout) and RESOLVES with the exit code instead of
   * rejecting on non-zero — the caller decides success/failure.
   *
   * Powers `type: bash` / `type: script` workflow phases (and the in-sandbox
   * `generic_loop.until_bash` check). `command` is passed as a single argv slot
   * to `sh -c`, so it is NOT re-parsed by the host shell — it is the script we
   * intend to run. Env is forwarded via `docker exec -e KEY=VALUE` (argv, not
   * shell-interpolated); keys are charset-asserted defensively.
   */
  /**
   * Raw process access for the `claude-code` runtime: `docker exec -i --user
   * agent [-w cwd] <container> <argv…>`. argv goes straight to docker (no host
   * shell); stdin carries any payload (a prompt, a settings file) so it never
   * appears in argv. Output is capped — callers read short status text.
   */
  claudeCodePort(taskId: string): ClaudeCodeExecPort {
    const info = this.activeContainers.get(taskId);
    if (!info) throw new Error(`No sandbox for task ${taskId}`);
    const OUT_CAP = 64 * 1024;
    const argsFor = (argv: string[], cwd?: string, envFlags: string[] = []): string[] => {
      if (cwd !== undefined && (!cwd.startsWith(WORKSPACE_DIR) || !/^[A-Za-z0-9/_.-]+$/.test(cwd))) {
        throw new Error(`Refusing cwd "${cwd}" — must live under ${WORKSPACE_DIR}`);
      }
      return ["exec", "-i", "--user", "agent", ...envFlags, ...(cwd ? ["-w", cwd] : []), info.containerName, ...argv];
    };
    return {
      exec: (argv, opts) => {
        // The Claude token rides as a bare `-e NAME`, its value in the docker
        // CLI's own env: never in an argv, and never in the container's env.
        const credential = credentialSpawnEnv(opts?.credentialEnv);
        const args = argsFor(argv, opts?.cwd, credential.flags);
        return new Promise((resolvePromise, reject) => {
          const child = spawn("docker", args, {
            stdio: ["pipe", "pipe", "pipe"],
            ...(credential.env ? { env: credential.env } : {}),
          });
          let stdout = "";
          let stderr = "";
          const timer = opts?.timeoutMs
            ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs)
            : undefined;
          child.stdout.setEncoding("utf-8");
          child.stderr.setEncoding("utf-8");
          child.stdout.on("data", (c: string) => {
            if (stdout.length < OUT_CAP) stdout += c;
          });
          child.stderr.on("data", (c: string) => {
            if (stderr.length < OUT_CAP) stderr += c;
          });
          child.on("error", (err) => {
            if (timer) clearTimeout(timer);
            reject(new Error(`docker exec failed: ${err.message}`));
          });
          child.on("close", (code) => {
            if (timer) clearTimeout(timer);
            resolvePromise({ code: code ?? 1, stdout, stderr });
          });
          if (opts?.stdin !== undefined) child.stdin.write(opts.stdin);
          child.stdin.end();
        });
      },
      stream: (argv, onLine) => {
        const child = spawn("docker", argsFor(argv), { stdio: ["pipe", "pipe", "pipe"] });
        child.stdin.end();
        const lines = createLineSplitter(onLine);
        child.stdout.setEncoding("utf-8");
        child.stdout.on("data", (chunk: string) => lines.push(chunk));
        child.stderr.on("data", () => {});
        const done = new Promise<number>((r) => {
          child.on("close", (code) => r(code ?? 1));
          child.on("error", () => r(1));
        });
        return { stop: () => child.kill("SIGKILL"), done };
      },
    };
  }

  async runCommand(
    taskId: string,
    command: string,
    opts: {
      /**
       * Working directory inside the container. Defaults to WORKSPACE_DIR.
       * Asserted against the workspace-root allowlist (same guard as runAgent).
       */
      cwd?: string;
      /** Env forwarded into the command via `docker exec -e`. */
      sandboxEnv?: Record<string, string>;
      /** Per-command timeout in seconds — resolved from config by the caller; no default. */
      timeoutSeconds: number;
      /** Called for each newline-terminated stdout line as it arrives. */
      onLine?: (line: string) => void;
      /** Kills the command like its timeout does; it then exits `ABORTED_EXIT_CODE`. */
      signal?: AbortSignal;
    },
  ): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
    const info = this.activeContainers.get(taskId);
    if (!info) throw new Error(`No sandbox for task ${taskId}`);

    const timeout = requirePositiveSeconds(opts.timeoutSeconds, "timeoutSeconds");

    const workdir = opts?.cwd ?? WORKSPACE_DIR;
    if (!workdir.startsWith(WORKSPACE_DIR) || !/^[A-Za-z0-9/_.-]+$/.test(workdir)) {
      throw new Error(`Refusing to run command in cwd "${workdir}" — must live under ${WORKSPACE_DIR}`);
    }

    const envFlags: string[] = [];
    for (const [k, v] of Object.entries(opts?.sandboxEnv ?? {})) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) {
        throw new Error(`Refusing sandbox-env key "${k}" — must be UPPER_SNAKE`);
      }
      // Values travel as argv (no shell re-parse), so any value is safe — but a
      // newline would let a value smuggle a second `-e` token in some shells;
      // reject defensively to match runAgent's posture.
      if (/[\n\r]/.test(v)) {
        throw new Error(`Refusing sandbox-env value for "${k}" — contains newline`);
      }
      envFlags.push("-e", `${k}=${v}`);
    }

    const args = ["exec", "--user", "agent", "-w", workdir, ...envFlags, info.containerName, "sh", "-c", command];

    // Bounded tails so a runaway command (e.g. a build dumping MB of logs)
    // can't OOM the harness — keep enough stdout for the downstream
    // `{{phaseOutputs.*}}` reference to be useful.
    const STDOUT_TAIL_BYTES = 256 * 1024;
    const STDERR_TAIL_BYTES = 32 * 1024;
    return await new Promise((resolvePromise, reject) => {
      const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
      let stdoutTail = "";
      let stderrTail = "";
      const lines = opts?.onLine ? createLineSplitter(opts.onLine) : undefined;
      let timedOut = false;
      let aborted = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeout * 1000);
      const detachAbort = whenAborted(opts.signal, () => {
        aborted = true;
        child.kill("SIGKILL");
      });

      child.stdout.setEncoding("utf-8");
      child.stdout.on("data", (chunk: string) => {
        stdoutTail += chunk;
        if (stdoutTail.length > STDOUT_TAIL_BYTES) stdoutTail = stdoutTail.slice(-STDOUT_TAIL_BYTES);
        lines?.push(chunk);
      });

      child.stderr.setEncoding("utf-8");
      child.stderr.on("data", (chunk: string) => {
        stderrTail += chunk;
        if (stderrTail.length > STDERR_TAIL_BYTES) stderrTail = stderrTail.slice(-STDERR_TAIL_BYTES);
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        detachAbort();
        reject(new Error(`Sandbox command spawn failed: ${err.message}`));
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        detachAbort();
        lines?.flush();
        resolvePromise({
          exitCode: aborted ? ABORTED_EXIT_CODE : timedOut ? 124 : (code ?? 1),
          stdout: stdoutTail,
          stderr: stderrTail,
          timedOut,
        });
      });
    });
  }

  /**
   * Start this phase's dependency services inside the sandbox container's network
   * namespace, then wait for each declared `healthCmd` to pass.
   *
   * Ordering matters: the sandbox container must already exist, because the services
   * join ITS namespace. `create()` leaves a long-lived container (the entrypoint ends at
   * `sleep infinity` and phases `docker exec` into it), so the namespace lasts the whole
   * bracket.
   *
   * Nothing here fails the run. A service that never becomes ready warns and the phase
   * proceeds — the agent then reports an unreachable service, which is exactly today's
   * behaviour rather than a new failure mode.
   */
  async startServices(taskId: string, set: ServiceSet): Promise<string[]> {
    const info = this.activeContainers.get(taskId);
    if (!info || set.isEmpty) return [];

    const started: string[] = [];
    const running = new Set<string>();
    for (const { name, service, args } of buildServiceRunArgs(set, {
      taskId,
      sandboxContainer: info.containerName,
      forwarderImage: process.env.LASTLIGHT_FORWARDER_IMAGE || "alpine/socat:latest",
    })) {
      try {
        execCmd("docker", args);
        started.push(name);
        if (service) running.add(service);
      } catch (err) {
        log.warn("Failed to start service container", { name, err });
      }
    }

    // Only poll something that actually started. Health-checking a container that
    // failed to create burns the full timeout one `docker exec` at a time, each
    // failing instantly with "No such container", and delays the phase for nothing.
    for (const spec of set.specs) {
      if (spec.healthCmd?.length && running.has(spec.name)) {
        await this.waitForService(serviceContainerName(taskId, spec.name), [...spec.healthCmd]);
      }
    }
    log.info("Services started", { taskId, services: started });
    return started;
  }

  /** Poll `docker exec <svc> <healthCmd>` until it passes. A timeout warns, never throws. */
  private async waitForService(
    container: string,
    healthCmd: string[],
    timeoutMs = 90_000,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        await execFileAsync("docker", ["exec", container, ...healthCmd], { timeout: 5000 });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    log.warn("Service did not become ready — continuing without it", { container });
  }

  /**
   * Remove this task's service containers, found BY LABEL.
   *
   * By label rather than by remembered name because the label is the only handle that
   * survives a harness restart — the in-memory `activeContainers` map does not. Best
   * effort throughout: a cleanup failure must never block the sandbox removal that
   * follows it.
   */
  async stopServices(taskId: string): Promise<void> {
    try {
      const ids = execCmd("docker", [
        "ps", "-aq",
        "--filter", `label=lastlight.taskId=${taskId}`,
        "--filter", `label=${SERVICE_LABEL_SELECTOR}`,
      ])
        .trim()
        .split("\n")
        .filter(Boolean);
      if (ids.length) {
        execSafe("docker", ["rm", "-f", ...ids]);
        log.info("Removed service containers", { taskId, count: ids.length });
      }
    } catch (err) {
      log.warn("Failed to remove service containers", { taskId, err });
    }
  }

  /**
   * The container's cumulative CPU and memory peak, read from its own cgroup
   * (see `resource-usage.ts`). Must run BEFORE {@link destroy}: `docker rm -f`
   * takes the cgroup with it. Best-effort — a failed read is "not measured",
   * logged, never an error for the phase that just finished.
   */
  async readUsage(taskId: string): Promise<ResourceUsage | undefined> {
    const info = this.activeContainers.get(taskId);
    if (!info) return undefined;
    try {
      const { stdout } = await execFileAsync(
        "docker",
        ["exec", info.containerName, "sh", "-c", CGROUP_USAGE_SCRIPT],
        { timeout: 10_000 },
      );
      for (const line of stdout.split("\n")) {
        const usage = parseUsageLine(line.trim());
        if (usage) return usage;
      }
      log.warn("sandbox cgroup usage unreadable", { containerName: info.containerName });
    } catch (err) {
      log.warn("failed to read sandbox cgroup usage", { containerName: info.containerName, err });
    }
    return undefined;
  }

  /**
   * Remove a sandbox container — and this task's services FIRST.
   *
   * The order is load-bearing and was verified against a real daemon: a container joined
   * with `--network container:` KEEPS RUNNING after `docker rm -f` of the namespace owner
   * (and `-f` bypasses the dependency check that would otherwise refuse). Removing the
   * sandbox first therefore orphans the services rather than collecting them. Kubernetes
   * needs no equivalent — there the pod is the lifecycle boundary.
   */
  async destroy(taskId: string): Promise<void> {
    const info = this.activeContainers.get(taskId);
    if (!info) return;

    await this.stopServices(taskId);
    execSafe("docker", ["rm", "-f", info.containerName]);
    this.activeContainers.delete(taskId);
    log.info("Destroyed", { containerName: info.containerName });
  }

  async destroyAll(): Promise<void> {
    for (const taskId of this.activeContainers.keys()) {
      await this.destroy(taskId);
    }
  }
}

function execCmd(cmd: string, args: string[], opts?: { timeout?: number }): string {
  return execFileSync(cmd, args, {
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: opts?.timeout,
  });
}

function execSafe(cmd: string, args: string[]): void {
  try { execFileSync(cmd, args, { stdio: "ignore" }); } catch { /* ignore */ }
}

/**
 * A caller-resolved timeout, validated rather than defaulted (issue #385):
 * every budget comes from config, so a missing or non-positive value here is a
 * wiring bug to surface, not a gap to paper over with a literal.
 */
function requirePositiveSeconds(value: number | undefined, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Refusing to run: ${name} must be a positive number of seconds (got ${String(value)})`);
  }
  return value;
}

/** How long the in-container TERM exec may take before the kill goes ahead anyway. */
export const TERMINATE_AGENT_TIMEOUT_MS = 5_000;

/**
 * SIGTERM every `agentic-pi run` in the container. Plain `sh` over `/proc`
 * (the slim image has no procps, so no `pkill`), skipping this shell itself,
 * whose own command line holds the pattern. Run as `agent`, which owns them.
 */
export const TERMINATE_AGENT_SCRIPT =
  'for p in /proc/[0-9]*; do pid=${p#/proc/}; [ "$pid" = "$$" ] && continue; ' +
  'case "$(tr "\\000" " " < "$p/cmdline" 2>/dev/null)" in *"agentic-pi run "*) kill -TERM "$pid" 2>/dev/null;; esac; done; true';

/**
 * Best-effort: TERM the agent inside the container. Never rejects and never
 * takes longer than {@link TERMINATE_AGENT_TIMEOUT_MS}, so a failure here can
 * never hold up killing the run.
 */
function terminateAgentInContainer(containerName: string): Promise<void> {
  return new Promise<void>((resolveTerm) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveTerm();
    };
    let term: ReturnType<typeof spawn> | undefined;
    const timer = setTimeout(() => {
      try { term?.kill("SIGKILL"); } catch { /* already gone */ }
      done();
    }, TERMINATE_AGENT_TIMEOUT_MS);
    try {
      term = spawn("docker", ["exec", "--user", "agent", containerName, "sh", "-c", TERMINATE_AGENT_SCRIPT], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      term.on("error", done);
      term.on("close", done);
    } catch {
      done();
    }
  });
}

/**
 * `-e NAME` flags for a turn's credentials plus the docker CLI env that carries
 * their values. `docker exec -e NAME` (no `=`) copies NAME from the CLI's own
 * environment, which keeps the value off the argv. `env` is undefined when there
 * is nothing to add, so the spawn inherits the harness env exactly as before.
 */
export function credentialSpawnEnv(
  credentialEnv: Record<string, string> | undefined,
): { flags: string[]; env: NodeJS.ProcessEnv | undefined } {
  const entries = Object.entries(credentialEnv ?? {});
  if (entries.length === 0) return { flags: [], env: undefined };
  const flags: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of entries) {
    // The registry refuses any other envKey at config load, so this only
    // guards against a caller bypassing it.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`Refusing credential env key "${k}" — not an env var name`);
    }
    // The value is never echoed: an error message ends up in a log.
    if (/[\n\r\0]/.test(v)) throw new Error(`Refusing credential env value for "${k}" — contains a control character`);
    flags.push("-e", k);
    env[k] = v;
  }
  return { flags, env };
}
