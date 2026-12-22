import { isIP } from "node:net";
import { providerRegistry } from "../config/provider-registry.js";
import { isReservedIp } from "./reserved-ranges.js";

/**
 * Single source of truth for sandbox HTTP egress allowlists.
 *
 * Both sandbox backends consume this list:
 *   - gondolin: passed to `agenticRun({ allowedHttpHosts })` through
 *     {@link gondolinHostPatterns}, so the QEMU-layer HTTP interceptor 502s
 *     anything off-list. gondolin matches hostnames exactly, so each bare host
 *     goes in twice: as itself and as `*.host`.
 *   - docker: nginx-egress + coredns configs are generated from these hosts
 *     at harness boot. Sandbox containers spawn with `--dns <coredns-ip>`;
 *     coredns sinkholes allowlisted hostnames to the nginx firewall IP,
 *     which peeks SNI and tunnels to the real upstream. See
 *     `src/sandbox/egress-firewall-config.ts` for the full architecture.
 *
 * The lists are intentionally split so callers can compose tighter policies
 * (e.g. a read-only profile that doesn't need package registries). The
 * everyday default is {@link defaultAllowlist}: the built-in groups plus the
 * operator's `sandbox.egress.allowHosts` ({@link operatorAllowHosts}). Every
 * backend reads that one function (docker via {@link dockerSandboxAllowlist}),
 * so an operator host reaches gondolin, smol, none, kubernetes and docker alike.
 *
 * ## Convention: every entry matches the apex AND all subdomains
 *
 * `openai.com`  → matches openai.com, api.openai.com, platform.openai.com, …
 * `npmjs.org`   → matches npmjs.org, registry.npmjs.org, auth.npmjs.org, …
 *
 * Bare hostnames only — no leading dot, no `*.` prefix. The config
 * generator emits the right syntax for each backend (nginx's
 * `.example.com` map form, CoreDNS regex `(^|\.)example\.com\.$`,
 * gondolin's `example.com` + `*.example.com` pair).
 *
 * Exact-only matching isn't currently supported because we haven't
 * needed it — every host in the list is one we want apex+subdomain
 * access to. If we ever do, we'd add an explicit type (e.g. an `exact:`
 * prefix) so the loose-by-default convention stays unambiguous.
 *
 * A workflow phase can declare `unrestricted_egress: true` to bypass the
 * allowlist entirely — see `src/workflows` for the phase schema.
 */

/** GitHub HTTPS endpoints used by `git`, `gh`, and agentic-pi's github tools. */
export const GITHUB_HOSTS: readonly string[] = [
  // Covers github.com plus api.github.com, codeload.github.com, raw.…, gist.…
  "github.com",
  // *.githubusercontent.com — release artifacts, raw blobs, avatars.
  "githubusercontent.com",
];

/**
 * LLM provider hosts.
 *
 * Required for the docker backend because `agentic-pi run` executes inside
 * the sandbox container there (`src/sandbox/docker.ts` runs `agentic-pi run
 * --sandbox none`), so the LLM HTTP call originates from inside the
 * container. The gondolin backend runs agentic-pi in the harness process,
 * so the call originates from the host and these hosts aren't strictly
 * required inside the VM — they're kept here so a single allowlist can
 * cover both paths without surprises.
 *
 * The list is derived from the RESOLVED provider registry
 * (`src/config/provider-registry.ts`) — every wizard-able provider has a `host`
 * entry there, so adding a new provider automatically seeds this allowlist.
 * Each entry matches the apex AND all subdomains (see `normalizeAllowlistHost`).
 *
 * A function, not a constant, because the registry is deployment-resolved: a
 * `providers:` override moves an endpoint to a gateway (issue #373), and the
 * firewall has to follow it or the sandbox reaches a host it is not allowed to
 * talk to. Same automation as the OTEL collector hosts, one layer down.
 *
 * A gateway on `localhost` or a private IP is dropped by
 * {@link normalizeAllowlistHost} and never reaches the allowlist — deliberately.
 * The sandbox has its own loopback, so an in-guest model call could never have
 * reached the host's gateway anyway; use an in-process backend (`gondolin` /
 * `none`, where the model call happens host-side), or give the gateway a
 * resolvable name.
 */
export function providerHosts(): readonly string[] {
  return providerRegistry().hosts;
}

/**
 * Public package registries the executor may hit during `npm install`,
 * etc. Apex-plus-subdomain matching covers auth / CDN / mirror
 * subdomains without needing separate entries.
 */
