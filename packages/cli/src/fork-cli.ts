/**
 * Host-local `lastlight fork <target>` — copy a built-in workflow (plus every
 * prompt and skill its phases reference) or the agent-context files
 * (`soul.md` and friends) into the deployment overlay so they can be edited
 * per-deployment.
 *
 * Like `lastlight server …`, this operates on files in a working directory —
 * not over HTTP. The overlay wins by logical name at startup (see
 * `src/workflows/loader.ts`), so a forked copy under `instance/` transparently
 * shadows the built-in once the agent restarts.
 *
 *   lastlight fork build              # build's prompts + skills → instance/ (never its YAML)
 *   lastlight fork agent-context      # soul.md / rules.md / security.md → instance/
 *   lastlight fork agent-context soul.md   # just one context file (explicit)
 *   lastlight fork                    # list forkable targets (and what's already forked)
 *
 * Targets are explicit: a bare name is a workflow, agent-context is forked only
 * via the literal `agent-context` target — never guessed from a filename.
 *
 * Which prompts and skills a workflow uses comes from `workflow-assets.json` in
 * the core checkout it forks from: each built-in declares its `assets` on its
 * definition (#435 Phase 6, decision 9), and core's
 * `workflow-assets-manifest.test.ts` writes and pins that file against the
 * declarations. The CLI reads the file, like the prompts it copies, because it
 * may never import `lastlight-core`.
 */
import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import {
  configureWorkflowAssets,
  resolveSkillPaths,
} from "lastlight-shared";
import { resolveServerHome } from "./cli-config.js";
import { enumerateOverlayAssets } from "lastlight-shared";

export interface ForkOpts {
  /** `--home <dir>` override for the working directory (the core checkout). */
  home?: string;
  /** `--force` — overwrite assets that already exist in the overlay. */
  force?: boolean;
}

// ── path resolution ────────────────────────────────────────────────────────

export function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A directory that ships the built-in assets we fork *from*. */
export function hasBuiltins(dir: string): boolean {
  return isDir(path.join(dir, "workflows")) && isDir(path.join(dir, "skills"));
}

/**
 * Pick the first candidate that actually ships the built-in assets we fork
 * *from* (`workflows/` + `skills/`). The lean CLI package no longer bundles
 * those asset dirs (locked decision 12 — they live in `lastlight-core`, read
 * from a server checkout), so there is no self-bundled fallback: when no
 * candidate qualifies we error with a pointer at `--home <server checkout>`.
 */
export function resolveCoreRoot(...candidates: string[]): string {
  for (const c of candidates) {
    if (!c) continue;
    // Monorepo layout (Phase 2): a checkout's built-ins live under
    // apps/server/ — prefer that over the git root itself.
    const monorepo = path.join(c, "apps", "server");
    if (hasBuiltins(monorepo)) return monorepo;
    if (hasBuiltins(c)) return c;
  }
  throw new Error(
    "Could not locate the built-in workflows/ + skills/ to fork from. " +
      "The lastlight CLI no longer bundles them — point it at a core checkout " +
      "with --home <server checkout> (a directory holding apps/server/ or the " +
      "built-in asset dirs).",
  );
}

/** A directory that looks like a deployment overlay (config + secrets), not a
 *  core checkout (which keeps config under config/default.yaml, no secrets/). */
function looksLikeOverlay(dir: string): boolean {
  return (
    !hasBuiltins(dir) &&
    (fs.existsSync(path.join(dir, "config.yaml")) || isDir(path.join(dir, "secrets")))
  );
}

export interface ForkTarget {
  /** Source of the built-in assets (the lastlight checkout root). */
  coreRoot: string;
  /** Overlay destination root (the instance/ folder). */
  instanceDir: string;
}

/**
 * Resolve where to read built-ins from and where to write the fork.
 *
 * Built-ins (`coreRoot`) are read from the first available of: a colocated core
 * checkout or the saved server home (if it's a checkout). The lean CLI no
 * longer bundles asset dirs, so when neither is a checkout `resolveCoreRoot`
 * errors with a `--home` pointer (rather than silently forking from nothing).
 *
 * The overlay destination (`instanceDir`) is:
 * - An explicit `--home` → `<home>/instance`.
 * - Standing inside an overlay (e.g. `instance/` itself) → write here.
 * - Standing in a core checkout → `<checkout>/instance`.
 * - Standing in a workspace that *contains* an overlay (an evals workspace:
 *   `instance/` + `evals/`) → that `instance/`.
 * - Otherwise → `LASTLIGHT_HOME` / the saved / default server home + `/instance`.
 */
