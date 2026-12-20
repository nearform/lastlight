/**
 * The **dependency-service domain model** — what a target repo may declare it needs
 * running alongside a workflow phase (a test postgres, a redis), and the bounds an
 * operator puts on that.
 *
 * Design: `docs/plans/sandbox-services/README.md`.
 *
 * This module is PURE: no fs, no network, no framework types, no logger. It says what
 * a phase wants; the sandbox adapters decide how to make it so. That split is the same
 * one `EgressPolicy` already uses (`apps/server/src/sandbox/sandbox.ts`) — the port
 * carries intent, each backend owns its mechanism, and nothing about
 * `restartPolicy: Always` or `--network container:` leaks up here.
 *
 * It lives in `lastlight-shared` because both consumers need identical answers and only
 * shared is reachable by both: core at runtime, and the CLI offline for
 * `lastlight repo config validate`.
 *
 * The vocabulary is deliberately **adopted, not invented** — it is GitHub Actions'
 * `services:` block (`image` / `env` / `ports`), which is what repo maintainers already
 * write and what `skills/fixing/SKILL.md` already teaches the agent to read.
 */

/**
 * A port the phase's processes dial, paired with the port the service really binds.
 *
 * Actions' `ports: ["5433:5432"]` is a HOST mapping. There is no host boundary here —
 * services share the sandbox's network namespace — so the left-hand port is instead
 * served by a forwarder inside that namespace. `needsForwarder` is the whole reason
 * this is a type rather than a number.
 */
export class PortMapping {
  private constructor(
    readonly listen: number,
    readonly target: number,
  ) {}

  /** `"5433:5432"` or `"5432"`. Returns undefined for anything unusable. */
  static parse(raw: string): PortMapping | undefined {
    const parts = raw.trim().split(":");
    if (parts.length > 2) return undefined;
    const listen = toPort(parts[0]);
    const target = parts.length === 2 ? toPort(parts[1]) : listen;
    if (listen === undefined || target === undefined) return undefined;
    // The forwarder is unprivileged (no NET_BIND_SERVICE, all capabilities dropped), so
    // a listen port below 1024 could never be bound. Reject at parse time rather than
    // failing opaquely at container start.
    if (listen < 1024) return undefined;
    return new PortMapping(listen, target);
  }

  get needsForwarder(): boolean {
    return this.listen !== this.target;
  }

  toString(): string {
    return `${this.listen}:${this.target}`;
  }
}

function toPort(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : undefined;
}

/**
 * The operator's bound on which images a repo may ask for.
 *
 * Polarity is deliberately the INVERSE of `RepoConfigPolicy.allowedModels`, where `null`
 * means permissive ("any provider we can wire"). Here absent/null/empty denies
 * everything, because an image is arbitrary code pulled onto the operator's
 * infrastructure — in docker by the host daemon, in kubernetes by kubelet, in both cases
 * outside the sandbox's egress policy. Inert out of the box is the required default, and
 * getting this backwards would ship a remote-code-execution default.
 *
 * Patterns are REGISTRY-QUALIFIED. An unqualified image normalises to
 * `docker.io/library/<name>`, matching docker's own resolution, so a pattern can never be
 * satisfied by an attacker-chosen registry.
 */
export class ImageAllowlist {
  private constructor(private readonly patterns: readonly ImageRef[]) {}

  static of(patterns: readonly string[] | null | undefined): ImageAllowlist {
    // A pattern that does not parse admits nothing, so it is dropped here.
    const parsed = (patterns ?? [])
      .map((p) => parseImageRef(p, { allowTagWildcard: true }))
      .filter((p): p is ImageRef => p !== undefined);
    return new ImageAllowlist(parsed);
  }

  get isEmpty(): boolean {
    return this.patterns.length === 0;
  }

  permits(image: string): boolean {
    const candidate = parseImageRef(image, { allowTagWildcard: false });
    if (!candidate) return false;
    return this.patterns.some((p) => matchesImage(candidate, p));
  }
}

/**
 * An image reference split the way the container runtime splits it.
 * `repository` is fully qualified: `docker.io/library/postgres`.
 */
export interface ImageRef {
  readonly repository: string;
  /** `*` only on an allowlist pattern (a trailing `:*`). */
  readonly tag?: string;
  readonly digest?: string;
}

// Docker's reference grammar (distribution/reference): a domain is dot-separated
// labels with an optional port; a path component is lowercase alphanumerics joined
// by `.`, `_`, `__` or runs of `-`.
const DOMAIN_RE =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?))*(?::[0-9]+)?$/;
const PATH_COMPONENT_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG_RE = /^[\w][\w.-]{0,127}$/;
const DIGEST_RE = /^[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,}$/;

