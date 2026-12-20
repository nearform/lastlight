/**
 * The deterministic check that lets a lockfile-only push carry an APPROVE
 * forward without a fresh review (the generated-only gate in
 * `resolveReviewTrigger`).
 *
 * A lockfile is generated, but what it resolves to is not neutral: a changed
 * `resolved` URL or a re-pinned version decides what an install fetches. So a
 * lockfile delta passes only when, for every lockfile in it:
 *
 * (a) every `resolved`/tarball URL that changed points at an origin
 *     (scheme + host) already present in the BASE version of that lockfile,
 *     i.e. the version at the reviewed commit; and
 * (b) every package entry that changed (added, removed, re-versioned,
 *     re-resolved, re-hashed, re-wired) belongs to a package whose name also
 *     changed (added, removed or re-ranged) in a `package.json` in the same
 *     delta.
 *
 * Anything this module cannot read with confidence fails the check: a lockfile
 * format it does not parse, a lockfile added or deleted, a top-level settings
 * change, a blob over the size cap. A failure only ever means "do a full
 * review", so every uncertain case fails.
 *
 * Supported: `package-lock.json` / `npm-shrinkwrap.json` (lockfileVersion 2/3),
 * `pnpm-lock.yaml` (lockfileVersion 6+), `yarn.lock` (classic v1 and berry).
 * Every other lockfile (`Cargo.lock`, `go.sum`, `bun.lockb`, …) is recognised
 * by {@link isLockfilePath} but never passes.
 *
 * Core cannot import `lastlight-code-facts`, hence this small parser here.
 */
import { parseUntrustedYaml as parseYaml } from "lastlight-shared";

/** The lockfile formats {@link checkLockfileDelta} can read. */
export type LockfileKind = "npm" | "pnpm" | "yarn";

/** Biggest lockfile or manifest blob the check will read (bytes). */
export const LOCKFILE_MAX_BYTES = 8 * 1024 * 1024;
/** Most lockfiles one delta may carry and still be checked. */
export const MAX_LOCKFILES_PER_DELTA = 8;
/** Most manifests one delta may carry; beyond it the extras are ignored. */
const MAX_MANIFESTS_PER_DELTA = 32;

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).toLowerCase();
}

/** The parseable format of a lockfile path, or null. */
export function lockfileKind(path: string): LockfileKind | null {
  const base = basenameOf(path);
  if (base === "package-lock.json" || base === "npm-shrinkwrap.json") return "npm";
  if (base === "pnpm-lock.yaml") return "pnpm";
  if (base === "yarn.lock") return "yarn";
  return null;
}

/** Exact lockfile basenames (lowercased) no suffix rule below catches. */
const OTHER_LOCKFILE_NAMES = new Set([
  "go.sum",
  "go.work.sum",
  "bun.lock",
  "packages.lock.json",
  "shrinkwrap.yaml",
  "conda-lock.yml",
  "conda-lock.yaml",
  "manifest.toml",
  "juliamanifest.toml",
]);

/**
 * Lockfile basename suffixes (lowercased): `*.lock` (Cargo, Gemfile, poetry,
 * uv, flake, deno, pixi, …), `bun.lockb`, Gradle's `*.lockfile`, SwiftPM's
 * `Package.resolved` and Carthage's `Cartfile.resolved`, and `*-lock.json` / `*-lock.yaml` /
 * `*-lock.yml` (`vcpkg-lock.json`, `conda-lock.yml`).
 */
const LOCKFILE_SUFFIXES = [
  ".lock",
  ".lockb",
  ".lockfile",
  ".resolved",
  "-lock.json",
  "-lock.yaml",
  "-lock.yml",
];

/**
 * Is this path a dependency lockfile of any ecosystem? Recognition is broader
 * than support on purpose: an unsupported lockfile must still block an APPROVE
 * carry-over rather than slip through as "not a lockfile".
 */
export function isLockfilePath(path: string): boolean {
  const base = basenameOf(path);
  return (
    lockfileKind(path) !== null ||
    OTHER_LOCKFILE_NAMES.has(base) ||
    LOCKFILE_SUFFIXES.some((s) => base.endsWith(s) && base.length > s.length)
  );
}

/** One package entry, reduced to what the check compares. */
interface LockEntry {
  name: string;
  /** A URL the package manager fetches from, or null when implicit/local. */
  resolved: string | null;
  /** The whole entry, serialised: any difference is a change. */
  sig: string;
}

