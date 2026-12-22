import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Resolve `requested` against `root` and refuse a result outside it.
 *
 * The GitHub tools run git on the host. Under the in-process backends the
 * agent picks their `path` argument, so it must stay inside the workspace the
 * agent was given, as the sandbox's own read/write tools already do. Symlinks
 * are followed before the check (a link inside the workspace pointing out of it
 * is outside); a path that does not exist yet is checked through its nearest
 * existing ancestor.
 */
export function resolveWithin(roots: readonly string[], requested: string, what: string): string {
  const real = roots.map((r) => realpathSync(resolve(r)));
  const target = resolve(roots[0]!, requested);
  const realTarget = realpathOfNearest(target);
  for (const root of real) {
    const rel = relative(root, realTarget);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return target;
  }
  throw new Error(
    `refusing ${what} — ${requested} is outside the workspace (${roots.join(", ")}). Pass a path inside it.`,
  );
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** realpath of `path`, or of its nearest existing ancestor with the rest appended. A dangling link throws. */
function realpathOfNearest(path: string): string {
  const tail: string[] = [];
  let cur = path;
  while (!lexists(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  return join(realpathSync(cur), ...tail);
}
