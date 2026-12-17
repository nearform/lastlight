/**
 * Overlay TypeScript workflow files (#435 Phase 6): which files are workflows,
 * and each one's source hash.
 *
 * Shared because two processes must agree on the hash byte for byte: core's
 * boot loader (`src/workflows/overlay/`) records it to force a version bump on
 * an edited workflow and checks a graph document against it, and the CLI's
 * `lastlight workflow graph` stamps it into each graph it extracts. The CLI may
 * never import core, so the definition lives here.
 *
 * `<overlay>/workflows/*.ts` (top level only) are workflows; a helper module
 * lives in a subdirectory (e.g. `workflows/lib/`) and is reached by a relative
 * import. A workflow's hash covers its file and every file it reaches by a
 * relative import, so editing a shared helper counts as editing each workflow
 * that imports it.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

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

/** `file` and every file reachable from it by a relative import, sorted. */
export function overlaySourceClosure(file: string): string[] {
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
  return [...seen].sort();
}

/** sha256 over `file` and every file reachable from it by a relative import. */
export function overlaySourceHash(file: string): string {
  const root = dirname(resolve(file));
  const hash = createHash("sha256");
  for (const path of overlaySourceClosure(file)) {
    hash.update(relative(root, path)).update("\0").update(readFileSync(path)).update("\0");
  }
  return hash.digest("hex");
}
