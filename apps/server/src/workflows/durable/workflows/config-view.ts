/**
 * The slice of a run's EFFECTIVE config a port's options are resolved from
 * (#435 decision 20). Built once at dispatch, with the repo's `.lastlight/`
 * layer already folded in, and handed to each port's `configLayer`. Ports
 * never read config themselves: no `getRuntimeConfig` under this directory.
 */

import type { FixConfig, GateConfig, ModelConfig, ReviewConfig, VariantConfig } from "../../../config/config.js";
import type { AutonomyMergeContext } from "../../run-approval.js";

export interface DurableConfigView {
  models: ModelConfig;
  variants: VariantConfig;
  /**
   * The run's effective approval map: operator ⊕ repo `approval:`, then for an
   * autonomous run the stage's gates and the repo's `autonomy.gates`
   * (`effectiveRunApproval`). A gate is on only when its leaf is `true`.
   */
  approval?: Record<string, boolean>;
  /** The effective (repo-clamped) build/test gate budget (#385). */
  gate?: GateConfig;
  /** The dispatch crossed the build gate as an autonomous stage dispatch. */
  autonomous?: boolean;
  /** The stage's merge policy for THIS dispatch (`resolveAutonomyMerge`). */
  autonomyMerge?: AutonomyMergeContext;
  /** The effective (repo-clamped) `fix:` block (#251): the fix loop's budgets. */
  fix?: FixConfig;
  /**
   * A fix-shaped dispatch whose PR has deferred on `flaky` `fix.maxFlakyDeferrals`
   * times (`isFlakyPromoted`): this run treats `flaky` as reproducible.
   * (The model escalation is already folded into `models`.)
   */
  flakyPromoted?: boolean;
  /**
   * The effective (repo-clamped) `review:` block (#252): what pr-review reads
   * at run time (triage, the analysis switch, the post's stale guard). The
   * dispatch-time parts (`trigger` gate, `postsCheck`) are read at dispatch.
   */
  review?: ReviewConfig;
  /**
   * `explore.defaultRepo` (env `EXPLORE_DEFAULT_REPO`): where a Slack-started
   * `explore` files its spec. Operator-only (not a repo-layer key).
   */
  exploreDefaultRepo?: string;
  /**
   * The operator's `workflows.<name>:` blocks from config.yaml (#435 Phase 6,
   * decision 11), validated at boot against each workflow's `options`.
   * `configOptionLayer` lays a workflow's block over its `configLayer`; a
   * port never reads it. Operator-only (a repo's `.lastlight/` cannot set it).
   */
  workflows?: Readonly<Record<string, Record<string, unknown>>>;
}

/**
 * A phase's model, the rule every port's `configLayer` applies (the deleted
 * YAML engine's `resolveModelVariant`, kept so model keys mean what they did):
 *
 *   `{{models.<template>}}` || models.<phase> || models.default
 *     || (with a fallback task) models.<fallback> || ""
 *
 * `template` is the key the YAML's `model:` names (`undefined` when the phase
 * declares none), `phase` the YAML phase name (the engine's task key), and
 * `fallback` the second task the reviewer loop's fix turn passes
 * (`<phase>_fix`, then `<phase>`). Empty = the executor's default.
 */
export function modelFor(cfg: Pick<DurableConfigView, "models">, template: string | undefined, phase: string, fallback?: string): string {
  return yamlResolve(cfg.models, template, phase, fallback);
}

/** {@link modelFor} over `variants` (the YAML's `variant:`; most phases declare none, so `template` is `undefined`). */
export function variantFor(cfg: Pick<DurableConfigView, "variants">, template: string | undefined, phase: string, fallback?: string): string {
  return yamlResolve(cfg.variants, template, phase, fallback);
}

function yamlResolve(map: Record<string, string | undefined>, template: string | undefined, phase: string, fallback: string | undefined): string {
  // `resolveModel(map, task)` is `map[task] || map.default`; the fallback's
  // own default is the same `map.default`, already tried.
  return (template ? map[template] : undefined) || map[phase] || map.default || (fallback ? map[fallback] : undefined) || "";
}
