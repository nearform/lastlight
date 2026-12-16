/**
 * The operator's per-workflow config blocks (`workflows.<name>:` in
 * config.yaml, #435 Phase 6 decision 11), checked at boot against the
 * registered definitions: the workflow exists, every key is one its `options`
 * schema declares (a typo fails boot naming the key, where zod would strip it
 * silently), and the block parses. Applied at dispatch by `configOptionLayer`.
 */

import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";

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
 * Throw naming the first bad block: a workflow that is not registered, a key
 * its options do not declare, or a value its schema rejects.
 */
export function validateWorkflowOptionBlocks(
  blocks: Readonly<Record<string, Record<string, unknown>>>,
  definitions: readonly WorkflowDefinition[],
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
    const parsed = def.options.safeParse(block);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${[name, ...i.path.map(String)].join(".")}: ${i.message}`);
      throw new Error(`config.yaml \`workflows.${name}\`: invalid options: ${issues.join("; ")}`);
    }
  }
}
