/**
 * The built-in durable ports (#435 Phase 2). DORMANT: nothing registers these
 * with `startServer` until the cut-over (Phase 3). Tests and the e2e harness
 * pass them in through `startServer({ durableWorkflows })`.
 */

import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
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
import * as verify from "./verify.js";

interface Port {
  definition: WorkflowDefinition;
  /** The option layer this port reads from the run's effective config. */
  configLayer(cfg: DurableConfigView): Record<string, unknown>;
  /**
   * Why this port cannot run under `cfg` yet, or undefined. Checked at
   * dispatch before anything is created, so a config the port does not
   * support yet refuses loudly instead of running a different path.
   */
  dispatchRefusal?(cfg: DurableConfigView): string | undefined;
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
  verify,
] as Port[];

/** Every built-in port's definition. */
export const builtInDurableWorkflows: readonly WorkflowDefinition[] = PORTS.map((p) => p.definition);

/**
 * The config option layer for `workflow`, or `undefined` for a workflow with
 * no built-in port (a test fixture, a future overlay workflow): it then runs
 * on its schema defaults plus whatever other layers the caller passes.
 */
export function configOptionLayer(workflow: string, cfg: DurableConfigView): Record<string, unknown> | undefined {
  return PORTS.find((p) => p.definition.name === workflow)?.configLayer(cfg);
}

/** Why `workflow`'s port refuses to run under `cfg` (see {@link Port.dispatchRefusal}), or undefined. */
export function durableDispatchRefusal(workflow: string, cfg: DurableConfigView): string | undefined {
  return PORTS.find((p) => p.definition.name === workflow)?.dispatchRefusal?.(cfg);
}

export type { DurableConfigView };
