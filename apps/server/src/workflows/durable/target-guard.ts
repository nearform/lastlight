/**
 * Stop a PR-scoped durable run whose pull request closed while it waited.
 *
 * A run can sit for hours between turns: parked on a usage limit, waiting at a
 * gate, or recovered after a restart. If its PR was merged or closed in the
 * meantime, the next turn would act on a target that is gone: a fix run
 * recreated a merged PR's deleted head branch and pushed to it. So before each
 * agent turn (first execution only: a replayed step never calls the port) the
 * guard reads the PR, and a closed one cancels the run with a note to the
 * requester.
 *
 * PR-scoped definitions only (`policy.prScoped`): an issue's work (a build, a
 * triage) can rightly outlive the issue. A PR whose state cannot be read is
 * not a closed one: the turn goes ahead, as it did before the guard.
 */

import { StepCancelledError, type Json, type WorkflowServices } from "lastlight-workflow-engine/durable";
import type { GitHubClient } from "../../engine/github/github.js";
import type { LoggerPort } from "lastlight-workflow-engine";
import type { StateDb } from "../../state/db.js";
import { REVIEW_LEDGER_EFFECT } from "./lib/review-effects.js";
import type { WorkflowRun } from "../../state/workflow-run-store.js";

export interface TargetGuardDeps {
  db: Pick<StateDb, "runs">;
  github: Pick<GitHubClient, "getPullRequest"> | null;
  /** The requester's surface (`durableRunPoster`). */
  post: (run: WorkflowRun, message: string) => Promise<void>;
  log: LoggerPort;
}

/** Throws {@link StepCancelledError} once the run is cancelled; resolves otherwise. */
export type TargetGuard = (run: { runId: string; vars: Record<string, Json> }) => Promise<void>;

export function closedTargetGuard(deps: TargetGuardDeps, prScoped: boolean): TargetGuard {
  return async ({ runId, vars }) => {
    if (!prScoped || !deps.github) return;
    const owner = typeof vars.owner === "string" ? vars.owner : "";
    const repo = typeof vars.repo === "string" ? vars.repo : "";
    const prNumber = typeof vars.prNumber === "number" && vars.prNumber > 0 ? vars.prNumber : 0;
    if (!owner || !repo || !prNumber) return;

    let state: string;
    let merged: boolean;
    try {
      const pr = await deps.github.getPullRequest(owner, repo, prNumber);
      state = pr.state;
      merged = !!pr.merged;
    } catch (err) {
      deps.log.warn("could not read the PR's state; running the turn", { runId, owner, repo, prNumber, err });
      return;
    }
    if (state !== "closed") return;

    const how = merged ? "merged" : "closed";
    deps.log.info("PR closed while the run waited; cancelling", { runId, owner, repo, prNumber, how });
    const run = await deps.db.runs.getRun(runId);
    if (run && run.status !== "cancelled") {
      await deps.db.runs.finishRun(runId, "cancelled", { error: `PR #${prNumber} was ${how} before the run's next step` });
      try {
        await deps.post(run, `Stopped: PR #${prNumber} was ${how}, so this ${run.workflowName} run did not continue.`);
      } catch (err) {
        deps.log.warn("could not post the cancel note", { runId, err });
      }
    }
    throw new StepCancelledError();
  };
}

/**
 * The run's services with the guard ahead of every agent turn: a one-shot
 * turn (`runAgent`, `runCommand`) and a session's open. Turns inside an open
 * session run on, as one step. App effects are guarded too: pr-review posts
 * its review through one (`pr-review:publish`), and that must not land on a
 * PR that closed while the run waited; the plan and survey effects before it
 * are guarded so a closed PR stops the spend early.
 *
 * Except {@link UNGUARDED_EFFECTS}: an effect that records what the run has
 * already done. pr-review's ledger runs after the review is posted, so a PR
 * that merged in between must not cancel the run there: the review is out,
 * the "did not continue" note would be false, and the ledger would be lost.
 */
/** Effects that record work already done, so a closed PR must not stop them. */
export const UNGUARDED_EFFECTS: ReadonlySet<string> = new Set([REVIEW_LEDGER_EFFECT]);

export function guardTarget<S extends Pick<WorkflowServices, "agent" | "sessions" | "effects">>(
  services: S,
  guard: TargetGuard,
  run: { runId: string; vars: Record<string, Json> },
): S {
  const { agent, sessions, effects } = services;
  return {
    ...services,
    ...(effects
      ? {
          effects: Object.fromEntries(
            Object.entries(effects).map(([name, effect]) => [
              name,
              UNGUARDED_EFFECTS.has(name)
                ? effect
                : async (req: Parameters<typeof effect>[0]) => {
                    await guard(run);
                    return effect(req);
                  },
            ]),
          ),
        }
      : {}),
    agent: {
      ...agent,
      runAgent: async (...args: Parameters<typeof agent.runAgent>) => {
        await guard(run);
        return agent.runAgent(...args);
      },
      runCommand: async (...args: Parameters<typeof agent.runCommand>) => {
        await guard(run);
        return agent.runCommand(...args);
      },
    },
    ...(sessions
      ? {
          sessions: {
            ...sessions,
            open: async (...args: Parameters<typeof sessions.open>) => {
              await guard(run);
              return sessions.open(...args);
            },
          },
        }
      : {}),
  };
}