export function resolveForkTarget(opts: ForkOpts): ForkTarget {
  // An explicit flag is unambiguous intent — it overrides cwd auto-detection.
  if (opts.home) {
    const home = path.resolve(opts.home);
    return { coreRoot: resolveCoreRoot(home), instanceDir: path.join(home, "instance") };
  }

  const cwd = process.cwd();

  // Inside an overlay (instance/ itself) → fork here.
  if (looksLikeOverlay(cwd)) {
    return { coreRoot: resolveCoreRoot(path.dirname(cwd), resolveServerHome(opts.home)), instanceDir: cwd };
  }
  // In a core checkout → fork into its instance/.
  if (hasBuiltins(cwd)) {
    return { coreRoot: cwd, instanceDir: path.join(cwd, "instance") };
  }
  // A workspace that contains an overlay (e.g. an evals workspace) → its instance/.
  const localInstance = path.join(cwd, "instance");
  if (looksLikeOverlay(localInstance)) {
    return { coreRoot: resolveCoreRoot(cwd), instanceDir: localInstance };
  }
  // Fall back to the saved/default server home.
  const home = resolveServerHome(opts.home);
  return { coreRoot: resolveCoreRoot(home), instanceDir: path.join(home, "instance") };
}

// ── copy helpers ───────────────────────────────────────────────────────────

export type Action = "copied" | "skipped" | "overwritten";
export interface CopyResult {
  /** Destination-relative path of the asset. */
  rel: string;
  action: Action;
}

/** Copy a single file, honouring skip-existing / `--force`. */
export function copyFile(src: string, destAbs: string, rel: string, force: boolean): CopyResult {
  const exists = fs.existsSync(destAbs);
  if (exists && !force) return { rel, action: "skipped" };
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.copyFileSync(src, destAbs);
  return { rel, action: exists ? "overwritten" : "copied" };
}

/** Copy a directory tree, honouring skip-existing / `--force`. */
export function copyDir(src: string, destAbs: string, rel: string, force: boolean): CopyResult {
  const exists = fs.existsSync(destAbs);
  if (exists && !force) return { rel, action: "skipped" };
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.cpSync(src, destAbs, { recursive: true, force: true });
  return { rel, action: exists ? "overwritten" : "copied" };
}

// ── fork actions ───────────────────────────────────────────────────────────

/** The per-workflow asset manifest core ships beside its prompts (`apps/server/workflow-assets.json`). */
export const WORKFLOW_ASSETS_FILE = "workflow-assets.json";

/** What one built-in workflow declares it uses (its definition's `assets`). */
export interface WorkflowAssetRefs {
  /** Prompt templates, relative to `workflows/` (e.g. `prompts/review.md`). */
  prompts: string[];
  /** Skill names (`skills/<name>/SKILL.md`). */
  skills: string[];
}

/**
 * Every built-in's declared assets, read from `<coreRoot>/workflow-assets.json`.
 * Throws, naming the file, when the checkout has none (a core older than #435
 * Phase 6) or it does not parse.
 */
export function readWorkflowAssets(coreRoot: string): Record<string, WorkflowAssetRefs> {
  const file = path.join(coreRoot, WORKFLOW_ASSETS_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err: unknown) {
    throw new Error(
      `Could not read the built-in workflow manifest ${file}: ${(err as Error).message}. ` +
        "Point --home at a core checkout at the version this CLI matches.",
    );
  }
  const workflows = (parsed as { workflows?: unknown } | null)?.workflows;
  if (!workflows || typeof workflows !== "object") throw new Error(`${file} has no "workflows" map`);
  return workflows as Record<string, WorkflowAssetRefs>;
}

/** Every built-in workflow name, sorted. */
export function builtInWorkflowNames(coreRoot: string): string[] {
  return Object.keys(readWorkflowAssets(coreRoot)).sort();
}

/**
 * The assets one workflow travels with: the prompt templates and skills its
 * definition declares. Throws for an unknown name.
 *
 * Shared with `repo-cli.ts`, which forks the same prompts + skills into a
 * repo's `.lastlight/`.
 */
export function workflowAssetRefs(coreRoot: string, name: string): WorkflowAssetRefs {
  const all = readWorkflowAssets(coreRoot);
  const refs = Object.hasOwn(all, name) ? all[name] : undefined;
  if (!refs) throw new Error(`Unknown workflow: "${name}" (built-ins: ${Object.keys(all).sort().join(", ")})`);
  return { prompts: [...refs.prompts].sort(), skills: [...refs.skills].sort() };
}

/**
 * Copy every prompt and skill a workflow's phases reference — never its YAML.
 * Workflows run on the durable engine, as TypeScript compiled into the image;
 * no server or eval harness runs an overlay's workflow YAML. A copy was worse
 * than useless: its phases were ignored while its
 * `classification:` block still fed the intent classifier, so an edited or
 * added workflow was routed to and then refused at dispatch. Overlay
 * TypeScript workflows are #435 Phase 6.
 */
