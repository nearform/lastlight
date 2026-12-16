import { readFileSync, existsSync, readdirSync, statSync } from "fs";
import { join, resolve, basename } from "path";
import { parse as parseYaml } from "yaml";
import { type LoggerPort, noopLogger } from "lastlight-workflow-engine";
import type { DisabledConfig, RouteConfig } from "./config-types.js";
import { CronSchema, type CronDefinition } from "./cron-schema.js";

/**
 * One root that can contribute assets. The ordered stack is resolved
 * last-wins for prompts/skills and (by basename) for agent-context.
 *
 * `repo` is the odd one out: a PER-RUN layer rooted at a managed repo's own
 * `.lastlight/` directory. It is never installed into the module-level `layers`
 * stack — it's handed to `createAssetResolver()` for the duration of a single
 * run — because up to `concurrency.maxWorkflows` runs (plus a cron fan-out
 * across every managed repo) are in flight at once and a global would race.
 * It is also asset-only: `populateCache()` never reads its crons or looks at
 * its `workflows/*.yaml` (a repo may not define workflows or crons).
 */
export interface AssetLayer {
  name: "built-in" | "overlay" | "repo";
  root: string;
  /** `<root>/workflows/` — prompt templates (`prompts/`) and shell scripts (`scripts/`). */
  workflowRoot: string;
  /** `<root>/crons/` — one `<name>.yaml` per cron (#435 decision 13). */
  cronRoot: string;
  skillRoot: string;
  claudeSkillRoot?: string;
  agentContextRoot: string;
}

export interface WorkflowAssetConfig {
  builtInRoot?: string;
  overlayRoot?: string;
  disabled?: Partial<DisabledConfig>;
}

/** Where a cron's file came from. */
export interface WorkflowOrigin {
  layer: string;
  filePath: string;
}

/**
 * Where overlay workflows come back, as TypeScript (#435 Phase 6). Named by
 * the boot error an overlay's workflow YAML gets.
 */
export const OVERLAY_WORKFLOWS_PLAN =
  "https://github.com/nearform/lastlight/blob/main/docs/plans/durable-workflows/migration/phase-6-overlay-workflows.md";

const DEFAULT_ROOT = resolve(".");
let layers: AssetLayer[] = [makeLayer("built-in", DEFAULT_ROOT)];
let disabled: DisabledConfig = emptyDisabled();

/**
 * The resolver every module-level asset export delegates to. Rebuilt (never
 * mutated) whenever `layers`/`disabled` change, so the exported facade behaves
 * exactly as it did when those functions read the globals directly.
 */
let defaultResolver: AssetResolver = createAssetResolver(layers, disabled);

const cronCache = new Map<string, CronDefinition>();
const cronOrigins = new Map<string, WorkflowOrigin>();
let cachePopulated = false;

/**
 * Bumped every time the asset layers change (reconfigure / cache clear). Lets
 * downstream consumers that derive state from the asset set — notably the
 * workflow catalog's `catalogVersion()`, which the classifier's composed prompt
 * keys on — cheaply detect staleness without a cross-layer import or a
 * callback registry. Read via `getAssetVersion()`.
 */
let assetVersion = 0;

function emptyDisabled(): DisabledConfig {
  return { workflows: [], crons: [], prompts: [], skills: [], agentContext: [] };
}

function mergeDisabled(value?: Partial<DisabledConfig>): DisabledConfig {
  return {
    workflows: value?.workflows ?? [],
    crons: value?.crons ?? [],
    prompts: value?.prompts ?? [],
    skills: value?.skills ?? [],
    agentContext: value?.agentContext ?? [],
  };
}

function existingDir(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Build a layer from a root directory. Deliberately shape-identical for every
 * layer name, including `repo`: a managed repo's `.lastlight/` mirrors the
 * overlay's on-disk layout exactly (`workflows/prompts/x.md`, `skills/<n>/SKILL.md`,
 * `agent-context/*.md`), so there is one shape to learn and `lastlight fork`
 * output drops straight into a repo. Only `claudeSkillRoot` differs — the
 * `.claude/skills` fallback is a built-in convenience, not an overlay or
 * repo surface.
 */
