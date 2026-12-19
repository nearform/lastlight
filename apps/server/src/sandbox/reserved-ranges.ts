import { BlockList, isIP } from "node:net";

/**
 * Address ranges a sandbox must never reach, whatever its egress mode: private,
 * loopback, link-local, carrier-grade NAT, documentation, benchmarking,
 * multicast and reserved space. One list, read by every deny list:
 *
 * - the kubernetes OPEN CiliumNetworkPolicy excepts them from `0.0.0.0/0` / `::/0`
 *   (`k8s/egress-policy.ts`);
 * - the docker open firewall refuses an upstream that resolves into them
 *   (`renderEgressOpenGuardJs` in `egress-firewall-config.ts`);
 * - `sandbox.egress.allowHosts` refuses an IP literal in them (`egress-allowlist.ts`).
 *
 * Kept free of imports from the rest of the sandbox code.
 */
export const RESERVED_CIDRS_V4: readonly string[] = [
  "0.0.0.0/8", // "this network"
  "10.0.0.0/8", // RFC 1918
  "100.64.0.0/10", // carrier-grade NAT / shared address space (RFC 6598)
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local, cloud metadata
  "172.16.0.0/12", // RFC 1918
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // TEST-NET-1
  "192.88.99.0/24", // 6to4 relay anycast (deprecated)
  "192.168.0.0/16", // RFC 1918
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // TEST-NET-2
  "203.0.113.0/24", // TEST-NET-3
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved, and the limited broadcast address
];

export const RESERVED_CIDRS_V6: readonly string[] = [
  "::/128", // unspecified
  "::1/128", // loopback
  "::ffff:0:0/96", // IPv4-mapped
  "64:ff9b::/96", // NAT64, which can reach private IPv4 behind the translator
  "64:ff9b:1::/48", // local-use NAT64
  "100::/64", // discard-only
  "2001::/23", // IETF protocol assignments (Teredo among them)
  "2001:db8::/32", // documentation
  "2002::/16", // 6to4, which embeds an IPv4 address
  "fc00::/7", // unique local
  "fe80::/10", // link-local
  "fec0::/10", // site-local (deprecated)
  "ff00::/8", // multicast
];

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
}

function intToIpv4(n: number): string {
  return [Math.floor(n / 2 ** 24) % 256, Math.floor(n / 2 ** 16) % 256, Math.floor(n / 256) % 256, n % 256].join(".");
}

/**
 * The IPv4 space minus {@link RESERVED_CIDRS_V4}, as the fewest CIDR blocks.
 * For a filter that only takes allow rules (smolvm's `--allow-cidr`): allowing
 * exactly these blocks is the same as denying the reserved ranges.
 */
export function publicCidrsV4(): string[] {
  const ranges = RESERVED_CIDRS_V4.map((c) => {
    const [net, bits] = c.split("/");
    const start = ipv4ToInt(net!);
    return [start, start + 2 ** (32 - Number(bits)) - 1] as const;
  }).sort((a, b) => a[0] - b[0]);
  const out: string[] = [];
  /** Cover [from, to] with aligned power-of-two blocks. */
  const cover = (from: number, to: number) => {
    let cur = from;
    while (cur <= to) {
      let size = 1;
      while (cur % (size * 2) === 0 && cur + size * 2 - 1 <= to) size *= 2;
      out.push(`${intToIpv4(cur)}/${32 - Math.log2(size)}`);
      cur += size;
    }
  };
  let next = 0;
  for (const [start, end] of ranges) {
    if (start > next) cover(next, start - 1);
    next = Math.max(next, end + 1);
  }
  if (next <= 2 ** 32 - 1) cover(next, 2 ** 32 - 1);
  return out;
}

function blockList(): BlockList {
  const list = new BlockList();
  for (const cidr of RESERVED_CIDRS_V4) {
    const [net, bits] = cidr.split("/");
    list.addSubnet(net, Number(bits), "ipv4");
  }
  for (const cidr of RESERVED_CIDRS_V6) {
    // Node's BlockList matches every IPv4 address against an IPv4-mapped rule,
    // so that one is left out here; isReservedIp unwraps mapped addresses and
    // judges the IPv4 address inside instead.
    if (cidr === IPV4_MAPPED) continue;
    const [net, bits] = cidr.split("/");
    list.addSubnet(net, Number(bits), "ipv6");
  }
  return list;
}

const IPV4_MAPPED = "::ffff:0:0/96";

/** The IPv4 address an IPv4-mapped IPv6 literal carries (dotted or hex form), else null. */
function unmapIpv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  const dotted = lower.match(/^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (dotted) return dotted;
  const hex = lower.match(/^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return null;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

let reserved: BlockList | undefined;
const RESERVED = { check: (ip: string, type: "ipv4" | "ipv6") => (reserved ??= blockList()).check(ip, type) };

/**
 * True when `ip` is an IP literal inside a reserved range. An IPv4-mapped IPv6
 * address is judged by the IPv4 address it carries. Not an IP at all: false.
 */
export function isReservedIp(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  const family = isIP(bare);
  if (family === 4) return RESERVED.check(bare, "ipv4");
  if (family === 6) {
    const mapped = unmapIpv4(bare);
    if (mapped) return isIP(mapped) !== 4 || RESERVED.check(mapped, "ipv4");
    return RESERVED.check(bare, "ipv6");
  }
  return false;
}
