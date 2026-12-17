/**
 * The built-in durable ports (#435), and the registry that layers an
 * overlay's workflows over them (#435 Phase 6, slice 3). `startServer`
 * registers `registeredWorkflows()` on every boot (`bootDurable`); tests and
 * the e2e harness layer fixtures on top through `startServer({ durableWorkflows })`.
 *
 * The built-ins live at `apps/server/workflows/<name>.ts`, beside their
 * prompts and scripts, where an overlay keeps its own, so a fork
 * (`lastlight fork`) sits at the same relative path as the built-in it
 * replaces. They are outside `src/`, which core's `tsc` (rootDir `src`) cannot
 * import from: `tsconfig.workflows.json` compiles them into
 * `dist/builtin-workflows/`, and this module loads them by path when it is
 * first imported (a top-level await), from the sources under tsx and vitest
 * and from `dist/` once built. `tests/workflows/durable/registry.test.ts`
 * pins {@link BUILT_IN_NAMES} to the directory.
 */

import { mergeOptionLayers, type WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { DurableConfigView } from "./config-view.js";

interface Port {
  definition: WorkflowDefinition;
  /** The option layer this port reads from the run's effective config. */
  configLayer(cfg: DurableConfigView): Record<string, unknown>;
}

/** Every built-in, by its file name under `apps/server/workflows/`, in registration order. */
export const BUILT_IN_NAMES = [
  "answer",
  "build",
  "dependabot-ci-fix",
  "dependabot-pr-merge",
  "demo",
  "explore",
  "issue-comment",
  "issue-triage",
  "pr-comment",
  "pr-fix",
  "pr-review",
  "qa-test",
  "repo-health",
  "security-feedback",
  "security-review",
  "ticket-comment",
  "verify",
] as const;

/**
 * Where built-in `name` is: `apps/server/workflows/<name>.ts` when this module
 * runs from source (`src/workflows/durable/registry.ts`), else
 * `dist/builtin-workflows/<name>.js` (beside `dist/workflows/durable/registry.js`).
 */
export function builtInWorkflowUrl(name: string, from: string = import.meta.url): URL {
  return from.endsWith(".ts")
    ? new URL(`../../../workflows/${name}.ts`, from)
    : new URL(`../../builtin-workflows/${name}.js`, from);
}

async function loadBuiltIn(name: string): Promise<Port> {
  const url = builtInWorkflowUrl(name);
  const mod = (await import(url.href)) as Partial<Port>;
  if (!mod.definition || typeof mod.configLayer !== "function") {
    throw new Error(`built-in workflow ${url.pathname} must export definition and configLayer`);
  }
  if (mod.definition.name !== name) {
    throw new Error(`built-in workflow ${url.pathname} defines "${mod.definition.name}", not "${name}"`);
  }
  return mod as Port;
}

const PORTS: readonly Port[] = await Promise.all(BUILT_IN_NAMES.map(loadBuiltIn));

/** Every built-in port's definition. */
export const builtInDurableWorkflows: readonly WorkflowDefinition[] = PORTS.map((p) => p.definition);

/** An overlay workflow module: its definition and, optionally, its option layer. */
export interface OverlayPort {
  definition: WorkflowDefinition;
  configLayer?: (cfg: DurableConfigView) => Record<string, unknown>;
}

let overlay: readonly OverlayPort[] = [];

/**
 * Refuse an overlay set the registry cannot layer: a name defined twice, or a
 * replacement that reuses the built-in's version (runs parked under the
 * built-in would otherwise resume by replaying the overlay's code). Boot
 * ({@link installOverlayWorkflows}) and the evals entry both apply it.
 */
export function checkOverlayPorts(ports: readonly OverlayPort[]): void {
  const names = new Set<string>();
  for (const p of ports) {
    if (names.has(p.definition.name)) throw new Error(`overlay workflow "${p.definition.name}" is defined twice`);
    names.add(p.definition.name);
    const builtIn = PORTS.find((b) => b.definition.name === p.definition.name);
    if (builtIn && builtIn.definition.version === p.definition.version) {
      throw new Error(
        `overlay workflow "${p.definition.name}" replaces the built-in but keeps its version "${p.definition.version}": ` +
          `give the replacement its own version (e.g. "${p.definition.version}-fork.1")`,
      );
    }
  }
}

/**
 * Install the overlay's workflows (`overlay/load.ts`), once at boot before
 * anything reads the registry. A name a built-in has replaces it (decision 1).
 */
export function installOverlayWorkflows(ports: readonly OverlayPort[]): void {
  checkOverlayPorts(ports);
  overlay = [...ports];
}

/** Back to built-ins only. Tests only. */
export function resetOverlayWorkflowsForTest(): void {
  overlay = [];
}

/** The overlay's workflows, as installed. */
export function overlayWorkflows(): readonly OverlayPort[] {
  return overlay;
}

/**
 * Every registered definition: the built-ins, each replaced by an overlay
 * workflow of its name, then the overlay's new ones. `ports` defaults to the
 * installed overlay; the evals entry passes its workspace's own set.
 */
export function registeredWorkflows(ports: readonly OverlayPort[] = overlay): WorkflowDefinition[] {
  const names = new Set(ports.map((p) => p.definition.name));
  return [...builtInDurableWorkflows.filter((d) => !names.has(d.name)), ...ports.map((p) => p.definition)];
}

/**
 * The port's own `configLayer` for `workflow` (the overlay's module when it
 * replaced or added the workflow, else the built-in's), WITHOUT the operator's
 * `workflows.<name>:` block — what boot validates that block over.
 */
export function portConfigLayer(
  workflow: string,
  cfg: DurableConfigView,
  ports: readonly OverlayPort[] = overlay,
): Record<string, unknown> | undefined {
  const port = ports.find((p) => p.definition.name === workflow) ?? PORTS.find((p) => p.definition.name === workflow);
  return port ? port.configLayer?.(cfg) : undefined;
}

/**
 * The config option layer for `workflow`: its port's `configLayer` (the
 * overlay's module when it replaced or added the workflow, else the
 * built-in's), then the operator's `workflows.<name>:` block from config.yaml
 * over it (decision 11). `undefined` when neither exists (a test fixture): the
 * run then gets its schema defaults plus whatever other layers the caller passes.
 * `ports` defaults to the installed overlay, as {@link registeredWorkflows}.
 */
export function configOptionLayer(
  workflow: string,
  cfg: DurableConfigView,
  ports: readonly OverlayPort[] = overlay,
): Record<string, unknown> | undefined {
  const base = portConfigLayer(workflow, cfg, ports);
  const block = cfg.workflows?.[workflow];
  if (!block) return base;
  return mergeOptionLayers([base ?? {}, block]);
}

export type { DurableConfigView };