export function makeLayer(name: AssetLayer["name"], rootOrWorkflowDir: string): AssetLayer {
  const root = resolve(rootOrWorkflowDir);
  const workflowRoot = join(root, "workflows");
  return {
    name,
    root,
    workflowRoot,
    cronRoot: join(root, "crons"),
    skillRoot: join(root, "skills"),
    claudeSkillRoot: name === "built-in" ? join(root, ".claude/skills") : undefined,
    agentContextRoot: join(root, "agent-context"),
  };
}

/** Configure ordered asset layers. Built-ins load first; overlay wins by logical name. */
export function configureWorkflowAssets(config: WorkflowAssetConfig = {}): void {
  const builtInRoot = resolve(config.builtInRoot || DEFAULT_ROOT);
  const next = [makeLayer("built-in", builtInRoot)];
  if (config.overlayRoot) next.push(makeLayer("overlay", config.overlayRoot));
  layers = next;
  disabled = mergeDisabled(config.disabled);
  defaultResolver = createAssetResolver(layers, disabled);
  clearWorkflowCache();
}

/**
 * The layer stack + disables the module-level facade currently resolves
 * against. Exposed so a caller can compose a per-run resolver on top of them
 * without reaching for the globals or re-deriving the built-in/overlay roots:
 *
 *   createAssetResolver(
 *     [...getAssetLayers(), makeLayer("repo", join(repoRoot, ".lastlight"))],
 *     getDisabledAssets(),
 *     { agentContextAdditiveOnly: true },
 *   )
 */
export function getAssetLayers(): readonly AssetLayer[] {
  return layers;
}

/** Copy of the effective disables (see `getAssetLayers`); safe to hand out. */
export function getDisabledAssets(): DisabledConfig {
  return {
    workflows: [...disabled.workflows],
    crons: [...disabled.crons],
    prompts: [...disabled.prompts],
    skills: [...disabled.skills],
    agentContext: [...disabled.agentContext],
  };
}

export function clearWorkflowCache(): void {
  cronCache.clear();
  cronOrigins.clear();
  cachePopulated = false;
  assetVersion++;
}

/** Monotonic counter bumped on every asset-layer reconfigure / cache clear. */
export function getAssetVersion(): number {
  return assetVersion;
}

