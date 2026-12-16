/**
 * Pins `BUILT_IN_WORKFLOW_ASSETS` (lastlight-shared) — the table the CLI's
 * `lastlight fork` / `repo fork` read, since the CLI may never import core —
 * against the durable workflows it describes:
 *
 * - its names are exactly the registered built-in definitions;
 * - each entry lists exactly the `prompts/*.md` paths and skill names its
 *   port's source uses (`src/workflows/durable/workflows/<name>.ts`, plus the
 *   `durable/lib/` and sibling-port modules whose imported functions it
 *   calls), found by a static scan of the source;
 * - every listed prompt exists under `workflows/`, and every skill resolves.
 *
 * Change a port's prompts or skills and this test names the entry to update.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILT_IN_WORKFLOW_ASSETS } from "lastlight-shared";
import { builtInDurableWorkflows } from "#src/workflows/durable/workflows/index.js";
import { resolveSkillPaths } from "#src/workflows/loader.js";

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DURABLE = join(SERVER_ROOT, "src", "workflows", "durable");

interface Refs {
  prompts: Set<string>;
  skills: Set<string>;
}

/** The prompts and skills one module's source names, following the local imports it calls. */
function scan(file: string, seen = new Set<string>()): Refs {
  const refs: Refs = { prompts: new Set(), skills: new Set() };
  if (seen.has(file)) return refs;
  seen.add(file);
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(/["'`](prompts\/[\w./-]+\.md)["'`]/g)) refs.prompts.add(m[1]!);
  for (const m of src.matchAll(/skills:\s*\[([^\]]*)\]/g)) {
    for (const s of m[1]!.matchAll(/["']([\w-]+)["']/g)) refs.skills.add(s[1]!);
  }
  for (const m of src.matchAll(/import\s+(?!type\b)\{([^}]*)\}\s+from\s+["'](\.{1,2}\/[^"']+)\.js["']/g)) {
    const dep = resolve(dirname(file), `${m[2]}.ts`);
    if (!dep.startsWith(join(DURABLE, "lib") + "/") && !dep.startsWith(join(DURABLE, "workflows") + "/")) continue;
    if (!existsSync(dep)) continue;
    const called = m[1]!
      .split(",")
      .map((b) => b.trim())
      .filter((b) => b && !b.startsWith("type "))
      .map((b) => b.split(/\s+as\s+/).pop()!)
      .some((b) => new RegExp(`\\b${b}\\(`).test(src));
    if (!called) continue;
    const sub = scan(dep, seen);
    sub.prompts.forEach((p) => refs.prompts.add(p));
    sub.skills.forEach((s) => refs.skills.add(s));
  }
  return refs;
}

describe("BUILT_IN_WORKFLOW_ASSETS (the CLI's fork manifest)", () => {
  it("names exactly the registered built-in workflows", () => {
    expect(Object.keys(BUILT_IN_WORKFLOW_ASSETS).sort()).toEqual(builtInDurableWorkflows.map((w) => w.name).sort());
  });

  for (const [name, refs] of Object.entries(BUILT_IN_WORKFLOW_ASSETS)) {
    it(`${name}: lists the prompts and skills its port uses, and each one exists`, () => {
      const found = scan(join(DURABLE, "workflows", `${name}.ts`));
      expect({ prompts: [...refs.prompts].sort(), skills: [...refs.skills].sort() }).toEqual({
        prompts: [...found.prompts].sort(),
        skills: [...found.skills].sort(),
      });
      for (const prompt of refs.prompts) expect(existsSync(join(SERVER_ROOT, "workflows", prompt)), prompt).toBe(true);
      expect(resolveSkillPaths(refs.skills)).toHaveLength(refs.skills.length);
    });
  }
});
