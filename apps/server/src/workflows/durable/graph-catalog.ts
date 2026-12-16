/**
 * The committed flow graphs, served to the dashboard (#435 Phase 3, slice 3).
 *
 * `pnpm --filter lastlight-core graphs` writes one `openworkflow-graph`
 * document per port to `workflow-graphs/<name>@<version>.json`. The admin API
 * reads them from here: the Workflows page draws the registered version's
 * graph, and a run's view draws the graph of the version it ran under with its
 * recorded step attempts laid over it.
 *
 * The documents are read lazily and cached: they are static files shipped
 * with the package (core's `files`, so the image's runtime stage has them).
 * A registered workflow with no file is a boot warning and an empty state in
 * the UI, never a crash.
 *
 * Only the fields read here are typed: `openworkflow-graph` is a dev
 * dependency of core, and the dashboard (which depends on it) owns the full
 * schema.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import type { LoggerPort } from "lastlight-workflow-engine";
import { graphStepName } from "./graph-names.js";

/** `apps/server/workflow-graphs`, from `src/…` and `dist/…` alike. */
export const WORKFLOW_GRAPHS_DIR = fileURLToPath(new URL("../../../workflow-graphs/", import.meta.url));

/** A graph node, as far as the server reads one. */
interface GraphNodeJson {
  id: string;
  type: string;
  kind?: string;
  label: string;
}

/** One workflow in a document, as far as the server reads one. */
interface WorkflowGraphJson {
  name: string | null;
  version?: string | null;
  /** The port's source file, relative to `apps/server`. */
  file: string;
  graph: { nodes: GraphNodeJson[] };
  stats?: { steps?: number; nodes?: number };
}

/** An `openworkflow-graph` document (`GraphDocument`), opaque past the fields above. */
export interface GraphDocumentJson {
  schemaVersion: number;
  workflows: WorkflowGraphJson[];
  [key: string]: unknown;
}

/** Where a durable run parks, so a deploy can find it waiting (the graph gate's `PARK_KINDS`). */
export const PARK_KINDS = ["approval", "sleep", "admit"] as const;

export const graphFileName = (name: string, version: string): string => `${name}@${version}.json`;

const cache = new Map<string, GraphDocumentJson | null>();

/**
 * The committed graph document of `name@version`, or `undefined` when there is
 * none (or it does not parse, which is logged once).
 */
export function readGraphDocument(
  name: string,
  version: string,
  dir: string = WORKFLOW_GRAPHS_DIR,
  log?: LoggerPort,
): GraphDocumentJson | undefined {
  const path = join(dir, graphFileName(name, version));
  if (cache.has(path)) return cache.get(path) ?? undefined;
  let doc: GraphDocumentJson | null = null;
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as GraphDocumentJson;
      doc = Array.isArray(parsed?.workflows) ? parsed : null;
      if (!doc) log?.warn("workflow graph file has no workflows", { path });
    } catch (err) {
      log?.warn("workflow graph file did not parse", { path, err });
    }
  }
  cache.set(path, doc);
  return doc ?? undefined;
}

/** Forget every cached document (tests that write graph files). */
export function clearGraphCacheForTest(): void {
  cache.clear();
}

/** The registered definitions with no committed graph, for the boot warning. */
export function missingGraphs(
  defs: readonly Pick<WorkflowDefinition, "name" | "version">[],
  dir: string = WORKFLOW_GRAPHS_DIR,
): { name: string; version: string }[] {
  return defs
    .filter((d) => !existsSync(join(dir, graphFileName(d.name, d.version))))
    .map((d) => ({ name: d.name, version: d.version }));
}

function workflowOf(doc: GraphDocumentJson | undefined, name: string): WorkflowGraphJson | undefined {
  return doc?.workflows.find((w) => w.name === name) ?? doc?.workflows[0];
}

/** The park points of a workflow's graph: one label per approval / sleep / admit step. */
export function parkPoints(doc: GraphDocumentJson | undefined, name: string): { kind: string; label: string }[] {
  const wf = workflowOf(doc, name);
  if (!wf) return [];
  return wf.graph.nodes
    .filter((n) => n.type === "step" && (PARK_KINDS as readonly string[]).includes(n.kind ?? ""))
    .map((n) => ({ kind: n.kind!, label: n.label }));
}

