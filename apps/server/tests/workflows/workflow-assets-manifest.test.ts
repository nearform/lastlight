/**
 * Pins each built-in's `assets` declaration (#435 Phase 6, decision 9) to its
 * code, and `workflow-assets.json` (the CLI's copy) to the declarations:
 *
 * - each built-in lists exactly the `prompts/*.md` paths and skill names its
 *   port's source uses (`src/workflows/durable/workflows/<name>.ts`, plus the
 *   helper modules under `src/workflows/` whose imported functions it calls,
 *   followed through the public module `lastlight-core/workflows`), found by a
 *   static scan of the source;
 * - every listed prompt exists under `workflows/`, and every skill resolves;
 * - `apps/server/workflow-assets.json` is exactly the built-ins' declarations.
 *   `lastlight fork` / `repo fork` read that file from the core checkout they
 *   fork from, because the CLI may never import core. Regenerate it with
 *   `UPDATE_WORKFLOW_ASSETS=1 pnpm --filter lastlight-core test tests/workflows/workflow-assets-manifest.test.ts`.
 *
 * Change a port's prompts or skills and this test names the declaration to update.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtInDurableWorkflows } from "#src/workflows/durable/workflows/index.js";
import { resolveSkillPaths } from "#src/workflows/loader.js";

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOWS_SRC = join(SERVER_ROOT, "src", "workflows");
const PUBLIC = join(WORKFLOWS_SRC, "public.ts");
const MANIFEST = join(SERVER_ROOT, "workflow-assets.json");

interface Refs {
  prompts: Set<string>;
  skills: Set<string>;
}

/** Which module the public module re-exports each value name from. */
function publicExports(): Map<string, string> {
  const out = new Map<string, string>();
  const src = readFileSync(PUBLIC, "utf8");
  for (const m of src.matchAll(/export\s+\{([^}]*)\}\s+from\s+["'](\.{1,2}\/[^"']+)\.js["']/g)) {
    const file = resolve(dirname(PUBLIC), `${m[2]}.ts`);
    for (const b of m[1]!.split(",")) {
      const name = b.trim().split(/\s+as\s+/).pop()!;
      if (name) out.set(name, file);
    }
  }
  return out;
}

const PUBLIC_EXPORTS = publicExports();

/** The prompts and skills one module's source names, following the helpers it calls. */
function scan(file: string, seen = new Set<string>()): Refs {
  const refs: Refs = { prompts: new Set(), skills: new Set() };
  if (seen.has(file)) return refs;
  seen.add(file);
  const src = readFileSync(file, "utf8");
  // The declaration itself is what is being checked, never evidence.
  const body = src.replace(/^ {2}assets: \{.*\},$/m, "").replace(/^ {2}assets: \{$[\s\S]*?^ {2}\},$/m, "");
  expect(body, `${file}: the assets declaration was not stripped`).not.toMatch(/^ {2}assets:/m);
  for (const m of body.matchAll(/["'`](prompts\/[\w./-]+\.md)["'`]/g)) refs.prompts.add(m[1]!);
  for (const m of body.matchAll(/skills:\s*\[([^\]]*)\]/g)) {
    for (const s of m[1]!.matchAll(/["']([\w-]+)["']/g)) refs.skills.add(s[1]!);
  }
  const follow = (names: string, fileOf: (name: string) => string | undefined): void => {
    for (const b of names.split(",")) {
      const t = b.trim();
      if (!t || t.startsWith("type ")) continue;
      const name = t.split(/\s+as\s+/).pop()!;
      const dep = fileOf(t.split(/\s+as\s+/)[0]!);
      if (!dep || !dep.startsWith(WORKFLOWS_SRC + "/") || !existsSync(dep)) continue;
      if (!new RegExp(`\\b${name}\\(`).test(body)) continue;
      const sub = scan(dep, seen);
      sub.prompts.forEach((p) => refs.prompts.add(p));
      sub.skills.forEach((s) => refs.skills.add(s));
    }
  };
  for (const m of body.matchAll(/import\s+(?!type\b)\{([^}]*)\}\s+from\s+["']([^"']+)["']/g)) {
    if (m[2] === "lastlight-core/workflows") follow(m[1]!, (n) => PUBLIC_EXPORTS.get(n));
    else if (m[2]!.startsWith(".")) follow(m[1]!, () => resolve(dirname(file), m[2]!.replace(/\.js$/, ".ts")));
  }
  return refs;
}

/** The built-ins' declarations, as the CLI reads them. */
function declared(): Record<string, { prompts: string[]; skills: string[] }> {
  const out: Record<string, { prompts: string[]; skills: string[] }> = {};
  for (const def of [...builtInDurableWorkflows].sort((a, b) => a.name.localeCompare(b.name))) {
    out[def.name] = { prompts: [...(def.assets?.prompts ?? [])].sort(), skills: [...(def.assets?.skills ?? [])].sort() };
  }
  return out;
}

describe("built-in workflow assets", () => {
  for (const def of builtInDurableWorkflows) {
    it(`${def.name}: declares exactly the prompts and skills its port uses, and each one exists`, () => {
      expect(def.assets, `${def.name} declares no assets`).toBeDefined();
      const refs = def.assets!;
      const found = scan(join(WORKFLOWS_SRC, "durable", "workflows", `${def.name}.ts`));
      expect({ prompts: [...refs.prompts].sort(), skills: [...refs.skills].sort() }).toEqual({
        prompts: [...found.prompts].sort(),
        skills: [...found.skills].sort(),
      });
      for (const prompt of refs.prompts) expect(existsSync(join(SERVER_ROOT, "workflows", prompt)), prompt).toBe(true);
      expect(resolveSkillPaths([...refs.skills])).toHaveLength(refs.skills.length);
    });
  }

  it("workflow-assets.json (the CLI's fork manifest) is exactly the declarations", () => {
    const want = { workflows: declared() };
    if (process.env.UPDATE_WORKFLOW_ASSETS === "1") writeFileSync(MANIFEST, JSON.stringify(want, null, 2) + "\n");
    expect(existsSync(MANIFEST), "workflow-assets.json is missing: run with UPDATE_WORKFLOW_ASSETS=1").toBe(true);
    expect(JSON.parse(readFileSync(MANIFEST, "utf8")), "stale: run with UPDATE_WORKFLOW_ASSETS=1").toEqual(want);
  });
});
