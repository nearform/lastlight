/**
 * Sandbox profiles (issue #179): named sandbox images an operator defines in the
 * overlay's `config.yaml`, which a run is resolved onto at dispatch.
 *
 * ```yaml
 * sandbox:
 *   defaultProfile: jvm            # optional; unset = the stock image
 *   profiles:
 *     jvm:  { tools: [java@21, maven@3.9] }                 # built on the host
 *     rust: { tools: [rust@1.83], apt: [protobuf-compiler] }
 *     dotnet: { image: ghcr.io/acme/lastlight-sandbox-dotnet:v3 }  # bring your own
 *   repoProfiles:
 *     acme/api: jvm                # operator's per-repo choice
 * ```
 *
 * and a repo's `.lastlight/lastlight.yml` may say `sandbox: rust`.
 *
 * A repo only ever NAMES a profile. It cannot supply an image ref, so the
 * operator stays in control of what runs on their hosts without a second
 * allowlist: the set of images is exactly the set of profiles.
 *
 * PURE: no fs, no docker, no runtime config. Here rather than in core because
 * the CLI needs the same answers offline (`server update` builds the profiles,
 * `repo config validate` checks a repo's choice) and may never gain an edge to
 * core.
 */

import { createHash } from "node:crypto";

/**
 * Own-property membership. `PROFILE_NAME_RE` admits `constructor`, and
 * `"constructor" in {}` is true — an `in` check would accept a profile nobody
 * defined and hand back the inherited Object function as its config.
 */
function hasProfile(profiles: Record<string, SandboxProfile>, name: string): boolean {
  return Object.hasOwn(profiles, name);
}

/** The reserved name for the stock image. Selectable, never definable. */
export const STOCK_PROFILE = "stock";

/** A profile name: lowercase, digits, hyphens. Becomes part of a docker tag. */
export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Local docker repository prefix for the images `server update` builds. */
export const PROFILE_IMAGE_PREFIX = "lastlight-sandbox-profile-";

/**
 * A pinned toolchain for mise: `<tool>@<version>`, the tool optionally
 * backend-qualified (`aqua:apache/maven@3.9`). A version is required: an
 * unpinned tool would rebuild to whatever is newest, so two hosts on one config
 * could run different toolchains.
 */
const TOOL_RE = /^[a-z0-9][a-z0-9._:/-]*@[A-Za-z0-9][A-Za-z0-9._+-]*$/;
/** A Debian package, optionally `=version`. */
const APT_RE = /^[a-z0-9][a-z0-9+.-]+(?:=[A-Za-z0-9.+:~-]+)?$/;
/** A registry image reference: no whitespace, no shell metacharacters. */
const IMAGE_RE = /^[a-z0-9][a-z0-9._/:@-]*$/;
/** `owner/repo`. */
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;

export interface SandboxProfile {
  name: string;
  /** mise toolchains, `<tool>@<version>`. Empty for an `image:` profile. */
  tools: string[];
  /** Debian packages. Empty for an `image:` profile. */
  apt: string[];
  /** A prebuilt image the overlay publishes. Exclusive with `tools`/`apt`. */
  image?: string;
}

export interface SandboxProfilesConfig {
  profiles: Record<string, SandboxProfile>;
  /** The profile every run gets unless something more specific applies. `null` = stock. */
  defaultProfile: string | null;
  /** Operator's per-repo choice, keyed by lowercased `owner/repo`. */
  repoProfiles: Record<string, string>;
}

