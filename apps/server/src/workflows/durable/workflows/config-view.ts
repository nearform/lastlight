/**
 * The slice of a run's EFFECTIVE config a port's options are resolved from
 * (#435 decision 20). Built once at dispatch, with the repo's `.lastlight/`
 * layer already folded in, and handed to each port's `configLayer`. Ports
 * never read config themselves: no `getRuntimeConfig` under this directory.
 */

import type { ModelConfig, VariantConfig } from "../../../config/config.js";

export interface DurableConfigView {
  models: ModelConfig;
  variants: VariantConfig;
}
