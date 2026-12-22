/**
 * Run-scope facts resolved once at dispatch (`dispatchWorkflow` in
 * `src/server.ts`, via `engine/issue-dispatch.ts`) and frozen into the run's
 * vars: the run's branch and pre-clone, its build-handoff dir (`{{issueDir}}`),
 * and the agent's view of the task (`{{contextSnapshot}}`).
 */
import type { ExecutorConfig } from "../engine/github/profiles.js";
import { wrapUntrusted } from "../engine/screen/untrusted.js";
import { isGithubLogin, isStrictGitRef } from "../engine/screen/prompt-vars.js";
import { noIssueStem } from "../state/build-assets.js";
import { targetKey, type RunTarget } from "./run-target.js";
import { slugify } from "./templates.js";
import { prepopulatesSynthBranch } from "./target-policy.js";

/**
 * Resolve the `{{branch}}` template var (and the matching sandbox
 * `prePopulateBranch`) for a dispatch.
 *
 * The branch a build-style run creates and pushes is `lastlight/N-<title-slug>`,
 * derived from the issue title at dispatch. A recompute from a later event can
 * drift (an approval reply carries an **empty** issue title, which collapses to
 * the `lastlight/N-issue-N` fallback) — fatal for the PR step, whose prompt
 * feeds `{{branch}}` straight into `github_create_pull_request`'s `head`. A
 * durable run never recomputes: the branch is frozen into its vars at dispatch
 * and a resume or replay reads it from there. `stored` (the branch on an
 * existing row, which wins when present) is a leftover of the YAML runner's
 * re-entry path; the durable dispatch passes none.
 */
export function resolveRunBranch(args: {
  stored?: Record<string, unknown>;
  requestPrePopulateBranch?: string;
  /** What the run is keyed on (`run-target.ts`): an issue's branch is `lastlight/N-<slug>`, a Jira ticket's `lastlight/jira-kan-7`. */
  target?: RunTarget;
  issueTitle?: string;
  workflowName: string;
  /**
   * The run id, **always required** (every caller mints or carries one:
   * `freshWorkflowId`, `existingRun.id`, `run.id`). It disambiguates the
   * fallback branch of a run with no target (a Slack-thread build): the fallback
   * suffixes it so two no-issue runs on a repo
   * never collapse to one `lastlight/<workflow>` and land on each other's
   * branch/PR. It is required rather than optional precisely so that collision
   * can't come back through a caller that forgot to pass it — there is no
   * unsuffixed fallback to escape to. Mirrors `workflowScopedTaskId` /
   * `buildAssetIssueKey`, which already take the run id as a required arg so
   * WORKSPACES and build-asset keys stay unique. It is a per-RUN suffix, for
   * a run with no target; a Jira ticket's run keys on the ticket instead, so
   * re-triggers of the same ticket reuse one branch, as issue-numbered runs
   * already do. Ignored when the run has a target (those paths are already
   * unique) and on resume
   * (the stored branch wins, so the name the executor already pushed is
   * preserved).
   */
  workflowId: string;
  /**
   * The workflow's `prepopulate_synth_branch` policy. Omitted ⇒ the YAML
   * definition's key, by name; a durable port passes its definition's
   * `policy.prepopulateSynthBranch` (it has no YAML to look up).
   */
  prepopulateSynthBranch?: boolean;
}): { branch: string; prePopulateBranch: string | undefined } {
  const { stored, requestPrePopulateBranch, target, issueTitle, workflowName, workflowId } = args;

  const storedBranch = typeof stored?.branch === "string" && stored.branch ? stored.branch : undefined;
  const storedPrePopulate =
    typeof stored?.prePopulateBranch === "string" && stored.prePopulateBranch
      ? stored.prePopulateBranch
      : undefined;

  const noIssueBranch = `lastlight/${noIssueStem(workflowName, workflowId)}`;
  const branch = storedBranch
    ?? requestPrePopulateBranch
    ?? (target?.kind === "github"
      ? `lastlight/${target.number}-${slugify(issueTitle || `issue-${target.number}`)}`
      : target
      ? `lastlight/${targetKey(target)}`
      : noIssueBranch);

  // Pre-populate (clone into the sandbox, cwd = repo root) for a workflow that
  // declares `prepopulate_synth_branch: true` even though it synthesizes a
  // not-yet-pushed branch — see that key's doc comment for why (the
  // verify/qa-test harvest fix in particular).
  const prePopulateBranch = storedPrePopulate
    ?? requestPrePopulateBranch
    ?? ((args.prepopulateSynthBranch ?? prepopulatesSynthBranch(workflowName)) ? branch : undefined);

  return { branch, prePopulateBranch };
}

