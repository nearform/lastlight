/**
 * `lastlight-workflows check <overlayDir>` (#435 Phase 6, slice 4, decision 8):
 * validate an overlay's TypeScript workflows against THIS core, without a
 * database, before they are deployed.
 *
 * It runs inside the release's server image (`docker run … lastlight-workflows
 * check /overlay`), from `lastlight server update` before the restart and from
 * the overlay's own PR CI (`.github/workflows/validate.yml`), because only the
 * image has core's dependencies: an overlay workflow's bare imports resolve
 * against whatever Last Light has installed, and the CLI may never import core.
 *
 * Two passes, each reporting `file:line:col` relative to the overlay:
 *
 * 1. **Typecheck** every `.ts` under `<overlay>/workflows/` with core's own
 *    `typescript`. The files are copied into a temp directory beside a
 *    `node_modules` link to core's, so a bare import resolves exactly as the
 *    boot hook resolves it (from core's location, through each package's
 *    `exports`); `lastlight-core/workflows` maps to the public module next to
 *    this file (`dist` in the image, `src` in dev). `./x.js` finds `./x.ts`
 *    under `nodenext` as usual. Only diagnostics in overlay files count.
 * 2. **The boot loader's static checks** (only when the typecheck is clean):
 *    each top-level file exports a `definition` named after it, a replacement
 *    does not reuse the built-in's version, every declared prompt and skill
 *    resolves on the overlay + built-in layers (minus `disabled.*`), every
 *    prompt or skill the source names is declared in `assets`, and
 *    `config.yaml`'s `workflows.<name>:` blocks fit the workflows' options.
 *
 * 3. **Every DB-free boot refusal** (only when 1 and 2 are clean, and ALWAYS,
 *    even for an overlay with no `workflows/*.ts`): {@link runBootChecks}, the
 *    very function `startServer` runs, with `LASTLIGHT_OVERLAY_DIR` pointed at
 *    the overlay: `loadConfig` (a retired `routes:`, every config shape
 *    check), the asset layers, the overlay registry, the whole catalog
 *    (classification-intent clashes, policy, cron targets, `on:` triggers and
 *    the autonomy stages' `autonomyStage` matcher) and the option blocks.
 *    The first refusal is reported, as boot would log it.
 * 4. **The version rule** when the running server's records are given
 *    (`previousHashes`, from `lastlight-workflows hashes` in the live
 *    container): `overlayVersionProblems`, the rule boot applies to the state
 *    db, so an edited workflow without a version bump fails here instead of
 *    exiting 78 after the restart. Without records (a first deploy, the
 *    overlay's PR CI) it is skipped; boot still enforces it.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument, isMap, isPair, isScalar, LineCounter } from "yaml";
import type { WorkflowDefinition } from "lastlight-workflow-engine/durable";
import { createAssetResolver, makeLayer } from "lastlight-shared";
import { overlaySourceClosure, overlayWorkflowFiles } from "lastlight-shared/overlay-workflow-files";
import { builtInDurableWorkflows } from "../durable/workflows/index.js";
import { bootOptionBlockBase, validateWorkflowOptionBlocks } from "../workflow-options.js";
import { ConfigLoadError, runBootChecks } from "./boot-checks.js";
import { registerOverlayRoot } from "./hooks.js";
import { loadOverlayWorkflowFile, OverlayWorkflowError, type OverlayWorkflow } from "./load.js";
import { overlayVersionProblems, type OverlaySourceRecords } from "./versions.js";

/** One problem, located in the overlay. */
export interface CheckProblem {
  /** Path relative to the overlay root (`workflows/x.ts`, `config.yaml`). */
  file: string;
  line: number;
  col: number;
  message: string;
}

export interface CheckResult {
  /** The overlay's top-level workflow files checked (relative paths). */
  workflows: string[];
  problems: CheckProblem[];
}

/** `src/workflows/overlay` or `dist/workflows/overlay` → the package root (`apps/server`, `/app`). */
const HERE = dirname(fileURLToPath(import.meta.url));
export const CORE_ROOT = resolve(HERE, "..", "..", "..");

/** `lastlight-core/workflows` as this build of core ships it: `public.ts` beside `src`, `public.d.ts` in `dist`. */
function publicModulePath(): string {
  const ts = resolve(HERE, "..", "public.ts");
  return existsSync(ts) ? ts : resolve(HERE, "..", "public.d.ts");
}

export const formatProblem = (p: CheckProblem): string => `${p.file}:${p.line}:${p.col}: ${p.message}`;

