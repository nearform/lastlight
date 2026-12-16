/**
 * The overlay workflow loader (#435 Phase 6, slice 3).
 *
 * `<overlay>/workflows/*.ts` (top level only; a helper module lives in a
 * subdirectory, e.g. `workflows/lib/`, and is reached by a relative import)
 * is imported at boot. Each file `<name>.ts` must export `definition`, built
 * with `defineWorkflow` and named `<name>`, and may export
 * `configLayer(cfg)`, the option layer a built-in port exports. A name a
 * built-in has REPLACES the built-in (decision 1); a new name adds a workflow.
 *
 * Only the operator overlay is ever scanned (decision 12): a managed repo's
 * `.lastlight/` never supplies workflow code.
 *
 * Each workflow's source hash covers its file and every file it reaches by a
 * relative import, so editing a shared helper counts as editing each
 * workflow that imports it (`versions.ts` enforces the version bump).
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { DurableConfigView } from "../durable/workflows/config-view.js";
import { registerOverlayRoot } from "./hooks.js";

/** One loaded overlay workflow. */
export interface OverlayWorkflow {
  definition: WorkflowDefinition;
  /** The module's `configLayer`, when it exports one. */
  configLayer?: (cfg: DurableConfigView) => Record<string, unknown>;
  /** Absolute path of `<overlay>/workflows/<name>.ts`. */
  file: string;
  /** sha256 over the file and its relative imports (see the module comment). */
  hash: string;
}

/** A boot-time problem with one overlay workflow file. */
export class OverlayWorkflowError extends Error {
  constructor(
    readonly file: string,
    problem: string,
  ) {
    super(`${file}: ${problem}`);
    this.name = "OverlayWorkflowError";
  }
}

/** `<overlay>/workflows/*.ts`, sorted, `.d.ts` excluded. */
export function overlayWorkflowFiles(overlayDir: string): string[] {
  const dir = join(resolve(overlayDir), "workflows");
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".d.ts"))
    .map((e) => join(dir, e.name))
    .sort();
}

const RELATIVE_IMPORT =
  /(?:\bimport\s*(?:type\s+)?(?:[^'"()]*?\bfrom\s*)?|\bexport\s+(?:type\s+)?[^'"()]*?\bfrom\s*|\bimport\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;

function resolveRelative(from: string, specifier: string): string | undefined {
  const target = resolve(dirname(from), specifier);
  const candidates = specifier.endsWith(".js")
    ? [target, `${target.slice(0, -3)}.ts`]
    : [target, `${target}.ts`, join(target, "index.ts")];
  return candidates.find((c) => existsSync(c) && statSync(c).isFile());
}

/** sha256 over `file` and every file reachable from it by a relative import. */
export function overlaySourceHash(file: string): string {
  const seen = new Set<string>();
  const queue = [resolve(file)];
  while (queue.length) {
    const next = queue.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    const text = readFileSync(next, "utf8");
    for (const m of text.matchAll(RELATIVE_IMPORT)) {
      const dep = resolveRelative(next, m[1]!);
      if (dep) queue.push(dep);
    }
  }
  const root = dirname(resolve(file));
  const hash = createHash("sha256");
  for (const path of [...seen].sort()) {
    hash.update(relative(root, path)).update("\0").update(readFileSync(path)).update("\0");
  }
  return hash.digest("hex");
}

function isDefinition(value: unknown): value is WorkflowDefinition {
  const d = value as Partial<WorkflowDefinition> | null;
  return (
    !!d &&
    typeof d === "object" &&
    Object.isFrozen(d) &&
    typeof d.name === "string" &&
    typeof d.version === "string" &&
    typeof d.run === "function" &&
    typeof (d.options as { safeParse?: unknown } | undefined)?.safeParse === "function" &&
    !!d.policy &&
    typeof d.policy === "object"
  );
}

/**
 * Import every overlay workflow under `<overlayDir>/workflows/`. Throws an
 * {@link OverlayWorkflowError} naming the file on the first one that fails to
 * import or does not export a usable definition.
 */
export async function loadOverlayWorkflows(overlayDir: string): Promise<OverlayWorkflow[]> {
  const files = overlayWorkflowFiles(overlayDir);
  if (!files.length) return [];
  registerOverlayRoot(overlayDir);
  const out: OverlayWorkflow[] = [];
  for (const file of files) {
    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    } catch (err) {
      throw new OverlayWorkflowError(file, `could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
    }
    const name = basename(file, ".ts");
    if (!("definition" in mod)) {
      throw new OverlayWorkflowError(file, "must export `definition` (`export const definition = defineWorkflow({ … })`)");
    }
    if (!isDefinition(mod.definition)) {
      throw new OverlayWorkflowError(
        file,
        "`definition` is not a workflow definition: build it with `defineWorkflow` from `lastlight-workflow-engine/durable`",
      );
    }
    if (mod.definition.name !== name) {
      throw new OverlayWorkflowError(
        file,
        `defines workflow "${mod.definition.name}", but an overlay workflow file must be named after its workflow: ` +
          `rename the file to ${mod.definition.name}.ts or the workflow to "${name}"`,
      );
    }
    if (mod.configLayer !== undefined && typeof mod.configLayer !== "function") {
      throw new OverlayWorkflowError(file, "`configLayer` must be a function `(cfg) => options`");
    }
    out.push({
      definition: mod.definition,
      ...(mod.configLayer ? { configLayer: mod.configLayer as OverlayWorkflow["configLayer"] } : {}),
      file,
      hash: overlaySourceHash(file),
    });
  }
  return out;
}
