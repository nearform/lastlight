import { getRuntimeConfig } from "./config/config.js";

/**
 * Fallback list used only before runtime config is loaded (e.g. tests).
 * The real list lives in config/default.yaml (empty) and is overridden by the
 * private overlay at $LASTLIGHT_OVERLAY_DIR/config.yaml. Kept empty so no
 * deployment-specific repos are baked into the public source.
 */
export const DEFAULT_MANAGED_REPOS: string[] = [];

/** Compatibility export for legacy callers/tests; prefer getManagedRepos(). */
export const MANAGED_REPOS = DEFAULT_MANAGED_REPOS;

/**
 * Repositories the GitHub App can access, **keyed by installation id** —
 * discovered at boot (`GitHubClient.listAllInstallationRepos()`) and kept live
 * by `installation` / `installation_repositories` webhooks. Only used when the
 * overlay's `managedRepos` is empty — see `getManagedRepos()`.
 *
 * Keyed rather than flat because an App installed on several accounts gets one
 * `installation` event stream per account: `created` carries only that
 * account's repos and `deleted` means only that account went away. Against a
 * single flat set those two would reset and clear the WHOLE list, so installing
 * the App on a second org silently unmanaged every repo in the first.
 */
const installationRepos = new Map<string, Map<string, GrantedRepo>>();
let installationReposRefreshedAt: string | null = null;

/** One repo of an installation's grant: GitHub's spelling, and its repository id when known. */
interface GrantedRepo {
  name: string;
  id?: number;
}

/** A repo as the grant feeds name it: a `full_name`, or one with its repository id. */
export type GrantRepo = string | { name: string; id?: number | null };

function granted(r: GrantRepo): GrantedRepo {
  if (typeof r === "string") return { name: r };
  return typeof r.id === "number" && Number.isFinite(r.id) ? { name: r.name, id: r.id } : { name: r.name };
}

const repoKey = (name: string): string => name.toLowerCase();

function touch(): void {
  installationReposRefreshedAt = new Date().toISOString();
}

/**
 * Accounts whose installation repo list failed to load at boot, keyed by
 * installation id. Their repos are missing from the grant until that
 * installation loads (boot retry or an installation webhook), so the dashboard
 * names them rather than calling those repos "not in the grant".
 */
const discoveryFailures = new Map<string, string>();

/** Record that one installation's repo list failed to load. */
export function setInstallationDiscoveryError(installationId: string, account: string): void {
  discoveryFailures.set(String(installationId), account);
}

/** Accounts whose repo list failed to load and has not loaded since. */
export function getInstallationDiscoveryFailures(): string[] {
  return [...discoveryFailures.values()];
}

/** Replace ONE installation's repo set (boot fetch, initial install). */
export function setInstallationRepos(installationId: string, repos: GrantRepo[]): void {
  installationRepos.set(String(installationId), new Map(repos.map((r) => [repoKey(granted(r).name), granted(r)])));
  discoveryFailures.delete(String(installationId));
  touch();
}

/** Add repos to one installation's set (installation_repositories → added). */
export function addInstallationRepos(installationId: string, repos: GrantRepo[]): void {
  const key = String(installationId);
  const next = installationRepos.get(key) ?? new Map<string, GrantedRepo>();
  for (const r of repos) next.set(repoKey(granted(r).name), granted(r));
  installationRepos.set(key, next);
  touch();
}

/** Remove repos from one installation's set (installation_repositories → removed). */
export function removeInstallationRepos(installationId: string, repos: GrantRepo[]): void {
  const set = installationRepos.get(String(installationId));
  if (!set) return;
  for (const r of repos) set.delete(repoKey(granted(r).name));
  touch();
}

/** One repo of an installation was renamed (`repository` → `renamed`). */
export function renameInstallationRepo(installationId: string, from: string, to: GrantRepo): void {
  const set = installationRepos.get(String(installationId));
  if (!set) return;
  const before = set.get(repoKey(from));
  set.delete(repoKey(from));
  const after = granted(to);
  set.set(repoKey(after.name), after.id === undefined && before?.id !== undefined ? { ...after, id: before.id } : after);
  touch();
}

/**
 * The installation's account was renamed (`installation_target` → `renamed`):
 * its repos' names move to the new login, so the old login — which someone
 * else may register — names nothing in the grant.
 */