export const PACKAGE_REGISTRY_HOSTS: readonly string[] = [
  // npm / yarn / pnpm
  "npmjs.org",
  "yarnpkg.com",
  // Node distributions — fnm fetches these to install a Node version on demand
  // when a repo pins one via .nvmrc / .node-version (the sandbox base no longer
  // pre-bakes extra Node versions; the system Node is the default).
  "nodejs.org",
  // Python — pypi.org + files.pythonhosted.org are the two big ones.
  "pypi.org",
  "pythonhosted.org",
  // Rust — static.crates.io, index.crates.io, crates.io itself.
  "crates.io",
  // rustup's toolchain downloads (a repo's rust-toolchain.toml pin). Only the
  // dist host, not the rust-lang.org apex.
  "static.rust-lang.org",
  // Go modules — covers proxy.golang.org, sum.golang.org, plus golang.org.
  "golang.org",
  // Maven Central — repo1.maven.org and repo.maven.apache.org (the URL Maven
  // itself defaults to).
  "maven.org",
  "repo.maven.apache.org",
  // Gradle — the wrapper's distributions (services.gradle.org, which redirects
  // to downloads.gradle.org) and the plugin portal (plugins.gradle.org +
  // plugins-artifacts.gradle.org).
  "gradle.org",
  // Ruby
  "rubygems.org",
  // Alpine apk + Debian apt — apex covers the regional mirror subdomains.
  "alpinelinux.org",
  "debian.org",
];

/**
 * Hosts the operator added with `sandbox.egress.allowHosts` in config.yaml — a
 * registry mirror, an internal artifact host. Validated by
 * {@link parseOperatorAllowHosts} and installed ONCE by `loadConfig()`, the same
 * way the provider registry is: a module-level holder rather than a read off
 * `getRuntimeConfig()`, because `config.ts` imports this module and the other
 * direction would close an import cycle. Empty until `loadConfig()` runs.
 *
 * Operator-only: the per-repo `.lastlight/` layer has no `sandbox` key (see
 * `sanitizeRepoConfigLayer` in lastlight-shared), so a repo can never widen it.
 */
let operatorHosts: readonly string[] = [];

/** The operator's extra egress hosts, normalised, in config order. */
export function operatorAllowHosts(): readonly string[] {
  return operatorHosts;
}

/** Install the operator's extra hosts. Called by `loadConfig()`; exported for tests. */
export function setOperatorAllowHosts(hosts: readonly string[]): void {
  operatorHosts = [...hosts];
}

/** Clear the operator's extra hosts (test teardown). */
export function resetOperatorAllowHosts(): void {
  operatorHosts = [];
}

/**
 * Hosts of the operator's MCP servers (`pi.mcp.servers.<name>.url` and its
 * `oauth.authServerMetadataUrl`), validated by {@link parseOperatorAllowHosts}
 * and installed ONCE by `loadConfig()`, like {@link operatorHosts}. Global
 * rather than per workflow: the docker firewall is generated at boot. Treated
 * as operator hosts everywhere — appended in {@link defaultAllowlist}, never
 * stripped by {@link dockerSandboxAllowlist}.
 */
let piMcpHostList: readonly string[] = [];

/** The MCP servers' hosts, normalised, in config order. */
export function piMcpHosts(): readonly string[] {
  return piMcpHostList;
}

/** Install the MCP servers' hosts. Called by `loadConfig()`; exported for tests. */
export function setPiMcpHosts(hosts: readonly string[]): void {
  piMcpHostList = [...hosts];
}

/** Clear the MCP servers' hosts (test teardown). */
export function resetPiMcpHosts(): void {
  piMcpHostList = [];
}

/** The host the claude-code runtime calls, with its own token, from inside the sandbox. */
export const CLAUDE_CODE_API_HOST = "anthropic.com";

/**
 * Hosts a sandbox runtime calls directly even when a gateway provider also
 * uses them: today the claude-code runtime's {@link CLAUDE_CODE_API_HOST}, set
 * by `loadConfig()` only when that runtime's token is configured. Appended in
 * {@link defaultAllowlist} and never stripped by {@link dockerSandboxAllowlist}.
 */
let claudeCodeHostList: readonly string[] = [];

/** Install the claude-code runtime's hosts. Called by `loadConfig()`; exported for tests. */
export function setClaudeCodeHosts(hosts: readonly string[]): void {
  claudeCodeHostList = [...hosts];
}

