/**
 * Boot-time checks over the workflow catalog (`./catalog.ts`) and the routes
 * that point into it. Runs once in `startServer`, after the catalog is
 * installed, so a bad overlay `routes:` block or a conflicting workflow fails
 * the boot instead of the first event it meets.
 *
 * These lived in `lastlight-shared`'s `validateAssets` and checked the
 * workflow YAML; they now check the registered definitions, the thing that
 * actually runs.
 */

import { intentToken, RESERVED_CONTROL_INTENTS, type LoggerPort, noopLogger } from "lastlight-workflow-engine";
import type { RouteConfig } from "../config/config.js";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { BUILT_IN_WORKFLOW_ASSETS } from "lastlight-shared";
import { getCrons, getDisabledAssets, resolvePromptPath, resolveSkillPaths } from "./loader.js";
import { listWorkflows } from "./catalog.js";
import { builtInDurableWorkflows } from "./durable/workflows/index.js";

/**
 * Route targets that are IN-PROCESS handlers, not workflows — allowed even
 * though the catalog cannot vouch for them. `build` is deliberately absent:
 * it is a real workflow, validated the normal way.
 */
export const INTERNAL_ROUTE_TARGETS: Readonly<Record<string, ReadonlySet<string>>> = {
  "github.approval_response": new Set(["approval-response"]),
  "github.explore_reply": new Set(["explore-reply"]),
  "slack.approve": new Set(["approval-response"]),
  "slack.reject": new Set(["approval-response"]),
  "slack.reset": new Set(["chat-reset"]),
  "slack.status": new Set(["status-report"]),
  "slack.chat": new Set(["chat"]),
  "slack.explore_reply": new Set(["explore-reply"]),
  "jira.approve": new Set(["approval-response"]),
  "jira.reject": new Set(["approval-response"]),
  "jira.chat": new Set(["chat"]),
  "jira.explore_reply": new Set(["explore-reply"]),
};

/**
 * Route keys whose target MUST be a PR-scoped workflow (`policy.prScoped`).
 *
 * A list of ROUTE KEYS, not of workflow names — that distinction is the whole
 * point. The router's branches are code and cannot be reconfigured; the
 * workflow each one dispatches can be. Remapping one of these to a workflow
 * that is not PR-scoped drops the PR run lock, the per-head-SHA dedup and
 * escalation for it, and every one of those is a REFUSAL, so nothing looks
 * wrong until two agents push the same branch (issue #256).
 *
 * `pr_comment` is deliberately absent: it routes to a conversational workflow
 * that is not, and should not be, PR-scoped.
 */
export const PR_SCOPED_ROUTE_KEYS: ReadonlySet<string> = new Set([
  "github.pr_opened",
  "github.pr_synchronize",
  "github.pr_reopened",
  "github.pr_checks_settled",
  "github.pr_labeled",
  "github.pr_review_requested",
  "github.pr_fix",
  "github.pr_review",
  "slack.review",
  "jira.review",
]);

function routeEntries(routes: RouteConfig): Array<[routeKey: string, target: string]> {
  const out: Array<[string, string]> = [];
  for (const [surface, values] of Object.entries(routes) as Array<[string, Record<string, string> | undefined]>) {
    for (const [routeName, target] of Object.entries(values ?? {})) out.push([`${surface}.${routeName}`, target]);
  }
  return out;
}

/**
 * Classifier intents: each unique across workflows (two owners would make
 * routing ambiguous), never a reserved control intent (the harness owns
 * approve/reject/status/reset/chat), and collision-free as a prompt token
 * (`qa-test` and `qatest` both → QATEST). The base classifier template must
 * exist to compose them into.
 */
function validateClassification(defs: readonly WorkflowDefinition[]): void {
  const controlIntents = new Set<string>(RESERVED_CONTROL_INTENTS);
  const intentOwner = new Map<string, string>();
  const tokenOwner = new Map<string, string>();
  let any = false;
  for (const def of defs) {
    const c = def.classification;
    if (!c) continue;
    any = true;
    if (controlIntents.has(c.intent)) {
      throw new Error(
        `Workflow "${def.name}" classification.intent "${c.intent}" is a reserved control intent (${[...controlIntents].join(", ")})`,
      );
    }
    const prevIntent = intentOwner.get(c.intent);
    if (prevIntent) {
      throw new Error(
        `Workflows "${prevIntent}" and "${def.name}" both claim classifier intent "${c.intent}" — an intent must have exactly one owning workflow`,
      );
    }
    intentOwner.set(c.intent, def.name);
    const token = intentToken(c.intent);
    const prevToken = tokenOwner.get(token);
    if (prevToken) {
      throw new Error(
        `Workflows "${prevToken}" and "${def.name}" derive the same classifier token "${token}" from different intents — rename one classification.intent`,
      );
    }
    tokenOwner.set(token, def.name);
  }
  if (any) {
    try {
      resolvePromptPath("prompts/classifier.md");
    } catch (err: unknown) {
      throw new Error(`Classifier base template prompts/classifier.md: ${(err as Error).message}`);
    }
  }
}

/**
 * Policy combinations no workflow can coherently declare. `prFixShaped` routes
 * a workflow through `handlePrFix`, which reads the `PrState` snapshot only the
 * PR-scoped dispatch gate resolves; `per-target-recreate` means nothing for a
 * workflow whose workspace is not pre-cloned.
 */
