/**
 * Admission controller for the global concurrency cap (issue #172).
 *
 * Every run is born `queued` (the durable bridge's `enqueue`, #435), and a
 * parked one is re-queued to resume; this controller promotes queued runs to
 * running as slots free, under `maxWorkflows`.
 *
 * Two promotion paths:
 *  1. **Event-driven**: `admitNext()` is called in `dispatchWorkflow`'s
 *     `finally` block so a just-finished run immediately frees its slot.
 *  2. **Periodic sweep**: `setInterval(sweep, sweepIntervalMs)` (default 15 s)
 *     also performs TTL expiry of stale queued runs before admitting.
 *
 * Concurrency safety, two layers: `admitRun` is a CAS (`WHERE status =
 * 'queued'`), so only the first caller wins a given ROW; and `admitNext` is
 * serialized, so two overlapping callers cannot both observe a free slot and
 * both fill it. The CAS alone protects rows, not the CAP — see `admitNext`.
 *
 * An admitted row is handed to the durable engine's branch (`durable.dispatch`:
 * start its engine run, or deliver the wake it is owed). A row with no engine
 * (a record, or a pre-durable run) is never queued and nothing can run it;
 * one admitted anyway is failed here rather than holding a slot.
 *
 * **The enqueue ack is transient (issue #244).** A queued dispatch may post
 * "…is queued, it'll start automatically when a slot frees" and stash where it
 * landed (a GitHub or Jira comment) in `scratch.queuedAck`. Whichever way the run leaves the queue, this
 * controller resolves that comment rather than leaving a stale promise behind:
 * admitted → `retractQueuedAck` deletes it; TTL-expired → `postExpiryAck`
 * rewrites it in place to the drop notice.
 */

import { makeOpSerializer } from "../state/client.js";
import type { StateDb } from "../state/db.js";
import type { WorkflowRun } from "../state/workflow-run-store.js";
import { noticeActions, readStoredNotice, type StoredNotice } from "../notify/stored-notice.js";
import { transportFor, type TransportDeps } from "../notify/transport-for.js";
import { durableRunSubject } from "./durable/notify.js";
import { NO_ENGINE_ERROR } from "./durable/engine-less-runs.js";
import { logger } from "../logging/logger.js";
import { isPrScoped } from "./pr-scope.js";
import { findWorkflow } from "./catalog.js";
import { isPrFixShaped } from "./target-policy.js";
import { SETTINGS_CHANGED, tightenedRunSettings } from "./run-settings.js";
export { nextNotBefore } from "./usage-wait.js";

const log = logger("admission");

/**
 * Absurdly-high runaway-loop backstop for the k8s backend. NOT a tuned
 * concurrency limit — the namespace ResourceQuota is the real authority
 * (spec/09-sandbox.md (Concurrency)). Mirrors the workflow engine's 1000-agent cap: a fuse, not a knob.
 */
export const K8S_SANITY_FUSE = 1000;

/**
 * What admission posts with: the expiry notice and the queued ack's edit or
 * removal. Every message goes out on the resume rules with no feedback anchor.
 */
export type AdmissionTransports = Omit<TransportDeps, "db" | "feedbackEnabled">;

export interface AdmissionDeps {
  db: StateDb;
  transports: AdmissionTransports;
  maxWorkflows: number;
  maxQueueWaitMs: number;
  /** How often the background sweep runs. Defaults to 15 000 ms. */
  sweepIntervalMs?: number;
  /**
   * k8s backpressure mode (spec/09-sandbox.md (Concurrency)): gate on `K8S_SANITY_FUSE` instead of
   * `maxWorkflows`, and promote at most ONE queued run per `admitNext` (each
   * promote is a quota probe; the run re-queues if the ResourceQuota is full).
   */
  backpressureMode?: boolean;
  /**
   * The durable engine's branch (#435): an admitted `engine: 'durable'` row is
   * handed here (start its engine run, or deliver the wake it is owed). Wired
   * together with `registerRunEngine("durable")`.
   */
  durable?: {
    engine: string;
    dispatch(run: WorkflowRun): Promise<void>;
    /** The durable reconciler and gate-timeout sweep, run before each sweep's admit pass. */
    sweep?(): Promise<void>;
  };
  /**
   * Why a queued run's repo settings are now stricter than when it was queued
   * (`run-settings.ts`); empty to admit. Default: `tightenedRunSettings`.
   * Tests replace it.
   */
  settingsCheck?: (run: WorkflowRun) => string[];
}

