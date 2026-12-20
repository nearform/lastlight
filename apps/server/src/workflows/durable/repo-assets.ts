/**
 * A durable run's assets from its repo's `.lastlight/` layer (#435 Phase 2).
 *
 * One `AssetResolver` per run over the operator's layers plus the repo layer,
 * and the run's agent context composed from it once. A durable run is executed
 * many times (every park, crash and retry starts a new execution), so the
 * layer is ALWAYS restored from the
 * record on the row, pinned to the tree sha dispatch resolved
 * (`restoreRepoRunConfig`), never re-read from the repo's default branch. The
 * first execution takes the same path, so a run that sat in the queue while
 * the repo changed still runs under the tree it was dispatched with.
 *
 * - **Prompts.** The resolver backs the run's prompt snapshots
 *   (`services.ts`), so the first read of a template the repo overrides
 *   snapshots the REPO's text.
 * - **Agent context.** Composed once per run and stored with the run's blobs
 *   (`runs/<runId>/agent-context.md`), so a later execution reads the text the
 *   first one composed even if the tree has since been evicted. Composed with
 *   `agentContextAdditiveOnly`: a repo file whose basename an operator layer
 *   owns (`soul.md`, `rules.md`, `security.md`) is dropped, and the drop is
 *   recorded on the row as `scratch.repoConfig.assetWarnings`.
 * - **Scripts.** Resolved through the same resolver, which never reads a
 *   script from the repo layer (a script is the workflow's own code), and
 *   snapshotted like prompts (`prompts.ts`).
 * - **Skills.** Resolved per turn from the pinned tree. A tree gone between
 *   executions drops back to the operator's skills, with
 *   `scratch.repoConfig.restoreWarnings` recorded, exactly as a YAML resume.
 *
 * Failure rule, as everywhere in the repo layer: a missing tree or a read
 * failure degrades to the operator's assets with a warning, never a failed run.
 */

import type { AssetLoader, ExecutorConfig, LoggerPort } from "lastlight-workflow-engine";
import type { RepoLayer } from "../../config/repo-config.js";
import { logger } from "../../logging/logger.js";
import type { StateDb } from "../../state/db.js";
import type { BlobStore } from "../../storage/blob-store.js";
import { RunBlobs } from "../../storage/namespaces.js";
import { createAssetResolver, getAssetLayers, getDisabledAssets, makeLayer } from "../loader.js";
import { appliedUnderCurrentPolicy, restoreRepoRunConfig, type RepoConfigRunRecord } from "../repo-run-config.js";

export const AGENT_CONTEXT_SNAPSHOT = "agent-context.md";

/** What one execution of a run reads its assets through. */
export interface RunAssets {
  assets: AssetLoader;
  /**
   * The run's composed agent context (`ExecutorConfig.agentContext`). Undefined
   * when no repo layer applies: the executor then composes the operator's,
   * as for every YAML run without one.
   */
  agentContext?: string;
  /**
   * The repo layer's SANDBOX inputs for every step of the run: its dependency
   * `services` and the operator bounds frozen with them. Read straight off the
   * recorded layer (no network, no asset tree needed), so a repo that declares
   * services but ships no prompt overrides still gets them.
   */
  repoExecutorConfig?: Pick<ExecutorConfig, "services" | "serviceBounds">;
}

export interface RunAssetsDeps {
  runId: string;
  /** The operator's (module-level) asset loader, used when no repo layer applies. */
  globalAssets: AssetLoader;
  /** The run's state store. Absent ⇒ no recorded layer, the operator's assets. */
  store?: Pick<StateDb, "runs">;
  /** For the agent-context snapshot. Absent ⇒ composed per execution. */
  blobs?: BlobStore;
  /** Layer lookup seam (tests). Defaults to the cache, then one conditional refetch. */
  resolveLayer?: (repo: string) => Promise<RepoLayer | undefined>;
  log?: LoggerPort;
}

/** The well-formed repo-config record on a row's context, if any. */
export function recordFromContext(context: unknown): RepoConfigRunRecord | undefined {
  const record = (context as { repoConfig?: unknown } | undefined)?.repoConfig as RepoConfigRunRecord | undefined;
  if (!record || typeof record !== "object") return undefined;
  if (typeof record.repo !== "string" || typeof record.treeSha !== "string") return undefined;
  return { ...record, assets: Array.isArray(record.assets) ? record.assets : [], warnings: record.warnings ?? [] };
}

/**
 * The executor inputs a recorded layer carries for the sandbox. The services
 * and their bounds are stored whole on the record (`repoConfigRunRecord`), so
 * this is a read, never a re-resolve: a run keeps what it was dispatched with,
 * unless the operator has since disabled repo config or dropped `services`
 * from `allowKeys`.
 */
export function repoExecutorConfigFromRecord(
  record: RepoConfigRunRecord,
): Pick<ExecutorConfig, "services" | "serviceBounds"> | undefined {
  // Only while the operator's policy still lets a repo declare services.
  const applied = appliedUnderCurrentPolicy(record.applied ?? {});
  const services = applied.services;
  if (!services || Object.keys(services).length === 0) return undefined;
  return {
    services,
    serviceBounds: applied.serviceBounds ?? { allowedImages: null, maxServices: 0 },
  };
}

