/**
 * Whether the public media route may serve an artifact WITHOUT a `?sig=`.
 *
 * Comments posted before artifact URLs were signed embed unsigned URLs. Those
 * keep working only where the media isn't secret: a repository that is PUBLIC
 * on GitHub AND is the same repository (by GitHub's numeric id) its artifacts
 * were recorded for — a repo that later takes a released owner/repo name
 * never reads an earlier repo's media. Everything else (a private or internal
 * repo, a repo that isn't managed, no recorded id, another id, a lookup that
 * fails or has no client) answers `false`, so the route fails closed and needs
 * a valid signature.
 *
 * The route is unauthenticated, so this must not turn it into a GitHub request
 * amplifier: an unmanaged repo is refused before any lookup, answers are cached
 * per repo (bounded), and concurrent lookups for one repo share one request.
 */

export type RepoVisibility = "public" | "private" | "internal";

/** What GitHub reports for a name now: the repository's visibility and numeric id. */
export interface RepoIdentity {
  visibility: RepoVisibility;
  id: number;
}

export interface UnsignedArtifactGateDeps {
  /** Reads the repo's visibility and id from GitHub; throws when it can't. Unset ⇒ never public. */
  lookup?: ((owner: string, repo: string) => Promise<RepoIdentity>) | null;
  /** The managed-repo allowlist (`isManagedRepo`). */
  isManaged: (fullName: string) => boolean;
  /** The repository id recorded with the repo's stored artifacts (`BuildAssetStore.repoIdOf`); undefined ⇒ never unsigned. */
  recordedRepoId: (owner: string, repo: string) => number | undefined;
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
  // The cached answer is the public repo's id, or null for "not public / unknown".
  const cache = new Map<string, { publicId: number | null; expiresAt: number }>();
  const inflight = new Map<string, Promise<number | null>>();

  const remember = (key: string, publicId: number | null, ttl: number): void => {
    cache.delete(key);
    cache.set(key, { publicId, expiresAt: now() + ttl });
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
    let recorded: number | undefined;
    try {
      recorded = deps.recordedRepoId(owner, repo);
    } catch {
      return false;
    }
    if (recorded === undefined) return false;
    const key = fullName.toLowerCase();

    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) return hit.publicId === recorded;
    if (hit) cache.delete(key);

    let pending = inflight.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          const found = await lookup(owner, repo);
          const publicId = found.visibility === "public" && Number.isSafeInteger(found.id) ? found.id : null;
          remember(key, publicId, ttlMs);
          return publicId;
        } catch {
          remember(key, null, errorTtlMs);
          return null;
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, pending);
    }
    return (await pending) === recorded;
  };
}