function forkWorkflow(t: ForkTarget, name: string, force: boolean): CopyResult[] {
  const { prompts, skills } = workflowAssetRefs(t.coreRoot, name);
  const results: CopyResult[] = [];

  for (const rel of prompts) {
    const src = path.join(t.coreRoot, "workflows", rel);
    if (!fs.existsSync(src)) continue; // overlay-only prompt, nothing to fork
    results.push(copyFile(src, path.join(t.instanceDir, "workflows", rel), `workflows/${rel}`, force));
  }

  for (const skill of skills) {
    let src: string;
    try {
      src = resolveSkillPaths([skill])[0];
    } catch {
      continue; // overlay-only or missing skill
    }
    results.push(copyDir(src, path.join(t.instanceDir, "skills", skill), `skills/${skill}/`, force));
  }

  return results;
}

/**
 * Fork *everything* — every agent workflow (and the prompts + skills each
 * references) plus all agent-context files. Shared assets (a skill or prompt
 * used by several workflows) are physically copied once; the per-`rel` dedup
 * here keeps the report from listing them N times as "skipped".
 */
function forkAll(t: ForkTarget, force: boolean): CopyResult[] {
  const byRel = new Map<string, CopyResult>();
  const add = (r: CopyResult): void => {
    const prev = byRel.get(r.rel);
    // Prefer the most informative action: a real write beats a later skip.
    if (!prev || (prev.action === "skipped" && r.action !== "skipped")) byRel.set(r.rel, r);
  };
  for (const name of builtInWorkflowNames(t.coreRoot)) {
    for (const r of forkWorkflow(t, name, force)) add(r);
  }
  for (const r of forkAgentContext(t, builtinAgentContext(t.coreRoot), force)) add(r);
  for (const r of forkClassifier(t, force)) add(r);
  return [...byRel.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

/** Copy one or more agent-context files (soul.md / rules.md / security.md). */
function forkAgentContext(t: ForkTarget, files: string[], force: boolean): CopyResult[] {
  return files.map((file) => {
    const src = path.join(t.coreRoot, "agent-context", file);
    return copyFile(src, path.join(t.instanceDir, "agent-context", file), `agent-context/${file}`, force);
  });
}

/**
 * The base classifier prompt files (issue #164) — the framing/disambiguation
 * template the intent classifier composes per-workflow categories into, plus
 * the re-triage novelty gate. Each workflow's own category text lives in its
 * YAML, so it already travels with `fork <workflow>`; these are the standalone
 * base prompts a deployment forks to retune the router's classification.
 */
export const CLASSIFIER_PROMPTS = ["prompts/classifier.md", "prompts/classify-adds-info.md"];

/** Copy the base classifier prompt files into the overlay (skip any absent from core). */
function forkClassifier(t: ForkTarget, force: boolean): CopyResult[] {
  const results: CopyResult[] = [];
  for (const rel of CLASSIFIER_PROMPTS) {
    const src = path.join(t.coreRoot, "workflows", rel);
    if (!fs.existsSync(src)) continue;
    results.push(copyFile(src, path.join(t.instanceDir, "workflows", rel), `workflows/${rel}`, force));
  }
  return results;
}

/** Built-in agent-context filenames (e.g. soul.md, rules.md, security.md). */
export function builtinAgentContext(coreRoot: string): string[] {
  const dir = path.join(coreRoot, "agent-context");
  if (!isDir(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort();
}

// ── reporting ──────────────────────────────────────────────────────────────

function printSummary(t: ForkTarget, results: CopyResult[]): void {
  const sym: Record<Action, string> = {
    copied: chalk.green("＋ copied"),
    overwritten: chalk.yellow("↻ overwritten"),
    skipped: chalk.dim("• skipped (exists)"),
  };
  console.log(chalk.bold(`Forked into ${t.instanceDir}\n`));
  for (const r of results) {
    console.log(`  ${sym[r.action]}  ${r.rel}`);
  }
  const copied = results.filter((r) => r.action !== "skipped").length;
  const skipped = results.length - copied;
  console.log(
    chalk.dim(
      `\n${copied} written, ${skipped} skipped.` +
        (skipped ? "  Re-run with --force to overwrite." : ""),
    ),
  );
  console.log(
    chalk.dim("\nNext: edit the files in instance/, commit the overlay, then ") +
      chalk.cyan("lastlight server restart agent") +
      chalk.dim("."),
  );
}

/** `lastlight fork` with no target — list forkable workflows + context files. */
function listForkable(t: ForkTarget): void {
  configureWorkflowAssets({ builtInRoot: t.coreRoot });
  const forked = new Set(
    enumerateOverlayAssets({ coreRoot: t.coreRoot, overlayRoot: t.instanceDir }).map((a) => `${a.type}:${a.name}`),
  );
  const mark = (key: string): string => (forked.has(key) ? chalk.green(" (forked)") : "");

  console.log(chalk.bold("Forkable workflows") + chalk.dim(`  (prompts + skills)  →  ${t.instanceDir}\n`));
  for (const name of builtInWorkflowNames(t.coreRoot)) console.log(`  ${name}`);
  const context = builtinAgentContext(t.coreRoot);
  if (context.length) {
    console.log(chalk.bold("\nForkable agent-context") + chalk.dim("  (lastlight fork agent-context)\n"));
    for (const file of context) console.log(`  ${file}${mark(`agent-context:${file}`)}`);
  }
  console.log(chalk.bold("\nForkable classifier") + chalk.dim("  (lastlight fork classifier)\n"));
  for (const rel of CLASSIFIER_PROMPTS) {
    console.log(`  ${rel}${mark(`prompt:${path.basename(rel)}`)}`);
  }
  console.log(chalk.dim("\nFork one with: ") + chalk.cyan("lastlight fork <name>"));
  console.log(chalk.dim("Fork everything with: ") + chalk.cyan("lastlight fork all"));
}

// ── entry point ────────────────────────────────────────────────────────────

/**
 * `lastlight fork [target] [sub]` — dispatch on an explicit target.
 *   - (none)                       → list forkable targets
 *   - "all"                        → every workflow (+ prompts & skills) + context + classifier
 *   - "agent-context" [file]       → all context files, or one named file
 *   - "classifier"                 → the base intent-classifier prompt files
 *   - "<workflow>"                 → the workflow's prompts + skills (never its YAML)
 * Agent-context is never inferred from a bare filename — it's only reached via
 * the literal `agent-context` target.
 */
export async function fork(args: string[], opts: ForkOpts): Promise<void> {
  const [target, sub] = args;
  const t = resolveForkTarget(opts);
  if (!hasBuiltins(t.coreRoot)) {
    // Defensive: `resolveCoreRoot` now throws a `--home` pointer when no
    // candidate ships built-ins (the lean CLI bundles none), so this only
    // guards the direct-return branches of `resolveForkTarget`.
    console.error(
      chalk.red(`No built-in assets found at ${t.coreRoot} (expected workflows/ + skills/).`) +
        chalk.dim(`\n  The lastlight install looks incomplete — try reinstalling, or pass --home <checkout>.`),
    );
    process.exit(1);
  }

  if (!target) {
    listForkable(t);
    return;
  }

  configureWorkflowAssets({ builtInRoot: t.coreRoot });

  // `fork all` — every workflow (+ its prompts & skills) plus all agent-context.
  if (target === "all") {
    printSummary(t, forkAll(t, opts.force ?? false));
    console.log(WORKFLOW_YAML_NOTE);
    return;
  }

  // agent-context — `fork agent-context [file]`. All files, or one named file.
  if (target === "agent-context") {
    const available = builtinAgentContext(t.coreRoot);
    if (!available.length) { console.error(chalk.red("No agent-context files found.")); process.exit(1); }
    let files = available;
    if (sub) {
      const file = sub.endsWith(".md") ? sub : `${sub}.md`;
      if (!available.includes(file)) {
        console.error(chalk.red(`Unknown agent-context file: ${sub}`) + chalk.dim(`\n  Available: ${available.join(", ")}`));
        process.exit(1);
      }
      files = [file];
    }
    printSummary(t, forkAgentContext(t, files, opts.force ?? false));
    return;
  }

  // classifier — the base intent-classifier prompts (issue #164).
  if (target === "classifier") {
    printSummary(t, forkClassifier(t, opts.force ?? false));
    return;
  }

  // Otherwise treat it as a workflow name.
  const names = builtInWorkflowNames(t.coreRoot);
  if (!names.includes(target)) {
    console.error(
      chalk.red(`Unknown fork target: ${target}`) +
        chalk.dim(`\n  Workflows: ${names.join(", ")}`) +
        chalk.dim(`\n  Agent-context: "agent-context" (optionally a file, e.g. agent-context soul.md).`) +
        chalk.dim(`\n  Classifier: "classifier".`) +
        chalk.dim(`\n  Everything: "all".`),
    );
    process.exit(1);
  }
  printSummary(t, forkWorkflow(t, target, opts.force ?? false));
  console.log(WORKFLOW_YAML_NOTE);
}

const WORKFLOW_YAML_NOTE =
  chalk.yellow("\n! The workflow YAML was NOT copied.") +
  chalk.dim(
    " Workflows run on the durable engine, compiled into the image, so an overlay can't change a" +
      " workflow's steps or add a workflow yet (overlay TypeScript workflows are planned). Its" +
      " prompts and skills, copied above, do take effect; so do config.yaml's models, variants," +
      " approval, gate, fix and review settings.",
  );
