/**
 * The two docker sandbox networks and the fixed addresses on each.
 *
 * A docker sandbox joins exactly one of two `internal: true` networks, chosen
 * by its phase's egress mode:
 *
 *   sandbox-strict  172.30.1.0/24   the default; allowlisted hosts only
 *     coredns-strict       .10
 *     nginx-egress-strict  .20
 *     otel-collector       .30   (also on sandbox-open)
 *     model-gateway        .40   (also on sandbox-open)
 *
 *   sandbox-open    172.30.2.0/24   phases with `unrestrictedEgress: true`
 *     coredns-open         .11
 *     nginx-egress-open    .21
 *     otel-collector       .30
 *     model-gateway        .40
 *
 * The open firewall is on the open network only, so a strict sandbox has no
 * route to it: the DNS answer is no longer the only thing keeping a strict
 * sandbox on the allowlist. The collector and the gateway serve both kinds of
 * sandbox, so they hold an address on each network, and a sandbox is told the
 * one on its own network.
 *
 * Sandboxes take their own addresses from each network's `ip_range` (.128 and
 * up), so none can be handed a sidecar's address.
 *
 * Kept free of imports: `model-gateway.ts`, the telemetry module and the
 * firewall config all read it.
 */

/** Which egress posture a docker sandbox runs under. */
export type SandboxEgressMode = "strict" | "open";

/** One sandbox network's compose key, address plan and sidecar addresses. */
export interface SandboxNetworkPlan {
  /** The key under compose `networks:`; the docker name is `<project>_<key>`. */
  readonly composeKey: string;
  readonly subnet: string;
  /** The part of the subnet docker hands to sandboxes. */
  readonly ipRange: string;
  /** The coredns sidecar a sandbox on this network resolves through (`--dns`). */
  readonly corednsIp: string;
  /** The nginx firewall that coredns answers with. */
  readonly nginxIp: string;
  /** The in-network OTEL collector's address on this network. */
  readonly otelCollectorIp: string;
  /** The model gateway's address on this network. */
  readonly modelGatewayIp: string;
}

export const SANDBOX_STRICT_SUBNET = "172.30.1.0/24";
export const SANDBOX_STRICT_IP_RANGE = "172.30.1.128/25";
export const SANDBOX_OPEN_SUBNET = "172.30.2.0/24";
export const SANDBOX_OPEN_IP_RANGE = "172.30.2.128/25";

export const SANDBOX_NETWORKS: Readonly<Record<SandboxEgressMode, SandboxNetworkPlan>> = {
  strict: {
    composeKey: "sandbox-strict",
    subnet: SANDBOX_STRICT_SUBNET,
    ipRange: SANDBOX_STRICT_IP_RANGE,
    corednsIp: "172.30.1.10",
    nginxIp: "172.30.1.20",
    otelCollectorIp: "172.30.1.30",
    modelGatewayIp: "172.30.1.40",
  },
  open: {
    composeKey: "sandbox-open",
    subnet: SANDBOX_OPEN_SUBNET,
    ipRange: SANDBOX_OPEN_IP_RANGE,
    corednsIp: "172.30.2.11",
    nginxIp: "172.30.2.21",
    otelCollectorIp: "172.30.2.30",
    modelGatewayIp: "172.30.2.40",
  },
};

/**
 * The compose key of the single network every sandbox shared before the split.
 * `lastlight server update` removes the leftover network once nothing uses it.
 */
export const LEGACY_SANDBOX_NETWORK_KEY = "sandbox-egress";

/** The one place a phase's egress intent becomes a docker network. */
export function sandboxEgressMode(unrestricted: boolean): SandboxEgressMode {
  return unrestricted ? "open" : "strict";
}

/** The default docker network name for a mode (compose project `lastlight`). */
export function defaultSandboxNetworkName(mode: SandboxEgressMode): string {
  return `lastlight_${SANDBOX_NETWORKS[mode].composeKey}`;
}

/**
 * Where each sandbox-facing sidecar's generated config lives: a directory
 * under the state dir, and the `volume.subpath` of `agent-data` compose mounts
 * (read-only, at {@link SIDECAR_CONFIG_MOUNT}) into that sidecar and no other.
 * So the DNS and SNI firewalls never see the model gateway's provider keys or
 * the collector's backend auth headers, and those two never see each other's.
 */
export const SIDECAR_CONFIG_SUBPATHS = {
  /** Both CoreDNS and both egress nginx: Corefiles, nginx confs, the open guard. */
  firewall: "proxy/firewall",
  /** The model gateway: its conf (provider keys), token check and grants. */
  gateway: "proxy/gateway",
  /** The OTel collector: its config (backend auth headers). */
  otel: "proxy/otel",
} as const;

/** Where every sidecar sees its own config directory. */
export const SIDECAR_CONFIG_MOUNT = "/app/data/proxy";
