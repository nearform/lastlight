/**
 * The durable ports' flow graphs (#435, decisions 10 and 21), extracted from
 * source by `openworkflow-graph`.
 *
 *   pnpm --filter lastlight-core graphs                  # regenerate workflow-graphs/
 *   pnpm --filter lastlight-core graphs:check [--base <ref>] [--summary <file>]
 *
 * `generate` writes `workflow-graphs/<name>@<version>.json`, one per port. It
 * fails on any extraction error, opaque node or opaque step name.
 *
 * `check` is the compatibility gate. For each port it diffs the graph of its
 * CURRENT source against the graph committed at `<ref>` (default `origin/main`)
 * for the same version: removing or retyping a step that can run before a
 * park point fails; adding one there, or changing the flow before one, warns;
 * anything else is one quiet line. A version bump writes a new file, so there
 * is nothing to compare, and parked runs of the old version meet the
 * retired-version sweep. With `--summary`, the Markdown report (Mermaid
 * before/after on a warn or fail) is appended there, e.g. `$GITHUB_STEP_SUMMARY`.
 *
 * Drift (a committed file that no longer matches its source) is not checked
 * here: `tests/workflows/durable/graphs.test.ts` does that, in the normal suite.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  diffToMarkdown,
  diffWorkflows,
  extract,
  opaqueCount,
  opaqueNameCount,
  type GraphDocument,
  type WorkflowGraph,
} from "openworkflow-graph";

export const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const GRAPHS_DIR = join(SERVER, "workflow-graphs");
const PORTS_DIR = join(SERVER, "src/workflows/durable/workflows");
/** Not ports: the registry and the config view. */
const NOT_PORTS = new Set(["index.ts", "config-view.ts"]);

/**
 * Where a durable run parks, so survives a deploy: `ctx.approval`,
 * `ctx.sleep`, `ctx.admit`. A usage-limit or quota park inside `ctx.agent` / `ctx.bash` is not
 * counted (decision 21 treats a workflow with no gate as having no park point);
 * a run caught there by a deploy is the mid-flight case, which design rule 4
 * (idempotent side-effect steps) covers.
 */
export const PARK_KINDS = ["approval", "sleep", "admit"] as const;

export function portFiles(): string[] {
  return readdirSync(PORTS_DIR)
    .filter((f) => f.endsWith(".ts") && !NOT_PORTS.has(f))
    .sort()
    .map((f) => join(PORTS_DIR, f));
}

/** Extract every port's graph, paths relative to `apps/server`. */
export function extractPorts(): GraphDocument {
  return extract({ files: portFiles(), tsconfig: join(SERVER, "tsconfig.graph.json"), root: SERVER });
}

export const graphFileName = (wf: Pick<WorkflowGraph, "name" | "version">) => `${wf.name}@${wf.version ?? "0"}.json`;

/** The document committed for one workflow: just that workflow and its own diagnostics. */
export function graphDocumentFor(doc: GraphDocument, wf: WorkflowGraph): GraphDocument {
  return {
    ...doc,
    workflows: [wf],
    diagnostics: doc.diagnostics.filter((d) => d.span?.file === wf.file),
  };
}

export const serialise = (doc: GraphDocument) => `${JSON.stringify(doc, null, 2)}\n`;

/** Everything that stops a graph from being committed: errors, opaque nodes, opaque names, unnamed workflows. */
export function problems(doc: GraphDocument): string[] {
  const out = doc.diagnostics.filter((d) => d.level === "error").map((d) => `error: ${d.message}`);
  if (doc.workflows.length === 0) out.push("no workflows found");
  for (const wf of doc.workflows) {
    if (!wf.name) out.push(`${wf.file}: workflow name is not a literal`);
    if (!wf.version) out.push(`${wf.name ?? wf.file}: no literal version`);
  }
  const opaque = opaqueCount(doc);
  const names = opaqueNameCount(doc);
  if (opaque > 0 || names > 0) {
    for (const wf of doc.workflows) {
      for (const n of wf.graph.nodes) {
        if (n.type === "opaque") out.push(`${n.span.file}:${n.span.line}: opaque node (${n.reason ?? "?"})`);
        else if (n.type === "step" && n.name?.type === "opaque")
          out.push(`${n.span.file}:${n.span.line}: step with an opaque name (${n.name.text})`);
      }
    }
  }
  return out;
}

function generate(): number {
  const doc = extractPorts();
  const bad = problems(doc);
  for (const p of bad) process.stderr.write(`${p}\n`);
  if (bad.length) return 1;
  mkdirSync(GRAPHS_DIR, { recursive: true });
  for (const wf of doc.workflows) {
    writeFileSync(join(GRAPHS_DIR, graphFileName(wf)), serialise(graphDocumentFor(doc, wf)));
    process.stdout.write(`${graphFileName(wf)}: ${wf.stats.steps} step(s), ${wf.stats.nodes} node(s)\n`);
  }
  return 0;
}

/** The committed graph of `wf`'s name and version at `ref`, or undefined when there is none. */
function committedAt(ref: string, wf: WorkflowGraph): WorkflowGraph | undefined {
  const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: SERVER, encoding: "utf8" }).trim();
  const path = join(GRAPHS_DIR, graphFileName(wf)).slice(repoRoot.length + 1);
  let text: string;
  try {
    text = execFileSync("git", ["show", `${ref}:${path}`], { cwd: SERVER, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
  return (JSON.parse(text) as GraphDocument).workflows.find((w) => w.name === wf.name);
}

function check(base: string, summary: string | undefined): number {
  const doc = extractPorts();
  const bad = problems(doc);
  for (const p of bad) process.stderr.write(`${p}\n`);
  let failed = bad.length > 0;
  const report: string[] = [];
  for (const wf of doc.workflows) {
    const before = committedAt(base, wf);
    if (!before) {
      const line = `**${wf.name}@${wf.version}**: new graph (nothing committed at \`${base}\` for this version)\n`;
      process.stdout.write(line);
      report.push(line);
      continue;
    }
    const diff = diffWorkflows(before, wf, { parkKinds: PARK_KINDS });
    process.stdout.write(`${wf.name}@${wf.version}: ${diff.verdict}\n`);
    for (const c of diff.changes) process.stdout.write(`  ${c.severity}: ${c.message}\n`);
    report.push(diffToMarkdown(diff, before, wf));
    failed ||= diff.verdict === "fail";
  }
  if (summary) appendFileSync(summary, `## Workflow graphs (against \`${base}\`)\n\n${report.join("\n")}\n`);
  return failed ? 1 : 0;
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  const opt = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if (cmd === "generate") return generate();
  if (cmd === "check") return check(opt("--base") ?? "origin/main", opt("--summary"));
  process.stderr.write("usage: workflow-graphs.ts generate | check [--base <ref>] [--summary <file>]\n");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
