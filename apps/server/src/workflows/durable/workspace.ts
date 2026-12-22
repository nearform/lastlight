/**
 * A durable run's workspace, kept rebuildable (#435, decision 17).
 *
 * - **Before a step uses the workspace** (`afterProvision`, which the
 *   orchestrator calls once the sandbox is provisioned and before the turn):
 *   if the checkout's manifest is not this run's latest checkpoint, the
 *   workspace was lost, reaped or reused, and it is rebuilt from that
 *   checkpoint. The executor's own pre-clone has already produced a fresh
 *   checkout of the run's branch; the checkpoint is applied on top of it. A
 *   run with no checkpoint yet just stamps the manifest with its base commit.
 * - **At a checkpoint** (the end of each `sandboxSession`, and every park
 *   point: `parkCheckpoints` runs one before a `waitForSignal` or `sleep`
 *   when a step has used the workspace since the last one, so a replayed park
 *   never checkpoints again): snapshot the checkout, store it, then move the run's
 *   `checkpoints/LATEST` pointer, last, so a crash mid-save leaves the old
 *   checkpoint current.
 *
 * - **Never under a live sandbox.** Each provision of this run HOLDS its
 *   checkout until that sandbox is disposed (`acquire`, wired per turn and per
 *   session in `services.ts`). A checkpoint of a held checkout is deferred
 *   (the run stays dirty) and a restore into one fails the step, so host git
 *   never runs on a tree a sandbox process of this run could still write. A
 *   session's closing checkpoint is taken after its sandbox is disposed.
 *
 * A failed restore fails the step loudly (a run must never continue on a
 * workspace it cannot vouch for). A failed checkpoint is logged: the run goes
 * on, and only a later loss of the workspace would cost it.
 *
 * Host-readable backends only. On `kubernetes` the checkout is in a pod and
 * this is a no-op, logged once per run. The manifest lives in the workspace's
 * harness-only state dir (`ProvisionResult.hostStateDir`, never mounted into
 * a sandbox); a provision without one is not checkpointed.
 */

import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { StepMiddleware } from "lastlight-workflow-engine/durable";
import type { BlobStore } from "../../storage/blob-store.js";
import { RunBlobs } from "../../storage/namespaces.js";
import {
  CheckpointError,
  loadCheckpoint,
  readManifest,
  restoreCheckpoint,
  saveCheckpoint,
  takeCheckpoint,
  workspaceIsCurrent,
  writeManifest,
} from "./checkpoint.js";
import { hostGit } from "../../sandbox/host-git.js";

const LATEST = "checkpoints/LATEST";

export interface ProvisionedWorkspace {
  hostAgentCwd: string;
  hostStateDir?: string;
  backend: string;
}

export interface RunWorkspace {
  afterProvision(workspace: ProvisionedWorkspace): Promise<void>;
  /**
   * {@link afterProvision}, then HOLD the checkout until the returned release
   * is called: while any sandbox of this run that can write the checkout is
   * live (from its provision until it is disposed), the checkout is never
   * checkpointed (the checkpoint is deferred: the run stays `dirty`) and never
   * restored into (a restore fails the step). So host git never runs on a
   * checkout a sandbox process of this run could still be writing.
   */
  acquire(workspace: ProvisionedWorkspace): Promise<() => void>;
  /** Snapshot the run's checkout (the last one provisioned, unless `dir` is given). Returns the id, or null. */
  checkpoint(dir?: string): Promise<string | null>;
  /** The run's latest checkpoint id, or null. */
  latest(): Promise<string | null>;
  /** A step used the workspace since the last checkpoint (this execution). */
  dirty(): boolean;
}