/** What the Workflows page lists for one registered durable workflow. */
export interface DurableWorkflowSummary {
  name: string;
  version: string;
  description?: string;
  /** `classification.intent`, when the router can pick it from a message. */
  intent?: string;
  /** The park points the graph shows (empty: it never parks, so a deploy never strands it). */
  parks: { kind: string; label: string }[];
  /** A committed graph exists for the registered version. */
  hasGraph: boolean;
  /** The port's source file, relative to `apps/server` (from the graph). */
  source?: string;
  /** Step nodes in the graph. */
  steps?: number;
}

export function summarizeDurableWorkflow(
  def: Pick<WorkflowDefinition, "name" | "version" | "description" | "classification">,
  doc: GraphDocumentJson | undefined,
): DurableWorkflowSummary {
  const wf = workflowOf(doc, def.name);
  return {
    name: def.name,
    version: def.version,
    ...(def.description ? { description: def.description } : {}),
    ...(def.classification?.intent ? { intent: def.classification.intent } : {}),
    parks: parkPoints(doc, def.name),
    hasGraph: !!wf,
    ...(wf ? { source: wf.file } : {}),
    ...(wf?.stats?.steps !== undefined ? { steps: wf.stats.steps } : {}),
  };
}

/** The fields of an OpenWorkflow `StepAttempt` the run view needs. */
export interface StepAttemptLike {
  stepName: string;
  kind: string;
  status: string;
  stepIndex?: number | null;
  context?: unknown;
  error?: unknown;
  childWorkflowRunId?: string | null;
  startedAt?: Date | string | null;
  finishedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

/**
 * A step attempt as the dashboard's overlay reads it (`openworkflow-graph/live`'s
 * `AttemptRecord`): `stepName` is the name its graph node carries
 * ({@link graphStepName}: an approval's `:request`/`:check`, an admit's
 * `:park`/`:check`, a usage-limit or quota park and a step's `:resume:N` fold onto
 * their node), `recordedName` what the kernel recorded.
 */
export interface RunGraphAttempt {
  stepName: string;
  recordedName: string;
  kind: string;
  status: string;
  stepIndex?: number;
  context?: unknown;
  error?: unknown;
  startedAt?: string;
  finishedAt?: string;
  createdAt?: string;
}

const iso = (v: Date | string | null | undefined): string | undefined =>
  v === null || v === undefined ? undefined : typeof v === "string" ? v : v.toISOString();

export function graphAttempts(attempts: readonly StepAttemptLike[]): RunGraphAttempt[] {
  return attempts.map((a) => {
    const out: RunGraphAttempt = {
      stepName: graphStepName(a.stepName),
      recordedName: a.stepName,
      kind: a.kind,
      status: a.status,
    };
    if (typeof a.stepIndex === "number") out.stepIndex = a.stepIndex;
    if (a.context !== undefined && a.context !== null) out.context = a.context;
    if (a.error !== undefined && a.error !== null) out.error = a.error;
    const startedAt = iso(a.startedAt);
    const finishedAt = iso(a.finishedAt);
    const createdAt = iso(a.createdAt);
    if (startedAt) out.startedAt = startedAt;
    if (finishedAt) out.finishedAt = finishedAt;
    if (createdAt) out.createdAt = createdAt;
    return out;
  });
}

/**
 * The engine's run status in `openworkflow-graph/live`'s words (`RunRecord.status`).
 * A parked run is `sleeping`: the overlay then marks its last step as the park.
 */
export function liveRunStatus(status: string): string {
  switch (status) {
    case "completed":
      return "completed";
    case "cancelled":
      return "canceled";
    case "parked":
      return "sleeping";
    default:
      return status;
  }
}

/**
 * What the admin API needs from the durable runtime to serve graphs. Wired in
 * `server.ts` from the boot; absent (tests, CLI) → the graph routes 404 and the
 * Workflows list falls back to the YAML definitions.
 */
export interface DurableGraphSource {
  /** The `workflow_runs.engine` value a durable row carries. */
  engine: string;
  definitions(): readonly WorkflowDefinition[];
  /** A durable run's engine status, the version it runs under, and its step attempts. */
  run(durableRunId: string): Promise<
    | { status: string; version?: string; error?: string; attempts: readonly StepAttemptLike[] }
    | undefined
  >;
  /**
   * A workflow's options as the operator config resolves them today (no repo
   * layer, no trigger context): the definition view's settings panel.
   */
  options?(name: string): Record<string, unknown> | undefined;
  /** Default {@link WORKFLOW_GRAPHS_DIR}. */
  graphsDir?: string;
}