function validatePolicy(defs: readonly WorkflowDefinition[]): void {
  for (const def of defs) {
    const p = def.policy;
    if (p.prFixShaped === true && p.prScoped !== true) {
      throw new Error(
        `Workflow "${def.name}" declares prFixShaped but not prScoped — a pr-fix-shaped workflow is ` +
          "dispatched through handlePrFix, which reads the PrState snapshot only the PR-scoped dispatch gate resolves",
      );
    }
    if (p.workspace === "per-target-recreate" && p.prepopulateSynthBranch !== true && p.prepopulatePrHeadRef !== true) {
      throw new Error(
        `Workflow "${def.name}" declares workspace per-target-recreate but no pre-populate source ` +
          "(prepopulateSynthBranch or prepopulatePrHeadRef) — recreate-from-base only means anything " +
          "for a workflow whose workspace is pre-cloned",
      );
    }
  }
}

/** Every route target is an in-process handler or an enabled workflow. */
function validateRouteTargets(routes: RouteConfig, names: ReadonlySet<string>): void {
  const disabled = new Set(getDisabledAssets().workflows);
  for (const [routeKey, target] of routeEntries(routes)) {
    if (target.includes("/") || target.includes("..")) throw new Error(`Unsafe route target for ${routeKey}: ${target}`);
    if (INTERNAL_ROUTE_TARGETS[routeKey]?.has(target)) continue;
    if (names.has(target)) continue;
    if (disabled.has(target)) throw new Error(`Route ${routeKey} targets disabled workflow: ${target}`);
    throw new Error(`Route ${routeKey} targets missing workflow or internal handler: ${target}`);
  }
}

/**
 * Warn — never throw — when a route that dispatches against a pull request
 * targets a workflow that is not PR-scoped. The operator may have a reason;
 * what matters is that the choice is visible.
 */
function warnUnscopedPrRoutes(routes: RouteConfig, defs: readonly WorkflowDefinition[], log: LoggerPort): void {
  for (const [routeKey, target] of routeEntries(routes)) {
    if (!PR_SCOPED_ROUTE_KEYS.has(routeKey)) continue;
    const def = defs.find((d) => d.name === target);
    if (!def || def.policy.prScoped === true) continue;
    log.warn(
      "PR-scoped route targets a workflow that is not PR-scoped — the PR run lock, " +
        "per-head-SHA dedup and escalation will not apply to it",
      { routeKey, target },
    );
  }
}

/**
 * Every enabled `workflow:` cron targets an enabled workflow — otherwise the
 * cron boots fine and only fails on its first tick.
 *
 * A `handler:` cron is deliberately NOT checked here, and cannot be: the
 * host-side handler registry is built at runtime from collaborators that may
 * legitimately be absent (the digest needs a Slack connector), so failing boot
 * on a missing handler would stop a Slack-less deployment from starting at
 * all. `cron/jobs.ts` warns and drops such a cron at registration instead.
 */
function validateCronTargets(names: ReadonlySet<string>): void {
  for (const cron of getCrons()) {
    if (cron.workflow && !names.has(cron.workflow)) {
      throw new Error(`Cron "${cron.name}" targets missing or disabled workflow: ${cron.workflow}`);
    }
  }
}

/**
 * Every prompt and skill an enabled built-in workflow uses resolves through
 * the asset layers and is not disabled — otherwise a `disabled.prompts` /
 * `disabled.skills` entry or a broken overlay boots fine and the run fails
 * mid-way, when the step's asset resolver throws. The YAML dialect got this
 * from walking each phase; a TS port's assets are not data, so the list is
 * `BUILT_IN_WORKFLOW_ASSETS`, the manifest core's
 * `workflow-assets-manifest.test.ts` pins against the port sources.
 *
 * A registered definition that is not the built-in object itself (a test
 * fixture registered through `startServer({ durableWorkflows })`, including
 * one that replaces a built-in of the same name) has no manifest entry that
 * describes it, so it is skipped rather than failed.
 */
function validateWorkflowAssets(defs: readonly WorkflowDefinition[]): void {
  const builtIns = new Set<WorkflowDefinition>(builtInDurableWorkflows);
  for (const def of defs) {
    if (!builtIns.has(def)) continue;
    const refs = Object.hasOwn(BUILT_IN_WORKFLOW_ASSETS, def.name) ? BUILT_IN_WORKFLOW_ASSETS[def.name] : undefined;
    if (!refs) continue;
    for (const prompt of refs.prompts) {
      try {
        resolvePromptPath(prompt);
      } catch (err: unknown) {
        throw new Error(`Workflow "${def.name}" prompt "${prompt}": ${(err as Error).message}`);
      }
    }
    for (const skill of refs.skills) {
      try {
        resolveSkillPaths([skill]);
      } catch (err: unknown) {
        throw new Error(`Workflow "${def.name}" skill "${skill}": ${(err as Error).message}`);
      }
    }
  }
}

export function validateWorkflowCatalog(routes?: RouteConfig, log: LoggerPort = noopLogger): void {
  const defs = listWorkflows();
  const names = new Set(defs.map((d) => d.name));
  validateClassification(defs);
  validatePolicy(defs);
  validateWorkflowAssets(defs);
  validateCronTargets(names);
  if (!routes) return;
  validateRouteTargets(routes, names);
  warnUnscopedPrRoutes(routes, defs, log);
}
