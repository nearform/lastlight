/**
 * The built-in workflows import only what an overlay fork can (#435 Phase 6,
 * decision 2). A port file copied verbatim into `instance/workflows/` must
 * compile with nothing but:
 *
 *   - `lastlight-workflow-engine/durable` (the kernel),
 *   - `lastlight-core/workflows` (the public module, `src/workflows/public.ts`),
 *   - `zod` and `node:*` built-ins,
 *   - another port in the same directory (`./<port>.js`), which a fork copies
 *     beside it.
 *
 * Anything else (a deep `../lib/…` path, core internals, the engine's root
 * barrel, a third-party package) fails here, naming the file and specifier:
 * re-export what the port needs from `src/workflows/public.ts` instead.
 * `index.ts` (the registry) and `config-view.ts` (the config view the public
 * module re-exports) live in the directory but are not ports.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PORTS_DIR = join(SERVER_ROOT, "src", "workflows", "durable", "workflows");
const NOT_PORTS = new Set(["index.ts", "config-view.ts"]);
const PORTS = readdirSync(PORTS_DIR)
  .filter((f) => f.endsWith(".ts") && !NOT_PORTS.has(f))
  .sort();

/** Every module specifier a source file names: static and type imports, re-exports, side-effect and dynamic imports. */
function specifiersOf(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/^\s*(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/gm)) out.push(m[1]!);
  for (const m of src.matchAll(/^\s*import\s*["']([^"']+)["']/gm)) out.push(m[1]!);
  for (const m of src.matchAll(/\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) out.push(m[1]!);
  for (const m of src.matchAll(/\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) out.push(m[1]!);
  return out;
}

/** Why `spec` is not allowed in a port, or `null` when it is. */
function violation(spec: string): string | null {
  if (spec === "lastlight-workflow-engine/durable" || spec === "lastlight-core/workflows" || spec === "zod") return null;
  if (spec.startsWith("node:")) return null;
  const sibling = /^\.\/([\w-]+)\.js$/.exec(spec);
  if (sibling) {
    const file = `${sibling[1]}.ts`;
    if (!NOT_PORTS.has(file) && existsSync(join(PORTS_DIR, file))) return null;
  }
  return "not the engine's durable entry, lastlight-core/workflows, zod, node:* or a sibling port";
}

describe("built-in ports import only the public surface", () => {
  it("finds the ports", () => {
    expect(PORTS.length).toBeGreaterThanOrEqual(17);
  });

  for (const file of PORTS) {
    it(`${file} imports only the engine, lastlight-core/workflows, zod, node:* and sibling ports`, () => {
      const specs = specifiersOf(readFileSync(join(PORTS_DIR, file), "utf8"));
      expect(specs.length, `${file}: no imports found (the scanner is broken)`).toBeGreaterThan(0);
      const bad = specs.flatMap((s) => {
        const why = violation(s);
        return why ? [`${file}: "${s}" — ${why}`] : [];
      });
      expect(bad).toEqual([]);
    });
  }

  it("the scanner sees every import form", () => {
    const src = [
      'import { a } from "../lib/x.js";',
      'import type { B } from "#src/y.js";',
      "import {\n  c,\n  d,\n} from 'lastlight-workflow-engine';",
      'export { e } from "./config-view.js";',
      'import "side-effect";',
      'const m = await import("dyn");',
    ].join("\n");
    expect(specifiersOf(src)).toEqual([
      "../lib/x.js",
      "#src/y.js",
      "lastlight-workflow-engine",
      "./config-view.js",
      "side-effect",
      "dyn",
    ]);
    expect(specifiersOf(src).map(violation).filter((v) => v === null)).toEqual([]);
  });

  it("lastlight-core/workflows is a package export built from src/workflows/public.ts", () => {
    const pkg = JSON.parse(readFileSync(join(SERVER_ROOT, "package.json"), "utf8")) as {
      name: string;
      exports: Record<string, { types: string; import: string }>;
    };
    expect(pkg.name).toBe("lastlight-core");
    expect(pkg.exports["./workflows"]).toEqual({
      types: "./dist/workflows/public.d.ts",
      import: "./dist/workflows/public.js",
    });
    expect(existsSync(join(SERVER_ROOT, "src", "workflows", "public.ts"))).toBe(true);
  });
});
