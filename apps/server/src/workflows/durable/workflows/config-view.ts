/**
 * The slice of a run's EFFECTIVE config a port's options are resolved from
 * (#435 decision 20). Built once at dispatch, with the repo's `.lastlight/`
 * layer already folded in, and handed to each port's `configLayer`. Ports
 * never read config themselves: no `getRuntimeConfig` under this directory.
 */

import type { GateConfig, ModelConfig, VariantConfig } from "../../../config/config.js";
import type { AutonomyMergeContext } from "../../simple.js";

export interface DurableConfigView {
  models: ModelConfig;
  variants: VariantConfig;
  /**
   * The run's effective approval map: the operator's (or the repo layer's
   * add-only merge) plus the autonomy stage's gates from the build gate
   * (`effectiveRunApproval`). A gate is on only when its leaf is `true`.
   */
  approval?: Record<string, boolean>;
  /** The effective (repo-clamped) build/test gate budget (#385). */
  gate?: GateConfig;
  /** The dispatch crossed the build gate as an autonomous stage dispatch. */
  autonomous?: boolean;
  /** The stage's merge policy for THIS dispatch (`resolveAutonomyMerge`). */
  autonomyMerge?: AutonomyMergeContext;
}
