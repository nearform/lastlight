/**
 * A run's per-repository config layer (issue #180): resolve it once at the
 * dispatch choke point, project it into the record persisted on the run row,
 * and restore it from that record on every execution of a durable run
 * (`durable/repo-assets.ts`). `dispatchWorkflow` (`src/server.ts`) resolves
 * it; evals use it too.
 */
import { existsSync } from "fs";
import type { DisabledConfig, NotificationsConfig } from "lastlight-shared/config-types";
import {
  defaultDependenciesConfig,
  defaultFixConfig,
  defaultReviewConfig,
  effectiveGate,
  getGateConfig,
  getRuntimeConfig,
  withReviewDurations,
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
  sanitizeRepoConfigLayer,
  type RepoConfigBase,
  type RepoConfigSources,
  type RepoConfigWarning,
  type RepoLayer,
} from "../config/repo-config.js";
import { logger } from "../logging/logger.js";

const repoConfigLog = logger("repo-config");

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
   * The repo's sandbox profile choice (issue #179), a name only. Resolved
   * against the operator's profiles at dispatch (`resolveSandboxProfile`), where
   * an unknown name is dropped with a warning. Undefined when the repo chose none.
   */
  sandbox?: string;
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
      ...(resolved.merged.sandbox ? { sandbox: resolved.merged.sandbox } : {}),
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
    /** The repo's `sandbox:` profile choice — always the repo's own, like `services`. */
    sandbox?: string;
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
      sandbox: cfg.sandbox,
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
   * True when the run recorded repo assets but the operator's policy no longer
   * allows them (`repoConfig.enabled` or `allowAssets` turned off): the caller
   * must not reuse anything composed from them either (the agent-context
   * snapshot).
   */
  assetsRevoked?: boolean;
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
export function operatorFix(): FixConfig {
  return getRuntimeConfig()?.fix ?? defaultFixConfig();
}
export function operatorDependencies(): DependenciesConfig {
  return getRuntimeConfig()?.dependencies ?? defaultDependenciesConfig();
}
export function operatorReview(): ReviewConfig {
  return getRuntimeConfig()?.review ?? defaultReviewConfig();
}
function operatorGate(): GateConfig {
  return getGateConfig();
}

/** Every policy leaf a repo could have won, so the re-clamp drops only by direction. */
const POLICY_BLOCK_KEYS = ["fix", "dependencies", "review"];

/**
 * The `fix:` / `dependencies:` / `review:` leaves a run recorded (the ones the
 * repo won at dispatch), re-clamped against the operator's blocks NOW with
 * the same sanitizers dispatch used (`sanitizeRepoConfigLayer`): a leaf the
 * operator has since made looser than allowed is dropped, so the operator's
 * current, tighter value applies; a leaf still within bounds is kept. So a
 * ceiling lowered while a run waited still binds it, and a ceiling raised
 * changes nothing.
 */
export function clampRepoPolicyLeaves(
  applied: { fix?: Record<string, unknown>; dependencies?: Record<string, unknown>; review?: Record<string, unknown> },
  operator: { fix: FixConfig; dependencies: DependenciesConfig; review: ReviewConfig },
): { fix: Partial<FixConfig>; dependencies: Partial<DependenciesConfig>; review: Partial<ReviewConfig> } {
  const raw: Record<string, unknown> = {};
  if (applied.fix) raw.fix = applied.fix;
  if (applied.dependencies) raw.dependencies = applied.dependencies;
  if (applied.review) raw.review = applied.review;
  if (Object.keys(raw).length === 0) return { fix: {}, dependencies: {}, review: {} };
  const base: RepoConfigBase = { value: { ...operator } as unknown as Record<string, unknown>, sources: {} };
  const { layer } = sanitizeRepoConfigLayer(raw, { ...repoConfigPolicy(), allowKeys: POLICY_BLOCK_KEYS }, base);
  return {
    fix: (layer.fix ?? {}) as Partial<FixConfig>,
    dependencies: (layer.dependencies ?? {}) as Partial<DependenciesConfig>,
    review: (layer.review ?? {}) as Partial<ReviewConfig>,
  };
}

/** Whether `key` (or a leaf under it) is in the policy's `allowKeys`. */
function keyAllowed(key: string, allowKeys: readonly string[]): boolean {
  return allowKeys.some((a) => a === key || a.startsWith(`${key}.`) || key.startsWith(`${a}.`));
}

/**
 * The leaves a run recorded (`applied`, the ones the repo won at dispatch),
 * re-checked against the operator's `repoConfig` policy NOW: nothing when the
 * policy is disabled; otherwise the model, variant, approval, autonomy-gate,
 * disabled, notification and sandbox leaves go back through the same
 * sanitizer dispatch used (`allowKeys`, `allowedModels`), and a block whose
 * key is no longer allowed is dropped. The fix / dependencies / review / gate
 * leaves that survive are re-clamped against the operator's blocks by the
 * caller, and the services keep the bounds frozen with them.
 *
 * So an operator who narrows or disables repo config while a run is queued,
 * parked or retried takes the repo's authority away from that run too.
 */
