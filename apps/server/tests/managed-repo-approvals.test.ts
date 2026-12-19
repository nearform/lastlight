import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  approveRepos,
  learnRepoIdPins,
  removeRepos,
  resetAutonomyRepos,
  resetRepoApproval,
  setRepoAutonomy,
  setRequireApproval,
} from "#src/managed-repo-approvals.js";
import { AUTONOMY_REPOS_SETTING_KEY, resetAutonomyReposForTests, yamlAutonomyOverridden } from "#src/autonomy-repos.js";
import {
  getInstallationRepos,
  getManagedRepos,
  getRepoApprovalState,
  setInstallationRepos,
  resetInstallationReposForTests,
  REPO_APPROVAL_SETTING_KEY,
  setInstallationDiscoveryError,
  overriddenYamlApprovalKeys,
  REPO_ID_PINS_SETTING_KEY,
  isManagedRepo,
} from "#src/managed-repos.js";
import {
  defaultAutonomyConfig,
  getAutonomyRepos,
  isAutonomousRepo,
  setRuntimeConfig,
  resetRuntimeConfigForTests,
  type LastLightConfig,
} from "#src/config/config.js";
import type { StateDb } from "#src/state/db.js";
import { makeTestDb } from "./helpers/state-db.js";

function yaml(managedRepos: string[], requireRepoApproval = false): void {
  setRuntimeConfig({ managedRepos, requireRepoApproval } as unknown as LastLightConfig);
}

