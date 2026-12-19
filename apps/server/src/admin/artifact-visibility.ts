/**
 * Whether the public media route may serve an artifact WITHOUT a `?sig=`.
 *
 * Comments posted before artifact URLs were signed embed unsigned URLs. Those
 * keep working only where the media isn't secret: a repository that is PUBLIC
 * on GitHub. Everything else (a private or internal repo, a repo that isn't
 * managed, a lookup that fails or has no client) answers `false`, so the route
 * fails closed and needs a valid signature.
 *
 * The route is unauthenticated, so this must not turn it into a GitHub request
 * amplifier: an unmanaged repo is refused before any lookup, answers are cached
 * per repo (bounded), and concurrent lookups for one repo share one request.
 */

export type RepoVisibility = "public" | "private" | "internal";

export interface UnsignedArtifactGateDeps {
  /** Reads the repo's visibility from GitHub; throws when it can't. Unset ⇒ never public. */
  lookup?: ((owner: string, repo: string) => Promise<RepoVisibility>) | null;
  /** The managed-repo allowlist (`isManagedRepo`). */
  isManaged: (fullName: string) => boolean;
  now?: () => number;
  /** How long an answer from GitHub is reused. Default 10 min. */
  ttlMs?: number;
  /** How long a failed lookup is remembered (as "not public"). Default 1 min. */
  errorTtlMs?: number;
  /** Most repos cached at once; the oldest entry is evicted first. Default 1000. */
  maxEntries?: number;
}

export type MayServeUnsigned = (owner: string, repo: string) => Promise<boolean>;

export function createUnsignedArtifactGate(deps: UnsignedArtifactGateDeps): MayServeUnsigned {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? 10 * 60_000;
  const errorTtlMs = deps.errorTtlMs ?? 60_000;
  const maxEntries = Math.max(1, deps.maxEntries ?? 1000);
  const cache = new Map<string, { isPublic: boolean; expiresAt: number }>();
  const inflight = new Map<string, Promise<boolean>>();

  const remember = (key: string, isPublic: boolean, ttl: number): void => {
    cache.delete(key);
    cache.set(key, { isPublic, expiresAt: now() + ttl });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  return async function mayServeUnsigned(owner, repo) {
    const lookup = deps.lookup;
    if (!lookup || !owner || !repo) return false;
    const fullName = `${owner}/${repo}`;
    if (!deps.isManaged(fullName)) return false;
    const key = fullName.toLowerCase();

    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) return hit.isPublic;
    if (hit) cache.delete(key);

    const pending = inflight.get(key);
    if (pending) return pending;

    const request = (async () => {
      try {
        const isPublic = (await lookup(owner, repo)) === "public";
        remember(key, isPublic, ttlMs);
        return isPublic;
      } catch {
        remember(key, false, errorTtlMs);
        return false;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, request);
    return request;
  };
}
