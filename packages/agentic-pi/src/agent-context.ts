/**
 * The host's agent context (an orchestrator's persona + hard rules), handed to a
 * run as TEXT and injected into pi's context-file list.
 *
 * pi collects `AGENTS.md` / `CLAUDE.md` by walking UP from `cwd` and inlines
 * each into the system prompt as `<project_instructions path="…">`. A host that
 * runs the agent in a checkout one level below its workspace root used to write
 * its persona to `<workspace>/AGENTS.md` so the walk would find it. That file
 * sat in a directory the agent can write. Passing the text instead keeps the
 * same prompt without a file: the persona is placed exactly where the walk would
 * have put a file at `path`, and any file the walk found in that same directory
 * is dropped, as the written file used to shadow it. The repository's own
 * context files (inside `cwd`) still load through pi's normal walk.
 */
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface AgentContext {
  /** The text, inlined verbatim. Empty ⇒ nothing is injected. */
  content: string;
  /**
   * Where the context notionally lives — the `path` the model sees and the
   * directory whose position in the walk it takes. Default:
   * `<parent of cwd>/AGENTS.md`, the workspace root of a pre-cloned checkout.
   */
  path?: string;
}

interface ContextFile {
  path: string;
  content: string;
}

/** Whether `dir` is `root` or below it. */
function within(root: string, dir: string): boolean {
  const rel = relative(root, dir);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * `files` (pi's walk: the agent dir's file first, then ancestors from the
 * filesystem root down to `cwd`) with `ctx` placed at its notional path. Files
 * in that directory are replaced; the persona goes before the first file below
 * it, else last. `files` is returned unchanged when `ctx` is empty.
 */
export function withAgentContext(
  files: ContextFile[],
  ctx: AgentContext | undefined,
  cwd: string,
  agentDir: string,
): ContextFile[] {
  if (!ctx?.content) return files;
  const path = resolve(ctx.path ?? join(dirname(resolve(cwd)), "AGENTS.md"));
  const dir = dirname(path);
  const globalDir = resolve(agentDir);
  const kept = files.filter((f) => resolve(dirname(f.path)) !== dir);
  const at = kept.findIndex((f) => {
    const d = resolve(dirname(f.path));
    return d !== globalDir && within(dir, d);
  });
  const entry = { path, content: ctx.content };
  return at < 0 ? [...kept, entry] : [...kept.slice(0, at), entry, ...kept.slice(at)];
}
