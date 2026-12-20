import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { configureWorkflowAssets } from "#src/workflows/loader.js";
import {
  DEFAULT_POLICY,
  gitAccessFor,
  isPerTargetRecreate,
  isPerTargetReuse,
  isPerTargetWorkspace,
  isPrFixShaped,
  prFixShapedWorkflows,
  prepopulatesPrHeadRef,
  prepopulatesSynthBranch,
  workflowTargetPolicy,
  __resetTargetPolicyCacheForTest,
} from "#src/workflows/target-policy.js";
import { validateWorkflowCatalog } from "#src/workflows/catalog-validate.js";
import { builtInDurableWorkflows } from "#src/workflows/durable/registry.js";
import { fixtureWorkflow, installCatalog, resetWorkflowCatalogForTest } from "./support/catalog.js";

/**
 * The five runtime-policy facts of issue #368 — and, first, the CUTOVER GUARD.
 *
 * Six behaviours used to be keyed on a literal workflow name in compiled core
 * code, so a workflow core had never heard of could never register itself into
 * any of them: it silently got a read token (cannot submit a review, cannot
 * push) and no head-ref pinning (reviews the base branch, saying nothing). They
 * are now declared per workflow — the `policy` block of its durable definition
 * — and derived from the workflow catalog.
 *
 * The safety net is the first describe below: the deleted tables, transcribed
 * verbatim, asserted entry-for-entry against what the built-in definitions
 * derive. A wrong policy on any built-in fails here rather than shipping.
 */

// ── The deleted tables, verbatim ─────────────────────────────────────────────
// `gitAccessProfileForWorkflow`'s switch (runner.ts) and the four Sets
// (target-policy.ts), as they stood immediately before the refactor. Do NOT
// "fix" a disagreement by editing these — they are the pre-image.

const LEGACY_GIT_ACCESS: Record<string, string> = {
  build: "repo-write",
  "pr-fix": "repo-write",
  "dependabot-ci-fix": "repo-write",
  "pr-review": "review-write",
  // Lowered to `read` since: every turn of these reads text anyone can
  // write, and the harness posts and labels for them.
  "issue-triage": "read",
  "issue-comment": "read",
  "pr-comment": "read",
  explore: "read",
  answer: "issues-write",
  "security-review": "issues-write",
  verify: "issues-write",
  "qa-test": "issues-write",
  demo: "read",
  // Its assess turn reads upstream release notes; the harness labels and merges.
  "dependabot-pr-merge": "read",
  "security-feedback": "repo-write",
};

const LEGACY_PER_TARGET_REUSE = ["pr-review", "pr-fix", "dependabot-ci-fix", "dependabot-pr-merge"];
const LEGACY_PER_TARGET_RECREATE = ["build"];
const LEGACY_PREPOPULATE_SYNTH = ["build", "verify", "qa-test", "demo"];
const LEGACY_PR_HEADREF_PREPOPULATE = ["pr-review", "demo", "qa-test", "verify"];
const LEGACY_PR_FIX_SHAPED = ["pr-fix", "dependabot-ci-fix"];

describe("the built-in workflows derive exactly what the hardcoded tables said", () => {
  // Against the REAL built-in ports — no fixture — because the claim is about
  // the shipped definitions, not about the derivation machinery.
  beforeEach(() => {
    resetWorkflowCatalogForTest();
    __resetTargetPolicyCacheForTest();
  });

  const builtInNames = (): string[] => builtInDurableWorkflows.map((d) => d.name);

  it("gitAccess matches the deleted switch for every built-in", () => {
    const derived = Object.fromEntries(builtInNames().map((name) => [name, gitAccessFor(name)]));
    const expected = Object.fromEntries(builtInNames().map((name) => [name, LEGACY_GIT_ACCESS[name] ?? "read"]));
    expect(derived).toEqual(expected);
  });

  it("workspace matches the deleted reuse + recreate sets", () => {
    for (const name of builtInNames()) {
      expect([name, isPerTargetReuse(name)]).toEqual([name, LEGACY_PER_TARGET_REUSE.includes(name)]);
      expect([name, isPerTargetRecreate(name)]).toEqual([name, LEGACY_PER_TARGET_RECREATE.includes(name)]);
    }
  });

  it("prepopulateSynthBranch matches the deleted set", () => {
    for (const name of builtInNames()) {
      expect([name, prepopulatesSynthBranch(name)]).toEqual([name, LEGACY_PREPOPULATE_SYNTH.includes(name)]);
    }
  });

  it("prepopulatePrHeadRef matches the deleted set", () => {
    for (const name of builtInNames()) {
      expect([name, prepopulatesPrHeadRef(name)]).toEqual([name, LEGACY_PR_HEADREF_PREPOPULATE.includes(name)]);
    }
  });

  it("prFixShaped matches the deleted set", () => {
    expect([...prFixShapedWorkflows()].sort()).toEqual([...LEGACY_PR_FIX_SHAPED].sort());
  });

  it("reuse and recreate are mutually exclusive — the enum deleted an illegal state", () => {
    for (const name of builtInNames()) {
      expect(isPerTargetReuse(name) && isPerTargetRecreate(name)).toBe(false);
      expect(isPerTargetWorkspace(name)).toBe(isPerTargetReuse(name) || isPerTargetRecreate(name));
    }
  });
});

