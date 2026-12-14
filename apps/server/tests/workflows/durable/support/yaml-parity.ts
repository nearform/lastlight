/**
 * The YAML-parity checks every durable port shares (#435 Phase 2): a port
 * replaces a `workflows/<name>.yaml`, and until the cut-over the router, the
 * checklist reporter and the dispatch policy lookups still read the YAML. So
 * what the YAML declares and the port must agree on is pinned here once:
 *
 * - routing (`classification`, `chat`), verbatim;
 * - the checklist: `stepsFromPhases(yaml)` when the YAML has
 *   `status_checklist`, none otherwise;
 * - the dispatch policy: `git_access`, `workspace` (`per-run` when absent),
 *   `pr_scoped`, `pr_fix_shaped`, both `prepopulate_*` flags, and issue-thread
 *   enrichment (`ISSUE_THREAD_WORKFLOWS`, the YAML branch's name set);
 * - each phase's `messages:` block (`on_start` / `on_success` / `on_failure` /
 *   `on_skipped_done`) against the port's {@link PhaseMessages};
 * - each loop's bound against the option default it becomes;
 * - every model and variant option against the YAML engine's own resolution
 *   (`renderTemplate` of the phase's `model:` / `variant:`, then
 *   `resolveModel` / `resolveVariant` of the phase name, then the reviewer
 *   loop's fallback task), over every combination of the keys involved, and
 *   `configOptionLayer(name)` being that `configLayer`.
 *
 * Port-specific facts (prompts, skills, markers, rules, gates) stay in each
 * port's test.
 */
import { expect } from "vitest";
import { renderTemplate, type TemplateContext } from "lastlight-workflow-engine";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { getWorkflow } from "#src/workflows/loader.js";
import { stepsFromPhases } from "#src/notify/model.js";
import { resolveModel, resolveVariant, type ModelConfig, type VariantConfig } from "#src/config/config.js";
import { ISSUE_THREAD_WORKFLOWS } from "#src/engine/issue-dispatch.js";
import { configOptionLayer } from "#src/workflows/durable/workflows/index.js";
import type { DurableConfigView } from "#src/workflows/durable/workflows/config-view.js";
import type { PhaseMessages } from "#src/workflows/durable/lib/phase-notes.js";

/** The option keys one YAML phase's model and variant land in. */
export interface PhaseModelOptions {
  phase: string;
  model: string;
  variant: string;
  /** The phase's reviewer-loop fix turn (`fix_model` / `fix_variant`, task `<phase>_fix`, falling back to `<phase>`). */
  loopFix?: boolean;
}

export interface YamlParitySpec {
  definition: WorkflowDefinition;
  configLayer: (cfg: DurableConfigView) => Record<string, unknown>;
  /** Every model/variant option pair the port carries, by the YAML phase it stands for. */
  models: PhaseModelOptions[];
  /** Per YAML phase, the port's messages. A phase not listed must declare none of the four. */
  messages?: Record<string, PhaseMessages>;
  /** Per YAML phase, the option default its `loop.max_cycles` / `generic_loop.max_iterations` became. */
  loops?: Record<string, number>;
}

const MESSAGE_KEYS = [
  ["on_start", "onStart"],
  ["on_success", "onSuccess"],
  ["on_failure", "onFailure"],
  ["on_skipped_done", "onSkippedDone"],
] as const;

function fourMessages(m: Record<string, unknown> | undefined, from: 0 | 1): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of MESSAGE_KEYS) {
    const v = m?.[pair[from]];
    if (v !== undefined) out[pair[0]] = v;
  }
  return out;
}

/** `{{models.<key>}}` → `<key>`. */
function templateKey(template: string | undefined, map: "models" | "variants"): string | undefined {
  return template?.match(new RegExp(`^\\{\\{${map}\\.([\\w-]+)\\}\\}$`))?.[1];
}

/** Every subset of `keys`, each present key mapped to a distinct value. */
function shapes(keys: readonly string[], prefix: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (let mask = 0; mask < 1 << keys.length; mask++) {
    const shape: Record<string, string> = {};
    keys.forEach((k, i) => {
      if (mask & (1 << i)) shape[k] = `${prefix}/${k}`;
    });
    out.push(shape);
  }
  return out;
}

