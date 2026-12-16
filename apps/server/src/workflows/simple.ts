import { randomUUID } from "crypto";
import { existsSync } from "fs";
import { isBotOwnedBranch } from "agentic-pi/dist/bot-branches.js";
import type { ExecutorConfig } from "../engine/github/profiles.js";
import { isOwnedRun, type StateDb, type WorkflowRun, type TriggerActorType } from "../state/db.js";
import type { DisabledConfig, NotificationsConfig } from "lastlight-shared/config-types";
import {
  defaultDependenciesConfig,
  defaultFixConfig,
  defaultReviewConfig,
  effectiveGate,
  getAutonomyConfig,
  getBotName,
  getGateConfig,
  getRuntimeConfig,
  getSandboxTimeouts,
  withReviewDurations,
  type AutonomyStageConfig,
  type DependenciesConfig,
  type FixConfig,
  type GateConfig,
  type ModelConfig,
  type RepoConfigPolicy,
  type ReviewConfig,
  type VariantConfig,
} from "../config/config.js";
import type { ConfigSource } from "../config/config-resolve.js";
import type { GitHubClient } from "../engine/github/github.js";
import {
  fetchRepoLayer,
  getCachedRepoLayer,
  repoConfigBaseFromRuntime,
  repoConfigPolicy,
  resolveRepoConfig,
  type RepoConfigBase,
  type RepoConfigSources,
  type RepoConfigWarning,
  type RepoLayer,
} from "../config/repo-config.js";
import { reapSandboxWorkspace } from "../sandbox/reap.js";
import { artifactStore } from "../sandbox/artifact-store.js";
import { getWorkflow } from "./loader.js";
import {
  phaseSkipIfExpressions,
  type AgentWorkflowDefinition,
} from "lastlight-workflow-engine";
import {
  runWorkflow,
  type ApprovalGateConfig,
  type RunnerCallbacks,
  type WorkflowResult,
} from "./runner.js";
import { PhaseRef } from "./phase-ref.js";
import { K8S_SANITY_FUSE } from "./admission.js";
import { claimRun, isRunLive, markRunLive, waitForRunToStop } from "./live-runs.js";
import type { TemplateContext } from "./templates.js";
import { slugify } from "./templates.js";
import { wrapUntrusted } from "../engine/screen/screen.js";
import { buildProgressModel, runDashboardUrl } from "../notify/model.js";
import { buildAssetIssueKey, noIssueStem, shortRunId } from "../state/build-assets.js";
import { githubTarget, targetKey, type RunTarget } from "./run-target.js";
import {
  isPerTargetWorkspace,
  prepopulatesSynthBranch,
  isPrFixShaped,
} from "./target-policy.js";
import { logger } from "../logging/logger.js";
import type { StoredNotice } from "../notify/stored-notice.js";
import { isNotesDir } from "../engine/claude-code/publish-notes.js";

const repoConfigLog = logger("repo-config");
const simpleLog = logger("simple");
const reapLog = logger("reap");
const workflowLog = logger("workflow");

// ---------------------------------------------------------------------------
// Per-repository config layer (issue #180)
// ---------------------------------------------------------------------------

/**
 * A managed repo's `.lastlight/` layer, already merged onto the boot config and
 * frozen for the duration of ONE run.
 *
 * Resolved once at the dispatch choke point (`resolveRepoRunConfig`, driven from
 * `dispatchWorkflow` in src/server.ts) and then carried explicitly through the
 * run — never installed into a module global. Up to `concurrency.maxWorkflows`
 * runs plus a cron fan-out across every managed repo are in flight at once, so a
 * global would race and hand repo B's model override to repo A's run.
 *
 * `models` / `variants` / `approval` are the EFFECTIVE maps (base ⊕ repo), not
 * the repo's deltas, so every consumer can use them as a drop-in replacement for
 * the boot config's maps. The deltas are recoverable from {@link sources}.
 */
export interface RunRepoConfig {
  /** `owner/repo` the layer was read from. */
  repo: string;
  /** The ref the layer was read from — always the repo's default branch. */
  defaultBranch: string;
  /** Git tree SHA of `.lastlight/` — the content identity of these values. */
  treeSha: string;
  /** ISO timestamp of the last successful download of the layer. */
  fetchedAt: string;
  /**
   * Absolute host path of the unpacked layer, when the repo contributed assets
   * AND the operator allows them. Undefined otherwise — the run then keeps the
   * module-level (built-in + overlay) asset resolver untouched.
   */
  assetRoot?: string;
  /** Asset paths the repo contributed, relative to {@link assetRoot}. */
  assets: string[];
  /** Effective per-task model map. */
  models: ModelConfig;
  /** Effective per-task reasoning-effort map. */
  variants: VariantConfig;
  /**
   * Effective approval gates for every run: the operator's map with the repo's
   * `approval:` leaves over it, `true` or `false` (a repo may clear a gate).
   */
  approval: Record<string, boolean>;
  /**
   * The repo's own `autonomy.gates` — applied to its AUTONOMOUS runs only, last,
   * over the operator's stage gates (see {@link composeRunApproval}). Optional so
   * a row persisted before the key existed restores as "no repo autonomy gates".
   */
  autonomyGates?: Record<string, boolean>;
  /** Effective disables. `workflows` is enforced at dispatch (see below). */
  disabled: DisabledConfig;
  /** RAW dependency-service declarations, keyed by name (`docs/plans/sandbox-services`). */
  services: Record<string, unknown>;
  /** The operator bounds in force when this run was dispatched. */
  serviceBounds: { allowedImages: string[] | null; maxServices: number };
  /**
   * Effective fix/dependency/review policy (issues #251, #252). Clamped at
   * resolve time so these are never looser than the operator's own values —
   * a consumer can read them directly without re-checking the bounds.
   */
  fix: FixConfig;
  dependencies: DependenciesConfig;
  review: ReviewConfig;
  /**
   * The run's EFFECTIVE gate budget (issue #385): the repo's `gate.timeoutSeconds`
   * clamped to the operator's `gate.maxTimeoutSeconds`, the operator-only
   * ceilings as-is. See `effectiveGate`.
   */
  gate: GateConfig;
  /**
   * Where this repo's outbound notifications go. Routing, not policy, so it is
   * NOT clamped — read `sources.notifications["slack.channel"]` to tell a repo's
   * deliberate answer (including an explicit `null`, "send me nothing") from the
   * operator's default. See `resolveRepoChannel`.
   */
  notifications: NotificationsConfig;
  /** Per-leaf provenance — which layer won each key (`default`/`overlay`/`env`/`repo`). */
  sources: RepoConfigSources;
  /** Everything the layer dropped, fetching + validating. Never thrown. */
  warnings: RepoConfigWarning[];
}

/** Options for {@link resolveRepoRunConfig}. */
export interface RepoRunConfigOptions {
  /**
   * GitHub client to fetch through. `null` means chat-only mode (no App, no
   * PAT) — there is nothing to fetch through, so the layer is skipped entirely.
   * Omitted means "let `fetchRepoLayer` resolve the harness client itself".
   */
  client?: GitHubClient | null;
  /** Operator bounds. Defaults to the boot config's `repoConfig` block. */
  policy?: RepoConfigPolicy;
  /** Config the layer merges onto. Defaults to the boot runtime config. */
  base?: RepoConfigBase;
  /** Cache root override, forwarded to `fetchRepoLayer` (tests). */
  cacheRoot?: string;
}

/** Result of {@link resolveRepoRunConfig}. */
export interface RepoRunConfigResult {
  /** Present only when a repo layer actually applies to this dispatch. */
  repoConfig?: RunRepoConfig;
  /**
   * Set when the repo's own `disabled.workflows` refuses this workflow. The
   * caller must abandon the dispatch — no `workflow_runs` row, no agent call.
   */
  refusal?: string;
}

/**
 * The single repo a dispatch context names, or `undefined` for none/many.
 *
 * A repo layer is per-REPO, so it is only meaningful when the run acts on
 * exactly one: a repo-less Slack explore has nothing to read, and a multi-repo
 * context (a cron fan-out envelope that hasn't been split yet) would have to
 * pick a winner — silently applying one repo's model override to a run that
 * touches another is worse than applying none.
 */
export function soleRepoInContext(context: { repo?: unknown; repos?: unknown }): string | undefined {
  const refs = new Set<string>();
  if (typeof context.repo === "string" && context.repo) refs.add(context.repo);
  if (Array.isArray(context.repos)) {
    for (const r of context.repos) if (typeof r === "string" && r) refs.add(r);
  }
  return refs.size === 1 ? [...refs][0] : undefined;
}

/**
 * Resolve a dispatch's per-repository config layer (issue #180).
 *
 * Called from the `dispatchWorkflow` choke point in `src/server.ts`, right beside
 * the unmanaged-repo guard, so every trigger path — webhook, router, cron, the
 * direct `/api/run` + `/api/build` triggers, approval resume — gets the same
 * answer from one place.
 *
 * **Never throws and never fails a run.** Every degenerate case (feature off, no
 * repo, several repos, chat-only mode, a GitHub outage, a malformed
 * `lastlight.yml`) returns "no layer applies" or a layer with warnings attached,
 * and the run proceeds on the un-overridden operator config. The one refusal it
 * CAN return is the repo's own `disabled.workflows` — the repo opting itself out
 * of a workflow, which is a deliberate answer rather than a failure.
 */
export async function resolveRepoRunConfig(
  workflowName: string,
  context: { repo?: unknown; repos?: unknown },
  options: RepoRunConfigOptions = {},
): Promise<RepoRunConfigResult> {
  const policy = options.policy ?? repoConfigPolicy();
  if (!policy.enabled) return {};
  // Chat-only mode: no App and no PAT, so there is no client to read the
  // default branch through. Skip rather than serve a possibly-stale disk cache.
  if (options.client === null) return {};

  const repo = soleRepoInContext(context);
  if (!repo) return {};

  const runtime = getRuntimeConfig();
  const base = options.base ?? (runtime ? repoConfigBaseFromRuntime(runtime) : undefined);
  // No boot config (unit tests, pre-boot paths) means no base to merge onto.
  if (!base) return {};

  let layer;
  try {
    layer = await fetchRepoLayer(repo, {
      client: options.client ?? undefined,
      policy,
      cacheRoot: options.cacheRoot,
    });
  } catch (err: unknown) {
    // `fetchRepoLayer` is documented never to reject; this is the belt to its
    // braces. A repo config problem must never be the thing that fails a run.
    repoConfigLog.warn("Layer resolution failed — running with the operator config", { repo, err });
    return {};
  }
  if (!layer) return {};

  const resolved = resolveRepoConfig(base, policy, layer);
  for (const warning of resolved.warnings) {
    repoConfigLog.warn(warning.message, { repo });
  }

  // The repo opting ITSELF out of a workflow. Enforced here, next to the
  // unmanaged-repo guard, so every dispatch path honours it — including the
  // direct CLI/API triggers that bypass the connector/router ingress filters.
  if (resolved.merged.disabled.workflows.includes(workflowName)) {
    return {
      refusal:
        `${repo} disables the "${workflowName}" workflow in .lastlight/lastlight.yml ` +
        `(disabled.workflows, read from ${layer.defaultBranch}@${layer.treeSha.slice(0, 7)})`,
    };
  }

  const hasAssets = policy.allowAssets && layer.assets.length > 0;
  return {
    repoConfig: {
      repo,
      defaultBranch: layer.defaultBranch,
      treeSha: layer.treeSha,
      fetchedAt: layer.fetchedAt,
      assetRoot: hasAssets ? layer.root : undefined,
      assets: hasAssets ? [...layer.assets] : [],
      // The merge only ever ADDS keys on top of the boot config, so the
      // `default` entry `ModelConfig` requires is still there — the resolver
      // just types its output as a plain string map.
      models: resolved.merged.models as ModelConfig,
      variants: resolved.merged.variants,
      approval: resolved.merged.approval,
      autonomyGates: resolved.merged.autonomy.gates,
      disabled: resolved.merged.disabled,
      fix: resolved.merged.fix,
      dependencies: resolved.merged.dependencies,
      // The merge yields a duration-free review POLICY; every review duration is
      // operator-only, so the operator's block is their only source.
      review: withReviewDurations(resolved.merged.review, operatorReview()),
      gate: effectiveGate(resolved.merged.gate),
      notifications: resolved.merged.notifications,
      services: resolved.merged.services,
      // The operator's bounds travel WITH the declaration, not read live at use time:
      // a run must be admitted against the bounds in force when it was dispatched, or a
      // config edit mid-run would retarget it — the same reason `resume` reuses the
      // persisted repoConfig rather than re-resolving.
      serviceBounds: { allowedImages: policy.allowedImages, maxServices: policy.maxServices },
      sources: resolved.sources,
      warnings: resolved.warnings,
    },
  };
}