export function appliedUnderCurrentPolicy(
  applied: RepoConfigRunRecord["applied"],
  policy: RepoConfigPolicy = repoConfigPolicy(),
): RepoConfigRunRecord["applied"] {
  if (!policy.enabled) return {};
  const raw: Record<string, unknown> = {};
  if (applied.models) raw.models = applied.models;
  if (applied.variants) raw.variants = applied.variants;
  if (applied.approval) raw.approval = applied.approval;
  if (applied.autonomyGates) raw.autonomy = { gates: applied.autonomyGates };
  if (applied.disabled) raw.disabled = applied.disabled;
  if (applied.notifications && "slack.channel" in applied.notifications) {
    raw.notifications = { slack: { channel: applied.notifications["slack.channel"] } };
  }
  if (applied.sandbox) raw.sandbox = applied.sandbox;
  const { layer } = sanitizeRepoConfigLayer(raw, policy, { value: {}, sources: {} });
  const slack = (layer.notifications as { slack?: Record<string, unknown> } | undefined)?.slack;
  const allowed = (key: string) => keyAllowed(key, policy.allowKeys);
  const out: RepoConfigRunRecord["applied"] = {
    models: layer.models as Record<string, string> | undefined,
    variants: layer.variants as Record<string, string> | undefined,
    approval: layer.approval as Record<string, boolean> | undefined,
    autonomyGates: (layer.autonomy as { gates?: Record<string, boolean> } | undefined)?.gates,
    disabled: layer.disabled as Partial<Record<keyof DisabledConfig, string[]>> | undefined,
    notifications: slack && "channel" in slack ? { "slack.channel": slack.channel } : undefined,
    sandbox: typeof layer.sandbox === "string" ? layer.sandbox : undefined,
    fix: allowed("fix") ? applied.fix : undefined,
    dependencies: allowed("dependencies") ? applied.dependencies : undefined,
    review: allowed("review") ? applied.review : undefined,
    gate: allowed("gate") ? applied.gate : undefined,
    services: allowed("services") ? applied.services : undefined,
    serviceBounds: allowed("services") ? applied.serviceBounds : undefined,
  };
  for (const key of Object.keys(out) as Array<keyof typeof out>) if (out[key] === undefined) delete out[key];
  return out;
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
 * *continuing* a run rather than starting one: every execution of a durable
 * run, the first one included (`durable/repo-assets.ts`).
 *
 * Why restore instead of re-resolving: an execution after a park, a restart or
 * an admission promotion is a continuation of a run that already executed
 * steps under a specific config. Re-reading `.lastlight/` from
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
  // Only what the operator's policy still allows NOW (`appliedUnderCurrentPolicy`).
  const policy = repoConfigPolicy();
  const applied = appliedUnderCurrentPolicy(record.applied ?? {}, policy);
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
  // The repo's leaves, RE-CLAMPED against the operator's current blocks
  // (`clampRepoPolicyLeaves`): a leaf still within bounds reproduces the
  // original effective policy, and a budget the operator has since tightened
  // below it binds the resumed run instead.
  const operatorBlocks = {
    fix: options.fix ?? operatorFix(),
    dependencies: options.dependencies ?? operatorDependencies(),
    review: options.review ?? operatorReview(),
  };
  const clamped = clampRepoPolicyLeaves(applied, operatorBlocks);
  const fix: FixConfig = { ...operatorBlocks.fix, ...clamped.fix };
  const dependencies: DependenciesConfig = { ...operatorBlocks.dependencies, ...clamped.dependencies };
  const review: ReviewConfig = { ...operatorBlocks.review, ...clamped.review };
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
  // The repo's prompts, skills and agent context only while the operator
  // still lets a repo ship them.
  const assetsRevoked = record.assets.length > 0 && !(policy.enabled && policy.allowAssets);
  if (assetsRevoked) {
    repoConfigLog.info("Repo assets are no longer allowed; the run continues on the operator's", { repo: record.repo });
  } else if (record.assets.length > 0) {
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
      ...(applied.sandbox ? { sandbox: applied.sandbox } : {}),
      sources: {
        models: sourcesOf(models, applied.models),
        variants: sourcesOf(variants, applied.variants),
        disabled: disabledSources,
        approval: sourcesOf(approval, applied.approval),
        autonomy: Object.fromEntries(Object.keys(autonomyGates).map((gate) => [`gates.${gate}`, "repo" as const])),
        fix: sourcesOf(fix as unknown as Record<string, unknown>, clamped.fix),
        dependencies: sourcesOf(dependencies as unknown as Record<string, unknown>, clamped.dependencies),
        review: sourcesOf(review as unknown as Record<string, unknown>, clamped.review),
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
    ...(assetsRevoked ? { assetsRevoked } : {}),
  };
}
