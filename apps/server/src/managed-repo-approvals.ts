import type { StateDb } from "./state/db.js";
import { logger } from "./logging/logger.js";
import { resetHarnessSetting } from "./harness-settings.js";
import {
  AUTONOMY_REPOS_SETTING_KEY,
  normalizeAutonomyRepos,
  setStoredAutonomyRepos,
  yamlAutonomyRepos,
} from "./autonomy-repos.js";
import {
  REPO_APPROVAL_SETTING_KEY,
  getInstallationDiscoveryFailures,
  getInstallationRepos,
  getInstallationReposRefreshedAt,
  getManagedRepos,
  getRepoApprovalState,
  grantRepoId,
  isInstallationScopedRepoList,
  normalizeApprovalState,
  normalizeRepoIdPins,
  REPO_ID_PINS_SETTING_KEY,
  sameRepo,
  setStoredRepoApproval,
  setStoredRepoIdPins,
  yamlRepoApprovalState,
  type RepoApprovalState,
} from "./managed-repos.js";
import { getAutonomyRepos } from "./config/config.js";

/**
 * The rules behind Config → Managed repos' write actions. Each one reads the
 * approval state in effect (stored row, else YAML), applies the change,
 * persists the WHOLE state as one `harness_settings` row, and updates the
 * in-memory copy so the change gates events immediately.
 *
 * The first write therefore copies the YAML values into the row; from then on
 * the row wins (see `getRepoApprovalState`).
 *
 * The autonomy allow-list (which repos the board shows and a `ready-for-agent`
 * label may build) is a second row, `autonomy-repos`, written the same way and
 * through the same write queue: removing an approved repo drops it from both,
 * so approving it again later does not quietly turn its builds back on.
 */

/** What to do when a removal would leave no approved repo with the flag off. */
export type WhenEmpty = "follow-app" | "require-approval";

/** `changed: false` = nothing to do: no row written, nothing to log. */
export type ApprovalResult =
  | {
      ok: true;
      state: RepoApprovalState;
      changed: boolean;
      /** Autonomy entries this write dropped because their repo is no longer managed. */
      autonomyPruned?: string[];
    }
  | {
      ok: false;
      status: 400 | 409 | 500;
      error: string;
      installationCount?: number;
      /** Set only on a 500: the autonomy entries already dropped before the approval write failed. */
      autonomyPruned?: string[];
    };

const log = logger("managed-repos");

type SettingsDb = Pick<StateDb, "getSetting" | "setSetting">;

/**
 * A write that changes nothing must not store a row: that would detach the
 * deployment from its YAML values for nothing.
 */
const unchanged = (state: RepoApprovalState): ApprovalResult => ({ ok: true, state, changed: false });

async function save(db: SettingsDb, state: RepoApprovalState, actor?: string): Promise<ApprovalResult> {
  await db.setSetting(REPO_APPROVAL_SETTING_KEY, state, actor);
  setStoredRepoApproval(state);
  return { ok: true, state, changed: true };
}

/**
 * The state a write starts from: the STORED row, not the in-memory copy (so a
 * write always builds on the latest stored state), else the YAML values.
 * Last Light runs as one instance; `serialized()` is the only write guard.
 */
async function current(db: Pick<StateDb, "getSetting">): Promise<RepoApprovalState> {
  const row = await db.getSetting<unknown>(REPO_APPROVAL_SETTING_KEY);
  return row ? normalizeApprovalState(row.value) : yamlRepoApprovalState();
}

/** The autonomy list a write starts from: the STORED row, else YAML `autonomy.repos`. */
async function currentAutonomy(db: SettingsDb): Promise<string[]> {
  const row = await db.getSetting<unknown>(AUTONOMY_REPOS_SETTING_KEY);
  return row ? normalizeAutonomyRepos(row.value).repos : yamlAutonomyRepos();
}

async function saveAutonomy(db: SettingsDb, repos: string[], actor?: string): Promise<void> {
  await db.setSetting(AUTONOMY_REPOS_SETTING_KEY, { repos }, actor);
  setStoredAutonomyRepos({ repos });
}

/**
 * Drop autonomy entries for repos a write is about to un-manage; returns the
 * dropped entries. Called BEFORE the approval row is saved: if this write
 * fails nothing changed, and if the approval save fails afterwards the repo
 * is still managed with builds off, the safe side. The other order could leave
 * an un-managed repo on the autonomy list, so approving it again would turn
 * builds back on without the confirm.
 */
