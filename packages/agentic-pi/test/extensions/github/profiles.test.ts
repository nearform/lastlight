import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { PROFILE_TOOLS, isGitAccessProfile } from "../../../src/extensions/github/profiles.js";

describe("PROFILE_TOOLS", () => {
  test("the four expected profiles exist", () => {
    assert.ok(PROFILE_TOOLS.read);
    assert.ok(PROFILE_TOOLS["issues-write"]);
    assert.ok(PROFILE_TOOLS["review-write"]);
    assert.ok(PROFILE_TOOLS["repo-write"]);
  });

  test("each profile is a strict superset of the more restrictive one", () => {
    const read = new Set(PROFILE_TOOLS.read);
    const issuesWrite = new Set(PROFILE_TOOLS["issues-write"]);
    const reviewWrite = new Set(PROFILE_TOOLS["review-write"]);
    const repoWrite = new Set(PROFILE_TOOLS["repo-write"]);

    for (const t of read) assert.ok(issuesWrite.has(t), `issues-write missing read tool ${t}`);
    for (const t of issuesWrite)
      assert.ok(reviewWrite.has(t), `review-write missing issues-write tool ${t}`);
    for (const t of reviewWrite)
      assert.ok(repoWrite.has(t), `repo-write missing review-write tool ${t}`);
  });

  test("write-only tools appear in the right tier", () => {
    // contents:write tools must live in repo-write, not below.
    const repoOnly = [
      "github_clone_repo",
      "github_create_or_update_file",
      "github_publish",
      "github_create_branch",
      "github_merge_pull_request",
      "github_enable_auto_merge",
    ];
    for (const t of repoOnly) {
      assert.ok(PROFILE_TOOLS["repo-write"].includes(t), `${t} missing from repo-write`);
      assert.ok(!PROFILE_TOOLS["review-write"].includes(t), `${t} leaked into review-write`);
    }

    // pull_requests:write tools must live in review-write+, not below.
    const reviewOnly = ["github_create_pull_request"];
    for (const t of reviewOnly) {
      assert.ok(PROFILE_TOOLS["review-write"].includes(t), `${t} missing from review-write`);
      assert.ok(!PROFILE_TOOLS["issues-write"].includes(t), `${t} leaked into issues-write`);
    }

    // issues:write tools must live in issues-write+, not in read.
    const issuesOnly = [
      "github_create_issue",
      "github_update_issue",
      "github_add_issue_comment",
      "github_add_labels",
      "github_remove_label",
      "github_create_label",
      "github_ensure_labels",
    ];
    for (const t of issuesOnly) {
      assert.ok(PROFILE_TOOLS["issues-write"].includes(t), `${t} missing from issues-write`);
      assert.ok(!PROFILE_TOOLS.read.includes(t), `${t} leaked into read`);
    }
  });

  test("no profile can submit a formal pull request review", () => {
    // Formal reviews (APPROVE / REQUEST_CHANGES) are posted by the harness
    // alone (lastlight's post-review), after its floors and downgrades. No agent
    // profile registers a review-submitting tool, and none is built at all.
    for (const profile of Object.keys(PROFILE_TOOLS) as (keyof typeof PROFILE_TOOLS)[]) {
      for (const t of PROFILE_TOOLS[profile]) {
        assert.ok(!/review/.test(t) || t.startsWith("github_list_"), `${profile} registers ${t}`);
      }
    }
  });

  test("the Actions/CI read tools are in every profile", () => {
    // They ride READ_TOOLS so all four profiles get them: any workflow that can
    // see a PR should be able to see why its CI went red.
    const actionsTools = [
      "github_list_workflow_runs",
      "github_list_workflow_run_jobs",
      "github_get_job_logs",
    ];
    for (const profile of Object.keys(PROFILE_TOOLS) as (keyof typeof PROFILE_TOOLS)[]) {
      for (const t of actionsTools) {
        assert.ok(PROFILE_TOOLS[profile].includes(t), `${profile} missing ${t}`);
      }
    }
  });

  test("expected tool counts per profile", () => {
    assert.equal(PROFILE_TOOLS.read.length, 21);
    assert.equal(PROFILE_TOOLS["issues-write"].length, 28);
    assert.equal(PROFILE_TOOLS["review-write"].length, 29);
    assert.equal(PROFILE_TOOLS["repo-write"].length, 35);
  });
});

describe("isGitAccessProfile", () => {
  test("accepts the four valid names", () => {
    for (const p of ["read", "issues-write", "review-write", "repo-write"]) {
      assert.ok(isGitAccessProfile(p), `expected '${p}' to be a valid profile`);
    }
  });

  test("rejects anything else", () => {
    for (const p of ["", "READ", "admin", "write", "owner"]) {
      assert.ok(!isGitAccessProfile(p), `expected '${p}' to be invalid`);
    }
  });
});