/**
 * Parse an image reference as docker/containerd do, or `undefined` when it is not
 * one. The first `/` component is a registry host only when it contains a `.` or a
 * `:` (a port) or is exactly `localhost`; otherwise the registry is docker.io, and a
 * single-component docker.io name gains `library/`. The digest follows `@`; the tag
 * follows the last `:` of the last path component (a `:` earlier is a port).
 */
export function parseImageRef(
  ref: string,
  opts: { allowTagWildcard: boolean } = { allowTagWildcard: false },
): ImageRef | undefined {
  const trimmed = ref.trim();
  if (trimmed === "" || trimmed.length > 512) return undefined;

  let rest = trimmed;
  let digest: string | undefined;
  const at = rest.indexOf("@");
  if (at !== -1) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST_RE.test(digest)) return undefined;
  }

  let tag: string | undefined;
  const lastSlash = rest.lastIndexOf("/");
  const colon = rest.indexOf(":", lastSlash + 1);
  if (colon !== -1) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    const wildcard = opts.allowTagWildcard && tag === "*" && digest === undefined;
    if (!wildcard && !TAG_RE.test(tag)) return undefined;
  }

  const parts = rest.split("/");
  let domain = "docker.io";
  const first = parts[0] ?? "";
  if (parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost")) {
    if (!DOMAIN_RE.test(first)) return undefined;
    domain = first.toLowerCase();
    parts.shift();
  }
  if (domain === "index.docker.io") domain = "docker.io";
  if (parts.length === 0 || !parts.every((c) => PATH_COMPONENT_RE.test(c))) return undefined;
  if (domain === "docker.io" && parts.length === 1) parts.unshift("library");

  return { repository: `${domain}/${parts.join("/")}`, tag, digest };
}

/** One validated dependency service. Immutable; equality is by attributes. */
export interface ServiceSpec {
  readonly name: string;
  readonly image: string;
  readonly env: Readonly<Record<string, string>>;
  readonly ports: readonly PortMapping[];
  /** argv for the readiness check, run inside the service container. */
  readonly healthCmd?: readonly string[];
  /** uid the image expects — 70 on `postgres:*-alpine`, 999 on the debian variant. */
  readonly runAsUser?: number;
  /** Escape hatch for self-advertising services and deliberate port moves. */
  readonly command?: readonly string[];
}

/** The operator bounds a {@link ServiceSet} is admitted against. */
export interface ServiceBounds {
  allowlist: ImageAllowlist;
  maxServices: number;
}

/** Why a declared service did not make it into the set. */
export interface ServiceViolation {
  name: string;
  reason: "image-not-allowed" | "too-many" | "port-collision";
}

/**
 * A phase's services, and the invariants only the SET can enforce.
 *
 * Services share the sandbox's network namespace, so the whole phase has ONE flat port
 * space. Two services binding the same port collide and no per-item validator can see
 * it — which is why admission is an aggregate operation rather than a loop over
 * independent items. `maxServices` is the other set-level rule.
 *
 * Admission is partial by design: a rejected service is dropped and reported, never
 * thrown. A repo's config can never fail a run.
 */
export class ServiceSet {
  private constructor(private readonly accepted: readonly ServiceSpec[]) {}

  static create(
    specs: readonly ServiceSpec[],
    bounds: ServiceBounds,
  ): { set: ServiceSet; violations: ServiceViolation[] } {
    const accepted: ServiceSpec[] = [];
    const violations: ServiceViolation[] = [];
    const claimed = new Set<number>();

    for (const spec of specs) {
      if (!bounds.allowlist.permits(spec.image)) {
        violations.push({ name: spec.name, reason: "image-not-allowed" });
        continue;
      }
      if (accepted.length >= bounds.maxServices) {
        violations.push({ name: spec.name, reason: "too-many" });
        continue;
      }
      const wanted = portsClaimedBy(spec);
      if (wanted.some((p) => claimed.has(p))) {
        violations.push({ name: spec.name, reason: "port-collision" });
        continue;
      }
      for (const p of wanted) claimed.add(p);
      accepted.push(spec);
    }
    return { set: new ServiceSet(accepted), violations };
  }

  /** The no-services case, which is every run today. */
  static empty(): ServiceSet {
    return new ServiceSet([]);
  }

  get specs(): readonly ServiceSpec[] {
    return this.accepted;
  }

  get isEmpty(): boolean {
    return this.accepted.length === 0;
  }

  /** Every mapping needing a forwarder, paired with the service it fronts. */
  forwarders(): readonly { service: ServiceSpec; mapping: PortMapping }[] {
    const out: { service: ServiceSpec; mapping: PortMapping }[] = [];
    for (const service of this.accepted) {
      for (const mapping of service.ports) {
        if (mapping.needsForwarder) out.push({ service, mapping });
      }
    }
    return out;
  }
}

