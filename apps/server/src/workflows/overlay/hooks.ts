/**
 * Module hooks for overlay TypeScript workflows (#435 Phase 6, decision 8).
 *
 * An overlay's `workflows/*.ts` is imported straight from the operator's
 * directory, which has no `node_modules` and no `package.json`. Three things
 * make that work in production (`node dist/index.js`), in dev (`tsx`) and in
 * the image alike, through one synchronous in-thread `module.registerHooks`:
 *
 * - **Bare imports resolve against core.** `lastlight-core/workflows`,
 *   `lastlight-workflow-engine/durable`, `zod`, or anything else Last Light
 *   has installed: a bare specifier imported from a file under an overlay
 *   root is resolved as if this module had imported it. Always from core,
 *   never from beside the overlay file, so a workflow shares core's module
 *   instances (the engine's definition helpers, the public module's state)
 *   and an overlay can never shadow a dependency. In dev `tsx` maps the
 *   self-reference to source through tsconfig `paths`; in dist Node resolves
 *   it through `package.json` `exports`.
 * - **`./x.js` finds `./x.ts`.** The TypeScript `Node16` spelling of a
 *   relative import, so a fork written for `tsc` runs unchanged.
 * - **Every overlay `.ts` file is an ES module.** Node strips the types
 *   natively (unflagged since Node 22.18); `tsx` would otherwise treat a `.ts`
 *   file with no `package.json` above it as CommonJS and resolve with the
 *   `require` condition, which core's packages do not export.
 *
 * Under vitest none of this runs: vite transforms the overlay files itself,
 * maps `.js` to `.ts`, resolves bare imports from its root as a fallback and
 * aliases `lastlight-core/workflows` to source (vitest.config.ts).
 */

import { registerHooks } from "node:module";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** File-URL prefixes (with a trailing slash) of every directory whose files are overlay code. */
const roots = new Set<string>();
let installed = false;

const isBare = (specifier: string): boolean =>
  !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("#") && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier);

function inOverlay(url: string | undefined): boolean {
  if (!url) return false;
  for (const root of roots) if (url.startsWith(root)) return true;
  return false;
}

function notFound(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT";
}

/**
 * Treat every file under `dir` as overlay workflow code (see the module
 * comment). Idempotent; the hooks themselves are registered once per process.
 */
export function registerOverlayRoot(dir: string): void {
  // Node hands the hooks real paths (`/tmp` is `/private/tmp` on macOS).
  const href = pathToFileURL(realpathSync(dir)).href;
  roots.add(href.endsWith("/") ? href : `${href}/`);
  if (installed) return;
  installed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parentURL = context.parentURL;
      if (!inOverlay(parentURL)) return nextResolve(specifier, context);
      if (isBare(specifier)) {
        try {
          return nextResolve(specifier, { ...context, parentURL: import.meta.url });
        } catch (err) {
          // Name the overlay file, not this module, as the importer.
          const e = new Error(
            `cannot import "${specifier}" from ${parentURL}: an overlay workflow may import only packages ` +
              `Last Light has installed (${(err as Error).message.split("\n")[0]})`,
          ) as Error & { code?: string };
          e.code = (err as { code?: string }).code;
          throw e;
        }
      }
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        try {
          return nextResolve(specifier, context);
        } catch (err) {
          if (!notFound(err)) throw err;
          return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (inOverlay(url) && /\.ts(?:$|\?)/.test(url)) return nextLoad(url, { ...context, format: "module-typescript" });
      return nextLoad(url, context);
    },
  });
}
