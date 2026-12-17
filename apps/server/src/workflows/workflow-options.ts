/**
 * The operator's per-workflow config blocks (`workflows.<name>:` in
 * config.yaml, #435 Phase 6 decision 11), checked at boot against the
 * registered definitions: the workflow exists, every key is one its `options`
 * schema declares (a typo fails boot naming the key, where zod would strip it
 * silently), no key is one the approval / autonomy config composes, and the
 * block parses laid over the workflow's `configLayer`. Applied at dispatch by
 * `configOptionLayer`.
 */

import { mergeOptionLayers, type WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { DurableConfigView } from "./durable/workflows/config-view.js";
import { portConfigLayer, type OverlayPort } from "./durable/workflows/index.js";
import { getRuntimeConfig } from "../config/config.js";

/**
 * What a block is validated OVER: each workflow's own `configLayer` (without
 * the block) and the operator's config view at boot. A block is laid over its
 * configLayer at dispatch (`configOptionLayer`), so a required option the
 * configLayer supplies need not be in the block.
 */
export interface OptionBlockBase {
  configLayer(workflow: string, cfg: DurableConfigView): Record<string, unknown> | undefined;
  view: DurableConfigView;
}

interface ZodDefLike {
  type?: string;
  shape?: Record<string, unknown>;
  catchall?: unknown;
  innerType?: unknown;
  in?: unknown;
}

const defOf = (schema: unknown): ZodDefLike | undefined =>
  (schema as { _zod?: { def?: ZodDefLike } } | undefined)?._zod?.def;

/** The object schema under wrappers (default, optional, nullable, …), or undefined for any other schema. */
function objectDef(schema: unknown): ZodDefLike | undefined {
  for (let s = schema, i = 0; s && i < 16; i++) {
    const def = defOf(s);
    if (!def) return undefined;
    if (def.type === "object") return def;
    s = def.innerType ?? (def.type === "pipe" ? def.in : undefined);
  }
  return undefined;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Dotted paths in `value` that `schema` does not declare (an object with a catchall admits any key). */
export function unknownOptionKeys(schema: unknown, value: unknown, path = ""): string[] {
  const def = objectDef(schema);
  if (!def?.shape || !isPlainObject(value)) return [];
  const open = def.catchall !== undefined && defOf(def.catchall)?.type !== "never";
  const out: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    const at = path ? `${path}.${key}` : key;
    if (!(key in def.shape)) {
      if (!open) out.push(at);
      continue;
    }
    out.push(...unknownOptionKeys(def.shape[key], child, at));
  }
  return out;
}

/**
 * The base boot validates against: each port's configLayer (`ports`, default
 * the installed overlay, then the built-ins) over the operator's runtime
 * config, with no repo layer and no autonomy (a run's own facts).
 */
export function bootOptionBlockBase(ports?: readonly OverlayPort[]): OptionBlockBase {
  const c = getRuntimeConfig();
  return {
    configLayer: (workflow, cfg) => portConfigLayer(workflow, cfg, ports),
    view: {
      models: c?.models ?? ({} as DurableConfigView["models"]),
      variants: c?.variants ?? ({} as DurableConfigView["variants"]),
      approval: { ...(c?.approval ?? {}) },
      ...(c?.fix ? { fix: c.fix } : {}),
      ...(c?.review ? { review: c.review } : {}),
    },
  };
}

const ALL_GATES_ON: Record<string, boolean> = new Proxy(
  {},
  { get: (_t, k) => (typeof k === "string" ? true : undefined), has: () => true },
);

/**
 * The option keys a workflow's configLayer composes from the run's approval
 * and autonomy facts — the effective approval map (operator `approval:` ⊕ the
 * repo's, then an autonomous stage's gates ⊕ the repo's `autonomy.gates`),
 * `autonomous` and `autonomyMerge`. Found by asking the configLayer twice,
 * with every gate off and not autonomous, then every gate on, autonomous and
 * auto-merging: a key whose value moves is decided per run (for `build`:
 * `approvalGates`, `autonomous`, `autonomyMerge`).
 */
export function approvalOwnedOptionKeys(workflow: string, base: OptionBlockBase): string[] {
  let off: Record<string, unknown> | undefined;
  let on: Record<string, unknown> | undefined;
  try {
    off = base.configLayer(workflow, { ...base.view, approval: {}, autonomous: false, autonomyMerge: undefined });
    on = base.configLayer(workflow, {
      ...base.view,
      approval: ALL_GATES_ON,
      autonomous: true,
      autonomyMerge: { configured: "auto", effective: "auto", auto: true },
    });
  } catch {
    return [];
  }
  const keys = new Set([...Object.keys(off ?? {}), ...Object.keys(on ?? {})]);
  return [...keys].filter((k) => JSON.stringify(off?.[k]) !== JSON.stringify(on?.[k]));
}

/**
 * Throw naming the first bad block: a workflow that is not registered, a key
 * its options do not declare, or a value its schema rejects. The block is
 * parsed laid over the workflow's configLayer (`base`, default
 * {@link bootOptionBlockBase}), as it runs; and a key
 * the configLayer composes from the approval / autonomy config is refused: the
 * block is laid over the run's frozen approval map, so `workflows.build.approvalGates`
 * would silently override every operator, repo and autonomy-stage gate.
 */
export function validateWorkflowOptionBlocks(
  blocks: Readonly<Record<string, Record<string, unknown>>>,
  definitions: readonly WorkflowDefinition[],
  base: OptionBlockBase = bootOptionBlockBase(),
): void {
  for (const [name, block] of Object.entries(blocks)) {
    const def = definitions.find((d) => d.name === name);
    if (!def) {
      throw new Error(
        `config.yaml \`workflows.${name}\`: no workflow named "${name}" is registered ` +
          `(registered: ${definitions.map((d) => d.name).sort().join(", ")})`,
      );
    }
    const unknown = unknownOptionKeys(def.options, block);
    if (unknown.length) {
      throw new Error(
        `config.yaml \`workflows.${name}\`: ${unknown.map((k) => `"${k}"`).join(", ")} ` +
          `${unknown.length === 1 ? "is not an option" : "are not options"} of workflow "${name}"`,
      );
    }
    {
      const owned = approvalOwnedOptionKeys(name, base).filter((k) => k in block);
      if (owned.length) {
        throw new Error(
          `config.yaml \`workflows.${name}\`: ${owned.map((k) => `"${k}"`).join(", ")} ` +
            `${owned.length === 1 ? "is" : "are"} set per run from the \`approval:\` / \`autonomy:\` config ` +
            `(operator, a repo's .lastlight/, an autonomy stage's gates) — set the gate there, not in \`workflows.${name}\``,
        );
      }
    }
    const layered = mergeOptionLayers([base.configLayer(name, base.view) ?? {}, block]);
    const parsed = def.options.safeParse(layered);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${[name, ...i.path.map(String)].join(".")}: ${i.message}`);
      throw new Error(`config.yaml \`workflows.${name}\`: invalid options: ${issues.join("; ")}`);
    }
  }
}