/** Actions expressions cannot be resolved here, so an image carrying one is rejected. */
const UNRESOLVED_EXPRESSION = /\$\{\{/;

/**
 * An RFC 1123 label — the rule kubernetes validates CONTAINER NAMES against, quoted
 * verbatim from the API server's own rejection message.
 *
 * This is stricter than the vocabulary it is adopted from, and deliberately so. GitHub
 * Actions service IDs permit underscores and uppercase; kubernetes does not, and the
 * backends disagree about it *silently*: the docker adapter names containers
 * `lastlight-svc-<task>-<name>` (underscores fine), while the k8s adapter composes
 * `svc-<name>` as a container name and the API server answers **422 at pod creation** —
 * failing the whole run, not just the service.
 *
 * Rejecting here turns that into the documented behaviour instead: warn, drop the entry,
 * run without it. A repo's config can never fail a run.
 */
const RFC_1123_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/**
 * Longest service name that keeps every composed container name inside the 63-character
 * label limit. The binding case is the forwarder — `fwd-<name>-<listen>`, so 4 + name + 1
 * + up to 5 digits.
 */
const MAX_SERVICE_NAME = 53;

/**
 * Most port mappings one service may declare. Each remapped port starts its own
 * forwarder container on the host (docker) or in the pod (kubernetes), so an
 * unbounded list is an unbounded number of containers per phase. Real services
 * expose one or two ports; a spec over the cap is rejected whole.
 */
export const MAX_SERVICE_PORTS = 8;

/** True iff `name` is safe as a container-name component on BOTH backends. */
export function isValidServiceName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_SERVICE_NAME && RFC_1123_LABEL.test(name);
}

/**
 * Parse one raw `services:` entry into a spec, or undefined when it cannot be
 * represented. PURE — applies no policy; the caller decides how to report a rejection.
 *
 * `image` must be fully resolved. A quarter of the surveyed repos derive it from a CI
 * matrix (one across ten postgres versions), and there is no defensible default for
 * "which one", so the repo has to choose.
 */
export function parseServiceSpec(name: string, raw: unknown): ServiceSpec | undefined {
  if (!isValidServiceName(name)) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.image !== "string" || r.image.trim() === "") return undefined;
  if (UNRESOLVED_EXPRESSION.test(r.image)) return undefined;

  const rawPorts = r.ports === undefined ? [] : r.ports;
  if (!Array.isArray(rawPorts)) return undefined;
  if (rawPorts.length > MAX_SERVICE_PORTS) return undefined;
  const ports: PortMapping[] = [];
  for (const p of rawPorts) {
    if (typeof p !== "string" && typeof p !== "number") return undefined;
    const mapping = PortMapping.parse(String(p));
    if (!mapping) return undefined;
    ports.push(mapping);
  }

  const env: Record<string, string> = {};
  if (r.env !== undefined) {
    if (typeof r.env !== "object" || r.env === null || Array.isArray(r.env)) return undefined;
    for (const [k, v] of Object.entries(r.env as Record<string, unknown>)) {
      if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return undefined;
      env[k] = String(v);
    }
  }

  const healthCmd = toArgv(r.healthCmd);
  if (r.healthCmd !== undefined && healthCmd === undefined) return undefined;
  const command = toArgv(r.command);
  if (r.command !== undefined && command === undefined) return undefined;

  let runAsUser: number | undefined;
  if (r.runAsUser !== undefined) {
    if (typeof r.runAsUser !== "number" || !Number.isInteger(r.runAsUser) || r.runAsUser < 1) {
      return undefined;
    }
    runAsUser = r.runAsUser;
  }

  return { name, image: r.image.trim(), env, ports, healthCmd, runAsUser, command };
}

/** `"pg_isready"` or `["pg_isready", "-U", "probe"]` → argv. */
function toArgv(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") return raw.trim() === "" ? undefined : raw.trim().split(/\s+/);
  if (Array.isArray(raw) && raw.every((x) => typeof x === "string")) return raw as string[];
  return undefined;
}

/** Both sides of every mapping: the service binds `target`, a forwarder binds `listen`. */
function portsClaimedBy(spec: ServiceSpec): number[] {
  const ports = new Set<number>();
  for (const m of spec.ports) {
    ports.add(m.target);
    ports.add(m.listen);
  }
  return [...ports];
}

/**
 * Same repository always. A pattern with no tag and no digest, or a `:*` tag, admits
 * any tag or digest of it; a pinned tag admits exactly that tag with no digest (the
 * runtime pulls by a digest and ignores the tag); a pinned digest admits that digest.
 */
function matchesImage(image: ImageRef, pattern: ImageRef): boolean {
  if (image.repository !== pattern.repository) return false;
  if (pattern.digest !== undefined) return image.digest === pattern.digest;
  if (pattern.tag === undefined || pattern.tag === "*") return true;
  return image.digest === undefined && image.tag === pattern.tag;
}
