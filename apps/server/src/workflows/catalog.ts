/**
 * The workflow catalog: what the harness knows ABOUT its workflows (#435
 * Phase 3, slice 4).
 *
 * Routing, the classifier and chat prompts, the trigger table, the PR run
 * lock's span and the per-workflow target policy all ask the same questions —
 * which workflows exist, which one claims an intent, what is its policy. They
 * used to read the workflow YAML through the loader, long after the YAML had
 * stopped being what runs. Every answer now comes from the registered durable
 * definitions (`classification`, `chat`, `policy`), the same objects the
 * runtime executes, so a workflow is routed exactly as it runs.
 *
 * The set is the built-in ports until `startServer` installs its own
 * (`setWorkflowCatalog`, the built-ins plus any test fixtures). An operator's
 * `disabled.workflows` hides a workflow here as the loader hid its YAML: it is
 * not classified, routed, listed or advertised.
 */

import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { builtInDurableWorkflows } from "./durable/workflows/index.js";
import { getAssetVersion, getDisabledAssets } from "./loader.js";

let installed: readonly WorkflowDefinition[] | null = null;
let installs = 0;

/**
 * Install the registered definitions. `startServer` calls it once at boot with
 * the runtime's own set, before anything routes.
 */
export function setWorkflowCatalog(definitions: readonly WorkflowDefinition[]): void {
  installed = [...definitions].sort((a, b) => a.name.localeCompare(b.name));
  installs++;
}

/** Back to the built-ins. Tests only. */
export function resetWorkflowCatalogForTest(): void {
  installed = null;
  installs++;
}

function registered(): readonly WorkflowDefinition[] {
  // Read lazily: the built-in ports import half of core, and this module is
  // imported by modules they import, so nothing here may touch them at load.
  installed ??= [...builtInDurableWorkflows].sort((a, b) => a.name.localeCompare(b.name));
  return installed;
}

/**
 * Changes whenever the answer to any catalog question might: a new install,
 * or a reconfigured asset stack (`disabled.workflows`). Callers memoise on it.
 */
export function catalogVersion(): string {
  return `${installs}:${getAssetVersion()}`;
}

/** Every enabled workflow, by name. */
export function listWorkflows(): readonly WorkflowDefinition[] {
  const disabled = new Set(getDisabledAssets().workflows);
  return registered().filter((d) => !disabled.has(d.name));
}

/** The enabled workflow of that name, if any. */
export function findWorkflow(name: string): WorkflowDefinition | undefined {
  return listWorkflows().find((d) => d.name === name);
}

/**
 * The enabled workflow that claims a classifier intent via its
 * `classification.intent`, if any. Backs the router's data-driven fallback and
 * the trigger table; undefined for control intents and unclaimed tokens.
 */
export function workflowByIntent(intent: string): WorkflowDefinition | undefined {
  return listWorkflows().find((d) => d.classification?.intent === intent);
}
