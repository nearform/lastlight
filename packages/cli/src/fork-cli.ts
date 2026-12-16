/**
 * Host-local `lastlight fork <target>` — copy a built-in workflow's TypeScript
 * (and, with `--with-assets`, every prompt and skill it declares), or the
 * agent-context files (`soul.md` and friends), into the deployment overlay so
 * they can be edited per-deployment.
 *
 * Like `lastlight server …`, this operates on files in a working directory —
 * not over HTTP. The overlay wins by name at startup: `workflows/<name>.ts`
 * replaces the built-in of that name (#435 Phase 6), and a prompt or skill
 * shadows the built-in by logical name.
 *
 *   lastlight fork pr-review          # workflows/pr-review.ts → instance/
 *   lastlight fork pr-review --with-assets   # … plus its prompts + skills
 *   lastlight fork pr-review --upstream-diff # what changed upstream since the fork
 *   lastlight fork agent-context      # soul.md / rules.md / security.md → instance/
 *   lastlight fork agent-context soul.md   # just one context file (explicit)
 *   lastlight fork                    # list forkable targets (and what's already forked)
 *
 * Targets are explicit: a bare name is a workflow, agent-context is forked only
 * via the literal `agent-context` target — never guessed from a filename.
 *
 * Everything comes from the core checkout as DATA, because the CLI may never
 * import `lastlight-core`:
 * - the workflow's source is core's snapshot `workflow-sources/<name>@<version>.ts`
 *   at the version `workflow-sources/current.json` names (a byte copy of the
 *   port, pinned by core's `workflow-sources.test.ts`). The fork rewrites only
 *   `version: "<v>"` to `"<v>-fork.1"` and adds `forkedFrom: { workflow, version }`;
 *   the port imports only public modules, so the copy compiles in the overlay.
 * - which prompts and skills it uses is `workflow-assets.json` (each
 *   built-in's declared `assets`, written and pinned by core's
 *   `workflow-assets-manifest.test.ts`).
 */
import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import { createTwoFilesPatch } from "diff";
import {
  configureWorkflowAssets,
  resolveSkillPaths,
} from "lastlight-shared";
import { resolveServerHome } from "./cli-config.js";
import { enumerateOverlayAssets } from "lastlight-shared";