interface ParsedLockfile {
  entries: Map<string, LockEntry>;
  /** Top-level settings outside the package entries, serialised. */
  meta: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** `@scope/name@1.2.3(peer@1)` / `/name@1.2.3` → the package name. */
function nameFromSpec(spec: string): string {
  let s = spec.trim().replace(/^"|"$/g, "").replace(/^\//, "");
  const paren = s.indexOf("(");
  if (paren !== -1) s = s.slice(0, paren);
  const at = s.indexOf("@", 1);
  return at === -1 ? s : s.slice(0, at);
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (isRecord(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

function metaOf(doc: Record<string, unknown>, skip: readonly string[]): string {
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) if (!skip.includes(k)) rest[k] = v;
  return stableStringify(rest);
}

function parseNpm(text: string): ParsedLockfile | null {
  const doc: unknown = JSON.parse(text);
  if (!isRecord(doc) || !isRecord(doc.packages)) return null;
  const version = Number(doc.lockfileVersion);
  if (!(version >= 2)) return null;
  const entries = new Map<string, LockEntry>();
  for (const [key, raw] of Object.entries(doc.packages)) {
    if (key === "" || !isRecord(raw)) continue;
    const nm = key.lastIndexOf("node_modules/");
    const name = typeof raw.name === "string" ? raw.name : nm === -1 ? key : key.slice(nm + "node_modules/".length);
    const resolved = raw.link === true || typeof raw.resolved !== "string" ? null : raw.resolved;
    entries.set(`pkg:${key}`, { name, resolved, sig: stableStringify(raw) });
  }
  // lockfileVersion 2 still carries the v1 `dependencies` tree for npm 6, which
  // reads it instead of `packages`; its entries are checked the same way.
  const walk = (deps: unknown, prefix: string) => {
    if (!isRecord(deps)) return;
    for (const [name, raw] of Object.entries(deps)) {
      if (!isRecord(raw)) continue;
      const { dependencies, ...own } = raw;
      const resolved = typeof own.resolved === "string" && !own.resolved.startsWith("file:") ? own.resolved : null;
      entries.set(`legacy:${prefix}${name}`, { name, resolved, sig: stableStringify(own) });
      walk(dependencies, `${prefix}${name}>`);
    }
  };
  walk(doc.dependencies, "");
  return { entries, meta: metaOf(doc, ["packages", "dependencies"]) };
}

function parsePnpm(text: string): ParsedLockfile | null {
  const doc: unknown = parseYaml(text);
  if (!isRecord(doc)) return null;
  const version = parseFloat(String(doc.lockfileVersion ?? ""));
  if (!(version >= 6)) return null;
  const entries = new Map<string, LockEntry>();
  if (isRecord(doc.packages)) {
    for (const [key, raw] of Object.entries(doc.packages)) {
      const res = isRecord(raw) && isRecord(raw.resolution) ? raw.resolution : {};
      const resolved =
        typeof res.tarball === "string" ? res.tarball : typeof res.repo === "string" ? res.repo : null;
      entries.set(`pkg:${key}`, { name: nameFromSpec(key), resolved, sig: stableStringify(raw) });
    }
  }
  if (isRecord(doc.snapshots)) {
    for (const [key, raw] of Object.entries(doc.snapshots)) {
      entries.set(`snap:${key}`, { name: nameFromSpec(key), resolved: null, sig: stableStringify(raw) });
    }
  }
  if (isRecord(doc.importers)) {
    for (const [importer, raw] of Object.entries(doc.importers)) {
      if (!isRecord(raw)) continue;
      for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
        const deps = raw[section];
        if (!isRecord(deps)) continue;
        for (const [name, spec] of Object.entries(deps)) {
          entries.set(`imp:${importer}:${section}:${name}`, { name, resolved: null, sig: stableStringify(spec) });
        }
      }
      // Anything else an importer records (e.g. `dependenciesMeta`) is part of
      // that importer's settings.
      const { dependencies: _d, devDependencies: _dd, optionalDependencies: _od, ...rest } = raw;
      entries.set(`imp:${importer}:*`, { name: "", resolved: null, sig: stableStringify(rest) });
    }
  }
  return { entries, meta: metaOf(doc, ["packages", "snapshots", "importers"]) };
}

const URL_PROTOCOL_RE = /^(?:https?|git\+https?|git\+ssh|git|ssh):/;

function parseYarnBerry(text: string): ParsedLockfile | null {
  const doc: unknown = parseYaml(text);
  if (!isRecord(doc)) return null;
  const entries = new Map<string, LockEntry>();
  for (const [key, raw] of Object.entries(doc)) {
    if (key === "__metadata") continue;
    const firstSpec = key.split(",")[0] ?? key;
    const name = nameFromSpec(firstSpec);
    let resolved: string | null = null;
    if (isRecord(raw) && typeof raw.resolution === "string") {
      const r = raw.resolution;
      const at = r.indexOf("@", 1);
      const ref = at === -1 ? r : r.slice(at + 1);
      if (URL_PROTOCOL_RE.test(ref)) resolved = ref;
    }
    entries.set(`pkg:${key}`, { name, resolved, sig: stableStringify(raw) });
  }
  return { entries, meta: stableStringify(doc.__metadata ?? null) };
}

function unquote(v: string): string {
  const t = v.trim();
  return t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

function parseYarnClassic(text: string): ParsedLockfile | null {
  const entries = new Map<string, LockEntry>();
  let current: { key: string; name: string; resolved: string | null; lines: string[] } | null = null;
  const flush = () => {
    if (current) {
      entries.set(`pkg:${current.key}`, {
        name: current.name,
        resolved: current.resolved,
        sig: current.lines.join("\n"),
      });
    }
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      if (!line.endsWith(":")) return null;
      flush();
      const key = line.slice(0, -1);
      current = { key, name: nameFromSpec(key.split(",")[0] ?? key), resolved: null, lines: [] };
      continue;
    }
    if (!current) return null;
    current.lines.push(line);
    const m = /^ {2}(\S+)\s+(.+)$/.exec(line);
    if (m && unquote(m[1]!) === "resolved") current.resolved = unquote(m[2]!);
  }
  flush();
  return { entries, meta: "" };
}

/** Parse a lockfile of a known kind; null when it cannot be read with confidence. */
export function parseLockfile(kind: LockfileKind, text: string): ParsedLockfile | null {
  try {
    if (kind === "npm") return parseNpm(text);
    if (kind === "pnpm") return parsePnpm(text);
    return /^__metadata:/m.test(text) ? parseYarnBerry(text) : parseYarnClassic(text);
  } catch {
    return null;
  }
}

/** `scheme://host` of a fetch URL, or null when it has none. */
function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.host ? `${u.protocol}//${u.host.toLowerCase()}` : null;
  } catch {
    return null;
  }
}

const MANIFEST_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundleDependencies",
  "bundledDependencies",
  "overrides",
  "resolutions",
] as const;