describe("managed-repo approvals", () => {
  let db: StateDb;

  beforeEach(async () => {
    db = await makeTestDb();
    setInstallationRepos("1", ["a/one", "a/two", "a/three"]);
  });

  afterEach(() => {
    resetRuntimeConfigForTests();
    resetInstallationReposForTests();
  });

  it("approving a repo pins its repository id; removing it drops the pin", async () => {
    setInstallationRepos("1", [{ name: "a/one", id: 101 }, { name: "a/two", id: 102 }]);
    yaml([], true);
    await approveRepos(db, ["a/two"]);
    expect((await db.getSetting(REPO_ID_PINS_SETTING_KEY))?.value).toEqual({ "a/two": 102 });
    await removeRepos(db, ["a/two"], { whenEmpty: "require-approval" });
    expect((await db.getSetting(REPO_ID_PINS_SETTING_KEY))?.value).toEqual({});
  });

  it("learns the pin of an approved or Builds name it has not pinned, then holds it", async () => {
    setInstallationRepos("1", [{ name: "a/one", id: 101 }]);
    yaml(["a/one"], true);
    expect(await learnRepoIdPins(db)).toEqual(["a/one"]);
    expect((await db.getSetting(REPO_ID_PINS_SETTING_KEY))?.value).toEqual({ "a/one": 101 });
    // The name comes back as another repository: the pin holds, the name is not managed.
    setInstallationRepos("1", [{ name: "a/one", id: 999 }]);
    expect(await learnRepoIdPins(db)).toEqual([]);
    expect(isManagedRepo("a/one")).toBe(false);
  });

  it("first approve seeds from YAML then adds", async () => {
    yaml(["a/one"]);
    const res = await approveRepos(db, ["a/two"], "octocat");
    expect(res).toEqual({ ok: true, state: { requireApproval: false, approved: ["a/one", "a/two"] }, changed: true });
    const row = await db.getSetting(REPO_APPROVAL_SETTING_KEY);
    expect(row?.value).toEqual({ requireApproval: false, approved: ["a/one", "a/two"] });
    expect(row?.updatedBy).toBe("octocat");
    expect(getManagedRepos()).toEqual(["a/one", "a/two"]);
  });

  it("approve dedupes case-insensitively and stores the grant's spelling", async () => {
    yaml(["A/One"]);
    const res = await approveRepos(db, ["a/one", "A/TWO"]);
    expect(res.ok && res.state.approved).toEqual(["A/One", "a/two"]);
  });

  it("approve rejects a repo outside the grant", async () => {
    yaml([]);
    const res = await approveRepos(db, ["a/one", "b/nope"]);
    expect(res).toMatchObject({ ok: false, status: 400 });
    expect(!res.ok && res.error).toContain("b/nope");
    expect(await db.getSetting(REPO_APPROVAL_SETTING_KEY)).toBeNull();
  });

  it("approve outside the grant names accounts whose repo list failed to load", async () => {
    yaml([]);
    setInstallationDiscoveryError("9", "other-org");
    const res = await approveRepos(db, ["other-org/x"]);
    expect(res).toMatchObject({ ok: false, status: 400 });
    expect(!res.ok && res.error).toContain("other-org");
    expect(!res.ok && res.error).toContain("failed to load");
  });

  it("approve before discovery is 409", async () => {
    resetInstallationReposForTests();
    yaml([]);
    const res = await approveRepos(db, ["a/one"]);
    expect(res).toMatchObject({ ok: false, status: 409, error: "installation list not loaded yet" });
  });

  it("remove of the last repo with the flag off and no whenEmpty is 409 would-empty", async () => {
    yaml(["a/one"]);
    const res = await removeRepos(db, ["a/one"], {});
    expect(res).toEqual({ ok: false, status: 409, error: "would-empty", installationCount: 3 });
    expect(getManagedRepos()).toEqual(["a/one"]);
  });

  it("remove of two repos that empties the list hits the same guard", async () => {
    yaml(["a/one", "a/two"]);
    const res = await removeRepos(db, ["a/one", "A/TWO"], {});
    expect(res).toMatchObject({ ok: false, status: 409, error: "would-empty" });
  });

  it("remove of one of two needs no whenEmpty", async () => {
    yaml(["a/one", "a/two"]);
    const res = await removeRepos(db, ["a/one"], {});
    expect(res).toEqual({ ok: true, state: { requireApproval: false, approved: ["a/two"] }, changed: true });
  });

  it("whenEmpty follow-app leaves the flag off and the list empty; effective = grant", async () => {
    yaml(["a/one"]);
    const res = await removeRepos(db, ["a/one"], { whenEmpty: "follow-app" });
    expect(res).toEqual({ ok: true, state: { requireApproval: false, approved: [] }, changed: true });
    expect(getManagedRepos()).toEqual(["a/one", "a/two", "a/three"]);
    expect(getRepoApprovalState().stored).toBe(true);
  });

  it("whenEmpty require-approval turns the flag on; effective = []", async () => {
    yaml(["a/one"]);
    const res = await removeRepos(db, ["a/one"], { whenEmpty: "require-approval" });
    expect(res).toEqual({ ok: true, state: { requireApproval: true, approved: [] }, changed: true });
    expect(getManagedRepos()).toEqual([]);
  });

  it("remove with the flag on may empty the list without whenEmpty", async () => {
    yaml(["a/one"], true);
    const res = await removeRepos(db, ["a/one"], {});
    expect(res).toEqual({ ok: true, state: { requireApproval: true, approved: [] }, changed: true });
  });

  it("setRequireApproval to the value already in effect writes nothing", async () => {
    yaml(["a/one"]);
    const res = await setRequireApproval(db, false);
    expect(res).toEqual({ ok: true, state: { requireApproval: false, approved: ["a/one"] }, changed: false });
    expect(await db.getSetting(REPO_APPROVAL_SETTING_KEY)).toBeNull();
    expect(getRepoApprovalState().stored).toBe(false);
  });

  it("setRequireApproval stores the flag and keeps the list", async () => {
    yaml(["a/one"]);
    const res = await setRequireApproval(db, true, "octocat");
    expect(res).toEqual({ ok: true, state: { requireApproval: true, approved: ["a/one"] }, changed: true });
    expect(getRepoApprovalState()).toEqual({ state: { requireApproval: true, approved: ["a/one"] }, stored: true });
  });
});