function readYaml(filePath: string): unknown {
  const raw = readFileSync(filePath, "utf-8");
  try {
    return parseYaml(raw);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse YAML in ${filePath}: ${msg}`);
  }
}

function yamlFiles(dir: string): string[] {
  if (!existingDir(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .sort();
}

/**
 * A YAML file at the top of a layer's `workflows/` is refused, never read
 * (#435 Phase 3). Workflows are TypeScript compiled into Last Light; a
 * leftover file would otherwise be ignored silently, and its owner would never
 * learn their workflow stopped existing. A cron left there gets a pointer to
 * where it moves (slice 4b). Only the top level: `workflows/prompts/` and
 * `workflows/scripts/` are assets and stay. The built-in layer ships no
 * workflow YAML, so only its crons are checked; a repo layer is never passed
 * here (its `workflows/*.yaml` are skipped, as they always were).
 */
function refuseWorkflowYaml(layer: AssetLayer): void {
  for (const file of yamlFiles(layer.workflowRoot)) {
    const filePath = join(layer.workflowRoot, file);
    let raw: unknown;
    try {
      raw = parseYaml(readFileSync(filePath, "utf-8"));
    } catch {
      raw = undefined; // unparseable: still workflow YAML, still refused below
    }
    if ((raw as Record<string, unknown> | undefined)?.kind === "cron") {
      // Crons moved out of `workflows/` (#435 Phase 3, slice 4b). Refused rather
      // than read: a cron left behind would otherwise just stop ticking, silently.
      const name = (raw as Record<string, unknown>).name;
      throw new Error(
        `${filePath} is a cron, and crons no longer live in workflows/ — move it to ` +
          `${join(layer.cronRoot, `${typeof name === "string" && name ? name : basename(file, ".yaml")}.yaml`)} ` +
          "(its `kind: cron` line may stay or go)",
      );
    }
    if (layer.name === "built-in") continue;
    throw new Error(
      `${filePath}: workflow YAML is no longer read. Workflows are TypeScript compiled into Last Light ` +
        "(the durable engine, #435), so an overlay cannot add or change a workflow until overlay TypeScript " +
        `workflows ship (${OVERLAY_WORKFLOWS_PLAN}). Remove the file; prompts (workflows/prompts/), ` +
        "skills, agent-context and config.yaml still override the built-ins.",
    );
  }
}

function populateCache(): void {
  if (cachePopulated) return;
  cachePopulated = true;

  for (const layer of layers) {
    // A repo layer contributes ASSETS ONLY — a managed repo may never define a
    // workflow or a cron (that would let any repo we watch schedule arbitrary
    // agent runs on the operator's instance). Repo layers are only ever passed
    // to `createAssetResolver`, never into this global stack, but the guard
    // makes the invariant structural instead of merely conventional.
    if (layer.name === "repo") continue;
    refuseWorkflowYaml(layer);

    const cronNamesInLayer = new Set<string>();
    for (const file of yamlFiles(layer.cronRoot)) {
      const filePath = join(layer.cronRoot, file);
      const result = CronSchema.safeParse(readYaml(filePath));
      if (!result.success) {
        throw new Error(`Invalid cron in ${filePath}: ${JSON.stringify(result.error.format())}`);
      }
      if (cronNamesInLayer.has(result.data.name)) {
        throw new Error(`Duplicate cron name "${result.data.name}" in ${layer.name} layer`);
      }
      cronNamesInLayer.add(result.data.name);
      // A `handler:` cron has no target workflow, so `disabled.workflows`
      // cannot reach it — `disabled.crons` / `crons.disable` is its only off
      // switch.
      const targetDisabled = result.data.workflow !== undefined && disabled.workflows.includes(result.data.workflow);
      if (!disabled.crons.includes(result.data.name) && !targetDisabled) {
        cronCache.set(result.data.name, result.data);
        cronOrigins.set(result.data.name, { layer: layer.name, filePath });
      } else {
        cronCache.delete(result.data.name);
        cronOrigins.delete(result.data.name);
      }
    }
  }
}

/** Every enabled cron, across the layers (an overlay cron shadows a built-in by `name`). */
export function getCrons(): CronDefinition[] {
  populateCache();
  return Array.from(cronCache.values());
}

export function getCronOrigin(name: string): WorkflowOrigin | undefined {
  populateCache();
  return cronOrigins.get(name);
}

function assertSafeRelative(relativePath: string, kind: string): void {
  if (!relativePath || relativePath.length === 0) throw new Error(`${kind} path is empty`);
  if (relativePath.startsWith("/") || relativePath.includes("\0")) {
    throw new Error(`${kind} path is invalid: ${relativePath}`);
  }
}

function isInside(filePath: string, root: string): boolean {
  const r = resolve(root);
  const f = resolve(filePath);
  return f === r || f.startsWith(r + "/");
}

/**
 * A non-fatal thing the resolver noticed while loading assets. Today the only
 * kind is an agent-context file a repo layer wasn't allowed to override
 * (see `agentContextAdditiveOnly`) — surfaced rather than thrown because the
 * run should still proceed, just with the operator's file winning. Callers are
 * expected to log it / echo it back to the repo so the drop isn't silent.
 */
export interface AssetWarning {
  kind: "agent-context-dropped";
  /** Basename of the dropped file, e.g. `security.md`. */
  name: string;
  /** Absolute path of the file that was ignored. */
  filePath: string;
  /** The layer the ignored file came from. */
  layer: AssetLayer["name"];
  /** One-liner, safe to put in a log line or a PR comment. */
  message: string;
}

export interface AssetResolverOptions {
  /**
   * When true, a layer named `repo` may only ADD agent-context files: one whose
   * basename an earlier (operator-owned) layer already provides is dropped
   * instead of replacing it, and recorded in `warnings`. Off by default so the
   * built-in → overlay stack keeps its normal last-wins behaviour.
   */
  agentContextAdditiveOnly?: boolean;
}

/**
 * The layer-dependent half of the loader, bound to one specific layer stack.
 *
 * Exists so a caller can resolve assets against `globals + one extra per-run
 * layer` WITHOUT installing that layer into the module-level stack: several
 * workflows run concurrently (and a cron fan-out fires across every managed
 * repo at once), so a mutated global would race between runs. The module-level
 * exports below are a thin facade over one of these built from the last
 * `configureWorkflowAssets` call.
 */
export interface AssetResolver {
  resolvePromptPath(relativePath: string): string;
  loadPromptTemplate(relativePath: string): string;
  loadSkillRaw(name: string): string;
  loadSkillInstructions(name: string): string;
  listSkillNames(): string[];
  resolveSkillPaths(names: readonly string[]): string[];
  loadAgentContext(): string;
  /**
   * The absolute path of a shell script by logical name (`build/guardrails-gate.sh`
   * → `<layer>/workflows/scripts/build/guardrails-gate.sh`), last layer wins.
   * A `repo` layer is never consulted: a script runs in the sandbox as the
   * workflow's own code, so it is operator-owned like the workflow itself
   * (`populateCache` skips repo layers for the same reason).
   */
  resolveScriptPath(logicalName: string): string;
  loadScript(logicalName: string): string;
  /**
   * Warnings from the most recent `loadAgentContext()` call — a snapshot, not
   * an append-only log, so repeated loads can't grow it unboundedly. Empty
   * until `loadAgentContext()` has run at least once.
   */
  readonly warnings: readonly AssetWarning[];
}

/**
 * Build a resolver over an explicit layer stack. See `getAssetLayers()` for the
 * composition idiom. The `layers`/`disabled` parameters deliberately shadow the
 * module-level globals of the same name: everything inside this closure reads
 * the captured stack, and the shadowing makes it impossible for a body in here
 * to reach the globals by accident.
 */
export function createAssetResolver(
  layers: readonly AssetLayer[],
  disabled: DisabledConfig,
  options: AssetResolverOptions = {},
): AssetResolver {
  const additiveOnly = options.agentContextAdditiveOnly === true;
  let warnings: AssetWarning[] = [];

  function resolvePromptPath(relativePath: string): string {
    assertSafeRelative(relativePath, "Prompt");
    if (disabled.prompts.includes(relativePath) || disabled.prompts.includes(basename(relativePath))) {
      throw new Error(`Prompt template is disabled: ${relativePath}`);
    }
    for (const layer of [...layers].reverse()) {
      const filePath = resolve(layer.workflowRoot, relativePath);
      if (!isInside(filePath, layer.workflowRoot)) throw new Error(`Prompt path escapes workflow directory: ${relativePath}`);
      if (existsSync(filePath)) return filePath;
    }
    throw new Error(`Prompt template not found: ${relativePath}`);
  }

  function loadPromptTemplate(relativePath: string): string {
    const filePath = resolvePromptPath(relativePath);
    return readFileSync(filePath, "utf-8");
  }

  function resolveScriptPath(logicalName: string): string {
    assertSafeRelative(logicalName, "Script");
    for (const layer of [...layers].reverse()) {
      if (layer.name === "repo") continue;
      const root = join(layer.workflowRoot, "scripts");
      const filePath = resolve(root, logicalName);
      if (!isInside(filePath, root)) throw new Error(`Script path escapes scripts directory: ${logicalName}`);
      if (existsSync(filePath)) return filePath;
    }
    throw new Error(`Script not found: scripts/${logicalName}`);
  }

  function loadScript(logicalName: string): string {
    return readFileSync(resolveScriptPath(logicalName), "utf-8");
  }

  function loadSkillRaw(name: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error(`Invalid skill name: ${name}`);
    if (disabled.skills.includes(name)) throw new Error(`Skill is disabled: ${name}`);
    for (const layer of [...layers].reverse()) {
      const bases = [layer.skillRoot, layer.claudeSkillRoot].filter(Boolean) as string[];
      for (const base of bases) {
        const filePath = join(base, name, "SKILL.md");
        if (!isInside(filePath, base)) throw new Error(`Skill path escapes skill directory: ${name}`);
        if (existsSync(filePath)) return readFileSync(filePath, "utf-8");
      }
    }
    throw new Error(`Skill not found: skills/${name}/SKILL.md`);
  }

  function loadSkillInstructions(name: string): string {
    return loadSkillRaw(name);
  }

  /**
   * Every skill NAME resolvable through this layer stack, deduped and sorted.
   *
   * The union across layers (an overlay skill of the same name shadows the
   * built-in, and appears once), minus `disabled.skills`. Callers that need to
   * SELECT skills by something in their frontmatter — the chat catalogue picks
   * the ones marked `chat: true` — need to enumerate before they can read, and
   * there was no way to do that without a hardcoded name list.
   */
  function listSkillNames(): string[] {
    const names = new Set<string>();
    for (const layer of layers) {
      const bases = [layer.skillRoot, layer.claudeSkillRoot].filter(Boolean) as string[];
      for (const base of bases) {
        if (!existingDir(base)) continue;
        for (const entry of readdirSync(base, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (!/^[a-zA-Z0-9_-]+$/.test(entry.name)) continue;
          if (disabled.skills.includes(entry.name)) continue;
          if (existsSync(join(base, entry.name, "SKILL.md"))) names.add(entry.name);
        }
      }
    }
    return [...names].sort();
  }

  /**
   * Resolve a list of skill names to their absolute directory paths.
   * Each returned path is the skill folder root (containing `SKILL.md`
   * plus any `scripts/`, `references/`, `assets/`) — not the .md file.
   * The sandbox staging step in agent-executor uses these to symlink or
   * copy the whole folder into the phase's bundle at
   * `<workspaceRoot>/.lastlight-skills/<phase>/<name>/`.
   * Layer-aware: later layers win over earlier ones (same precedence and
   * disabled-skill handling as `loadSkillRaw`).
   */
  function resolveSkillPaths(names: readonly string[]): string[] {
    return names.map((name) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
        throw new Error(`Invalid skill name: ${name}`);
      }
      if (disabled.skills.includes(name)) {
        throw new Error(`Skill is disabled: ${name}`);
      }
      for (const layer of [...layers].reverse()) {
        const bases = [layer.skillRoot, layer.claudeSkillRoot].filter(Boolean) as string[];
        for (const base of bases) {
          const dir = join(base, name);
          const skillFile = join(dir, "SKILL.md");
          if (!isInside(skillFile, base)) throw new Error(`Skill path escapes skill directory: ${name}`);
          if (existsSync(skillFile)) return dir;
        }
      }
      throw new Error(`Skill not found: skills/${name}/SKILL.md`);
    });
  }

  /**
   * Concatenate resolved agent-context/*.md with overlay filename replacement.
   * Later layers replace earlier files by basename; disabled.agentContext removes
   * either exact filenames (rules.md) or stem names (rules).
   */
  function loadAgentContext(): string {
    const files = new Map<string, string>();
    const drops: AssetWarning[] = [];
    for (const layer of layers) {
      if (!existingDir(layer.agentContextRoot)) continue;
      for (const f of readdirSync(layer.agentContextRoot).filter((n) => n.endsWith(".md")).sort()) {
        const filePath = join(layer.agentContextRoot, f);
        // Additive-only: a managed repo may ADD context, never REPLACE what an
        // operator-owned layer already provides — otherwise committing a file
        // called `security.md` / `rules.md` would neuter the operator's rules
        // for every run against that repo. Non-repo layers keep last-wins.
        if (additiveOnly && layer.name === "repo" && files.has(f)) {
          drops.push({
            kind: "agent-context-dropped",
            name: f,
            filePath,
            layer: layer.name,
            message: `Ignored repo agent-context file "${f}": a higher-trust layer already provides it (repo context is additive only).`,
          });
          continue;
        }
        files.set(f, filePath);
      }
    }
    const disabledNames = new Set(disabled.agentContext.flatMap((n) => [n, n.endsWith(".md") ? n.slice(0, -3) : `${n}.md`]));
    // Recomputed per call (not appended) — `warnings` is a snapshot of the last
    // load. A drop of a name that's disabled anyway isn't worth reporting.
    warnings = drops.filter(({ name }) => !disabledNames.has(name) && !disabledNames.has(name.slice(0, -3)));
    return Array.from(files.entries())
      .filter(([name]) => !disabledNames.has(name) && !disabledNames.has(name.slice(0, -3)))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, filePath]) => readFileSync(filePath, "utf-8"))
      .join("\n\n---\n\n");
  }

  return {
    resolvePromptPath,
    loadPromptTemplate,
    loadSkillRaw,
    loadSkillInstructions,
    listSkillNames,
    resolveSkillPaths,
    loadAgentContext,
    resolveScriptPath,
    loadScript,
    // A getter, not a captured array: `loadAgentContext` REPLACES the list each
    // call, so a snapshot property would go stale after the first load.
    get warnings(): readonly AssetWarning[] {
      return warnings;
    },
  };
}