// ── Derivation ───────────────────────────────────────────────────────────────

describe("workflowTargetPolicy", () => {
  beforeEach(() => {
    __resetTargetPolicyCacheForTest();
  });

  afterEach(() => {
    configureWorkflowAssets();
    resetWorkflowCatalogForTest();
    __resetTargetPolicyCacheForTest();
  });

  it("a workflow core has never heard of gets first-class policy from its definition", () => {
    // The acceptance test of #368. A workflow that ships its own reviewer arm
    // used to be minted a `read` token (so it could not submit its review) and
    // pre-cloned at the BASE branch (so it reviewed the wrong code, silently).
    installCatalog(
      [
        fixtureWorkflow({
          name: "extra-review",
          policy: { prScoped: true, gitAccess: "review-write", workspace: "per-target-reuse", prepopulatePrHeadRef: true },
        }),
      ],
      { builtIns: true },
    );

    expect(gitAccessFor("extra-review")).toBe("review-write");
    expect(isPerTargetReuse("extra-review")).toBe(true);
    expect(prepopulatesPrHeadRef("extra-review")).toBe(true);
  });

  it("a workflow declaring only the required keys gets the default policy", () => {
    installCatalog([fixtureWorkflow({ name: "plain" })]);
    expect(workflowTargetPolicy("plain")).toEqual(DEFAULT_POLICY);
  });

  it("a name the catalog has never heard of gets the default policy", () => {
    // Every in-process handler — `chat`, `approval-response`, `status-report` —
    // reaches these accessors and has no definition at all. The old tables'
    // `default:` arm and `Set.has() === false` gave them exactly this.
    expect(workflowTargetPolicy("approval-response")).toEqual(DEFAULT_POLICY);
    expect(gitAccessFor("chat")).toBe("read");
    expect(isPrFixShaped("status-report")).toBe(false);
  });

  it("a disabled workflow falls back to the default policy", () => {
    configureWorkflowAssets({ disabled: { workflows: ["build"] } });
    expect(workflowTargetPolicy("build")).toEqual(DEFAULT_POLICY);
  });

  it("re-derives when the catalog changes rather than serving a stale memo", () => {
    installCatalog([fixtureWorkflow({ name: "thing" })]);
    expect(gitAccessFor("thing")).toBe("read");

    installCatalog([fixtureWorkflow({ name: "thing", policy: { gitAccess: "repo-write" } })]);
    expect(gitAccessFor("thing")).toBe("repo-write");
  });
});

// ── Boot validation ──────────────────────────────────────────────────────────

describe("validateWorkflowCatalog — runtime-policy invariants", () => {
  afterEach(() => {
    resetWorkflowCatalogForTest();
  });

  it("throws when prFixShaped is declared without prScoped", () => {
    installCatalog([fixtureWorkflow({ name: "my-fix", policy: { prFixShaped: true } })]);
    expect(() => validateWorkflowCatalog()).toThrow(/prFixShaped/);
  });

  it("accepts prFixShaped alongside prScoped", () => {
    installCatalog([fixtureWorkflow({ name: "my-fix", policy: { prScoped: true, prFixShaped: true } })], { builtIns: true });
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });

  it("throws when per-target-recreate has no pre-populate source", () => {
    installCatalog([fixtureWorkflow({ name: "my-build", policy: { workspace: "per-target-recreate" } })]);
    expect(() => validateWorkflowCatalog()).toThrow(/pre-populate source/);
  });

  it("accepts per-target-recreate with a synth-branch pre-populate", () => {
    installCatalog([
      fixtureWorkflow({ name: "my-build", policy: { workspace: "per-target-recreate", prepopulateSynthBranch: true } }),
    ], { builtIns: true });
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });

  it("accepts every built-in", () => {
    expect(() => validateWorkflowCatalog()).not.toThrow();
  });
});