/** The assets one execution of `runId` uses. Never throws. */
export async function runAssetsFor(deps: RunAssetsDeps): Promise<RunAssets> {
  const log = deps.log ?? logger("repo-config");
  const fallback: RunAssets = { assets: deps.globalAssets };
  if (!deps.store) return fallback;

  let record: RepoConfigRunRecord | undefined;
  try {
    record = recordFromContext((await deps.store.runs.getRun(deps.runId))?.context);
  } catch (err: unknown) {
    log.warn("Could not read the run's repo-config record", { runId: deps.runId, err });
    return fallback;
  }
  if (!record) return fallback;
  const repoExecutorConfig = repoExecutorConfigFromRecord(record);
  const out = await assetsForRecord(deps, record, log);
  return repoExecutorConfig ? { ...out, repoExecutorConfig } : out;
}

async function assetsForRecord(deps: RunAssetsDeps, record: RepoConfigRunRecord, log: LoggerPort): Promise<RunAssets> {
  const fallback: RunAssets = { assets: deps.globalAssets };
  if (record.assets.length === 0) return fallback;

  const snapshots = deps.blobs ? new RunBlobs(deps.blobs, deps.runId) : undefined;
  const snapshot = await readSnapshot(snapshots, log, deps.runId);

  const { repoConfig, warning, assetsRevoked } = await restoreRepoRunConfig(record, { resolveLayer: deps.resolveLayer });
  // The operator no longer lets the repo ship assets: the agent context
  // composed from them earlier is the repo's too, so it is not reused.
  if (assetsRevoked) return fallback;
  if (warning) await recordScratch(deps, { restoreWarnings: [warning] }, log);
  const root = repoConfig.assetRoot;
  if (!root) return snapshot === undefined ? fallback : { ...fallback, agentContext: snapshot };

  const layer = repoLayerResolver(root, record.repo, log);
  if (!layer) return snapshot === undefined ? fallback : { ...fallback, agentContext: snapshot };
  const { resolver, assets } = layer;
  if (snapshot !== undefined) return { assets, agentContext: snapshot };

  let agentContext: string | undefined;
  try {
    agentContext = resolver.loadAgentContext();
  } catch (err: unknown) {
    log.warn("Could not compose the run's agent context", { repo: record.repo, err });
    return { assets };
  }
  if (snapshots) {
    try {
      await snapshots.put(AGENT_CONTEXT_SNAPSHOT, Buffer.from(agentContext, "utf-8"));
    } catch (err: unknown) {
      log.warn("Could not snapshot the run's agent context", { runId: deps.runId, err });
    }
  }
  if (resolver.warnings.length > 0) {
    for (const w of resolver.warnings) log.warn(w.message, { repo: record.repo });
    await recordScratch(deps, { assetWarnings: [...resolver.warnings] }, log);
  }
  return { assets, agentContext };
}

async function readSnapshot(blobs: RunBlobs | undefined, log: LoggerPort, runId: string): Promise<string | undefined> {
  if (!blobs) return undefined;
  try {
    if (!(await blobs.exists(AGENT_CONTEXT_SNAPSHOT))) return undefined;
    return (await blobs.read(AGENT_CONTEXT_SNAPSHOT)).toString("utf-8");
  } catch (err: unknown) {
    log.warn("Could not read the run's agent-context snapshot", { runId, err });
    return undefined;
  }
}

/**
 * Add to `scratch.repoConfig`. `mergeScratch` replaces the whole `repoConfig`
 * node, and a durable run can write both kinds of warning (asset drops on its
 * first execution, a lost tree on a later one), so the node is read and merged.
 */
async function recordScratch(deps: RunAssetsDeps, patch: Record<string, unknown>, log: LoggerPort): Promise<void> {
  if (!deps.store) return;
  try {
    const run = await deps.store.runs.getRun(deps.runId);
    const existing = (run?.scratch as { repoConfig?: Record<string, unknown> } | undefined)?.repoConfig ?? {};
    await deps.store.runs.mergeScratch(deps.runId, { repoConfig: { ...existing, ...patch } });
  } catch (err: unknown) {
    log.warn("Could not record repo-config warnings", { runId: deps.runId, err });
  }
}

/**
 * The run's asset loader over an unpacked repo layer at `root`: the operator's
 * layers with the repo's on top, a repo agent-context file additive only.
 * Undefined (logged) when the resolver cannot be built; the caller then keeps
 * the operator's assets. Shared with the evals entry (`evals.ts`), which holds
 * a freshly resolved layer rather than a recorded one.
 */
export function repoLayerResolver(
  root: string,
  repo: string,
  log: LoggerPort,
): { resolver: ReturnType<typeof createAssetResolver>; assets: AssetLoader } | undefined {
  let resolver: ReturnType<typeof createAssetResolver>;
  try {
    resolver = createAssetResolver([...getAssetLayers(), makeLayer("repo", root)], getDisabledAssets(), {
      agentContextAdditiveOnly: true,
    });
  } catch (err: unknown) {
    log.warn("Could not build the per-run asset resolver", { repo, err });
    return undefined;
  }
  return {
    resolver,
    assets: {
      loadPromptTemplate: (path) => resolver.loadPromptTemplate(path),
      resolveSkillPaths: (names) => resolver.resolveSkillPaths(names),
      // The resolver never consults the repo layer for a script (operator-owned).
      loadScript: (name) => resolver.loadScript(name),
    },
  };
}
