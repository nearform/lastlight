/**
 * Where the harness keeps what it records ABOUT a sandbox workspace — the run
 * marker (which run last provisioned it) and the checkpoint manifests (which
 * checkpoint each checkout reflects, `workflows/durable/checkpoint.ts`).
 *
 * Both used to live inside the workspace (`<workDir>/.lastlight-run`,
 * `<checkout>/.git/lastlight-manifest.json`), which the sandbox mounts
 * read-write, so every read and write of them had to defend against a link,
 * FIFO or forged file left there. They now live in a directory keyed by the
 * same taskId, BESIDE the sandboxes root rather than under it:
 *
 *     <sandboxes>/<taskId>/                  the workspace (mounted)
 *     <sandboxes>-harness/<taskId>/run       the run marker
 *     <sandboxes>-harness/<taskId>/manifests/<sha>.json
 *
 * No backend mounts it: docker mounts only the `sandboxes/<taskId>` subpath of
 * the data volume (or binds exactly that dir), smol shares the workspace dir,
 * gondolin only the checkout, and kubernetes keeps its workspace on a PVC
 * (its init container keeps its own marker there and checkpoints are off). A
 * sibling of the root, not a child, so no taskId can name it and the sweep,
 * which lists the root, never sees it.
 *
 * The files here are harness-owned, so plain `fs` is right for them. The
 * legacy in-workspace copies are read once, through `agent-fs`, then deleted.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { readAgentText, removeAgentPath } from "./agent-fs.js";
import { logger } from "../logging/logger.js";

const log = logger("workspace-state");

/** The legacy marker, at the workspace root. Read once on upgrade, then removed. */
export const LEGACY_RUN_MARKER = ".lastlight-run";
const MARKER_FILE = "run";
const MANIFEST_DIR = "manifests";
/** A runId or a manifest is tiny; anything bigger at a legacy path is not ours. */
const LEGACY_MAX_BYTES = 4096;

/** The harness-state root for the sandboxes root `sandboxBase` (a sibling of it). */
export function workspaceStateRoot(sandboxBase: string): string {
  const base = resolve(sandboxBase);
  return join(dirname(base), `${basename(base)}-harness`);
}

/**
 * The harness-state dir of the workspace `<sandboxBase>/<taskId>`. Throws on a
 * taskId that escapes, as the provisioning helpers do.
 */
export function workspaceStateDir(sandboxBase: string, taskId: string): string {
  const root = workspaceStateRoot(sandboxBase);
  const dir = resolve(root, taskId);
  if (dir === root || !dir.startsWith(`${root}${sep}`)) {
    throw new Error(`Invalid taskId path escape attempt: ${taskId}`);
  }
  return dir;
}

/** Read a small legacy file the agent could have replaced; undefined when absent or refused. */
function readLegacy(root: string, rel: string): string | undefined {
  try {
    return readAgentText(root, rel, { maxBytes: LEGACY_MAX_BYTES });
  } catch {
    // Refused (agent-fs logged it: a link, FIFO, oversize file…) or no root.
    return undefined;
  } finally {
    try {
      removeAgentPath(root, rel);
    } catch {
      /* a symlinked parent: nothing of ours to remove */
    }
  }
}

function writeAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

function readOwn(path: string): string | undefined {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }
}

/**
 * The run that last provisioned the workspace, or null. `workDir` is the
 * workspace a pre-upgrade marker may still sit in: it is read once (no link
 * followed, no FIFO opened, size-capped), moved here, and deleted.
 */
export function readRunMarker(stateDir: string, workDir: string): string | null {
  const own = readOwn(join(stateDir, MARKER_FILE));
  const legacy = readLegacy(workDir, LEGACY_RUN_MARKER);
  if (own !== undefined) return own.trim() || null;
  const runId = legacy?.trim();
  if (!runId) return null;
  writeRunMarker(stateDir, runId);
  return runId;
}

/** Record `runId` as the workspace's owner. Best-effort: a missing marker only means the next reuse refreshes. */
export function writeRunMarker(stateDir: string, runId: string | undefined): void {
  if (!runId) return;
  try {
    writeAtomic(join(stateDir, MARKER_FILE), runId);
  } catch (err) {
    log.warn("Could not write the run marker", { stateDir, err });
  }
}

/**
 * Forget every checkpoint manifest of the workspace: its checkout was just
 * (re)cloned or discarded, so none of them describes what is on disk now.
 */
export function clearCheckoutManifests(stateDir: string): void {
  try {
    rmSync(join(stateDir, MANIFEST_DIR), { recursive: true, force: true });
  } catch (err) {
    log.warn("Could not clear the checkpoint manifests", { stateDir, err });
  }
}

/** The manifest path of the checkout at `checkoutDir`, within the workspace's harness-state dir. */
function manifestPath(stateDir: string, checkoutDir: string): string {
  const key = createHash("sha256").update(resolve(checkoutDir)).digest("hex").slice(0, 32);
  return join(stateDir, MANIFEST_DIR, `${key}.json`);
}

/** The pre-upgrade manifest location, inside the checkout's `.git/`. */
export const LEGACY_MANIFEST_PATH = ".git/lastlight-manifest.json";

/**
 * The raw manifest text for `checkoutDir`, or undefined. A pre-upgrade copy in
 * the checkout's `.git/` is read once through agent-fs, moved here and deleted.
 */
export function readManifestText(stateDir: string, checkoutDir: string): string | undefined {
  const path = manifestPath(stateDir, checkoutDir);
  const own = readOwn(path);
  const legacy = readLegacy(checkoutDir, LEGACY_MANIFEST_PATH);
  if (own !== undefined) return own;
  if (legacy === undefined) return undefined;
  try {
    writeAtomic(path, legacy);
  } catch (err) {
    log.warn("Could not move a legacy checkpoint manifest", { stateDir, err });
  }
  return legacy;
}

export function writeManifestText(stateDir: string, checkoutDir: string, text: string): void {
  writeAtomic(manifestPath(stateDir, checkoutDir), text);
}
