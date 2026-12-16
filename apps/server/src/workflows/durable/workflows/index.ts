/**
 * The built-in durable ports (#435), and the registry that layers an
 * overlay's workflows over them (#435 Phase 6, slice 3). `startServer`
 * registers `registeredWorkflows()` on every boot (`bootDurable`); tests and
 * the e2e harness layer fixtures on top through `startServer({ durableWorkflows })`.
 */

import { mergeOptionLayers, type WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { DurableConfigView } from "./config-view.js";
import * as answer from "./answer.js";
import * as build from "./build.js";
import * as dependabotCiFix from "./dependabot-ci-fix.js";
import * as dependabotPrMerge from "./dependabot-pr-merge.js";
import * as demo from "./demo.js";
import * as explore from "./explore.js";
import * as issueComment from "./issue-comment.js";
import * as issueTriage from "./issue-triage.js";
import * as prComment from "./pr-comment.js";
import * as prFix from "./pr-fix.js";
import * as prReview from "./pr-review.js";
import * as qaTest from "./qa-test.js";
import * as repoHealth from "./repo-health.js";
import * as securityFeedback from "./security-feedback.js";
import * as securityReview from "./security-review.js";
import * as ticketComment from "./ticket-comment.js";
import * as verify from "./verify.js";

interface Port {
  definition: WorkflowDefinition;
  /** The option layer this port reads from the run's effective config. */
  configLayer(cfg: DurableConfigView): Record<string, unknown>;
}

const PORTS: readonly Port[] = [
  answer,
  build,
  dependabotCiFix,
  dependabotPrMerge,
  demo,
  explore,
  issueComment,
  issueTriage,
  prComment,
  prFix,
  prReview,
  qaTest,
  repoHealth,
  securityFeedback,
  securityReview,
  ticketComment,
  verify,
] as Port[];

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
