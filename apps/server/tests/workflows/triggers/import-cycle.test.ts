/**
 * The trigger guards never reach the catalog or the classifier (#435 Phase 6,
 * slice 2, risk 1). `workflows/catalog.ts` imports the built-in ports, the
 * ports import the guards (through `lastlight-core/workflows`), so a guard
 * module that imported the catalog — or the classifier, which reads it —
 * would close a cycle that loads half-initialised modules at boot. Guards get
 * both through `GuardInput` instead.
 *
 * Walks the VALUE imports (type-only imports are erased) transitively from
 * every module in `src/workflows/triggers/`, naming the chain on failure.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TRIGGERS_DIR = join(SERVER_ROOT, "src", "workflows", "triggers");
const FORBIDDEN = [
  join(SERVER_ROOT, "src", "workflows", "catalog.ts"),
  join(SERVER_ROOT, "src", "engine", "screen", "classifier.ts"),
];

/** Relative specifiers of a file's value imports / re-exports / dynamic imports. */
function valueImports(source: string): string[] {
  const out: string[] = [];
  const stat = /(?:^|[\n;])\s*(import|export)\s+(?!type\b)(?:[^;'"]*?\sfrom\s+)?["']([^"']+)["']/g;
  for (const m of source.matchAll(stat)) out.push(m[2]);
  for (const m of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]);
  return out.filter((s) => s.startsWith("."));
}

function resolveSource(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec);
  for (const candidate of [base.replace(/\.js$/, ".ts"), base, `${base}.ts`, join(base, "index.ts")]) {
    if (candidate.endsWith(".ts") && existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Every module reachable from `start`, with the importer that reached it first. */
function closure(start: string): Map<string, string | null> {
  const parent = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  while (queue.length) {
    const file = queue.shift()!;
    for (const spec of valueImports(readFileSync(file, "utf8"))) {
      const target = resolveSource(file, spec);
      if (target && !parent.has(target)) {
        parent.set(target, file);
        queue.push(target);
      }
    }
  }
  return parent;
}

const MODULES = readdirSync(TRIGGERS_DIR).filter((f) => f.endsWith(".ts")).sort();

describe("trigger guards: no import cycle through the catalog", () => {
  it("finds the guard modules", () => {
    expect(MODULES).toEqual(expect.arrayContaining(["facts.ts", "guard.ts", "guards.ts", "index.ts", "policy.ts"]));
  });

  it("parses value imports and skips type-only ones", () => {
    const src = [
      'import type { A } from "./a.js";',
      'import { b, type C } from "./b.js";',
      'export type { D } from "./d.js";',
      'export * from "./e.js";',
      'import {\n  f,\n} from "./f.js";',
      'const g = await import("./g.js");',
      'import "./h.js";',
    ].join("\n");
    expect(valueImports(src).sort()).toEqual(["./b.js", "./e.js", "./f.js", "./g.js", "./h.js"]);
  });

  it("sees a real path to the catalog (the router reaches it)", () => {
    const parent = closure(join(SERVER_ROOT, "src", "engine", "router.ts"));
    expect(FORBIDDEN.every((f) => parent.has(f))).toBe(true);
  });

  it.each(MODULES)("%s never reaches catalog.ts or the classifier", (file) => {
    const parent = closure(join(TRIGGERS_DIR, file));
    for (const bad of FORBIDDEN) {
      if (!parent.has(bad)) continue;
      const chain: string[] = [];
      for (let f: string | null | undefined = bad; f; f = parent.get(f)) chain.unshift(relative(SERVER_ROOT, f));
      expect.fail(`${file} imports ${relative(SERVER_ROOT, bad)}: ${chain.join(" → ")}`);
    }
  });
});