/** Every `.ts` file under `<overlay>/workflows/`, relative to the overlay. */
function workflowTree(overlayDir: string): string[] {
  const root = join(overlayDir, "workflows");
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(full);
      } else if (e.isFile() && e.name.endsWith(".ts")) out.push(relative(overlayDir, full));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

/** 1-based line and column of `index` in `text`. */
function position(text: string, index: number): { line: number; col: number } {
  const before = text.slice(0, Math.max(0, index));
  const line = before.split("\n").length;
  return { line, col: index - before.lastIndexOf("\n") };
}

/** Where `pattern` first matches in `file` (line 1 when it does not). */
function locate(file: string, pattern: RegExp): { line: number; col: number } {
  const text = readFileSync(file, "utf8");
  const m = pattern.exec(text);
  return m ? position(text, m.index) : { line: 1, col: 1 };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ── pass 1: typecheck ───────────────────────────────────────────────────────

const TSC_LINE = /^(.+?)\((\d+),(\d+)\): (error TS\d+: .*)$/;

/**
 * Typecheck the overlay's workflow tree with core's `typescript`. Returns the
 * diagnostics in overlay files, located relative to the overlay.
 */
export function typecheckOverlay(overlayDir: string): CheckProblem[] {
  const files = workflowTree(overlayDir);
  if (!files.length) return [];
  const require = createRequire(import.meta.url);
  const tsc = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
  const tmp = mkdtempSync(join(tmpdir(), "lastlight-workflows-check-"));
  try {
    for (const rel of files) {
      mkdirSync(dirname(join(tmp, rel)), { recursive: true });
      cpSync(join(overlayDir, rel), join(tmp, rel));
    }
    // An ES module scope (a `.ts` with no package.json above it is CommonJS to
    // tsc), and core's node_modules where Node's resolution looks for it.
    writeFileSync(join(tmp, "package.json"), JSON.stringify({ type: "module", private: true }));
    symlinkSync(join(CORE_ROOT, "node_modules"), join(tmp, "node_modules"), "dir");
    writeFileSync(
      join(tmp, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "nodenext",
            moduleResolution: "nodenext",
            strict: true,
            esModuleInterop: true,
            skipLibCheck: true,
            forceConsistentCasingInFileNames: true,
            resolveJsonModule: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            types: ["node"],
            paths: { "lastlight-core/workflows": [publicModulePath()] },
          },
          include: ["workflows/**/*.ts"],
        },
        null,
        2,
      ),
    );
    const run = spawnSync(process.execPath, [tsc, "-p", join(tmp, "tsconfig.json"), "--pretty", "false"], {
      cwd: tmp,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (run.error) throw run.error;
    const problems: CheckProblem[] = [];
    let last: CheckProblem | undefined;
    let unparsed = "";
    for (const raw of `${run.stdout}${run.stderr}`.split("\n")) {
      const m = TSC_LINE.exec(raw);
      if (m) {
        const abs = resolve(tmp, m[1]!);
        last = undefined;
        if (!abs.startsWith(join(tmp, "workflows") + sep)) continue; // core's own files: not the overlay's problem
        last = { file: relative(tmp, abs), line: Number(m[2]), col: Number(m[3]), message: m[4]! };
        problems.push(last);
      } else if (raw.startsWith("  ") && last) {
        last.message += `\n${raw}`;
      } else if (raw.trim() && !m) {
        unparsed += `${raw}\n`;
      }
    }
    if (run.status !== 0 && !problems.length && unparsed.trim() && !/\(\d+,\d+\): error/.test(run.stdout)) {
      problems.push({ file: "workflows", line: 1, col: 1, message: `typecheck could not run: ${unparsed.trim()}` });
    }
    return problems;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── pass 2: the loader's static checks ──────────────────────────────────────

/** The prompts (`"prompts/x.md"`) and skills (`skills: [...]`) a workflow's source names, with where. */
function namedAssets(file: string): { kind: "prompt" | "skill"; name: string; file: string; index: number }[] {
  const out: { kind: "prompt" | "skill"; name: string; file: string; index: number }[] = [];
  for (const path of overlaySourceClosure(file)) {
    const text = readFileSync(path, "utf8");
    // The declaration itself is not a use.
    const assets = /\bassets\s*:\s*\{[^}]*\}/.exec(text);
    const outside = (i: number): boolean => !assets || i < assets.index || i >= assets.index + assets[0].length;
    for (const m of text.matchAll(/["'`](prompts\/[\w./-]+\.md)["'`]/g)) {
      if (outside(m.index!)) out.push({ kind: "prompt", name: m[1]!, file: path, index: m.index! });
    }
    for (const m of text.matchAll(/\bskills\s*:\s*\[([^\]]*)\]/g)) {
      if (!outside(m.index!)) continue;
      for (const s of m[1]!.matchAll(/["']([\w-]+)["']/g)) {
        out.push({ kind: "skill", name: s[1]!, file: path, index: m.index! + m[0].indexOf(s[0]) });
      }
    }
  }
  return out;
}

interface OverlayConfig {
  text: string;
  workflows: Record<string, Record<string, unknown>>;
  disabled: { prompts?: string[]; skills?: string[] };
  /** Line/col of `workflows.<name>` in config.yaml. */
  where(name?: string): { line: number; col: number };
}

function readOverlayConfig(overlayDir: string): OverlayConfig | undefined {
  const path = join(overlayDir, "config.yaml");
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  const js = (doc.toJS() ?? {}) as Record<string, unknown>;
  const block = js.workflows;
  const disabled = (js.disabled ?? {}) as OverlayConfig["disabled"];
  return {
    text,
    workflows: block && typeof block === "object" && !Array.isArray(block) ? (block as OverlayConfig["workflows"]) : {},
    disabled,
    where(name) {
      const root = doc.contents;
      let offset: number | undefined;
      if (isMap(root)) {
        const wf = root.items.find((p) => isPair(p) && isScalar(p.key) && p.key.value === "workflows");
        offset = (wf?.key as { range?: [number] } | undefined)?.range?.[0];
        if (name && wf && isMap(wf.value)) {
          const item = wf.value.items.find((p) => isPair(p) && isScalar(p.key) && p.key.value === name);
          offset = (item?.key as { range?: [number] } | undefined)?.range?.[0] ?? offset;
        }
      }
      if (offset === undefined) return { line: 1, col: 1 };
      const { line, col } = lines.linePos(offset);
      return { line, col };
    },
  };
}

async function loaderChecks(overlayDir: string): Promise<CheckProblem[]> {
  const problems: CheckProblem[] = [];
  const rel = (abs: string): string => relative(overlayDir, abs);
  const files = overlayWorkflowFiles(overlayDir);
  const config = readOverlayConfig(overlayDir);
  const resolver = createAssetResolver([makeLayer("built-in", CORE_ROOT), makeLayer("overlay", overlayDir)], {
    workflows: [],
    crons: [],
    prompts: config?.disabled.prompts ?? [],
    skills: config?.disabled.skills ?? [],
    agentContext: [],
  });
  registerOverlayRoot(overlayDir);
  const loaded: OverlayWorkflow[] = [];
  for (const file of files) {
    let w: OverlayWorkflow;
    try {
      w = await loadOverlayWorkflowFile(file);
    } catch (err) {
      const message = err instanceof OverlayWorkflowError ? err.message.slice(file.length + 2) : String(err);
      const at = /must be named after its workflow/.test(message)
        ? locate(file, /\bname\s*:\s*["'`]/)
        : /`definition`/.test(message)
          ? locate(file, /\bexport\s+(const|let|var|function)\s+definition\b|\bdefineWorkflow\s*\(/)
          : { line: 1, col: 1 };
      problems.push({ file: rel(file), ...at, message });
      continue;
    }
    loaded.push(w);
    const def = w.definition;
    const builtIn = builtInDurableWorkflows.find((b) => b.name === def.name);
    if (builtIn && builtIn.version === def.version) {
      problems.push({
        file: rel(file),
        ...locate(file, /\bversion\s*:\s*["'`]/),
        message:
          `replaces the built-in "${def.name}" but keeps its version "${def.version}": ` +
          `give the replacement its own version (e.g. "${def.version}-fork.1")`,
      });
    }
    const declaredPrompts = new Set(def.assets?.prompts ?? []);
    const declaredSkills = new Set(def.assets?.skills ?? []);
    for (const prompt of declaredPrompts) {
      try {
        resolver.resolvePromptPath(prompt);
      } catch (err) {
        problems.push({
          file: rel(file),
          ...locate(file, new RegExp(`["'\`]${escapeRe(prompt)}["'\`]`)),
          message: `declared prompt "${prompt}": ${(err as Error).message}`,
        });
      }
    }
    for (const skill of declaredSkills) {
      try {
        resolver.resolveSkillPaths([skill]);
      } catch (err) {
        problems.push({
          file: rel(file),
          ...locate(file, new RegExp(`["'\`]${escapeRe(skill)}["'\`]`)),
          message: `declared skill "${skill}": ${(err as Error).message}`,
        });
      }
    }
    for (const use of namedAssets(file)) {
      const declared = use.kind === "prompt" ? declaredPrompts : declaredSkills;
      if (declared.has(use.name)) continue;
      const text = readFileSync(use.file, "utf8");
      problems.push({
        file: rel(use.file),
        ...position(text, use.index),
        message:
          `${use.kind} "${use.name}" is used by workflow "${def.name}" but not declared in its assets ` +
          `(add it to \`assets: { ${use.kind === "prompt" ? "prompts" : "skills"}: [...] }\`; an undeclared asset fails the step)`,
      });
    }
  }
  if (config && Object.keys(config.workflows).length) {
    const names = new Set(loaded.map((w) => w.definition.name));
    const registered: WorkflowDefinition[] = [
      ...builtInDurableWorkflows.filter((d) => !names.has(d.name)),
      ...loaded.map((w) => w.definition),
    ];
    // One block at a time, so every bad block is reported, each at its own line.
    for (const [name, block] of Object.entries(config.workflows)) {
      try {
        validateWorkflowOptionBlocks({ [name]: block }, registered, bootOptionBlockBase(loaded));
      } catch (err) {
        problems.push({ file: "config.yaml", ...config.where(name), message: (err as Error).message });
      }
    }
  }
  return problems;
}

// ── pass 3 + 4: the boot's own refusals ─────────────────────────────────────

/** Where a boot refusal points: the file it names, else config.yaml or the workflows directory. */
function bootProblem(overlayDir: string, err: unknown): CheckProblem {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof OverlayWorkflowError) {
    return { file: relative(overlayDir, err.file), line: 1, col: 1, message: message.slice(err.file.length + 2) };
  }
  const file = err instanceof ConfigLoadError || /config\.yaml/.test(message) ? "config.yaml" : "workflows";
  return { file, line: 1, col: 1, message };
}

async function bootChecks(
  overlayDir: string,
  previousHashes: OverlaySourceRecords | undefined,
  requireSecrets: boolean,
): Promise<CheckProblem[]> {
  const prev = process.env.LASTLIGHT_OVERLAY_DIR;
  process.env.LASTLIGHT_OVERLAY_DIR = overlayDir;
  let overlay: OverlayWorkflow[];
  try {
    ({ overlay } = await runBootChecks({ requireSecrets }));
  } catch (err) {
    return [bootProblem(overlayDir, err)];
  } finally {
    if (prev === undefined) delete process.env.LASTLIGHT_OVERLAY_DIR;
    else process.env.LASTLIGHT_OVERLAY_DIR = prev;
  }
  if (!previousHashes) return [];
  return overlayVersionProblems(previousHashes, overlay).map((p) => ({
    file: relative(overlayDir, p.file),
    ...locate(p.file, /\bversion\s*:\s*["'`]/),
    message: `${p.message} (the running server recorded a different source under this version)`,
  }));
}

export interface CheckOptions {
  /**
   * The running server's `overlay-workflow-sources` records
   * (`lastlight-workflows hashes`). Given, the version rule is applied;
   * omitted (first deploy, PR CI), it is left to boot.
   */
  previousHashes?: OverlaySourceRecords;
  /**
   * `false` (`--no-secrets`, the overlay's PR CI): a secret the config
   * requires is not demanded from the environment. Every structural check
   * still runs. Default `true`, as boot.
   */
  requireSecrets?: boolean;
}

/**
 * Every pass over `<overlayDir>`, each only when the ones before it are clean:
 * the typecheck and the loader's located checks (when the overlay has
 * workflows), then the boot's own refusals and the version rule (always).
 */
export async function checkOverlay(overlayDir: string, opts: CheckOptions = {}): Promise<CheckResult> {
  const root = resolve(overlayDir);
  const workflows = overlayWorkflowFiles(root).map((f) => relative(root, f));
  if (workflows.length) {
    const typed = typecheckOverlay(root);
    if (typed.length) return { workflows, problems: typed };
    const loader = await loaderChecks(root);
    if (loader.length) return { workflows, problems: loader };
  }
  return { workflows, problems: await bootChecks(root, opts.previousHashes, opts.requireSecrets !== false) };
}