/**
 * The agent-facing path for a run's build-handoff docs (`{{issueDir}}`).
 *
 * Server mode on a **pre-cloned** workflow (cwd = the checkout) whose backend
 * mounts the whole workspace (docker/none/smol) relocates the docs to the
 * workspace ROOT — a sibling of the repo — reached via `../`, so the executor's
 * `git add -A` can never sweep them into the feature commit. gondolin mounts
 * only cwd, so a workspace-root sibling would be invisible/unharvestable in the
 * guest; it keeps the in-repo path and leans on the prompt-level commit gate.
 * Repo mode always keeps the in-repo path (the docs are meant to be committed).
 *
 * The orchestrator's `hostRepoDirFor` must stage/harvest in the same place; it
 * keys off `config.buildAssetsRelocated`, which `durable/services.ts` derives from the
 * `../` prefix this function produces — so the two can't disagree.
 */
export function artifactIssueDir(
  config: Pick<ExecutorConfig, "buildAssets" | "sandbox">,
  issueKey: string,
  preCloned: boolean,
): string {
  const relocate =
    config.buildAssets === "server" &&
    (config.sandbox ?? "gondolin") !== "gondolin" &&
    preCloned;
  return relocate ? `../.lastlight/${issueKey}` : `.lastlight/${issueKey}`;
}

/**
 * The agent's primary view of the task (`{{contextSnapshot}}`): the trigger
 * metadata out-of-band, and every piece of user-provided text wrapped in
 * <<<USER_CONTENT_UNTRUSTED>>> markers so the agent (anchored by
 * agent-context/security.md) treats it as data rather than instructions.
 * `combinedContext` (the issue body + thread, `enrichIssueThread`) wins over
 * the bare body. Empty when the dispatch carried no user content at all.
 *
 * Built here for the YAML run and at dispatch for a durable one, so both
 * engines render the same text.
 */
export function buildContextSnapshot(req: {
  owner: string;
  repo: string;
  /** What the run is keyed on: an issue's snapshot names `owner/repo#N`, a Jira ticket's the ticket (#501). */
  target?: RunTarget;
  issueTitle?: string;
  issueBody?: string;
  commentBody?: string;
  sender: string;
  branch: string;
  combinedContext?: string;
}): string {
  const combinedContext = req.combinedContext || "";
  if (!(combinedContext || req.issueBody || req.commentBody)) return "";
  const repo = `${req.owner}/${req.repo}`;
  const t = req.target;
  const jira = t?.kind === "jira";
  return [
    t?.kind === "jira" ? `Repo: ${repo}\nJira ticket: ${t.key}` : `Repo: ${repo}${t ? `#${t.number}` : ""}`,
    req.issueTitle
      ? `${jira ? "Ticket" : "Issue"} title:\n${wrapUntrusted(req.issueTitle, { source: jira ? "jira-ticket-title" : "github-issue-title" })}`
      : `${jira ? "Ticket" : "Issue"} title: (none)`,
    req.commentBody
      ? `Triggering comment:\n${wrapUntrusted(req.commentBody, { source: jira ? "jira-comment" : "github-comment", author: req.sender })}`
      : "",
    // A GitHub login is the out-of-band identity security.md anchors on; any
    // other sender (a Jira display name, a Slack name) is text its owner chose.
    isGithubLogin(req.sender)
      ? `Requested by: ${req.sender}`
      : `Requested by:\n${wrapUntrusted(req.sender, { source: jira ? "jira-display-name" : "sender-name" })}`,
    // A fork PR's head ref is author-chosen.
    isStrictGitRef(req.branch) ? `Branch: ${req.branch}` : `Branch:\n${wrapUntrusted(req.branch, { source: "branch-name" })}`,
    combinedContext
      ? `Issue body and full thread:\n${wrapUntrusted(combinedContext, { source: "github-issue-thread" })}`
      : req.issueBody
      ? jira
        ? `Ticket and its latest comments:\n${wrapUntrusted(req.issueBody, { source: "jira-ticket" })}`
        : `Issue body:\n${wrapUntrusted(req.issueBody, { source: "github-issue-body" })}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
