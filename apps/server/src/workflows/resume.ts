import { isOwnedRun, type StateDb, type WorkflowRun } from "../state/db.js";
import type { ExecutorConfig } from "../engine/github/profiles.js";
import type { GitHubClient } from "../engine/github/github.js";
import type { ModelConfig, VariantConfig } from "../config/config.js";
import { runWorkflow, type ApprovalGateConfig, type RunnerCallbacks } from "./runner.js";
import { getWorkflow } from "./loader.js";
import { withRunApproval, workflowScopedTaskId } from "./simple.js";
import { composeRunApproval } from "./run-approval.js";
import { resolveRunBranch } from "./run-setup.js";
import { restoreRepoRunConfig, type RepoConfigRunRecord, type RunRepoConfig } from "./repo-run-config.js";
import { buildAssetIssueKey } from "../state/build-assets.js";
import { type TemplateContext } from "./templates.js";
import { harvestFixMarkers } from "../engine/fix-harvest.js";
import { harvestReviewTriage } from "../engine/review-triage.js";
import {
  ProgressNotifier,
  buildProgressModel,
  runDashboardUrl,
  type NotifierState,
} from "../notify/index.js";
import { runSubject } from "../notify/run-subject.js";
import { transportFor, type SubjectTransports } from "../notify/transport-for.js";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { SlackConnector, SessionManager } from "../connectors/index.js";
import type { JiraClient } from "../engine/jira/client.js";
import { logger } from "../logging/logger.js";
import { logPhaseEnd, logPhaseStart } from "../logging/phase-log.js";
import { adfToMarkdown } from "../engine/jira/adf.js";
import { formatTicketContext, toTicketComments, JIRA_CONTEXT_COMMENTS } from "../engine/jira/ticket-context.js";
import { isNotesDir } from "../engine/claude-code/publish-notes.js";

const log = logger("resume");

export interface ResumeOptions {
  db: StateDb;
  github: GitHubClient | null;
  config: ExecutorConfig;
  models?: ModelConfig;
  variants?: VariantConfig;
  approvalConfig?: ApprovalGateConfig;
  bootstrapLabel?: string;
  /** Delivers a resumed Slack run's messages to its thread (see `notify/transport-for.ts`). */
  slackConnector?: SlackConnector | null;
  /** Records a resumed Slack run's messages into its thread's conversation. */
  sessionManager?: SessionManager;
  /** Delivers a resumed Jira run's messages to its ticket. */
  jiraClient?: JiraClient | null;
  /** Public base URL of the admin dashboard — for the checklist's live-run link. */
  publicUrl?: string;
}

/**
 * Parse `cliftonc/drizby#18` (or `cliftonc/drizby::workflow-name`) into
 * its components. Returns null for Slack/chat-originated trigger ids —
 * those runs resume via the messaging connector, not GitHub refetch.
 */
export function parseTriggerId(triggerId: string): { owner: string; repo: string } | null {
  if (triggerId.startsWith("slack:")) return null;
  const slashIdx = triggerId.indexOf("/");
  if (slashIdx < 0) return null;
  const hashIdx = triggerId.indexOf("#");
  const colonIdx = triggerId.indexOf("::");
  const end = hashIdx >= 0 ? hashIdx : colonIdx >= 0 ? colonIdx : triggerId.length;
  const owner = triggerId.slice(0, slashIdx);
  const repo = triggerId.slice(slashIdx + 1, end);
  if (!owner || !repo) return null;
  return { owner, repo };
}

/**
 * Parse a Slack trigger id of the form `slack:{teamId}:{channel}:{thread}`.
 * Returns null for anything else. Used by the runner bridge to reconstruct
 * channel/thread coordinates when resuming a Slack-initiated explore run.
 */
export function parseSlackTriggerId(
  triggerId: string,
): { teamId: string; channelId: string; threadTs: string } | null {
  if (!triggerId.startsWith("slack:")) return null;
  const parts = triggerId.slice("slack:".length).split(":");
  if (parts.length !== 3) return null;
  const [teamId, channelId, threadTs] = parts;
  if (!teamId || !channelId || !threadTs) return null;
  return { teamId, channelId, threadTs };
}