async function pruneAutonomy(db: SettingsDb, keep: (repo: string) => boolean, actor?: string): Promise<string[]> {
  const autonomy = await currentAutonomy(db);
  const kept = autonomy.filter(keep);
  if (kept.length === autonomy.length) return [];
  await saveAutonomy(db, kept, actor);
  return autonomy.filter((a) => !kept.includes(a));
}

/**
 * Run the approval write that follows a prune. If it throws after entries were
 * already dropped, answer a 500 that still carries them, so the route logs the
 * Builds change that did happen (a retry finds nothing left to prune, so it
 * would never be logged otherwise). With nothing pruned the error propagates.
 */
async function afterPrune<R extends { ok: boolean }>(
  pruned: string[],
  write: () => Promise<R>,
): Promise<R | { ok: false; status: 500; error: string; autonomyPruned: string[] }> {
  try {
    const res = await write();
    return res.ok && pruned.length > 0 ? { ...res, autonomyPruned: pruned } : res;
  } catch (err: unknown) {
    if (pruned.length === 0) throw err;
    log.error("Approval write failed after the Builds list was pruned", { pruned, err });
    return {
      ok: false,
      status: 500,
      error: "the approval change failed after Builds were turned off for repos it un-manages; retry it",
      autonomyPruned: pruned,
    };
  }
}

/**
 * Change the repository-id pins row (see `REPO_ID_PINS_SETTING_KEY`): `edit`
 * mutates a copy of the stored pins; a change is written and cached.
 */
async function editPins(
  db: SettingsDb,
  edit: (pins: Record<string, number>) => void,
  actor?: string,
): Promise<boolean> {
  const row = await db.getSetting<unknown>(REPO_ID_PINS_SETTING_KEY);
  const pins = row ? normalizeRepoIdPins(row.value) : {};
  const before = JSON.stringify(pins);
  edit(pins);
  if (JSON.stringify(pins) === before) return false;
  await db.setSetting(REPO_ID_PINS_SETTING_KEY, pins, actor);
  setStoredRepoIdPins(pins);
  return true;
}

/**
 * Pin the repository id of every approved or Builds repo name that has none yet
 * and that the live grant shows with an id: names approved before pins existed,
 * or set in YAML. Returns the names pinned. Runs at boot after installation
 * discovery and on the approval refresh timer; queued with the other writes.
 */
export function learnRepoIdPins(db: SettingsDb): Promise<string[]> {
  return serialized(async () => {
    const names = [
      ...(isInstallationScopedRepoList() ? [] : getRepoApprovalState().state.approved),
      ...getAutonomyRepos(),
    ];
    const learned: string[] = [];
    await editPins(db, (pins) => {
      for (const name of names) {
        const key = name.toLowerCase();
        if (pins[key] !== undefined) continue;
        const id = grantRepoId(name);
        if (id === undefined) continue;
        pins[key] = id;
        learned.push(name);
      }
    });
    if (learned.length > 0) log.info("Pinned repository ids for managed repo names", { repos: learned });
    return learned;
  });
}

/** Writes run one at a time in this process, so two requests cannot interleave a read-modify-write. */
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => undefined);
  return next;
}

/**
 * Approve repos the App can see. Refused before installation discovery has run
 * (we cannot tell a typo from a real repo yet) and for any repo outside the
 * grant. Stored as the grant spells the name; already-approved repos are kept.
 */
export function approveRepos(db: SettingsDb, repos: string[], actor?: string): Promise<ApprovalResult> {
  return serialized(() => approveNow(db, repos, actor));
}

async function approveNow(db: SettingsDb, repos: string[], actor?: string): Promise<ApprovalResult> {
  if (getInstallationReposRefreshedAt() === null) {
    return { ok: false, status: 409, error: "installation list not loaded yet" };
  }
  const grant = getInstallationRepos();
  const unknown = repos.filter((r) => !grant.some((g) => sameRepo(g, r)));
  if (unknown.length > 0) {
    const failed = getInstallationDiscoveryFailures();
    const hint = failed.length
      ? ` (the repo list for ${failed.join(", ")} failed to load; it reloads on restart or the next installation event)`
      : "";
    return { ok: false, status: 400, error: `not in the GitHub App's repo grant: ${unknown.join(", ")}${hint}` };
  }
  const state = await current(db);
  const approved = [...state.approved];
  for (const r of repos) {
    if (approved.some((a) => sameRepo(a, r))) continue;
    approved.push(grant.find((g) => sameRepo(g, r))!);
  }
  // Pin what the operator approved: the repository the grant shows under each
  // name now, so a later repo reusing the name does not inherit the approval.
  // Written first: a failed approval then leaves only an unused pin.
  await editPins(db, (pins) => {
    for (const r of repos) {
      const id = grantRepoId(r);
      if (id !== undefined) pins[r.toLowerCase()] = id;
    }
  }, actor);
  if (approved.length === state.approved.length) return unchanged(state);
  return save(db, { ...state, approved }, actor);
}