/**
 * The JSON projection of a {@link RunRepoConfig} persisted on
 * `workflow_runs.context.repoConfig`, so a specific run stays explainable long
 * after the TTL cache has moved on.
 *
 * `applied` holds ONLY the leaves the repo actually won (provenance `repo`) —
 * the effective full maps are already on `context.models` / `context.variants`,
 * and a diff of the two is exactly what the dashboard wants to render.
 */
export interface RepoConfigRunRecord {
  repo: string;
  defaultBranch: string;
  treeSha: string;
  fetchedAt: string;
  applied: {
    models?: Record<string, string>;
    variants?: Record<string, string>;
    approval?: Record<string, boolean>;
    /** The repo's `autonomy.gates` (always the repo's own — there is no operator base). */
    autonomyGates?: Record<string, boolean>;
    disabled?: Partial<Record<keyof DisabledConfig, string[]>>;
    /**
     * The clamped leaves the repo won in `fix:` / `dependencies:` / `review:`.
     * Loosely typed on purpose: this is a persisted JSON projection, and the
     * restore path re-applies it over whatever the operator's block says today.
     */
    fix?: Record<string, unknown>;
    dependencies?: Record<string, unknown>;
    review?: Record<string, unknown>;
    /** The `gate:` leaves the repo won (only ever `timeoutSeconds`, already clamped). */
    gate?: Record<string, unknown>;
    /**
     * Notification routing the repo won, keyed by the same DOTTED leaf
     * `RepoConfigSources` uses (`"slack.channel"`) — this is the one block that
     * nests, and flattening it here keeps the record a flat projection like
     * every other entry. A `null` value is meaningful and preserved: it is the
     * repo saying "send me nothing", which must survive a resume.
     */
    notifications?: Record<string, unknown>;
    /**
     * The dependency services this run was dispatched with, plus the operator bounds in
     * force at that moment. Stored WHOLE rather than diffed against a base like every
     * entry above, because there is no operator-side `services:` to diff against — an
     * operator bounds services via `allowedImages`, never by declaring any. So
     * everything here is by definition what the repo won.
     *
     * Persisting the BOUNDS alongside is what makes a resume sound: re-reading them live
     * would let an operator's edit, made while the run was paused, admit or reject
     * services mid-flight.
     */
    services?: Record<string, unknown>;
    serviceBounds?: { allowedImages: string[] | null; maxServices: number };
  };
  assets: string[];
  warnings: RepoConfigWarning[];
}