describe("managed-repo approvals — no silent widening", () => {
  let db: StateDb;

  beforeEach(async () => {
    db = await makeTestDb();
    setInstallationRepos("1", ["a/one", "a/two", "a/three"]);
  });

  afterEach(() => {
    resetRuntimeConfigForTests();
    resetInstallationReposForTests();
  });

  it("turning approval off with nothing approved needs confirm", async () => {
    yaml([], true);
    const res = await setRequireApproval(db, false, "octocat");
    expect(res).toEqual({ ok: false, status: 409, error: "would-follow-app", installationCount: 3 });
    expect(getManagedRepos()).toEqual([]);
    const ok = await setRequireApproval(db, false, "octocat", { confirm: true });
    expect(ok).toEqual({ ok: true, state: { requireApproval: false, approved: [] }, changed: true });
  });

  it("writes start from the stored row, not a stale in-memory copy", async () => {
    yaml(["a/one"]);
    // Another process stored a different state; this process's copy is stale.
    await db.setSetting(REPO_APPROVAL_SETTING_KEY, { requireApproval: true, approved: ["a/two"] });
    const res = await approveRepos(db, ["a/three"]);
    expect(res).toEqual({ ok: true, state: { requireApproval: true, approved: ["a/two", "a/three"] }, changed: true });
  });

  it("concurrent writes do not lose updates", async () => {
    yaml(["a/one", "a/two"]);
    const [a, b] = await Promise.all([approveRepos(db, ["a/three"]), removeRepos(db, ["a/one"], {})]);
    expect(a.ok && b.ok).toBe(true);
    expect(getManagedRepos()).toEqual(["a/two", "a/three"]);
    expect((await db.getSetting(REPO_APPROVAL_SETTING_KEY))?.value).toEqual({
      requireApproval: false,
      approved: ["a/two", "a/three"],
    });
  });

  it("approving only already-approved repos writes no row", async () => {
    yaml(["a/one"]);
    const res = await approveRepos(db, ["A/ONE"]);
    expect(res).toMatchObject({ ok: true, changed: false });
    expect(await db.getSetting(REPO_APPROVAL_SETTING_KEY)).toBeNull();
  });

  it("removing a repo that is not approved writes no row", async () => {
    yaml(["a/one"]);
    const res = await removeRepos(db, ["a/two"], {});
    expect(res).toMatchObject({ ok: true, changed: false, state: { approved: ["a/one"] } });
    expect(await db.getSetting(REPO_APPROVAL_SETTING_KEY)).toBeNull();
  });

  it("reset deletes the row and the YAML applies again", async () => {
    yaml(["a/one"]);
    await approveRepos(db, ["a/two"]);
    expect(getRepoApprovalState().stored).toBe(true);
    expect(await resetRepoApproval(db)).toEqual({ ok: true, existed: true });
    expect(await db.getSetting(REPO_APPROVAL_SETTING_KEY)).toBeNull();
    expect(getRepoApprovalState()).toEqual({ state: { requireApproval: false, approved: ["a/one"] }, stored: false });
    expect(getManagedRepos()).toEqual(["a/one"]);
    expect(await resetRepoApproval(db)).toEqual({ ok: true, existed: false });
  });

  it("reset refuses to widen to the App grant without confirm", async () => {
    yaml([]);
    await approveRepos(db, ["a/one"]);
    expect(await resetRepoApproval(db)).toEqual({
      ok: false,
      status: 409,
      error: "would-follow-app",
      installationCount: getInstallationRepos().length,
    });
    expect(await db.getSetting(REPO_APPROVAL_SETTING_KEY)).not.toBeNull();
    expect(await resetRepoApproval(db, { confirm: true })).toEqual({ ok: true, existed: true });
    expect(await db.getSetting(REPO_APPROVAL_SETTING_KEY)).toBeNull();
  });

  it("reset needs no confirm when the stored state already follows the App grant", async () => {
    yaml([]);
    await setRequireApproval(db, true);
    await setRequireApproval(db, false, undefined, { confirm: true });
    expect(await resetRepoApproval(db)).toEqual({ ok: true, existed: true });
  });

  it("names the YAML keys a stored row overrides, only when YAML set them", async () => {
    yaml([]);
    expect(overriddenYamlApprovalKeys()).toBeNull();
    await approveRepos(db, ["a/one"]);
    expect(overriddenYamlApprovalKeys()).toBeNull(); // empty YAML: nothing is being ignored
    yaml(["a/two"], true);
    expect(overriddenYamlApprovalKeys()).toEqual(["managedRepos", "requireRepoApproval"]);
    await resetRepoApproval(db);
    expect(overriddenYamlApprovalKeys()).toBeNull();
  });
});

