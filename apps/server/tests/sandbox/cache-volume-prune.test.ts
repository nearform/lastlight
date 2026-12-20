import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  CACHE_VOLUME_MAX_IDLE_MS,
  cacheVolumeStampDir,
  pruneCacheVolumes,
  stampCacheVolumeUse,
} from "#src/sandbox/cache-volume-prune.js";
import { pkgCacheVolume, repoCacheVolume } from "#src/sandbox/docker.js";

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});
function stateDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cache-prune-"));
  tmps.push(d);
  return d;
}

const DAY = 24 * 3_600_000;
const T0 = 1_800_000_000_000;

describe("pruneCacheVolumes — removes cache volumes unused for 30 days", () => {
  const ownerVol = pkgCacheVolume("acme");
  const repoVol = repoCacheVolume("acme", "api");
  const freshVol = pkgCacheVolume("busy");
  const unrelated = ["lastlight_agent-data", "lastlight_pkg-cache", "someone-elses-volume"];

  it("selects idle per-owner and per-repo volumes, keeps recent ones and never touches other volumes", () => {
    const dir = stateDir();
    stampCacheVolumeUse(dir, [ownerVol, repoVol], T0);
    stampCacheVolumeUse(dir, [freshVol], T0 + 25 * DAY);
    const removed: string[] = [];
    const res = pruneCacheVolumes({
      stateDir: dir,
      now: T0 + 31 * DAY,
      listVolumes: () => [ownerVol, repoVol, freshVol, ...unrelated],
      removeVolume: (v) => (removed.push(v), true),
    });
    expect(removed.sort()).toEqual([ownerVol, repoVol].sort());
    expect(res.removed.sort()).toEqual([ownerVol, repoVol].sort());
    expect(res.kept).toBe(1);
    expect(existsSync(join(cacheVolumeStampDir(dir), ownerVol))).toBe(false);
    expect(existsSync(join(cacheVolumeStampDir(dir), freshVol))).toBe(true);
  });

  it("stamps a volume with no recorded use instead of removing it, then removes it 30 idle days later", () => {
    const dir = stateDir();
    const removed: string[] = [];
    const opts = {
      stateDir: dir,
      listVolumes: () => [ownerVol],
      removeVolume: (v: string) => (removed.push(v), true),
    };
    pruneCacheVolumes({ ...opts, now: T0 });
    expect(removed).toEqual([]);
    expect(readFileSync(join(cacheVolumeStampDir(dir), ownerVol), "utf-8")).toBe(String(T0));
    pruneCacheVolumes({ ...opts, now: T0 + CACHE_VOLUME_MAX_IDLE_MS });
    expect(removed).toEqual([]);
    pruneCacheVolumes({ ...opts, now: T0 + CACHE_VOLUME_MAX_IDLE_MS + 1 });
    expect(removed).toEqual([ownerVol]);
  });

  it("keeps the stamp of a volume docker refused to remove (still in use), so it is retried", () => {
    const dir = stateDir();
    stampCacheVolumeUse(dir, [ownerVol], T0);
    const res = pruneCacheVolumes({
      stateDir: dir,
      now: T0 + 40 * DAY,
      listVolumes: () => [ownerVol],
      removeVolume: () => false,
    });
    expect(res.removed).toEqual([]);
    expect(existsSync(join(cacheVolumeStampDir(dir), ownerVol))).toBe(true);
  });

  it("is a no-op when docker cannot list volumes", () => {
    const res = pruneCacheVolumes({
      stateDir: stateDir(),
      listVolumes: () => {
        throw new Error("docker: not found");
      },
    });
    expect(res).toEqual({ removed: [], kept: 0 });
  });
});