function manifestSections(text: string | null): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  if (text === null) return out;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return out;
  }
  if (!isRecord(doc)) return out;
  for (const s of MANIFEST_SECTIONS) if (isRecord(doc[s])) out[s] = doc[s];
  if (isRecord(doc.pnpm) && isRecord(doc.pnpm.overrides)) out["pnpm.overrides"] = doc.pnpm.overrides;
  return out;
}

/**
 * The package names whose declaration changed between two versions of one
 * `package.json`: added, removed or re-ranged in any dependency section or
 * override map. An unreadable manifest contributes nothing, which can only
 * make the check stricter.
 */
export function manifestChangedNames(base: string | null, head: string | null): Set<string> {
  const b = manifestSections(base);
  const h = manifestSections(head);
  const names = new Set<string>();
  for (const section of new Set([...Object.keys(b), ...Object.keys(h)])) {
    const bs = b[section] ?? {};
    const hs = h[section] ?? {};
    for (const name of new Set([...Object.keys(bs), ...Object.keys(hs)])) {
      if (stableStringify(bs[name]) !== stableStringify(hs[name])) {
        // An override key may carry a range or a parent chain (`a>b`, `b@1`);
        // the package it pins is the last name in it.
        names.add(name);
        const last = name.split(">").pop() ?? name;
        names.add(nameFromSpec(last));
      }
    }
  }
  return names;
}

export interface LockfileBlobs {
  path: string;
  /** Content at the reviewed commit; null when absent there. */
  base: string | null;
  /** Content at the new head; null when absent there. */
  head: string | null;
}

export type LockfileDeltaVerdict = { ok: true } | { ok: false; reason: string };