export interface AdmissionController {
  /** Promote as many queued runs as free slots allow. */
  admitNext(): Promise<void>;
  /** TTL-expire stale queued runs, then call admitNext(). */
  sweep(): Promise<void>;
  /** Start the background sweeper interval. */
  start(): void;
  /** Stop the background sweeper interval. */
  stop(): void;
}

export function createAdmissionController(deps: AdmissionDeps): AdmissionController {
  const { db, transports, maxWorkflows, maxQueueWaitMs } = deps;
  const backpressureMode = deps.backpressureMode ?? false;
  const cap = backpressureMode ? K8S_SANITY_FUSE : maxWorkflows;
  const sweepIntervalMs = deps.sweepIntervalMs ?? 15_000;
  const settingsCheck = deps.settingsCheck ?? tightenedRunSettings;
  let timer: ReturnType<typeof setInterval> | undefined;

  /**
   * Admission runs one loop at a time.
   *
   * The body below re-reads the running count on each iteration, which under
   * the old synchronous driver was enough: nothing could interleave between
   * the count and the CAS. It can now — `admitNext()` is called both by the
   * event path and by the 15s sweep, and both await inside the loop. The
   * per-row CAS still guarantees a queued run is admitted at most once, but it
   * says nothing about the CAP: two loops that both observe `cap - 1` running
   * will both admit, and the concurrency limit is quietly exceeded by the
   * number of overlapping callers.
   *
   * So serialize the whole loop. This is admission's own invariant rather than
   * the database's, hence its own serializer instance and not the connection
   * chain the transacting stores share. A queued caller is not dropped — it
   * runs after the current loop finishes and re-reads the count, which is
   * exactly the behaviour a freed slot needs.
   */
  const serializeAdmit = makeOpSerializer();

  function admitNext(): Promise<void> {
    return serializeAdmit(admitNextLocked);
  }

  async function admitNextLocked(): Promise<void> {
    // Re-read the running count and queued list on each iteration so we don't
    // race against concurrent admits or ongoing resumes changing the count.
    for (;;) {
      if ((await db.runs.countRunning()) >= cap) break;
      const queued = await db.runs.listQueued();
      const next = await nextAdmissible(db, queued);
      if (!next) break;
      // A waiter that queued behind its PR's run in flight is re-checked on
      // the way in: its snapshot is from when it queued.
      if (await skipStaleWaiter(db, next, transports)) continue;
      // Every resume comes through here too (a gate decision or a usage park
      // requeues), so this is the one check of the repo's CURRENT settings.
      if (await cancelIfSettingsTightened(db, next, settingsCheck, transports)) continue;
      const changes = await db.runs.admitRun(next.id);
      if (changes !== 1) {
        // CAS lost — another admitter won this row; re-check from scratch.
        continue;
      }
      // Won the CAS: reload the row (now `running`) and dispatch in the
      // background. Do NOT await — this is a long-running sandbox dispatch.
      const admitted = await db.runs.getRun(next.id);
      if (admitted) {
        // The enqueue ack ("it'll start automatically when a slot frees") has
        // now been honoured, so retract it before the run posts anything of its
        // own (issue #244). Fire-and-forget: a failed retract is cosmetic.
        retractQueuedAck(admitted, transports).catch((err: unknown) => {
          log.warn("Failed to retract queued ack", { runId: admitted.id, err });
        });
        dispatchAdmitted(db, admitted, deps.durable);
      }
      // Backpressure mode: promote ONE probe per invocation. In app-count mode,
      // keep filling up to `cap` (the old behavior).
      if (backpressureMode) break;
    }
  }

  async function sweep(): Promise<void> {
    await expireStaleRuns(db, maxQueueWaitMs, transports);
    if (deps.durable?.sweep) {
      await deps.durable.sweep().catch((err: unknown) => log.error("durable sweep failed", { err }));
    }
    await admitNext();
  }

  function start(): void {
    if (timer !== undefined) return;
    timer = setInterval(() => {
      sweep().catch((err: unknown) => {
        log.error("Sweep failed", { err });
      });
    }, sweepIntervalMs);
  }

  function stop(): void {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  return { admitNext, sweep, start, stop };
}

/**
 * Cancel a queued run whose repo settings became stricter since it was queued
 * ({@link SETTINGS_CHANGED}, the details in the log and on the row's error).
 * No GitHub comment: the queued ack, if one was posted, is retracted, as on
 * admission. Returns whether the run left the queue.
 */
async function cancelIfSettingsTightened(
  db: StateDb,
  run: WorkflowRun,
  check: (run: WorkflowRun) => string[],
  transports: AdmissionTransports,
): Promise<boolean> {
  let reasons: string[];
  try {
    reasons = check(run);
  } catch (err) {
    // Unknowable is not stricter: admit, and say so.
    log.warn("Could not check the run's repo settings; admitting it", { runId: run.id, err });
    return false;
  }
  if (reasons.length === 0) return false;
  const changed = await db.runs.expireQueued(run.id, `${SETTINGS_CHANGED}: ${reasons.join("; ")}`);
  log.warn("Cancelled a queued run: repo settings changed", { runId: run.id, workflow: run.workflowName, repo: run.repo, reasons });
  if (changed === 1) {
    retractQueuedAck(run, transports).catch((err: unknown) => {
      log.warn("Failed to retract queued ack", { runId: run.id, err });
    });
  }
  return true;
}

/** Was this run dispatched PR-scoped? Recorded on its row at dispatch (`context.prScoped`). */
const dispatchedPrScoped = (run: WorkflowRun) => (run.context as { prScoped?: unknown } | undefined)?.prScoped === true;

/**
 * The PR a queued run would hold the run lock on, or null when it is not
 * PR-scoped (`policy.prScoped`, or marked so at dispatch): one PR-scoped run
 * per PR at a time.
 */
function prLockKey(run: WorkflowRun): string | null {
  return (dispatchedPrScoped(run) || isPrScoped(run.workflowName)) && run.triggerId ? run.triggerId : null;
}

/**
 * Does this started run hold its PR's lock? A PR-scoped run does — judged by
 * what it was at DISPATCH (`context.prScoped`) as well as by the current
 * catalog, so a holder whose workflow has since been disabled, removed or
 * re-declared is still seen; and a run of a workflow the catalog no longer
 * knows at all is treated as PR-scoped, conservatively (a row from before the
 * mark, of a workflow nobody can now ask about).
 */
function holdsPrLock(run: WorkflowRun): boolean {
  return dispatchedPrScoped(run) || isPrScoped(run.workflowName) || !findWorkflow(run.workflowName);
}

/** Is a PR-scoped run on this PR running or paused (this build's runs only)? */
async function prHeld(db: StateDb, triggerId: string): Promise<boolean> {
  return (await db.runs.startedForTrigger(triggerId)).some(holdsPrLock);
}

/**
 * The first queued run admission may promote now, in queue order.
 *
 * A run waiting out a usage-limit reset (#497 `notBefore`) stays queued
 * without blocking the runs behind it — unless they are on the same PR.
 *
 * The PR run lock's admission half (#435 Phase 6, slice 2f): a PR-scoped run
 * is admitted only when no PR-scoped run on its PR is running or paused, and
 * only the FIRST queued PR-scoped run on a PR is a candidate (a later one waits
 * its turn behind it, whatever holds the earlier one back). The dispatch gate
 * lets a second workflow's run on a busy PR through to the queue instead of
 * dropping it (`queuedBehind`), and several workflows matching one event are
 * created together; this is what keeps them from ever running at once.
 */
async function nextAdmissible(db: StateDb, queued: readonly WorkflowRun[]): Promise<WorkflowRun | undefined> {
  // ISO strings compare in time order.
  const nowIso = new Date().toISOString();
  const prTurnTaken = new Set<string>();
  for (const run of queued) {
    const pr = prLockKey(run);
    if (pr) {
      if (prTurnTaken.has(pr)) continue;
      prTurnTaken.add(pr);
    }
    if (run.notBefore && run.notBefore > nowIso) continue;
    if (pr && (await prHeld(db, pr))) continue;
    return run;
  }
  return undefined;
}

/** The review workflow: a newer head gets its own review (`pr.synchronize`). */
const REVIEW_WORKFLOW = "pr-review";

/**
 * Head-sensitive work: what it does is about the head it was queued for, and
 * a newer head brings its own run (a push fires `pr.synchronize` → a review,
 * its check suite → a fix). Everything else (an overlay audit on `pr.opened`)
 * still matters after a push, and only the PR closing makes it stale.
 */
const headSensitive = (workflowName: string) => workflowName === REVIEW_WORKFLOW || isPrFixShaped(workflowName);

/**
 * Why a run that queued behind its PR's run in flight (`queuedBehind`, #435
 * Phase 6) must not start now, or null to admit it. It carries its
 * dispatch-time snapshot, and the holder may have taken a long time: the PR
 * may have been closed or merged, or (for head-sensitive work) a human may
 * have pushed. One live PR read; a failed read admits it (fails open, as the
 * dispatch gate's reads do).
 */
export async function staleWaiterReason(
  run: WorkflowRun,
  github: Pick<NonNullable<AdmissionTransports["github"]>, "getPullRequest"> | null | undefined,
): Promise<string | null> {
  const ctx = (run.context ?? {}) as { queuedBehind?: unknown; headSha?: unknown };
  if (!ctx.queuedBehind || !github || !run.owner || !run.repo || !run.issueNumber) return null;
  let pr: { state?: string; merged?: boolean | null; head?: { sha?: string } };
  try {
    pr = await github.getPullRequest(run.owner, run.repo, run.issueNumber);
  } catch (err: unknown) {
    log.warn("Could not re-read a queued waiter's PR; admitting it", { runId: run.id, err });
    return null;
  }
  if (pr.state && pr.state !== "open") return `the PR was ${pr.merged ? "merged" : "closed"} while it waited`;
  const queuedAt = typeof ctx.headSha === "string" ? ctx.headSha : "";
  const now = pr.head?.sha ?? "";
  if (headSensitive(run.workflowName) && queuedAt && now && now !== queuedAt) {
    return `the PR's head moved from ${queuedAt.slice(0, 7)} to ${now.slice(0, 7)} while it waited`;
  }
  return null;
}

/**
 * Finish a stale waiter as skipped (cancelled, with the reason — a queued
 * pr-review's check resolves through the terminal observer) and, when a human
 * asked for it by name (the dispatcher told them it was queued), say it did
 * not run. True when it was skipped.
 */
async function skipStaleWaiter(db: StateDb, run: WorkflowRun, transports: AdmissionTransports): Promise<boolean> {
  const why = await staleWaiterReason(run, transports.github);
  if (!why) return false;
  const reason = `skipped: ${why}`;
  if ((await db.runs.expireQueued(run.id, reason)) !== 1) return true;
  log.info("Skipped a stale queued waiter", { runId: run.id, workflow: run.workflowName, reason });
  const holder = (run.context as { queuedBehind?: { workflow?: unknown } } | undefined)?.queuedBehind?.workflow;
  if ((run.context as { explicitRequest?: unknown } | undefined)?.explicitRequest === true && transports.github) {
    const body =
      `\`${run.workflowName}\` was queued behind \`${typeof holder === "string" ? holder : "another run"}\`, ` +
      `but ${why}, so it did not run.`;
    transports.github.postComment(run.owner!, run.repo!, run.issueNumber!, body).catch((err: unknown) => {
      log.warn("Failed to tell the requester a queued run was skipped", { runId: run.id, err });
    });
  }
  return true;
}

/** Fire-and-forget: hand a newly admitted run to its engine. */
function dispatchAdmitted(db: StateDb, run: WorkflowRun, durable?: AdmissionDeps["durable"]): void {
  if (run.engine == null) {
    // No engine owns it (nothing queues one; this is defensive). Nothing can
    // run it: fail it rather than hold a slot forever.
    log.warn("admitted a row no engine owns; failing it", { runId: run.id, workflow: run.workflowName });
    db.runs.finishRun(run.id, "failed", { error: NO_ENGINE_ERROR }).catch((err: unknown) => {
      log.error("could not fail an engine-less row", { runId: run.id, err });
    });
    return;
  }
  if (durable && run.engine === durable.engine) {
    durable.dispatch(run).catch((err: unknown) => {
      log.error("durable dispatch failed", { runId: run.id, err });
    });
  } else {
    // Unreachable while ownership and dispatch are registered together.
    log.error("admitted a run whose engine has no dispatch; leaving it", { runId: run.id, engine: run.engine });
  }
}

/** Expire queued runs that have waited longer than maxQueueWaitMs. */
async function expireStaleRuns(
  db: StateDb,
  maxQueueWaitMs: number,
  transports: AdmissionTransports,
): Promise<void> {
  const queued = await db.runs.listQueued();
  const now = Date.now();
  for (const run of queued) {
    // A prioritised run is resuming work it already started (a gate decision,
    // a durable capacity park — #435). Dropping it would discard that work, so
    // it waits as long as it takes.
    if ((run.admitPriority ?? 0) > 0) continue;
    // A run waiting for its PR's run in flight (#435 Phase 6, slice 2f) is not
    // waiting for capacity: it runs when that run finishes, however long it
    // takes, so the PR loses nothing. Marked at dispatch (`queuedBehind`), or
    // found blocked now (several workflows created on one event).
    if ((run.context as { queuedBehind?: unknown } | undefined)?.queuedBehind) continue;
    const pr = prLockKey(run);
    if (pr && (await prHeld(db, pr))) continue;
    // The enqueue clock, not the run's start — split in #519 so a requeue no
    // longer rewrites `startedAt`. Falls back to `startedAt` for rows predating
    // `enqueuedAt`, which is exactly the pre-split behaviour. A run that may
    // not be admitted before `notBefore` (#497) starts its wait from there.
    const waitFrom = Math.max(
      Date.parse(run.enqueuedAt ?? run.startedAt),
      run.notBefore ? Date.parse(run.notBefore) || 0 : 0,
    );
    if (now - waitFrom > maxQueueWaitMs) {
      const reason = "dropped from queue after waiting too long";
      const changed = await db.runs.expireQueued(run.id, reason);
      if (changed === 1) {
        postExpiryAck(db, run, reason, transports).catch((err: unknown) => {
          log.warn("Failed to post expiry ack", { runId: run.id, err });
        });
      }
    }
  }
}

/**
 * Where the enqueue ack landed (a GitHub or Jira comment), as dispatch
 * stashes it, so a later transition can retract or rewrite it (issue #244).
 * Absent for Slack-originated runs and for any run whose ack failed to post.
 */
function queuedNotice(run: WorkflowRun): StoredNotice | undefined {
  return readStoredNotice(run.scratch?.queuedAck);
}

/** The queued notice's edit/remove, through the client for the surface it's on. */
function queuedNoticeActions(notice: StoredNotice, run: WorkflowRun, transports: AdmissionTransports) {
  return noticeActions(notice, run, { github: transports.github, jiraClient: transports.jiraClient });
}

/**
 * Best-effort: delete the enqueue ack once the run has actually been admitted.
 *
 * The ack exists only to say "hang tight, this will start" — once it has, the
 * comment is a stale promise, and on a workflow that legitimately no-ops (a
 * re-triage of an already-triaged issue) it would otherwise be the run's ONLY
 * visible trace, reading as "it queued and never came back" (issue #244).
 * Deleting rather than editing keeps the thread clean: whatever the run itself
 * posts becomes the real answer, and the run stays fully visible in the
 * dashboard + `lastlight workflow list` either way.
 *
 * Never throws — a failed retract is cosmetic, and the run is already running.
 */
async function retractQueuedAck(run: WorkflowRun, transports: AdmissionTransports): Promise<void> {
  const notice = queuedNotice(run);
  if (!notice) return;
  await queuedNoticeActions(notice, run, transports)?.remove();
}

/**
 * Best-effort: tell the originating surface that a queued run was dropped.
 * Never throws — the row has already been transitioned, so a failed ack is a UI
 * gap, not a data hazard.
 *
 * **Slack** runs get a thread reply: a Slack run is a human explicitly asking
 * for work, so an "it didn't run" message is useful. Any enqueue ack it left on
 * GitHub is rewritten too, as below.
 *
 * **GitHub** runs get no NEW comment — these are mostly automated dependency-PR
 * / review webhooks, and a fresh "dropped from queue" comment on every TTL
 * expiry floods the PR with noise (the symptom that surfaced this). But when the
 * run posted an enqueue ack, that comment is now actively false, so it is
 * rewritten IN PLACE (issue #244). That adds nothing to the thread — the comment
 * is already there — and GitHub does not notify watchers on edits, so the
 * anti-noise property holds.
 */
async function postExpiryAck(
  db: StateDb,
  run: WorkflowRun,
  reason: string,
  transports: AdmissionTransports,
): Promise<void> {
  const msg = `Workflow \`${run.workflowName}\` was ${reason}.`;

  // A queued notice we left is now false, whatever the trigger: rewrite it in
  // place. (A slack: run queued while Slack was unconfigured left one on
  // GitHub.) A failed edit is logged here so it can't stop the Slack message.
  const notice = queuedNotice(run);
  if (notice) {
    try {
      await queuedNoticeActions(notice, run, transports)?.edit(msg);
    } catch (err: unknown) {
      log.warn("Failed to rewrite the queued notice", { runId: run.id, notice, err });
    }
  }

  // Slack-originated run: also a new message in its stored thread. Keyed on
  // the trigger, so a slack: run whose thread wasn't stored adds nothing, even
  // where its plain messages fell back to a GitHub issue.
  if (run.triggerId.startsWith("slack:")) {
    const poster = transportFor(
      durableRunSubject(run),
      { ...transports, db, feedbackEnabled: false },
      { workflowName: run.workflowName, runId: () => run.id, log },
      "resume",
    ).plain;
    if (poster?.slack) await poster.post(msg);
  }
}