export function renameInstallationAccount(installationId: string, from: string, to: string): void {
  const set = installationRepos.get(String(installationId));
  if (!set || !from || !to) return;
  const prefix = `${from.toLowerCase()}/`;
  for (const [key, repo] of [...set]) {
    if (!key.startsWith(prefix)) continue;
    set.delete(key);
    const name = `${to}/${repo.name.slice(prefix.length)}`;
    set.set(repoKey(name), { ...repo, name });
  }
  touch();
}

/** Drop an installation entirely — the App was uninstalled from that account. */
export function removeInstallation(installationId: string): void {
  installationRepos.delete(String(installationId));
  discoveryFailures.delete(String(installationId));
  touch();
}

/** Union of every installation's repos (empty before the first discovery). */
export function getInstallationRepos(): string[] {
  const all = new Map<string, string>();
  for (const set of installationRepos.values()) for (const [key, r] of set) if (!all.has(key)) all.set(key, r.name);
  return [...all.values()];
}

/**
 * The grant's entry for `repo`: `found: false` when no installation lists it,
 * else its repository id when the feed named one.
 */
function grantEntry(repo: string): { found: boolean; id?: number } {
  const key = repoKey(repo);
  let found = false;
  for (const set of installationRepos.values()) {
    const r = set.get(key);
    if (!r) continue;
    found = true;
    if (r.id !== undefined) return { found, id: r.id };
  }
  return { found };
}

/** The repository id the live grant lists for `repo`, when known. */
export function grantRepoId(repo: string): number | undefined {
  return grantEntry(repo).id;
}

/** Per-installation breakdown, for the admin/ops surface. */
export function getInstallationRepoBreakdown(): Array<{ installationId: string; repos: string[] }> {
  return [...installationRepos].map(([installationId, repos]) => ({
    installationId,
    repos: [...repos.values()].map((r) => r.name),
  }));
}

/** ISO timestamp of the last installation-repo cache update, or null if never. */
export function getInstallationReposRefreshedAt(): string | null {
  return installationReposRefreshedAt;
}

/** Test-only: clear the discovered installation-repo cache. */
export function resetInstallationReposForTests(): void {
  installationRepos.clear();
  discoveryFailures.clear();
  storedRepoApproval = null;
  repoIdPins.clear();
  installationReposRefreshedAt = null;
}

/**
 * Repository ids pinned to approved / Builds repo names (`harness_settings` row
 * {@link REPO_ID_PINS_SETTING_KEY}, lowercased name → id). The approved and
 * autonomy lists name repos, and a name can be reused: an account or repo is
 * renamed or deleted, someone registers the old name, creates the repo and
 * installs the App. A pinned name is managed only while the grant (or the
 * delivery) shows THAT repository under it. Pinned on approval, and learned for
 * names approved elsewhere (YAML, older rows) the first time the grant shows
 * them (`learnRepoIdPins`); a pin is dropped only when its name is un-approved.
 */
export const REPO_ID_PINS_SETTING_KEY = "managed-repo-ids";
const repoIdPins = new Map<string, number>();

/** Parse the stored pins row: well-formed entries only. */
export function normalizeRepoIdPins(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k && typeof v === "number" && Number.isInteger(v) && v > 0) out[repoKey(k)] = v;
  }
  return out;
}

/** Cache setter for the pins row (just written, or re-read). */
export function setStoredRepoIdPins(pins: Record<string, number>): void {
  repoIdPins.clear();
  for (const [k, v] of Object.entries(normalizeRepoIdPins(pins))) repoIdPins.set(k, v);
}

/** The pins in effect (lowercased name → repository id). */
export function getRepoIdPins(): Record<string, number> {
  return Object.fromEntries(repoIdPins);
}

/** Re-read the pins row into memory (boot, and the same timer as the approval row). */
export async function refreshRepoIdPins(
  db: { getSetting<T>(key: string): Promise<{ value: T } | null> },
): Promise<void> {
  const row = await db.getSetting<unknown>(REPO_ID_PINS_SETTING_KEY);
  setStoredRepoIdPins(row ? normalizeRepoIdPins(row.value) : {});
}

/**
 * Whether `repo`'s pinned repository id disagrees with what GitHub shows under
 * that name now: the id a delivery carries (`observedId`), else the live
 * grant's. A pinned name the settled grant no longer lists at all counts too
 * (it was renamed, deleted or removed; whatever comes back under the name is
 * judged when it does). No pin, or a grant not loaded yet, is no conflict.
 */
export function repoIdConflict(repo: string, observedId?: number | string | null): boolean {
  const pin = repoIdPins.get(repoKey(repo));
  if (pin === undefined) return false;
  if (observedId !== undefined && observedId !== null && observedId !== "") return Number(observedId) !== pin;
  if (installationReposRefreshedAt === null) return false;
  const live = grantEntry(repo);
  if (live.found) return live.id !== undefined && live.id !== pin;
  return discoveryFailures.size === 0;
}

