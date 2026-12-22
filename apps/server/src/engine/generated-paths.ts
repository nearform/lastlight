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
 *    {@link isNeverGeneratedPath}. Every one of them is executed by CI, is
 *    source or markup an application imports, runs or ships, or changes what
 *    an install fetches, so a push touching one always earns a review. Only
 *    the NAME says a path is generated and nothing checks that its content is
 *    derived (lockfiles excepted, see `lockfile-delta.ts`), so a name such as
 *    `api.generated.ts` or `app.min.js` cannot buy executable code a pass.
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
  // Install manifests: what an install fetches, and the scripts it runs.
  "package.json",
  "deno.json",
  "deno.jsonc",
  "bunfig.toml",
  "go.mod",
  "go.work",
  "cargo.toml",
  "rust-toolchain",
  "rust-toolchain.toml",
  "pyproject.toml",
  "setup.cfg",
  "pipfile",
  "pip.conf",
  "environment.yml",
  "environment.yaml",
  "gemfile",
  "composer.json",
  "pom.xml",
  "gradle.properties",
  "gradle-wrapper.properties",
  "maven-wrapper.properties",
  "build.sbt",
  "pubspec.yaml",
  "podfile",
  "cartfile",
  "project.toml",
  "vcpkg.json",
  "conanfile.txt",
  "nuget.config",
  "packages.config",
  "directory.packages.props",
  "directory.build.props",
  "directory.build.targets",
  "global.json",
  ".tool-versions",
  "mise.toml",
  ".mise.toml",
  ".nvmrc",
  ".node-version",
  ".python-version",
  // Build scripts and build files a build or CI runs: autotools and the
  // Gradle / Maven wrappers, CMake, Bazel, Meson, SCons, Ant.
  "configure",
  "configure.ac",
  "configure.in",
  "makefile.in",
  "makefile.am",
  "gnumakefile.in",
  "gradlew",
  "mvnw",
  "cmakelists.txt",
  "build",
  "build.bazel",
  "workspace",
  "workspace.bazel",
  "module.bazel",
  ".bazelrc",
  ".bazelversion",
  "meson.build",
  "meson_options.txt",
  "meson.options",
  "sconstruct",
  "sconscript",
  "build.xml",
  // Which other repositories a checkout fetches.
  ".gitmodules",
  // More CI configs.
  ".drone.yml",
  ".drone.yaml",
  ".cirrus.yml",
  ".cirrus.yaml",
  ".cirrus.star",
  ".woodpecker.yml",
  ".woodpecker.yaml",
  "buildspec.yml",
  "buildspec.yaml",
  "bitrise.yml",
  "codemagic.yaml",
]);

/**
 * Basename prefixes (lowercased): `Dockerfile`, `Dockerfile.dev`, … and the
 * pip requirement / constraint files (`requirements-dev.txt`,
 * `constraints.txt`) — those only with a `.txt` / `.in` extension, see
 * {@link isNeverGeneratedPath}.
 */
const NEVER_GENERATED_PREFIXES = ["dockerfile", "containerfile"];
const PIP_REQUIREMENT_PREFIXES = ["requirements", "constraints"];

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
  ".cmake",
  ".m4",
  ".bzl",
  ".dockerfile",
  ".containerfile",
  // Install manifests by extension: Ruby gemspecs, .NET project files.
  ".gemspec",
  ".csproj",
  ".fsproj",
  ".vbproj",
];

/**
 * Basename extensions (lowercased, with the dot) of source, markup and
 * compiled code that something imports, executes or ships. A file with one of
 * these is code whatever its name claims, so it is never generated.
 */
const SOURCE_EXTENSIONS = new Set([
  // JavaScript / TypeScript and the frameworks' single-file components
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro",
  // Web markup that can carry script
  ".html", ".htm", ".xhtml", ".svg",
  // Other languages
  ".py", ".pyw", ".pyi", ".rb", ".go", ".java", ".kt", ".kts", ".scala", ".groovy", ".gradle",
  ".rs", ".php", ".cs", ".fs", ".vb", ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".m", ".mm",
  ".swift", ".dart", ".lua", ".pl", ".pm", ".r", ".ex", ".exs", ".erl", ".hrl", ".hs", ".clj",
  ".cljs", ".elm", ".zig", ".nim", ".jl", ".sql", ".ipynb",
  // Infrastructure as code
  ".tf", ".hcl", ".nix",
  // Compiled or loadable artefacts
  ".wasm", ".so", ".dylib", ".dll", ".jar", ".class", ".node", ".pyc", ".exe",
]);

/** Directory names (lowercased): any path with one of these as a segment. */
const NEVER_GENERATED_DIRS = new Set([
  ".github",
  ".circleci",
  ".buildkite",
  ".husky",
  ".devcontainer",
  ".gitlab",
  ".woodpecker",
  // Package-manager config directories (registry, sources, wrappers).
  ".cargo",
  ".mvn",
  ".yarn",
]);

/**
 * Is this path excluded from `review.generatedPaths` whatever the config says?
 *
 * The single list of paths a push may never slip past a review by calling them
 * generated: CI configuration, scripts, container and make files, source and
 * compiled code (by extension, {@link SOURCE_EXTENSIONS}), the install
 * manifests that declare what an install fetches and which scripts it runs
 * (`package.json`, `go.mod`, `Cargo.toml`, `pyproject.toml`, `requirements*.txt`,
 * `Gemfile`, `composer.json`, `pom.xml`, `build.gradle*`, …), and the
 * package-manager config that decides where an install fetches from.
 */
export function isNeverGeneratedPath(path: string): boolean {
  const segments = path.toLowerCase().split("/");
  const base = segments[segments.length - 1] ?? "";
  if (segments.slice(0, -1).some((s) => NEVER_GENERATED_DIRS.has(s))) return true;
  if (NEVER_GENERATED_BASENAMES.has(base)) return true;
  if (NEVER_GENERATED_PREFIXES.some((p) => base.startsWith(p))) return true;
  if (base.endsWith(".txt") || base.endsWith(".in")) {
    // `requirements-dev.txt`, `constraints.txt`, `requirements/prod.txt`.
    if (PIP_REQUIREMENT_PREFIXES.some((p) => base.startsWith(p))) return true;
    if (segments.slice(0, -1).includes("requirements")) return true;
  }
  const dot = base.lastIndexOf(".");
  if (dot >= 0 && SOURCE_EXTENSIONS.has(base.slice(dot))) return true;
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
