/**
 * A port's script parameters from its frozen vars (#435 Phase 2, slice 14).
 *
 * A durable bash step runs a script FILE (`ctx.bash(name, { script, env,
 * files })`), never a rendered template, so the values the YAML command took
 * as `{{…}}` reach it as env vars and input files instead. These read a var
 * as the YAML template engine rendered it, so the script sees the same text.
 */
import type { Json } from "lastlight-workflow-engine/durable";

/**
 * A run var as the template engine renders `{{key}}`: absent
 * (`undefined`/`null`) is absent, an object is its JSON, anything else its
 * string.
 */
export function varText(value: Json | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** A dotted read of the run vars (`gate.timeoutSeconds`), as `{{a.b}}` walks them. */
export function lookupVar(vars: Record<string, Json>, path: string): Json | undefined {
  let cur: Json | undefined = vars;
  for (const key of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, Json>)[key];
  }
  return cur;
}