/** Project a {@link RunRepoConfig} into its persisted form. */
export function repoConfigRunRecord(cfg: RunRepoConfig): RepoConfigRunRecord {
  const wonBy = <T>(
    values: Record<string, T | undefined>,
    sources: Record<string, ConfigSource>,
  ): Record<string, T> | undefined => {
    const out: Record<string, T> = {};
    for (const [key, value] of Object.entries(values)) {
      if (sources[key] === "repo" && value !== undefined) out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  const disabled: Partial<Record<keyof DisabledConfig, string[]>> = {};
  for (const key of Object.keys(cfg.disabled) as Array<keyof DisabledConfig>) {
    if (cfg.sources.disabled[key] === "repo") disabled[key] = cfg.disabled[key];
  }

  return {
    repo: cfg.repo,
    defaultBranch: cfg.defaultBranch,
    treeSha: cfg.treeSha,
    fetchedAt: cfg.fetchedAt,
    applied: {
      models: wonBy(cfg.models, cfg.sources.models),
      variants: wonBy(cfg.variants, cfg.sources.variants),
      approval: wonBy(cfg.approval, cfg.sources.approval),
      autonomyGates: Object.keys(cfg.autonomyGates ?? {}).length > 0 ? cfg.autonomyGates : undefined,
      disabled: Object.keys(disabled).length > 0 ? disabled : undefined,
      fix: wonBy(cfg.fix as unknown as Record<string, unknown>, cfg.sources.fix),
      dependencies: wonBy(cfg.dependencies as unknown as Record<string, unknown>, cfg.sources.dependencies),
      review: wonBy(cfg.review as unknown as Record<string, unknown>, cfg.sources.review),
      gate: wonBy((cfg.gate ?? {}) as unknown as Record<string, unknown>, cfg.sources.gate ?? {}),
      notifications: wonBy({ "slack.channel": cfg.notifications.slack.channel }, cfg.sources.notifications),
      services: Object.keys(cfg.services ?? {}).length > 0 ? cfg.services : undefined,
      serviceBounds: Object.keys(cfg.services ?? {}).length > 0 ? cfg.serviceBounds : undefined,
    },
    assets: cfg.assets,
    warnings: cfg.warnings,
  };
}

/** Result of {@link restoreRepoRunConfig}. */
export interface RestoredRepoConfig {
  /** The layer as the original dispatch resolved it, minus anything unrecoverable. */
  repoConfig: RunRepoConfig;
  /**
   * Set when the repo's ASSET layer could not be restored (see
   * {@link restoreRepoRunConfig}). The run still proceeds — on the operator's
   * prompts/skills/agent-context — and the caller is expected to record this
   * where the run is explained.
   */
  warning?: RepoConfigWarning;
}

/** Options for {@link restoreRepoRunConfig}. */
export interface RestoreRepoRunConfigOptions {
  /** Effective maps to re-apply the repo's leaves onto. Normally the run's own
   *  persisted `context.models` / `context.variants`; the operator's boot maps
   *  for a row written before those were stored. */
  models?: ModelConfig;
  variants?: VariantConfig;
  approval?: Record<string, boolean>;
  disabled?: DisabledConfig;
  /**
   * Operator policy blocks to re-apply the repo's clamped leaves onto. Default:
   * the boot config's own blocks (the shipped defaults when config isn't
   * loaded), which is what every production caller wants — unlike models and
   * variants, these are not persisted on the run row in effective form.
   */
  fix?: FixConfig;
  dependencies?: DependenciesConfig;
  review?: ReviewConfig;
  gate?: GateConfig;
  /** Layer lookup seam (tests). Defaults to the cache, then one conditional refetch. */
  resolveLayer?: (repo: string) => Promise<RepoLayer | undefined>;
}

const EMPTY_DISABLED: DisabledConfig = {
  workflows: [],
  crons: [],
  prompts: [],
  skills: [],
  agentContext: [],
};

/**
 * The operator's `fix:` / `dependencies:` / `review:` blocks from boot config,
 * or the shipped defaults when config isn't loaded (unit tests, pre-boot paths).
 * Mirrors `repoConfigPolicy()`'s "never throw, always answer" contract.
 */
function operatorFix(): FixConfig {
  return getRuntimeConfig()?.fix ?? defaultFixConfig();
}
function operatorDependencies(): DependenciesConfig {
  return getRuntimeConfig()?.dependencies ?? defaultDependenciesConfig();
}
function operatorReview(): ReviewConfig {
  return getRuntimeConfig()?.review ?? defaultReviewConfig();
}
function operatorGate(): GateConfig {
  return getGateConfig();
}

/**
 * The unpacked `.lastlight/` tree for `repo` **at the exact tree sha a run
 * recorded**, or undefined.
 *
 * Content identity is the whole point: a repo's default branch moves, and the
 * layer cache is a TTL/eviction cache, so "the layer for this repo" today is not
 * necessarily the layer the run started under. Only an exact `treeSha` match
 * (with the unpacked files still on disk) is accepted; anything else is a
 * different config and the caller degrades rather than silently swapping it in.
 * The refetch is the cheap conditional one — a 304 just re-hydrates from disk.
 */
async function repoLayerForTree(
  repo: string,
  treeSha: string,
  resolveLayer?: (repo: string) => Promise<RepoLayer | undefined>,
): Promise<RepoLayer | undefined> {
  const usable = (layer?: RepoLayer): RepoLayer | undefined =>
    layer && layer.treeSha === treeSha && existsSync(layer.root) ? layer : undefined;
  try {
    if (resolveLayer) return usable(await resolveLayer(repo));
    return usable(getCachedRepoLayer(repo)) ?? usable(await fetchRepoLayer(repo));
  } catch (err: unknown) {
    // `fetchRepoLayer` is documented never to reject; belt to its braces. A
    // resume must never die because a repo's config couldn't be re-read.
    repoConfigLog.warn("Could not restore the cached layer", { repo, err });
    return undefined;
  }
}

/**
 * Rebuild a {@link RunRepoConfig} from the {@link RepoConfigRunRecord} persisted
 * on a run row — the inverse of {@link repoConfigRunRecord}, used when
 * *continuing* a run rather than starting one (`resume.ts`).
 *
 * Why restore instead of re-resolving: a resume (boot orphan recovery, the
 * dashboard's Retry, an admission promotion) is a continuation of a run that
 * already executed phases under a specific config. Re-reading `.lastlight/` from
 * the repo's default branch would let an edit made while the run was
 * paused/queued/dead retarget it mid-flight — half the phases on one model, half
 * on another. The record holds everything needed for a faithful continuation and
 * needs no network.
 *
 * Two things are NOT in the record, by design:
 *  - **The unpacked asset root.** It's a cache path with its own lifetime, so it
 *    is recovered by content identity ({@link repoLayerForTree}) and dropped —
 *    with a warning — when the tree the run used is gone. Prompts/skills/agent
 *    context then come from the operator's layers: a degraded run, never a
 *    crashed one, and never a *different* repo config.
 *  - **Per-leaf provenance for the leaves the repo did NOT win.** `applied` only
 *    records the repo's own leaves, so the restored `sources` marks those `repo`
 *    and everything else `default`. Nothing on the resume path reads `sources`
 *    (it exists to build a record, which a resume never re-derives), so the
 *    approximation stays inside this type.
 */
export async function restoreRepoRunConfig(
  record: RepoConfigRunRecord,
  options: RestoreRepoRunConfigOptions = {},
): Promise<RestoredRepoConfig> {
  const applied = record.applied ?? {};
  // Re-applying the repo's leaves is idempotent when `options.models` is the
  // run's own persisted EFFECTIVE map (it already contains them); it matters for
  // an older row that only has the operator's maps to offer.
  const models = { ...(options.models ?? {}), ...(applied.models ?? {}) } as ModelConfig;
  const variants: VariantConfig = { ...(options.variants ?? {}), ...(applied.variants ?? {}) };
  // The repo's gate leaves (`true` or `false` — a repo may clear a gate) over
  // the operator's CURRENT map reproduces the original effective map for every
  // gate the repo set, and a gate the operator has since changed that the repo
  // did NOT set follows the operator, exactly as at dispatch.
  const approval = { ...(options.approval ?? {}), ...(applied.approval ?? {}) };
  const autonomyGates = { ...(applied.autonomyGates ?? {}) };
  const disabled: DisabledConfig = {
    ...EMPTY_DISABLED,
    ...(options.disabled ?? {}),
    ...(applied.disabled ?? {}),
  };
  // Same reasoning as `approval` above: the repo's leaves are already CLAMPED
  // (only ever more conservative), so re-applying them over the operator's
  // current block reproduces the original effective policy — and a budget the
  // operator has since tightened still binds the resumed run.
  const fix: FixConfig = { ...(options.fix ?? operatorFix()), ...(applied.fix ?? {}) };
  const dependencies: DependenciesConfig = {
    ...(options.dependencies ?? operatorDependencies()),
    ...(applied.dependencies ?? {}),
  };
  const review: ReviewConfig = { ...(options.review ?? operatorReview()), ...(applied.review ?? {}) };
  // Re-clamped against the operator's CURRENT ceiling, so a ceiling lowered
  // while the run was paused still binds it — the same rule `fix` follows.
  const gate: GateConfig = effectiveGate(
    applied.gate as Partial<GateConfig> | undefined,
    options.gate ?? operatorGate(),
  );
  // Routing, not policy, so there is nothing to re-clamp — the repo's channel
  // (including an explicit null) is simply restored. `in`, not truthiness: a
  // null the repo chose is a different answer from a key it never set.
  const restoredChannel =
    applied.notifications && "slack.channel" in applied.notifications
      ? (applied.notifications["slack.channel"] as string | null)
      : null;
  const notifications: NotificationsConfig = { slack: { channel: restoredChannel } };

  const sourcesOf = (values: Record<string, unknown>, won?: Record<string, unknown>): Record<string, ConfigSource> => {
    const out: Record<string, ConfigSource> = {};
    for (const key of Object.keys(values)) out[key] = won && key in won ? "repo" : "default";
    return out;
  };
  const disabledSources = Object.fromEntries(
    (Object.keys(EMPTY_DISABLED) as Array<keyof DisabledConfig>).map((key) => [
      key,
      applied.disabled && key in applied.disabled ? "repo" : "default",
    ]),
  ) as Record<keyof DisabledConfig, ConfigSource>;

  let assetRoot: string | undefined;
  let warning: RepoConfigWarning | undefined;
  if (record.assets.length > 0) {
    const layer = await repoLayerForTree(record.repo, record.treeSha, options.resolveLayer);
    assetRoot = layer?.root;
    if (!assetRoot) {
      warning = {
        code: "fetch-failed",
        repo: record.repo,
        path: ".lastlight",
        message:
          `The .lastlight/ assets this run started with (tree ${record.treeSha.slice(0, 7)}) are no longer ` +
          `available — the default branch has moved on, or the cache was evicted. The rest of the run used ` +
          `the operator's prompts, skills and agent context.`,
      };
      repoConfigLog.warn(warning.message, { repo: record.repo });
    }
  }

  return {
    repoConfig: {
      repo: record.repo,
      defaultBranch: record.defaultBranch,
      treeSha: record.treeSha,
      fetchedAt: record.fetchedAt,
      assetRoot,
      // The paths the repo contributed stay on the record even when the tree is
      // gone — they describe what the run USED, which is the question anyone
      // reading a resumed run's provenance is asking.
      assets: record.assets,
      models,
      variants,
      approval,
      autonomyGates,
      disabled,
      fix,
      dependencies,
      review,
      gate,
      notifications,
      // Restored from the record, NOT re-resolved: the run keeps the services and the
      // bounds it was dispatched with, so a config edit made while it was paused cannot
      // retarget it mid-flight.
      services: applied.services ?? {},
      serviceBounds: applied.serviceBounds ?? { allowedImages: null, maxServices: 0 },
      sources: {
        models: sourcesOf(models, applied.models),
        variants: sourcesOf(variants, applied.variants),
        disabled: disabledSources,
        approval: sourcesOf(approval, applied.approval),
        autonomy: Object.fromEntries(Object.keys(autonomyGates).map((gate) => [`gates.${gate}`, "repo" as const])),
        fix: sourcesOf(fix as unknown as Record<string, unknown>, applied.fix),
        dependencies: sourcesOf(dependencies as unknown as Record<string, unknown>, applied.dependencies),
        review: sourcesOf(review as unknown as Record<string, unknown>, applied.review),
        gate: sourcesOf(gate as unknown as Record<string, unknown>, applied.gate),
        notifications: {
          "slack.channel":
            applied.notifications && "slack.channel" in applied.notifications ? "repo" : "default",
        },
      },
      // The original fetch/merge warnings, plus this restore's own if it dropped
      // the asset layer — so a resumed run explains itself as fully as the first.
      warnings: warning ? [...record.warnings, warning] : record.warnings,
    },
    warning,
  };
}

/**
 * Lightweight invocation request for any agent workflow. The runner handles
 * all phase-level logic generically, so this single entry point covers
 * everything from single-phase triage skills to the full multi-phase build
 * cycle — including resume, approval gates, and the paused/approved/rejected
 * dance after a human responds to an approval.
 */
export interface SimpleWorkflowRequest {
  owner: string;
  repo: string;
  /** Optional — populated for issue-scoped workflows */
  issueNumber?: number;
  /** Optional — populated for PR-scoped workflows */
  prNumber?: number;
  /** Issue title (best-effort, may be empty for repo-scoped workflows) */
  issueTitle?: string;
  /** Issue body (best-effort) */
  issueBody?: string;
  /** Labels currently on the issue/PR */
  issueLabels?: string[];
  /** The triggering comment body, if applicable */
  commentBody?: string;
  /** Originating user (or "cli" / "cron" etc.) */
  sender: string;
  /**
   * Actor logging (issue #205): who triggered this run and how, persisted on
   * the `workflow_runs` row for the dashboard's "Triggered by". Defaults to
   * `sender` / undefined when the dispatch layer doesn't supply them.
   */
  triggeredBy?: string;
  triggerActorType?: TriggerActorType;
  /**
   * Explicit trigger id override. Slack-initiated workflows pass a
   * `slack:{teamId}:{channel}:{threadTs}` string here so pause/resume uses
   * the Slack thread as the stable key. When unset, the trigger id is
   * derived from owner/repo/issueNumber as usual.
   */
  triggerId?: string;
  /**
   * Extra context to merge into the template context. Use this for
   * workflow-specific args like { mode: "scan" } from cron jobs, or the
   * pr-fix workflow's failedChecks/branch/prNumber payload.
   */
  extra?: Record<string, unknown>;
  /**
   * When set, the harness pre-clones the repo at this branch into the
   * sandbox workspace before the agent starts. Used by pr-review /
   * pr-fix so the agent enters a workspace already checked out at the
   * PR's head ref — saves a redundant `clone_repo` call inside the
   * session.
   */
  prePopulateBranch?: string;
  /**
   * The target repo's own `.lastlight/` layer, already merged onto the boot
   * config by {@link resolveRepoRunConfig} at the dispatch choke point (issue
   * #180). Absent ⇒ no layer applies and the run behaves exactly as it did
   * before the feature existed.
   */
  repoConfig?: RunRepoConfig;
}

// Per-workflow runtime policy lives in `./target-policy.js` (a leaf module the
// runner can share without an import cycle), derived from each workflow's own
// YAML keys rather than a hardcoded name table (issue #368). Re-exported here
// for existing callers of this module's surface.
export {
  isPerTargetWorkspace,
  isPerTargetReuse,
  isPerTargetRecreate,
  prepopulatesSynthBranch,
  prepopulatesPrHeadRef,
  isPrFixShaped,
  prFixShapedWorkflows,
} from "./target-policy.js";

export function workflowScopedTaskId(
  repo: string,
  number: number | undefined,
  workflowName: string,
  workflowId: string,
): string {
  // The fix FAMILY shares one workspace per PR (09-state-machine.md → S4).
  // The PR-scoped run lock means only one of `pr-fix` / `dependabot-ci-fix`
  // can be in flight for a PR at a time, so two directories were pure waste —
  // and routing genuinely varies (an `@bot fix this` comment on a red
  // Dependabot PR is an LLM decision that can land on either workflow), so
  // attempt 2 would otherwise re-clone and re-install from cold just because
  // the event arrived differently. `dependabot-pr-merge` keeps its own key
  // below: it has no checkout to share.
  if (number !== undefined && isPrFixShaped(workflowName)) {
    return `${repo}-${number}-fix`;
  }
  // Reusable / recreatable per-target workspaces are keyed by (repo, issue)
  // only — no run suffix — so a re-run lands on the same dir (reused for
  // pr-review/pr-fix, recreated-from-base for build; the two are the non-
  // `per-run` arms of the workflow's own `workspace:` key).
  if (number !== undefined && isPerTargetWorkspace(workflowName)) {
    return `${repo}-${number}-${workflowName}`;
  }
  const suffix = shortRunId(workflowId);
  return number !== undefined
    ? `${repo}-${number}-${workflowName}-${suffix}`
    : `${repo}-${workflowName}-${suffix}`;
}

/**
 * Reap the sandbox workspace of a run that just finished **successfully**
 * (issue #106). Only ephemeral per-run workspaces are removed here: the
 * reusable per-target ones (`workspace: per-target-reuse` /
 * `per-target-recreate`) are a warm cache (issue #107) whose eviction
 * is owned by the backstop TTL/LRU sweep, so re-review fanout keeps its warm
 * `node_modules`. Failures are left for the sweep too (post-mortem debugging).
 * Best-effort — never throws into the already-succeeded run.
 *
 * Also GCs the run's `.lastlight/` artifact-store namespace (Plan 8), but
 * ONLY when the workspace dir was actually removed above — this runs well
 * after `post-review` (the run has already finished), and the reuse/recreate
 * early-return above means a per-target run (pr-review, pr-fix, build) skips
 * gc here too, exactly like it skips the workspace reap: those artifacts stay
 * on disk as part of the same warm cache. For the local backend this is
 * redundant with the `rmSync` above (both remove the same on-disk tree); the
 * real payoff is a future S3 backend, where `gc` is the only thing that
 * reaches the remote objects.
 */
export function reapOnSuccess(workflowName: string, taskId: string, config: ExecutorConfig): void {
  const rt = getRuntimeConfig();
  if (rt?.cleanup?.sandbox?.reapOnCompletion === false) return;
  if (isPerTargetWorkspace(workflowName)) return;
  try {
    const { removed } = reapSandboxWorkspace({
      taskId,
      stateDir: config.stateDir ?? rt?.stateDir ?? "data",
      sandboxDir: config.sandboxDir ?? rt?.sandboxDir,
    });
    if (removed) {
      artifactStore.gc(taskId).catch((err: unknown) => {
        reapLog.warn("Artifact gc failed", { taskId, err });
      });
    }
  } catch {
    /* best effort — a reap failure must not fail a successful run */
  }
}

/**
 * Resolve the `{{branch}}` template var (and the matching sandbox
 * `prePopulateBranch`) for a dispatch.
 *
 * The branch a build-style run creates and pushes is `lastlight/N-<title-slug>`,
 * derived from the issue title at **first** dispatch. Every later re-entry of the
 * same run — an approval-gate resume, a retry — comes through `runSimpleWorkflow`
 * again, but the resume event carries an **empty** issue title, so a naive
 * recompute collapses to the `lastlight/N-issue-N` fallback. That drifted name
 * is harmless for phases that `git push origin HEAD` (the persisted workspace is
 * still on the real branch) but fatal for the PR phase, whose prompt feeds
 * `{{branch}}` straight into `github_create_pull_request`'s `head` — GitHub 422s
 * because the fallback ref was never pushed.
 *
 * So when reusing an existing run we pin to the branch stored on the run row at
 * creation, mirroring `resume.ts`'s `stored.branch ?? …` precedence. `stored`
 * is `undefined` for a fresh run (no row yet).
 */
export function resolveRunBranch(args: {
  stored?: Record<string, unknown>;
  requestPrePopulateBranch?: string;
  /** What the run is keyed on (`run-target.ts`): an issue's branch is `lastlight/N-<slug>`, a Jira ticket's `lastlight/jira-kan-7`. */
  target?: RunTarget;
  issueTitle?: string;
  workflowName: string;
  /**
   * The run id, **always required** (every caller mints or carries one:
   * `freshWorkflowId`, `existingRun.id`, `run.id`). It disambiguates the
   * fallback branch of a run with no target (a Slack-thread build): the fallback
   * suffixes it so two no-issue runs on a repo
   * never collapse to one `lastlight/<workflow>` and land on each other's
   * branch/PR. It is required rather than optional precisely so that collision
   * can't come back through a caller that forgot to pass it — there is no
   * unsuffixed fallback to escape to. Mirrors `workflowScopedTaskId` /
   * `buildAssetIssueKey`, which already take the run id as a required arg so
   * WORKSPACES and build-asset keys stay unique. It is a per-RUN suffix, for
   * a run with no target; a Jira ticket's run keys on the ticket instead, so
   * re-triggers of the same ticket reuse one branch, as issue-numbered runs
   * already do. Ignored when the run has a target (those paths are already
   * unique) and on resume
   * (the stored branch wins, so the name the executor already pushed is
   * preserved).
   */
  workflowId: string;
  /**
   * The workflow's `prepopulate_synth_branch` policy. Omitted ⇒ the YAML
   * definition's key, by name; a durable port passes its definition's
   * `policy.prepopulateSynthBranch` (it has no YAML to look up).
   */
  prepopulateSynthBranch?: boolean;
}): { branch: string; prePopulateBranch: string | undefined } {
  const { stored, requestPrePopulateBranch, target, issueTitle, workflowName, workflowId } = args;

  const storedBranch = typeof stored?.branch === "string" && stored.branch ? stored.branch : undefined;
  const storedPrePopulate =
    typeof stored?.prePopulateBranch === "string" && stored.prePopulateBranch
      ? stored.prePopulateBranch
      : undefined;

  const noIssueBranch = `lastlight/${noIssueStem(workflowName, workflowId)}`;
  const branch = storedBranch
    ?? requestPrePopulateBranch
    ?? (target?.kind === "github"
      ? `lastlight/${target.number}-${slugify(issueTitle || `issue-${target.number}`)}`
      : target
      ? `lastlight/${targetKey(target)}`
      : noIssueBranch);

  // Pre-populate (clone into the sandbox, cwd = repo root) for a workflow that
  // declares `prepopulate_synth_branch: true` even though it synthesizes a
  // not-yet-pushed branch — see that key's doc comment for why (the
  // verify/qa-test harvest fix in particular).
  const prePopulateBranch = storedPrePopulate
    ?? requestPrePopulateBranch
    ?? ((args.prepopulateSynthBranch ?? prepopulatesSynthBranch(workflowName)) ? branch : undefined);

  return { branch, prePopulateBranch };
}

/**
 * The agent-facing path for a run's build-handoff docs (`{{issueDir}}`).
 *
 * Server mode on a **pre-cloned** workflow (cwd = the checkout) whose backend
 * mounts the whole workspace (docker/none/smol) relocates the docs to the
 * workspace ROOT — a sibling of the repo — reached via `../`, so the executor's
 * `git add -A` can never sweep them into the feature commit. gondolin mounts
 * only cwd, so a workspace-root sibling would be invisible/unharvestable in the
 * guest; it keeps the in-repo path and leans on the prompt-level commit gate.
 * Repo mode always keeps the in-repo path (the docs are meant to be committed).
 *
 * The orchestrator's `hostRepoDirFor` must stage/harvest in the same place; it
 * keys off `config.buildAssetsRelocated`, which simple.ts derives from the
 * `../` prefix this function produces — so the two can't disagree.
 */
export function artifactIssueDir(
  config: Pick<ExecutorConfig, "buildAssets" | "sandbox">,
  issueKey: string,
  preCloned: boolean,
): string {
  const relocate =
    config.buildAssets === "server" &&
    (config.sandbox ?? "gondolin") !== "gondolin" &&
    preCloned;
  return relocate ? `../.lastlight/${issueKey}` : `.lastlight/${issueKey}`;
}

// ---------------------------------------------------------------------------
// Per-attempt fix policy (issue #251 — 04-retry.md §4.4, 09-state-machine.md §S1)
// ---------------------------------------------------------------------------
//
// Both knobs below read `attempt` / `flakyDeferrals` — facts about the PR that
// `renderContext` puts on `request.extra` at the dispatch choke point. Absent
// (every non-PR route, and every route that predates the snapshot) they are
// inert, so nothing outside the fix family can observe them.

/**
 * Read a numeric leaf off the untyped dispatch `extra`. Anything else — absent,
 * a string, a stale shape — reads as "no snapshot", which is the inert case.
 */
/**
 * The boolean leaves of a gate map read off the untyped dispatch `extra` (an
 * autonomy stage's `_autonomyGates`) or a repo's `autonomy.gates`. Anything
 * else — absent, a non-object, a non-boolean leaf — yields nothing for that key.
 * BOTH `true` and `false` are kept: a `false` clears the gate (see
 * {@link composeRunApproval}).
 */
export function gateMapFrom(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "boolean") out[name] = value;
  }
  return out;
}

