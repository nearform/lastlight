/**
 * Run-scope facts resolved at dispatch, shared by the durable dispatch
 * (`engine/issue-dispatch.ts`) and the YAML runner: the run's branch and
 * pre-clone, its build-handoff dir (`{{issueDir}}`), and the agent's view of
 * the task (`{{contextSnapshot}}`). Moved out of `simple.ts` (#435).
 */
import type { ExecutorConfig } from "../engine/github/profiles.js";
import { wrapUntrusted } from "../engine/screen/screen.js";
import { noIssueStem } from "../state/build-assets.js";
import { slugify } from "./templates.js";
import { prepopulatesSynthBranch } from "./target-policy.js";

/**
 * Resolve the `{{branch}}` template var (and the matching sandbox
 * `prePopulateBranch`) for a dispatch.
 *
 * The branch a build-style run creates and pushes is `lastlight/N-<title-slug>`,
 * derived from the issue title at **first** dispatch. Every later re-entry of the
 * same run — an approval-gate resume, a retry — comes through `runSimpleWorkflow`
 * again, but the resume event carries an **empty** issue title, so a naive
 * recompute collapses to the `lastlight/N-issue-N` fallback. That drifted name
 * is harmless for phases that `git push origin HEAD` (the persisted workspace is
 * still on the real branch) but fatal for the PR phase, whose prompt feeds
 * `{{branch}}` straight into `github_create_pull_request`'s `head` — GitHub 422s
 * because the fallback ref was never pushed.
 *
 * So when reusing an existing run we pin to the branch stored on the run row at
 * creation, mirroring `resume.ts`'s `stored.branch ?? …` precedence. `stored`
 * is `undefined` for a fresh run (no row yet).
 */
export function resolveRunBranch(args: {
  stored?: Record<string, unknown>;
  requestPrePopulateBranch?: string;
  issueNumber?: number;
  issueTitle?: string;
  workflowName: string;
  /**
   * The run id, **always required** (every caller mints or carries one:
   * `freshWorkflowId`, `existingRun.id`, `run.id`). It disambiguates the
   * NO-issue-number fallback branch (a Slack-thread build, a forthcoming
   * Jira-ticket build): the fallback suffixes it so two no-issue runs on a repo
   * never collapse to one `lastlight/<workflow>` and land on each other's
   * branch/PR. It is required rather than optional precisely so that collision
   * can't come back through a caller that forgot to pass it — there is no
   * unsuffixed fallback to escape to. Mirrors `workflowScopedTaskId` /
   * `buildAssetIssueKey`, which already take the run id as a required arg so
   * WORKSPACES and build-asset keys stay unique. It is a per-RUN suffix: a
   * stand-in until a run carries a stable subject ref (see
   * `docs/plans/jira-connector.md` → "Runs without a GitHub issue number"), at
   * which point the fallback should key on the subject so re-triggers of the
   * same ticket reuse one branch, as issue-numbered runs already do. Ignored
   * when an issue number is present (that path is already unique) and on resume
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
  const { stored, requestPrePopulateBranch, issueNumber, issueTitle, workflowName, workflowId } = args;

  const storedBranch = typeof stored?.branch === "string" && stored.branch ? stored.branch : undefined;
  const storedPrePopulate =
    typeof stored?.prePopulateBranch === "string" && stored.prePopulateBranch
      ? stored.prePopulateBranch
      : undefined;

  const noIssueBranch = `lastlight/${noIssueStem(workflowName, workflowId)}`;
  const branch = storedBranch
    ?? requestPrePopulateBranch
    ?? (issueNumber !== undefined
      ? `lastlight/${issueNumber}-${slugify(issueTitle || `issue-${issueNumber}`)}`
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
 * keys off `config.buildAssetsRelocated`, which simple.ts derives from the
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
  issueNumber?: number;
  issueTitle?: string;
  issueBody?: string;
  commentBody?: string;
  sender: string;
  branch: string;
  combinedContext?: string;
}): string {
  const combinedContext = req.combinedContext || "";
  const issueRef = `${req.owner}/${req.repo}${req.issueNumber ? `#${req.issueNumber}` : ""}`;
  if (!(combinedContext || req.issueBody || req.commentBody)) return "";
  return [
    `Repo: ${issueRef}`,
    `Issue title: ${req.issueTitle || "(none)"}`,
    req.commentBody
      ? `Triggering comment:\n${wrapUntrusted(req.commentBody, { source: "github-comment", author: req.sender })}`
      : "",
    `Requested by: ${req.sender}`,
    `Branch: ${req.branch}`,
    combinedContext
      ? `Issue body and full thread:\n${wrapUntrusted(combinedContext, { source: "github-issue-thread" })}`
      : req.issueBody
      ? `Issue body:\n${wrapUntrusted(req.issueBody, { source: "github-issue-body" })}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