/** Clear them (test teardown). */
export function resetClaudeCodeHosts(): void {
  claudeCodeHostList = [];
}

/** Names that never belong on an allowlist, whatever {@link normalizeAllowlistHost} says. */
const OPERATOR_DENIED_HOSTS = new Set(["localhost", "metadata.google.internal", "169.254.169.254"]);

/**
 * Validate `sandbox.egress.allowHosts`. Throws an `Invalid config:` error naming
 * the bad entry, so a typo fails the boot rather than quietly widening — or
 * quietly not widening — the firewall.
 *
 * Each entry is a bare hostname (`npm.internal.example.com`); a leading dot is
 * accepted and means the same thing, since every allowlist entry matches the
 * apex and every subdomain. Refused: non-strings and empty strings, any `*`
 * (including the allow-all sentinel), IP literals, URLs/ports/paths,
 * single-label names, `localhost` and the cloud-metadata names, and anything
 * {@link normalizeAllowlistHost} drops. Those refusals keep the SSRF floor the
 * built-in list has. The result is normalised (lowercase, no leading dot) and
 * de-duplicated, in config order.
 */
export function parseOperatorAllowHosts(raw: unknown, path = "sandbox.egress.allowHosts"): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid config: ${path} must be a list of hostnames (got ${JSON.stringify(raw)}).`);
  }
  const out: string[] = [];
  raw.forEach((entry, i) => {
    const where = `${path}[${i}]`;
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`Invalid config: ${where} must be a non-empty hostname string (got ${JSON.stringify(entry)}).`);
    }
    const bad = (why: string) => new Error(`Invalid config: ${where} "${entry}" ${why}.`);
    const trimmed = entry.trim().toLowerCase();
    if (trimmed.includes(ALLOW_ALL_SENTINEL)) {
      throw bad("contains a wildcard; every entry already matches the host and all its subdomains (write `example.com` or `.example.com`), and allow-all is `unrestrictedEgress: true` on a single agent step, not config");
    }
    const bare = trimmed.replace(/^\./, "");
    if (isIP(bare.replace(/^\[|\]$/g, "")) || bare.startsWith("[")) throw bad("is an IP address; list hostnames only");
    if (!/^[a-z0-9.-]+$/.test(bare)) throw bad("must be a bare hostname (no scheme, port, path or spaces)");
    if (OPERATOR_DENIED_HOSTS.has(bare) || bare.endsWith(".localhost")) throw bad("is an internal or cloud-metadata name");
    if (!bare.includes(".")) throw bad("must be a fully qualified hostname (at least one dot)");
    // Every label 1–63 chars, letters/digits/hyphens, no leading or trailing
    // hyphen: `a..example.com` or `-x.example.com` would otherwise boot and
    // never match what the operator meant.
    if (bare.length > 253 || !bare.split(".").every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
      throw bad("is not a valid hostname (each dot-separated label must be 1–63 letters, digits or hyphens, not starting or ending with a hyphen)");
    }
    const host = normalizeAllowlistHost(bare);
    if (!host || host !== bare) throw bad("is not a valid allowlist host");
    if (!out.includes(host)) out.push(host);
  });
  return out;
}

/**
 * Combined allowlist used by every backend when a phase has not opted into
 * unrestricted egress. Order is stable (github → providers → registries →
 * operator hosts → MCP server hosts) so generated firewall configs don't churn; de-duplicated, so
 * an operator host that repeats a built-in keeps its built-in position.
 */
export function defaultAllowlist(): readonly string[] {
  return [
    ...new Set([
      ...GITHUB_HOSTS,
      ...providerHosts(),
      ...PACKAGE_REGISTRY_HOSTS,
      ...operatorHosts,
      ...piMcpHostList,
      ...claudeCodeHostList,
    ]),
  ];
}

/**
 * The docker backend's strict allowlist: {@link defaultAllowlist} minus every
 * host that only `sandboxGateway` providers use. Those providers are reached
 * through the model-gateway sidecar, which has its own egress, so the sandbox
 * has no reason to resolve or reach them directly. A host another provider
 * still calls directly stays. kubernetes and gondolin keep reading
 * {@link defaultAllowlist}.
 */
export function dockerSandboxAllowlist(): readonly string[] {
  const gatewayOnly = gatewayOnlyHosts();
  if (gatewayOnly.size === 0) return defaultAllowlist();
  // An operator host is never stripped: listing it in `sandbox.egress.allowHosts`
  // is an explicit decision that the sandbox may reach it directly.
  const operator = new Set([...operatorHosts, ...piMcpHostList, ...claudeCodeHostList]);
  return defaultAllowlist().filter((h) => !gatewayOnly.has(h) || operator.has(h));
}

/** Hosts that only `sandboxGateway` providers use. */
function gatewayOnlyHosts(): Set<string> {
  const registry = providerRegistry();
  const gated = new Set(registry.endpoints.filter((e) => e.sandboxGateway === true).map((e) => e.prefix));
  if (gated.size === 0) return new Set();
  const direct = new Set(registry.providers.filter((p) => !gated.has(p.prefix)).map((p) => p.host));
  return new Set(registry.providers.filter((p) => gated.has(p.prefix) && !direct.has(p.host)).map((p) => p.host));
}

/**
 * Gateway-only hosts that {@link dockerSandboxAllowlist} still lets through,
 * because every entry also matches its subdomains: a direct provider on
 * `openai.com` keeps `api.openai.com` reachable. The sandbox still holds only
 * the placeholder key, but the egress tightening doesn't happen, so boot logs
 * these rather than leaving it silent.
 */
export function gatewayHostsStillAllowed(): { host: string; coveredBy: string }[] {
  const gatewayOnly = gatewayOnlyHosts();
  if (gatewayOnly.size === 0) return [];
  const allowed = mergeAllowlist(dockerSandboxAllowlist());
  const out: { host: string; coveredBy: string }[] = [];
  for (const host of gatewayOnly) {
    const h = normalizeAllowlistHost(host);
    if (!h) continue;
    const coveredBy = allowed.find((entry) => h === entry || h.endsWith(`.${entry}`));
    if (coveredBy) out.push({ host, coveredBy });
  }
  return out;
}

/**
 * Sentinel value recognized by agentic-pi/gondolin (post the `"*"` patch)
 * meaning "allow every host". Used when a phase sets `unrestricted_egress`.
 *
 * On the docker backend, unrestricted egress routes through the open
 * nginx-egress + coredns-open pair — this sentinel is for gondolin only.
 */
export const ALLOW_ALL_SENTINEL = "*";

const INTERNAL_HOSTNAMES = new Set(["localhost", "metadata.google.internal"]);

/**
 * An IP literal the allowlist refuses: any reserved range (`reserved-ranges.ts`),
 * plus a dotted-quad that isn't a valid address. Hostnames are not IPs: false.
 */
function isPrivateOrInternalIp(host: string): boolean {
  const ip = host.replace(/^\[|\]$/g, "");
  if (/^\d+(\.\d+){3}$/.test(ip) && isIP(ip) !== 4) return true;
  return isReservedIp(ip);
}

export function normalizeAllowlistHost(host: string): string | null {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return null;
  let parsed = trimmed;
  try {
    parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`).hostname.toLowerCase();
  } catch {
    parsed = trimmed.split("/")[0] || "";
    if (!parsed.startsWith("[")) parsed = parsed.split(":")[0] || "";
  }
  parsed = parsed.replace(/^\.+|\.+$/g, "").replace(/^\[|\]$/g, "");
  if (!parsed || parsed.includes("*") || INTERNAL_HOSTNAMES.has(parsed) || isPrivateOrInternalIp(parsed)) return null;
  return parsed;
}

/**
 * The gondolin form of an allowlist: each bare host followed by `*.host`.
 *
 * gondolin's matcher anchors the whole pattern (`^pattern$`) and treats `*` as
 * "any substring", so a bare `crates.io` admits only `crates.io` and blocks
 * `index.crates.io` (issue #503), while `*.crates.io` admits every subdomain,
 * however deep, but not the apex or a lookalike like `evilcrates.io`. Same
 * pairing as the kubernetes policy's `matchName` + `matchPattern`
 * (`k8s/egress-policy.ts`). IP literals stay as they are.
 *
 * Takes hosts already normalised by {@link mergeAllowlist}; the allow-all
 * sentinel is handled by the caller and never reaches here.
 */
export function gondolinHostPatterns(hosts: readonly string[]): string[] {
  return hosts.flatMap((host) =>
    isIP(host.replace(/^\[|\]$/g, "")) ? [host] : [host, `*.${host}`],
  );
}

export function mergeAllowlist(base: readonly string[], extra: readonly string[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [...base, ...extra]) {
    const host = normalizeAllowlistHost(candidate);
    if (host && !seen.has(host)) {
      seen.add(host);
      out.push(host);
    }
  }
  return out;
}