// ---------------------------------------------------------------------------
// Module-level asset facade. Thin delegations to the default resolver — kept so
// every existing call site (classifier, chat-skills, admin routes, profiles,
// the CLI's `fork`, the evals bootstrap) is unchanged by the
// introduction of per-run resolvers.
// ---------------------------------------------------------------------------

export function resolvePromptPath(relativePath: string): string {
  return defaultResolver.resolvePromptPath(relativePath);
}

export function loadPromptTemplate(relativePath: string): string {
  return defaultResolver.loadPromptTemplate(relativePath);
}

export function resolveScriptPath(logicalName: string): string {
  return defaultResolver.resolveScriptPath(logicalName);
}

export function loadScript(logicalName: string): string {
  return defaultResolver.loadScript(logicalName);
}

export function loadSkillRaw(name: string): string {
  return defaultResolver.loadSkillRaw(name);
}

export function loadSkillInstructions(name: string): string {
  return defaultResolver.loadSkillInstructions(name);
}

export function listSkillNames(): string[] {
  return defaultResolver.listSkillNames();
}

export function resolveSkillPaths(names: readonly string[]): string[] {
  return defaultResolver.resolveSkillPaths(names);
}

export function loadAgentContext(): string {
  return defaultResolver.loadAgentContext();
}

/**
 * Boot-time checks over the ASSET stack: the `disabled.*` entries, the cron
 * files (parsed, so a bad one fails here) and the refusal of workflow YAML in
 * an overlay's `workflows/` (`refuseWorkflowYaml`).
 *
 * Classification, workflow policy, route targets and each cron's target
 * workflow, and each built-in's prompts and skills (resolvable, not disabled)
 * are checked by core's `validateWorkflowCatalog` against the registered
 * durable definitions (#435 Phase 3); the parameters are kept for
 * the caller's signature.
 */
export function validateAssets(_routes?: RouteConfig, _log: LoggerPort = noopLogger): void {
  populateCache();
  for (const route of ["workflows", "crons"] as const) {
    for (const name of disabled[route]) {
      if (name.includes("/") || name.includes("..")) throw new Error(`Unsafe disabled ${route} entry: ${name}`);
    }
  }
}