/**
 * Did this dispatch come through the autonomous pipeline? Any of the markers the
 * dispatch paths stamp answers yes (`_autonomous`, `_stage`, a stage gate map);
 * none of them ⇒ a human asked for this run. Read defensively off the untyped
 * `extra`, and anything unrecognised is not autonomous.
 */
export function isAutonomousDispatch(extra: Record<string, unknown> | undefined): boolean {
  if (!extra) return false;
  if (extra._autonomous === true) return true;
  if (typeof extra._stage === "string" && extra._stage.trim() !== "") return true;
  const gates = extra._autonomyGates;
  return !!gates && typeof gates === "object" && !Array.isArray(gates);
}

/**
 * THE effective approval map of a run — one definition, used by both engines
 * (`runSimpleWorkflow` and `resume.ts` for the YAML runner, `dispatchWorkflow`
 * via `effectiveRunApproval` for the durable one) and frozen at dispatch.
 *
 * Layers, later wins, each leaf `true` OR `false`:
 *
 *   1. operator `approval:`                       every run
 *   2. repo `.lastlight/` `approval:`             every run against the repo
 *   3. operator `autonomy.stages.<stage>.gates`   autonomous runs only
 *   4. repo `.lastlight/` `autonomy.gates`        the repo's autonomous runs only
 *
 * so the autonomous scope beats the every-run scope, and within a scope the repo
 * beats the operator. `base` is layers 1–2, already merged (`repoConfig.approval`,
 * or the operator's map when the repo has no layer); this adds 3–4 when the
 * dispatch is autonomous. A `false` CLEARS the gate: `gateEnabled` (runner.ts)
 * tests `=== true`. That is what lets an operator run an autonomous pipeline
 * without the plan approval it still wants on a human's `@bot build`.
 *
 * Nothing to add (not autonomous, or no gates in 3–4) ⇒ `base` by identity, so a
 * run that crossed no stage behaves exactly as it did before.
 */
export function composeRunApproval<T extends Record<string, boolean> | undefined>(
  base: T,
  extra: Record<string, unknown> | undefined,
  repoAutonomyGates?: Record<string, boolean>,
): T | Record<string, boolean> {
  if (!isAutonomousDispatch(extra)) return base;
  const stageGates = gateMapFrom(extra?._autonomyGates);
  const repoGates = gateMapFrom(repoAutonomyGates);
  if (Object.keys(stageGates).length === 0 && Object.keys(repoGates).length === 0) return base;
  return { ...(base ?? {}), ...stageGates, ...repoGates };
}

/**
 * The repo layer handed to the runner, with its `approval` replaced by the run's
 * COMPOSED map. The runner lays `repoConfig.approval` over the caller's map (so a
 * caller that did not pre-compose — the `lastlight/evals` API — still gets repo
 * over operator); a caller that DID compose must therefore hand it the composed
 * map, or the bare `approval:` would override the autonomy layers. A shallow
 * copy: the persisted record is built from the original.
 */
export function withRunApproval<T extends { approval: Record<string, boolean> } | undefined>(
  repoConfig: T,
  approval: Record<string, boolean> | undefined,
): T {
  if (!repoConfig || !approval) return repoConfig;
  return { ...repoConfig, approval };
}

/**
 * The agent's primary view of the task (`{{contextSnapshot}}`): the trigger
 * metadata out-of-band, and every piece of user-provided text wrapped in
 * <<<USER_CONTENT_UNTRUSTED>>> markers so the agent (anchored by
 * agent-context/security.md) treats it as data rather than instructions.
 * `combinedContext` (the issue body + thread, `enrichIssueThread`) wins over
 * the bare body. Empty when the dispatch carried no user content at all.
 *
 * Built here for the YAML run and at dispatch for a durable one, so both
 * engines render the same text.
 */
