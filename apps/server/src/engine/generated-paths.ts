/**
 * `review.generatedPaths` matching — the input to the generated-only re-review
 * gate (`resolveReviewTrigger`) and to `post-review`'s stale-head check.
 *
 * Two rules sit above any configured pattern:
 *
 * 1. **Full repo-relative paths only.** A pattern is matched against the whole
 *    path, never a basename. A pattern meant to match at any depth says so with
 *    a leading `**​/` (`**​/package-lock.json`).
 * 2. **Some paths are never generated**, whatever the config says — see
 *    {@link isNeverGeneratedPath}. Every one of them is either executed by CI or
 *    changes what an install fetches, so a push touching one always earns a
 *    review.
 *
 * The matcher is segment-wise and runs in polynomial time with no regex, so a
 * pattern supplied by a repository's `.lastlight/` layer cannot stall the event
 * loop with backtracking.
 */

/** Longest pattern the matcher accepts; a longer one never matches. */
export const MAX_GENERATED_PATTERN_LENGTH = 256;

/**
 * Basenames (lowercased) that are executed by CI or a build, or that steer an
 * install. Exact names.
 */
const NEVER_GENERATED_BASENAMES = new Set([
  "makefile",
  "gnumakefile",
  "jenkinsfile",
  "justfile",
  "rakefile",
  "vagrantfile",
  "procfile",
  "taskfile.yml",
  "taskfile.yaml",
  ".gitlab-ci.yml",
  ".travis.yml",
  "azure-pipelines.yml",
  "azure-pipelines.yaml",
  "bitbucket-pipelines.yml",
  "cloudbuild.yaml",
  "cloudbuild.yml",
  "appveyor.yml",
  ".pre-commit-config.yaml",
  "action.yml",
  "action.yaml",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
  "pnpm-workspace.yaml",
]);

/** Basename prefixes (lowercased): `Dockerfile`, `Dockerfile.dev`, … */
const NEVER_GENERATED_PREFIXES = ["dockerfile", "containerfile"];

/** Basename suffixes (lowercased): shell, batch and container build files. */
const NEVER_GENERATED_SUFFIXES = [
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".psm1",
  ".bat",
  ".cmd",
  ".mk",
  ".dockerfile",
  ".containerfile",
];

/** Directory names (lowercased): any path with one of these as a segment. */
const NEVER_GENERATED_DIRS = new Set([".github", ".circleci", ".buildkite", ".husky", ".devcontainer", ".gitlab"]);

/**
 * Is this path excluded from `review.generatedPaths` whatever the config says?
 *
 * The single list of paths a push may never slip past a review by calling them
 * generated: CI configuration, scripts, container and make files, and the
 * package-manager config that decides where an install fetches from.
 */
export function isNeverGeneratedPath(path: string): boolean {
  const segments = path.toLowerCase().split("/");
  const base = segments[segments.length - 1] ?? "";
  if (segments.slice(0, -1).some((s) => NEVER_GENERATED_DIRS.has(s))) return true;
  if (NEVER_GENERATED_BASENAMES.has(base)) return true;
  if (NEVER_GENERATED_PREFIXES.some((p) => base.startsWith(p))) return true;
  return NEVER_GENERATED_SUFFIXES.some((s) => base.endsWith(s));
}

/**
 * Match one path segment against one pattern segment. `*` is any run of
 * characters, `?` is one character, everything else is literal.
 *
 * The classic single-backtrack wildcard algorithm: O(pattern × segment) in the
 * worst case, never exponential.
 */
function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starP = -1;
  let starT = 0;
  while (t < text.length) {
    const c = pattern[p];
    if (p < pattern.length && (c === "?" || (c !== "*" && c === text[t]))) {
      p++;
      t++;
    } else if (p < pattern.length && c === "*") {
      starP = p++;
      starT = t;
    } else if (starP !== -1) {
      p = starP + 1;
      t = ++starT;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

/**
 * Match a whole path against a glob, segment by segment.
 *
 * - `*` and `?` stay inside one segment.
 * - A segment that is exactly `**` matches zero or more whole segments, so
 *   `**​/__generated__/**` catches `__generated__/a.ts` and `src/__generated__/a.ts`.
 *   A `**` inside a longer segment is just two `*`s.
 *
 * The same single-backtrack algorithm as {@link matchSegment}, one level up:
 * polynomial in the number of segments, whatever the pattern.
 */
export function globMatch(pattern: string, path: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_GENERATED_PATTERN_LENGTH) return false;
  const pat = pattern.replace(/^\/+/, "").split("/");
  const segs = path.split("/");
  let p = 0;
  let s = 0;
  let starP = -1;
  let starS = 0;
  while (s < segs.length) {
    const ps = pat[p];
    if (p < pat.length && ps !== "**" && matchSegment(ps!, segs[s]!)) {
      p++;
      s++;
    } else if (p < pat.length && ps === "**") {
      starP = p++;
      starS = s;
    } else if (starP !== -1) {
      p = starP + 1;
      s = ++starS;
    } else {
      return false;
    }
  }
  while (p < pat.length && pat[p] === "**") p++;
  return p === pat.length;
}

/**
 * Is this path DERIVED rather than authored, per `review.generatedPaths`?
 *
 * Never for a path {@link isNeverGeneratedPath} names. Otherwise true when a
 * pattern matches the full repo-relative path.
 */
export function isGeneratedPath(path: string, patterns: readonly string[]): boolean {
  if (isNeverGeneratedPath(path)) return false;
  return patterns.some((p) => globMatch(p, path));
}

/**
 * Is this delta made ENTIRELY of generated files?
 *
 * `false` for an empty or absent list — the caller is asking "may I suppress a
 * review?", and "nothing changed as far as I can tell" is a degraded read, not
 * evidence. See `PrState.pathsSinceLastBotReview`.
 */
export function allPathsGenerated(
  paths: readonly string[] | null,
  patterns: readonly string[],
): boolean {
  if (!paths || paths.length === 0 || patterns.length === 0) return false;
  return paths.every((p) => isGeneratedPath(p, patterns));
}

/**
 * Does this delta contain at least one path a human WROTE?
 *
 * The mirror of {@link allPathsGenerated} rather than its negation: both answer
 * `false` for a `null` or empty delta, because both are asked by a caller
 * looking for permission to suppress something and neither may be granted it on
 * a degraded read.
 */
export function hasMaterialChange(
  paths: readonly string[] | null,
  patterns: readonly string[],
): boolean {
  if (!paths || paths.length === 0) return false;
  return paths.some((p) => !isGeneratedPath(p, patterns));
}
