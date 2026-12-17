/**
 * The overlay module hooks outside vitest (#435 Phase 6, decision 8). Vitest
 * transforms overlay files with vite, so the hooks the server registers in
 * production (`node dist/index.js`) and dev (`tsx`) are only exercised by a
 * real child process:
 *
 * - **native Node** (the image's path): the hooks module itself, imported
 *   with Node's own type stripping, makes an overlay in a directory with no
 *   `node_modules` resolve core's packages, map `./x.js` to `./x.ts`, and load
 *   as ES modules. (`lastlight-core/workflows` is left to the dev test: under
 *   native Node it resolves to core's `dist`, which a unit run may not have.)
 * - **tsx** (`pnpm dev`): the real loader, from source, loading a verbatim
 *   built-in fork that imports `lastlight-core/workflows`, sharing core's
 *   module instance.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "lastlight-overlay-hooks-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const ADDED = `
import { defineWorkflow } from "lastlight-workflow-engine/durable";
import { z } from "zod";
import { suffix } from "./lib/suffix.js";
export const definition = defineWorkflow({
  name: "added",
  version: "1",
  options: z.object({}),
  policy: { gitAccess: "read" as const, workspace: "per-run" as const },
  async run() {
    return { success: true, summary: "added" + suffix };
  },
});
`;

describe("overlay module hooks", () => {
  it("native Node: bare imports resolve from core, ./x.js finds x.ts, .ts loads as ESM", async () => {
    const root = tempDir({
      "overlay/workflows/added.ts": ADDED,
      "overlay/workflows/lib/suffix.ts": `export const suffix: string = "!";\n`,
      "script.mjs": `
        const { registerOverlayRoot } = await import(${JSON.stringify(pathToFileURL(join(SERVER, "src/workflows/overlay/hooks.ts")).href)});
        const overlay = process.argv[2];
        registerOverlayRoot(overlay);
        const mod = await import(new URL("workflows/added.ts", "file://" + overlay + "/").href);
        const out = await mod.definition.run({});
        let missing = "";
        try {
          await import("data:text/javascript,") ;
          const { writeFileSync } = await import("node:fs");
          writeFileSync(overlay + "/workflows/bad.ts", 'import "definitely-not-installed-pkg";\\n');
          await import(new URL("workflows/bad.ts", "file://" + overlay + "/").href);
        } catch (err) { missing = err.message; }
        console.log(JSON.stringify({ name: mod.definition.name, summary: out.summary, missing }));
      `,
    });
    const { stdout } = await run(process.execPath, [join(root, "script.mjs"), join(root, "overlay")], { cwd: root });
    const result = JSON.parse(stdout.trim().split("\n").pop()!) as { name: string; summary: string; missing: string };
    expect(result.name).toBe("added");
    expect(result.summary).toBe("added!");
    // An unresolvable bare import names the overlay file, not the hooks module.
    expect(result.missing).toContain('cannot import "definitely-not-installed-pkg" from file://');
    expect(result.missing).toContain("bad.ts");
    expect(result.missing).toContain("may import only packages Last Light has installed");
  });

  it("tsx (dev): the loader loads a verbatim built-in fork against core's own public module", async () => {
    const source = readFileSync(join(SERVER, "src/workflows/durable/workflows/issue-triage.ts"), "utf8");
    const root = tempDir({
      "overlay/workflows/issue-triage.ts": source.replace('version: "1",', 'version: "1-fork.1",'),
      "overlay/workflows/added.ts": ADDED,
      "overlay/workflows/lib/suffix.ts": `export const suffix: string = "!";\n`,
      "script.mts": `
        import { loadOverlayWorkflows } from ${JSON.stringify(join(SERVER, "src/workflows/overlay/load.ts"))};
        import { issueIsWork } from ${JSON.stringify(join(SERVER, "src/workflows/public.ts"))};
        const loaded = await loadOverlayWorkflows(process.argv[2]!);
        const fork = loaded.find((w) => w.definition.name === "issue-triage")!;
        console.log(JSON.stringify({
          names: loaded.map((w) => w.definition.name + "@" + w.definition.version),
          sharedGuard: fork.definition.on?.[0]?.guard === issueIsWork,
        }));
      `,
    });
    const tsx = join(SERVER, "node_modules/.bin/tsx");
    const { stdout } = await run(tsx, [join(root, "script.mts"), join(root, "overlay")], { cwd: SERVER });
    const result = JSON.parse(stdout.trim().split("\n").pop()!) as { names: string[]; sharedGuard: boolean };
    expect(result.names).toEqual(["added@1", "issue-triage@1-fork.1"]);
    expect(result.sharedGuard).toBe(true);
  });
});
