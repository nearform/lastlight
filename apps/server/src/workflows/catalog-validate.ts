/**
 * Boot-time checks over the workflow catalog (`./catalog.ts`). Runs once in
 * `startServer`, after the catalog is installed, so a conflicting workflow or
 * a bad `on:` trigger fails the boot instead of the first event it meets.
 * (The `routes:` config these once also checked is retired, #435 Phase 6.)
 *
 * These lived in `lastlight-shared`'s `validateAssets` and checked the
 * workflow YAML; they now check the registered definitions, the thing that
 * actually runs.
 */

import { intentToken, RESERVED_CONTROL_INTENTS, type LoggerPort, noopLogger } from "lastlight-workflow-engine";
import { getAutonomyConfig, stageWorkflow } from "../config/config.js";
import {
  isCommandMatcher,
  isEventMatcher,
  isIntentMatcher,
  matcherEvents,
  matcherIntents,
  type TriggerEventType,
  type WorkflowDefinition,
} from "lastlight-workflow-engine/durable";
import { getCrons, getDisabledAssets, resolvePromptPath, resolveSkillPaths } from "./loader.js";
import { listWorkflows } from "./catalog.js";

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
 * Every prompt and skill an enabled workflow declares (`definition.assets`,
 * #435 Phase 6 decision 9) resolves through the asset layers and is not
 * disabled — otherwise a `disabled.prompts` / `disabled.skills` entry or a
 * broken overlay boots fine and the run fails mid-way, when the step's asset
 * resolver throws. Every built-in declares its assets
 * (`workflow-assets-manifest.test.ts` pins each declaration against its
 * source); a workflow that declares none (a test fixture) is skipped.
 */
function validateWorkflowAssets(defs: readonly WorkflowDefinition[]): void {
  for (const def of defs) {
    const refs = def.assets;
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

/** Event types that dispatch against a pull request (a matcher on one should target a PR-scoped workflow). */
const PR_EVENTS: ReadonlySet<TriggerEventType> = new Set<TriggerEventType>([
  "pr.opened",
  "pr.synchronize",
  "pr.reopened",
  "pr.labeled",
  "pr.review_requested",
  "pr.checks_failed",
  "pr.checks_passed",
  "pr.checks_settled",
]);
const LABEL_EVENTS: ReadonlySet<TriggerEventType> = new Set<TriggerEventType>(["issue.labeled", "pr.labeled"]);

/**
 * The enabled workflows' `on:` triggers (#435 Phase 6, slice 2), beyond the
 * shape checks `defineWorkflow` already ran on each:
 *
 * - error: a `label` on an event matcher that names no `*.labeled` event (it
 *   could never match);
 * - error: an autonomy stage whose workflow is missing or disabled (as a
 *   cron's target is), so entering the stage would run nothing;
 * - error: an autonomy stage whose workflow is enabled but does not react to
 *   the stage's label (`{ event: "issue.labeled", guard: autonomyStage }`), so
 *   entering the stage would run nothing;
 * - warning: an intent matcher naming an intent the classifier never emits (no
 *   enabled workflow's `classification.intent`, not a control intent, not `*`);
 * - warning: a pull-request event matcher on a workflow that is not PR-scoped
 *   (no PR run lock, per-head-SHA dedup or escalation for it);
 * - warning: one `@bot <verb>` on one surface declared by several workflows
 *   when any of them has no guard (all of them would run);
 * - warning: an `issue.labeled` / `pr.labeled` matcher with no guard (the
 *   router never shows it a label the bot itself added).
 */
export function validateTriggers(defs: readonly WorkflowDefinition[], log: LoggerPort = noopLogger): void {
  const classifiable = new Set<string>([...RESERVED_CONTROL_INTENTS, "*"]);
  for (const def of defs) if (def.classification) classifiable.add(def.classification.intent);
  const commands = new Map<string, Array<{ workflow: string; guarded: boolean }>>();

  for (const def of defs) {
    for (const [i, m] of (def.on ?? []).entries()) {
      const where = `Workflow "${def.name}" on[${i}]`;
      if (isEventMatcher(m)) {
        const events = matcherEvents(m);
        if (m.label !== undefined && !events.some((e) => LABEL_EVENTS.has(e))) {
          throw new Error(`${where}: label "${m.label}" needs an issue.labeled or pr.labeled event to match`);
        }
        const labelEvents = events.filter((e) => LABEL_EVENTS.has(e));
        if (labelEvents.length > 0 && m.guard === undefined) {
          log.warn(
            "A label trigger has no guard — it runs on every matching label a person adds, and never on a label " +
              "the bot itself adds (a guard that handles senderIsBot opts in)",
            { workflow: def.name, events: labelEvents, ...(m.label !== undefined ? { label: m.label } : {}) },
          );
        }
        const prEvents = events.filter((e) => PR_EVENTS.has(e));
        if (prEvents.length > 0 && def.policy.prScoped !== true) {
          log.warn(
            "A pull-request trigger targets a workflow that is not PR-scoped — the PR run lock, " +
              "per-head-SHA dedup and escalation will not apply to it",
            { workflow: def.name, events: prEvents },
          );
        }
      } else if (isCommandMatcher(m)) {
        for (const surface of m.in ?? ["issue", "pr"]) {
          const key = `${m.command} on ${surface}`;
          commands.set(key, [...(commands.get(key) ?? []), { workflow: def.name, guarded: m.guard !== undefined }]);
        }
      } else if (isIntentMatcher(m)) {
        for (const intent of matcherIntents(m)) {
          if (classifiable.has(intent)) continue;
          log.warn("An intent trigger names an intent the classifier never emits — no enabled workflow classifies it", {
            workflow: def.name,
            intent,
          });
        }
      }
    }
  }

  for (const [key, owners] of commands) {
    if (owners.length < 2 || owners.every((o) => o.guarded)) continue;
    log.warn("Several workflows react to one @bot command and not all are guarded — every match runs", {
      command: key,
      workflows: owners.map((o) => o.workflow),
    });
  }

  const byName = new Map(defs.map((d) => [d.name, d]));
  for (const [stage, cfg] of Object.entries(getAutonomyConfig().stages)) {
    const target = byName.get(stageWorkflow(cfg));
    // Worded as `validateCronTargets` words a cron's: entering the stage would
    // move its labels and run nothing.
    if (!target) {
      throw new Error(
        `Autonomy stage "${stage}" targets missing or disabled workflow: ${stageWorkflow(cfg)} — ` +
          `enable the workflow, or drop the stage (an empty autonomy.stages.${stage}.enter)`,
      );
    }
    const reacts = (target.on ?? []).some(
      (m) => isEventMatcher(m) && matcherEvents(m).includes("issue.labeled") && m.guard?.guardName === "autonomyStage",
    );
    if (!reacts) {
      throw new Error(
        `Autonomy stage "${stage}" dispatches workflow "${target.name}", which does not react to its label — ` +
          `add { event: "issue.labeled", guard: autonomyStage } to its on: (autonomyStage from lastlight-core/workflows)`,
      );
    }
  }
}

export function validateWorkflowCatalog(log: LoggerPort = noopLogger): void {
  const defs = listWorkflows();
  const names = new Set(defs.map((d) => d.name));
  validateClassification(defs);
  validatePolicy(defs);
  validateWorkflowAssets(defs);
  validateCronTargets(names);
  validateTriggers(defs, log);
}
