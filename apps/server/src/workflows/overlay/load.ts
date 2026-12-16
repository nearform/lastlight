/**
 * The overlay workflow loader (#435 Phase 6, slice 3).
 *
 * `<overlay>/workflows/*.ts` (top level only; a helper module lives in a
 * subdirectory, e.g. `workflows/lib/`, and is reached by a relative import)
 * is imported at boot. Each file `<name>.ts` must export `definition`, built
 * with `defineWorkflow` and named `<name>`, and may export
 * `configLayer(cfg)`, the option layer a built-in port exports. A name a
 * built-in has REPLACES the built-in (decision 1); a new name adds a workflow.
 *
 * Only the operator overlay is ever scanned (decision 12): a managed repo's
 * `.lastlight/` never supplies workflow code.
 *
 * Each workflow's source hash covers its file and every file it reaches by a
 * relative import, so editing a shared helper counts as editing each
 * workflow that imports it (`versions.ts` enforces the version bump).
 */

import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { DurableConfigView } from "../durable/workflows/config-view.js";
import { overlaySourceHash, overlayWorkflowFiles } from "lastlight-shared/overlay-workflow-files";
import { registerOverlayRoot } from "./hooks.js";

export { overlaySourceHash, overlayWorkflowFiles };

/** One loaded overlay workflow. */
export interface OverlayWorkflow {
  definition: WorkflowDefinition;
  /** The module's `configLayer`, when it exports one. */
  configLayer?: (cfg: DurableConfigView) => Record<string, unknown>;
  /** Absolute path of `<overlay>/workflows/<name>.ts`. */
  file: string;
  /** sha256 over the file and its relative imports (see the module comment). */
  hash: string;
}

/** A boot-time problem with one overlay workflow file. */
export class OverlayWorkflowError extends Error {
  constructor(
    readonly file: string,
    problem: string,
  ) {
    super(`${file}: ${problem}`);
    this.name = "OverlayWorkflowError";
  }
}

function isDefinition(value: unknown): value is WorkflowDefinition {
  const d = value as Partial<WorkflowDefinition> | null;
  return (
    !!d &&
    typeof d === "object" &&
    Object.isFrozen(d) &&
    typeof d.name === "string" &&
    typeof d.version === "string" &&
    typeof d.run === "function" &&
    typeof (d.options as { safeParse?: unknown } | undefined)?.safeParse === "function" &&
    !!d.policy &&
    typeof d.policy === "object"
  );
}

/**
 * Import one overlay workflow file. Throws an {@link OverlayWorkflowError}
 * naming the file when it fails to import or does not export a usable
 * definition named after it. The overlay root must already be registered
 * ({@link registerOverlayRoot}).
 */
export async function loadOverlayWorkflowFile(file: string): Promise<OverlayWorkflow> {
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  } catch (err) {
    throw new OverlayWorkflowError(file, `could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
  }
  const name = basename(file, ".ts");
  if (!("definition" in mod)) {
    throw new OverlayWorkflowError(file, "must export `definition` (`export const definition = defineWorkflow({ … })`)");
  }
  if (!isDefinition(mod.definition)) {
    throw new OverlayWorkflowError(
      file,
      "`definition` is not a workflow definition: build it with `defineWorkflow` from `lastlight-workflow-engine/durable`",
    );
  }
  if (mod.definition.name !== name) {
    throw new OverlayWorkflowError(
      file,
      `defines workflow "${mod.definition.name}", but an overlay workflow file must be named after its workflow: ` +
        `rename the file to ${mod.definition.name}.ts or the workflow to "${name}"`,
    );
  }
  if (mod.configLayer !== undefined && typeof mod.configLayer !== "function") {
    throw new OverlayWorkflowError(file, "`configLayer` must be a function `(cfg) => options`");
  }
  return {
    definition: mod.definition,
    ...(mod.configLayer ? { configLayer: mod.configLayer as OverlayWorkflow["configLayer"] } : {}),
    file,
    hash: overlaySourceHash(file),
  };
}

/**
 * Import every overlay workflow under `<overlayDir>/workflows/`. Throws an
 * {@link OverlayWorkflowError} naming the file on the first one that fails to
 * import or does not export a usable definition.
 */
export async function loadOverlayWorkflows(overlayDir: string): Promise<OverlayWorkflow[]> {
  const files = overlayWorkflowFiles(overlayDir);
  if (!files.length) return [];
  registerOverlayRoot(overlayDir);
  const out: OverlayWorkflow[] = [];
  for (const file of files) out.push(await loadOverlayWorkflowFile(file));
  return out;
}
