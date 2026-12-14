/**
 * The app side of `ctx.sandboxSession` (#435): a {@link SandboxSessionPort}
 * over the same session bracket a YAML `type: fanout` uses,
 * `withAgentSession` (one token mint, one provision, one `AGENTS.md` write,
 * one artifact stage and harvest, one dispose).
 *
 * `withAgentSession` is a callback bracket, but a durable block needs an
 * open/close pair: its sandbox is opened lazily by whichever inner step runs
 * first. So `open` starts the bracket and holds its callback on a latch that
 * `close` releases. No sandbox code is duplicated.
 *
 * Per turn, the step's `timeoutSeconds` and abort `signal` reach the session
 * turn, so a timed-out or cancelled step stops its own turn (slice 2a) without
 * closing the session under its siblings. On close, the shared sandbox's
 * CPU / memory goes on one `<workflow>:<session>:sandbox` executions row,
 * linked to the run, as the fan-out records its `_sandbox` row.
 */

import { randomUUID } from "node:crypto";
import type { WorkflowStateStore } from "lastlight-workflow-engine";
import type { SandboxSessionHandle, SandboxSessionPort } from "lastlight-workflow-engine/durable";
import { withAgentSession } from "../../engine/agent-executor.js";
import type { SandboxFactory } from "../../sandbox/sandbox.js";
import { RESOURCE_USAGE_STOP_REASON, type ResourceUsage } from "../../sandbox/resource-usage.js";
import { logger } from "../../logging/logger.js";

const log = logger("durable-session");

export interface SandboxSessionPortOptions {
  workflowName: string;
  /** Where the session's usage row goes. Absent ⇒ no row. */
  store?: Pick<WorkflowStateStore, "executions">;
  /** The usage row's trigger id (e.g. `owner/repo#123`). Default: the run id. */
  triggerId?: (runId: string) => string;
  /** Test seam: a FakeSandbox factory. */
  sandboxFactory?: SandboxFactory;
}

export function sandboxSessionPort(o: SandboxSessionPortOptions): SandboxSessionPort {
  const recordUsage = async (
    req: { runId: string; name: string; owner?: string; repo?: string },
    startedAt: number,
    usage: ResourceUsage | undefined,
  ): Promise<void> => {
    if (!o.store || !usage) return;
    const id = randomUUID();
    try {
      await o.store.executions.recordStart({
        id,
        triggerType: "webhook",
        triggerId: o.triggerId?.(req.runId) ?? req.runId,
        skill: `${o.workflowName}:${req.name}:sandbox`,
        owner: req.owner,
        repo: req.repo ?? "",
        startedAt: new Date(startedAt).toISOString(),
        workflowRunId: req.runId,
      });
      await o.store.executions.recordFinish(id, {
        success: true,
        turns: 0,
        durationMs: Date.now() - startedAt,
        stopReason: RESOURCE_USAGE_STOP_REASON,
        ...usage,
      });
    } catch (err) {
      log.warn("could not record the session's sandbox usage", { runId: req.runId, session: req.name, err });
    }
  };

  return {
    open({ runId, name, config, opts }) {
      return new Promise<SandboxSessionHandle>((resolve, reject) => {
        const startedAt = Date.now();
        let release!: () => void;
        const released = new Promise<void>((r) => (release = r));
        let opened = false;
        const bracket: Promise<void> = withAgentSession(
          config,
          {
            taskId: opts.taskId,
            githubAccess: opts.githubAccess,
            sandboxFactory: o.sandboxFactory,
            afterProvision: opts.afterProvision,
          },
          async (session) => {
            opened = true;
            resolve({
              hostAgentCwd: session.hostAgentCwd,
              runAgent: (prompt, cfg, turn) =>
                session.runAgent(prompt, cfg, {
                  onSessionId: turn.onSessionId,
                  signal: turn.signal,
                  timeoutSeconds: turn.timeoutSeconds,
                }),
              runCommand: (spec, cfg, turn) =>
                session.runCommand(spec, cfg, {
                  timeoutSeconds: turn.timeoutSeconds,
                  sandboxEnv: turn.sandboxEnv,
                  writeSession: turn.writeSession,
                  onSessionId: turn.onSessionId,
                  signal: turn.signal,
                }),
              close: async () => {
                release();
                await bracket;
              },
            });
            try {
              await released;
            } finally {
              // Read inside the callback: the bracket disposes the sandbox on
              // return, and its cgroup is gone after that.
              const usage = await session.usage().catch(() => undefined);
              await recordUsage(
                { runId, name, owner: opts.githubAccess?.owner, repo: opts.githubAccess?.repo },
                startedAt,
                usage,
              );
            }
          },
        );
        bracket.catch((err: unknown) => {
          if (!opened) reject(err);
          else log.warn("sandbox session bracket failed after open", { runId, session: name, err });
        });
      });
    },
  };
}