/**
 * Remove repos from the approved list. With the flag off, an empty list means
 * "follow the App grant", so a removal that empties it must say which way to
 * go (`whenEmpty`); without that it is refused with `would-empty`, carrying the
 * grant size the confirm dialog shows. `require-approval` also turns the flag on.
 */
export function removeRepos(
  db: SettingsDb,
  repos: string[],
  opts: { whenEmpty?: WhenEmpty },
  actor?: string,
): Promise<ApprovalResult> {
  return serialized(() => removeNow(db, repos, opts, actor));
}

async function removeNow(
  db: SettingsDb,
  repos: string[],
  opts: { whenEmpty?: WhenEmpty },
  actor?: string,
): Promise<ApprovalResult> {
  const state = await current(db);
  const approved = state.approved.filter((a) => !repos.some((r) => sameRepo(a, r)));
  if (approved.length === state.approved.length) return unchanged(state);
  let requireApproval = state.requireApproval;
  if (approved.length === 0 && !requireApproval && state.approved.length > 0) {
    if (!opts.whenEmpty) {
      return { ok: false, status: 409, error: "would-empty", installationCount: getInstallationRepos().length };
    }
    requireApproval = opts.whenEmpty === "require-approval";
  }
  const autonomyPruned = await pruneAutonomy(db, (a) => !repos.some((r) => sameRepo(a, r)), actor);
  return afterPrune(autonomyPruned, async () => {
    const res = await save(db, { requireApproval, approved }, actor);
    await editPins(db, (pins) => {
      for (const r of repos) delete pins[r.toLowerCase()];
    }, actor);
    return res;
  });
}

/**
 * Turn "require repo approval" on or off; the approved list is unchanged.
 * Turning it OFF with nothing approved makes the bot follow the whole App grant,
 * so that needs `confirm` — the same no-silent-widening rule `removeRepos`
 * enforces, held on the server so a stale dashboard or an API caller cannot skip it.
 */
export function setRequireApproval(
  db: SettingsDb,
  enabled: boolean,
  actor?: string,
  opts: { confirm?: boolean } = {},
): Promise<ApprovalResult> {
  return serialized(async () => {
    const state = await current(db);
    if (!enabled && state.requireApproval && state.approved.length === 0 && !opts.confirm) {
      return { ok: false, status: 409, error: "would-follow-app", installationCount: getInstallationRepos().length };
    }
    if (state.requireApproval === enabled) return unchanged(state);
    // Turning approval on can un-manage repos (those the bot followed through
    // the App grant): once it is on, only the approved list is managed. Drop
    // the others from the autonomy list too, so approving one later does not
    // quietly turn its builds back on.
    const autonomyPruned = enabled
      ? await pruneAutonomy(db, (a) => state.approved.some((m) => sameRepo(m, a)), actor)
      : [];
    return afterPrune(autonomyPruned, () => save(db, { ...state, requireApproval: enabled }, actor));
  });
}

export type ResetResult =
  | { ok: true; existed: boolean; autonomyPruned?: string[] }
  | { ok: false; status: 409; error: "would-follow-app"; installationCount: number }
  | { ok: false; status: 500; error: string; autonomyPruned: string[] };

/** Empty list with the flag off: the bot follows the whole App grant. */
const followsApp = (s: RepoApprovalState): boolean => !s.requireApproval && s.approved.length === 0;

/**
 * Delete the stored row, so the YAML `managedRepos` / `requireRepoApproval`
 * apply again ("Reset to config"). Queued with the other writes.
 *
 * When the YAML values follow the App grant and the stored state does not, the
 * reset widens the list to every repo the App can see, so it needs `confirm` —
 * the same no-silent-widening rule as `removeRepos` and `setRequireApproval`.
 *
 * A reset can also un-manage repos (those approved here but not in YAML). Like
 * a removal, it drops them from a STORED autonomy list first, so approving one
 * again later does not quietly turn its builds back on. A YAML-only autonomy
 * list is left alone: writing a row from it would detach Builds from config.
 */
