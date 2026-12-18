/**
 * Everything the boot refuses without a database (#435 Phase 6, review fix:
 * deploy safety).
 *
 * `startServer` and `lastlight-workflows check` both call
 * {@link runBootChecks}, so a check that passes cannot be followed by a boot
 * that exits 78 for a reason the check could have seen. It is the boot's own
 * sequence, in order:
 *
 * 1. `loadConfig()`: default + overlay `config.yaml` + env, including the
 *    retired `routes:` refusal and every config shape check;
 * 2. the asset layers (`configureWorkflowAssets` + `validateAssets`: an overlay
 *    `workflows/*.yaml`, unsafe `disabled.*` entries);
 * 3. the overlay's TypeScript workflows (`loadOverlayWorkflows`, then
 *    `installOverlayWorkflows`: a duplicate name, a replacement reusing the
 *    built-in's version);
 * 4. the catalog (`setWorkflowCatalog` + `validateWorkflowCatalog`: intent
 *    clashes, policy invariants, declared assets, cron targets, `on:` triggers
 *    including an autonomy stage whose workflow lacks the `autonomyStage`
 *    matcher);
 * 5. the `workflows.<name>:` option blocks.
 *
 * The one boot refusal that needs the database, an overlay workflow edited
 * without a version bump, shares its rule too: `overlayVersionProblems` in
 * `versions.ts`, which the check applies to the running server's stored
 * records when `server update` hands them over.
 *
 * Reads `LASTLIGHT_OVERLAY_DIR` and the environment exactly as boot does, and
 * leaves the process configured as boot would (runtime config, asset layers,
 * catalog, overlay registry): the check runs it in a throwaway process.
 */

import type { LoggerPort } from "lastlight-workflow-engine";
import { noopLogger } from "lastlight-workflow-engine";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { loadConfig } from "../../config/config.js";
import { setWorkflowCatalog } from "../catalog.js";
import { validateWorkflowCatalog } from "../catalog-validate.js";
import { installOverlayWorkflows, registeredWorkflows } from "../durable/registry.js";
import { configureWorkflowAssets, validateAssets } from "../loader.js";
import { validateWorkflowOptionBlocks } from "../workflow-options.js";
import { assertPiWorkflowsRegistered } from "lastlight-shared/pi-config";
import { loadOverlayWorkflows, type OverlayWorkflow } from "./load.js";

/**
 * The registered definitions with a test's fixtures layered on: a fixture with
 * a built-in's name replaces it, any other is added.
 */
export function withTestWorkflows(
  registered: readonly WorkflowDefinition[],
  extra: readonly WorkflowDefinition[] | undefined,
): WorkflowDefinition[] {
  if (!extra?.length) return [...registered];
  const names = new Set(extra.map((d) => d.name));
  return [...registered.filter((d) => !names.has(d.name)), ...extra];
}

/** A refusal from `loadConfig` (config.yaml + env), so the check can point at config.yaml. Same message. */
export class ConfigLoadError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ConfigLoadError";
  }
}

export interface BootChecks {
  config: ReturnType<typeof loadConfig>;
  /** The overlay's TypeScript workflows, loaded and installed. */
  overlay: OverlayWorkflow[];
}

/**
 * Run every DB-free boot refusal. Throws the first one's error (boot logs it
 * and exits 78; the check reports it); returns the loaded config and overlay
 * workflows otherwise.
 */
export async function runBootChecks(
  opts: {
    durableWorkflows?: readonly WorkflowDefinition[];
    log?: LoggerPort;
    /** `false`: the overlay's PR CI, without the deployment's secrets (`loadConfig`'s `requireSecrets`). */
    requireSecrets?: boolean;
  } = {},
): Promise<BootChecks> {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig({ requireSecrets: opts.requireSecrets });
  } catch (err) {
    throw new ConfigLoadError(err);
  }
  configureWorkflowAssets({
    builtInRoot: config.builtInRoot,
    overlayRoot: config.overlayDir,
    disabled: config.disabled,
  });
  validateAssets();
  // The overlay's TypeScript workflows (#435 Phase 6, slice 3): imported from
  // `<overlay>/workflows/*.ts`, each replacing the built-in of its name or
  // adding a workflow. Only the operator overlay is scanned.
  const overlay = config.overlayDir ? await loadOverlayWorkflows(config.overlayDir) : [];
  installOverlayWorkflows(overlay);
  // The registered definitions are what routes, classifies and scopes a run
  // (#435 Phase 3, slice 4): install them before anything reads the catalog.
  const registered = withTestWorkflows(registeredWorkflows(), opts.durableWorkflows);
  setWorkflowCatalog(registered);
  validateWorkflowCatalog(opts.log ?? noopLogger);
  validateWorkflowOptionBlocks(config.workflows, registered);
  // `pi.workflows.<name>` (the per-workflow pi overrides) must name a
  // registered workflow, like `workflows.<name>` above.
  if (config.pi) assertPiWorkflowsRegistered(config.pi, registered.map((d) => d.name));
  return { config, overlay };
}