export function runWorkspace(o: { store: BlobStore; runId: string; log: LoggerPort }): RunWorkspace {
  const blobs = new RunBlobs(o.store, o.runId);
  let lastDir: string | undefined;
  // The harness-only state dir of each checkout this execution provisioned.
  const stateDirs = new Map<string, string>();
  let warnedBackend = false;
  let dirty = false;
  // Live sandboxes of this run on each checkout (see `acquire`).
  const holds = new Map<string, number>();
  const held = (dir: string): boolean => (holds.get(dir) ?? 0) > 0;
  const hold = (dir: string): (() => void) => {
    holds.set(dir, (holds.get(dir) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (holds.get(dir) ?? 1) - 1;
      if (n > 0) holds.set(dir, n);
      else holds.delete(dir);
    };
  };
  // Two parallel lanes on one checkout must not restore into it at once.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };

  const latest = async (): Promise<string | null> =>
    (await blobs.exists(LATEST)) ? (await blobs.read(LATEST)).toString("utf-8").trim() || null : null;

  // A real directory (not a link an agent swapped in for the checkout) holding a `.git`.
  const isCheckout = (dir: string): boolean => {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      lstatSync(join(dir, ".git"));
      return true;
    } catch {
      return false;
    }
  };

  return {
    latest,
    dirty: () => dirty,

    afterProvision: (w) => serial(() => provision(w)),

    // The hold is taken inside the same serialized body, so no other lane's
    // restore or checkpoint can run between this provision's check and its hold.
    acquire: (w) =>
      serial(async () => {
        await provision(w);
        return hold(w.hostAgentCwd);
      }),

    checkpoint: (dir?: string) => serial(async () => {
      dir ??= lastDir;
      if (!dir || !isCheckout(dir)) return null;
      if (held(dir)) {
        // A sandbox of this run is still live on the checkout: its processes
        // could rewrite `.git` under host git. The run stays dirty, so the
        // next checkpoint (the session's close, the next park) takes it.
        o.log.warn("deferring a workspace checkpoint: a sandbox of this run is still live on the checkout", { runId: o.runId, dir });
        return null;
      }
      const stateDir = stateDirs.get(dir);
      const m = stateDir ? readManifest(dir, stateDir) : null;
      if (!m || m.runId !== o.runId) {
        o.log.warn("not checkpointing a workspace this run did not provision", { runId: o.runId, dir });
        return null;
      }
      const id = randomUUID();
      try {
        await saveCheckpoint(o.store, o.runId, await takeCheckpoint(dir, { id, baseCommit: m.baseCommit }));
        await blobs.put(LATEST, Buffer.from(id));
        writeManifest(dir, stateDir!, { ...m, checkpoint: id });
        dirty = false;
        return id;
      } catch (err) {
        o.log.warn("workspace checkpoint failed; a lost workspace could not be rebuilt past the previous one", {
          runId: o.runId,
          dir,
          err,
        });
        return null;
      }
    }),
  };

  async function provision({ hostAgentCwd: dir, hostStateDir: stateDir, backend }: ProvisionedWorkspace): Promise<void> {
    if (backend === "kubernetes") {
      if (!warnedBackend) o.log.info("workspace checkpoints are off on kubernetes (no host checkout)", { runId: o.runId });
      warnedBackend = true;
      return;
    }
    if (!stateDir) {
      if (!warnedBackend) o.log.info("workspace checkpoints are off: no harness state dir for this backend", { runId: o.runId, backend });
      warnedBackend = true;
      return;
    }
    // A step with no pre-cloned repo has nothing to keep.
    if (!isCheckout(dir)) return;
    lastDir = dir;
    stateDirs.set(dir, stateDir);
    dirty = true;
    const cp = await latest();
    if (workspaceIsCurrent(dir, stateDir, o.runId, cp)) return;
    if (held(dir)) {
      // Another lane's sandbox is live on this checkout: restoring under it
      // would run host git on a tree its processes can write.
      throw new CheckpointError(`refusing to rebuild ${dir} while another sandbox of run ${o.runId} is live on it`);
    }
    if (cp) {
      o.log.info("rebuilding the workspace from its checkpoint", { runId: o.runId, checkpoint: cp, dir });
      await restoreCheckpoint(dir, stateDir, o.runId, await loadCheckpoint(o.store, o.runId, cp));
      return;
    }
    // First provision of this run (or another run's leftover checkout, which
    // the pre-clone has already reset): the base is what was cloned.
    const head = hostGit(dir, ["rev-parse", "HEAD"]).trim();
    writeManifest(dir, stateDir, { runId: o.runId, baseCommit: head, checkpoint: null });
  }
}


/**
 * Checkpoint at every park point (decision 17): before the run parks on a
 * signal or a sleep, and at the start of a gate step (which is what moves the
 * row to `paused` / `queued`), snapshot the workspace if a step used it since
 * the last checkpoint. A park is where a run may sit for days and its workspace get
 * reaped. Only `dirty` work is saved, and replay never provisions, so a
 * re-executed park that was already passed does not checkpoint again.
 */
export function parkCheckpoints(ws: RunWorkspace): StepMiddleware {
  const before = async () => {
    if (ws.dirty()) await ws.checkpoint();
  };
  return (next) => ({
    // A gate's steps (the approval request, the admit check) run BEFORE its
    // park and are what flip the row (`paused` / `queued`): checkpoint at the
    // start of their body, so a run is never seen parked ahead of its
    // checkpoint. Inside the body = first execution only.
    run: (name, fn, opts) =>
      opts.kind === "gate"
        ? next.run(
            name,
            async (env) => {
              await before();
              return fn(env);
            },
            opts,
          )
        : next.run(name, fn, opts),
    waitForSignal: async (name, signal, timeout) => {
      await before();
      return next.waitForSignal(name, signal, timeout);
    },
    sleep: async (name, duration) => {
      await before();
      return next.sleep(name, duration);
    },
  });
}
