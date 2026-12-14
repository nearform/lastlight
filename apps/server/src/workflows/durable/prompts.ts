/**
 * Prompt and script snapshots for durable runs (#435, decision 20).
 *
 * A run renders each prompt template from the text it FIRST used, never the
 * text a later release ships: a run parked for days, or a step retried after a
 * redeploy, must not resume under a prompt its recorded steps never saw. The
 * first read of a template in a run copies the current text into the run's own
 * blob namespace; every later read in that run returns the copy.
 *
 * Keyed by the hash of the template's LOGICAL path
 * (`runs/<runId>/prompts/<sha256(path)>`), so a read finds its snapshot
 * without an index. Snapshots are run state: the retention sweep removes them
 * with the run (decision 19).
 *
 * Two concurrent first reads of one template (two lanes of `ctx.parallel`)
 * both see a miss and both write. They write the same text, so the result is
 * the same snapshot either way.
 */

import { createHash } from "node:crypto";
import type { BlobStore } from "../../storage/blob-store.js";
import { RunBlobs } from "../../storage/namespaces.js";

export const PROMPT_SNAPSHOT_DIR = "prompts";
/** Shell scripts a `ctx.bash(name, { script })` step ran (`workflows/scripts/`), the same way. */
export const SCRIPT_SNAPSHOT_DIR = "scripts";

/** The run-relative key of a template's snapshot. */
export function promptSnapshotKey(path: string): string {
  return snapshotKey(PROMPT_SNAPSHOT_DIR, path);
}

/** The run-relative key of a script's snapshot. */
export function scriptSnapshotKey(path: string): string {
  return snapshotKey(SCRIPT_SNAPSHOT_DIR, path);
}

function snapshotKey(dir: string, path: string): string {
  return `${dir}/${createHash("sha256").update(path).digest("hex")}`;
}

export interface PromptSnapshots {
  load(runId: string, path: string): Promise<string>;
}

/** A script snapshot reads exactly as a prompt one. */
export type ScriptSnapshots = PromptSnapshots;

/**
 * `WorkflowServices.prompts` over a BlobStore. `current` is today's text for a
 * logical path (the run's layered asset loader); it is read only on a run's
 * first use of that path.
 */
export function promptSnapshots(store: BlobStore, current: (path: string) => string): PromptSnapshots {
  return assetSnapshots(store, PROMPT_SNAPSHOT_DIR, current);
}

/**
 * `WorkflowServices.scripts` over a BlobStore: a script's bytes, copied into
 * `runs/<runId>/scripts/` on the run's first use, so a parked or retried run
 * runs the script it started with, never one a later release shipped.
 */
export function scriptSnapshots(store: BlobStore, current: (path: string) => string): ScriptSnapshots {
  return assetSnapshots(store, SCRIPT_SNAPSHOT_DIR, current);
}

function assetSnapshots(store: BlobStore, dir: string, current: (path: string) => string): PromptSnapshots {
  return {
    async load(runId, path) {
      const blobs = new RunBlobs(store, runId);
      const key = snapshotKey(dir, path);
      if (await blobs.exists(key)) return (await blobs.read(key)).toString("utf-8");
      const text = current(path);
      await blobs.put(key, Buffer.from(text, "utf-8"));
      return text;
    },
  };
}
