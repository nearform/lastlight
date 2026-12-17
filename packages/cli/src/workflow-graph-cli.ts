/**
 * `lastlight workflow graph [overlayDir]` (#435 Phase 6, slice 4, decision 7):
 * extract the flow graph of each overlay workflow (`<overlay>/workflows/*.ts`)
 * into `<overlay>/workflow-graphs/<name>@<version>.json`, the dashboard's
 * graph view for it. `lastlight server update` runs it before the restart.
 *
 * The same extractor core's committed graphs come from (`openworkflow-graph`,
 * see `apps/server/scripts/workflow-graphs.ts`), loaded dynamically: it brings
 * ts-morph and a TypeScript compiler, which must stay off the startup path of
 * every other command. Each document is stamped with the workflow's source
 * hash (`overlaySourceHash`, shared with core's boot loader); core serves a
 * graph only while the hash still matches the loaded file, so a stale one
 * falls back to the step-list view rather than showing the wrong flow. The
 * directory is generated and gitignored in the overlay.
 *
 * The CLI may never import core, so the extractor resolves core's modules as
 * FILES from the core checkout it already reads prompts from: the public
 * module and the engine map to their sources when the checkout has them (a
 * helper's steps are then drawn), else to declarations, else stay unresolved
 * (the helper's steps become opaque, a warning, not a failure).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { overlaySourceHash, overlayWorkflowFiles } from "lastlight-shared/overlay-workflow-files";

/** `<overlay>/workflow-graphs` (gitignored; core reads it). */
export const OVERLAY_GRAPHS_DIR = "workflow-graphs";

export interface GraphExtraction {
  /** Graph files written, relative to the overlay. */
  written: string[];
  /** Extraction problems that did not stop a graph being written (or that skipped one). */
  warnings: string[];
}

const firstExisting = (...candidates: (string | undefined)[]): string | undefined =>
  candidates.find((c): c is string => !!c && fs.existsSync(c));

/** The CLI's own installed copy of an engine entry, as a declaration file. */
function installedEngine(specifier: string): string | undefined {
  try {
    const js = fileURLToPath(import.meta.resolve(specifier));
    return firstExisting(js.replace(/\.js$/, ".d.ts"), js);
  } catch {
    return undefined;
  }
}

/**
 * `paths` for the extractor: core's public module and the engine, from the
 * core checkout (`<coreRoot>` = its `apps/server`) when present.
 */
export function graphPaths(coreRoot: string | undefined): Record<string, string[]> {
  const repo = coreRoot ? path.resolve(coreRoot, "..", "..") : undefined;
  const engineSrc = repo ? path.join(repo, "packages", "workflow-engine", "src") : undefined;
  const paths: Record<string, string[]> = {};
  const set = (key: string, file: string | undefined): void => {
    if (file) paths[key] = [file];
  };
  set(
    "lastlight-core/workflows",
    coreRoot &&
      firstExisting(path.join(coreRoot, "src", "workflows", "public.ts"), path.join(coreRoot, "dist", "workflows", "public.d.ts")),
  );
  set(
    "lastlight-workflow-engine/durable",
    firstExisting(engineSrc && path.join(engineSrc, "durable", "index.ts")) ?? installedEngine("lastlight-workflow-engine/durable"),
  );
  set(
    "lastlight-workflow-engine",
    firstExisting(engineSrc && path.join(engineSrc, "index.ts")) ?? installedEngine("lastlight-workflow-engine"),
  );
  if (coreRoot && fs.existsSync(path.join(coreRoot, "src"))) paths["#src/*"] = [path.join(coreRoot, "src", "*")];
  return paths;
}

/**
 * Extract every overlay workflow's graph into `<overlayDir>/workflow-graphs/`.
 * Never throws for a bad workflow: what could not be drawn is a warning (the
 * typecheck, not this, is the deploy gate).
 */
export async function extractOverlayGraphs(overlayDir: string, coreRoot?: string): Promise<GraphExtraction> {
  const root = path.resolve(overlayDir);
  const files = overlayWorkflowFiles(root);
  if (!files.length) return { written: [], warnings: [] };
  const { extract, opaqueCount, opaqueNameCount } = await import("openworkflow-graph");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lastlight-graph-"));
  try {
    const tsconfig = path.join(tmp, "tsconfig.json");
    fs.writeFileSync(
      tsconfig,
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          allowImportingTsExtensions: true,
          paths: graphPaths(coreRoot),
        },
      }),
    );
    const doc = extract({ files, tsconfig, root });
    const warnings: string[] = doc.diagnostics
      .filter((d) => d.level === "error")
      .map((d) => `${d.span ? `${d.span.file}:${d.span.line}: ` : ""}${d.message}`);
    if (opaqueCount(doc) > 0 || opaqueNameCount(doc) > 0) {
      for (const wf of doc.workflows) {
        for (const n of wf.graph.nodes) {
          if (n.type === "opaque") warnings.push(`${n.span.file}:${n.span.line}: opaque node (${n.reason ?? "?"})`);
          else if (n.type === "step" && n.name?.type === "opaque")
            warnings.push(`${n.span.file}:${n.span.line}: step with an opaque name (${n.name.text})`);
        }
      }
    }
    const outDir = path.join(root, OVERLAY_GRAPHS_DIR);
    const written: string[] = [];
    for (const wf of doc.workflows) {
      if (!wf.name || !wf.version) {
        warnings.push(`${wf.file}: workflow name or version is not a literal; no graph written`);
        continue;
      }
      const file = `${wf.name}@${wf.version}.json`;
      const document = {
        ...doc,
        sourceHash: overlaySourceHash(path.join(root, wf.file)),
        workflows: [wf],
        diagnostics: doc.diagnostics.filter((d) => d.span?.file === wf.file),
      };
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, file), `${JSON.stringify(document, null, 2)}\n`);
      written.push(path.join(OVERLAY_GRAPHS_DIR, file));
    }
    return { written, warnings };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
