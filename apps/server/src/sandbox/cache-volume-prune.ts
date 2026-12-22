import { execFileSync } from "child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { logger } from "../logging/logger.js";
import { pkgCacheVolumePrefix, repoCacheVolumePrefix } from "./docker.js";

const log = logger("cache-volume-prune");

/**
 * Pruning of the docker sandbox's cache volumes: the per-owner package caches
 * (`pkgCacheVolume`, `/cache`) and the per-repo toolchain caches
 * (`repoCacheVolume`, `/repo-cache`). Both are created on first use, one per
 * owner or repo, so without this they grow with every repository ever served.
 *
 * Docker records no last-use time for a volume, and a volume's labels can't be
 * changed after it is created. So the harness keeps its own record: every time
 * `createTaskSandbox` mounts a cache volume it writes the current time (ms since
 * the epoch) to `<stateDir>/cache-volume-use/<volume name>`. The hourly sandbox
 * sweep lists the docker volumes whose names carry one of the two cache
 * prefixes and removes each whose stamp is older than 30 days. A cache volume
 * with no stamp (created before this record existed) gets one at the sweep, so
 * it too is removed only after 30 idle days. `docker volume rm` refuses a
 * volume a container still uses, so a sandbox that is running is never left
 * without its cache.
 */

/** Cache volumes unused for longer than this are removed. */
export const CACHE_VOLUME_MAX_IDLE_MS = 30 * 24 * 3_600_000;

/** A volume name docker accepts, and so a safe single path segment. */
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

/** Where the per-volume last-use stamps live. Not under the sandboxes root, which the workspace sweep owns. */
export function cacheVolumeStampDir(stateDir: string): string {
  return join(stateDir, "cache-volume-use");
}

/**
 * Record that `volumes` are being used now. Best effort: a failure is logged
 * and never fails the sandbox (the worst case is an early prune, which costs a
 * re-download).
 */
export function stampCacheVolumeUse(stateDir: string, volumes: string[], now: number = Date.now()): void {
  if (!volumes.length) return;
  const dir = cacheVolumeStampDir(stateDir);
  try {
    mkdirSync(dir, { recursive: true });
    for (const v of volumes) {
      if (!VOLUME_NAME.test(v)) continue;
      writeFileSync(join(dir, v), String(now));
    }
  } catch (err) {
    log.warn("Failed to record cache volume use", { volumes, err });
  }
}

function readStamp(dir: string, volume: string): number | undefined {
  try {
    const n = Number(readFileSync(join(dir, volume), "utf-8").trim());
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** True for a volume name made by `pkgCacheVolume` or `repoCacheVolume` under the current prefixes. */
export function isCacheVolumeName(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return [pkgCacheVolumePrefix(env), repoCacheVolumePrefix(env)].some((p) => name.startsWith(`${p}-`));
}

/**
 * Which of `volumes` to remove: cache volumes whose last use is more than
 * `maxIdleMs` before `now`. Volumes with no recorded use come back in
 * `unstamped` (the caller stamps them now); other volumes are ignored.
 */
export function selectIdleCacheVolumes(opts: {
  volumes: string[];
  lastUse: (volume: string) => number | undefined;
  now: number;
  maxIdleMs: number;
  env?: NodeJS.ProcessEnv;
}): { remove: string[]; unstamped: string[] } {
  const remove: string[] = [];
  const unstamped: string[] = [];
  for (const v of opts.volumes) {
    if (!VOLUME_NAME.test(v) || !isCacheVolumeName(v, opts.env)) continue;
    const last = opts.lastUse(v);
    if (last === undefined) unstamped.push(v);
    else if (opts.now - last > opts.maxIdleMs) remove.push(v);
  }
  return { remove, unstamped };
}

function dockerVolumeNames(): string[] {
  return execFileSync("docker", ["volume", "ls", "-q"], { encoding: "utf-8", timeout: 10_000 })
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function dockerVolumeRm(name: string): boolean {
  try {
    execFileSync("docker", ["volume", "rm", name], { encoding: "utf-8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
    return true;
  } catch {
    // In use by a container, or already gone: keep the stamp so it's retried.
    return false;
  }
}

export interface PruneCacheVolumesResult {
  removed: string[];
  kept: number;
}

/**
 * Remove cache volumes unused for {@link CACHE_VOLUME_MAX_IDLE_MS}. Never
 * throws: docker absent or failing is a logged no-op.
 */
export function pruneCacheVolumes(opts: {
  stateDir: string;
  maxIdleMs?: number;
  /** Test seams. */
  now?: number;
  listVolumes?: () => string[];
  removeVolume?: (name: string) => boolean;
  env?: NodeJS.ProcessEnv;
}): PruneCacheVolumesResult {
  const now = opts.now ?? Date.now();
  const dir = cacheVolumeStampDir(opts.stateDir);
  let volumes: string[];
  try {
    volumes = (opts.listVolumes ?? dockerVolumeNames)();
  } catch (err) {
    log.warn("Could not list docker volumes; skipping cache volume prune", { err });
    return { removed: [], kept: 0 };
  }
  const { remove, unstamped } = selectIdleCacheVolumes({
    volumes,
    lastUse: (v) => readStamp(dir, v),
    now,
    maxIdleMs: opts.maxIdleMs ?? CACHE_VOLUME_MAX_IDLE_MS,
    env: opts.env,
  });
  stampCacheVolumeUse(opts.stateDir, unstamped, now);
  const rm = opts.removeVolume ?? dockerVolumeRm;
  const removed: string[] = [];
  for (const v of remove) {
    if (!rm(v)) continue;
    removed.push(v);
    rmSync(join(dir, v), { force: true });
  }
  // Stamps whose volume is gone (removed by hand) would otherwise pile up.
  try {
    const present = new Set(volumes);
    for (const f of readdirSync(dir)) {
      if (!present.has(f)) rmSync(join(dir, f), { force: true });
    }
  } catch {
    // no stamp dir yet
  }
  const kept = volumes.filter((v) => isCacheVolumeName(v, opts.env)).length - removed.length;
  log.info("Cache volume prune complete", { removed: removed.length, kept });
  return { removed, kept };
}