/**
 * Refetch the issue title/body/labels from GitHub so the resumed workflow
 * has fresh context (the user may have edited the issue while the harness
 * was down). Falls back to placeholder values if the fetch fails or no
 * GitHub client is available.
 */
async function refetchIssue(
  github: GitHubClient | null,
  owner: string,
  repo: string,
  issueNumber: number,
): Promise<{ title: string; body: string; labels: string[] }> {
  const fallback = {
    title: `Issue #${issueNumber}`,
    body: "",
    labels: [] as string[],
  };
  if (!github) return fallback;
  try {
    const issue = await github.getIssue(owner, repo, issueNumber);
    return {
      title: issue.title || fallback.title,
      body: issue.body || "",
      labels: ((issue.labels || []) as Array<string | { name?: string }>).map((l) =>
        typeof l === "string" ? l : l.name ?? "",
      ).filter(Boolean),
    };
  } catch (err) {
    log.warn("Could not refetch issue", { repo: `${owner}/${repo}`, issueNumber, err });
    return fallback;
  }
}

/**
 * A Jira run's ticket, read afresh as the router first read it (#501, 1c): the
 * summary as the title and the ticket text plus its latest comments as the
 * body, as GitHub's `refetchIssue` does for an issue. The triggering comment
 * (the stored `jira.commentId`) stays out: it is the run's `commentBody`. When
 * the ticket can't be read, the body is just the ticket's header and link.
 */
async function refetchJiraTicket(
  client: JiraClient | null | undefined,
  ticket: { site: string; key: string },
  repo: string,
  stored: Record<string, unknown>,
): Promise<{ title: string; body: string; labels: string[] }> {
  const commentId = (stored.jira as { commentId?: unknown } | undefined)?.commentId;
  const url = `https://${ticket.site}/browse/${ticket.key}`;
  const fallback = {
    title: `Jira ticket ${ticket.key}`,
    body: formatTicketContext({ key: ticket.key, url, repo, title: "", description: "", comments: [] }),
    labels: [] as string[],
  };
  if (!client) return fallback;
  try {
    const [issue, recent, me] = await Promise.all([
      client.getIssue(ticket.key),
      client.getRecentComments(ticket.key, JIRA_CONTEXT_COMMENTS + 1),
      client.myself(),
    ]);
    return {
      title: issue.summary,
      body: formatTicketContext({
        key: ticket.key,
        url,
        repo,
        title: issue.summary,
        description: adfToMarkdown(issue.description),
        comments: toTicketComments(recent, {
          botAccountId: me.accountId,
          excludeId: typeof commentId === "string" ? commentId : undefined,
        }),
      }),
      labels: issue.labels,
    };
  } catch (err) {
    log.warn("Could not re-read the Jira ticket", { key: ticket.key, err });
    return fallback;
  }
}

/**
 * Where a picked-back-up run's output goes (a restart or approval resume, or
 * the admission queue): `transportFor` on its resume rules, from the run row
 * and the channel/thread its first dispatch stored. `where` overrides the
 * row's owner/repo (resume derives them from the trigger id).
 */
export function resumeTransports(
  run: WorkflowRun,
  opts: ResumeOptions,
  log: LoggerPort,
  where: { owner?: string; repo?: string } = {},
): SubjectTransports {
  const stored = (run.context || {}) as Record<string, unknown>;
  return transportFor(
    runSubject({
      owner: where.owner ?? run.owner,
      repo: where.repo ?? run.repo,
      issueNumber: run.issueNumber,
      triggerId: run.triggerId,
      channelId: stored.channelId,
      threadId: stored.threadId,
      jira: stored.jira,
    }),
    {
      github: opts.github,
      slackConnector: opts.slackConnector ?? null,
      db: opts.db,
      sessionManager: opts.sessionManager,
      jiraClient: opts.jiraClient ?? null,
      feedbackEnabled: false,
    },
    { workflowName: run.workflowName, runId: () => run.id, log },
    "resume",
  );
}