export function resetRepoApproval(
  db: Pick<StateDb, "getSetting" | "setSetting" | "deleteSetting">,
  opts: { confirm?: boolean } = {},
): Promise<ResetResult> {
  return serialized(async () => {
    if (!opts.confirm && followsApp(yamlRepoApprovalState()) && !followsApp(await current(db))) {
      return { ok: false, status: 409, error: "would-follow-app", installationCount: getInstallationRepos().length };
    }
    const yaml = yamlRepoApprovalState();
    const autonomyPruned =
      followsApp(yaml) || !(await db.getSetting<unknown>(AUTONOMY_REPOS_SETTING_KEY))
        ? []
        : await pruneAutonomy(db, (a) => yaml.approved.some((m) => sameRepo(m, a)));
    return afterPrune(autonomyPruned, async () => {
      const { existed } = await resetHarnessSetting(db, REPO_APPROVAL_SETTING_KEY, () => setStoredRepoApproval(null));
      return { ok: true as const, existed };
    });
  });
}

export type AutonomyResult =
  | {
      ok: true;
      repos: string[];
      /** The entry as stored (GitHub's spelling); the caller's input when nothing matched. */
      repo: string;
      changed: boolean;
    }
  | { ok: false; status: 400 | 409; error: string };

/**
 * Turn autonomous builds on or off for one managed repo. `isAutonomousRepo`
 * compares case-insensitively, but the entry is still stored as GitHub spells
 * it (the App grant's spelling when known, else the managed list's), so the
 * board and activity log show the real name. Turning it on also rewrites an entry that differs only in case. A
 * change that changes nothing stores no row, so the deployment stays on its
 * YAML list.
 */
export function setRepoAutonomy(
  db: SettingsDb,
  repo: string,
  enabled: boolean,
  actor?: string,
): Promise<AutonomyResult> {
  return serialized(async () => {
    const repos = await currentAutonomy(db);
    const existing = repos.find((a) => sameRepo(a, repo));
    if (enabled) {
      // The pane shows the Builds toggle only for approved repos. With the App
      // grant followed (approval off, nothing approved) there is no such list,
      // so the server refuses too; `autonomy.repos` in config still works there.
      const approval = await current(db);
      if (!approval.requireApproval && approval.approved.length === 0) {
        return {
          ok: false,
          status: 409,
          error: "builds can be turned on here only for approved repos; approve the repo first, or set autonomy.repos in config",
        };
      }
      const managed = getManagedRepos().find((m) => sameRepo(m, repo));
      if (!managed) return { ok: false, status: 400, error: `not a managed repo: ${repo}` };
      const canonical = getInstallationRepos().find((g) => sameRepo(g, repo)) ?? managed;
      if (repos.includes(canonical)) return { ok: true, repos, repo: canonical, changed: false };
      const next = [...repos.filter((a) => !sameRepo(a, repo)), canonical];
      await saveAutonomy(db, next, actor);
      return { ok: true, repos: next, repo: canonical, changed: true };
    }
    if (!existing) return { ok: true, repos, repo, changed: false };
    const next = repos.filter((a) => !sameRepo(a, repo));
    await saveAutonomy(db, next, actor);
    return { ok: true, repos: next, repo: existing, changed: true };
  });
}

export type AutonomyResetResult =
  | { ok: true; existed: boolean }
  | { ok: false; status: 409; error: "would-enable-builds"; repos: string[] };

/**
 * Delete the stored autonomy row, so the YAML `autonomy.repos` applies again
 * ("Reset to config" for the Builds toggles). Queued with the other writes.
 *
 * When YAML lists repos the stored list has off, the reset turns their builds
 * on, so it needs `confirm`: the same rule as the Builds toggle, which never
 * enables builds without one. The 409 names those repos.
 */
export function resetAutonomyRepos(
  db: Pick<StateDb, "getSetting" | "deleteSetting">,
  opts: { confirm?: boolean } = {},
): Promise<AutonomyResetResult> {
  return serialized(async () => {
    if (!opts.confirm) {
      const row = await db.getSetting<unknown>(AUTONOMY_REPOS_SETTING_KEY);
      if (row) {
        const now = normalizeAutonomyRepos(row.value).repos;
        const enabling = yamlAutonomyRepos().filter((y) => !now.some((r) => sameRepo(r, y)));
        if (enabling.length > 0) return { ok: false, status: 409, error: "would-enable-builds", repos: enabling };
      }
    }
    const { existed } = await resetHarnessSetting(db, AUTONOMY_REPOS_SETTING_KEY, () => setStoredAutonomyRepos(null));
    return { ok: true, existed };
  });
}