/** The pure check over already-fetched blobs. See the module header. */
export function checkLockfileDelta(input: {
  lockfiles: readonly LockfileBlobs[];
  manifests: readonly LockfileBlobs[];
}): LockfileDeltaVerdict {
  const allowed = new Set<string>();
  for (const m of input.manifests) for (const n of manifestChangedNames(m.base, m.head)) allowed.add(n);

  for (const lf of input.lockfiles) {
    const kind = lockfileKind(lf.path);
    if (!kind) return { ok: false, reason: `${lf.path}: unsupported lockfile format` };
    if (lf.base === null || lf.head === null) {
      return { ok: false, reason: `${lf.path}: lockfile added or removed` };
    }
    const base = parseLockfile(kind, lf.base);
    const head = parseLockfile(kind, lf.head);
    if (!base || !head) return { ok: false, reason: `${lf.path}: lockfile could not be parsed` };
    if (base.meta !== head.meta) return { ok: false, reason: `${lf.path}: lockfile settings changed` };

    const baseOrigins = new Set<string>();
    for (const e of base.entries.values()) {
      const o = e.resolved ? originOf(e.resolved) : null;
      if (o) baseOrigins.add(o);
    }
    for (const key of new Set([...base.entries.keys(), ...head.entries.keys()])) {
      const b = base.entries.get(key);
      const h = head.entries.get(key);
      if (b && h && b.sig === h.sig) continue;
      if (h?.resolved && h.resolved !== b?.resolved) {
        const o = originOf(h.resolved);
        if (!o || !baseOrigins.has(o)) {
          return { ok: false, reason: `${lf.path}: ${h.name} resolves from a host the lockfile did not use before` };
        }
      }
      const name = (h ?? b)!.name;
      if (!name || !allowed.has(name)) {
        return { ok: false, reason: `${lf.path}: ${name || "an importer"} changed with no matching package.json change` };
      }
    }
  }
  return { ok: true };
}

/** A file read at one commit, size-capped. */
export type FileAtRef =
  | { status: "ok"; content: string }
  | { status: "absent" }
  | { status: "too-large" };

/** The one read the check needs — `GitHubClient.getFileAtRef`. */
export interface LockfileBlobReader {
  getFileAtRef(owner: string, repo: string, path: string, ref: string, maxBytes: number): Promise<FileAtRef>;
}

/**
 * Fetch every lockfile and `package.json` in `paths` at both ends and run
 * {@link checkLockfileDelta}. Throws only if the reader does; the caller
 * treats a throw as a failed check.
 */
export async function verifyLockfileDelta(
  reader: LockfileBlobReader,
  owner: string,
  repo: string,
  baseSha: string,
  headSha: string,
  paths: readonly string[],
  maxBytes: number = LOCKFILE_MAX_BYTES,
): Promise<LockfileDeltaVerdict> {
  const lockPaths = paths.filter(isLockfilePath);
  if (lockPaths.length > MAX_LOCKFILES_PER_DELTA) {
    return { ok: false, reason: `${lockPaths.length} lockfiles changed; at most ${MAX_LOCKFILES_PER_DELTA} are checked` };
  }
  const unsupported = lockPaths.find((p) => lockfileKind(p) === null);
  if (unsupported) return { ok: false, reason: `${unsupported}: unsupported lockfile format` };
  const manifestPaths = paths.filter((p) => basenameOf(p) === "package.json").slice(0, MAX_MANIFESTS_PER_DELTA);

  const read = async (path: string): Promise<LockfileBlobs | string> => {
    const [b, h] = [
      await reader.getFileAtRef(owner, repo, path, baseSha, maxBytes),
      await reader.getFileAtRef(owner, repo, path, headSha, maxBytes),
    ];
    if (b.status === "too-large" || h.status === "too-large") return `${path}: over the ${maxBytes}-byte read cap`;
    return { path, base: b.status === "ok" ? b.content : null, head: h.status === "ok" ? h.content : null };
  };

  const lockfiles: LockfileBlobs[] = [];
  for (const p of lockPaths) {
    const r = await read(p);
    if (typeof r === "string") return { ok: false, reason: r };
    lockfiles.push(r);
  }
  const manifests: LockfileBlobs[] = [];
  for (const p of manifestPaths) {
    const r = await read(p);
    // An oversize manifest just contributes no names.
    if (typeof r !== "string") manifests.push(r);
  }
  return checkLockfileDelta({ lockfiles, manifests });
}