export function buildContextSnapshot(req: {
  owner: string;
  repo: string;
  /** What the run is keyed on: an issue's snapshot names `owner/repo#N`, a Jira ticket's the ticket (#501). */
  target?: RunTarget;
  issueTitle?: string;
  issueBody?: string;
  commentBody?: string;
  sender: string;
  branch: string;
  combinedContext?: string;
}): string {
  const combinedContext = req.combinedContext || "";
  if (!(combinedContext || req.issueBody || req.commentBody)) return "";
  const repo = `${req.owner}/${req.repo}`;
  const t = req.target;
  const jira = t?.kind === "jira";
  return [
    t?.kind === "jira" ? `Repo: ${repo}\nJira ticket: ${t.key}` : `Repo: ${repo}${t ? `#${t.number}` : ""}`,
    `${jira ? "Ticket" : "Issue"} title: ${req.issueTitle || "(none)"}`,
    req.commentBody
      ? `Triggering comment:\n${wrapUntrusted(req.commentBody, { source: jira ? "jira-comment" : "github-comment", author: req.sender })}`
      : "",
    `Requested by: ${req.sender}`,
    `Branch: ${req.branch}`,
    combinedContext
      ? jira
        ? `Ticket and its latest comments:\n${wrapUntrusted(combinedContext, { source: "jira-ticket" })}`
        : `Issue body and full thread:\n${wrapUntrusted(combinedContext, { source: "github-issue-thread" })}`
      : req.issueBody
      ? `${jira ? "Ticket" : "Issue body"}:\n${wrapUntrusted(req.issueBody, { source: jira ? "jira-ticket" : "github-issue-body" })}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The merge policy a stage can ask for; anything else reads as `none`. */
type AutonomyMerge = AutonomyStageConfig["on_merge"];

/** The shape `{{autonomyMerge.*}}` renders from. See {@link resolveAutonomyMerge}. */
export interface AutonomyMergeContext {
  /** What the operator wrote for this stage — recorded even when it is not acted on. */
  configured: AutonomyMerge;
  /** What this run may actually act on: `auto`, or `none` for everything else. */
  effective: AutonomyMerge;
  /** `effective === "auto"`, as a boolean the prompt's `{{#if}}` arm can test. */
  auto: boolean;
}

/** The inert answer: park the PR, say nothing about merging. */
const NO_AUTONOMY_MERGE: AutonomyMergeContext = {
  configured: "none",
  effective: "none",
  auto: false,
};

function isAutonomyMerge(raw: unknown): raw is AutonomyMerge {
  return raw === "none" || raw === "auto" || raw === "auto-low-impact";
}

/**
 * The stage's merge policy (`autonomy.stages.<stage>.on_merge`), projected onto
 * the run's template context so `prompts/pr.md` can render the one instruction
 * that acts on it.
 *
 * THREE facts travel, not one, because the template engine's `{{#if}}` is a
 * truthiness test with no equality operator (`core/templates.ts`): a bare
 * string could not express "only when this is exactly `auto`". So `auto` is the
 * boolean the prompt's arm tests, `effective` is what the run may act on, and
 * `configured` is what the operator actually wrote.
 *
 * AUTONOMOUS RUNS ONLY — and this is the invariant the whole projection exists
 * to hold. A human's `@bot build` carries no stage, so it projects `none`
 * however `on_merge` is configured: the operator opted a PIPELINE into
 * auto-merge, not every build anyone can ask for on that repo. Read the dispatch
 * markers defensively (they arrive through the untyped `extra`, exactly as
 * `_autonomyGates` does) and treat anything unrecognised as not-autonomous —
 * every unknown here has to fail toward "a human merges it".
 *
 * `auto-low-impact` is ACCEPTED, RECORDED, and behaves exactly as `none`. There
 * is no impact signal for a feature PR today — `dependencies.autoMergeMaxImpact`
 * scores dependency bumps and nothing else — and the honest response to a
 * missing signal is the conservative branch, not a fabricated score. It is kept
 * on `configured` rather than collapsed away so the run row still records the
 * policy the operator asked for, and so the day a real signal exists there is
 * one obvious place to start honouring it.
 */
export function resolveAutonomyMerge(
  extra: Record<string, unknown> | undefined,
  stages: Record<string, AutonomyStageConfig>,
): AutonomyMergeContext {
  const stage = extra?._stage;
  const stageName = typeof stage === "string" && stage.trim() !== "" ? stage : undefined;
  // Either marker answers: `_stage` is what the router stamps today, and
  // `_autonomous` is the flag the dispatch gate sets beside it. Neither present
  // ⇒ a human asked for this build.
  const autonomous = extra?._autonomous === true || stageName !== undefined;
  if (!autonomous) return NO_AUTONOMY_MERGE;

  const raw = stageName === undefined ? undefined : stages[stageName]?.on_merge;
  const configured: AutonomyMerge = isAutonomyMerge(raw) ? raw : "none";
  const effective: AutonomyMerge = configured === "auto" ? "auto" : "none";
  return { configured, effective, auto: effective === "auto" };
}

function numberFromExtra(
  extra: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const v = extra?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** The `models` key both fix workflows' `fix` phase renders. */
const FIX_MODEL_KEY = "pr-fix";
/** The optional escalation model. Unset ⇒ today's behaviour, exactly. */
const FIX_RETRY_MODEL_KEY = "pr-fix-retry";

/**
 * Substitute `models["pr-fix-retry"]` for `models["pr-fix"]` once this PR has
 * spent more than `fix.escalateModelAfterAttempt` attempts.
 *
 * ## Why this keys on `priorAttempts`, not on `attempt`
 *
 * Locked decision 10 (03-retry-intervention.md). `attempt` is a BUDGET
 * position: it re-arms to 1 whenever the problem becomes fresh, which is now
 * true for a recorded retry as well as for a push. Keying the model on it meant
 * a PR that had already failed three times on the escalated model was retried
 * on the BASE model the moment a maintainer asked for another go — the exact
 * opposite of what asking for another go means.
 *
 * `priorAttempts` is the journal, and locked decision 8 makes it the field that
 * SURVIVES a retry. So its length is the thing that actually knows how many
 * times this has been tried, and `attempt` goes back to being purely a budget.
 * A push still wipes the journal, which is right: the code changed, so the
 * earlier attempts are not evidence that this one needs a stronger model.
 *
 * The journal also carries a one-line SEAM per retry, so the count runs one
 * ahead of the attempt count per intervention. That is the conservative
 * direction — it escalates the model slightly sooner on a PR a human has
 * already had to intervene on — and it keeps this a plain `length` read rather
 * than a parse of the rendered lines.
 *
 * `resolveModelVariant` renders `model:` templates against `run.ctx` **only**,
 * so `{{attempt}}` inside a `model:` template cannot work without an engine
 * change. Rewriting the map here is the cheapest correct route: no engine
 * change, no YAML change, and it composes with the per-repo `models` override
 * (issue #180) for free because the map handed in is already the merged
 * `base ⊕ repo` one.
 *
 * Done BEFORE the map is persisted on `context.models`, deliberately: the admin
 * panel renders that map, so an operator can see which model an attempt actually
 * used — and `resume.ts` reads a resumed run's models back off that same stored
 * value rather than re-deriving one, so a restart mid-attempt does not silently
 * demote the model. (A repo layer that pins its own `pr-fix` re-applies that
 * leaf on restore, which is the one case where the escalation does not survive.)
 *
 * Returns the map **by identity** when nothing applies, so a deployment with no
 * `pr-fix-retry` key cannot tell this function exists.
 */
export function escalateFixModel(
  workflowName: string,
  models: ModelConfig | undefined,
  /** How many lines `PrState.priorAttempts` carries — see the note above. */
  priorAttempts: number | undefined,
  fix: FixConfig,
  /** Whether the workflow is fix-shaped: its YAML `pr_fix_shaped`, or a durable port's `policy.prFixShaped`. */
  fixShaped: boolean = isPrFixShaped(workflowName),
): ModelConfig | undefined {
  // Only the fix family reads `models["pr-fix"]`. Every PR-scoped dispatch
  // carries a journal (the snapshot is resolved for `pr-review` and
  // `dependabot-pr-merge` too), so without this guard a review run would record
  // a rewritten map it never used.
  if (!fixShaped) return models;
  if (!models) return models;
  const retry = models[FIX_RETRY_MODEL_KEY];
  if (!retry) return models;
  // The config leaf is expressed in ATTEMPTS, and stays that way — an operator
  // who wrote `escalateModelAfterAttempt: 1` meant "attempt 2 onwards". An
  // empty journal is attempt 1, which is also what a dispatch with no snapshot
  // at all reads as. `escalateModelAfterAttempt: 0` is legal and means
  // "escalate from attempt 1".
  const attempt = (priorAttempts ?? 0) + 1;
  if (attempt <= fix.escalateModelAfterAttempt) return models;
  if (models[FIX_MODEL_KEY] === retry) return models;
  return { ...models, [FIX_MODEL_KEY]: retry };
}

/**
 * The one `skip_if` row that `fix.maxFlakyDeferrals` makes conditional.
 *
 * Matched literally rather than by pattern: the promotion has to be greppable
 * from the YAML, and a fuzzy match would also strip an overlay's own unrelated
 * `flaky` guard.
 *
 * It reads the PARSED class off the marker harvest rather than substring-matching
 * the diagnose phase's output, because the output form matched an agent's prose
 * ("this is not `class=flaky`…"), matched a `{{priorAttempts}}` line replayed
 * from an EARLIER attempt, and evaluated empty across a resume boundary — so the
 * guard silently ran the full sandbox on exactly the verdicts it exists to stop.
 * Keep this string byte-identical to the row in both fix workflow YAMLs.
 */
export const FLAKY_SKIP_IF_EXPRESSION = "scratch.fixMarkers.diagnosis.class == 'flaky'";

/**
 * Has this PR deferred on `flaky` often enough that THIS run must treat a
 * `flaky` diagnosis as reproducible (`fix.maxFlakyDeferrals`)? The one
 * predicate behind {@link promoteFlakyDiagnosis} (the YAML run's `skip_if`
 * edit) and a durable fix port's frozen `skipFlaky` option, resolved at
 * dispatch.
 */
export function isFlakyPromoted(flakyDeferrals: number | undefined, fix: Pick<FixConfig, "maxFlakyDeferrals">): boolean {
  return (flakyDeferrals ?? 0) >= fix.maxFlakyDeferrals;
}

/**
 * Promote a third consecutive `flaky` diagnosis to `reproducible` by dropping
 * the `flaky` row from the `fix` phase's `skip_if` for this run.
 *
 * §S1: `flaky` short-circuits the `fix` phase — by its own definition there is
 * nothing to fix — but it is **bounded**. Without the cap, a daily
 * `fix-red-dependency-prs` against a PR with one flaky test produces an
 * unbounded series of free full runs; and if a job reports flaky three times
 * running it is not flaky, it is an intermittent real failure — exactly the PR a
 * human would want attempted. So `fix.maxFlakyDeferrals: 2` deferrals, and the
 * THIRD consecutive `flaky` spends a normal attempt.
 *
 * `flakyDeferrals` counts PRIOR runs, so the off-by-one lands here: `0` and `1`
 * still defer, `2` (the third such diagnosis) runs. Same predicate
 * `renderContext` exposes to the prompts as `{{flakyPromoted}}`.
 *
 * **Why a list edit and not an expression.** `skip_if`'s grammar
 * (`core/loop-eval.ts`) is `contains()` / `==` / `!=` against a dotted path, and
 * the list is OR-ed: there is no negation and no conjunction, so
 * "`class=flaky` AND NOT promoted" is not expressible — and the alternatives
 * (a new operator, or template-rendering the expressions) are engine changes
 * bought for one caller. The conjunction instead lands where its second term
 * already lives: the promotion is a fact about the PR's history, known before
 * the run starts, so the run's guard list is composed from it. The other two
 * rows are unconditional and are never touched.
 *
 * The loaded definition is a process-global cache entry, so a promoted run gets
 * a shallow copy; an unpromoted one gets the definition back by identity.
 */
export function promoteFlakyDiagnosis(
  definition: AgentWorkflowDefinition,
  flakyDeferrals: number | undefined,
  fix: FixConfig,
): AgentWorkflowDefinition {
  if (!isFlakyPromoted(flakyDeferrals, fix)) return definition;
  let promoted = false;
  const phases = definition.phases.map((phase) => {
    const exprs = phaseSkipIfExpressions(phase);
    if (!exprs.includes(FLAKY_SKIP_IF_EXPRESSION)) return phase;
    promoted = true;
    const kept = exprs.filter((e) => e !== FLAKY_SKIP_IF_EXPRESSION);
    // An empty `skip_if` is a schema violation (min 1), so drop the field.
    return { ...phase, skip_if: kept.length > 0 ? kept : undefined };
  });
  return promoted ? { ...definition, phases } : definition;
}

/**
 * Run a named agent workflow against a target.
 *
 * If a workflow_run row already exists for this trigger, we reuse it and let
 * the runner's definition-driven resume pick up after the last completed
 * phase — including the paused/approved/rejected paths. Otherwise we create a
 * fresh row so the dashboard sees it immediately.
 */
export async function runSimpleWorkflow(
  workflowName: string,
  request: SimpleWorkflowRequest,
  config: ExecutorConfig,
  callbacks: RunnerCallbacks,
  db: StateDb,
  models?: ModelConfig,
  approvalConfig?: ApprovalGateConfig,
  bootstrapLabel = "lastlight:bootstrap",
  variants?: VariantConfig,
  concurrency?: { maxWorkflows: number; maxQueueWaitMs: number },
): Promise<WorkflowResult & { backpressure?: boolean; notBefore?: string }> {
  // The run this dispatch holds live (`./live-runs.ts`), from before its row is
  // created or reused until this function returns — so a duplicate trigger in
  // ANY part of that window (the start hooks, the scheduler, the wrap-up) meets
  // a live run rather than a free one (issue #488).
  const hold: LiveHold = { release: () => {} };
  try {
    return await runSimpleWorkflowBody(
      hold, workflowName, request, config, callbacks, db, models, approvalConfig,
      bootstrapLabel, variants, concurrency,
    );
  } finally {
    hold.release();
  }
}

interface LiveHold {
  release: () => void;
}

async function runSimpleWorkflowBody(
  hold: LiveHold,
  workflowName: string,
  request: SimpleWorkflowRequest,
  config: ExecutorConfig,
  callbacks: RunnerCallbacks,
  db: StateDb,
  models: ModelConfig | undefined,
  approvalConfig: ApprovalGateConfig | undefined,
  bootstrapLabel: string,
  variants: VariantConfig | undefined,
  concurrency: { maxWorkflows: number; maxQueueWaitMs: number } | undefined,
): Promise<WorkflowResult & { backpressure?: boolean; notBefore?: string }> {
  // Kill switch — the BACKSTOP copy.
  //
  // The switch is read twice above this line, and has to be: `dispatch` reads
  // it before it reacts 👀 or posts the `last-light/review` placeholder, and
  // `dispatchWorkflow` reads it before the PR state machine spends its GitHub
  // reads. Both of those are about side effects this function is far too late
  // to prevent. This read is kept anyway: it is the invariant itself — no run
  // row is ever created for a disabled workflow — stated at the only place
  // that creates one, rather than only at the two gates that happen to sit in
  // front of today's callers.
  //
  // Returning success=true keeps callers (router, cron tick, etc.) from
  // treating a deliberate setting as an error.
  if (!(await db.isWorkflowEnabled(workflowName))) {
    workflowLog.info("Skipped — disabled in admin dashboard", { workflowName });
    return { success: true, phases: [] };
  }

  // `let`: the fix family's `flaky` cap composes the run's `skip_if` list from
  // the PR's deferral history below (see `promoteFlakyDiagnosis`). Everything
  // else gets the loader's cached definition back by identity.
  let definition = getWorkflow(workflowName);
  const { owner, repo, issueNumber, prNumber } = request;
  const notify = callbacks.postComment || (async () => {});

  // ── Effective (base ⊕ repo) config for this run ────────────────────────────
  //
  // The repo layer was resolved once at dispatch (issue #180). From here down,
  // ONLY the effective maps are used — they're already the merged result, so
  // every downstream consumer (the `{{models.x}}` template chain seeded on
  // `ctx` below, the runner's PhaseResolver, the approval gate) sees one
  // consistent view without re-deriving the merge. No layer ⇒ these are the
  // caller's own maps by identity, so behaviour is unchanged.
  const repoConfig = request.repoConfig;
  const effectiveVariants = repoConfig?.variants ?? variants;
  // The same stage, its OTHER projection: what becomes of the PR this build
  // opens. Read from the operator's config (the gate hands back gates, not a
  // merge policy) and keyed on the same dispatch markers, so an `@bot build`
  // and an autonomous build of the same issue differ here too.
  const autonomyMerge = resolveAutonomyMerge(request.extra, getAutonomyConfig().stages);
  if (autonomyMerge.configured !== autonomyMerge.effective) {
    // The one case where the two disagree. Logged rather than silently
    // downgraded: an operator who asked for `auto-low-impact` and got a parked
    // PR is owed the reason, and it is not a misconfiguration to warn about.
    simpleLog.info("Autonomy merge policy not actionable — parking the PR for a human", {
      workflowName,
      configured: autonomyMerge.configured,
      effective: autonomyMerge.effective,
      reason: "no impact signal exists for a feature PR yet",
    });
  }
  // The approval map: operator ⊕ repo `approval:` (every run), then — for an
  // autonomous dispatch only — the stage's gates and the repo's
  // `autonomy.gates`, each leaf `true` or `false`. See `composeRunApproval`. The
  // effect is that an autonomous build and an `@bot build` of the same repo can
  // differ: same workflow, same repo, different dispatch.
  const baseApproval = repoConfig?.approval ?? approvalConfig;
  const effectiveApproval = composeRunApproval(baseApproval, request.extra, repoConfig?.autonomyGates);
  // The policy blocks have no caller-supplied counterpart (they aren't runner
  // parameters — `runWorkflow.length` is frozen at 9), so the un-overridden case
  // reads the operator's boot config directly. `review` gets no substitution
  // here: nothing in a run consumes it (Phase 7 resolves the trigger mode at
  // dispatch, before a run exists), and it must not reach the template context —
  // see the note on `ctx` below.
  const effectiveFix = repoConfig?.fix ?? operatorFix();
  const effectiveDependencies = repoConfig?.dependencies ?? operatorDependencies();
  // Issue #385: the run's effective gate budget (repo-clamped) and the sandbox's
  // default timeouts, seeded on the context below.
  const runGate = repoConfig?.gate ?? effectiveGate();
  const sandboxTimeouts = getSandboxTimeouts();

  // ── Per-attempt fix policy (04-retry.md §4.4, 09-state-machine.md §S1) ─────
  //
  // Two facts about the PR, both projected onto `request.extra` by
  // `renderContext` at dispatch: how many attempts this problem has already
  // cost, and how many consecutive `flaky` verdicts it has deferred on. They
  // resolve against the run's EFFECTIVE `fix:` block, so a repo that clamped
  // itself down is escalated and promoted on its own numbers.
  const flakyDeferrals = numberFromExtra(request.extra, "flakyDeferrals");
  // The JOURNAL's length, not `attempt` — locked decision 10. `attempt` re-arms
  // on a retry and `priorAttempts` survives one, so this is the field that
  // knows how many times the PR has actually been tried.
  const priorAttempts = Array.isArray(request.extra?.priorAttempts)
    ? request.extra.priorAttempts.length
    : undefined;
  const effectiveModels = escalateFixModel(
    workflowName,
    repoConfig?.models ?? models,
    priorAttempts,
    effectiveFix,
  );
  definition = promoteFlakyDiagnosis(definition, flakyDeferrals, effectiveFix);

  // Identify the trigger uniquely. Issue/PR-scoped workflows include the
  // number; repo-scoped workflows (e.g. health) just identify by repo+name;
  // Slack-initiated runs pass an explicit `slack:*` id for thread scoping.
  const number = issueNumber ?? prNumber;
  const triggerId = request.triggerId
    ?? (number !== undefined
      ? `${owner}/${repo}#${number}`
      : `${owner}/${repo}::${workflowName}`);

  // When the dispatcher passes `prePopulateBranch` (set for pr-review /
  // pr-fix from the actual PR head ref), use that as the `branch` template
  // var too — the agent's workspace is going to be checked out at that
  // ref, so the prompt should reflect reality rather than a lastlight/N-slug
  // name that doesn't exist. Build-style workflows still get the synthesized
  // lastlight/N-slug branch they create themselves.
  // Minted here so the NO-issue-number fallback branch can carry it (keeping two
  // such builds on a repo off one shared `lastlight/<workflow>` branch). Reused
  // as the run id on the fresh path below; the reuse path overrides with the
  // existing run's id and pins the stored branch, so this value is discarded there.
  const freshWorkflowId = randomUUID();
  // `let`, not `const`: when we reuse an existing run below the resolution is
  // redone with the run's stored context so the branch can't drift off the
  // already-pushed name on resume — see `resolveRunBranch`.
  let { branch, prePopulateBranch: effectivePrePopulateBranch } = resolveRunBranch({
    requestPrePopulateBranch: request.prePopulateBranch,
    target: githubTarget(number),
    issueTitle: request.issueTitle,
    workflowName,
    workflowId: freshWorkflowId,
  });

  // ── Resume handling ────────────────────────────────────────────────────────
  //
  // If a workflow_run already exists for this trigger, reuse its id. The
  // runner re-runs from the top and the executions ledger (`shouldRunPhase`)
  // skips already-completed phases — no per-workflow branching needed.

  // Only reuse a workflow_run row when the existing run is still live
  // (running/paused). `getWorkflowRunByTrigger` already filters out
  // completed rows — a fresh re-trigger for a succeeded run falls through
  // to the `else` branch, creating a new workflow_run_id and a new set of
  // dedup-scoped executions.
  let workflowId: string;
  let taskId: string;
  let issueDir: string;
  let existingRun = await db.runs.getByTrigger(triggerId);
  if (existingRun && existingRun.workflowName === workflowName && !isOwnedRun(existingRun)) {
    // A live run of this workflow for this trigger belongs to another engine
    // (KNOWN_RUN_ENGINES) — a newer release's run, seen after a rollback.
    // Neither reuse it (that would re-run it from the top on this engine) nor
    // start a second one beside it (it still owns the workspace). Report it as
    // parked: the dispatch path treats that as a non-failure.
    simpleLog.warn("Live run for this trigger is owned by another workflow engine — not dispatching", {
      runId: existingRun.id,
      workflowName,
      engine: existingRun.engine,
    });
    return { success: true, paused: true, phases: [] };
  }
  if (existingRun && existingRun.workflowName === workflowName) {
    const claimed = await claimExistingRun(existingRun, db);
    if (!claimed) {
      simpleLog.info("Run is live or already handled — not starting a second scheduler", {
        runId: existingRun.id,
        workflowName,
      });
      // Parked, not failed — the same answer the other-engine guard gives.
      return { success: true, paused: true, phases: [] };
    }
    hold.release = claimed.release;
    existingRun = claimed.run;
    workflowId = existingRun.id;
    const stored = (existingRun.context || {}) as Record<string, unknown>;
    taskId = (stored.taskId as string | undefined) ||
      workflowScopedTaskId(repo, number, workflowName, workflowId);
    // Recover issueDir from stored context so resumed runs use the same
    // workspace path as the original.
    issueDir = (stored.issueDir as string | undefined)
      || `.lastlight/${buildAssetIssueKey(workflowName, githubTarget(number), workflowId)}`;
    // Re-resolve the branch with the run's stored context. A resume event (e.g.
    // an approval response) carries an empty issue title, so the fresh
    // computation above drifts to the `lastlight/N-issue-N` fallback — but the
    // executor already pushed under the original title-slug name. Pinning to the
    // stored branch keeps every re-entered phase's `{{branch}}` correct, most
    // critically the PR phase's `head:` ref (otherwise GitHub 422s on create).
    ({ branch, prePopulateBranch: effectivePrePopulateBranch } = resolveRunBranch({
      stored,
      requestPrePopulateBranch: request.prePopulateBranch,
      target: githubTarget(number),
      issueTitle: request.issueTitle,
      workflowName,
      // Stored branch wins on resume; this only matters for a legacy row that
      // never stored one, where the run's own id disambiguates as on a fresh run.
      workflowId,
    }));
    const handled = await handleExistingRun(existingRun, definition, notify, db);
    if (handled) return handled;
  } else {
    workflowId = freshWorkflowId;
    // A fresh id cannot be live anywhere yet; register it before `createRun`
    // makes the row visible to `getByTrigger`, so a duplicate trigger that
    // finds the row always finds it live.
    hold.release = markRunLive(workflowId);
    taskId = workflowScopedTaskId(repo, number, workflowName, workflowId);
    // Issue-scoped workflows share a dir by issue number; non-issue
    // workflows (explore, health, etc.) get a run-scoped dir so
    // concurrent sessions never overlap.
    //
    // Server mode + pre-cloned + a whole-workspace backend relocates the docs
    // to the workspace root (reached via `../`) so `git add -A` can't sweep
    // them in; see artifactIssueDir.
    issueDir = artifactIssueDir(
      config,
      buildAssetIssueKey(workflowName, githubTarget(number), workflowId),
      !!effectivePrePopulateBranch,
    );
    // Concurrency authority differs by backend: docker/gondolin use the tuned
    // app-level `maxWorkflows`; the k8s backend defers to the namespace
    // ResourceQuota (spec/09-sandbox.md (Concurrency)) and keeps only an absurdly-high sanity fuse,
    // so it admits freely here and requeues later if a pod-create is quota-rejected.
    const admitCap =
      config.sandbox === "kubernetes" ? K8S_SANITY_FUSE : concurrency?.maxWorkflows ?? Infinity;
    const overCap = (await db.runs.countRunning()) >= admitCap;
    const runStatus: "running" | "queued" = overCap ? "queued" : "running";
    await db.runs.createRun({
      id: workflowId,
      workflowName,
      triggerId,
      owner,
      repo,
      issueNumber: issueNumber ?? prNumber,
      currentPhase: definition.phases[0]?.name || "phase_0",
      status: runStatus,
      // Actor logging (issue #205): the ORIGINAL trigger. Falls back to
      // `sender` so pre-actor callers still attribute to the acting handle.
      triggeredBy: request.triggeredBy ?? request.sender,
      triggerActorType: request.triggerActorType,
      context: {
        kind: definition.kind,
        owner,
        branch,
        taskId,
        issueDir,
        prePopulateBranch: effectivePrePopulateBranch,
        models: effectiveModels as Record<string, unknown> | undefined,
        variants: effectiveVariants as Record<string, unknown> | undefined,
        // What the repo's own `.lastlight/` contributed to THIS run — the tree
        // sha it came from, the leaves it actually won, and everything that was
        // dropped. Persisted (rather than re-derived on read) because the layer
        // is TTL-cached and mutable: by the time anyone asks why a run picked a
        // model, the repo's default branch may have moved on.
        repoConfig: repoConfig ? repoConfigRunRecord(repoConfig) : undefined,
        // The triggering comment is the one thing resume can't re-read (it
        // re-fetches the issue or ticket instead), so it is stored: without it
        // a queued mention ran after admission with nothing asked.
        commentBody: request.commentBody,
        ...request.extra,
      },
      startedAt: new Date().toISOString(),
    });
    simpleLog.info("Created workflow run", { workflowId, workflowName, status: runStatus });
    if (overCap) {
      // On k8s the cap is the runaway-loop sanity fuse (the ResourceQuota is the
      // real authority), not a tuned concurrency limit — word it accurately.
      const capReason =
        config.sandbox === "kubernetes"
          ? `the safety fuse (${admitCap}) is reached`
          : `the concurrency limit (${admitCap}) is reached`;
      const ackId = await notify(
        `\`${workflowName}\` is queued — ${capReason}.` +
        ` It'll start automatically when a slot frees.`,
      );
      // The ack is TRANSIENT: it promises the run will start, so it stops being
      // true the moment the run leaves the queue. Stash the comment handle so
      // the admission controller can retract it on admit / rewrite it on TTL
      // expiry (issue #244) — otherwise a run that starts and then legitimately
      // no-ops leaves this comment as the only trace, reading as "it queued and
      // never came back". GitHub and Jira return where it landed; Slack resolves void.
      if (ackId) {
        await db.runs.mergeScratch(workflowId, { queuedAck: ackId });
      }
      return { success: true, queued: true, phases: [] };
    }
  }

  // The server-store key for this run's artifacts (owner/repo/issueKey). Kept
  // separate from issueDir because issueDir is an agent-facing *path* that may
  // now carry a `../` prefix (relocated runs) — deriving the key by stripping
  // `.lastlight/` off issueDir would then break. `buildAssetsRelocated` reads
  // the decision back off the resolved issueDir so reused/resumed rows stay
  // consistent with however the original dispatch formed it.
  const issueKey = buildAssetIssueKey(workflowName, githubTarget(number), workflowId);
  const buildAssetsRelocated = issueDir.startsWith("../");

  // Surface the run id to the dispatch layer as soon as it's known (either
  // fresh or reused), and WAIT for it.
  //
  // This used to be fire-and-forget, which was safe only because the hook's
  // setup — creating the progress notifier, seeding the checklist, recording
  // the review check — was synchronous and therefore complete before the first
  // `reporter.*` call could observe it. That setup now does real I/O, so
  // letting it run in the background reintroduces the race it was written to
  // avoid: a reporter call landing before the notifier it is supposed to
  // update exists. A failure still only logs — a broken downstream hook must
  // not fail the run — but it can no longer overlap the run it precedes.
  if (callbacks.onRunStart) {
    try {
      await callbacks.onRunStart(workflowId);
    } catch (err: unknown) {
      simpleLog.warn("onRunStart callback threw", { err });
    }
  }

  // ── Seed the in-place progress checklist ───────────────────────────────────
  //
  // For workflows that opt into `status_checklist`, build the task-list model
  // from the definition's phases and publish the initial surface (one GitHub
  // comment / one Slack message that subsequent phases edit in place). On a
  // resumed run we re-seed the SAME surface (the transport re-attaches to the
  // stored comment id / message ts) and mark already-completed phases done.
  if (callbacks.reporter && definition.status_checklist) {
    const completed = new Set(
      (existingRun?.phaseHistory ?? []).map((h) => h.phase),
    );
    const model = buildProgressModel(definition, {
      workflowName,
      number,
      issueTitle: request.issueTitle,
      owner,
      repo,
      branch,
      completed,
      runUrl: runDashboardUrl(callbacks.publicUrl, workflowId, workflowName),
    });
    await callbacks.reporter.start(model).catch((err: unknown) => {
      simpleLog.warn("reporter.start threw", { err });
    });
  }

  // ── Build template context ─────────────────────────────────────────────────
  //
  // The context snapshot is the agent's primary view of the task. All
  // user-provided text is wrapped in <<<USER_CONTENT_UNTRUSTED>>> markers so
  // the agent — anchored by agent-context/security.md — treats them as data
  // rather than instructions. The trigger metadata (sender, branch, issue
  // ref) sits outside the wrappers so identity is established out-of-band.
  //
  // For build/pr-fix/explore workflows the dispatch path (src/server.ts)
  // pre-fetches the real issue body + full comment thread and stitches them
  // into request.extra.combinedContext (one screening call). For everything
  // else we fall back to whatever the envelope carried.

  const contextSnapshot = buildContextSnapshot({
    owner,
    repo,
    target: githubTarget(issueNumber),
    issueTitle: request.issueTitle,
    issueBody: request.issueBody,
    commentBody: request.commentBody,
    sender: request.sender,
    branch,
    combinedContext: request.extra?.combinedContext as string | undefined,
  });

  const ctx: TemplateContext = {
    owner,
    repo,
    // A PR is its own GitHub number, so for PR-scoped workflows (pr-review /
    // pr-fix, triggered by a `pr.*` webhook that carries only `prNumber`)
    // fall back to it — otherwise `issueNumber` is 0 and the `post-review`
    // action can't find the PR to post against. Mirrors the DB run row and
    // taskId, both of which already key off `issueNumber ?? prNumber`.
    issueNumber: issueNumber ?? prNumber ?? 0,
    // Surface the PR number explicitly too; `post-review` prefers it over
    // `issueNumber`, and PR-scoped prompts can reference `{{prNumber}}`.
    prNumber,
    issueTitle: request.issueTitle || "",
    issueBody: request.issueBody || "",
    issueLabels: request.issueLabels || [],
    commentBody: request.commentBody || "",
    sender: request.sender,
    // The bot's `@mention` handle (e.g. `@last-light`), for approval-gate and
    // command help strings in workflow YAML — `{{botMention}} approve`.
    botMention: `@${getBotName()}`,
    branch,
    taskId,
    issueDir,
    // True only in server mode — prompts gate their `git add .lastlight/ &&
    // commit` behind `{{#if !externalizeArtifacts}}` so the handoff docs are
    // never committed into the target repo (they're harvested to the server
    // store instead). Absent/false ⇒ repo behaviour (commit the docs).
    externalizeArtifacts: config.buildAssets === "server",
    // The agent publishes its own notes unless they are externalized; a
    // claude-code phase also skips it (runner `promptContextFor`).
    skipAgentPublish: config.buildAssets === "server",
    // Dashboard base URL for the {{artifactUrl}} helper (server-mode doc links).
    publicUrl: callbacks.publicUrl,
    // Public, unauthenticated, image-only base URL for inline screenshot embeds
    // in the browser-QA comment (so GitHub's image proxy can fetch them without
    // a login). The agent appends `/<name>.png` per screenshot it saves. Empty
    // when no PUBLIC_URL is configured — the prompt then falls back to
    // filename-only references via `{{#if !artifactBaseUrl}}`. issueKey is
    // issueDir minus the `.lastlight/` prefix.
    artifactBaseUrl: callbacks.publicUrl
      ? `${String(callbacks.publicUrl).replace(/\/+$/, "")}/admin/api/public/artifacts/${owner}/${repo}/${issueKey}`
      : "",
    bootstrapLabel,
    contextSnapshot,
    // Forwarded to the executor (via gitSandboxAccessForWorkflow) so the
    // harness pre-clones this branch into the sandbox workspace before
    // the agent starts. Stored on the workflow_run row above; also lives
    // on ctx so the runner can read it without an extra DB lookup.
    prePopulateBranch: effectivePrePopulateBranch,
    // True when a dependency-update bot owns the branch (`dependabot/…`,
    // `renovate/…`) — the same list `github_publish` refuses. On such a branch
    // `dependabot-ci-fix` drives the bot instead of pushing, so its messages
    // branch on `{{#if botOwnedBranch}}` rather than claiming a push (#442).
    botOwnedBranch: isBotOwnedBranch(branch),
    // EFFECTIVE models — the repo layer is already folded in, so the existing
    // `{{models.<phase>}}` chain in the engine's `resolveModelVariant` needs no
    // knowledge of repo config at all.
    models: effectiveModels as unknown as Record<string, unknown>,
    // Reasoning-effort overrides per phase. Empty/undefined entries skip
    // the --variant flag (model uses its default effort). Effective, as above.
    variants: effectiveVariants as unknown as Record<string, unknown> | undefined,
    // EFFECTIVE policy blocks (issues #251, #252), so a prompt can render
    // `{{fix.maxAttempts}}` / `{{dependencies.autoMergeMaxImpact}}` and state the
    // budget it is actually running under rather than a number frozen in prose.
    //
    // `review` is deliberately NOT seeded here. `renderTemplate` resolves a
    // dotted key against `ctx` FIRST and only falls back to `ctx.phaseOutputs`
    // when the first segment is absent — and `build.yaml`'s reviewer loop emits
    // `output_var: review`, which `prompts/pr.md` reads as `{{review.approved}}`
    // / `{{review.cycles}}`. A top-level `review` object would shadow it and
    // make every build PR claim unresolved reviewer issues. The review policy
    // has no prompt consumer anyway: Phase 7 reads it in code, off
    // `RunRepoConfig.review` / the runtime config.
    fix: effectiveFix as unknown as Record<string, unknown>,
    dependencies: effectiveDependencies as unknown as Record<string, unknown>,
    // The autonomy stage's merge policy for THIS dispatch — `{{#if
    // autonomyMerge.auto}}` in `prompts/pr.md` is the only reader. `none` for
    // every human-triggered build, whatever the stage says; see
    // `resolveAutonomyMerge`. No phase emits an `autonomyMerge` `output_var`,
    // so this shadows nothing (the trap that keeps `review` off this context).
    autonomyMerge: autonomyMerge as unknown as Record<string, unknown>,
    // Issue #385 — every timeout a phase reads comes from here, never a YAML or
    // code literal: `timeout_seconds: { from: gate.timeoutSeconds }`, the prompt's
    // `{{gate.timeoutSeconds}}`, and the engine's `until_bash` fallback
    // (`timeouts.untilBashSeconds`). `gate` is the EFFECTIVE (repo-clamped) block.
    //
    // Both names were checked against every `output_var` in workflows/*.yaml —
    // the shadowing trap that keeps `review` off this context (see above) does
    // not apply: no phase emits `gate` or `timeouts`. `runWorkflow` backfills
    // both for callers that build their own context (resume of an older run,
    // the evals harness).
    gate: runGate as unknown as Record<string, unknown>,
    timeouts: {
      agentSeconds: sandboxTimeouts.agentTimeoutSeconds,
      commandSeconds: sandboxTimeouts.commandTimeoutSeconds,
      untilBashSeconds: sandboxTimeouts.untilBashTimeoutSeconds,
    },
    // Slack-initiated runs need the runner to pause/resume on the thread id,
    // not on owner/repo#N. Passing the override through here keeps the
    // runner's triggerId derivation in one place.
    triggerIdOverride: request.triggerId,
    // Extra workflow-specific args (e.g. mode: scan from cron, or the PR fix
    // payload). These become top-level ctx keys so prompt templates can read
    // them directly via {{failedChecks}} etc.
    ...(request.extra || {}),
  };

  // In server mode, tag the run's config with its artifact identity so the
  // executor's stage-in/harvest seam can locate this run's docs in the store
  // at `<buildAssetsDir>/<owner>/<repo>/<issueKey>/`, plus whether the docs
  // live at the workspace root (relocated) so `hostRepoDirFor` stages/harvests
  // there instead of inside the repo checkout.
  // In repo mode, name the run's own notes dir, so a claude-code phase's notes
  // are published from there alone (never another run's).
  const runConfig: ExecutorConfig =
    config.buildAssets === "server"
      ? {
          ...config,
          buildAssetsKey: { owner, repo, issueKey },
          buildAssetsRelocated,
        }
      : isNotesDir(issueDir)
        ? { ...config, notesDir: issueDir }
        : config;

  try {
    const result = await runWorkflow(
      definition,
      ctx,
      runConfig,
      callbacks,
      db,
      effectiveModels,
      effectiveApproval,
      workflowId,
      effectiveVariants,
      // 10th arg: the repo layer itself, for the per-run asset resolver. The
      // merged config above is already effective; this carries the on-disk
      // layer root the runner appends to the asset stack. Its `approval` is the
      // COMPOSED map, because the runner lays the repo map over the caller's
      // (see `runWorkflowBody`) and the bare repo map would undo the autonomy
      // layers above it.
      withRunApproval(repoConfig, effectiveApproval),
    );

    if (result.success && !result.paused) {
      await db.runs.finishRun(workflowId, "succeeded");
      reapOnSuccess(workflowName, taskId, config);
    } else if (result.backpressure) {
      // k8s ResourceQuota rejected a pod-create: requeue, don't fail. The
      // AdmissionController promotes it again as capacity frees (spec/09-sandbox.md (Concurrency)).
      await db.runs.requeueRunning(workflowId, result.notBefore ? { notBefore: result.notBefore } : {});
      await notify(
        result.notBefore
          ? `\`${workflowName}\` hit its model's usage limit — it'll resume automatically after ${result.notBefore}.`
          : `\`${workflowName}\` is waiting for cluster capacity — it'll start automatically when a slot frees.`,
      );
      return { success: true, queued: true, backpressure: true, phases: result.phases };
    } else if (!result.success && !result.paused) {
      // A run cancelled out from under its runner (the admin cancel, or a
      // superseding review) stops at the next phase boundary and lands here.
      // It already reached its terminal state — and fired its terminal
      // observers — when it was cancelled; re-finishing it `failed` would
      // rewrite that history and conclude its review check a second time.
      if ((await db.runs.getRun(workflowId))?.status !== "cancelled") {
        await db.runs.finishRun(workflowId, "failed", {
          error: result.phases.find((p) => !p.success)?.error || "workflow failed",
        });
      }
    }

    return result;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.runs.finishRun(workflowId, "failed", { error: msg });
    throw err;
  }
}

/**
 * Claim an existing run for this dispatch, or `null` when its scheduler is
 * still executing in this process and the trigger must be a no-op — a second
 * `runWorkflow` on the same run id is the #488 failure.
 *
 * One exception waits instead of refusing: a run whose row says
 * `waiting_approval` has committed its pause and has no phase left to run, but
 * its scheduler is still posting the gate message. An approval that lands in
 * that window must resume the run once the old scheduler returns — refusing it
 * would leave the row `running` with no scheduler at all. The wait has no
 * deadline for the same reason: a slow post must delay the approval, never
 * drop it.
 *
 * After the wait the row decides. Still at `waiting_approval` and live-able
 * (`running` or `paused`) → claim it. Anything else means another dispatch
 * already resumed the run and its scheduler moved it on or finished it, so this
 * one must not start it again.
 */
async function claimExistingRun(
  run: WorkflowRun,
  db: StateDb,
): Promise<{ release: () => void; run: WorkflowRun } | null> {
  let current = run;
  if (run.currentPhase === "waiting_approval" && isRunLive(run.id)) {
    await waitForRunToStop(run.id);
    const now = await db.runs.getRun(run.id);
    if (
      !now ||
      now.currentPhase !== "waiting_approval" ||
      (now.status !== "running" && now.status !== "paused")
    ) {
      return null;
    }
    current = now;
  }
  const release = claimRun(current.id);
  return release ? { release, run: current } : null;
}

/**
 * Short-circuit for a workflow run that already has state. Returns a
 * WorkflowResult to return directly (already complete / rejected / still
 * paused), or `null` to continue into `runWorkflow` for normal resume.
 */
async function handleExistingRun(
  run: WorkflowRun,
  definition: ReturnType<typeof getWorkflow>,
  notify: (msg: string) => Promise<StoredNotice | void>,
  db: StateDb,
): Promise<WorkflowResult | null> {
  // Dedup: a duplicate trigger on an already-queued run must be a no-op.
  // Do NOT fall through to runWorkflow — that would execute it outside the cap.
  if (run.status === "queued") {
    simpleLog.info("Duplicate trigger for queued run — returning queued dedup", {
      runId: run.id,
      workflowName: run.workflowName,
    });
    return { success: true, queued: true, phases: [] };
  }

  // Workflow already completed: currentPhase is a terminal set_phase marker
  // (e.g. "complete") — i.e. not a declared phase, not a generated loop label
  // (`*_fix_N` / `*_recheck_N` / `*_iter_N`), and not the synthetic
  // "waiting_approval" pause marker. Don't re-run.
  if (
    run.currentPhase &&
    run.currentPhase !== "waiting_approval" &&
    !definition.phases.some((p) => p.name === run.currentPhase) &&
    PhaseRef.parse(run.currentPhase).kind === "phase"
  ) {
    await notify(`Workflow \`${run.workflowName}\` is already complete for this trigger.`);
    return {
      success: true,
      phases: [{ phase: "resume", success: true, output: "Already complete" }],
    };
  }

  // Paused awaiting approval — see if a human has responded.
  if (run.status === "paused" && run.currentPhase === "waiting_approval") {
    const pendingApproval = await db.approvals.getPendingForWorkflow(run.id);
    if (pendingApproval?.status === "approved") {
      // Resume is ledger-driven: the runner re-runs from the top and every
      // completed phase skips via `shouldRunPhase` (the executions ledger).
      // No currentPhase manipulation is needed — for an approve gate the
      // gated phase is already `done` so the runner proceeds past it; for a
      // reply gate the loop node resumes from `scratch.iteration`.
      simpleLog.info("Gate response received — resuming", {
        kind: pendingApproval.kind === "reply" ? "reply" : "approval",
        gate: pendingApproval.gate,
        workflowName: run.workflowName,
      });
      await db.runs.setRunning(run.id);
      if (pendingApproval.kind !== "reply") {
        await notify(`**Approval received** — resuming \`${run.workflowName}\`.`);
      }
      return null; // fall through to runWorkflow
    } else if (pendingApproval?.status === "rejected") {
      const reason = pendingApproval.response || "no reason given";
      await db.runs.finishRun(run.id, "failed", { error: `Rejected: ${reason}` });
      await notify(`Workflow \`${run.workflowName}\` was rejected. Reason: ${reason}`);
      return {
        success: false,
        phases: [{ phase: "rejected", success: false, output: `Rejected: ${reason}` }],
      };
    } else {
      await notify(`Workflow \`${run.workflowName}\` is paused, awaiting approval.`);
      return { success: true, phases: [], paused: true };
    }
  }

  // Normal resume — the runner's definition-driven resume takes over.
  simpleLog.info("Resuming", {
    workflowName: run.workflowName,
    triggerId: run.triggerId,
    lastPhase: run.currentPhase,
  });
  return null;
}
