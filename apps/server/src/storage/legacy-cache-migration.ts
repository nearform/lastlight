/**
 * One-time move of the pre-BlobStore unit-survey reply cache
 * (`<stateDir>/unit-survey-cache/<owner>/<repo>/<key>.json`) into the local
 * store's cache namespace (`<root>/cache/unit-survey/<owner>/<repo>/<key>.json`).
 * The layout below the cache root is identical, so one directory rename carries
 * every entry across — a deployment keeps its warm cache instead of paying to
 * re-survey every unit on its next re-review.
 *
 * Best-effort by design: it is a cache. Anything it cannot do (a store that
 * isn't local, a target already populated, a rename across filesystems) is
 * logged and left alone, and the old directory is then simply unused.
 */
import { existsSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { BlobStore } from "./blob-store.js";
import { LocalBlobStore } from "./local-blob-store.js";

export const LEGACY_UNIT_SURVEY_CACHE_DIR = "unit-survey-cache";

export type LegacyCacheMove = "moved" | "absent" | "skipped";

export function moveLegacyUnitSurveyCache(stateDir: string, store: BlobStore, log: LoggerPort): LegacyCacheMove {
  const from = join(stateDir, LEGACY_UNIT_SURVEY_CACHE_DIR);
  if (!existsSync(from)) return "absent";
  if (!(store instanceof LocalBlobStore)) {
    log.info("Old unit-survey cache left in place: the blob store is not local, so entries are re-asked once", { from, store: store.kind });
    return "skipped";
  }
  const to = join(store.rootPath(), "cache", "unit-survey");
  if (existsSync(to)) {
    log.warn("Old unit-survey cache not moved: the blob store already has one; delete the old directory by hand", { from, to });
    return "skipped";
  }
  try {
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
    log.info("Moved the unit-survey cache into the blob store", { from, to });
    return "moved";
  } catch (err) {
    log.warn("Could not move the old unit-survey cache; it is left unused", { from, to, err });
    return "skipped";
  }
}