/** A JSON-decoded `Record<string, string>` off a run row, or undefined. */
function storedStringMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value)) if (typeof v === "string") out[key] = v;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The persisted repo-config record, if the row has a well-formed one. */
function storedRepoConfigRecord(stored: Record<string, unknown>): RepoConfigRunRecord | undefined {
  const record = stored.repoConfig as RepoConfigRunRecord | undefined;
  if (!record || typeof record !== "object") return undefined;
  if (typeof record.repo !== "string" || typeof record.treeSha !== "string") return undefined;
  return { ...record, assets: record.assets ?? [], warnings: record.warnings ?? [] };
}

/** The effective config a resumed run continues under. */
interface ResumedRunConfig {
  models?: ModelConfig;
  variants?: VariantConfig;
  approval?: ApprovalGateConfig;
  repoConfig?: RunRepoConfig;
}

/**
 * The effective (base ⊕ repo) config for a run being CONTINUED (issue #180).
 *
 * A resume is not a new dispatch: `resumeSimpleRun` re-enters a run that has
 * already executed phases, and those phases used the models, variants, gates and
 * assets resolved at its FIRST dispatch. So we reuse what that dispatch
 * persisted — `context.models` / `context.variants` (already the effective maps)
 * and `context.repoConfig` (the repo layer, pinned by tree sha) — instead of
 * re-resolving from the repo's default branch. Re-resolving would let an edit
 * made while the run was paused, queued or dead retarget it mid-flight, so half
 * a build ran on one model and half on another; it would also mean a network
 * round-trip on every boot-recovery sweep.
 *
 * The one thing that genuinely can't be pinned is the unpacked ASSET root (a
 * cache path — see `restoreRepoRunConfig`): when the tree the run used is gone,
 * the layer degrades to the operator's assets with a warning recorded on the
 * run, never a crash and never a silent swap to whatever the repo says today.
 *
 * Falls back to the operator's boot maps for rows written before any of this was
 * persisted, which is byte-identical to the pre-issue-#180 resume path.
 */
async function resumedRunConfig(run: WorkflowRun, opts: ResumeOptions): Promise<ResumedRunConfig> {
  const resumed = await resumedRunConfigWithoutStageGates(run, opts);
  // An autonomous dispatch layers its stage's gates (`_autonomyGates`, stored
  // on the run context) and the repo's `autonomy.gates` (restored with the repo
  // layer) over the base ⊕ repo map, exactly as `simple.ts` composed it at
  // dispatch — `true` and `false` alike. Neither the operator's map nor the
  // restored `approval` carries them, so re-compose here, or a resumed
  // autonomous build (approval resume, admission, retry, boot recovery) would
  // stop at gates its dispatch lifted, or run through ones it raised.
  const approval = composeRunApproval(
    resumed.approval,
    run.context as Record<string, unknown> | undefined,
    resumed.repoConfig?.autonomyGates,
  );
  if (approval === resumed.approval) return resumed;
  return { ...resumed, approval };
}

async function resumedRunConfigWithoutStageGates(run: WorkflowRun, opts: ResumeOptions): Promise<ResumedRunConfig> {
  const stored = (run.context || {}) as Record<string, unknown>;
  const models = (storedStringMap(stored.models) as ModelConfig | undefined) ?? opts.models;
  const variants = (storedStringMap(stored.variants) as VariantConfig | undefined) ?? opts.variants;
  const base: ResumedRunConfig = { models, variants, approval: opts.approvalConfig };

  const record = storedRepoConfigRecord(stored);
  if (!record) return base;

  try {
    const { repoConfig, warning } = await restoreRepoRunConfig(record, {
      models,
      variants,
      approval: opts.approvalConfig,
    });
    if (warning) {
      // Recorded on the run so "why did this resumed run ignore the repo's
      // prompt?" is answerable from the row alone. `mergeScratch` replaces the
      // whole `repoConfig` node, but the two writers can't collide: this one
      // only fires when the asset layer was DROPPED, and the runner's
      // `assetWarnings` only when it was applied.
      try {
        await opts.db.runs.mergeScratch(run.id, { repoConfig: { restoreWarnings: [warning] } });
      } catch (err: unknown) {
        log.warn("Could not record the repo-config restore warning", { runId: run.id, err });
      }
    }
    return {
      models: repoConfig.models,
      variants: repoConfig.variants,
      approval: repoConfig.approval,
      repoConfig,
    };
  } catch (err: unknown) {
    // The repo-config failure rule: warn, drop the layer, run anyway.
    log.warn("Could not restore the repo config", { repo: record.repo, runId: run.id, err });
    return base;
  }
}