export interface ForkOpts {
  /** `--home <dir>` override for the working directory (the core checkout). */
  home?: string;
  /** `--force` — overwrite files that already exist in the overlay. */
  force?: boolean;
  /** `--with-assets` — `fork <workflow>` also copies the prompts + skills it declares. */
  withAssets?: boolean;
  /** `--upstream-diff` — `fork <workflow>` prints what changed upstream since the fork instead. */
  upstreamDiff?: boolean;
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

/** Copy every prompt and skill a workflow declares (`--with-assets`, `fork all`, `repo fork`). */
function forkWorkflowAssets(t: ForkTarget, name: string, force: boolean): CopyResult[] {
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

// ── workflow source (TypeScript) ──────────────────────────────────────────

/** Core's built-in source snapshots (`apps/server/workflow-sources/`). */
export const WORKFLOW_SOURCES_DIR = "workflow-sources";

/** Each built-in's current version, from `<coreRoot>/workflow-sources/current.json`. */
export function currentBuiltInVersions(coreRoot: string): Record<string, string> {
  const file = path.join(coreRoot, WORKFLOW_SOURCES_DIR, "current.json");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
  } catch (err: unknown) {
    throw new Error(
      `Could not read ${file}: ${(err as Error).message}. ` +
        "Point --home at a core checkout at the version this CLI matches (one that ships workflow-sources/).",
    );
  }
}

/** A built-in's snapshot at `version` (`workflow-sources/<name>@<version>.ts`). */
export function builtInSource(coreRoot: string, name: string, version: string): string {
  const file = path.join(coreRoot, WORKFLOW_SOURCES_DIR, `${name}@${version}.ts`);
  if (!fs.existsSync(file)) throw new Error(`No source snapshot for ${name}@${version} (${file})`);
  return fs.readFileSync(file, "utf8");
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The fork of a built-in's source: `version: "<v>"` becomes `"<v>-fork.1"`
 * (a replacement must not reuse the built-in's version) and
 * `forkedFrom: { workflow, version }` is added after it. Nothing else changes.
 * Throws unless the definition's version line appears exactly once.
 */
export function rewriteForFork(source: string, name: string, version: string): string {
  const line = new RegExp(`^([ \\t]*)version:\\s*"${escapeRe(version)}",[ \\t]*$`, "gm");
  const matches = [...source.matchAll(line)];
  if (matches.length !== 1) {
    throw new Error(`${name}@${version}: expected one \`version: "${version}",\` line in its source, found ${matches.length}`);
  }
  const indent = matches[0]![1]!;
  return source.replace(
    line,
    () => `${indent}version: "${version}-fork.1",\n${indent}forkedFrom: { workflow: "${name}", version: "${version}" },`,
  );
}

/** A fork's `forkedFrom: { workflow, version }`, read from its source; undefined when it has none. */
export function readForkedFrom(source: string): { workflow: string; version: string } | undefined {
  const block = /\bforkedFrom\s*:\s*\{([^}]*)\}/.exec(source)?.[1];
  if (!block) return undefined;
  const workflow = /\bworkflow\s*:\s*["'`]([^"'`]+)["'`]/.exec(block)?.[1];
  const version = /\bversion\s*:\s*["'`]([^"'`]+)["'`]/.exec(block)?.[1];
  return workflow && version ? { workflow, version } : undefined;
}

/** `<overlay>/workflows/<name>.ts`. */
export const forkedWorkflowPath = (instanceDir: string, name: string): string =>
  path.join(instanceDir, "workflows", `${name}.ts`);

/**
 * Write the fork of a built-in's current source into `<overlay>/workflows/<name>.ts`.
 * Throws when the file exists and `force` is not set: a fork is the
 * operator's code from then on, never silently replaced.
 */
function forkWorkflowSource(t: ForkTarget, name: string, force: boolean): CopyResult {
  const version = currentBuiltInVersions(t.coreRoot)[name];
  if (!version) throw new Error(`${name} has no source snapshot in ${path.join(t.coreRoot, WORKFLOW_SOURCES_DIR)}`);
  const dest = forkedWorkflowPath(t.instanceDir, name);
  const rel = `workflows/${name}.ts`;
  const exists = fs.existsSync(dest);
  if (exists && !force) {
    throw new ForkExistsError(
      `${dest} already exists: ${name} is already forked.\n` +
        `  Edit it (bump its version on every change), see what changed upstream with ` +
        `lastlight fork ${name} --upstream-diff, or pass --force to overwrite it (your edits are lost).`,
    );
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, rewriteForFork(builtInSource(t.coreRoot, name, version), name, version));
  return { rel, action: exists ? "overwritten" : "copied" };
}

/** A refused fork: the overlay already has the file. */
export class ForkExistsError extends Error {}

/** A minimal unified diff of two texts, coloured for a terminal. */
function colourPatch(patch: string): string {
  return patch
    .split("\n")
    .map((l) =>
      l.startsWith("+++") || l.startsWith("---")
        ? chalk.bold(l)
        : l.startsWith("+")
          ? chalk.green(l)
          : l.startsWith("-")
            ? chalk.red(l)
            : l.startsWith("@@")
              ? chalk.cyan(l)
              : l,
    )
    .join("\n");
}

/**
 * `fork <name> --upstream-diff`: the diff between the built-in the fork was
 * taken from (`forkedFrom.version`) and the current built-in, both from core's
 * snapshots. Returns the text to print; "up to date" when the versions match.
 */
export function upstreamDiff(t: ForkTarget, name: string): { upToDate: boolean; text: string } {
  const file = forkedWorkflowPath(t.instanceDir, name);
  if (!fs.existsSync(file)) {
    throw new Error(`${file} does not exist: ${name} is not forked here (lastlight fork ${name} forks it).`);
  }
  const from = readForkedFrom(fs.readFileSync(file, "utf8"));
  if (!from) {
    throw new Error(`${file} has no forkedFrom: { workflow, version }, so there is no upstream to diff against.`);
  }
  const current = currentBuiltInVersions(t.coreRoot)[from.workflow];
  if (!current) throw new Error(`${from.workflow} is no longer a built-in workflow: there is no upstream to diff against.`);
  if (current === from.version) {
    return { upToDate: true, text: `${name}: up to date (forked from ${from.workflow}@${from.version}, the current built-in).` };
  }
  const before = builtInSource(t.coreRoot, from.workflow, from.version);
  const after = builtInSource(t.coreRoot, from.workflow, current);
  const patch = createTwoFilesPatch(
    `${from.workflow}@${from.version}.ts`,
    `${from.workflow}@${current}.ts`,
    before,
    after,
    "forked from",
    "current built-in",
  );
  return {
    upToDate: false,
    text:
      `${name}: forked from ${from.workflow}@${from.version}; the built-in is now ${from.workflow}@${current}.\n` +
      `Upstream changes since the fork (apply what you want to ${file}, then bump its version):\n\n${patch}`,
  };
}

/**
 * Fork every ASSET — the prompts + skills every built-in workflow declares,
 * plus all agent-context files and the classifier prompts. No workflow code:
 * forking a workflow's TypeScript replaces it, which is one decision per
 * workflow (`fork <workflow>`). Shared assets (a skill or prompt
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
    for (const r of forkWorkflowAssets(t, name, force)) add(r);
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
 * definition's `classification`, so it travels with `fork <workflow>`; these are the standalone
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

function printSummary(t: ForkTarget, results: CopyResult[], restartHint = true): void {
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
  if (!restartHint) return;
  console.log(
    chalk.dim("\nNext: edit the files in instance/, commit the overlay, then ") +
      chalk.cyan("lastlight server restart agent") +
      chalk.dim("."),
  );
}

/** What to do with a freshly forked workflow. */
function printWorkflowNext(name: string): void {
  console.log(
    chalk.dim(`\nworkflows/${name}.ts now replaces the built-in ${name} (version "<v>-fork.1"). Edit it, bumping`) +
      chalk.dim("\nits version on every change (boot refuses an edit under the same version). Its prompts and skills") +
      chalk.dim("\nstill come from core unless forked too (") +
      chalk.cyan(`lastlight fork ${name} --with-assets`) +
      chalk.dim(").\nCommit the overlay; ") +
      chalk.cyan("lastlight server update") +
      chalk.dim(" typechecks it in the release's image before restarting. Later, ") +
      chalk.cyan(`lastlight fork ${name} --upstream-diff`) +
      chalk.dim(" shows what changed upstream."),
  );
}

/** `lastlight fork` with no target — list forkable workflows + context files. */
function listForkable(t: ForkTarget): void {
  configureWorkflowAssets({ builtInRoot: t.coreRoot });
  const forked = new Set(
    enumerateOverlayAssets({ coreRoot: t.coreRoot, overlayRoot: t.instanceDir }).map((a) => `${a.type}:${a.name}`),
  );
  const mark = (key: string): string => (forked.has(key) ? chalk.green(" (forked)") : "");

  console.log(chalk.bold("Forkable workflows") + chalk.dim(`  (TypeScript; --with-assets adds its prompts + skills)  →  ${t.instanceDir}\n`));
  for (const name of builtInWorkflowNames(t.coreRoot)) {
    const forkedHere = fs.existsSync(forkedWorkflowPath(t.instanceDir, name));
    console.log(`  ${name}${forkedHere ? chalk.green(" (forked)") : ""}`);
  }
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
  console.log(chalk.dim("Fork every prompt, skill and agent-context file (no workflow code): ") + chalk.cyan("lastlight fork all"));
}

// ── entry point ────────────────────────────────────────────────────────────

/**
 * `lastlight fork [target] [sub]` — dispatch on an explicit target.
 *   - (none)                       → list forkable targets
 *   - "all"                        → every workflow's prompts & skills + context + classifier (no code)
 *   - "agent-context" [file]       → all context files, or one named file
 *   - "classifier"                 → the base intent-classifier prompt files
 *   - "<workflow>"                 → the workflow's TypeScript (`--with-assets`: + prompts & skills;
 *                                    `--upstream-diff`: what changed upstream since the fork)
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
    console.log(chalk.dim("\nNo workflow code was copied: fork one workflow's TypeScript with ") + chalk.cyan("lastlight fork <workflow>") + chalk.dim("."));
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
  if (opts.upstreamDiff) {
    try {
      const { upToDate, text } = upstreamDiff(t, target);
      console.log(upToDate ? chalk.green(text) : colourPatch(text));
    } catch (err: unknown) {
      console.error(chalk.red((err as Error).message));
      process.exit(1);
    }
    return;
  }
  let results: CopyResult[];
  try {
    results = [forkWorkflowSource(t, target, opts.force ?? false)];
  } catch (err: unknown) {
    console.error(chalk.red((err as Error).message));
    process.exit(1);
  }
  if (opts.withAssets) results.push(...forkWorkflowAssets(t, target, opts.force ?? false));
  printSummary(t, results, false);
  printWorkflowNext(target);
}