/**
 * The operator's approval state: which repos are approved, and whether a repo
 * must be approved before it gets work. Stored as one `harness_settings` row
 * (key {@link REPO_APPROVAL_SETTING_KEY}) once the dashboard changes it; until
 * then it is the YAML `managedRepos` / `requireRepoApproval`.
 */
export interface RepoApprovalState {
  requireApproval: boolean;
  approved: string[];
}

export const REPO_APPROVAL_SETTING_KEY = "managed-repos";

/** The stored row, or null when none was loaded (⇒ YAML values). */
let storedRepoApproval: RepoApprovalState | null = null;
/**
 * Bumped by every write, so a timer refresh that read the row BEFORE a write
 * landed drops its (older) result instead of reverting the write in memory.
 */
let approvalGeneration = 0;

function cacheApproval(state: RepoApprovalState | null): void {
  storedRepoApproval = state ? { requireApproval: state.requireApproval, approved: [...state.approved] } : null;
}

/** Cache setter for a just-written row (or null = no row). */
export function setStoredRepoApproval(state: RepoApprovalState | null): void {
  approvalGeneration++;
  cacheApproval(state);
}

/** The YAML approval state (`managedRepos` / `requireRepoApproval`), ignoring any stored row. */
export function yamlRepoApprovalState(): RepoApprovalState {
  const cfg = getRuntimeConfig();
  return {
    requireApproval: cfg?.requireRepoApproval ?? false,
    approved: [...(cfg?.managedRepos ?? DEFAULT_MANAGED_REPOS)],
  };
}

/** The approval state in effect, and whether it came from the stored row. */
export function getRepoApprovalState(): { state: RepoApprovalState; stored: boolean } {
  if (storedRepoApproval) {
    return { state: { ...storedRepoApproval, approved: [...storedRepoApproval.approved] }, stored: true };
  }
  return { state: yamlRepoApprovalState(), stored: false };
}

/**
 * When the stored row overrides YAML the operator actually set (a non-empty
 * `managedRepos`, or `requireRepoApproval: true`), the YAML keys that are
 * being ignored; otherwise null. Logged at boot so an overlay managed in git
 * does not silently stop applying.
 */
export function overriddenYamlApprovalKeys(): string[] | null {
  if (!storedRepoApproval) return null;
  const cfg = getRuntimeConfig();
  const keys = [
    ...((cfg?.managedRepos ?? []).length > 0 ? ["managedRepos"] : []),
    ...(cfg?.requireRepoApproval ? ["requireRepoApproval"] : []),
  ];
  return keys.length > 0 ? keys : null;
}

/**
 * Re-read the stored row into the in-memory copy. Called at boot and on a
 * timer, so a second process sharing the database picks up dashboard changes;
 * the process that made a change updates its copy directly.
 */
export async function refreshRepoApproval(
  db: { getSetting<T>(key: string): Promise<{ value: T } | null> },
): Promise<void> {
  const generation = approvalGeneration;
  const row = await db.getSetting<unknown>(REPO_APPROVAL_SETTING_KEY);
  if (generation !== approvalGeneration) return; // a write landed meanwhile; it is newer
  cacheApproval(row ? normalizeApprovalState(row.value) : null);
}

/**
 * Parse a stored row. A row exists only because an operator chose something,
 * so a malformed one FAILS CLOSED: approval required, keeping whichever
 * approved entries are valid. Never "follow the App".
 */
export function normalizeApprovalState(raw: unknown): RepoApprovalState {
  const v = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const list = Array.isArray(v?.approved) ? (v!.approved as unknown[]) : null;
  const approved = (list ?? []).filter((r): r is string => typeof r === "string" && !!r);
  const wellFormed = v !== null && typeof v.requireApproval === "boolean" && list !== null && approved.length === list.length;
  return { requireApproval: wellFormed ? (v!.requireApproval as boolean) : true, approved };
}

/**
 * The effective list for an approval state: the approved list when it is
 * non-empty or approval is required, otherwise the App grant (the default).
 */
export function effectiveRepos(state: RepoApprovalState, installation: string[]): string[] {
  if (state.requireApproval || state.approved.length > 0) return [...state.approved];
  return [...installation];
}

