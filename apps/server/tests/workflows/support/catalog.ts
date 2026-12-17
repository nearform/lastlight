/**
 * Workflow-catalog fixtures: a definition with only the metadata the readers
 * look at (classification, chat, policy, assets), and a helper that installs a set of
 * them on top of — or instead of — the built-in ports.
 */

import { z } from "zod";
import {
  defineWorkflow,
  type TriggerMatcher,
  type WorkflowAssets,
  type WorkflowDefinition,
  type WorkflowPolicy,
} from "lastlight-workflow-engine/durable";
import { builtInDurableWorkflows } from "../../../src/workflows/durable/workflows/index.js";
import { resetWorkflowCatalogForTest, setWorkflowCatalog } from "../../../src/workflows/catalog.js";

export interface FixtureSpec {
  name: string;
  classification?: { intent: string; description: string; examples?: string[] };
  chat?: { trigger?: string; summary: string; deflect?: string[]; reply?: string };
  policy?: Partial<WorkflowPolicy>;
  assets?: WorkflowAssets;
  on?: readonly TriggerMatcher[];
}

export function fixtureWorkflow(spec: FixtureSpec): WorkflowDefinition {
  return defineWorkflow({
    name: spec.name,
    version: "1",
    options: z.object({}),
    policy: { gitAccess: "read", workspace: "per-run", ...spec.policy },
    ...(spec.classification ? { classification: spec.classification } : {}),
    ...(spec.chat ? { chat: spec.chat } : {}),
    ...(spec.assets ? { assets: spec.assets } : {}),
    ...(spec.on ? { on: spec.on } : {}),
    async run() {
      return { success: true, summary: "" };
    },
  });
}

/**
 * Install `defs` as the catalog. With `builtIns: true` they layer over the
 * built-in ports (a fixture with a built-in's name replaces it), as
 * `startServer({ durableWorkflows })` does.
 */
export function installCatalog(defs: readonly WorkflowDefinition[], opts: { builtIns?: boolean } = {}): void {
  const names = new Set(defs.map((d) => d.name));
  const base = opts.builtIns ? builtInDurableWorkflows.filter((d) => !names.has(d.name)) : [];
  setWorkflowCatalog([...base, ...defs]);
}

export { resetWorkflowCatalogForTest };