/**
 * Keys of the stored `run.context` that are the run ROW's bookkeeping, or that
 * resume re-derives itself — everything else is the dispatch's template
 * context (`request.extra`) and is restored onto the resumed run.
 *
 * `repo` above all: the dispatch context carries the FULL `owner/repo`, while
 * the template context's `repo` is the bare name that `workflowScopedTaskId`
 * and every path build from.
 */
const RESUME_OWNED_KEYS = new Set([
  "kind",
  "owner",
  "repo",
  "issueNumber",
  "branch",
  "taskId",
  "issueDir",
  "prePopulateBranch",
  "models",
  "variants",
  "repoConfig",
  "error",
  "sender",
  "triggerIdOverride",
]);

/**
 * The dispatch's own template context, as persisted on the run row.
 *
 * A fresh dispatch renders `{ …base fields, ...request.extra }` and persists
 * the same `extra` on the row (`runSimpleWorkflow` → `createRun`). Resume used
 * to rebuild ONLY the base fields, so everything the dispatch had rendered —
 * the PR snapshot (`headSha`, `prTitle`, `ciSection`, …), `analysisEnabled`,
 * `triageEnabled`, a comment's `commentBody` — was gone on every resumed run.
 * That is not just boot recovery: an ADMISSION promotion (a run created
 * `queued` at the concurrency cap) and the dashboard's Retry both come through
 * here. A pr-review whose `analysisEnabled` vanished skips all seven analysis
 * phases (`skip_if: analysisEnabled != true`) and silently posts the light
 * single-pass review instead — nearform/lastlight#424, queued at the cap and
 * admitted 20 s later.
 */
export function restoredDispatchContext(stored: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(stored).filter(([k]) => !RESUME_OWNED_KEYS.has(k)));
}

/**
 * Resume a workflow run by calling runWorkflow directly with the existing
 * workflowId. We bypass runSimpleWorkflow because that wrapper always creates a
 * fresh workflow_runs row — we want to keep the existing one and let the
 * runner's per-phase dedup (`shouldRunPhase`) handle "what's already done".
 *
 * Two callers, same machinery:
 *  - `resumeOrphanedWorkflows` — boot recovery of `running` runs after a crash.
 *  - the admin/CLI **retry** path (`config.retryWorkflow` in `src/server.ts`) —
 *    a user retrying a `failed` run. The failed phase's ledger row is
 *    `success=0`, so it re-runs while already-succeeded phases skip; context is
 *    reconstructed here from the stored `run.context` + `run.scratch`, which is
 *    why retry works for Slack-thread-scoped runs the lossy `resumeWorkflow`
 *    (owner/repo/issueNumber) path can't handle.
 *
 * The caller MUST have already flipped the row to `running` (`setRunning` /
 * `restartRun`) — this function does not change the pre-run status, only the
 * terminal `finishRun` at the end.
 */