/**
 * The effective managed-repo list. Approved repos (stored row, else the
 * overlay's `managedRepos`) win and restrict to exactly those repos; with none
 * approved and approval not required we fall back to the repos the GitHub App
 * installation can access (discovered at boot + kept live by installation
 * webhooks). So an org install that limits the App to a subset of repos need
 * not maintain a second copy in config.
 */
export function getManagedRepos(): string[] {
  return effectiveRepos(getRepoApprovalState().state, getInstallationRepos());
}

/**
 * Whether the effective managed list is the App installation's own grant — no
 * approved/explicit list and approval not required — rather than a narrower
 * list the operator chose. Under installation scope "the whole account" and
 * "every managed repo in it" are the same set, so an account-wide read (a
 * search scoped by `org:`/`user:`) stays inside the allowlist; under an
 * explicit list it would not. Read live: the dashboard can change it.
 */
export function isInstallationScopedRepoList(): boolean {
  const { state } = getRepoApprovalState();
  return !state.requireApproval && state.approved.length === 0;
}

/**
 * Whether an account-wide read of `account` stays inside the managed list:
 * only under installation scope ({@link isInstallationScopedRepoList}), and only
 * for an account that owns at least one managed repo (one the App is actually
 * installed on). Case-insensitive, as GitHub treats logins.
 */
export function isManagedAccount(account: string | undefined | null): boolean {
  if (!account || !isInstallationScopedRepoList()) return false;
  const owner = account.toLowerCase();
  return getManagedRepos().some((r) => r.split("/")[0]?.toLowerCase() === owner);
}

/** Repo names compare case-insensitively, as GitHub treats them. */
export function sameRepo(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Whether the managed list is fully known: an explicit (approved) list always
 * is; an installation-scoped one only once the installations' repos have
 * loaded and none failed to. Until then a repo missing from the list may
 * simply not be loaded yet, so "not managed" must not be read as a revocation
 * (`run-settings.ts`).
 */
export function isManagedRepoListSettled(): boolean {
  if (!isInstallationScopedRepoList()) return true;
  return installationReposRefreshedAt !== null && discoveryFailures.size === 0;
}

/**
 * Whether `repo` is managed. Under an explicit (approved) list the name must
 * also still be the repository it was approved as ({@link repoIdConflict});
 * `repoId` is the id a delivery carries, checked against the pin directly.
 */
export function isManagedRepo(repo: string | undefined | null, repoId?: number | string | null): boolean {
  if (!repo) return false;
  if (!getManagedRepos().some((r) => sameRepo(r, repo))) return false;
  if (isInstallationScopedRepoList()) return true;
  return !repoIdConflict(repo, repoId);
}

/**
 * The repos referenced by a dispatch context (`repo` and/or `repos[]`) that are
 * NOT in the managed allowlist. Empty ⇒ safe to act on (or no repo at all, e.g.
 * a Slack-triggered run). Used to gate CLI/API triggers and as the choke-point
 * guard in dispatchWorkflow, so every path that acts on a repo — webhooks,
 * router, cron, and the direct `/api/*` triggers — respects `managedRepos`.
 */
export function unmanagedReposInContext(
  context: { repo?: unknown; repos?: unknown },
): string[] {
  const refs: string[] = [];
  if (typeof context.repo === "string" && context.repo) refs.push(context.repo);
  if (Array.isArray(context.repos)) {
    for (const r of context.repos) if (typeof r === "string" && r) refs.push(r);
  }
  return refs.filter((r) => !isManagedRepo(r));
}

/**
 * The managed repos the GitHub App installation can actually access right now.
 *
 * Filters the configured `managedRepos` down to the discovered installation set
 * when that set is known, so a stale config entry — a repo that was deleted,
 * transferred to another org, or had App access revoked — doesn't spawn doomed
 * cron scan runs whose per-repo scoped-token mint 422s (which silently disables
 * the agent's github_* tools). When installation discovery hasn't populated yet
 * (empty set — e.g. before the boot fetch, or a fetch failure) this returns the
 * configured list unfiltered rather than dropping every repo. Webhook routing
 * still uses the raw configured list via {@link isManagedRepo}; only the cron
 * fan-out (a best-effort backstop) narrows to what's reachable.
 */
export function getAccessibleManagedRepos(): string[] {
  const configured = getManagedRepos();
  const installed = getInstallationRepos();
  if (installed.length === 0) return configured;
  const accessible = new Set(installed.map((r) => r.toLowerCase()));
  const scoped = isInstallationScopedRepoList();
  return configured.filter((r) => accessible.has(r.toLowerCase()) && (scoped || !repoIdConflict(r)));
}