export function emptySandboxProfiles(): SandboxProfilesConfig {
  return { profiles: {}, defaultProfile: null, repoProfiles: {} };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const invalid = (path: string, why: string) => new Error(`Invalid config: ${path} ${why}`);

function stringList(raw: unknown, path: string, re: RegExp, what: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid(path, `must be a list of ${what}.`);
  const out: string[] = [];
  raw.forEach((v, i) => {
    if (typeof v !== "string" || !re.test(v.trim())) {
      throw invalid(`${path}[${i}]`, `must be ${what} (got ${JSON.stringify(v)}).`);
    }
    if (!out.includes(v.trim())) out.push(v.trim());
  });
  return out;
}

/**
 * Parse the profile keys of the operator's `sandbox:` block. Throws on any
 * malformed entry, naming its path: a profile that silently didn't apply would
 * run a repo's phases on the wrong toolchain with nothing to say why.
 */
export function parseSandboxProfiles(sandbox: Record<string, unknown> | undefined): SandboxProfilesConfig {
  const out = emptySandboxProfiles();
  if (!sandbox) return out;

  const rawProfiles = sandbox.profiles;
  if (rawProfiles !== undefined && rawProfiles !== null) {
    if (!isPlainObject(rawProfiles)) throw invalid("sandbox.profiles", "must be a mapping of name → profile.");
    for (const [name, raw] of Object.entries(rawProfiles)) {
      const path = `sandbox.profiles.${name}`;
      if (!PROFILE_NAME_RE.test(name)) {
        throw invalid(path, "has an invalid name: use lowercase letters, digits and hyphens (at most 40).");
      }
      if (name === STOCK_PROFILE) throw invalid(path, `uses the reserved name "${STOCK_PROFILE}" (the stock image).`);
      if (!isPlainObject(raw)) throw invalid(path, "must be a mapping (tools / apt, or image).");
      for (const key of Object.keys(raw)) {
        if (!["tools", "apt", "image"].includes(key)) {
          throw invalid(`${path}.${key}`, "is not a profile key (expected tools, apt or image).");
        }
      }
      const tools = stringList(raw.tools, `${path}.tools`, TOOL_RE, "pinned tools like rust@1.83");
      const apt = stringList(raw.apt, `${path}.apt`, APT_RE, "Debian package names");
      let image: string | undefined;
      if (raw.image !== undefined && raw.image !== null) {
        if (typeof raw.image !== "string" || !IMAGE_RE.test(raw.image.trim())) {
          throw invalid(`${path}.image`, `must be an image reference (got ${JSON.stringify(raw.image)}).`);
        }
        image = raw.image.trim();
      }
      if (image && (tools.length > 0 || apt.length > 0)) {
        throw invalid(path, "sets image AND tools/apt: a profile is either built here or brought prebuilt, not both.");
      }
      if (!image && tools.length === 0 && apt.length === 0) {
        throw invalid(path, "is empty: give it tools and/or apt packages, or an image.");
      }
      out.profiles[name] = { name, tools, apt, ...(image ? { image } : {}) };
    }
  }

  const known = (name: string) => name === STOCK_PROFILE || hasProfile(out.profiles, name);

  const def = sandbox.defaultProfile;
  if (def !== undefined && def !== null) {
    if (typeof def !== "string" || !known(def)) {
      throw invalid("sandbox.defaultProfile", `names no profile (got ${JSON.stringify(def)}; defined: ${profileList(out)}).`);
    }
    out.defaultProfile = def === STOCK_PROFILE ? null : def;
  }

  const rawRepos = sandbox.repoProfiles;
  if (rawRepos !== undefined && rawRepos !== null) {
    if (!isPlainObject(rawRepos)) throw invalid("sandbox.repoProfiles", "must be a mapping of owner/repo → profile.");
    for (const [repo, name] of Object.entries(rawRepos)) {
      const path = `sandbox.repoProfiles.${repo}`;
      if (!REPO_RE.test(repo)) throw invalid(path, "is not an owner/repo.");
      if (typeof name !== "string" || !known(name)) {
        throw invalid(path, `names no profile (got ${JSON.stringify(name)}; defined: ${profileList(out)}).`);
      }
      out.repoProfiles[repo.toLowerCase()] = name;
    }
  }
  return out;
}

function profileList(cfg: SandboxProfilesConfig): string {
  return [STOCK_PROFILE, ...Object.keys(cfg.profiles)].join(", ");
}

/** The local tag `server update` builds a `tools`/`apt` profile under. */
export function profileLocalImage(name: string): string {
  return `${PROFILE_IMAGE_PREFIX}${name}:latest`;
}

/** The image a profile's sandboxes run: its own ref, or the locally built tag. */
export function profileImage(profile: SandboxProfile): string {
  return profile.image ?? profileLocalImage(profile.name);
}

/** Where a run's profile came from — recorded on the run so it explains itself. */
export type SandboxProfileSource = "repo" | "operator-repo" | "default";

export interface ResolvedSandboxProfile {
  name: string;
  image: string;
  source: SandboxProfileSource;
}

/** A repo-supplied profile name that's at least the right SHAPE (checked offline). */
export function isProfileName(value: unknown): value is string {
  return typeof value === "string" && (value === STOCK_PROFILE || PROFILE_NAME_RE.test(value));
}

/**
 * The profile a run against `repo` uses: the repo's own `.lastlight/` choice,
 * else the operator's `repoProfiles` entry, else `defaultProfile`. `undefined`
 * means the stock image.
 *
 * A repo's choice that names no profile is DROPPED with a warning and the
 * operator's answer applies — the repo-config failure rule: a repo's config can
 * never fail a run.
 */
export function resolveSandboxProfile(
  cfg: SandboxProfilesConfig,
  repo: string | undefined,
  repoChoice?: string,
): { profile?: ResolvedSandboxProfile; warning?: string } {
  const pick = (name: string | null | undefined, source: SandboxProfileSource): ResolvedSandboxProfile | undefined => {
    if (!name || name === STOCK_PROFILE) return undefined;
    if (!hasProfile(cfg.profiles, name)) return undefined;
    return { name, image: profileImage(cfg.profiles[name]!), source };
  };

  let warning: string | undefined;
  if (repoChoice !== undefined) {
    if (repoChoice === STOCK_PROFILE) return {};
    if (hasProfile(cfg.profiles, repoChoice)) return { profile: pick(repoChoice, "repo") };
    warning =
      `Ignored "sandbox: ${repoChoice}" in .lastlight/lastlight.yml: this deployment defines no such ` +
      `sandbox profile (defined: ${profileList(cfg)}).`;
  }
  const repoKey = repo?.toLowerCase();
  const operatorRepo = repoKey && Object.hasOwn(cfg.repoProfiles, repoKey) ? cfg.repoProfiles[repoKey] : undefined;
  if (operatorRepo !== undefined) return { profile: pick(operatorRepo, "operator-repo"), warning };
  return { profile: pick(cfg.defaultProfile, "default"), warning };
}

// ---------------------------------------------------------------------------
// Building a `tools`/`apt` profile on the host (`lastlight server update`)
// ---------------------------------------------------------------------------

/** The stock sandbox image a built profile layers on (the host's local tag). */
export const PROFILE_BASE_IMAGE = "lastlight-sandbox:latest";

/** mise, pinned: a new release must not change what an unchanged profile builds. */
export const MISE_VERSION = "v2026.12.10";

/**
 * Bumped whenever the generated Dockerfiles change shape, so every profile
 * rebuilds once on the release that changes them.
 */
export const PROFILE_GENERATOR_VERSION = 1;

/** Image label carrying {@link profileBuildHash}: an equal hash is a cache hit. */
export const PROFILE_HASH_LABEL = "dev.lastlight.profile-hash";

/** Where mise keeps everything in a profile image. World-writable — see below. */
const MISE_ROOT = "/opt/mise";

/**
 * The identity of a built profile: what it installs, on which exact base image
 * (its image ID, so a new release rebuilds it), by which generator. An
 * unchanged profile on an unchanged base is not rebuilt.
 */
export function profileBuildHash(profile: SandboxProfile, baseImageId: string): string {
  const doc = JSON.stringify({
    g: PROFILE_GENERATOR_VERSION,
    mise: MISE_VERSION,
    base: baseImageId,
    tools: profile.tools,
    apt: profile.apt,
  });
  return createHash("sha256").update(doc).digest("hex").slice(0, 16);
}

/**
 * Stage 1: install the profile's apt packages and pinned tools system-wide
 * under {@link MISE_ROOT}.
 *
 * The image ends as root, like the stock sandbox (its entrypoint drops to
 * `agent` itself). `/opt/mise` is made world-writable: tools that write beside
 * themselves (a Cargo or Go cache with no per-repo cache mounted, e.g. a fork
 * PR) must work as uid 10001, and every container starts from the image's
 * copy, so nothing one run writes reaches another.
 */
export function renderProfileInstallDockerfile(profile: SandboxProfile, base = PROFILE_BASE_IMAGE): string {
  const lines = [
    `# Generated by lastlight server update for sandbox profile "${profile.name}". Do not edit.`,
    `FROM ${base}`,
    "USER root",
  ];
  if (profile.apt.length > 0) {
    lines.push(
      "RUN apt-get update \\",
      ` && apt-get install -y --no-install-recommends ${profile.apt.join(" ")} \\`,
      " && rm -rf /var/lib/apt/lists/*",
    );
  }
  if (profile.tools.length > 0) {
    lines.push(
      `ENV MISE_DATA_DIR=${MISE_ROOT}/data MISE_CONFIG_DIR=${MISE_ROOT}/config MISE_CACHE_DIR=/tmp/mise-cache \\`,
      `    MISE_CARGO_HOME=${MISE_ROOT}/cargo MISE_RUSTUP_HOME=${MISE_ROOT}/rustup MISE_YES=1`,
      `RUN curl -fsSL https://mise.run | MISE_VERSION=${MISE_VERSION} MISE_INSTALL_PATH=/usr/local/bin/mise sh`,
      `RUN cd / && mise use -g ${profile.tools.join(" ")} \\`,
      ` && rm -rf /tmp/mise-cache \\`,
      ` && chmod -R a+rwX ${MISE_ROOT}`,
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * The environment the tools need, from `mise env --json` in the stage-1 image,
 * minus mise's own variables. Baked as plain `ENV` so nothing at run time ever
 * invokes mise: a target repo's own `mise.toml` / `.tool-versions` would
 * otherwise make every shim stop on "config not trusted", or try to install
 * other versions under strict egress.
 */
export function profileToolEnv(miseEnv: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(miseEnv)) {
    if (typeof value !== "string") continue;
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || key.startsWith("MISE_") || key === "__MISE_DIFF" || key === "__MISE_SESSION") continue;
    out[key] = value;
  }
  return out;
}

/** Stage 2: the installed tools' environment as `ENV`, plus the cache label. */
export function renderProfileEnvDockerfile(stage1: string, env: Record<string, string>, hash: string): string {
  const quote = (v: string) => JSON.stringify(v); // Dockerfile ENV accepts double-quoted strings
  const lines = [`# Generated by lastlight server update. Do not edit.`, `FROM ${stage1}`];
  for (const key of Object.keys(env).sort()) lines.push(`ENV ${key}=${quote(env[key]!)}`);
  lines.push(`LABEL ${PROFILE_HASH_LABEL}=${quote(hash)}`);
  return lines.join("\n") + "\n";
}

/**
 * What every profile image must still provide (the stock sandbox's contract),
 * as one `sh -c` script: the harness `docker exec`s agentic-pi as uid 10001 in
 * `/home/agent/workspace`, runs the baked entrypoint, and pr-review shells out
 * to `lastlight-facts`. A prebuilt image NOT based on the stock one fails here,
 * at deploy, instead of at its first phase.
 */
export const PROFILE_CONTRACT_SCRIPT = [
  `test "$(id -u agent)" = 10001 || { echo "no uid-10001 agent user"; exit 1; }`,
  `test -d /home/agent/workspace || { echo "no /home/agent/workspace"; exit 1; }`,
  `test -x /app/sandbox-entrypoint.sh || { echo "no /app/sandbox-entrypoint.sh"; exit 1; }`,
  `for b in git agentic-pi lastlight-facts; do command -v "$b" >/dev/null || { echo "no $b on PATH"; exit 1; }; done`,
].join("\n");