export async function resumeSimpleRun(run: WorkflowRun, opts: ResumeOptions): Promise<void> {
  // Last line of defence for every resume path (boot recovery, admission,
  // retry): a run another engine owns is never re-run here — see
  // KNOWN_RUN_ENGINES. The store's lifecycle predicates already keep such a
  // row out of those paths; this catches a caller holding a stale row.
  // Owned is not enough: a durable row (#435) is owned once its engine is
  // registered, and its recovery is the durable bridge's (admission dispatch
  // + its reconciler), never a YAML re-run.
  if (!isOwnedRun(run) || run.engine != null) {
    log.warn("Skipping — run is not a YAML-engine run", {
      runId: run.id,
      workflowName: run.workflowName,
      engine: run.engine,
    });
    return;
  }
  const stored = (run.context || {}) as Record<string, unknown>;

  // Derive owner/repo: GitHub trigger ids encode it as owner/repo#N;
  // Slack-originated runs fall back to the row's own (owner, BARE repo) pair,
  // then to context.owner for a row whose owner column was never captured.
  // Both halves are bare here — `repo` feeds Octokit AND `workflowScopedTaskId`
  // below, which builds a filesystem path out of it.
  const parsed = parseTriggerId(run.triggerId);
  const owner = parsed?.owner ?? run.owner ?? (stored.owner as string | undefined) ?? "";
  const repo = parsed?.repo ?? run.repo ?? "";
  const issueNumber = run.issueNumber;
  const isSlack = run.triggerId.startsWith("slack:");

  if (!owner && !repo && !isSlack) {
    log.warn("Skipping — cannot derive owner/repo from triggerId", { runId: run.id, triggerId: run.triggerId });
    return;
  }

  let definition;
  try {
    definition = getWorkflow(run.workflowName);
  } catch (err) {
    log.warn("Skipping — workflow definition not found", { runId: run.id, workflowName: run.workflowName, err });
    await opts.db.runs.finishRun(run.id, "failed", { error: `harness restarted; workflow definition not found` });
    return;
  }

  // A Jira run's subject is its ticket, named by the trigger id.
  const jiraTicket = runSubject({
    triggerId: run.triggerId,
    issueNumber: undefined,
    channelId: undefined,
    threadId: undefined,
    jira: undefined,
  }).jira;
  const issue = jiraTicket
    ? await refetchJiraTicket(opts.jiraClient, jiraTicket, `${owner}/${repo}`, stored)
    : issueNumber && owner && repo
    ? await refetchIssue(opts.github, owner, repo, issueNumber)
    : { title: "", body: "", labels: [] as string[] };

  // What this run has been executing under all along — its own effective models,
  // variants, gates and repo asset layer, not whatever the operator/repo config
  // says right now. See `resumedRunConfig`.
  const effective = await resumedRunConfig(run, opts);

  // Reconstruct the template context using the bits we stored on creation +
  // refreshed issue data. taskId/branch/issueDir were saved on the original
  // row, fall back to deterministic defaults if the row is older.
  // All three fall through the SAME run-naming derivations the fresh dispatch
  // uses, so a run whose row stored none (older rows) reconstructs the exact
  // name the executor would have pushed — not a drifted copy. For the no-issue
  // case that means the run-id suffix (`workflowScopedTaskId` /
  // `resolveRunBranch` / `buildAssetIssueKey` all share `shortRunId`); resume's
  // own inline fallbacks used to omit it on the branch and issueDir and so
  // pointed a legacy resume at `lastlight/<workflow>` while the run lived on
  // `lastlight/<workflow>-<runId8>`. `resolveRunBranch` pins `stored.branch`
  // when present, so the name already on the remote still wins.
  const taskId = (stored.taskId as string | undefined) ??
    workflowScopedTaskId(repo, issueNumber, run.workflowName, run.id);
  const { branch } = resolveRunBranch({
    stored,
    issueNumber,
    issueTitle: issue.title,
    workflowName: run.workflowName,
    workflowId: run.id,
  });
  const issueDir = (stored.issueDir as string | undefined)
    ?? `.lastlight/${buildAssetIssueKey(run.workflowName, issueNumber, run.id)}`;

  const ctx: TemplateContext = {
    // FIRST, so every field below — the ones resume owns — wins over it. See
    // `restoredDispatchContext`: without this a resumed run loses the PR
    // snapshot and `analysisEnabled`, and a pr-review degrades to light.
    ...restoredDispatchContext(stored),
    owner,
    repo,
    issueNumber: issueNumber ?? 0,
    issueTitle: issue.title,
    issueBody: issue.body,
    issueLabels: issue.labels,
    commentBody: typeof stored.commentBody === "string" ? stored.commentBody : "",
    sender: "system:resume",
    branch,
    taskId,
    issueDir,
    // Mirror the fresh-dispatch context so a resumed server-mode run keeps
    // externalizing (and linking docs to the dashboard) instead of silently
    // reverting to committing them on the branch.
    externalizeArtifacts: opts.config.buildAssets === "server",
    // The agent publishes its own notes unless they are externalized; a
    // claude-code phase also skips it (runner `promptContextFor`).
    skipAgentPublish: opts.config.buildAssets === "server",
    publicUrl: opts.publicUrl,
    bootstrapLabel: opts.bootstrapLabel || "lastlight:bootstrap",
    contextSnapshot: "",
    // Preserve the original prePopulateBranch so a resumed run still
    // gets its workspace pre-cloned (matters for pr-fix re-entry after
    // an approval gate, where the branch was resolved at first dispatch).
    prePopulateBranch: typeof stored.prePopulateBranch === "string"
      ? stored.prePopulateBranch
      : undefined,
    // EFFECTIVE maps — the repo layer this run started under is already folded
    // in, so `{{models.<phase>}}` renders exactly what the first dispatch did.
    models: effective.models as unknown as Record<string, unknown>,
    // A Slack or Jira run is keyed on its thread or ticket, not owner/repo#N.
    triggerIdOverride: isSlack || jiraTicket ? run.triggerId : undefined,
  };

  log.info("Re-dispatching", {
    workflowName: run.workflowName,
    triggerId: run.triggerId,
    currentPhase: run.currentPhase,
  });

  // Where this resumed run's output goes: the same resolver as a fresh
  // dispatch, on its resume rules (see `notify/transport-for.ts`) — a Slack
  // run's thread (from the channel/thread the original dispatch stored), else
  // the GitHub issue.
  const transports = resumeTransports(run, opts, log, { owner, repo });

  let callbacks: RunnerCallbacks = {
    postComment: transports.plain?.post,
    onPhaseStart: async (phase) => logPhaseStart(log, run.workflowName, phase),
    onPhaseEnd: async (phase, result) => {
      logPhaseEnd(log, run.workflowName, phase, result);
      // The marker harvest has to be wired on the RESUME paths too, not only on
      // the fresh dispatch. A fix run that paused for an approval gate or was
      // picked back up after a harness restart completes its `diagnose`/`fix`
      // phases HERE — harvesting only on dispatch would lose every marker on
      // exactly the runs whose attempt counter matters most.
      await harvestFixMarkers(opts.db, run.id, run.workflowName, phase, result.output);
      await harvestReviewTriage(opts.db, run.id, phase, result.output);
    },
  };

  // Re-attach the in-place checklist so a run that was mid-flight when the
  // harness died keeps editing its original status comment instead of posting
  // a fresh one. The stored comment id lives in scratch.notifier; completed
  // phases are re-seeded from phase_history. (On resume only a GitHub checklist
  // re-attaches — see the resume rules in `transport-for.ts`.)
  if (definition.status_checklist) {
    try {
      const saved = ((run.scratch?.notifier) ?? {}) as NotifierState;
      const list = transports.checklist(run.id, saved);
      if (list.length > 0) {
        const notifier = new ProgressNotifier(list);
        const completed = new Set(run.phaseHistory.map((h) => h.phase));
        await notifier.start(
          buildProgressModel(definition, {
            workflowName: run.workflowName,
            number: issueNumber,
            issueTitle: issue.title,
            owner,
            repo,
            branch,
            completed,
            runUrl: runDashboardUrl(opts.publicUrl, run.id, run.workflowName),
          }),
        );
        callbacks = { ...callbacks, reporter: notifier };
      }
    } catch (err: unknown) {
      log.warn("Notifier setup failed", { err });
    }
  }

  // Server mode: tag the config with this run's artifact identity so the
  // executor's stage-in/harvest seam targets the same store path the original
  // dispatch used. issueKey strips the artifact prefix off the stored issueDir
  // — which may be relocated (`../.lastlight/<key>`, docs at the workspace
  // root) or in-repo (`.lastlight/<key>`); `buildAssetsRelocated` reads that
  // decision back so the resumed run stages/harvests in the same place.
  const runConfig = opts.config.buildAssets === "server"
    ? {
        ...opts.config,
        buildAssetsKey: { owner, repo, issueKey: issueDir.replace(/^(\.\.\/)?\.lastlight\//, "") },
        buildAssetsRelocated: issueDir.startsWith("../"),
      }
    : isNotesDir(issueDir)
      ? { ...opts.config, notesDir: issueDir }
      : opts.config;

  try {
    const result = await runWorkflow(
      definition,
      ctx,
      runConfig,
      callbacks,
      opts.db,
      effective.models,
      effective.approval,
      run.id,           // <-- key bit: reuse the existing workflow run id
      effective.variants,
      // 10th arg: the repo layer, restored from the run row rather than
      // re-resolved, so a resumed run keeps the prompts/skills/agent-context
      // (and the models above) it started with. Carrying the COMPOSED approval
      // map, as `simple.ts` hands it over (see `withRunApproval`).
      withRunApproval(effective.repoConfig, effective.approval),
    );

    // `paused` FIRST: a run that stopped at an approval gate reports
    // `success: true, paused: true` (the scheduler's contract), so testing
    // `success` alone would stamp a run still waiting on a human as
    // `succeeded` — and the terminal observer would then advance its stage
    // label past the gate. Same order as the fresh-dispatch twin in simple.ts.
    if (result.paused) {
      log.info("Paused", { workflowName: run.workflowName, runId: run.id });
    } else if (result.success) {
      await opts.db.runs.finishRun(run.id, "succeeded");
    } else if (result.backpressure) {
      // Same backpressure requeue as the fresh-dispatch path: a promoted run
      // that re-hits the quota goes back to `queued` for the next admission tick.
      await opts.db.runs.requeueRunning(run.id, result.notBefore ? { notBefore: result.notBefore } : {});
      log.info(result.notBefore ? "Requeued — waiting for the usage limit to reset" : "Requeued — cluster at capacity", {
        workflowName: run.workflowName,
        runId: run.id,
        ...(result.notBefore ? { notBefore: result.notBefore } : {}),
      });
    } else {
      await opts.db.runs.finishRun(run.id, "failed", {
        error: result.phases.find((p) => !p.success)?.error || "workflow failed during resume",
      });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error("Resume threw", { workflowName: run.workflowName, runId: run.id, err });
    await opts.db.runs.finishRun(run.id, "failed", { error: `resume threw: ${msg}` });
  }
}

/**
 * Boot-time sweep: find every workflow run that was 'running' when the
 * harness last shut down, mark its in-flight execution rows as stale (the
 * Docker containers were already killed by cleanupOrphanedSandboxes), then
 * re-dispatch each run so the runner can pick up where it left off.
 *
 * 'queued' runs are re-stamped with a fresh enqueue clock (not dispatched) so
 * the AdmissionController promotes them as slots free, instead of the TTL sweep
 * instantly reaping their stale `started_at` to a non-retryable 'cancelled'.
 *
 * 'paused' runs are intentionally left alone — they're waiting for human
 * approval and the dashboard / GitHub comment flow will resume them.
 */
/**
 * Boot-time repair: a run that reads `succeeded` while it still sits on the
 * `waiting_approval` marker with a PENDING approval was stopped at a gate, not
 * finished — `resumeSimpleRun` used to stamp gate stops as successes. Put it
 * back to `paused` so answering the approval resumes it. Idempotent: a repaired
 * row no longer matches, and a run whose approval was answered is left alone.
 *
 * The stage label the wrong finish advanced is NOT moved back — a human may
 * already have acted on the board; the card still shows "Waiting on you".
 */
async function restoreGateStrandedRuns(db: StateDb): Promise<void> {
  try {
    let restored = 0;
    for (const approval of await db.approvals.listPending()) {
      const run = await db.runs.getRun(approval.workflowRunId);
      if (run?.status !== "succeeded" || run.currentPhase !== "waiting_approval" || run.engine != null) continue;
      const changed = await db.runs.restorePaused(run.id);
      if (changed > 0) {
        restored += changed;
        log.warn("Restored a gate-stranded run to paused", {
          workflowName: run.workflowName,
          runId: run.id,
          gate: approval.gate,
        });
      }
    }
    if (restored > 0) log.info("Restored gate-stranded run(s)", { restored });
  } catch (err: unknown) {
    log.error("Gate-stranded run repair failed", { err });
  }
}

/**
 * Maximum number of times a single workflow run can be resumed after a
 * harness restart. Past this we mark the run failed and stop re-dispatching
 * it, on the theory that a run that crashes the host three times in a row
 * (agent OOM, infinite loop, etc.) needs a human, not another attempt.
 */
const MAX_RESTART_RESUMES = 3;

export async function resumeOrphanedWorkflows(opts: ResumeOptions): Promise<void> {
  await restoreGateStrandedRuns(opts.db);

  // `listActive` is a display read and returns every engine's rows; recovery
  // only ever touches runs this build owns (KNOWN_RUN_ENGINES). A newer
  // engine's runs are left exactly as they are, for that engine to reclaim.
  const all = await opts.db.runs.listActive();
  const active = all.filter(isOwnedRun);
  if (active.length < all.length) {
    log.warn("Leaving run(s) owned by another workflow engine untouched", {
      count: all.length - active.length,
      engines: [...new Set(all.filter((r) => !isOwnedRun(r)).map((r) => r.engine))],
    });
  }

  // Queued orphans: a run that was still `queued` (waiting on the concurrency
  // cap) when the harness died carries a stale `started_at`, so the admission
  // TTL sweep would immediately expire it to the non-retryable `cancelled`
  // state on the next tick. Re-stamp its enqueue clock so the AdmissionController
  // admits it normally as slots free — the work survives a server death instead
  // of being silently dropped. No dispatch here; admission owns promotion.
  const queued = active.filter((r) => r.status === "queued");
  if (queued.length > 0) {
    let requeued = 0;
    for (const run of queued) {
      requeued += await opts.db.runs.requeue(run.id);
    }
    log.info("Refreshed queue clock for queued orphan(s) — admission will promote them", { requeued });
  }

  // A running durable row (#435) is not an orphan to re-run: its engine run
  // is re-claimed by the engine's worker once the lease lapses, and the
  // durable bridge's reconciler (admission's sweep) heals the row — a missing
  // engine run, an undelivered wake, a finish nobody recorded. Its queued
  // rows took the clock refresh above like any other.
  const durableRunning = active.filter((r) => r.status === "running" && r.engine != null);
  if (durableRunning.length > 0) {
    log.info("Leaving running durable run(s) to the durable reconciler", { count: durableRunning.length });
  }
  const orphans = active.filter((r) => r.status === "running" && r.engine == null);

  if (orphans.length === 0) {
    log.info("No orphaned running workflow runs to recover");
    return;
  }

  log.info("Found orphaned running workflow run(s) — recovering", { count: orphans.length });

  for (const run of orphans) {
    // Clear any "still running" execution rows so dedup works on resume.
    const cleared = await opts.db.executions.markAllStaleForTrigger(
      run.triggerId,
      "stale: harness restarted",
    );
    if (cleared > 0) {
      log.info("Cleared stale execution(s)", { triggerId: run.triggerId, cleared });
    }

    // Circuit breaker: bump the per-run restart counter, and if we've now
    // resumed it more than MAX_RESTART_RESUMES times, mark it failed and
    // move on. This is what stops an OOM-on-restart loop from churning
    // forever.
    const attempts = await opts.db.runs.incrementRestartCount(run.id);
    if (attempts > MAX_RESTART_RESUMES) {
      const msg = `harness restarted ${attempts - 1}x while this run was active — giving up after ${MAX_RESTART_RESUMES} resume attempts`;
      log.warn(msg, { workflowName: run.workflowName, runId: run.id });
      await opts.db.runs.finishRun(run.id, "failed", { error: msg });
      continue;
    }

    // Dispatch in the background — we don't want one slow resume to block
    // the others (or the rest of the boot sequence).
    resumeSimpleRun(run, opts).catch((err) =>
      log.error("Crashed during resume", { workflowName: run.workflowName, runId: run.id, err }),
    );
  }
}