export function expectYamlParity(name: string, spec: YamlParitySpec): void {
  const yaml = getWorkflow(name);
  const { definition } = spec;

  // Routing.
  expect(definition.classification, "classification").toEqual(yaml.classification);
  expect(definition.chat, "chat").toEqual(yaml.chat);

  // The checklist.
  if (yaml.status_checklist) {
    expect(definition.checklist?.steps, "checklist").toEqual(stepsFromPhases(yaml).map(({ key, label }) => ({ key, label })));
  } else {
    expect(definition.checklist, "checklist").toBeUndefined();
  }

  // The dispatch policy.
  expect(definition.policy, "policy").toEqual({
    gitAccess: yaml.git_access,
    workspace: yaml.workspace ?? "per-run",
    prScoped: yaml.pr_scoped || undefined,
    prFixShaped: yaml.pr_fix_shaped || undefined,
    prepopulateSynthBranch: yaml.prepopulate_synth_branch || undefined,
    prepopulatePrHeadRef: yaml.prepopulate_pr_head_ref || undefined,
    enrichIssueThread: ISSUE_THREAD_WORKFLOWS.has(name) || undefined,
  });

  // Messages, phase by phase.
  for (const phase of yaml.phases) {
    const port = spec.messages?.[phase.name];
    expect(fourMessages(phase.messages as Record<string, unknown> | undefined, 0), `${phase.name} messages`).toEqual(
      fourMessages(port as Record<string, unknown> | undefined, 1),
    );
  }

  // Loop bounds.
  for (const [phaseName, bound] of Object.entries(spec.loops ?? {})) {
    const phase = yaml.phases.find((p) => p.name === phaseName);
    const declared = phase?.loop?.max_cycles ?? phase?.generic_loop?.max_iterations;
    const value = typeof declared === "object" && declared !== null ? (declared as { default?: number }).default : declared;
    expect(value, `${phaseName} loop bound`).toBe(bound);
  }

  // Models and variants: the YAML engine's resolution, over every shape of the keys involved.
  for (const m of spec.models) {
    const phase = yaml.phases.find((p) => p.name === m.phase);
    expect(phase, `phase ${m.phase}`).toBeDefined();
    const fix = m.loopFix ? phase!.loop?.on_request_changes : undefined;
    if (m.loopFix) expect(fix, `${m.phase} loop fix`).toBeDefined();
    const modelTemplate = fix ? fix.fix_model : phase!.model;
    const variantTemplate = fix ? fix.fix_variant : phase!.variant;
    const task = fix ? `${m.phase}_fix` : m.phase;
    const fallback = fix ? m.phase : undefined;
    const keys = (map: "models" | "variants", template: string | undefined) =>
      [...new Set([templateKey(template, map), task, fallback, "default"].filter((k): k is string => !!k))];
    // A template the extractor cannot read as `{{<map>.<key>}}` would make the table meaningless.
    if (modelTemplate) expect(templateKey(modelTemplate, "models"), `${m.phase} model template`).toBeDefined();
    if (variantTemplate) expect(templateKey(variantTemplate, "variants"), `${m.phase} variant template`).toBeDefined();

    for (const shape of shapes(keys("models", modelTemplate), "m")) {
      const models = { default: "", ...shape } as ModelConfig;
      const ctx = { models, variants: {} } as unknown as TemplateContext;
      const yamlModel =
        (modelTemplate ? renderTemplate(modelTemplate, ctx) : "") ||
        resolveModel(models, task) ||
        (fallback ? resolveModel(models, fallback) : "") ||
        "";
      expect(spec.configLayer({ models, variants: {} })[m.model], `${m.model} for ${JSON.stringify(shape)}`).toBe(yamlModel);
    }
    for (const shape of shapes(keys("variants", variantTemplate), "v")) {
      const variants = shape as VariantConfig;
      const ctx = { models: { default: "" }, variants } as unknown as TemplateContext;
      const yamlVariant =
        (variantTemplate ? renderTemplate(variantTemplate, ctx) : "") ||
        resolveVariant(variants, task) ||
        (fallback ? resolveVariant(variants, fallback) : "") ||
        "";
      expect(spec.configLayer({ models: { default: "" }, variants })[m.variant], `${m.variant} for ${JSON.stringify(shape)}`).toBe(yamlVariant);
    }
  }

  // Dispatch picks this layer.
  const cfg: DurableConfigView = { models: { default: "m/d" }, variants: { default: "v/d" } };
  expect(configOptionLayer(name, cfg), "configOptionLayer").toEqual(spec.configLayer(cfg));
}