describe("managed-repo approvals — autonomy toggle", () => {
  let db: StateDb;

  function config(approved: string[], autonomy: string[]): void {
    setRuntimeConfig({
      managedRepos: approved,
      requireRepoApproval: false,
      autonomy: { ...defaultAutonomyConfig(), repos: autonomy },
    } as unknown as LastLightConfig);
  }

  beforeEach(async () => {
    db = await makeTestDb();
    setInstallationRepos("1", ["a/one", "a/two", "a/three"]);
  });

  afterEach(() => {
    resetAutonomyReposForTests();
    resetRuntimeConfigForTests();
    resetInstallationReposForTests();
  });

  it("enable seeds from YAML and adds", async () => {
    config(["a/one", "a/two"], ["a/one"]);
    const res = await setRepoAutonomy(db, "a/two", true, "octocat");
    expect(res).toEqual({ ok: true, repos: ["a/one", "a/two"], repo: "a/two", changed: true });
    const row = await db.getSetting(AUTONOMY_REPOS_SETTING_KEY);
    expect(row?.value).toEqual({ repos: ["a/one", "a/two"] });
    expect(row?.updatedBy).toBe("octocat");
    expect(isAutonomousRepo("a/two")).toBe(true);
  });

  it("enable stores the approved spelling", async () => {
    config(["a/one"], []);
    const res = await setRepoAutonomy(db, "A/One", true);
    expect(res).toEqual({ ok: true, repos: ["a/one"], repo: "a/one", changed: true });
    expect(isAutonomousRepo("a/one")).toBe(true);
  });

  it("enable of a repo that is not managed is 400 and writes nothing", async () => {
    config(["a/one"], []);
    const res = await setRepoAutonomy(db, "a/three", true);
    expect(res).toEqual({ ok: false, status: 400, error: "not a managed repo: a/three" });
    expect(await db.getSetting(AUTONOMY_REPOS_SETTING_KEY)).toBeNull();
  });

  it("disable removes it; disabling an absent repo writes nothing", async () => {
    config(["a/one", "a/two"], []);
    expect(await setRepoAutonomy(db, "a/two", false)).toEqual({ ok: true, repos: [], repo: "a/two", changed: false });
    expect(await db.getSetting(AUTONOMY_REPOS_SETTING_KEY)).toBeNull();
    await setRepoAutonomy(db, "a/one", true);
    await setRepoAutonomy(db, "a/two", true);
    expect(await setRepoAutonomy(db, "A/Two", false)).toEqual({ ok: true, repos: ["a/one"], repo: "a/two", changed: true });
    expect(isAutonomousRepo("a/two")).toBe(false);
  });

  it("remove drops repo from autonomy", async () => {
    config(["a/one", "a/two"], ["a/one", "a/two"]);
    const res = await removeRepos(db, ["a/two"], {});
    expect(res.ok).toBe(true);
    expect(getAutonomyRepos()).toEqual(["a/one"]);
    expect((await db.getSetting(AUTONOMY_REPOS_SETTING_KEY))?.value).toEqual({ repos: ["a/one"] });
  });

  it("remove drops repo from autonomy even when it empties approved", async () => {
    config(["a/one"], ["a/one"]);
    const res = await removeRepos(db, ["a/one"], { whenEmpty: "follow-app" });
    expect(res.ok).toBe(true);
    expect(getAutonomyRepos()).toEqual([]);
  });

  it("remove of a repo not in autonomy writes no autonomy row", async () => {
    config(["a/one", "a/two"], ["a/one"]);
    await removeRepos(db, ["a/two"], {});
    expect(await db.getSetting(AUTONOMY_REPOS_SETTING_KEY)).toBeNull();
    expect(getAutonomyRepos()).toEqual(["a/one"]);
  });

  it("enable over a case-variant YAML entry rewrites it to the managed spelling", async () => {
    config(["a/one"], ["A/One"]);
    expect(isAutonomousRepo("a/one")).toBe(true); // the gate already matches it, like the dashboard
    const res = await setRepoAutonomy(db, "a/one", true);
    expect(res).toEqual({ ok: true, repos: ["a/one"], repo: "a/one", changed: true });
    expect(isAutonomousRepo("a/one")).toBe(true);
  });

  it("enable stores the App grant's spelling over an approved spelling typed differently", async () => {
    config(["a/One"], []);
    const res = await setRepoAutonomy(db, "a/One", true);
    expect(res).toEqual({ ok: true, repos: ["a/one"], repo: "a/one", changed: true });
    expect(isAutonomousRepo("a/one")).toBe(true);
  });

  it("turning approval on drops autonomy for repos that are no longer managed", async () => {
    config([], ["a/two"]);
    expect(isAutonomousRepo("a/two")).toBe(true);
    const res = await setRequireApproval(db, true);
    expect(res.ok).toBe(true);
    expect(getAutonomyRepos()).toEqual([]);
    await approveRepos(db, ["a/two"]);
    expect(isAutonomousRepo("a/two")).toBe(false);
  });

  it("concurrent toggles do not lose updates", async () => {
    config(["a/one", "a/two"], []);
    await Promise.all([setRepoAutonomy(db, "a/one", true), setRepoAutonomy(db, "a/two", true)]);
    expect((await db.getSetting(AUTONOMY_REPOS_SETTING_KEY))?.value).toEqual({ repos: ["a/one", "a/two"] });
  });

  it("enable is refused while the bot follows the App grant (no approved list)", async () => {
    config([], []);
    const res = await setRepoAutonomy(db, "a/one", true);
    expect(res).toMatchObject({ ok: false, status: 409 });
    expect(await db.getSetting(AUTONOMY_REPOS_SETTING_KEY)).toBeNull();
  });

  it("enabling a repo that is already on reports no change and writes nothing", async () => {
    config(["a/one"], ["a/one"]);
    expect(await setRepoAutonomy(db, "a/one", true)).toMatchObject({ ok: true, changed: false });
    expect(await db.getSetting(AUTONOMY_REPOS_SETTING_KEY)).toBeNull();
  });

  it("remove reports the autonomy entries it dropped", async () => {
    config(["a/one", "a/two"], ["a/one", "a/two"]);
    const res = await removeRepos(db, ["a/two"], {});
    expect(res).toMatchObject({ ok: true, autonomyPruned: ["a/two"] });
  });

  it("drops autonomy BEFORE saving approval, so a failed approval save leaves builds off", async () => {
    config(["a/one", "a/two"], ["a/one", "a/two"]);
    const failing = {
      getSetting: db.getSetting.bind(db),
      setSetting: async (key: string, value: unknown, actor?: string) => {
        if (key === REPO_APPROVAL_SETTING_KEY) throw new Error("db down");
        return db.setSetting(key, value, actor);
      },
    };
    // A 500 that still names the dropped entry, so the route logs the Builds change.
    expect(await removeRepos(failing, ["a/two"], {})).toMatchObject({
      ok: false,
      status: 500,
      autonomyPruned: ["a/two"],
    });
    expect(getManagedRepos()).toEqual(["a/one", "a/two"]); // approval unchanged
    expect(isAutonomousRepo("a/two")).toBe(false); // but builds are off
  });

  it("a failed approval save with nothing pruned still throws", async () => {
    config(["a/one", "a/two"], []);
    const failing = {
      getSetting: db.getSetting.bind(db),
      setSetting: async () => {
        throw new Error("db down");
      },
    };
    await expect(removeRepos(failing, ["a/two"], {})).rejects.toThrow("db down");
  });

  it("an approval reset drops stored Builds entries for repos it un-manages", async () => {
    config(["a/one"], []);
    await approveRepos(db, ["a/two"]);
    await setRepoAutonomy(db, "a/one", true);
    await setRepoAutonomy(db, "a/two", true);
    expect(await resetRepoApproval(db)).toEqual({ ok: true, existed: true, autonomyPruned: ["a/two"] });
    expect(getManagedRepos()).toEqual(["a/one"]);
    expect(getAutonomyRepos()).toEqual(["a/one"]);
    // Approving it again does not quietly turn its builds back on.
    await approveRepos(db, ["a/two"]);
    expect(isAutonomousRepo("a/two")).toBe(false);
  });

  it("an approval reset leaves a YAML-only autonomy list alone", async () => {
    config(["a/one"], ["a/two"]);
    await approveRepos(db, ["a/two"]);
    expect(await resetRepoApproval(db)).toEqual({ ok: true, existed: true });
    expect(await db.getSetting(AUTONOMY_REPOS_SETTING_KEY)).toBeNull();
  });

  it("an approval reset to a YAML config that follows the App grant prunes nothing", async () => {
    config([], []);
    await setRequireApproval(db, true);
    await approveRepos(db, ["a/one"]);
    await setRepoAutonomy(db, "a/one", true);
    expect(await resetRepoApproval(db, { confirm: true })).toEqual({ ok: true, existed: true });
    expect(getAutonomyRepos()).toEqual(["a/one"]);
  });

  it("a failed approval reset after a prune answers 500 naming the dropped entries", async () => {
    config(["a/one"], []);
    await approveRepos(db, ["a/two"]);
    await setRepoAutonomy(db, "a/two", true);
    const failing = {
      getSetting: db.getSetting.bind(db),
      setSetting: db.setSetting.bind(db),
      deleteSetting: async () => {
        throw new Error("db down");
      },
    };
    expect(await resetRepoApproval(failing)).toMatchObject({ ok: false, status: 500, autonomyPruned: ["a/two"] });
    expect(isAutonomousRepo("a/two")).toBe(false);
  });

  it("reset deletes the autonomy row and the YAML autonomy.repos applies again", async () => {
    config(["a/one", "a/two"], ["a/one"]);
    await setRepoAutonomy(db, "a/two", true);
    expect(yamlAutonomyOverridden()).toBe(true);
    expect(await resetAutonomyRepos(db)).toEqual({ ok: true, existed: true });
    expect(await db.getSetting(AUTONOMY_REPOS_SETTING_KEY)).toBeNull();
    expect(getAutonomyRepos()).toEqual(["a/one"]);
    expect(yamlAutonomyOverridden()).toBe(false);
  });

  it("a reset that would turn builds on needs confirm, and names the repos", async () => {
    config(["a/one", "a/two"], ["a/one", "a/two"]);
    await setRepoAutonomy(db, "a/one", false);
    await setRepoAutonomy(db, "a/two", false);
    expect(await resetAutonomyRepos(db)).toEqual({
      ok: false,
      status: 409,
      error: "would-enable-builds",
      repos: ["a/one", "a/two"],
    });
    expect(await db.getSetting(AUTONOMY_REPOS_SETTING_KEY)).not.toBeNull(); // nothing deleted
    expect(isAutonomousRepo("a/one")).toBe(false);
    expect(await resetAutonomyRepos(db, { confirm: true })).toEqual({ ok: true, existed: true });
    expect(isAutonomousRepo("a/one")).toBe(true);
  });

  it("a reset with no stored row, or one already covering YAML in another case, needs no confirm", async () => {
    config(["a/one"], ["a/one"]);
    expect(await resetAutonomyRepos(db)).toEqual({ ok: true, existed: false });
    await db.setSetting(AUTONOMY_REPOS_SETTING_KEY, { repos: ["A/One"] });
    expect(await resetAutonomyRepos(db)).toEqual({ ok: true, existed: true });
  });

  it("an override of an empty YAML autonomy.repos is not reported", async () => {
    config(["a/one"], []);
    await setRepoAutonomy(db, "a/one", true);
    expect(yamlAutonomyOverridden()).toBe(false);
  });
});
